/**
 * The detail drawer's prop contract — 640px, full width below 1080.
 *
 * **The drawer renders only what the read model carries.** The canon draws Description, Steps,
 * Result, What happened and How it was done. The read model publishes `description` and nothing
 * else on that list: there are no subtasks, no comments and no history in `TaskReadModelItem`, and
 * a drawer that requested them separately would publish more about one task than the list publishes
 * about all of them — which is how the two renderings start disagreeing. Where the backend
 * publishes nothing, the surface renders less. The four missing sections are blockers against 1B,
 * recorded in the parity document, not stubs waiting to be filled with a guess.
 *
 * The title and the description are edited in place — one field each, saved when it is left — and
 * the property list is live: status, assignee, due date and priority are editable through the task
 * CRUD that already exists, and each edit reports its own failure. `Part of` is the parent task,
 * and it renders the parent's id-free placeholder when there is no parent — never a bare UUID
 * (UI-004).
 */

import type { TaskPriorityKey, TaskWorkflowStatusKey } from '@sara/contracts'

import type { TaskDetailPosition, TaskDetailView } from '../../model/read-model'
import type { TranslationValues } from '../../model/translation-values'

/**
 * One assignee choice. A user and an AI employee are different kinds and the combobox says which
 * (UI-002). `label` is user content and is never translated.
 */
export interface TaskAssigneeOption {
  agentKey?: string | null
  isTest?: boolean
  kind: 'user' | 'agent'
  /** Login e-mail of a user option; lets the screen recognise the signed-in reader ("Mir zugewiesen"). */
  email?: string | null
  id: string
  label: string
  avatarUrl: string | null
}

/** A failure that belongs to one edit, in the reader's language. */
export interface TaskDetailFailure {
  messageKey: string
  params: TranslationValues
  retryable: boolean
}

export interface TaskDetailProps {
  /** Null closes the drawer. The drawer never fetches; it is handed a task from the loaded page. */
  task: TaskDetailView | null
  /**
   * "N of M" for the header, where M is the loaded page's length — because previous and next walk
   * that page. Calling it "3 of 412" while next stops at 50 is the pagination lie UI-007 forbids.
   */
  position: TaskDetailPosition | null

  onClose: () => void
  onNavigate: (taskId: string) => void

  /** The trimmed title. Never empty: the field rejects an empty title rather than sending one. */
  onTitleChange: (title: string) => void
  /** The trimmed description. The empty string is a cleared description — the store has no null. */
  onDescriptionChange: (description: string) => void
  onStatusChange: (status: TaskWorkflowStatusKey) => void
  onPriorityChange: (priority: TaskPriorityKey) => void
  onRunsPerDayLimitChange?: (limit: number) => void
  /** `null` is explicit unassignment. Absent is not a value the drawer can send. */
  onAssigneeChange: (assignee: { kind: 'user' | 'agent'; id: string } | null) => void
  /** ISO 8601 or null. Parsed and formatted by the field, only through `@/i18n/formats`. */
  onDueDateChange: (dueDate: string | null) => void
  /**
   * The task's primary Board, or `null` to take it off every Board.
   *
   * `null` is a value, not an omission: the route's update schema types `board_id` as nullable, so
   * "no Board" is a state the drawer can ask for rather than one it can only observe.
   */
  onBoardChange: (boardId: string | null) => void
  /** Refresh the canonical Tasks read model after an explicit Board-membership mutation. */
  onMembershipsChange?: () => void

  /**
   * Duplicate this task. The backend makes the copy and owns its id, so the drawer asks and then
   * moves to whatever came back — it never invents the copy it is about to open.
   */
  onDuplicate: () => void
  /**
   * Delete this task. Confirmed in the drawer before this is called: `POST /api/tasks/bulk/delete`
   * sets `deleted_at` and publishes no restore path, so there is no undo to offer afterwards and
   * the confirmation is the only place the consequence can be stated (WRK-004).
   */
  onDelete: () => void

  assigneeOptions: readonly TaskAssigneeOption[]

  /**
   * What happened to the card after a Board change, in the reader's language, or null.
   *
   * A task moved off the Board the route is filtered by is still the open task, but the list behind
   * the drawer will not carry it any more. The sentence is composed by the screen — it is the one
   * place that knows both the filter and the Board's name — and announced here, beside the control
   * that caused it, because that is where the reader is looking.
   *
   * This region owns the sentence outright while the drawer is open: the screen suppresses its own
   * one for as long as it is, because two live regions carrying one sentence is how a reader hears
   * it twice. The screen's region takes it back when the drawer closes.
   */
  boardAnnouncement?: string | null

  /**
   * What just finished, said out loud inside the drawer.
   *
   * A duplicate moves the drawer to the copy, and a drawer that changed its contents without saying
   * why is a change a screen reader never hears. It lives here rather than on the screen because
   * the drawer is `aria-modal`: a live region behind it is a region the reader is not in — which is
   * the same reason the Board sentence above is passed in rather than left on the screen.
   */
  announcement?: string | null

  /** True while one of the edits above is in flight. */
  busy?: boolean
  /** The last edit that failed, or null. A silent failed edit is worse than no edit. */
  failure: TaskDetailFailure | null
}
