/** Shared list rows for Tickets, Threads, and Decisions, plus Source fact chips and automated-message run folding. */
import { useState } from 'react'
import type { DecisionRow, ThreadFacts, ThreadRow, TicketRow } from './api.ts'
import { Icon, Tag } from './controls.tsx'
import { decisionMark, threadMark, ticketMark } from './marks.ts'
import { usePanel, usePanelData } from './provider.tsx'
import { actorName, localized, readableMarkers, reasonLabel, valueLabel, type T } from './text.ts'
import { ActionLink, ConfirmButton, LabelValue, SessionButton, StageMark, When } from './widgets.tsx'

type BadgeTone = 'in-progress' | 'awaiting-review' | 'more-info' | 'testing' | 'done' | 'neutral'
type BadgeThread = Pick<ThreadFacts, 'key' | 'source' | 'title' | 'url' | 'repository' | 'facts' | 'isPr'>
interface StatusDerivation { tone: BadgeTone; raw?: string }
const STATUS_STYLES: Record<BadgeTone, { background: string; color: string }> = {
  'in-progress': { background: '#E0F2FE', color: '#075985' },
  'awaiting-review': { background: '#FAE8FF', color: '#86198F' },
  'more-info': { background: '#FEF3C7', color: '#92400E' },
  testing: { background: '#374151', color: '#FFFFFF' },
  done: { background: '#DCFCE7', color: '#166534' },
  neutral: { background: '#F3F4F6', color: '#4B5563' },
}
const CI_STYLES = {
  passed: { background: '#DCFCE7', color: '#166534' },
  running: { background: '#FEF3C7', color: '#92400E' },
  failed: { background: '#FEE2E2', color: '#991B1B' },
} as const
const statusLabel = (t: T, status: StatusDerivation): string | undefined => {
  switch (status.tone) {
    case 'in-progress': return t('ticketStatus.inProgress')
    case 'awaiting-review': return t('ticketStatus.awaitingReview')
    case 'more-info': return t('ticketStatus.moreInfo')
    case 'testing': return t('ticketStatus.testing')
    case 'done': return t('ticketStatus.done')
    case 'neutral': return status.raw
  }
}
function threadIdentity(thread: Pick<BadgeThread, 'key'>): { number: string; repository?: string } | undefined {
  if (!thread.key.startsWith('github:')) return undefined
  const id = thread.key.slice('github:'.length)
  if (id.startsWith('ci:')) return undefined
  const hash = id.lastIndexOf('#')
  const number = hash >= 0 ? id.slice(hash + 1) : id
  if (!/^\d+$/.test(number)) return undefined
  return { number, ...(hash > 0 ? { repository: id.slice(0, hash) } : {}) }
}
const isPullThread = (thread: BadgeThread): boolean => thread.isPr === true || /\/pull\/\d+/.test(thread.url ?? '')
  || (thread.facts.ci !== undefined && !/\/issues\/\d+/.test(thread.url ?? ''))
const textOf = (t: T, fact: { value: unknown }): string => localized(t, fact.value as never)
function projectTone(value: string): StatusDerivation | undefined {
  const text = value.trim()
  if (!text || /^(failed:|Not found on GitHub|Not on a project)/i.test(text)) return undefined
  if (/^Merged$/i.test(text)) return { tone: 'done' }
  const arrow = text.includes('→') ? text.split('→').at(-1)! : text.includes('->') ? text.split('->').at(-1)! : text.replace(/^Project:\s*/i, '')
  const target = arrow.replace(/^already\s+/i, '').trim()
  if (!target) return undefined
  if (/in[\s_-]*progress/i.test(target)) return { tone: 'in-progress' }
  if (/test/i.test(target)) return { tone: 'testing' }
  if (/review/i.test(target)) return { tone: 'awaiting-review' }
  if (/done|complete|closed|released|finish|merged/i.test(target)) return { tone: 'done' }
  return { tone: 'neutral', raw: target }
}
function issueStatusTone(value: string): StatusDerivation | undefined {
  const text = value.trim()
  if (!text || /^(failed:|Not found on GitHub)/i.test(text)) return undefined
  const segment = text.split(';')[0]!.replace(/^Issue:\s*/i, '').replace(/^already\s+/i, '').trim()
  if (!segment) return undefined
  if (/in[\s_-]*progress/i.test(segment)) return { tone: 'in-progress' }
  if (/in[\s_-]*review|review/i.test(segment)) return { tone: 'awaiting-review' }
  if (/test/i.test(segment)) return { tone: 'testing' }
  if (/done|complete|closed|released|finish|merged/i.test(segment)) return { tone: 'done' }
  return { tone: 'neutral', raw: segment }
}
const outcomeDone = (ticket: TicketRow): boolean => ticket.ended?.outcome === 'merged' || ticket.ended?.outcome === 'closed'
const personQuestion = (ticket: TicketRow): boolean => !!ticket.attention
  || (ticket.stage === 'person' && (ticket.action === 'blocked' || ticket.action === 'answer'))
function ticketProjectFact(ticket: TicketRow): { value: unknown } | undefined {
  return ticket.threads.find(thread => !isPullThread(thread))?.facts.projectStatus
}
const stateText = (t: T, thread: BadgeThread): string => {
  const fact = thread.facts.state ?? thread.facts.issueState ?? thread.facts.pullState ?? thread.facts.prState
  return fact ? textOf(t, fact).trim() : ''
}
const categoryText = (t: T, thread: BadgeThread): string => {
  const fact = thread.facts.issueStatusCategory ?? thread.facts.statusCategory ?? thread.facts.category
  return fact ? textOf(t, fact).trim() : ''
}
const mergedFlag = (t: T, thread: BadgeThread): boolean => {
  const fact = thread.facts.merged ?? thread.facts.pullMerged ?? thread.facts.prMerged
  return !!fact && !/^(false|no|0|未|否|not merged)$/i.test(textOf(t, fact).trim())
}
function derivePullStatus(ticket: TicketRow, thread: BadgeThread, ticketProject: { value: unknown } | undefined, t: T): StatusDerivation {
  const state = stateText(t, thread)
  const knownState = /^(open|closed|merged)$/i.test(state)
  // The PR's own state always wins: a merged PR is Done even when its Ticket still awaits review.
  if (/closed|merged/i.test(state) || mergedFlag(t, thread)) return { tone: 'done' }
  if (!knownState && outcomeDone(ticket)) return { tone: 'done' }
  if (ticket.stage === 'person' && ticket.action === 'review') return { tone: 'awaiting-review' }
  const project = thread.facts.projectStatus ?? ticketProject
  if (project && projectTone(textOf(t, project))?.tone === 'testing') return { tone: 'testing' }
  if (personQuestion(ticket)) return { tone: 'more-info' }
  return { tone: 'in-progress' }
}
function deriveIssueStatus(ticket: TicketRow, thread: BadgeThread, _ticketProject: { value: unknown } | undefined, t: T): StatusDerivation {
  if (outcomeDone(ticket) || /closed/i.test(stateText(t, thread)) || /completed/i.test(categoryText(t, thread))) return { tone: 'done' }
  const statusFact = thread.facts.issueStatus ?? thread.facts.status
  const issueStatus = statusFact ? issueStatusTone(textOf(t, statusFact)) : undefined
  if (issueStatus) return issueStatus
  const projectStatus = thread.facts.projectStatus ? projectTone(textOf(t, thread.facts.projectStatus)) : undefined
  if (projectStatus) return projectStatus
  return { tone: 'neutral' }
}
function deriveCi(t: T, fact: { label?: unknown; value: unknown; problem?: true } | undefined): { tone: keyof typeof CI_STYLES; text: string } | undefined {
  if (!fact) return undefined
  const rawLabel = fact.label === undefined ? '' : typeof fact.label === 'string' ? fact.label : `${localized(t, fact.label as never)} ${(fact.label as { zh?: string }).zh ?? ''} ${(fact.label as { en?: string }).en ?? ''}`
  const count = textOf(t, fact)
  if (fact.problem || /failed|失败/i.test(rawLabel)) return { tone: 'failed', text: t('ticketCi.failed', { count }) }
  if (/running|进行中/i.test(rawLabel)) return { tone: 'running', text: t('ticketCi.running', { count }) }
  return { tone: 'passed', text: t('ticketCi.passed') }
}
/** One compact badge per linked GitHub thread: type, number, derived status, PR CI, non-primary repository, external link. */
function ThreadBadge({ ticket, thread }: { ticket: TicketRow; thread: BadgeThread }) {
  const { t } = usePanel()
  const identity = threadIdentity(thread)
  if (!identity) return <ThreadChip thread={thread} />
  const pull = isPullThread(thread)
  const ticketProject = ticketProjectFact(ticket)
  const status = pull ? derivePullStatus(ticket, thread, ticketProject, t) : deriveIssueStatus(ticket, thread, ticketProject, t)
  const label = statusLabel(t, status)
  const ci = pull ? deriveCi(t, thread.facts.ci) : undefined
  const facts = Object.entries(thread.facts).map(([, fact]) => `${fact.label ? `${localized(t, fact.label)} ` : ''}${localized(t, fact.value)}`)
  const title = [thread.title, ...facts].filter(Boolean).join('\n')
  const cells = <>
    <span className="dt-thread-kind"><Icon name={pull ? 'pull' : 'issue'} size={12} /></span>
    <span className="dt-thread-number">{identity.number}</span>
    {label && <span className={`dt-thread-status dt-thread-status-${status.tone}`} data-tone={status.tone}
      data-status={status.tone} style={STATUS_STYLES[status.tone]}>{label}</span>}
    {ci && <span className={`dt-thread-ci dt-thread-ci-${ci.tone}`} style={CI_STYLES[ci.tone]}>{ci.text}</span>}
    {thread.url && <span className="dt-thread-open"><Icon name="external" size={11} /></span>}
  </>
  return thread.url ? <a className="dt-thread-badge dt-thread-badge-link" href={thread.url} target="_blank" rel="noopener noreferrer"
    title={title} data-kind={pull ? 'pr' : 'issue'} data-status={status.tone}>{cells}</a>
    : <span className="dt-thread-badge" title={title} data-kind={pull ? 'pr' : 'issue'} data-status={status.tone}>{cells}</span>
}

export function TicketLine({ ticket, question, onChanged, context }: {
  ticket: TicketRow; question?: boolean; onChanged?: () => Promise<void>; context?: boolean
}) {
  const { t, call, navigate } = usePanel()
  const primary = usePanelData().setup?.accounts?.repository
  const status = ticketMark(t, ticket)
  const groups: { repository: string; threads: BadgeThread[] }[] = []
  const chips: ThreadFacts[] = []
  for (const thread of ticket.threads) {
    const identity = threadIdentity(thread)
    if (!identity) { chips.push(thread); continue }
    const repository = thread.repository ?? identity.repository ?? primary ?? ''
    let group = groups.find(item => item.repository === repository)
    if (!group) { group = { repository, threads: [] }; groups.push(group) }
    group.threads.push(thread)
  }
  const after = async (request: Promise<unknown>) => { await request; await onChanged?.() }
  const note = question && ticket.note && { ...ticket.note, text: readableMarkers(t, ticket.note.text) }
  const answer = ticket.reply && ticket.stage === 'person' && ticket.action === 'answer' ? ticket.reply : undefined
  return <li className="dt-row dt-link dt-ticket" data-state={question ? status.dot : undefined}>
    <div className="dt-ticket-stage"><StageMark state={status.dot} icon={status.icon} label={status.label} title={status.hint} /></div>
    <div className="dt-ticket-body">
      <div className="dt-row-title"><button type="button" className="dt-open dt-open-wrap" onClick={() => navigate({ page: 'execution',
        id: ticket.id })}>{ticket.title}</button></div>
      <div className="dt-row-meta dt-ticket-meta">
        {groups.map(group => <span key={group.repository || 'unknown'} className="dt-thread-group" data-repository={group.repository}>
          {group.repository && <span className="dt-thread-group-label">{group.repository}</span>}
          <span className="dt-thread-group-badges">
            {group.threads.map(thread => <ThreadBadge key={thread.key} ticket={ticket} thread={thread} />)}
          </span>
        </span>)}
        {chips.map(thread => <ThreadChip key={thread.key} thread={thread} />)}
        {context && <ContextTag />}
        {ticket.undelivered > 0 && <LabelValue label={t('ticketUndeliveredLabel')} value={ticket.undelivered} />}
        {note ? <span className={note.error ? 'dt-ticket-note dt-ticket-note-error' : 'dt-ticket-note'} title={note.text}>{note.text}</span>
          : <When at={ticket.updatedAt} />}
      </div>
      {/* Always render the actions container so every Ticket row keeps a uniform three-line height. */}
      <div className="dt-ticket-actions">{onChanged && <>
        {answer && <ActionLink href={answer.url} icon="message">{t('answerIn', { source: valueLabel(t, 'source',
          answer.source) })}</ActionLink>}
        {ticket.actions.retry && <ConfirmButton variant="outline" icon="refresh" label={t('retry')} title={t('retryTitle')}
          message={t('retryConfirm', { title: ticket.title })}
          onConfirm={() => after(call('POST tickets/:id/retry', { id: ticket.id }))} />}
        {ticket.actions.retry && ticket.sessionId && <SessionButton variant="outline" sessionId={ticket.sessionId} />}
        {ticket.actions.stop && <ConfirmButton variant="outline" icon="stop" label={t('stop')} title={t('stopConfirmTitle')}
          message={t('stopConfirm', { title: ticket.title })}
          onConfirm={() => after(call('POST tickets/:id/stop', { id: ticket.id }))} />}
      </>}</div>
    </div>
  </li>
}

function ContextTag() {
  const { t } = usePanel()
  return <Tag tone="quiet" title={t('contextOnlyHint')}>{t('contextOnly')}</Tag>
}
/** Thread list row; on a Ticket page, `ticketId` omits that Ticket from fanout targets and `context` marks context-only threads. */
export function ThreadLine({ thread, ticketId, context }: { thread: ThreadRow; ticketId?: string; context?: boolean }) {
  const { t, navigate } = usePanel()
  const live = thread.tickets.filter(ticket => ticket.state === 'open' && ticket.id !== ticketId)
  const { dot, icon, label } = threadMark(t, thread)
  const reaches = live.length > 0 && `${live[0]!.title}${live.length > 1 ? t('andMore', { count: live.length - 1 }) : ''}`
  return <li className="dt-row dt-link dt-ticket">
    <div className="dt-ticket-stage"><StageMark state={dot} icon={icon} label={label} /></div>
    <div className="dt-ticket-body">
      <div className="dt-row-title">
        <button type="button" className="dt-open" title={thread.pollError} onClick={() => navigate({ page: 'trigger',
          id: thread.key })}>{readableMarkers(t, thread.title)}</button>
      </div>
      <div className="dt-row-quote dt-line">
        {thread.latest && <>{actorName(t, thread.latest.actor)}{t('labelSeparator')}{readableMarkers(t, thread.latest.preview)
          || t('empty')}</>}
      </div>
      <div className="dt-row-meta dt-line">
        <ThreadChip thread={thread} />
        {context && <ContextTag />}
        {thread.pollError ? <span className="dt-line-text dt-error-text">{thread.pollError}</span> : reaches && <LabelValue
          label={t('fanoutTo')} value={reaches} />}
        <When at={thread.lastAt} />
      </div>
    </div>
  </li>
}

export function DecisionLine({ decision }: { decision: DecisionRow }) {
  const { t, navigate } = usePanel()
  const matched = decision.rules.filter(rule => rule.matched).map(rule => rule.name)
  const mark = decisionMark(t, decision.outcome)
  const preview = readableMarkers(t, decision.preview)
  const reason = decision.reason ? reasonLabel(t, decision.reason) : ''
  const open = () => decision.ticketId ? navigate({ page: 'execution', id: decision.ticketId })
    : navigate({ page: 'trigger', id: decision.thread, query: { trigger: decision.triggerIds[0] ?? '' } })
  return <li className="dt-row dt-link dt-ticket">
    <div className="dt-ticket-stage"><StageMark state={mark.dot} icon={mark.icon} label={mark.label} /></div>
    <div className="dt-ticket-body">
      <div className="dt-row-title">
        <button type="button" className="dt-open" title={reason || undefined} onClick={open}>
          {decision.ticketTitle ?? (decision.threadTitle ? readableMarkers(t, decision.threadTitle) : preview || t('empty'))}
        </button>
      </div>
      <div className="dt-row-quote dt-line">{preview}</div>
      <div className="dt-row-meta dt-line">
        {reason && <span className="dt-line-text">{reason}</span>}
        {matched.length > 0 && <LabelValue label={t('ruleLabel')} value={matched.join(t('listSeparator'))} />}
        <When at={decision.at} />
      </div>
    </div>
  </li>
}

function ThreadChip({ thread }: { thread: Pick<ThreadFacts, 'source' | 'facts' | 'url' | 'title'> }) {
  const { t } = usePanel()
  const cells = <>
    <span className="dt-chip-source">{valueLabel(t, 'source', thread.source)}</span>
    {Object.entries(thread.facts).map(([id, fact]) => {
      const text = `${fact.label ? `${localized(t, fact.label)} ` : ''}${localized(t, fact.value)}`
      return <span key={id} className={fact.problem ? 'dt-chip-fact dt-chip-problem' : 'dt-chip-fact'} title={text}>
        {fact.label && <span className="dt-chip-label">{localized(t, fact.label)}</span>}{localized(t, fact.value)}
      </span>
    })}
  </>
  return thread.url ? <a className="dt-chip dt-chip-link" href={thread.url} target="_blank" rel="noopener noreferrer" title={thread.title}>
    {cells}<span className="dt-chip-open"><Icon name="external" size={11} /></span>
  </a> : <span className="dt-chip">{cells}</span>
}

type Run<I> = { item: I; earlier: I[] }
/** Group consecutive automated items from the same sender so only the newest is shown by default. */
export function automatedRuns<I>(items: I[], sender: (item: I) => string | undefined): Run<I>[] {
  const runs: Run<I>[] = []
  for (const item of items) {
    const last = runs.at(-1), from = sender(item)
    if (last && from !== undefined && sender(last.item) === from) last.earlier.push(item)
    else runs.push({ item, earlier: [] })
  }
  return runs
}
export function Earlier({ items }: { items: { id: string; at: string; preview: string }[] }) {
  const { t } = usePanel()
  const [open, setOpen] = useState(false)
  if (!items.length) return null
  return <div>
    <button type="button" className="dt-textlink" aria-expanded={open} onClick={() => setOpen(!open)}>
      {open ? t('collapse') : t('automatedEarlier', { count: items.length })}
    </button>
    {open && <ul className="dt-plain-list dt-hint">{items.map(item => <li key={item.id}><When
      at={item.at} /> · {readableMarkers(t, item.preview) || t('empty')}</li>)}</ul>}
  </div>
}
