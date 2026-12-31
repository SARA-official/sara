/**
 * The state notice's prop contract — six kinds, and the distinctions between them are the point.
 *
 * Two of the six exist purely so a later merge cannot collapse them into one:
 *
 * - **`filteredEmpty` is not `empty`.** "No tasks match this filter" and "there are no tasks" are
 *   different truths and need different exits — one offers a reset, the other offers a first task.
 *   6B.2 names this explicitly, and the two kinds are separate so no catalogue edit can quietly
 *   make them the same sentence.
 * - **`forbidden` is not `empty`.** A reader who may not see a board must be told that, not shown
 *   an empty one. A denial rendered as emptiness is the most expensive mistake on this list,
 *   because it looks like the product working.
 *
 * `partial` reports a result the backend itself called incomplete. `error` and `loading` are the
 * ordinary two. Every kind stays in the union whether or not it currently has a call site, because
 * the closed union is what makes the distinctions testable.
 */

import type { ApiErrorParam } from '@sara/contracts'

export type TasksStateKind =
  | 'loading'
  | 'empty'
  | 'filteredEmpty'
  | 'partial'
  | 'error'
  | 'forbidden'

/** Iteration order for tests and previews. */
export const TASKS_STATE_KINDS: readonly TasksStateKind[] = [
  'loading',
  'empty',
  'filteredEmpty',
  'partial',
  'error',
  'forbidden',
]

/** The default line for each kind, so a caller with nothing better to say still says the truth. */
export const TASKS_STATE_MESSAGE_KEY: Readonly<Record<TasksStateKind, string>> = {
  loading: 'tasks.states.loading',
  empty: 'tasks.states.empty',
  filteredEmpty: 'tasks.states.filteredEmpty',
  partial: 'tasks.states.partial',
  error: 'tasks.states.error',
  forbidden: 'tasks.states.forbidden',
}

/** One exit from a state. A state with no way out is a dead end, not a state. */
export interface TasksStateAction {
  /** Fully qualified, like every key this feature produces — for example `tasks.actions.reset`. */
  labelKey: string
  onAction: () => void
}

export interface TasksStateNoticeProps {
  kind: TasksStateKind
  /**
   * Fully qualified catalogue key for the single line — `tasks.states.filteredEmpty`,
   * `errors.TASK_UNAUTHORIZED`. Resolved through the root translator, because the key a failure
   * arrives with comes from `normalizeApiError` and lives in the `errors` namespace.
   *
   * Absent falls back to the kind's own key. Never a raw backend sentence.
   */
  messageKey?: string
  params?: Record<string, ApiErrorParam>
  /** At most one. Error states carry exactly one. */
  action?: TasksStateAction | null
  /** Support detail for a failure: the backend's trace id. Never primary copy. */
  traceId?: string | null
  className?: string
}
