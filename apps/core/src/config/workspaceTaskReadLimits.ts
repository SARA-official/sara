/**
 * Bounds and vocabulary the task read surface and the task reader must agree on.
 *
 * A leaf on purpose, for the same reason `emailRetrievalLimits.ts` is one: the model-facing schema
 * names the status vocabulary and the gateway filters on it, and if each owns its own literal the
 * two will disagree the first time one moves. Neither side should have to import the other to find
 * out — the tool-disclosure layer depending on a read gateway, or the reverse, is a dependency that
 * exists only to share a list.
 *
 * The two status sets are the design's vocabulary anchor (doc 40): every shape means the same thing
 * by "open" and by "closed". Together they are exactly the six values `task_status_canonical_check`
 * admits, so no task is outside both sets and none is in both.
 */

/** Work that is still in front of the user. */
export const TASK_OPEN_STATUSES = ['todo', 'in_progress', 'review', 'backlog'] as const

/** Work that is behind them. Asking for these is legitimate verify territory, never a default. */
export const TASK_CLOSED_STATUSES = ['done', 'cancelled'] as const

export const TASK_STATUSES = [...TASK_OPEN_STATUSES, ...TASK_CLOSED_STATUSES] as const

export type TaskOpenStatus = (typeof TASK_OPEN_STATUSES)[number]
export type TaskClosedStatus = (typeof TASK_CLOSED_STATUSES)[number]
export type TaskStatus = (typeof TASK_STATUSES)[number]

/** `task_priority_check`, verbatim. Stored order, not an urgency ranking — see the gateway. */
export const TASK_PRIORITIES = ['low', 'medium', 'high', 'urgent'] as const

export type TaskPriority = (typeof TASK_PRIORITIES)[number]

/**
 * Preview-projection budgets, in characters.
 *
 * `workspace_read` runs at `result_level: preview`, and the email design already fixed what preview
 * means: metadata, identifiers and short text, never full bodies. A task's `description` and
 * `definition_of_done` are bodies; they are absent from a preview record entirely. The single-record
 * lookup that is the escalation from one returns every text whole.
 */
export const TASK_PREVIEW_TITLE_CHARS = 160
export const TASK_PREVIEW_NEXT_ACTION_CHARS = 200
export const TASK_PREVIEW_BLOCKED_REASON_CHARS = 120

/** Records returned by one task read; mirrors the count cap of the typed schema. */
export const TASK_READ_MAX_COUNT = 100
export const TASK_READ_DEFAULT_COUNT = 3

/** Status values accepted in one filter, and priorities. Both mirror the typed schema's caps. */
export const TASK_READ_MAX_STATUS_FILTER = TASK_STATUSES.length
export const TASK_READ_MAX_PRIORITY_FILTER = TASK_PRIORITIES.length
