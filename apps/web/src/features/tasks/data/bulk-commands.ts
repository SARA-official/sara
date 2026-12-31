/**
 * What one bulk command actually did — per item, in the reader's language.
 *
 * Bulk actions are where this route earns its keep, and the case to design for is partial failure:
 * 37 of 40 succeeded and three did not, each for its own reason. 6B.3 calls a generic "some items
 * failed" a UI-003 truthfulness failure, so the mapping below keeps every item's own `error.code`
 * and turns it into a catalogue key with its own parameters. Nothing is collapsed into a count.
 *
 * Three facts about the shape, each of which changes what the surface may say:
 *
 * - **A response with failures is a successful response.** The HTTP request worked; some operations
 *   did not. `allFailed` is therefore an outcome, not a route-level error, and the screen keeps
 *   showing the list (6B.3).
 * - **Nothing is optimistic.** The ids that succeeded are the ids the backend said succeeded. A
 *   bulk command has no snapshot and no rollback because it never claimed anything in advance.
 * - **`summary` is read, not recomputed.** It is checked against `results` and a disagreement is
 *   reported rather than silently resolved — the backend's counts are the record.
 *
 * Everything here is pure. The hooks that issue the commands are in `use-task-bulk.ts`.
 */

import { type TaskBulkCommandResponse } from '@sara/contracts'

import { taskErrorMessageKey } from './api-errors'

import { toTranslationValues, type TranslationValues } from '../model/translation-values'

export { TASK_BULK_MAX_IDS } from '../model/selection'

/** One item that did not make it, with the backend's own reason. */
export interface TaskBulkFailureView {
  taskId: string
  /** The backend's stable code. Kept so a support conversation can name it. */
  code: string
  /** `errors.<CODE>` — the catalogue entry the surface prints. */
  messageKey: string
  /** ICU arguments for that entry, narrowed from the backend's params. */
  params: TranslationValues
  /** The backend's own judgement. A retry affordance appears because of this, never because of a code. */
  retryable: boolean
}

/**
 * How a command ended.
 *
 * `empty` is the outcome of a command that was never issued, and it exists so an empty selection
 * has a rendering that is not an error.
 */
export type TaskBulkOutcomeKind = 'empty' | 'allSucceeded' | 'allFailed' | 'partial'

/**
 * Which command produced an outcome.
 *
 * The same five kinds `useTaskBulkCommand` issues. An outcome carries the one that made it because
 * the sentence reporting it has a verb in it, and a delete reported as "40 tasks updated" is a
 * UI-003 truthfulness failure of exactly the kind the per-item reasons below are careful to avoid.
 */
export const TASK_BULK_COMMAND_KINDS = [
  'status',
  'priority',
  'assignment',
  'move',
  'delete',
] as const

export type TaskBulkCommandKind = (typeof TASK_BULK_COMMAND_KINDS)[number]

export interface TaskBulkOutcome {
  kind: TaskBulkOutcomeKind
  /** The command that produced it. `null` only on the outcome of a command that never ran. */
  command: TaskBulkCommandKind | null
  requested: number
  succeeded: number
  failed: number
  succeededIds: string[]
  failures: TaskBulkFailureView[]
  /** A command-level reason, when the backend attached one to the summary. */
  summaryFailure: Omit<TaskBulkFailureView, 'taskId'> | null
  traceId: string | null
  /**
   * True when `summary` and `results` disagree about the counts. The surface renders `results`,
   * because that is the part with names attached, and the disagreement is worth a diagnostic.
   */
  countsDisagree: boolean
}

/**
 * The outcome of a command that never ran.
 *
 * `command` is null rather than the kind that was refused: nothing was issued, so no verb is true
 * of it, and `tasks.bulk.outcome.empty` is the one sentence here that names no action.
 */
export const EMPTY_TASK_BULK_OUTCOME: TaskBulkOutcome = {
  kind: 'empty',
  command: null,
  requested: 0,
  succeeded: 0,
  failed: 0,
  succeededIds: [],
  failures: [],
  summaryFailure: null,
  traceId: null,
  countsDisagree: false,
}

function toFailureView(
  taskId: string,
  error: {
    code: string
    retryable: boolean
    params?: Record<string, string | number | boolean | null>
  }
): TaskBulkFailureView {
  return {
    taskId,
    code: error.code,
    messageKey: taskErrorMessageKey(error.code),
    params: toTranslationValues(error.params),
    retryable: error.retryable,
  }
}

/**
 * Reads one bulk response into the outcome the surface renders.
 *
 * A failed item with no `error` object still becomes a failure — with `TASK_BULK_ITEM_FAILED` as
 * its code, which is the honest statement that the backend refused without saying why. Inventing a
 * plausible reason would be worse than printing the generic one.
 */
export function toTaskBulkOutcome(
  response: TaskBulkCommandResponse,
  command: TaskBulkCommandKind
): TaskBulkOutcome {
  const succeededIds: string[] = []
  const failures: TaskBulkFailureView[] = []

  for (const result of response.results) {
    if (result.ok) {
      succeededIds.push(result.id)
      continue
    }
    failures.push(
      toFailureView(result.id, result.error ?? { code: 'TASK_BULK_ITEM_FAILED', retryable: false })
    )
  }

  const summary = response.summary
  const countsDisagree =
    summary.succeeded !== succeededIds.length ||
    summary.failed !== failures.length ||
    summary.requested !== response.results.length

  let kind: TaskBulkOutcomeKind = 'partial'
  if (response.results.length === 0) kind = 'empty'
  else if (failures.length === 0) kind = 'allSucceeded'
  else if (succeededIds.length === 0) kind = 'allFailed'

  const summaryError = summary.error

  return {
    kind,
    command,
    requested: summary.requested,
    succeeded: summary.succeeded,
    failed: summary.failed,
    succeededIds,
    failures,
    summaryFailure: summaryError
      ? {
          code: summaryError.code,
          messageKey: taskErrorMessageKey(summaryError.code),
          params: toTranslationValues(summaryError.params),
          retryable: summaryError.retryable,
        }
      : null,
    traceId: response.trace_id ?? null,
    countsDisagree,
  }
}

/**
 * The verb each command reports with.
 *
 * Three sentences rather than five, because three is how many distinct things the reader is told:
 * a status, a priority and an assignment change all *update* the tasks they name, a board move
 * *moves* them, and a delete *deletes* them. Written as a map rather than a conditional so that
 * giving one of the three its own wording later is a catalogue entry and a line here, and so that a
 * sixth command cannot be added without answering the question.
 */
const TASK_BULK_OUTCOME_VERB: Record<TaskBulkCommandKind, 'updated' | 'moved' | 'deleted'> = {
  status: 'updated',
  priority: 'updated',
  assignment: 'updated',
  move: 'moved',
  delete: 'deleted',
}

/**
 * The catalogue key for the sentence that reports an outcome.
 *
 * One key per verb and kind, each taking `{succeeded, failed, requested}`, so the partial case can
 * say how many of how many in a grammar the catalogue owns. The per-item reasons are rendered
 * beside it from `failures`; this key never stands in for them.
 *
 * The verb comes from the command, which is why the outcome carries it: reporting a bulk delete as
 * "40 tasks updated" told the reader — and a screen reader, out loud — that forty tasks still
 * exist. `empty` is the one kind with no verb in it, because no command ran.
 */
export function taskBulkOutcomeMessageKey(outcome: TaskBulkOutcome): string {
  if (outcome.kind === 'empty' || outcome.command === null) return 'tasks.bulk.outcome.empty'
  return `tasks.bulk.outcome.${TASK_BULK_OUTCOME_VERB[outcome.command]}.${outcome.kind}`
}

/** ICU arguments for that sentence, taken from the backend's summary. */
export function taskBulkOutcomeValues(outcome: TaskBulkOutcome): TranslationValues {
  return {
    requested: outcome.requested,
    succeeded: outcome.succeeded,
    failed: outcome.failed,
  }
}

/** True when at least one failure is worth offering a retry for. The backend decides, per item. */
export function hasRetryableFailure(outcome: TaskBulkOutcome): boolean {
  return outcome.failures.some((failure) => failure.retryable)
}

/** The ids a retry would be issued with — only the ones the backend called retryable. */
export function retryableFailureIds(outcome: TaskBulkOutcome): string[] {
  return outcome.failures.filter((failure) => failure.retryable).map((failure) => failure.taskId)
}
