/** Lifecycle, prompt/tool/skill decoration, message delivery, and budget retry tracking for orchestrator and worker DSH sessions. */
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-agent-preset-registry'
import type {} from '@deepseek-ai/dsh-jobs'
import { freezeMessage, type MessageId } from '@deepseek-ai/dsh-llm'
import { scopeParentOf } from '@deepseek-ai/dsh-scope'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-session-projection'
import { dirname } from 'node:path'
import { z } from 'zod'
import { key, liveTicket, type Ticket } from '../core/index.ts'
import { mandateInstructions, ticketOfSession } from '../executor/dsh.ts'
import { killJobs } from '../executor/background.ts'
import type { HealthEntry } from '../infra/health.ts'
import { AgentDelivery, messageId } from './delivery.ts'
import type { Effects } from './effects.ts'
import type { Variable } from './execution-environment.ts'
import { RetryHealth } from './retry-health.ts'
import { initializeRoleModel } from './role-models.ts'
import { bundledSkills } from './skill-files.ts'
import { SKILL_PREFIX, type PromptVersion, type Prompts } from './prompts.ts'
import type { Store } from './store.ts'
import { KV } from '../kv.ts'
import type { RegisterTool, Tool } from './tools/tool.ts'

/** Host dependencies used by `Sessions`. */
export interface SessionsHost {
  /** DSH Cordis context: sessions, agents, persistence, and their events. */
  readonly context: Context
  readonly store: Pick<Store, 'tickets' | 'settings' | 'get' | 'set' | 'keys' | 'threads' | 'read'>
  readonly prompts: Pick<Prompts, 'current' | 'version' | 'compose' | 'skills'>
  readonly effects: Pick<Effects, 'enqueue' | 'handle' | 'idle' | 'pending'>
  /** The `models` health entry, which reports managed sessions waiting on a model-budget retry. */
  readonly health: HealthEntry
  /** The orchestrator session; its history is replaced in place when it grows too large. */
  masterId(): string
  /** Called before a delivery to the master, so the session can be replaced when its prompt has grown too large. */
  headroom?: () => Promise<void>
  readonly lifetime: AbortSignal
  closing(): boolean
  /** Execution environment variables for `ticket`, rendered into its worker's system prompt. */
  environment(ticket: Ticket): Variable[]
  /** Tools to register on the main Session (`ticket === undefined`) or on `ticket`'s worker Session. */
  tools(agent: Agent, ticket?: Ticket): Tool[]
}

/**
 * What Sessions registered for an agent it decorated: the releases of its prompt section, tools and skill scope, the scope
 * its skills are registered in, and the skills of one prompt revision; for a worker's subagent, only its tool limits.
 */
interface SessionBinding { disposers: (() => void)[]; scope?: Context; skills?: { revision: number; dispose: () => void }; subagent?: true }

/** The agent presets Executor Sessions and the main Session are created with, which the bundle's patch defines. */
export const WORKER_PRESET = 'dsh-superagent-worker', ROUTER_PRESET = 'dsh-superagent-router'
declare module '@deepseek-ai/cordis' {
  interface Events {
    /** DSH's agent preset registry selected `agentPreset` for a Session. */
    'agent-preset/selected'(sessionId: string, agentPreset: string): void
  }
}
/**
 * The DSH tools an Executor Session works with: files, search, the shell and its jobs, the web, skills, its todo list and
 * subagents. It gets no other tool the profile has, whenever it was registered: none that asks or shows a person something,
 * changes the profile, schedules work or starts goals outside the worker slots, the pause and a person's hold, starts or
 * messages other Sessions, or edits documents.
 */
const WORK_TOOLS = ['read', 'write', 'edit', 'read_image', 'glob', 'grep', 'bash', 'pwsh', 'job_output', 'job_list', 'job_kill', 'web_search',
  'web_fetch', 'skill', 'todo_write', 'subagent', 'list_subagent_models', 'send_message', 'list_agents', 'interrupt_agent']
/** The tools the main Session keeps: the profile's `mcp__*` tools are added to these at bind time. */
const MASTER_TOOLS = ['skill', 'bash', 'read', 'read_image', 'job_output', 'job_list', 'job_kill']
/**
 * The MCP tools the profile registered for `agent`, by their `mcp__<server>__<tool>` names. DSH attaches MCP tools after the
 * preset is selected, so they are discovered from the agent's live tool registry at each bind rather than cached: a server
 * that connects later must still reach a Session decorated before it. Nothing outside the `mcp__` prefix is taken.
 */
function profileMcpTools(agent: Agent): string[] {
  try {
    // DSH 0.3 lists the tools a scope sees with getAll(scope); the 0.2 schemas(scope) method is gone.
    const names = agent.ctx.tools.getAll(agent).map(tool => tool.name).filter(name => name.startsWith('mcp__'))
    return [...new Set(names)]
  } catch { return [] }
}
/** What the main Session is told when it would wait: what it waits for comes to it, and a waiting step holds back the next. */
const NO_WAIT = 'Reports, follow_up notices, new candidates and a background job\'s end with its output arrive by themselves as messages; '
  + 'end the turn instead of waiting for them. Background jobs report themselves when they finish, so polling a running job in a loop '
  + 'is the waiting this rule forbids.'
/** How many consecutive no-wait refusals end an Executor or worker-subagent turn. */
const NO_WAIT_REFUSAL_LIMIT = 2
/** The injected note when the no-wait guard ends a worker turn; the Thread fact says the same. */
const NO_WAIT_TURN_ENDED = 'Your turn was ended because you kept waiting for CI; the deployment wakes this Ticket when its checks change — '
  + 'report your state and end the turn instead. Run dsh-ci as a background job once if you need the CI result, then end your turn.'
/** How soon a second poll of the same still-running job is the loop NO_WAIT forbids; a later check is allowed. */
const JOB_POLL_WINDOW_MS = 120_000
/** The refusal for a running job polled again inside the window; the job id says which completion to wait for. */
const jobPolling = (id: string): string =>
  `Background job ${id} is still running; its completion arrives as a message — end the turn. ${NO_WAIT}`
/** What a main Session under `standard` is told when its command would wait the shell's default. */
const DEFAULT_WAIT = 'This shell waits up to 60 seconds by default: pass timeoutMs of at most 30000, or run_in_background, '
  + 'as a waiting step holds back new candidates.'
/** `sleep` at a command position: the start, after ; & | ( { ! ` or a newline, or after a keyword or a command that runs it. */
const SLEEP = /(?:^|[;&|({!`\n]|\b(?:do|then|else|elif|if|while|until|time|exec|nohup|command|env)\s)\s*(?:\S*\/)?(?:sleep|start-sleep)\b/i
/** One sleep invocation at a command position with its arguments, for the worker-only duration-aware check. */
const SLEEP_CALL = /(?:^|[;&|({!`\n]|\b(?:do|then|else|elif|if|while|until|time|exec|nohup|command|env)\s)\s*(?:\S*\/)?(?:sleep|start-sleep)\b([^\n;&|(){}]*)/gi
/** The seconds a sleep/Start-Sleep invocation asks for, or undefined when its argument is not a plain duration. */
function sleepDuration(args: string): number | undefined {
  const text = args.replace(/^[,;\s]+/, '').trim()
  const sec = /(?:^|\s)(?:-seconds|-s)\s+([0-9]+(?:\.[0-9]+)?)/i.exec(text)
  if (sec) return Number(sec[1])
  const ms = /(?:^|\s)(?:-milliseconds|-m)\s+([0-9]+(?:\.[0-9]+)?)/i.exec(text)
  if (ms) return Number(ms[1]) / 1000
  let total = 0, found = false
  for (const raw of text.split(/\s+/)) {
    const token = raw.replace(/^["']|["']$/g, '')
    if (!token || token.startsWith('-') || token.startsWith('>')) { if (found) break; continue }
    const match = /^([0-9]+(?:\.[0-9]+)?)([smhd]?)$/i.exec(token)
    if (!match) { if (found) break; continue }
    found = true
    const amount = Number(match[1]), unit = (match[2] ?? 's').toLowerCase()
    total += unit === 'm' ? amount * 60 : unit === 'h' ? amount * 3600 : unit === 'd' ? amount * 86400 : amount
  }
  return found ? total : undefined
}
/**
 * Worker sessions may run long builds and short helper sleeps, so only an actual wait is refused: a sleep of 30 seconds
 * or more (including Start-Sleep durations), a sleep inside a loop, repeated sleeps at a command position, or an
 * unreadable duration. `sleep 2 && make` stays allowed; `sleep 270; gh pr checks` does not.
 */
function workerSleepWait(command: string): boolean {
  const calls = [...command.matchAll(SLEEP_CALL)]
  if (!calls.length) return false
  if (calls.length > 1) return true
  if (/\b(?:while|until|for)\b/i.test(command)) return true
  const duration = sleepDuration(calls[0]![1] ?? '')
  return duration === undefined || duration >= WORKER_SLEEP_LIMIT_SECONDS
}
/** How long a worker sleep may legitimately run as script setup rather than waiting; the threshold of the worker guard. */
const WORKER_SLEEP_LIMIT_SECONDS = 30
/**
 * The main Session's guard: it refuses a bash command that runs sleep or asks to hold the step longer than 30 seconds, and a
 * job wait longer than 5 seconds. Under `standard`, as a main Session created before the router preset runs, the shell holds
 * a command 60 seconds and a job wait lasts 30 seconds by default, so a command needs a timeout or the background, and a
 * job wait its timeout; the router preset ends both after 5 seconds.
 */
/** Whether `sessionId`'s job `id` is still running, as the job registry the profile provides reports it. */
function jobRunning(ctx: Context, sessionId: string, id: string): boolean {
  try {
    const jobs = ctx.get('jobs')
    return jobs?.list(sessionId as SessionId).some(job => job.id === id && (job.status === 'running' || job.status === 'stopping')) === true
  } catch { return false }
}
/**
 * A guard for one Session's `job_output` calls: the first poll of a running job is allowed, but the same Session polling the
 * same still-running job again within `JOB_POLL_WINDOW_MS` is refused, because its completion arrives as a message. A
 * finished job and a different job always pass, and a poll after the window is allowed again for a legitimate later check.
 */
function jobPollGuard(ctx: Context, sessionId: string): (execution?: { name: string; arguments: unknown }) => string | undefined {
  const polled = new Map<string, number>()
  return execution => {
    if (!execution || execution.name !== 'job_output') return undefined
    const id = (execution.arguments as { job_id?: unknown } | undefined)?.job_id
    if (typeof id !== 'string' || !jobRunning(ctx, sessionId, id)) return undefined
    const now = Date.now()
    const last = polled.get(id)
    polled.set(id, now)
    return last !== undefined && now - last < JOB_POLL_WINDOW_MS ? jobPolling(id) : undefined
  }
}

function noWait(execution: { name: string; arguments: unknown } | undefined, routed: () => boolean): string | undefined {
  if (!execution) return undefined
  const { name, arguments: input } = execution
  const args = (input ?? {}) as { command?: unknown; timeoutMs?: unknown; run_in_background?: unknown; wait?: unknown; timeout_ms?: unknown }
  if (name === 'bash' || name === 'pwsh') {
    const sleeps = typeof args.command === 'string' && SLEEP.test(args.command)
    if (sleeps || typeof args.timeoutMs === 'number' && args.timeoutMs > 30_000) return NO_WAIT
    if (args.timeoutMs === undefined && args.run_in_background !== true && !routed()) return DEFAULT_WAIT
  }
  if (name === 'job_output' && args.wait === true && (typeof args.timeout_ms === 'number' ? args.timeout_ms > 5_000 : !routed())) return NO_WAIT
  return undefined
}
/**
 * The worker guard refuses only waiting, never the length of work: long bash/pwsh timeouts and foreground/background
 * builds are allowed, while long/loop/repeated sleeps, job waits beyond 5 seconds and repeated running-job polls are
 * refused. `shortWait` is true for the 5-second worker/router presets and false for standard worker subagents.
 */
function workerWait(execution: { name: string; arguments: unknown } | undefined, shortWait: () => boolean): string | undefined {
  if (!execution) return undefined
  const { name, arguments: input } = execution
  const args = (input ?? {}) as { command?: unknown; timeoutMs?: unknown; wait?: unknown; timeout_ms?: unknown }
  if (name === 'bash' || name === 'pwsh') {
    if (typeof args.command === 'string' && workerSleepWait(args.command)) return NO_WAIT
    return undefined
  }
  if (name === 'job_output' && args.wait === true && (typeof args.timeout_ms === 'number' ? args.timeout_ms > 5_000 : !shortWait())) return NO_WAIT
  return undefined
}

/**
 * Creates and decorates orchestrator and worker DSH `Agent` sessions with role models, system prompt sections from `Prompts`, runtime skills, and restricted tool sets.
 * `Runtime`, `DshExecutor`, `MasterAssessor`, `Settings`, and management routes/tools use it to ensure sessions, deliver deduplicated messages via `AgentDelivery`, and process ordered `relay` and `notice` effects.
 * Feeds session events into `RetryHealth` to report model budget waits on the `models` `HealthEntry`, and durably records which prompt revisions each session has worked under in `Store` (`KV.sessions.prompts`) to authorize prompt version reads.
 */
export class Sessions {
  private readonly agentDelivery: AgentDelivery
  /** Decorated agents mapped to their registered disposers and skill scope until the agent is disposed or `Sessions.dispose()` runs. */
  private readonly bindings = new Map<Agent, SessionBinding>()
  private readonly retryHealth = new RetryHealth()
  /** Consecutive no-wait refusals per worker or worker subagent in its current turn. */
  private readonly waitRefusals = new Map<Agent, number>()
  private noWaitEnded = 0
  /** Session ids already offered to the optional workspace registry's durable pin set in this process. */
  private readonly pinnedSessions = new Set<string>()
  /** Workspace ids seen in the optional registry, so a top-of-list move happens once per newly appearing workspace. */
  private readonly knownWorkspaces = new Set<string>()
  private workspaceInitialDue = true
  private workspaceTimer?: ReturnType<typeof setInterval>
  private readonly ctx: Context
  /** Registers ordered `relay` and `notice` effect handlers that deliver to the main Session. */
  constructor(private readonly host: SessionsHost) {
    this.ctx = host.context
    this.agentDelivery = new AgentDelivery(host.context)
    // Deliver relays and notices to the main Session in the order they were queued.
    host.effects.handle('relay', ({ text }, requestId) => this.prompt(host.masterId(), requestId, text, 'steer'), { ordered: true })
    host.effects.handle('notice', ({ value, summary }, name) => this.inject(name, value, summary), { ordered: true })
  }
  /** Subscribes to host agent and session events so newly created sessions are decorated and model-budget retries are reflected in health. Call once at startup. */
  install(): void {
    const ctx = this.ctx
    ctx.on('agent/disposed', ({ agent }) => {
      this.waitRefusals.delete(agent)
      this.release(agent)
      this.retryHealth.clear(agent.id); this.updateModelHealth()
    })
    ctx.on('session/event', (session, event) => {
      const agent = ctx.agents.get(session.id)
      if (agent && event.type === 'turn/end') this.waitRefusals.delete(agent)
      const binding = agent && agent.session === session ? this.bindings.get(agent) : undefined
      if (!agent || !binding || binding.subagent) return
      this.retryHealth.observe(agent.id, event)
      this.updateModelHealth()
    })
    ctx.on('agent/created', async ({ agent }) => { await this.decorate(agent); return undefined })
    // Opening a Session in DSH's Web UI before its first turn may select the default preset for it: select ours again. After
    // its first turn DSH refuses any selection, which leaves it as it is.
    ctx.inject(['agentPresets'], child => {
      child.on('agent-preset/selected', (sessionId, preset) => {
        const ticketId = ticketOfSession(sessionId), agent = ctx.agents.get(sessionId as SessionId)
        const ours = sessionId === this.host.masterId() ? ROUTER_PRESET : ticketId && this.host.store.tickets.get(ticketId) ? WORKER_PRESET : undefined
        if (!ours || preset === ours || !agent) return
        child.get('agentPresets')?.select(agent, ours).catch(() => {})
      })
    })
    ctx.on('agent/status', ({ agent, status }) => {
      if (status === 'idle') this.waitRefusals.delete(agent)
      if (status === 'idle' && !this.host.closing()) { this.retryHealth.clear(agent.id); this.updateModelHealth() }
    })
  }
  /** Resolves or creates session `id` in workspace `cwd`, initializes its role model, decorates it with prompts/skills/tools, sets `danger-full-access` permissions, and renames it to `title`. */
  async ensure(id: string, cwd: string, title: string, role: 'orchestrator' | 'worker'): Promise<Agent> {
    const ctx = this.ctx
    let result = await ctx.sessionController.resolveAgent(id as SessionId)
    if ('error' in result && result.error.code === 'session/not-found') {
      // The workspace registry is optional in headless fixtures; when absent, the working directory names the workspace.
      const workspaces = ctx.get('workspaceRegistry') as { create?: (cwd: string) => Promise<{ id: string }> } | undefined
      const workspace = workspaces && typeof workspaces.create === 'function' ? await workspaces.create(cwd) : { id: cwd as never }
      // A Session keeps the preset it was created with, one of the bundle's own (cordis.patch.yml).
      await ctx.sessionController.create({ sessionId: id as SessionId, workspaceId: workspace.id as never,
        agentPreset: role === 'worker' ? WORKER_PRESET : ROUTER_PRESET })
      result = await ctx.sessionController.resolveAgent(id as SessionId)
    }
    if ('error' in result) throw result.error
    const settings = this.host.store.settings()
    await initializeRoleModel(ctx, result.agent, role === 'orchestrator' ? settings.eval.model : settings.executor.model)
    await this.decorate(result.agent)
    ctx.permissionPresets.set(result.agent.session, 'danger-full-access')
    await ctx.sessionController.rename({ sessionId: id as SessionId, title })
    this.startWorkspaceWatch()
    this.keepWorkspaceFirst()
    return result.agent
  }
  /** Returns whether `sessionId` already holds the message delivered under `requestId`, or `false` if the session does not exist. */
  async holds(sessionId: string, requestId: string): Promise<boolean> {
    const result = await this.ctx.sessionController.resolveAgent(sessionId as SessionId)
    return !('error' in result) && await this.agentDelivery.holds(result.agent, key(requestId))
  }
  /** Deliver a message once per request id: to the next turn, the current one, or `inject`ed with its label without waking the agent. */
  async prompt(sessionId: string, requestId: string, text: string, mode: 'queue' | 'steer' | { inject: string }, authorize?: () => void,
    accepted?: () => void): Promise<void> {
    // Every delivery to the orchestrator passes here, so it can be replaced for context before anything reaches it.
    if (sessionId === this.host.masterId()) {
      await this.host.headroom?.()
      sessionId = this.host.masterId()
    }
    const result = await this.ctx.sessionController.resolveAgent(sessionId as SessionId)
    if ('error' in result) throw result.error
    await this.agentDelivery.send(result.agent, key(requestId), text, mode, this.host.lifetime, authorize, accepted)
  }
  /**
   * Replaces the orchestrator's visible history with `text`, in the same session, and returns the seq of the replacement
   * event, or undefined when it refused and left the history intact.
   *
   * The session id, its log and its title stay, and the model's next request sees the system prompt followed by this text;
   * the events it shadows remain in the log and readable. This is the same surface replacement compaction uses, with the
   * handover built from the store instead of a model summary.
   */
  async replaceMasterHistory(text: string): Promise<number | undefined> {
    const resolved = await this.ctx.sessionController.resolveAgent(this.host.masterId() as SessionId)
    if ('error' in resolved) return undefined
    const session = resolved.agent.session
    const events = session.snapshotEvents()
    const nodes = session.surface.nodes
    const bySeq = new Map(events.map(event => [event.seq, event]))
    // Node 0 is the system prompt, and a user message may not shadow it: keep it and replace everything after it.
    const head = nodes.findIndex(seq => bySeq.get(seq)?.type !== 'system/message')
    if (head < 1 || head >= nodes.length) return undefined
    const shadowed = nodes.slice(head)
    const start = shadowed[0]!
    const end = shadowed[shadowed.length - 1]!
    return session.append('user/message', {
      id: messageId(key('handover', this.host.masterId())),
      role: 'user',
      content: [{ type: 'text', text }],
      source: { kind: 'user' },
    }, { surfaceOp: { op: 'replace', startSeq: start, endSeq: end }, sourceEventSeqs: [...shadowed] }).seq
  }

  /**
   * The size of the prompt a session's last request sent — uncached input plus what the provider served from cache — with
   * the seq and `time` of the usage event it came from. The seq says whether the sample is newer than a history
   * replacement, whose own event shifts it, and the time measures how long the session has been idle since its last request.
   */
  async promptUsage(sessionId: string): Promise<{ size: number; seq?: number; at?: number }> {
    const resolved = await this.ctx.sessionController.resolveAgent(sessionId as SessionId)
    if ('error' in resolved) return { size: 0 }
    const events = resolved.agent.session.snapshotEvents()
    for (let index = events.length - 1; index >= 0; index -= 1) {
      const usage = (events[index]!.data as { usage?: { inputTokens?: number; cacheReadTokens?: number } }).usage
      if (usage?.inputTokens !== undefined) {
        const event = events[index]!
        return { size: usage.inputTokens + (usage.cacheReadTokens ?? 0), seq: event.seq, at: event.time }
      }
    }
    return { size: 0 }
  }

  /** The last text a session said, which a handover carries as the verdict of the session it replaces. */
  async lastText(sessionId: string): Promise<string | undefined> {
    const resolved = await this.ctx.sessionController.resolveAgent(sessionId as SessionId)
    if ('error' in resolved) return undefined
    const events = resolved.agent.session.snapshotEvents()
    for (let index = events.length - 1; index >= 0; index -= 1) {
      const event = events[index]!
      if (event.type !== 'assistant/message') continue
      const parts = (event.data as unknown as { message?: { content?: readonly { type: string; text?: string }[] } }).message?.content ?? []
      const said = parts.filter(part => part.type === 'text' && part.text?.trim()).map(part => part.text!.trim()).join('\n')
      if (said) return said
    }
    return undefined
  }

  /** The id of the message `prompt` delivers under `requestId`, which DSH's inbox events name it by. */
  promptedId(requestId: string): MessageId { return messageId(key(requestId)) }
  /** Enqueues a steering relay to the main Session; relays are durable and retried by `Effects` until delivered, at most once per `requestId`. */
  relay(requestId: string, text: string): void { this.host.effects.enqueue('relay', requestId, { text }) }
  /** Enqueues a durable background notice for injection into the main Session; a new notice with the same `name` replaces a still-waiting notice of that `name`. */
  notify(name: string, value: Record<string, unknown>, summary: string): void { this.host.effects.enqueue('notice', name, { value, summary }) }
  /** Waits for currently runnable `notice` effects to settle and returns `'injected'` if notice `name` has reached the main Session or `'pending'` if it is still queued. */
  async delivery(name: string): Promise<'injected' | 'pending'> {
    await this.host.effects.idle('notice')
    return this.host.effects.pending('notice', name) ? 'pending' : 'injected'
  }
  /** Injects a notice into the main Session without waking it; no-op if the main Session does not exist yet. */
  private async inject(name: string, value: Record<string, unknown>, summary: string): Promise<void> {
    const resolved = await this.ctx.sessionController.resolveAgent(this.host.masterId() as SessionId)
    if ('error' in resolved) return
    // Deduplicate by notice name and payload hash so retries are idempotent while updated payloads still deliver.
    const text = JSON.stringify(value)
    await this.agentDelivery.send(resolved.agent, `notice:${name}:${key(text)}`, text, { inject: summary }, this.host.lifetime)
  }
  /** Returns the current prompt revision, the active prompt revision of each loaded Session, and whether the main Session still has a pending `'prompts'` notice. */
  status() {
    const { store, prompts, effects } = this.host
    const sessions = store.keys(KV.sessions.prompts).flatMap(name => {
      const sessionId = name.slice(KV.sessions.prompts.prefix.length), revision = store.get(name)?.at(-1)
      return this.ctx.agents.get(sessionId as SessionId) && revision !== undefined ? [{ sessionId, revision }] : []
    })
    return { revision: prompts.current().revision, sessions, notificationPending: effects.pending('notice', 'prompts') }
  }
  /** Returns the prompt version a Session runs under (the one bound on its latest model request, or the current version). */
  promptVersion(sessionId: string): PromptVersion {
    const revision = this.host.store.get(KV.sessions.prompts(sessionId))?.at(-1)
    return revision === undefined ? this.host.prompts.current() : this.host.prompts.version(revision)
  }
  /** Whether a Session is authorized to read `revision` (its active revision or any revision it previously ran under). */
  mayRead(sessionId: string, revision: number): boolean {
    return revision === this.promptVersion(sessionId).revision || (this.host.store.get(KV.sessions.prompts(sessionId)) ?? []).includes(revision)
  }
  /** Returns a tool registrar for `agent` that renders tool output as JSON text and attaches `output.image` as an image when present. */
  private registerTool(agent: Agent, binding: SessionBinding): RegisterTool {
    return (name, description, schema, execute) => {
      binding.disposers.push(agent.ctx.tools.register({ name, description, parameters: z.toJSONSchema(schema),
        output: { schema: { type: 'object', additionalProperties: true }, render: (_args, value) => {
          const text = { type: 'text' as const, text: JSON.stringify(value) }
          const image = value && typeof value === 'object' && 'image' in value ? (value as { image: never }).image : undefined
          return image ? [text, { type: 'image' as const, attachment: image }] : [text]
        } },
        execute: (args, execution) => execute(schema.parse(args), execution.signal) }))
    }
  }
  /** Returns `sessionId`'s active model-budget retry state (`{ model_retry }`) for status listings, or `{}` when not waiting on one. */
  modelRetry(sessionId: string | undefined) {
    const retry = sessionId ? this.retryHealth.get(sessionId) : undefined
    return retry ? { model_retry: retry } : {}
  }
  private updateModelHealth(): void {
    const retries = this.retryHealth.list()
    this.host.health.set(retries.length
      ? { state: 'error', detail: retries.slice(0, 5).map(item => `${item.sessionId}: ${item.provider} is over its model budget; retried ${item.attempts} times, waiting since ${item.since}; the model and retry policy are unchanged`).join('; ') + (retries.length > 5 ? `; ${retries.length - 5} more Sessions` : ''), at: retries.at(-1)!.lastAt }
      : { state: 'ready', detail: 'No managed Session is waiting on a model budget retry' })
  }
  private ticketOf(agent: Agent): Ticket | undefined {
    const ticketId = ticketOfSession(agent.id)
    return ticketId === undefined ? undefined : this.host.store.tickets.get(ticketId)
  }
  private async decorate(agent: Agent): Promise<void> {
    if (this.bindings.has(agent)) return
    const host = this.host
    const master = agent.id === host.masterId()
    const ticket = master ? undefined : this.ticketOf(agent)
    if (!master && !ticket) { this.limitSubagent(agent); return }
    // Keep only the orchestrator Session pinned; workers are intentionally not pinned so finished tickets do not fill the
    // pinned area. DSH sorts a pinned Session first only inside its own workspace group (deriveGroups/sectionMembers per
    // workspace), not above every workspace: workspace order is the registry's durable order, moved by drag-reorder via
    // WorkspaceRegistry.insertBefore. The workspace registry is optional (tests and headless profiles may not provide it),
    // and this code never reorders or unpins the operator's own pins.
    if (master) this.pinSession(agent.id)
    this.keepWorkspaceFirst()
    const binding: SessionBinding = { disposers: [] }
    this.bindings.set(agent, binding)
    this.retryHealth.restore(agent.id, agent.session.snapshotEvents())
    if (agent.status === 'idle') this.retryHealth.clear(agent.id)
    this.updateModelHealth()
    // Disable variable interpolation so literal ${{ ... }} expressions in team prompts are preserved.
    binding.disposers.push(agent.ctx.systemPrompt.section({ name: 'dsh-superagent-policy', order: 9999, interpolate: false, text: context => {
      const version = this.promptFor(agent, context.signal !== undefined)
      const current = ticket && host.store.tickets.get(ticket.id)
      const composed = host.prompts.compose(version.config, master ? 'orchestrator' : 'worker', current ? host.environment(current) : undefined)
      return `[dsh-superagent prompt revision ${version.revision}]\n${composed}\n${current ? mandateInstructions(current.mandate) : ''}`
    }, ...(master ? { complete: true } : {}) }))
    // A recreated skill scope (e.g. after the skills service restarts) starts empty, so reset `binding.skills` before rebinding.
    const skillScope = agent.ctx.inject(['skills'], scope => {
      binding.scope = scope
      binding.skills = undefined
      this.bindSkills(binding, host.prompts.current())
    })
    binding.disposers.push(() => { skillScope.dispose().catch((error: unknown) => { this.ctx.logger.warn('dsh-superagent could not release a skill scope: %s', String(error)) }) })
    await skillScope
    // Bail out if the agent was disposed while awaiting the skill scope.
    if (this.bindings.get(agent) !== binding) return
    const register = this.registerTool(agent, binding)
    for (const tool of host.tools(agent, ticket)) register(tool.name, tool.description, tool.schema, tool.execute)
    // The profile's MCP tools are named `mcp__<server>__<tool>`, so an exact-name allowlist must be extended with them.
    const mcp = profileMcpTools(agent)
    this.ctx.logger.info('dsh-superagent: %s session %s gets %d MCP tools', master ? 'main' : 'executor', agent.id, mcp.length)
    const polling = jobPollGuard(this.ctx, agent.id)
    if (master) {
      binding.disposers.push(agent.ctx.tools.restrict({ allow: [...MASTER_TOOLS, ...mcp] }),
        agent.ctx.tools.guard(execution => noWait(execution, () => this.routed(agent)) ?? polling(execution)))
    } else {
      // An Executor Session keeps the profile's work tools it has, which DSH requires to be known; its own tools are not masked.
      binding.disposers.push(...this.workOnly(agent, ticket!.id))
    }
  }
  /**
   * Whether a Session runs the router preset: as DSH's preset registry last selected it, read through the session projection
   * on a DSH whose registry has no `presetForSession`, else as it was created; `standard`, the safer caps, when unreadable.
   */
  private selectedPreset(agent: Agent): string | undefined {
    try {
      const presets = this.ctx.get('agentPresets')
      const projections = this.ctx.get('sessionProjections')
      const selected = typeof presets?.presetForSession === 'function' ? presets.presetForSession(agent.session)
        : projections?.stateOf?.(agent.session, 'agentPreset')
      return (selected ?? agent.session.header.agentPreset) as string | undefined
    } catch { return undefined }
  }
  private routed(agent: Agent): boolean { return this.selectedPreset(agent) === ROUTER_PRESET }
  /** Worker sessions also run a preset with 5-second shell and job waits; executor subagents use standard's longer defaults. */
  private shortWait(agent: Agent): boolean {
    const selected = this.selectedPreset(agent)
    return selected === ROUTER_PRESET || selected === WORKER_PRESET
  }
  /**
   * Counts a no-wait refusal on a worker or subagent and, at the threshold, ends its turn. The injected note says what will
   * wake it next; running shell jobs (the sleep loops) are killed and collected, and a Thread fact records the same reason.
   */
  private noWaitRefused(agent: Agent, ticketId: string): void {
    const count = (this.waitRefusals.get(agent) ?? 0) + 1
    this.waitRefusals.set(agent, count)
    if (count < NO_WAIT_REFUSAL_LIMIT) return
    this.waitRefusals.delete(agent)
    try { if (agent.status !== 'idle') agent.cancel?.({ kind: 'user' }, { keepInbox: true }) } catch { /* The turn is already gone. */ }
    try {
      const id = messageId(`no-wait:${agent.id}:${++this.noWaitEnded}`)
      agent.inject?.(freezeMessage({ id, role: 'user', content: [{ type: 'text', text: NO_WAIT_TURN_ENDED }],
        source: { kind: 'dsh-superagent', form: 'notice', summary: 'No-wait guard ended the turn' } }))
    } catch { /* The Session may already be disposed. */ }
    // Kill and collect only the waiting/sleep jobs of the cancelled turn; legitimate running builds/tests keep going.
    let keep: Set<string> | undefined
    try {
      const jobs = this.ctx.get('jobs')
      keep = new Set<string>()
      for (const job of jobs?.list(agent.id as SessionId) ?? []) {
        if (job.owner === agent.id && (job.status === 'running' || job.status === 'stopping') && !workerSleepWait(job.label)) keep.add(job.id)
      }
    } catch { keep = undefined }
    void killJobs(this.ctx, agent.id, 'The no-wait guard ended the turn', keep)
      .catch(error => { try { this.ctx.logger.warn('dsh-superagent could not kill the no-wait jobs: %s', String(error)) } catch { /* Ignore logging failures. */ } })
    try {
      const ticket = this.host.store.tickets.get(ticketId)
      if (ticket) {
        const keys = new Set<string>()
        for (const follow of ticket.follows ?? []) keys.add(follow.thread)
        for (const channel of ticket.channels ?? []) keys.add(channel.thread)
        for (const thread of this.host.store.read.subscribedThreads()) {
          if (thread.subscriptions.includes(ticketId) || thread.context?.includes(ticketId)) keys.add(thread.key)
        }
        for (const key of keys) this.host.store.threads.describe(key, { facts: {
          noWait: { label: { zh: '等待保护', en: 'No-wait guard' }, value: NO_WAIT_TURN_ENDED } } })
      }
    } catch { /* A Thread fact is best effort; the injected note and killed jobs still stand. */ }
  }
  /**
   * Pins the orchestrator Session through DSH's optional workspaceRegistry service. Pinning is durable, like DSH's manual
   * Pin action, and surfaces the Session at the top of its own workspace group's session list; it does not move the
   * workspace itself. One in-memory attempt per Session id avoids calling it on every re-bind/poll. Failures (for example
   * an archived Session) are swallowed and logged, never delaying or failing startup.
   */
  private pinSession(sessionId: string): void {
    if (this.pinnedSessions.has(sessionId)) return
    const registry = this.ctx.get('workspaceRegistry') as { pinSession?: (id: SessionId) => Promise<void> | void } | undefined
    if (!registry || typeof registry.pinSession !== 'function') return
    this.pinnedSessions.add(sessionId)
    const failed = (error: unknown) => {
      try { this.ctx.logger.info('dsh-superagent could not pin session %s: %s', sessionId, String(error)) } catch { /* Logging must not fail startup. */ }
    }
    try { void Promise.resolve(registry.pinSession(sessionId as SessionId)).catch(failed) }
    catch (error) { failed(error) }
  }
  /** Starts the low-frequency workspace-order check once, to notice workspaces DSH's own UI creates. */
  private startWorkspaceWatch(): void {
    if (this.workspaceTimer) return
    const timer = setInterval(() => this.keepWorkspaceFirst(), 60_000)
    timer.unref?.()
    this.workspaceTimer = timer
  }
  /**
   * Keeps the superagent workspace at the top of the durable workspace display order. The registry is optional; when it
   * provides list() and insertBefore(), the superagent workspace is the one whose sessionIds contain the orchestrator
   * master id. An initial pass moves it before the first workspace if needed, and each newly appearing workspace id triggers
   * one more move because DSH prepends new workspaces. If the operator manually reorders the workspace and no new workspace
   * appears, the order is left alone: the check is driven by workspace ids, not by every tick. There is no workspace-level
   * pin in DSH; this is the registry's durable drag-reorder (WorkspaceRegistry.insertBefore).
   */
  private keepWorkspaceFirst(): void {
    const registry = this.ctx.get('workspaceRegistry') as {
      list?: () => readonly { id: string; sessionIds?: readonly string[] }[]
      insertBefore?: (id: string, beforeId?: string) => Promise<readonly string[]> | unknown
    } | undefined
    if (!registry || typeof registry.list !== 'function' || typeof registry.insertBefore !== 'function') return
    let workspaces: readonly { id: string; sessionIds?: readonly string[] }[]
    try { workspaces = registry.list() } catch (error) { this.logWorkspaceMoveFailure(error); return }
    if (!Array.isArray(workspaces)) return
    const ids = workspaces.map(workspace => String(workspace.id))
    const hasNew = ids.some(id => !this.knownWorkspaces.has(id))
    for (const id of ids) this.knownWorkspaces.add(id)
    if (!hasNew && !this.workspaceInitialDue) return
    const masterId = this.host.masterId()
    const superagent = workspaces.find((workspace: { id: string; sessionIds?: readonly string[] }) => (workspace.sessionIds ?? []).some((id: string) => String(id) === masterId))
    if (!superagent) return
    this.workspaceInitialDue = false
    const first = workspaces[0]
    if (!first || String(first.id) === String(superagent.id)) return
    try { void Promise.resolve(registry.insertBefore(superagent.id, first.id)).catch(error => this.logWorkspaceMoveFailure(error)) }
    catch (error) { this.logWorkspaceMoveFailure(error) }
  }
  private logWorkspaceMoveFailure(error: unknown): void {
    try { this.ctx.logger.info('dsh-superagent could not move the superagent workspace to the top: %s', String(error)) } catch { /* Logging must not fail startup. */ }
  }
  /**
   * An Executor Session's tools: only the profile's work tools, which DSH requires to be known, and none once its ticket
   * ended. A failed or blocked worker keeps its tools, so a person may continue it in its Session; only automated input waits
   * (see the executor). Read inherited tools through the parent scope, which includes the preset's tools. The global view
   * misses preset tools; the agent's own view also includes local tools such as subagent, which restrict refuses to name.
   */
  private workOnly(agent: Agent, ticketId: string): (() => void)[] {
    const store = this.host.store
    const parent = scopeParentOf(agent)
    // The profile's MCP tools join the work tools, discovered afresh for this bind so a later-connected server is not missed.
    const allow = [...WORK_TOOLS.filter(name => agent.ctx.tools.get(name, parent)),
      ...profileMcpTools(agent).filter(name => agent.ctx.tools.get(name, parent))]
    const polling = jobPollGuard(this.ctx, agent.id)
    return [agent.ctx.tools.restrict({ allow }), agent.ctx.tools.guard(execution => {
      if (execution?.name === 'orchestrator_report') this.waitRefusals.delete(agent)
      const current = store.tickets.get(ticketId)
      if (!current || !liveTicket(current)) return 'Ticket ended; new work needs a new authorized ticket'
      const refusal = workerWait(execution, () => this.shortWait(agent)) ?? polling(execution)
      if (refusal) this.noWaitRefused(agent, ticketId)
      return refusal
    })]
  }
  /**
   * A subagent of an Executor Session, or of one of its subagents, which runs under DSH's `standard` preset with the worker's
   * permissions, gets the same work tools as the worker, and none once the worker's ticket ended. Any other agent is left as
   * it is.
   */
  private limitSubagent(agent: Agent): void {
    let parent = agent.session.header.parentSession
    // Up the subagents' parents to the worker, which are loaded while their subagents run.
    for (let depth = 0; parent !== undefined && ticketOfSession(parent) === undefined && depth < 8; depth++) {
      parent = this.ctx.agents.get(parent)?.session.header.parentSession
    }
    const ticketId = parent === undefined ? undefined : ticketOfSession(parent)
    if (ticketId === undefined || !this.host.store.tickets.get(ticketId)) return
    this.bindings.set(agent, { disposers: this.workOnly(agent, ticketId), subagent: true })
  }
  /** Register the skills of a prompt version in the agent's skill scope, in place of an earlier version's. */
  private bindSkills(binding: SessionBinding, version: PromptVersion): void {
    const { scope, skills: previous } = binding
    if (!scope || previous?.revision === version.revision) return
    previous?.dispose()
    const disposers: (() => void)[] = []
    for (const [name, content] of this.host.prompts.skills(version.config)) {
      const bundled = name === 'feishu' || name === 'github' ? bundledSkills[name] : undefined
      const body = version.config.skills[name] ?? ''
      const description = bundled?.description ?? (body.replace(/\s+/g, ' ').slice(0, 120) || 'Custom dsh-superagent operational skill.')
      disposers.push(scope.skills.register({ name: `${SKILL_PREFIX}${name}`, description, content, source: 'runtime',
        ...(bundled ? { resourceBase: { kind: 'directory' as const, path: dirname(bundled.path) } } : {}) }))
    }
    binding.skills = { revision: version.revision, dispose: () => { disposers.forEach(dispose => dispose()) } }
  }
  /** Return the current prompt version, updating the agent's skills and recording the revision in Store when bound to a model request. */
  private promptFor(agent: Agent, bind: boolean): PromptVersion {
    const version = this.host.prompts.current()
    if (!bind) return version
    const binding = this.bindings.get(agent)
    if (binding) this.bindSkills(binding, version)
    const { store } = this.host
    const revisions = store.get(KV.sessions.prompts(agent.id)) ?? []
    const bound = [...revisions.filter(revision => revision !== version.revision), version.revision]
    if (revisions.at(-1) !== version.revision) store.set(KV.sessions.prompts(agent.id), bound)
    return version
  }
  /** Releases registrations for `agent` in reverse order (LIFO); disposing its skill scope releases its skills as well. */
  private release(agent: Agent): void {
    const binding = this.bindings.get(agent)
    if (!binding) return
    this.bindings.delete(agent)
    binding.skills?.dispose()
    for (const dispose of binding.disposers.splice(0).reverse()) {
      try { dispose() } catch (error) { this.ctx.logger.warn('dsh-superagent could not release what it registered for a Session: %s', String(error)) }
    }
  }
  /** Releases prompt sections, skills, and tools registered by `Sessions` across all decorated agents. */
  dispose(): void {
    if (this.workspaceTimer) { clearInterval(this.workspaceTimer); this.workspaceTimer = undefined }
    for (const agent of [...this.bindings.keys()]) this.release(agent)
  }
}
