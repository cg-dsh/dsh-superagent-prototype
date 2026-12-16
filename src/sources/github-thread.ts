/**
 * Identifies a GitHub thread across repositories.
 *
 * The deployment's primary repository keeps the bare number it has always used (`github:14`), so stored threads, cursors and
 * links stay valid; any further repository is qualified (`github:owner/name#14`). A bare id therefore always means the
 * primary repository, which is the only reading that keeps existing state unambiguous.
 */

/** The address of a thread in `repository`, bare for the primary repository and `owner/name#n` otherwise. */
export function githubThreadId(repository: string, number: number, primary: string): string {
  return sameRepository(repository, primary) ? String(number) : `${repository}#${number}`
}

/** The Issue or PR number a thread id names, in either form. */
export function threadNumber(id: string): number {
  const hash = id.lastIndexOf('#')
  return Number(hash === -1 ? id : id.slice(hash + 1))
}

/** The repository a thread id names, falling back to the primary for the bare form. */
export function threadRepository(id: string, primary: string): string {
  const hash = id.lastIndexOf('#')
  return hash === -1 ? primary : id.slice(0, hash)
}
/**
 * The repository any GitHub thread id names, including the default branch's CI thread (`ci:<branch>` for the primary,
 * `ci:<owner/name>#<branch>` for another repository).
 */
export function threadRepositoryOf(id: string, primary: string): string {
  return threadRepository(id.startsWith('ci:') ? id.slice(3) : id, primary)
}

/** True when two `owner/name` values name the same repository, ignoring case as GitHub does. */
export function sameRepository(left: string, right: string): boolean {
  return left.trim().toLowerCase() === right.trim().toLowerCase()
}

/** The id of the default branch's CI thread, bare for the primary repository and qualified otherwise. */
export function branchCiThreadId(branch: string, repository: string, primary: string): string {
  return sameRepository(repository, primary) ? `ci:${branch}` : `ci:${repository}#${branch}`
}

/** The Issue or PR number a follow thread names (`github:14` or `github:owner/name#14`), or undefined for another source. */
export function pullNumberFromThread(thread: string, source = 'github'): number | undefined {
  if (!thread.startsWith(`${source}:`)) return undefined
  const number = threadNumber(thread.slice(source.length + 1))
  return Number.isFinite(number) && number > 0 ? number : undefined
}

/** The Thread key an Issue or PR carries, in the source's key space. */
export function githubThreadKey(repository: string, number: number, primary: string): string {
  return `github:${githubThreadId(repository, number, primary)}`
}

/** One GitHub Issue a Ticket covers: followed Issue threads and Channel Issues, with the Thread and repository they name. */
export interface CoveredIssueThread { number: number; repository: string; threadId: string }
/**
 * The Issues a Ticket covers, in follows-then-channels order: followed Issue Threads (never a PR thread, `ci:` thread or
 * the excluded PR thread) plus its Channel Issues, deduplicated by thread id. Used by accept and PR bind to read each
 * covered Issue once for its state/status facts, and by sub-issue linking.
 */
export function coveredIssueThreads(ctx: { threads: { get(key: string): { meta: Record<string, unknown> } | undefined } },
  ticket: { channels?: readonly import('../core/index.ts').ChannelRef[]; follows?: readonly import('../core/index.ts').Follow[] },
  primary: string, excludeThreadId?: string): CoveredIssueThread[] {
  const found = new Map<string, CoveredIssueThread>()
  const add = (threadId: string, number: number) => {
    if (!threadId || threadId === excludeThreadId || !Number.isFinite(number) || number <= 0 || found.has(threadId)) return
    found.set(threadId, { number, repository: threadRepository(threadId, primary), threadId })
  }
  for (const follow of ticket.follows ?? []) {
    const id = follow.thread.startsWith('github:') ? follow.thread.slice('github:'.length) : follow.thread
    if (id.startsWith('ci:') || ctx.threads.get(`github:${id}`)?.meta.isPr === true) continue
    add(id, threadNumber(id))
  }
  for (const channel of ticket.channels ?? []) {
    if (channel.source !== 'github' || (channel.address.url ?? '').includes('/pull/')) continue
    const id = channel.thread.startsWith('github:') ? channel.thread.slice('github:'.length) : channel.thread
    add(id, Number(channel.address.number))
  }
  return [...found.values()]
}

/** One PR a Ticket follows, with the Thread and repository it names. */
export interface CoveredPullThread { number: number; repository: string; threadId: string }
/**
 * The PR Threads a Ticket follows, in follow order, excluding the PR currently binding. A thread counts as a PR when its
 * meta says so or its URL is a pull URL; Channel PRs are included as well. Used to read each followed PR's state once.
 */
export function coveredPullThreads(ctx: { threads: { get(key: string): { meta: Record<string, unknown> } | undefined } },
  ticket: { channels?: readonly import('../core/index.ts').ChannelRef[]; follows?: readonly import('../core/index.ts').Follow[] },
  primary: string, excludeThreadId?: string): CoveredPullThread[] {
  const found = new Map<string, CoveredPullThread>()
  const add = (threadId: string, number: number) => {
    if (!threadId || threadId === excludeThreadId || !Number.isFinite(number) || number <= 0 || found.has(threadId)) return
    found.set(threadId, { number, repository: threadRepository(threadId, primary), threadId })
  }
  for (const follow of ticket.follows ?? []) {
    const id = follow.thread.startsWith('github:') ? follow.thread.slice('github:'.length) : follow.thread
    if (id.startsWith('ci:')) continue
    const meta = ctx.threads.get(`github:${id}`)?.meta
    const pr = meta?.isPr === true || (typeof meta?.url === 'string' && /\/pull\/\d+/.test(meta.url))
    if (!pr) continue
    add(id, threadNumber(id))
  }
  for (const channel of ticket.channels ?? []) {
    if (channel.source !== 'github' || !(channel.address.url ?? '').includes('/pull/')) continue
    const id = channel.thread.startsWith('github:') ? channel.thread.slice('github:'.length) : channel.thread
    add(id, Number(channel.address.number))
  }
  return [...found.values()]
}
