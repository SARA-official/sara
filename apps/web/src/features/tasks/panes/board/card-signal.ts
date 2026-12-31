/**
 * The one signal line of a board card (spec section 7: "at most one signal line").
 *
 * Priority, first match wins: a question or review that waits on the viewer, then a wait on
 * someone else, then "not moving", then an agent at work (or paused/stopped). Everything is read
 * from what Core already publishes (open questions, the opt-in flow projection, the assignee kind,
 * the control state); nothing is inferred from text or computed from dates here.
 */

import type { TaskCardView } from '../../model/read-model'

/** Spec section 3: an in-progress task counts as not moving after three days without a change. */
const NOT_MOVING_AFTER_DAYS = 3

export type CardSignal =
  | { kind: 'needsYou'; question: string | null }
  | { kind: 'waiting'; name: string | null }
  | { kind: 'notMoving'; days: number | null; since: string | null }
  | { kind: 'agentWorking'; name: string }
  | { kind: 'agentHeld'; name: string; state: 'paused' | 'stopped' }

function record(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : null
}

/** The detail view the board really carries is a card view plus `controlState`; read it tolerantly. */
function controlStateOf(item: TaskCardView): string | null {
  const state = (item as { controlState?: unknown }).controlState
  return typeof state === 'string' ? state : null
}

export function cardSignal(item: TaskCardView): CardSignal | null {
  const closed = item.status === 'done' || item.status === 'cancelled'
  if (closed) return null

  const flow = record(item.flow)
  const ownership = record(flow?.ownership)
  const movement = record(flow?.movement)

  const viewerQuestion = item.openQuestions?.find((question) => question.recipient_is_viewer)
  if (viewerQuestion) return { kind: 'needsYou', question: viewerQuestion.question }
  if (item.status === 'review' && ownership?.bucket === 'on_you') {
    return { kind: 'needsYou', question: null }
  }

  const waitingName = item.waitingForName ?? item.waitingForPersonName
  if (
    Boolean(waitingName) ||
    ownership?.addressed_wait === 'unknown_recipient' ||
    Boolean(item.openQuestions?.length)
  ) {
    return { kind: 'waiting', name: waitingName ?? null }
  }

  if (item.status === 'in_progress') {
    const days = typeof movement?.recorded_days_since_last === 'number' ? movement.recorded_days_since_last : null
    const since = typeof movement?.last_recorded_at === 'string' ? movement.last_recorded_at : null
    if (movement?.no_recorded_movement_for_7_days === true || (days !== null && days >= NOT_MOVING_AFTER_DAYS)) {
      return { kind: 'notMoving', days, since }
    }
  }

  if (item.assignee.present && item.assignee.kind === 'agent') {
    const state = controlStateOf(item)
    if (state === 'paused' || state === 'stopped') {
      return { kind: 'agentHeld', name: item.assignee.label, state }
    }
    if (item.status === 'in_progress' && state === 'active') {
      return { kind: 'agentWorking', name: item.assignee.label }
    }
  }

  return null
}
