/** Ticket stage classification and retry eligibility (docs/003). */
import { latestAssignment, waitsForPerson, type Ticket } from './model.ts'

/** High-level execution stage of a ticket: waiting on a person, actively working or queued, idle between turns, or ended. */
export type TicketStage = { stage: 'person'; action: 'delivery' | 'answer' | 'review' | 'blocked' | 'failed' }
  | { stage: 'working'; action?: 'queued' } | { stage: 'idle' } | { stage: 'ended' }

/** Classifies a ticket's stage; the rules follow the table in docs/003 in order, where the first matching row wins. */
export function ticketStage(ticket: Ticket): TicketStage {
  if (ticket.ended) return { stage: 'ended' }
  if (ticket.delivery) return { stage: 'person', action: 'delivery' }
  if (ticket.attention) return { stage: 'person', action: 'answer' }
  const assignment = latestAssignment(ticket)
  const report = assignment?.report?.state
  // A pending Assignment waits for a free slot: the Ticket is queued for the executor, and no person owes anything, even
  // when an earlier Report was ready. A failed delivery or an open question above still needs a person, and stays first.
  if (!assignment || assignment.state === 'pending') return { stage: 'working', action: 'queued' }
  // Work is finished, nothing is queued, and a person must review or merge it.
  if (report === 'ready') return { stage: 'person', action: 'review' }
  // A Ticket whose own PR is still open waits for a person to review or merge it, whatever the last report said: no Trigger
  // will come, so calling it idle would tell the reader to wait for the wrong thing. A pending Assignment was handled first.
  if ((report === 'waiting' || assignment.state === 'ended') && ownsOpenThread(ticket)) return { stage: 'person', action: 'review' }
  // A human follow-up after a blocked or failed report returns the ticket to the executor.
  if ((report === 'blocked' || report === 'failed') && waitsForPerson(ticket)) return { stage: 'person', action: report }
  if (report === 'waiting' || assignment.state === 'ended') return { stage: 'idle' }
  return { stage: 'working' }
}

/** True when the Ticket opened a Thread, such as its pull request, that has not been reported closed yet. */
function ownsOpenThread(ticket: Ticket): boolean {
  return (ticket.follows ?? []).some(item => item.own && !item.closed)
}

/** True when an open ticket is stalled on a blocked/failed report without a newer human follow-up, or has a failed input delivery. */
export function canRetry(ticket: Ticket): boolean {
  return !ticket.ended && (waitsForPerson(ticket) || !!ticket.delivery)
}
