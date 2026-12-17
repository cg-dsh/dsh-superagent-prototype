/** Executor Session tools for reading ticket context, acknowledging requests, managing threads, handing back out-of-scope triggers, and reporting status. */
import { z } from 'zod'
import { liveTicket, type EngineForExecutor, type Ticket } from '../../core/index.ts'
import { IM_WORDS } from '../../infra/text.ts'
import { agentPull, claimPull, pullRefsOf, readPull, relatePull, ticketBranch, ticketRepository, type Pull } from '../../sources/github-pull.ts'
import { githubThreadId, githubThreadKey, sameRepository } from '../../sources/github-thread.ts'
import { failureMessage, issueStateFacts, pullStateFact } from '../../sources/github-status.ts'
import { githubPage, SOURCE } from '../../sources/github-trigger.ts'
import { KV } from '../../kv.ts'
import type { SourceContext } from '../../sources/host.ts'
import { readResource, type ResourceHost } from '../resources.ts'
import type { Store } from '../store.ts'
import { reportRelay, threadFollowedNotice } from '../notices.ts'
import type { Sessions } from '../sessions.ts'
import { AcknowledgementSchema, readTool, tool, type Tool } from './tool.ts'

const REPOSITORY_PATTERN = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/
/** A full GitHub pull request URL, as `gh pr create` or `gh pr view --json url` prints it. */
const parsePullUrl = (text: string): { repository: string; number: number } | undefined => {
  const match = /^https?:\/\/(?:www\.)?github\.com\/([^/\s]+)\/([^/\s#?]+)\/pull\/([1-9]\d*)(?:[/?#].*)?$/i.exec(text.trim())
  return match ? { repository: `${match[1]}/${match[2]}`, number: Number(match[3]) } : undefined
}
/** A full GitHub Issue URL or `owner/name#number`; any repository the agent account can read. */
const parseIssueReference = (text: string): { repository: string; number: number } | undefined => {
  const url = /^https?:\/\/(?:www\.)?github\.com\/([^/\s]+)\/([^/\s#?]+)\/issues\/([1-9]\d*)(?:[/?#].*)?$/i.exec(text.trim())
  if (url) return { repository: `${url[1]}/${url[2]}`, number: Number(url[3]) }
  const ref = /^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)#([1-9]\d*)$/.exec(text.trim())
  return ref ? { repository: `${ref[1]}/${ref[2]}`, number: Number(ref[3]) } : undefined
}
/** The explicit PR location a report names, if any; a URL wins over repository+number. */
function explicitPullLocation(args: { pr_url?: string | null; pr_repository?: string | null; pr_number?: number | null }):
  { repository: string; number: number } | undefined {
  if (args.pr_url != null) {
    const parsed = parsePullUrl(args.pr_url)
    if (!parsed) throw new Error('pr_url must be a full GitHub pull request URL, such as https://github.com/owner/name/pull/167')
    return parsed
  }
  if (args.pr_repository != null) {
    const repository = args.pr_repository.trim()
    if (!REPOSITORY_PATTERN.test(repository)) throw new Error('pr_repository must be owner/name')
    if (args.pr_number == null) throw new Error('pr_repository needs pr_number')
    return { repository, number: args.pr_number }
  }
  return undefined
}
const unlocatedPull = (number: number | undefined, location: string | undefined, cause?: unknown): Error =>
  new Error(`Could not locate PR ${location ?? (number != null ? `#${number}` : '')}: pass pr_url (the full GitHub pull request URL) or pr_repository with pr_number so it can be tracked in any repository, watched or not`
    + (cause === undefined ? '' : ` (${failureMessage(cause)})`))
/** Reads a PR named explicitly by URL or repository+number, in that repository directly, watched or not. */
async function readLocatedPull(host: ExecutorToolsHost, location: { repository: string; number: number }, signal: AbortSignal):
  Promise<{ github: SourceContext; pull: Pull }> {
  const github = host.github.scope?.(location.repository) ?? host.github
  try {
    return { github, pull: await readPull(github, location.number, signal) }
  } catch (error) {
    throw unlocatedPull(location.number, `${location.repository}#${location.number}`, error)
  }
}
/** Fallback search when a report names only pr_number: followed PR first, then the Ticket's Issue repository, the primary and watched repositories. */
async function readReportPull(host: ExecutorToolsHost, ticket: Ticket, number: number, signal: AbortSignal):
  Promise<{ github: SourceContext; pull: Pull } | undefined> {
  const primary = host.github.deployment.repository
  const followed = pullRefsOf(ticket, primary).find(ref => ref.number === number)?.repository
  const repositories = [followed, ticketRepository(ticket, primary), primary, ...host.github.deployment.repositories]
    .filter((name): name is string => typeof name === 'string')
  const names: string[] = []
  for (const name of repositories) if (!names.some(item => sameRepository(item, name))) names.push(name)
  let firstError: unknown
  let fallback: { github: SourceContext; pull: Pull } | undefined
  for (const name of names) {
    const github = host.github.scope?.(name) ?? host.github
    let pull: Pull
    try { pull = await readPull(github, number, signal) } catch (error) { firstError ??= error; continue }
    // A branch-matching agent PR wins over an unrelated PR with the same number in another repository.
    if (agentPull(pull, host.github.deployment, name) && ticketBranch(ticket, pull.head.ref)) return { github, pull }
    if (!fallback || sameRepository(name, ticketRepository(ticket, primary))) fallback = { github, pull }
  }
  if (fallback) return fallback
  if (firstError !== undefined) throw unlocatedPull(number, undefined, firstError)
  return undefined
}
const ReportIssueSchema = z.looseObject({ state: z.string(), title: z.string().nullish(), html_url: z.string().nullish(),
  status: z.looseObject({ name: z.string(), category: z.string().nullish() }).nullish() })
interface ReportIssue { repository: string; number: number; threadId: string; key: string; github: SourceContext
  issue?: z.infer<typeof ReportIssueSchema> }
/**
 * Validates and resolves every explicitly reported Issue before the report transaction: malformed references and
 * unreadable Issues fail the report with a clear message. An Issue whose Thread already has state facts (or whose
 * github-issue-facts marker is set) is not read again, so a repeated report stays one read per Thread.
 */
async function readReportIssues(host: ExecutorToolsHost, inputs: readonly string[] | null | undefined, signal: AbortSignal): Promise<ReportIssue[]> {
  const items: ReportIssue[] = []
  if (!inputs?.length) return items
  const primary = host.github.deployment.repository
  const seen = new Set<string>()
  for (const [index, input] of inputs.entries()) {
    const parsed = parseIssueReference(input)
    if (!parsed) throw new Error(`issues[${index}] must be a full GitHub Issue URL (https://github.com/owner/name/issues/n) or owner/name#n`)
    const threadId = githubThreadId(parsed.repository, parsed.number, primary)
    if (seen.has(threadId)) continue
    seen.add(threadId)
    const github = host.github.scope?.(parsed.repository) ?? host.github
    const key = githubThreadKey(parsed.repository, parsed.number, primary)
    const existing = github.threads.get(key)
    const facts = existing?.meta.facts
    const known = !!facts && typeof facts === 'object' && Object.hasOwn(facts, 'state')
    const marker = github.state.get(KV.github.issueFacts(threadId)) === true
    let issue: z.infer<typeof ReportIssueSchema> | undefined
    if (!known && !marker) {
      try {
        issue = await github.commands.withSignal(signal).api(ReportIssueSchema, `issues/${parsed.number}`)
      } catch (error) {
        throw new Error(`Could not locate Issue ${input}: pass a valid GitHub Issue URL or owner/name#n the agent account can read (${failureMessage(error)})`)
      }
    }
    items.push({ ...parsed, threadId, key, github, ...(issue ? { issue } : {}) })
  }
  return items
}
/** Tracks every explicitly reported Issue as a context Thread of the Ticket, with its state/status facts recorded once. */
function trackReportIssues(host: ExecutorToolsHost, ticketId: string, issues: readonly ReportIssue[]): void {
  for (const item of issues) {
    host.engine.followForContext(ticketId, { source: SOURCE, id: item.threadId })
    const thread = item.github.threads.get(item.key)
    const title = item.issue?.title ?? (typeof thread?.meta.title === 'string' ? thread.meta.title : `#${item.number}`)
    const url = item.issue?.html_url ?? (typeof thread?.meta.url === 'string' ? thread.meta.url : githubPage(item.repository, item.number))
    item.github.threads.patch(item.key, { number: item.number, title, isPr: false, url })
    item.github.threads.describe(item.key, { label: `#${item.number} ${title}`, ...(item.issue ? { facts: issueStateFacts(item.issue) } : {}) })
    item.github.state.set(KV.github.issueFacts(item.threadId), true)
  }
}

export interface ExecutorToolsHost {
  readonly engine: Pick<EngineForExecutor, 'report' | 'reply' | 'markUnrelated' | 'handback' | 'followForContext'>
  readonly store: Pick<Store, 'tickets' | 'replyStatus' | 'atomic'>
  readonly sessions: Pick<Sessions, 'relay' | 'notify'>
  readonly resources: ResourceHost
  /** GitHub Source context whose pull-request rules govern claiming a reported PR. */
  readonly github: SourceContext
  sendReplies(): Promise<void>
}

export function executorTools(host: ExecutorToolsHost, ticket: Ticket): Tool[] {
  const ticketId = ticket.id
  return [
    readTool('Read one page of a resource of this ticket that the resource parameter lists. Follow next_offset, and next_resource where a page names one.',
      true, (resource, offset, limit, signal) => readResource(host.resources, resource, offset, limit, ticketId, signal)),
    tool({
      name: 'orchestrator_ack',
      description: 'Acknowledge one original human request before substantial work, as the replies section says; it posts as a reply to that message.',
      schema: z.object({
        trigger_id: z.string(),
        text: AcknowledgementSchema.describe(`At most ${IM_WORDS} words; Markdown is supported.`),
      }).strict(),
      execute: async args => {
        const reply = host.engine.reply({ purpose: 'acknowledgement', ticketId, triggerId: args.trigger_id, text: args.text })
        if (reply.status !== 'sent') await host.sendReplies()
        return { trigger_id: args.trigger_id, acknowledgement: host.store.replyStatus(reply.id)!, reused: reply.reused }
      },
    }),
    tool({
      name: 'orchestrator_thread_unrelated',
      description: 'Stop following an attached thread that is not about this ticket, as the work section says; its own threads cannot be dropped.',
      schema: z.object({
        thread: z.string().min(1).describe('The thread key, which trigger/<id> of one of its messages shows as thread, such as feishu:<chat>:<root> or github:<number>.'),
        reason: z.string().trim().min(1).max(300).describe('One sentence on why the thread is not about this ticket.'),
      }).strict(),
      execute: async args => { host.engine.markUnrelated(ticketId, args.thread, args.reason); return { removed: true, thread: args.thread } },
    }),
    tool({
      name: 'orchestrator_thread_follow',
      description: 'Follow a related thread, such as an Issue or another PR, for context only; a GitHub Issue/PR URL or owner/name#n works for any repository the agent account can read, watched or not.',
      schema: z.object({
        thread: z.string().describe('Thread key such as github:<number>, a full GitHub Issue/PR URL, or owner/name#number (any repository, watched or not).'),
        reason: z.string().trim().min(1).max(300).describe('How it relates, in one sentence.'),
      }).strict(),
      execute: async args => {
        const primary = host.github.deployment.repository
        const text = args.thread.trim()
        const url = /^https?:\/\/(?:www\.)?github\.com\/([^/\s]+)\/([^/\s#?]+)\/(?:issues|pull)\/([1-9]\d*)(?:[/?#].*)?$/i.exec(text)
        const short = /^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)#([1-9]\d*)$/.exec(text)
        const ref = url ? { source: 'github', id: githubThreadId(`${url[1]}/${url[2]}`, Number(url[3]), primary) }
          : short ? { source: 'github', id: githubThreadId(`${short[1]}/${short[2]}`, Number(short[3]), primary) } : (() => {
            const at = text.indexOf(':')
            return at > 0 && at < text.length - 1 ? { source: text.slice(0, at), id: text.slice(at + 1) } : undefined
          })()
        if (!ref) throw new Error('A thread key is <source>:<id>, a GitHub Issue or PR URL, or owner/name#number')
        const thread = `${ref.source}:${ref.id}`
        return host.store.atomic(() => {
          const followed = host.engine.followForContext(ticketId, ref)
          if (followed) host.sessions.notify(...threadFollowedNotice(ticketId, thread, args.reason))
          return { followed, thread }
        })
      },
    }),
    tool({
      name: 'orchestrator_trigger_handback',
      description: 'Hand back a message that asks for work beyond this ticket or for another one, for a fresh assessment; once per message. queued is false while another ticket still decides it, and for a message that was never this ticket\'s to decide, such as a bot\'s, which is assessed without it.',
      schema: z.object({
        trigger_id: z.string().min(1),
        reason: z.string().trim().min(1).max(300).describe('One sentence on what it asks for beyond this ticket.'),
      }).strict(),
      execute: async args => ({ trigger_id: args.trigger_id, queued: host.engine.handback(ticketId, args.trigger_id, args.reason) }),
    }),
    tool({
      name: 'orchestrator_report',
      description: 'Report progress, ready, blocked, failed or dropped, as the work and handoff sections say. Pass the URL of every PR and Issue the worker created or wants tracked: pr_url (and/or pr_repository with pr_number) for the PR, issues for Issues (URLs or owner/name#n). Any repository the agent account can read is tracked per-thread, watched or not.',
      schema: z.object({
        state: z.enum(['progress', 'ready', 'blocked', 'failed', 'dropped']),
        summary: z.string().min(1),
        human_action: z.string().trim().min(1).max(1000).nullish().describe('One concrete question for a person, also with state=progress; omit to keep the pending one, null to clear it.'),
        question_for_trigger_id: z.string().optional().describe('With human_action: the human message that raised the question, which is asked where that person wrote.'),
        pr_number: z.number().int().positive().nullish().describe(`The ticket's PR: its source PR, or one by ${host.github.deployment.github.login} from a branch named after this ticket (DSH_SUPERAGENT_NAME). When outside the watched repositories also pass pr_url or pr_repository.`),
        pr_url: z.string().trim().min(1).nullish().describe('Full URL of the PR the worker created or reported, e.g. https://github.com/owner/name/pull/167; works in any repository, watched or not.'),
        pr_repository: z.string().trim().min(1).nullish().describe('owner/name of the PR repository, together with pr_number, when no full pr_url is known; any repository the agent account can read.'),
        issues: z.array(z.string().trim().min(1)).nullish().describe('Every Issue the worker created or wants tracked: full GitHub Issue URLs and/or owner/name#n strings; any repository, added as context Threads on this Ticket.'),
        reply_to_trigger_id: z.string().optional().describe('The explicit human question this report answers; never for ordinary progress.'),
      }).strict(),
      execute: async (args, signal) => {
        const current = host.store.tickets.get(ticketId)
        if (!current || !liveTicket(current)) throw new Error('Ticket ended (PR was closed or work finished); do not resume it')
        const explicitPull = explicitPullLocation(args)
        const reportIssues = await readReportIssues(host, args.issues, signal)
        const located = explicitPull ? await readLocatedPull(host, explicitPull, signal)
          : args.pr_number != null ? await readReportPull(host, current, args.pr_number, signal) : undefined
        // A report that names a PR must resolve it: never let a ready report complete a Ticket behind an unlocated PR.
        if ((explicitPull || args.pr_number != null) && !located) throw unlocatedPull(args.pr_number ?? undefined,
          explicitPull ? `${explicitPull.repository}#${explicitPull.number}` : undefined)
        const pull = located?.pull, github = located?.github ?? host.github
        // Claim the PR, track explicit Issues, record the report, and queue the relay atomically so a rejected claim or invalid report leaves no partial state, and a recorded report always reaches the main Session.
        const result = host.store.atomic(() => {
          const refused = pull && claimPull(github, ticketId, pull)
          if (refused) throw new Error(refused)
          if (pull) {
            const thread = `${SOURCE}:${githubThreadId(github.repository, pull.number, host.github.deployment.repository)}`
            const updated = host.store.tickets.get(ticketId)
            if (args.state === 'ready' && updated && !(updated.follows ?? []).some(follow => follow.thread === thread)) {
              throw new Error(`PR ${github.repository}#${pull.number} could not be bound to this ticket: pass pr_url (or pr_repository with pr_number) for the ticket's open PR from a branch named after this ticket`)
            }
            const key = githubThreadKey(github.repository, pull.number, host.github.deployment.repository)
            if (github.threads.get(key)) github.threads.describe(key, { facts: { state: pullStateFact(pull) } })
          }
          trackReportIssues(host, ticketId, reportIssues)
          const report = { state: args.state, summary: args.summary, ...(args.human_action !== undefined ? { question: args.human_action } : {}),
            ...(args.question_for_trigger_id ? { askedBy: args.question_for_trigger_id } : {}),
            ...(args.reply_to_trigger_id ? { answers: args.reply_to_trigger_id } : {}) }
          const updated = host.engine.report(ticketId, report)
          const relay = reportRelay(updated, report)
          if (relay) host.sessions.relay(relay.id, relay.text)
          const notification = relay ? 'orchestrator' : 'internal_only'
          return { reported: true, notification, ...(updated.attention ? { attention: updated.attention } : {}) }
        })
        // After the claim commits, relate the PR to every Issue the Ticket covers; a failure is a Thread fact, never this.
        if (pull) await relatePull(github, ticketId, pull)
        return result
      },
    }),
  ]
}
