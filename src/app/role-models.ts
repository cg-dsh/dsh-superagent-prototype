/** Resolves and seeds per-role default models on newly created sessions without mutating the global DSH default. */
import type { Context } from '@deepseek-ai/cordis'
import type { Agent, ModelSelection } from '@deepseek-ai/dsh-agent'
import { ReasoningEffortId } from '@deepseek-ai/dsh-llm'
import type { RoleModel } from '../policy.ts'
import type { ModelCatalog } from './api.ts'

/** Resolve a configured route through the live provider; catalog membership is not a restriction. */
export async function resolveRoleModel(ctx: Context, model: RoleModel): Promise<ModelSelection> {
  const value = await ctx.llm.resolveCallConfig({ provider: model.provider, model: model.model,
    ...(model.reasoningEffort ? { reasoningEffort: ReasoningEffortId(model.reasoningEffort) } : {}) })
  return { provider: value.provider, model: value.model, ...(value.reasoningEffort ? { reasoningEffort: value.reasoningEffort } : {}) }
}

/** Seed a role's configured model onto a brand-new session before its first request, leaving later manual or durable selections intact. */
export async function initializeRoleModel(ctx: Context, agent: Agent, model: RoleModel | null): Promise<void> {
  if (!model) return
  if (agent.session.requestHeader() || agent.session.snapshotEvents().some(event => event.type === 'model/selection')) return
  const selected = await resolveRoleModel(ctx, model)
  // Avoid selectModel because it mutates the global DSH default; inject the selection for the initial request only.
  agent.session.append('model/selection', selected)
  let initial = true
  let assembled: ModelSelection | undefined
  agent.ctx.effect(() => {
    const disposers = [
      agent.ctx.on('system-prompt/assemble', async (_assembly, _context, next) => {
        const selection = initial ? selected : undefined
        const result = await next()
        assembled = selection
        return selection ? { ...result, variables: { ...result.variables, provider: selection.provider, model: selection.model } } : result
      }, { prepend: true }),
      agent.ctx.on('agent/request', async (_payload, next) => {
        const result = await next()
        if (!assembled) return result
        const { reasoningEffort: _inherited, ...rest } = result
        return { ...rest, ...assembled }
      }, { prepend: true }),
      ctx.on('session/event', (session, event) => {
        if (session === agent.session && (event.type === 'request/header' || event.type === 'model/selection')) initial = false
      }),
    ]
    return () => disposers.forEach(dispose => dispose())
  })
  await ctx.sessionPersistence.flush()
}

/** Build the panel's model catalog from the live LLM providers: each provider's models and reasoning efforts. */
export async function modelCatalog(ctx: Context): Promise<ModelCatalog> {
  const groups: ModelCatalog['groups'] = []
  const failures: ModelCatalog['failures'] = []
  for (const provider of ctx.llm.listProviders()) {
    try {
      const models = await Promise.all((await ctx.llm.listModels(provider.id)).map(async info => {
        const base = { id: info.id, name: info.name }
        try {
          const resolved = await ctx.llm.resolveModelInfo(provider.id, info.id)
          return resolved.reasoning
            ? { ...base, reasoning: { efforts: resolved.reasoning.efforts.map(effort => ({ id: String(effort.id), name: effort.name })) } }
            : base
        } catch { return base }
      }))
      groups.push({ id: provider.id, name: provider.name, models })
    } catch (error) {
      failures.push({ provider: provider.id, error: error instanceof Error ? error.message : String(error) })
    }
  }
  const defaults = ctx.get('agentDefaultModel') as { currentSelection?: () => { provider: string; model: string; reasoningEffort?: string } } | undefined
  const selection = defaults?.currentSelection?.()
  return {
    ...(selection ? { default: { provider: selection.provider, model: selection.model,
      ...(selection.reasoningEffort ? { reasoningEffort: String(selection.reasoningEffort) } : {}) } } : {}),
    groups, failures,
  }
}
