/**
 * GitHub's first-class Issue status (planning status), which is independent of a Projects (v2) column: accepting a Ticket
 * from an Issue states it "In progress", and moving a merged pull request's Issues to the test column states them
 * "In review". A failed write is a fact on the Thread, never a failed accept or merge, and a 404 or 410 settles it
 * quietly because the Issue or its project item is gone.
 */
import { z } from 'zod'
import type { ThreadFact, Ticket, Trigger } from '../core/index.ts'
import { CliError, type Commands } from '../infra/commands.ts'
import type { SourceContext } from './host.ts'
import { moveIssuesToStatus } from './github-projects.ts'
import { SOURCE } from './github-trigger.ts'
import { coveredIssueThreads, coveredPullThreads, githubThreadKey, threadRepository, type CoveredIssueThread, type CoveredPullThread } from './github-thread.ts'
import { KV } from '../kv.ts'
import type { GithubConfig } from './github.ts'

/** One status a repository offers for its Issues. */
export interface PlanningStatus { readonly id: number; readonly name: string; readonly category: string }

/**
 * The planning statuses GitHub offers today, in display order. They are the same in every repository and their ids are
 * stable, so the Source names them here rather than reading each repository's list. If GitHub lets a repository customise
 * its statuses, this table becomes a per-repository `GET planning-statuses` read and the names become settings.
 */
export const PLANNING_STATUSES: readonly PlanningStatus[] = [
  { id: 2, name: 'Backlog', category: 'backlog' },
  { id: 3, name: 'Todo', category: 'planned' },
  { id: 4, name: 'In progress', category: 'started' },
  { id: 8, name: 'In review', category: 'started' },
  { id: 5, name: 'Done', category: 'completed' },
  { id: 6, name: 'Not planned', category: 'not_planned' },
  { id: 7, name: 'Duplicate', category: 'duplicate' },
]
export const ISSUE_STATUS_IN_PROGRESS = 4
export const ISSUE_STATUS_IN_REVIEW = 8
/** The status with this id, or a placeholder that names the id when GitHub adds one this table does not know yet. */
export function planningStatus(id: number): PlanningStatus {
  return PLANNING_STATUSES.find(item => item.id === id) ?? { id, name: `status ${id}`, category: 'unknown' }
}

/** One Issue and the repository whose status and project item a move reads. */
export interface IssueRef { readonly number: number; readonly repository: string }

/** One line per Issue, for the Thread's facts. */
export interface StatusWrite {
  readonly lines: string[]
  /** True when every status was written. */
  readonly ok: boolean
  /** A 404 or 410 settled the target: the Issue was deleted or transferred, so asking again cannot help. */
  readonly gone: boolean
  /** A failure retrying could fix. */
  readonly failed: boolean
}

const IssueState = z.looseObject({ state: z.string(),
  status: z.looseObject({ name: z.string(), category: z.string() }).nullish() })
/** True when an Issue's own state is finished: closed, or its status category is completed or not planned. */
const finishedIssue = (issue: z.infer<typeof IssueState>): boolean => issue.state === 'closed'
  || issue.status?.category === 'completed' || issue.status?.category === 'not_planned'

export const failureMessage = (error: unknown): string => error instanceof Error ? error.message : String(error)
/** True when GitHub says the target is settled: 404 (missing or transferred) or 410 (deleted), never a retryable failure. */
export const statusTargetGone = (error: unknown): boolean => error instanceof CliError && (error.code === 404 || error.code === 410)

/** The fact a status move states on a Thread; `problem` when a write failed for a reason a retry could fix. */
export const projectStatusFact = (value: string, problem = false): ThreadFact =>
  ({ label: { zh: '项目状态', en: 'Project status' }, value, ...problem ? { problem: true as const } : {} })
export const issueStatusFact = (value: string, problem = false): ThreadFact =>
  ({ label: { zh: 'Issue 状态', en: 'Issue status' }, value, ...problem ? { problem: true as const } : {} })

/**
 * The fact describing a status result. A gone target reads as `missing` (such as "Merged" after a merge) without a
 * problem mark; only a failure a retry could fix is red.
 */
export function statusWriteFact(fact: (value: string, problem?: boolean) => ThreadFact, write: StatusWrite,
  missing = 'Not found on GitHub'): ThreadFact {
  if (write.failed) return fact(`failed: ${write.lines.join('; ')}`, true)
  if (write.gone) return fact(missing)
  return fact(write.lines.join('; '))
}

/** The command layer of one repository, so an Issue's REST write resolves under its own repository. */
export const commandsFor = (ctx: SourceContext, repository: string): Commands =>
  ctx.scope?.(repository)?.commands ?? ctx.commands.for(repository)

/**
 * Sets one Issue's status. The REST parameter GitHub documents for `PATCH /repos/{owner}/{repo}/issues/{issue_number}` is
 * `status`, the status's display name; there is no `status_id` on Issues (the OpenAPI description has a `status_id` only
 * for deployment statuses), so the name the table gives is sent.
 */
export async function setIssueStatus(commands: Commands, issue: number, status: PlanningStatus): Promise<void> {
  await commands.api(z.unknown(), `issues/${issue}`, '--method', 'PATCH', '-f', `status=${status.name}`)
}
/** Sets the status on each Issue; one that fails is reported in its line and does not stop the others. */
export async function setIssuesStatus(commands: Commands, issues: readonly number[], status: PlanningStatus): Promise<StatusWrite> {
  const lines: string[] = []
  let gone = false
  let failed = false
  for (const issue of issues) {
    try {
      // Read the Issue first: a finished Issue must not be pulled back to In review either. The board guard and this one
      // are independent, because a project column and the Issue's own status need not agree.
      const current = await commands.api(IssueState, `issues/${issue}`)
      if (finishedIssue(current)) {
        lines.push(`Issue: already ${current.status?.name ?? current.state}`)
        continue
      }
      await setIssueStatus(commands, issue, status)
      lines.push(`Issue: ${status.name}`)
    } catch (error) {
      if (statusTargetGone(error)) gone = true
      else failed = true
      lines.push(`Issue: ${status.name} failed: ${failureMessage(error)}`)
    }
  }
  return { lines, ok: !gone && !failed, gone, failed }
}

/** Facts recorded on an Issue Thread whenever the Issue is read, so every linked Issue badge can show state and status. */
export function issueStateFacts(issue: { state?: string | null; status?: { name?: string | null; category?: string | null } | null }):
  Record<string, ThreadFact> {
  const facts: Record<string, ThreadFact> = {}
  if (issue.state) facts.state = { label: { zh: '状态', en: 'State' }, value: issue.state }
  if (issue.status?.name) {
    facts.issueStatus = issueStatusFact(`Issue: ${issue.status.name}`)
    if (issue.status.category) facts.issueStatusCategory = { label: { zh: 'Issue 状态类别', en: 'Issue status category' },
      value: issue.status.category }
  }
  return facts
}
/** The state fact a PR read records on its Thread: merged, closed or open. */
export const pullStateFact = (pr: { state?: string | null; merged?: boolean | null }): ThreadFact =>
  ({ label: { zh: '状态', en: 'State' }, value: pr.merged ? 'merged' : pr.state ?? 'open' })
/** One Issue read for the covered-set facts, including the fields sub-issue linking needs. */
const IssueDetails = z.looseObject({ id: z.number().nullish(), state: z.string().nullish(),
  status: z.looseObject({ name: z.string().nullish(), category: z.string().nullish() }).nullish(),
  parent: z.looseObject({ number: z.number().nullish() }).nullish() })
export type IssueDetailsView = z.infer<typeof IssueDetails>
export interface IssueRead { value?: IssueDetailsView; error?: unknown }
/**
 * Reads one covered Issue's state/status at most once per Thread: a durable marker guards the attempt, and an existing
 * `state` fact (from a sweep or accept) also skips the read. The marker is set after the attempt whatever its outcome,
 * so a failed read is not repeated on every poll; the sweep backfill still refreshes the facts on later reads.
 */
export async function readIssueFactsOnce(ctx: SourceContext, issue: CoveredIssueThread): Promise<IssueRead | undefined> {
  const marker = KV.github.issueFacts(issue.threadId)
  if (ctx.state.get(marker) === true) return undefined
  const key = `${SOURCE}:${issue.threadId}`
  const facts = ctx.threads.get(key)?.meta.facts
  if (facts && typeof facts === 'object' && Object.hasOwn(facts, 'state')) {
    ctx.state.set(marker, true)
    return undefined
  }
  try {
    const value = await commandsFor(ctx, issue.repository).api(IssueDetails, `issues/${issue.number}`)
    const recorded = issueStateFacts(value)
    if (Object.keys(recorded).length) ctx.threads.describe(key, { facts: recorded })
    ctx.state.set(marker, true)
    return { value }
  } catch (error) {
    ctx.state.set(marker, true)
    return { error }
  }
}
/** Reads every Issue a Ticket covers once for its state/status facts (used at accept and PR bind). */
export async function recordCoveredIssueFacts(ctx: SourceContext, ticket: { channels?: Ticket['channels']; follows?: Ticket['follows'] },
  primary: string, excludeThreadId?: string): Promise<void> {
  for (const issue of coveredIssueThreads(ctx, ticket, primary, excludeThreadId)) await readIssueFactsOnce(ctx, issue)
}
const PullDetails = z.looseObject({ state: z.string(), merged: z.boolean().nullish() })
/**
 * Reads one followed PR's state at most once per Thread: marker-guarded, skipping when a `state` fact already exists,
 * and setting the marker after the attempt whatever its outcome. Returns the state fact value when read.
 */
export async function readPullFactsOnce(ctx: SourceContext, pull: CoveredPullThread): Promise<ThreadFact | undefined> {
  const marker = KV.github.pullFacts(pull.threadId)
  if (ctx.state.get(marker) === true) return undefined
  const key = `${SOURCE}:${pull.threadId}`
  const facts = ctx.threads.get(key)?.meta.facts
  if (facts && typeof facts === 'object' && Object.hasOwn(facts, 'state')) {
    ctx.state.set(marker, true)
    return undefined
  }
  try {
    const value = await commandsFor(ctx, pull.repository).api(PullDetails, `pulls/${pull.number}`)
    const fact = pullStateFact(value)
    ctx.threads.describe(key, { facts: { state: fact } })
    ctx.state.set(marker, true)
    return fact
  } catch {
    ctx.state.set(marker, true)
    return undefined
  }
}
/** Reads every PR a Ticket follows once for its state fact (used at accept and PR bind). */
export async function recordCoveredPullFacts(ctx: SourceContext, ticket: { channels?: Ticket['channels']; follows?: Ticket['follows'] },
  primary: string, excludeThreadId?: string): Promise<void> {
  for (const pull of coveredPullThreads(ctx, ticket, primary, excludeThreadId)) await readPullFactsOnce(ctx, pull)
}
/** The Issue a Ticket was accepted from: its origin Trigger's Issue, and the repository that thread names. */
export interface IssueTarget extends IssueRef { readonly thread: string }

/** The Issue a Trigger points at, or undefined for a pull request, a CI thread, another Source, or no channel. */
export function issueTarget(trigger: Trigger | undefined, primary: string): IssueTarget | undefined {
  if (trigger?.source !== SOURCE || trigger.meta.isPr === true || trigger.meta.ci === true || !trigger.channel) return undefined
  const number = Number(trigger.channel.address.number)
  const thread = trigger.channel.thread.startsWith(`${SOURCE}:`) ? trigger.channel.thread.slice(SOURCE.length + 1) : undefined
  if (!thread || !Number.isFinite(number) || number <= 0) return undefined
  return { number, repository: threadRepository(thread, primary), thread }
}
/**
 * States a just-accepted Ticket on the Issue it came from: the "In progress" status, and its project item in the column
 * the setting names. The Runtime calls it after the accept's transaction, so its remote writes never delay or fail the
 * accept; each result, a failure included, becomes a fact on the Issue's Thread. The Issue's own repository scopes every
 * request, so a Ticket accepted in another repository never falls back to the primary one.
 */
export async function acceptedTask(ctx: SourceContext, ticket: Pick<Ticket, 'origin'> & Partial<Pick<Ticket, 'channels' | 'follows'>>): Promise<void> {
  const config = ctx.config<GithubConfig>(SOURCE)
  if (!config) return
  const target = issueTarget(ctx.triggers.get(ticket.origin.triggerId), ctx.deployment.repository)
  if (!target) {
    await recordCoveredIssueFacts(ctx, ticket, ctx.deployment.repository)
    await recordCoveredPullFacts(ctx, ticket, ctx.deployment.repository)
    return
  }
  await readIssueFactsOnce(ctx, { number: target.number, repository: target.repository, threadId: target.thread })
  await recordCoveredIssueFacts(ctx, ticket, ctx.deployment.repository)
  await recordCoveredPullFacts(ctx, ticket, ctx.deployment.repository)
  const commands = commandsFor(ctx, target.repository)
  const thread = githubThreadKey(target.repository, target.number, ctx.deployment.repository)
  const column = config.projectStatusInProgress.trim()
  if (column) {
    try {
      const moved = await moveIssuesToStatus(commands, target.repository, [target.number], column)
      if (moved.lines.length) ctx.threads.describe(thread, { facts: { projectStatus: projectStatusFact(moved.lines.join('; '), !moved.ok) } })
    } catch (error) {
      ctx.threads.describe(thread, { facts: { projectStatus: statusTargetGone(error)
        ? projectStatusFact('Not found on GitHub') : projectStatusFact(`failed: ${failureMessage(error)}`, true) } })
    }
  }
  // A board that has no matching column must not keep the Issue from stating that work started.
  try {
    const written = await setIssuesStatus(commands, [target.number], planningStatus(ISSUE_STATUS_IN_PROGRESS))
    if (written.lines.length) ctx.threads.describe(thread, { facts: { issueStatus: statusWriteFact(issueStatusFact, written) } })
  } catch (error) {
    ctx.threads.describe(thread, { facts: { issueStatus: statusTargetGone(error)
      ? issueStatusFact('Not found on GitHub') : issueStatusFact(`failed: ${failureMessage(error)}`, true) } })
  }
}
