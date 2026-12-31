/**
 * The selection bar's prop contract.
 *
 * Selection is always available — a checkbox appears on hover and on focus — and it is scoped to
 * the loaded page. The bar says so: `scopeMessageKey` is a required prop, not an optional caption,
 * because 6B.3 allows scoping selection to the page only on the condition that the surface states
 * it. An "N selected" with no scope is the ambiguous select-all that becomes a data-loss hazard the
 * moment the next control is Delete.
 *
 * Every action is one command over the whole selection. There is no per-id loop anywhere behind
 * these callbacks, and the outcome that comes back carries a reason per item — a generic "some
 * items failed" is a UI-003 truthfulness failure (6B.3).
 */

import type { TaskPriorityKey, TaskWorkflowStatusKey } from '@sara/contracts'

import type { TaskBulkOutcome } from '../../data/bulk-commands'
import type { TaskBulkRequestFailure } from '../../data/use-task-bulk'
import type { TranslationValues } from '../../model/translation-values'
import type { TaskAssigneeOption } from '../detail/contract'
import type { TasksFilterOption } from '../toolbar/contract'

export interface TaskSelectionBarProps {
  selectedCount: number
  /**
   * Namespace-relative key for the sentence that names the scope, e.g. "on this page". Required:
   * the scope is a condition of scoping, not decoration.
   */
  scopeMessageKey: string
  /**
   * ICU arguments for that sentence — extension, W2-C.
   *
   * The scope is more useful said with a number in it ("Applies to the 50 loaded tasks") than as a
   * bare claim, and the number is the loaded page's length, which only the caller knows. Optional,
   * because a scope sentence without a placeholder ignores what it is not asked for; required would
   * have been a change to a shipped call site for no gain.
   */
  scopeMessageParams?: TranslationValues
  /** The backend's 200-id ceiling, so the bar can state it before a command is refused. */
  maxSelectable: number

  onClear: () => void

  onSetStatus: (status: TaskWorkflowStatusKey) => void
  onSetPriority: (priority: TaskPriorityKey) => void
  /** `null` is explicit unassignment. */
  onAssign: (assignee: { kind: 'user' | 'agent'; id: string } | null) => void
  /** `null` moves the tasks off every board. */
  onMoveToBoard: (boardId: string | null) => void
  onDelete: () => void

  boardOptions: readonly TasksFilterOption[]
  /**
   * Who the selection can be assigned to — extension, W2-C.
   *
   * `onAssign` was in the contract from the start and had no options to offer, which made the
   * command unreachable. Optional and empty by default: a combobox with nothing in it is not a
   * control, so the assign action is not rendered until the caller has an answer.
   */
  assigneeOptions?: readonly TaskAssigneeOption[]
  /**
   * Titles for the ids a command may fail on, by id — extension, W2-C.
   *
   * A failure carries a `task_id` and no name, and a list of UUIDs with reasons beside them is a
   * raw id as primary user-facing information (UI-004). The caller has the loaded page and
   * therefore the titles; a failure whose title is missing is rendered as its reason alone, never
   * as its id.
   */
  failureTitles?: Readonly<Record<string, string>>

  busy: boolean
  /**
   * The last command's per-item result, or null. Rendered as a list of named failures with their
   * own translated reasons — never summarised into a count.
   */
  outcome: TaskBulkOutcome | null
  onDismissOutcome: () => void
  /** A whole-request failure, distinct from a successful response with failed items. */
  requestFailure?: TaskBulkRequestFailure | null
  onDismissRequestFailure?: () => void
  /** Present only when the backend called at least one failure retryable. */
  onRetryFailures?: () => void
}
