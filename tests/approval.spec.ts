import { afterEach, expect, it, vi } from 'vitest'
import type { ThreadFact, Ticket } from '../src/core/index.ts'
import { CliError, Commands } from '../src/infra/commands.ts'
import { KV } from '../src/kv.ts'
import { approvePull, moveToStatus } from '../src/sources/github-pull.ts'
import { approvedReview, commentTrigger, type GithubComment } from '../src/sources/github-trigger.ts'
import type { SourceContext } from '../src/sources/host.ts'
import { testDeployment } from './fixtures/deployment.ts'

const deployment = testDeployment({ repository: 'acme/widgets', repositories: ['acme/widgets', 'acme/other'] })
const commands = (repository?: string): Commands => new Commands(() => deployment, {}, new AbortController().signal, repository)
afterEach(() => vi.restoreAllMocks())

/** Records every `gh api` call and answers it with `answer`, which sees the resolved path and its flags. */
function stub(answer: (path: string, args: string[]) => unknown): string[][] {
  const calls: string[][] = []
  vi.spyOn(Commands.prototype, 'run').mockImplementation(async (_program, args) => {
    calls.push(args)
    return JSON.stringify(answer(args[1] ?? '', args) ?? {})
  })
  return calls
}
const issueChannel = (number: number) => ({ source: 'github', thread: `github:acme/other#${number}`,
  address: { number: String(number), url: `https://github.com/acme/other/issues/${number}` } })
/** An open Ticket following each of `follows`, with the Channel Issues it names. */
const ticket = (follows: string[], channels: number[] = []): Ticket => ({ id: 't1', title: 'Weight calculations', decisionId: 'd',
  mandate: { strength: 'explicit', policyVersion: 'v', basis: { via: 'listed' }, actor: { source: 'github', id: 'alice' }, scope: '' },
  channels: channels.map(issueChannel), assignments: [], inputs: [], undelivered: [], createdAt: '', updatedAt: '',
  origin: { triggerId: 'x', triggerIds: ['x'] }, follows: follows.map(thread => ({ thread, own: false })) }) as unknown as Ticket
interface Described { key: string; facts: Record<string, ThreadFact | null> }
/** A SourceContext whose board move is answered by `answer`, with the Thread facts recorded and a durable state map. */
function context(tickets: Ticket[], projectStatus = 'test') {
  const described: Described[] = []
  const stateStore = new Map<string, unknown>()
  const make = (repository: string, layer: Commands): SourceContext => ({
    repository, deployment, commands: layer,
    config: () => ({ projectStatus }),
    tickets: { open: () => tickets },
    threads: { describe: (key: string, patch: { facts?: Record<string, ThreadFact | null> }) => {
      described.push({ key, facts: patch.facts ?? {} })
    } },
    state: { get: (key: string) => stateStore.get(key), set: (key: string, value: unknown) => {
      if (value === undefined) stateStore.delete(key)
      else stateStore.set(key, value)
    } },
  }) as unknown as SourceContext
  const primary = make('acme/widgets', commands('acme/widgets'))
  ;(primary as { scope?: (target: string) => SourceContext }).scope = target =>
    target.toLowerCase() === 'acme/widgets' ? primary : make(target, commands(target))
  return { ctx: primary, described, stateStore }
}
/** Every fact written for one Thread, later writes winning as the Store keeps them. */
const factsAt = (described: Described[], key: string): Record<string, ThreadFact | null> =>
  described.filter(item => item.key === key).reduce((all, item) => ({ ...all, ...item.facts }), {})
const patchPaths = (calls: string[][]): string[] => calls.flatMap(args => args[1]?.startsWith('repos/') && args.includes('PATCH')
  ? [args[1]!] : []).sort()
/** A project item read for the `n=` variable, whose Status is `current`. */
const projectItem = (args: string[]) => {
  const number = Number(args.find(arg => arg.startsWith('n='))?.slice(2))
  return { data: { repository: { issue: { number, projectItems: { nodes: [{ id: `item-${number}`,
    project: { id: 'project-1', number: 1, title: 'Catglobe issues' },
    fieldValues: { nodes: [{ name: current, optionId: 'backlog', field: { id: 'field-1', name: 'Status',
      options: [{ id: 'backlog', name: 'Backlog' }, { id: 'testing', name: 'Testing/Waiting for test' }] } }] } }] } } } } }
}
let current = 'Backlog'
/** What the Issue status read answers for an open Issue. */
const OPEN_ISSUE = { state: 'open', status: { name: 'In progress', category: 'started' } }
/** Answers a project item read with the current column, an Issue read as open, and a status PATCH with an empty object. */
const board = (path: string, args: string[]) => {
  if (/\/issues\/\d+$/.test(path) && !args.includes('PATCH')) return OPEN_ISSUE
  if (path !== 'graphql') return {}
  const query = args.find(arg => arg.startsWith('query=')) ?? ''
  return query.includes('projectItems') ? projectItem(args) : {}
}
const ref = { number: 42, isPr: true, thread: 'acme/other#42' }
const marker = KV.github.approval(ref.thread, 4)

it('moves the followed Issues and the Channel Issues on a human approval, scoped to the PR repository', async () => {
  current = 'Backlog'
  const calls = stub(board)
  const { ctx, described, stateStore } = context([ticket(['github:acme/other#1557', 'github:acme/other#1589', 'github:acme/other#42'],
    [1600])])
  await approvePull(ctx, ref, 4)
  // The followed Issues and the Channel Issue move, each in the PR's own repository; the PR itself does not.
  expect(patchPaths(calls).filter(path => path.includes('/issues/'))).toEqual([
    'repos/acme/other/issues/1557', 'repos/acme/other/issues/1589', 'repos/acme/other/issues/1600'])
  expect(calls.some(args => args[1]?.startsWith('repos/acme/widgets/'))).toBe(false)
  const reads = calls.filter(args => args[1] === 'graphql' && args.join(' ').includes('projectItems'))
  expect(reads.length).toBe(3)
  for (const read of reads) {
    expect(read.join(' ')).toContain('owner=acme')
    expect(read.join(' ')).toContain('repo=other')
  }
  expect(factsAt(described, 'github:acme/other#42').issueStatus).toMatchObject({ value: 'Issue: In review; Issue: In review; Issue: In review' })
  expect(factsAt(described, 'github:acme/other#42').projectStatus).toMatchObject({ value: expect.stringContaining('Project: Backlog → Testing/Waiting for test') })
  expect(stateStore.get(marker)).toBe(true)
})

it('moves once for a review that is read twice', async () => {
  current = 'Testing/Waiting for test'
  const calls = stub(board)
  const { ctx, stateStore } = context([ticket(['github:acme/other#42', 'github:acme/other#1557'])])
  await approvePull(ctx, ref, 4)
  const first = calls.length
  await approvePull(ctx, ref, 4)
  expect(calls.length).toBe(first)
  expect(stateStore.get(marker)).toBe(true)
})

it('is idempotent with a later merge: the same column and status, one fact of each kind, no error', async () => {
  current = 'Backlog'
  const calls = stub(board)
  const { ctx, described } = context([ticket(['github:acme/other#42', 'github:acme/other#1557'])])
  await approvePull(ctx, ref, 4)
  current = 'Testing/Waiting for test'
  await moveToStatus(ctx, 'github:acme/other#42', [{ number: 1557, repository: 'acme/other' }])
  const facts = factsAt(described, 'github:acme/other#42')
  expect(facts.projectStatus).toMatchObject({ value: 'Project: already Testing/Waiting for test' })
  expect(facts.issueStatus).toMatchObject({ value: 'Issue: In review' })
  expect(Object.keys(described.reduce<Record<string, unknown>>((all, item) => ({ ...all, ...item.facts }), {})).sort())
    .toEqual(['issueStatus', 'projectStatus'])
  expect(calls.filter(args => args.includes('PATCH')).map(args => args[1])).toEqual([
    'repos/acme/other/issues/1557', 'repos/acme/other/issues/1557'])
})

it('skips a followed Issue GitHub no longer has, without a problem fact, and moves the others', async () => {
  current = 'Backlog'
  stub((path, args) => {
    if (path === 'graphql' && args.join(' ').includes('n=1589')) throw new CliError('Not Found', 404)
    // The Issue read and its status write are gone too.
    if (path === 'repos/acme/other/issues/1589') throw new CliError('Not Found', 404)
    return board(path, args)
  })
  const { ctx, described } = context([ticket(['github:acme/other#42', 'github:acme/other#1557', 'github:acme/other#1589'])])
  await approvePull(ctx, ref, 4)
  expect(factsAt(described, 'github:acme/other#42').projectStatus).toMatchObject({ value: 'Not found on GitHub' })
  expect(factsAt(described, 'github:acme/other#42').issueStatus).toMatchObject({ value: 'Not found on GitHub' })
  expect(factsAt(described, 'github:acme/other#42').projectStatus).not.toHaveProperty('problem')
  expect(factsAt(described, 'github:acme/other#42').issueStatus).not.toHaveProperty('problem')
})

it('never moves an Issue backwards out of Done, by approval either, and still states the open Issue In review', async () => {
  current = 'Done'
  const calls = stub(board)
  const { ctx, described } = context([ticket(['github:acme/other#42', 'github:acme/other#1557'])])
  await approvePull(ctx, ref, 4)
  expect(calls.some(args => args.join(' ').includes('updateProjectV2ItemFieldValue'))).toBe(false)
  expect(factsAt(described, 'github:acme/other#42').projectStatus).toEqual(expect.objectContaining({ value: 'Project: already Done' }))
  expect(factsAt(described, 'github:acme/other#42').projectStatus).not.toHaveProperty('problem')
  expect(factsAt(described, 'github:acme/other#42').issueStatus).toMatchObject({ value: 'Issue: In review' })
})

it('leaves a finished Issue status alone on approval, and still moves an Issue with no project item', async () => {
  current = 'Backlog'
  const finished = stub((path, args) => {
    if (path === 'repos/acme/other/issues/1557' && !args.includes('PATCH')) return { state: 'closed', status: { name: 'Done', category: 'completed' } }
    return board(path, args)
  })
  const one = context([ticket(['github:acme/other#42', 'github:acme/other#1557'])])
  await approvePull(one.ctx, ref, 4)
  expect(finished.some(args => args.includes('PATCH'))).toBe(false)
  expect(factsAt(one.described, 'github:acme/other#42').issueStatus).toMatchObject({ value: 'Issue: already Done' })
  expect(factsAt(one.described, 'github:acme/other#42').issueStatus).not.toHaveProperty('problem')
  vi.restoreAllMocks()
  // An Issue with no project item is not finished, so it still receives its status.
  const calls = stub((path, args) => {
    if (path === 'graphql' && args.join(' ').includes('projectItems')) {
      return { data: { repository: { issue: { projectItems: { nodes: [] } } } } }
    }
    return board(path, args)
  })
  const two = context([ticket(['github:acme/other#42', 'github:acme/other#1559'])])
  await approvePull(two.ctx, ref, 4)
  expect(calls.some(args => args[1] === 'repos/acme/other/issues/1559' && args.includes('PATCH'))).toBe(true)
  expect(factsAt(two.described, 'github:acme/other#42').projectStatus).toMatchObject({ value: 'Project: not on a project' })
  expect(factsAt(two.described, 'github:acme/other#42').issueStatus).toMatchObject({ value: 'Issue: In review' })
})

it('does nothing when projectStatus names no column', async () => {
  const calls = stub(board)
  const { ctx, described } = context([ticket(['github:acme/other#42', 'github:acme/other#1557'])], '')
  await approvePull(ctx, ref, 4)
  expect(calls).toEqual([])
  expect(described).toEqual([])
})

it('acts only on a human APPROVED review, never a bot, the agent, or another review state', () => {
  const review = (state: string, login: string, type: string): GithubComment => ({ id: 8, state, commit_id: 'abc',
    user: { login, type }, submitted_at: '2026-09-02T00:00:00Z' })
  const gate = (comment: GithubComment) => approvedReview(comment, 'review',
    commentTrigger(comment, { number: 9, isPr: true }, 'review', 'agent-bot').human)
  expect(gate(review('APPROVED', 'carol', 'User'))).toBe(true)
  expect(gate(review('APPROVED', 'renovate[bot]', 'Bot'))).toBe(false)
  expect(gate(review('APPROVED', 'agent-bot', 'User'))).toBe(false)
  expect(gate(review('CHANGES_REQUESTED', 'carol', 'User'))).toBe(false)
  expect(gate(review('COMMENTED', 'carol', 'User'))).toBe(false)
  expect(approvedReview(review('APPROVED', 'carol', 'User'), 'conversation', true)).toBe(false)
})
