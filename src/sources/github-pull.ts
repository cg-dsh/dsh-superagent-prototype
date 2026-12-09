/** Pull request binding, lifecycle observation, and terminal IM notification helpers. */
import { z } from 'zod'
import { key, liveTicket, type Follow, type OutboundMessage, type ThreadFact, type Ticket } from '../core/index.ts'
import type { Deployment } from '../deployment.ts'
import { sameName } from '../infra/text.ts'
import type { SourceContext } from './host.ts'
import { githubPage, SOURCE, UserSchema, type PullRef } from './github-trigger.ts'
import { githubThreadId, githubThreadKey, pullNumberFromThread, sameRepository, threadNumber, threadRepository } from './github-thread.ts'
import { moveIssuesToStatus } from './github-projects.ts'
import { commandsFor, failureMessage, ISSUE_STATUS_IN_REVIEW, issueStatusFact, planningStatus, projectStatusFact, setIssuesStatus, statusTargetGone, statusWriteFact, type IssueRef } from './github-status.ts'
import type { GithubConfig } from './github.ts'
import { KV } from '../kv.ts'

/** A pull request as GitHub returns it, exported so a poll can keep its last read and reuse it when GitHub answers 304. */
export const PullSchema = z.looseObject({
  /** GitHub's internal issue id, which a relationship names instead of the number. */
  id: z.number().optional(),
  title: z.string().optional(), state: z.string(), html_url: z.string(), user: UserSchema,
  body: z.string().nullish(), created_at: z.string().optional(),
  merged: z.boolean().optional(), merged_at: z.string().nullish(), closed_at: z.string().nullish(), auto_merge: z.unknown().optional(),
  head: z.looseObject({ sha: z.string(), ref: z.string(), repo: z.looseObject({ full_name: z.string() }).nullish() }),
})
export type Pull = z.infer<typeof PullSchema> & { number: number }
export const readPull = async (ctx: SourceContext, number: number, signal?: AbortSignal): Promise<Pull> =>
  ({ ...await ctx.commands.withSignal(signal).api(PullSchema, `pulls/${number}`), number })
const pullNumber = (thread: string): number | undefined => pullNumberFromThread(thread, SOURCE)
export const pullsOf = (ticket: Pick<Ticket, 'follows'>, open = false): number[] =>
  (ticket.follows ?? []).filter(item => !open || !item.closed).flatMap(item => pullNumber(item.thread) ?? [])
export const pullOf = (ticket: Pick<Ticket, 'follows'>): number | undefined => pullsOf(ticket, true).at(-1) ?? pullsOf(ticket).at(-1)
/** The thread keys of the pull requests a Ticket follows, whose repository the key itself names. */
export const pullThreadsOf = (ticket: Pick<Ticket, 'follows'>, open = false): string[] =>
  (ticket.follows ?? []).filter(item => !open || !item.closed).flatMap(item => pullNumber(item.thread) === undefined ? [] : [item.thread])
/** The pull requests a Ticket follows, each with the repository its thread names; a bare key names `primary`. */
export function pullRefsOf(ticket: Pick<Ticket, 'follows'>, primary: string, open = false): { repository: string; number: number }[] {
  return (ticket.follows ?? []).filter(item => !open || !item.closed).flatMap(item => {
    const number = pullNumber(item.thread)
    return number === undefined ? [] : [{ repository: threadRepository(item.thread.slice(SOURCE.length + 1), primary), number }]
  })
}
/** The Issues a Ticket was asked to fix, each in the repository its channel's thread names. */
export function issueRefsOf(ticket: Pick<Ticket, 'channels'>, primary: string): IssueRef[] {
  return (ticket.channels ?? [])
    .filter(channel => channel.source === SOURCE && !(channel.address.url ?? '').includes('/pull/'))
    .flatMap(channel => {
      const number = Number(channel.address.number)
      if (!Number.isFinite(number) || number <= 0) return []
      return [{ number, repository: threadRepository(channel.thread.slice(SOURCE.length + 1), primary) }]
    })
}
/** The repository a Ticket's work lives in: the one its GitHub channel names, the primary repository otherwise. */
export function ticketRepository(ticket: Pick<Ticket, 'channels'>, primary: string): string {
  const channel = (ticket.channels ?? []).find(item => item.source === SOURCE)
  return channel ? threadRepository(channel.thread.slice(SOURCE.length + 1), primary) : primary
}
/** True when the PR was opened by the agent account from a branch in `repository` (not a fork); the primary by default. */
export const agentPull = (pr: { user: { login: string }; head?: { repo?: { full_name: string } | null } | null },
  deployment: Pick<Deployment, 'github' | 'repository'>, repository = deployment.repository): boolean =>
  sameName(pr.user.login, deployment.github.login) && sameName(pr.head?.repo?.full_name ?? '', repository)
/** True when a branch belongs to the ticket: its last path segment is the ticket's short name, such as `agent/<name>`. */
export const ticketBranch = (ticket: Pick<Ticket, 'execution'>, ref: string): boolean =>
  !!ticket.execution?.name && ref.split('/').at(-1) === ticket.execution.name
const AUTO_MERGE_ON: ThreadFact = { label: { zh: '自动合并', en: 'Auto-merge' }, value: { zh: '已开启', en: 'on' } }

/**
 * Validates and binds an open PR to a ticket when the PR is either the ticket's origin PR or an agent-authored PR on the ticket's branch, enforcing that one PR binds to at most one open ticket.
 * Returns an error message when binding is rejected, or undefined when the PR is bound or when the PR is not open (which is not an error).
 */
export function claimPull(ctx: SourceContext, ticketId: string, pr: Pull): string | undefined {
  const ticket = ctx.tickets.get(ticketId)
  if (!ticket || !liveTicket(ticket)) return 'Ticket ended because its PR was closed'
  const id = githubThreadId(ctx.repository, pr.number, ctx.deployment.repository)
  const thread = `${SOURCE}:${id}`
  const source = ctx.triggers.get(ticket.origin.triggerId)
  // The originating PR is the one on this thread: the same number in another repository is a different PR.
  const started = source?.source === SOURCE && source.meta.isPr === true && source.meta.number === pr.number
    && source.threads.some(item => item.source === SOURCE && item.id === id)
  const opened = agentPull(pr, ctx.deployment, ctx.repository) && ticketBranch(ticket, pr.head.ref)
  if (!started && !opened) {
    const { login } = ctx.deployment.github
    return `PR does not belong to this ticket: use the source PR or a PR by ${login} from a branch whose last path segment is DSH_SUPERAGENT_NAME; omit pr_number when no PR exists`
  }
  const owner = ctx.tickets.open().find(item => pullThreadsOf(item, true).includes(thread))
  if (owner && owner.id !== ticketId) return 'PR already belongs to another active ticket'
  const follow = ticket.follows?.find(item => item.thread === thread)
  if (pr.state === 'open' && (!follow || follow.closed || (opened && !follow.own))) bind(ctx, ticketId, pr, opened)
  return undefined
}
/**
 * Reconciles a polled PR's open/merged/closed state and auto-merge fact with any bound or branch-matching ticket.
 * An open agent PR auto-binds to the single open ticket on its branch unless that ticket already follows another open PR
 * (which only the Executor's report changes).
 * @returns whether the PR has ended.
 */
export async function observePull(ctx: SourceContext, pr: Pull): Promise<boolean> {
  const ended = pr.state === 'closed' || !!pr.merged
  const thread = `${SOURCE}:${githubThreadId(ctx.repository, pr.number, ctx.deployment.repository)}`
  if (ended) await closePull(ctx, pr)
  else {
    const candidates = agentPull(pr, ctx.deployment, ctx.repository) ? ctx.tickets.open().filter(ticket =>
      sameRepository(ticketRepository(ticket, ctx.deployment.repository), ctx.repository) && ticketBranch(ticket, pr.head.ref)) : []
    const ticket = candidates.length === 1 ? candidates[0]! : undefined
    // A PR the ticket followed until it closed, and that is open again, is followed again.
    const reopened = ticket?.follows?.some(item => item.thread === thread && item.closed)
    if (ticket && (reopened || pullThreadsOf(ticket, true).every(item => item === thread))) claimPull(ctx, ticket.id, pr)
  }
  // A pull request a live Ticket follows is related to every Issue that Ticket covers, once per pair.
  const follower = ended ? undefined : ctx.tickets.open().find(ticket => pullThreadsOf(ticket, true).includes(thread))
  if (follower) await relatePull(ctx, follower.id, pr)
  ctx.threads.describe(githubThreadKey(ctx.repository, pr.number, ctx.deployment.repository), { facts: { autoMerge: !ended && pr.auto_merge != null ? AUTO_MERGE_ON : null } })
  return ended
}
function bind(ctx: SourceContext, ticketId: string, pr: Pull, own: boolean): void {
  ctx.atomic(() => {
    ctx.tickets.bindThread(ticketId, { source: SOURCE, id: githubThreadId(ctx.repository, pr.number, ctx.deployment.repository) }, own)
    ctx.threads.patch(githubThreadKey(ctx.repository, pr.number, ctx.deployment.repository), { number: pr.number, isPr: true, url: pr.html_url, prAuthor: pr.user.login })
  })
}
/**
 * Reports a merged or closed PR once to the open tickets that follow it, whose end the core decides.
 * Their subscription to the PR stays so a later human comment there resumes the ticket.
 */
async function closePull(ctx: SourceContext, pr: Pull): Promise<void> {
  const thread = `${SOURCE}:${githubThreadId(ctx.repository, pr.number, ctx.deployment.repository)}`
  const followers = ctx.tickets.open().filter(ticket => pullThreadsOf(ticket, true).includes(thread))
  if (!followers.length) return
  const at = pr.merged_at ?? pr.closed_at ?? new Date().toISOString()
  // Each Issue moves in the repository its own thread names, not the one the pull request happened to be read in.
  const issues = [...new Map(followers.flatMap(ticket => issueRefsOf(ticket, ctx.deployment.repository))
    .map(issue => [`${issue.repository}#${issue.number}`, issue])).values()]
  ctx.tickets.threadClosed({ source: SOURCE, id: githubThreadId(ctx.repository, pr.number, ctx.deployment.repository) }, pr.merged ? 'merged' : 'closed', at)
  // A merge starts no Executor turn, so the board move is done here rather than by prompt text.
  if (pr.merged) await moveToStatus(ctx, thread, issues)
}

/**
 * Moves the merged PR's Issues to the configured test column and their Issue status to "In review", recording each result
 * on the PR's Thread. `thread` is the PR's own thread, and each Issue moves in the repository its own thread names, so a
 * Ticket whose Issue lives elsewhere never queries, or writes, the primary repository instead. A 404 or 410 means the
 * Issue or its project item is gone: the fact reads "Merged" without a problem mark, and only a retryable failure is red.
 */
export async function moveToStatus(ctx: SourceContext, thread: string, issues: readonly IssueRef[]): Promise<void> {
  const hint = (ctx.config<GithubConfig>(SOURCE)?.projectStatus ?? '').trim()
  if (!issues.length || !hint) return
  const byRepository = new Map<string, number[]>()
  for (const issue of issues) byRepository.set(issue.repository, [...byRepository.get(issue.repository) ?? [], issue.number])
  const lines: string[] = []
  let gone = false
  let failed: string | undefined
  for (const [repository, numbers] of byRepository) {
    try {
      const move = await moveIssuesToStatus(commandsFor(ctx, repository), repository, numbers, hint)
      lines.push(...move.lines)
      if (!move.ok) failed ??= move.lines.join('; ')
    } catch (error) {
      if (statusTargetGone(error)) gone = true
      else failed ??= failureMessage(error)
    }
  }
  if (failed) ctx.threads.describe(thread, { facts: { projectStatus: projectStatusFact(`failed: ${failed}`, true) } })
  else if (gone) ctx.threads.describe(thread, { facts: { projectStatus: projectStatusFact('Merged') } })
  else if (lines.length) ctx.threads.describe(thread, { facts: { projectStatus: projectStatusFact(lines.join('; ')) } })
  // A board move that failed must not keep the Issue status back: the two are independent lists.
  const writtenLines: string[] = []
  let wroteGone = false
  let wroteFailed = false
  for (const [repository, numbers] of byRepository) {
    try {
      const written = await setIssuesStatus(commandsFor(ctx, repository), numbers, planningStatus(ISSUE_STATUS_IN_REVIEW))
      writtenLines.push(...written.lines)
      wroteGone ||= written.gone
      wroteFailed ||= written.failed
    } catch (error) {
      if (statusTargetGone(error)) wroteGone = true
      else { wroteFailed = true; writtenLines.push(failureMessage(error)) }
    }
  }
  if (wroteFailed) ctx.threads.describe(thread, { facts: { issueStatus: issueStatusFact(`failed: ${writtenLines.join('; ')}`, true) } })
  else if (wroteGone) ctx.threads.describe(thread, { facts: { issueStatus: issueStatusFact('Merged') } })
  else if (writtenLines.length) ctx.threads.describe(thread, { facts: { issueStatus: issueStatusFact(writtenLines.join('; ')) } })
}
const Relations = z.array(z.looseObject({ id: z.number() }))
/** The fact a relationship result states on a Thread; `problem` only for a failure a retry could fix. */
export const relatesFact = (value: string, problem = false): ThreadFact =>
  ({ label: { zh: '关联 Issue', en: 'Relates to' }, value, ...problem ? { problem: true as const } : {} })
/** What relating one Issue to one PR left behind, when it was not already done. */
export interface RelationOutcome { gone?: boolean; failure?: string }
/**
 * Relates one Issue to one pull request once: a KV marker per (PR thread, Issue number) makes the pair a no-op, the
 * relationship is read first so one a person already made is left alone, and a failure comes back to the caller to state
 * as a fact. The PR's internal `id` is what the body names, not its number.
 */
export async function relateIssueToPull(ctx: SourceContext, repository: string, issue: number,
  pr: { number: number; id: number }): Promise<RelationOutcome | undefined> {
  const marker = KV.github.relates(githubThreadId(repository, pr.number, ctx.deployment.repository), issue)
  if (ctx.state.get(marker) === true) return undefined
  try {
    const commands = commandsFor(ctx, repository)
    const relations = await commands.api(Relations, `issues/${issue}/relates_to`)
    if (!relations.some(relation => relation.id === pr.id)) {
      await commands.api(z.unknown(), `issues/${issue}/relates_to`, '--method', 'POST', '-F', `issue_id=${pr.id}`)
    }
    ctx.state.set(marker, true)
    return undefined
  } catch (error) {
    // The attempt is done, whatever the answer was: re-polling must not post the same pair again.
    ctx.state.set(marker, true)
    return statusTargetGone(error) ? { gone: true } : { failure: failureMessage(error) }
  }
}
/**
 * States GitHub's "relates to" relationship between a bound pull request and every Issue its Ticket covers: the followed
 * Issue Threads and Channel Issues in the PR's own repository, excluding the PR itself and `ci:` threads. It runs once per
 * pair: a KV marker per PR thread and Issue makes re-polling and later binds no-ops. A relationship that already exists is
 * left alone (the list is read first), and a failure is a Thread fact that never fails the binding: a gone Issue is
 * neutral, a retryable error is a problem.
 */
export async function relatePull(ctx: SourceContext, ticketId: string, pr: Pull): Promise<void> {
  const ticket = ctx.tickets.get(ticketId)
  if (!ticket || !liveTicket(ticket) || pr.id === undefined) return
  const primary = ctx.deployment.repository
  const repository = ctx.repository
  const prThread = githubThreadId(repository, pr.number, primary)
  const thread = `${SOURCE}:${prThread}`
  // Only the Ticket that actually follows this pull request relates it.
  if (!pullThreadsOf(ticket, true).includes(thread)) return
  const numbers = new Set<number>()
  for (const follow of ticket.follows ?? []) {
    const id = follow.thread.startsWith(`${SOURCE}:`) ? follow.thread.slice(SOURCE.length + 1) : follow.thread
    if (id === prThread || id.startsWith('ci:') || !sameRepository(threadRepository(id, primary), repository)) continue
    const number = threadNumber(id)
    if (Number.isFinite(number) && number > 0 && number !== pr.number) numbers.add(number)
  }
  for (const issue of issueRefsOf(ticket, primary)) {
    if (issue.number !== pr.number && sameRepository(issue.repository, repository)) numbers.add(issue.number)
  }
  if (!numbers.size) return
  const failures: string[] = []
  let gone = false
  for (const number of numbers) {
    const outcome = await relateIssueToPull(ctx, repository, number, { number: pr.number, id: pr.id })
    if (outcome?.gone) gone = true
    else if (outcome?.failure) failures.push(outcome.failure)
  }
  if (failures.length) ctx.threads.describe(thread, { facts: { relates: relatesFact(`failed: ${failures.join('; ')}`, true) } })
  else if (gone) ctx.threads.describe(thread, { facts: { relates: relatesFact('Not found on GitHub') } })
}

/**
 * Moves every Issue the Tickets following an approved pull request cover to the test column and states them In review,
 * without waiting for the merge. The rule is the same as a merge — `projectStatus` chooses the column — and the facts go on
 * the PR's Thread. A review is acted on once: its marker is keyed by the PR thread and the review id, so notifications
 * re-read within the lag window move nothing again. A followed Issue GitHub no longer has is skipped as gone.
 */
export async function approvePull(ctx: SourceContext, ref: PullRef, reviewId: number): Promise<void> {
  const hint = (ctx.config<GithubConfig>(SOURCE)?.projectStatus ?? '').trim()
  // No board move is configured: there is nothing to do on approval.
  if (!hint) return
  const primary = ctx.deployment.repository
  const thread = ref.thread ?? String(ref.number)
  const marker = KV.github.approval(thread, reviewId)
  if (ctx.state.get(marker) === true) return
  const repository = threadRepository(thread, primary)
  const tickets = ctx.tickets.open().filter(ticket => (ticket.follows ?? []).some(follow => follow.thread === `${SOURCE}:${thread}`))
  // Every Issue the Tickets cover: their followed Issue Threads, plus the Issues their Channels name, deduplicated and
  // without the PR itself. The PR's own repository scopes the move, as a merge's does.
  const numbers = new Set<number>()
  for (const ticket of tickets) {
    for (const follow of ticket.follows ?? []) {
      const id = follow.thread.startsWith(`${SOURCE}:`) ? follow.thread.slice(SOURCE.length + 1) : follow.thread
      if (id === thread || id.startsWith('ci:')) continue
      const number = threadNumber(id)
      if (Number.isFinite(number) && number > 0 && number !== ref.number) numbers.add(number)
    }
    for (const issue of issueRefsOf(ticket, primary)) if (issue.number !== ref.number) numbers.add(issue.number)
  }
  if (!numbers.size) {
    ctx.state.set(marker, true)
    return
  }
  const commands = commandsFor(ctx, repository)
  const key = githubThreadKey(repository, ref.number, primary)
  const lines: string[] = []
  let gone = false
  let failed: string | undefined
  for (const number of numbers) {
    try {
      const moved = await moveIssuesToStatus(commands, repository, [number], hint)
      lines.push(...moved.lines)
      if (!moved.ok) failed ??= moved.lines.join('; ')
    } catch (error) {
      // GitHub no longer has the Issue: one gone Issue does not keep the others off the board.
      if (statusTargetGone(error)) gone = true
      else failed ??= failureMessage(error)
    }
  }
  // A retryable failure is a problem; a gone Issue is not, and a real move keeps its short lines.
  if (failed) ctx.threads.describe(key, { facts: { projectStatus: projectStatusFact(`failed: ${failed}`, true) } })
  else if (gone) ctx.threads.describe(key, { facts: { projectStatus: projectStatusFact('Not found on GitHub') } })
  else if (lines.length) ctx.threads.describe(key, { facts: { projectStatus: projectStatusFact(lines.join('; ')) } })
  try {
    const written = await setIssuesStatus(commands, [...numbers], planningStatus(ISSUE_STATUS_IN_REVIEW))
    if (written.lines.length) ctx.threads.describe(key, { facts: { issueStatus: statusWriteFact(issueStatusFact, written) } })
  } catch (error) {
    ctx.threads.describe(key, { facts: { issueStatus: statusTargetGone(error) ? issueStatusFact('Not found on GitHub')
      : issueStatusFact(`failed: ${failureMessage(error)}`, true) } })
  }
  ctx.state.set(marker, true)
}
/**
 * Builds idempotent outbound notices for IM conversations when a ticket ends with its PR (selecting the last-closed PR it
 * opened, else the last one it followed). The notice language follows the ticket's source request: Chinese when it contains
 * Han characters and no kana, otherwise English.
 */
export function pullEndNotices(ticket: Ticket, request: string, repository: string): OutboundMessage[] {
  const outcome = ticket.ended?.outcome
  const follows = (ticket.follows ?? []).filter(item => item.closed && pullNumber(item.thread) !== undefined)
  const latest = (items: Follow[]) => items.sort((a, b) => b.closed!.at.localeCompare(a.closed!.at))[0]
  const follow = latest(follows.filter(item => item.own)) ?? latest(follows)
  if ((outcome !== 'merged' && outcome !== 'closed') || !follow) return []
  const number = pullNumber(follow.thread)!
  // The notice links the pull request in its own repository; a bare follow thread names the one passed in.
  const url = githubPage(threadRepository(follow.thread.slice(SOURCE.length + 1), repository), number, true)
  const chinese = /\p{Script=Han}/u.test(request) && !/[\p{Script=Hiragana}\p{Script=Katakana}]/u.test(request)
  const text = chinese
    ? outcome === 'merged' ? `[PR #${number}](${url}) 已合并。` : `[PR #${number}](${url}) 已关闭，未合并。`
    : outcome === 'merged' ? `[PR #${number}](${url}) has merged.` : `[PR #${number}](${url}) was closed without merging.`
  // GitHub timelines and linked issues already show the merge or closure, so GitHub channels are skipped.
  return ticket.channels.filter(channel => channel.source !== SOURCE).map(channel => ({
    id: key('pr-terminal', String(number), channel.source, JSON.stringify(channel.address), outcome), channel, text, kind: 'notice', ticketId: ticket.id }))
}
