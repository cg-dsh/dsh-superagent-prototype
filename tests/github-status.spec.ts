import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ThreadFact, Ticket, Trigger } from '../src/core/index.ts'
import { CliError, Commands } from '../src/infra/commands.ts'
import { moveToStatus } from '../src/sources/github-pull.ts'
import { acceptedTask, ISSUE_STATUS_IN_PROGRESS, ISSUE_STATUS_IN_REVIEW, PLANNING_STATUSES, planningStatus, setIssuesStatus } from '../src/sources/github-status.ts'
import type { SourceContext } from '../src/sources/host.ts'
import { testDeployment } from './fixtures/deployment.ts'

const deployment = testDeployment({ repository: 'acme/widgets', repositories: ['acme/widgets', 'acme/other'] })
/** A Command layer for one repository; `run` is stubbed per test, so no process starts. */
const commands = (repository?: string): Commands =>
  new Commands(() => deployment, {}, new AbortController().signal, repository)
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

/** An Issue Trigger on `thread`; a qualified thread names its own repository. */
function issueTrigger(thread: string, number: number, meta: Record<string, unknown> = {}): Trigger {
  const repository = thread.includes('#') ? thread.slice(0, thread.lastIndexOf('#')) : 'acme/widgets'
  return { id: `t-${thread}`, source: 'github', threads: [{ source: 'github', id: thread }], actor: { source: 'github', id: 'alice' },
    human: true, at: '2026-09-02T00:00:00Z', text: 'Fix the margin',
    channel: { source: 'github', thread: `github:${thread}`, address: { number: String(number), url: `https://github.com/${repository}/issues/${number}` } },
    meta: { number, isPr: false, kind: 'issue', ...meta } }
}
const ticketFor = (thread: string): Ticket => ({ origin: { triggerId: `t-${thread}`, triggerIds: [`t-${thread}`] } } as unknown as Ticket)

interface Described { key: string; facts: Record<string, ThreadFact | null> }
/** A SourceContext with a fake Thread store; `scope` resolves another repository the way `sourceContextOf` does. */
function context(trigger: Trigger | undefined, config: Record<string, unknown> = {}) {
  const described: Described[] = []
  const stateStore = new Map<string, unknown>()
  const make = (repository: string, layer: Commands): SourceContext => ({
    repository, deployment, commands: layer,
    config: () => ({ repository: 'acme/widgets', repositories: ['acme/widgets', 'acme/other'], projectStatus: 'test',
      projectStatusInProgress: 'In Progress', ...config }),
    triggers: { get: () => trigger, latest: () => undefined },
    state: { get: (key: string) => stateStore.get(key), set: (key: string, value: unknown) => {
      if (value === undefined) stateStore.delete(key)
      else stateStore.set(key, value)
    } },
    threads: { get: () => undefined, subscribed: () => [], describe: (key: string, description: { facts?: Record<string, ThreadFact | null> }) => {
      described.push({ key, facts: description.facts ?? {} })
    }, patch: () => {} },
  }) as unknown as SourceContext
  const primary = make('acme/widgets', commands('acme/widgets'))
  ;(primary as { scope?: (target: string) => SourceContext }).scope = target =>
    target.toLowerCase() === 'acme/widgets' ? primary : make(target, commands(target))
  return { ctx: primary, described }
}
/** Every fact written for one Thread, in the order it was written. */
const factsAt = (described: Described[], key: string): Record<string, ThreadFact | null> =>
  described.filter(item => item.key === key).reduce((all, item) => ({ ...all, ...item.facts }), {})

/** What a project's item query answers, with one Status field whose options are `options`. */
const items = (options: { id: string; name: string }[], current: string) => ({ data: { repository: { issue: { projectItems: { nodes: [
  { id: 'item-1', project: { id: 'project-1', number: 1, title: 'Roadmap' },
    fieldValues: { nodes: [{ name: current, optionId: options[0]!.id, field: { id: 'field-1', name: 'Status', options } }] } },
] } } } } })
const ACCEPT_COLUMNS = [{ id: 'backlog', name: 'Backlog' }, { id: 'progress', name: 'In Progress' }]
const TEST_COLUMNS = [{ id: 'backlog', name: 'Backlog' }, { id: 'testing', name: 'Testing/Waiting for test' }]
/** What the Issue status read answers for an open Issue. */
const OPEN_ISSUE = { state: 'open', status: { name: 'In progress', category: 'started' } }
/** Answers the project item query with `project`, an Issue read with an open Issue, and every other call with an empty object. */
const project = (project: unknown) => (path: string, args: string[]) => {
  if (/\/issues\/\d+$/.test(path) && !args.includes('PATCH')) return OPEN_ISSUE
  if (path !== 'graphql' && !path.endsWith('/graphql')) return {}
  const query = args.find(arg => arg.startsWith('query=')) ?? ''
  return query.includes('projectItems') ? project : {}
}

it('names the planning statuses GitHub keeps stable, so a status is sent by name and never looked up', () => {
  expect(PLANNING_STATUSES.map(({ id, name, category }) => [id, name, category])).toEqual([
    [2, 'Backlog', 'backlog'], [3, 'Todo', 'planned'], [4, 'In progress', 'started'], [8, 'In review', 'started'],
    [5, 'Done', 'completed'], [6, 'Not planned', 'not_planned'], [7, 'Duplicate', 'duplicate'],
  ])
  expect(planningStatus(ISSUE_STATUS_IN_PROGRESS)).toMatchObject({ id: 4, name: 'In progress', category: 'started' })
  expect(planningStatus(ISSUE_STATUS_IN_REVIEW)).toMatchObject({ id: 8, name: 'In review', category: 'started' })
  expect(planningStatus(99).name).toBe('status 99')
})

describe('accepting a Ticket from a GitHub Issue', () => {
  it('sets the Issue to In progress and its project item to the configured column', async () => {
    const calls = stub(project(items(ACCEPT_COLUMNS, 'Backlog')))
    const { ctx, described } = context(issueTrigger('12', 12))
    await acceptedTask(ctx, ticketFor('12'))
    expect(calls.find(args => args[1] === 'repos/acme/widgets/issues/12' && args.includes('PATCH')))
      .toEqual(['api', 'repos/acme/widgets/issues/12', '--method', 'PATCH', '-f', 'status=In progress'])
    const read = calls.find(args => args[1] === 'graphql' && args.join(' ').includes('projectItems'))
    expect(read?.join(' ')).toContain('owner=acme')
    expect(read?.join(' ')).toContain('repo=widgets')
    expect(calls.find(args => args[1] === 'graphql' && args.join(' ').includes('updateProjectV2ItemFieldValue'))?.join(' '))
      .toContain('option=progress')
    expect(factsAt(described, 'github:12').projectStatus).toMatchObject({ value: 'Project: Backlog → In Progress' })
    expect(factsAt(described, 'github:12').issueStatus).toMatchObject({ value: 'Issue: In progress' })
    expect(factsAt(described, 'github:12').state).toMatchObject({ value: 'open' })
    expect(factsAt(described, 'github:12').issueStatusCategory).toMatchObject({ value: 'started' })
    // The statuses are a constant table: the Source reads no per-repository list.
    expect(calls.some(args => args.join(' ').includes('planning-statuses'))).toBe(false)
  })

  it('scopes every request to the repository of the Ticket\'s own thread', async () => {
    const calls = stub(project(items(ACCEPT_COLUMNS, 'Backlog')))
    const { ctx, described } = context(issueTrigger('acme/other#7', 7))
    await acceptedTask(ctx, ticketFor('acme/other#7'))
    expect(calls.find(args => args[1] === 'repos/acme/other/issues/7' && args.includes('PATCH')))
      .toEqual(['api', 'repos/acme/other/issues/7', '--method', 'PATCH', '-f', 'status=In progress'])
    expect(calls.some(args => args[1] === 'repos/acme/widgets/issues/7')).toBe(false)
    const read = calls.find(args => args[1] === 'graphql' && args.join(' ').includes('projectItems'))
    expect(read?.join(' ')).toContain('owner=acme')
    expect(read?.join(' ')).toContain('repo=other')
    expect(read?.join(' ')).not.toContain('repo=widgets')
    expect(new Set(described.map(item => item.key))).toEqual(new Set(['github:acme/other#7']))
    expect(factsAt(described, 'github:acme/other#7').issueStatus).toMatchObject({ value: 'Issue: In progress' })
  })

  it('leaves a Ticket accepted from a pull request or another Source alone', async () => {
    const calls = stub(() => ({}))
    await acceptedTask(context(issueTrigger('7', 7, { isPr: true })).ctx, ticketFor('7'))
    await acceptedTask(context(undefined).ctx, { origin: { triggerId: 'feishu-1', triggerIds: [] } } as unknown as Ticket)
    expect(calls).toEqual([])
  })
})

describe('the Issue status of a merged PR', () => {
  it('sets each Issue to In review when the project move sends it to the test column', async () => {
    const calls = stub(project(items(TEST_COLUMNS, 'Backlog')))
    const { ctx, described } = context(undefined)
    await moveToStatus(ctx, 'github:42', [{ number: 12, repository: 'acme/widgets' }])
    expect(calls.find(args => args[1] === 'repos/acme/widgets/issues/12' && args.includes('PATCH')))
      .toEqual(['api', 'repos/acme/widgets/issues/12', '--method', 'PATCH', '-f', 'status=In review'])
    const read = calls.find(args => args[1] === 'graphql' && args.join(' ').includes('projectItems'))
    expect(read?.join(' ')).toContain('owner=acme')
    expect(read?.join(' ')).toContain('repo=widgets')
    expect(calls.find(args => args[1] === 'graphql' && args.join(' ').includes('updateProjectV2ItemFieldValue'))?.join(' '))
      .toContain('option=testing')
    expect(factsAt(described, 'github:42').projectStatus).toMatchObject({ value: 'Project: Backlog → Testing/Waiting for test' })
    expect(factsAt(described, 'github:42').issueStatus).toMatchObject({ value: 'Issue: In review' })
  })

  it('records a retryable status failure as a problem fact and still moves the project item', async () => {
    const calls = stub((path, args) => {
      if (path === 'repos/acme/widgets/issues/12' && args.includes('PATCH')) throw new CliError('Server Error', 500)
      return project(items(TEST_COLUMNS, 'Backlog'))(path, args)
    })
    const { ctx, described } = context(undefined)
    await moveToStatus(ctx, 'github:42', [{ number: 12, repository: 'acme/widgets' }])
    expect(calls.some(args => args.join(' ').includes('updateProjectV2ItemFieldValue'))).toBe(true)
    const facts = factsAt(described, 'github:42')
    expect(facts.projectStatus).toMatchObject({ value: expect.stringContaining('→ Testing/Waiting for test') })
    expect(facts.projectStatus).not.toHaveProperty('problem')
    expect(facts.issueStatus).toMatchObject({ problem: true, value: expect.stringContaining('failed:') })
  })

  it('states a gone Issue as Merged, without a problem mark, and still writes its status', async () => {
    stub((path, args) => {
      if (path === 'graphql') throw new CliError('Not Found', 404)
      return project(items(TEST_COLUMNS, 'Backlog'))(path, args)
    })
    const { ctx, described } = context(undefined)
    await moveToStatus(ctx, 'github:42', [{ number: 12, repository: 'acme/widgets' }])
    expect(factsAt(described, 'github:42').projectStatus).toMatchObject({ value: 'Merged' })
    expect(factsAt(described, 'github:42').projectStatus).not.toHaveProperty('problem')
    // The Issue status is independent of the board and is still written.
    expect(factsAt(described, 'github:42').issueStatus).toMatchObject({ value: 'Issue: In review' })
  })

  it('still marks a retryable project failure as a problem', async () => {
    stub((path, args) => {
      if (path === 'graphql') throw new CliError('Server Error', 500)
      return project(items(TEST_COLUMNS, 'Backlog'))(path, args)
    })
    const { ctx, described } = context(undefined)
    await moveToStatus(ctx, 'github:42', [{ number: 12, repository: 'acme/widgets' }])
    expect(factsAt(described, 'github:42').projectStatus).toMatchObject({ problem: true, value: expect.stringContaining('Server Error') })
    expect(factsAt(described, 'github:42').issueStatus).toMatchObject({ value: 'Issue: In review' })
  })

  it('scopes a merged PR of another repository to that repository, for the lookup and the write', async () => {
    const calls = stub(project(items(TEST_COLUMNS, 'Backlog')))
    const { ctx, described } = context(undefined)
    await moveToStatus(ctx, 'github:acme/other#1523', [{ number: 7, repository: 'acme/other' }])
    const read = calls.find(args => args[1] === 'graphql' && args.join(' ').includes('projectItems'))
    expect(read?.join(' ')).toContain('owner=acme')
    expect(read?.join(' ')).toContain('repo=other')
    expect(read?.join(' ')).not.toContain('repo=widgets')
    // The mutation addresses the item the scoped read returned, so it never falls back to the primary repository either.
    expect(calls.find(args => args[1] === 'graphql' && args.join(' ').includes('updateProjectV2ItemFieldValue'))?.join(' '))
      .toContain('item=item-1')
    expect(calls.find(args => args[1] === 'repos/acme/other/issues/7' && args.includes('PATCH')))
      .toEqual(['api', 'repos/acme/other/issues/7', '--method', 'PATCH', '-f', 'status=In review'])
    expect(calls.some(args => args[1] === 'repos/acme/widgets/issues/7')).toBe(false)
    expect(factsAt(described, 'github:acme/other#1523').issueStatus).toMatchObject({ value: 'Issue: In review' })
  })

  it('never moves an Issue backwards out of a finished column, by merge either', async () => {
    const calls = stub(project(items(TEST_COLUMNS, 'Done')))
    const { ctx, described } = context(undefined)
    await moveToStatus(ctx, 'github:42', [{ number: 12, repository: 'acme/widgets' }])
    expect(calls.some(args => args.join(' ').includes('updateProjectV2ItemFieldValue'))).toBe(false)
    expect(factsAt(described, 'github:42').projectStatus).toEqual(expect.objectContaining({ value: 'Project: already Done' }))
    expect(factsAt(described, 'github:42').projectStatus).not.toHaveProperty('problem')
    // The Issue's own status is independent and still goes to In review.
    expect(factsAt(described, 'github:42').issueStatus).toMatchObject({ value: 'Issue: In review' })
  })

  it('leaves a finished Issue status alone, and moves one already in the test column as a no-op', async () => {
    const calls = stub((path, args) => {
      if (/\/issues\/12$/.test(path) && !args.includes('PATCH')) {
        return { state: 'closed', status: { name: 'Done', category: 'completed' } }
      }
      return project(items(TEST_COLUMNS, 'Testing/Waiting for test'))(path, args)
    })
    const { ctx, described } = context(undefined)
    await moveToStatus(ctx, 'github:42', [{ number: 12, repository: 'acme/widgets' }])
    expect(calls.some(args => args.includes('PATCH'))).toBe(false)
    expect(factsAt(described, 'github:42').projectStatus).toMatchObject({ value: 'Project: already Testing/Waiting for test' })
    expect(factsAt(described, 'github:42').issueStatus).toMatchObject({ value: 'Issue: already Done' })
    expect(factsAt(described, 'github:42').issueStatus).not.toHaveProperty('problem')
  })

  it('keeps writing the other Issues when one status write fails, without throwing', async () => {
    stub(path => {
      if (path === 'repos/acme/widgets/issues/7') throw new Error('nope')
      return OPEN_ISSUE
    })
    const written = await setIssuesStatus(commands('acme/widgets'), [7, 8], planningStatus(ISSUE_STATUS_IN_REVIEW))
    expect(written).toEqual({ ok: false, gone: false, failed: true, lines: ['Issue: In review failed: nope', 'Issue: In review'] })
  })
})
