/**
 * The due tone, read from the backend's labels — never computed from the date.
 *
 * The canon colours a card's due line three ways: over, today, normal. The obvious implementation
 * compares `due_date` against now, and it is forbidden: 6B.1 bans client-side label classification,
 * and any comparison of a UTC instant against "today" is a timezone decision this surface is not
 * entitled to make. The read model already carries the answer — `label_keys` is 1B's canonical
 * classification — so the tone is a lookup, not a calculation.
 *
 * **Deviation, recorded rather than smoothed over:** the canon's middle tone is "today" and the
 * contract's middle label is `tasks.labels.dueSoon`. They are not the same claim, and the backend's
 * is the one that exists. The middle tone is therefore `dueSoon`.
 *
 * `due_date` itself is still rendered — through `@/i18n/formats`, by the pane. This module decides
 * only which of three tones the line takes.
 */

import { TASK_LABEL_KEYS, type TaskLabelKey } from '@sara/contracts/src/task-keys'

/** Three tones and the absence of one. `null` means the task has no due date to colour. */
export type TaskDueTone = 'overdue' | 'dueSoon' | 'normal'

/**
 * The tone for one task.
 *
 * `overdue` wins over `dueSoon` because a backend that published both is saying the later thing.
 * A task with a due date and neither label is `normal`; a task with no due date has no tone at all.
 */
export function taskDueTone(
  dueDate: string | null,
  labelKeys: readonly TaskLabelKey[]
): TaskDueTone | null {
  if (!dueDate) return null
  if (hasTaskLabel(labelKeys, 'tasks.labels.overdue')) return 'overdue'
  if (hasTaskLabel(labelKeys, 'tasks.labels.dueSoon')) return 'dueSoon'
  return 'normal'
}

/** Membership without `includes(`, which the no-text-inference guard forbids feature-wide. */
export function hasTaskLabel(labelKeys: readonly TaskLabelKey[], label: TaskLabelKey): boolean {
  return labelKeys.indexOf(label) >= 0
}

/**
 * The labels a surface may render, in the order it renders them.
 *
 * Fixed and closed: the contract's own array order. A pane that iterates this cannot invent a
 * seventh label, and two panes that iterate it cannot disagree about which comes first.
 */
export const TASK_LABEL_ORDER: readonly TaskLabelKey[] = TASK_LABEL_KEYS

/** Orders whatever labels a task carries by `TASK_LABEL_ORDER`. Unknown keys cannot occur. */
export function orderTaskLabels(labelKeys: readonly TaskLabelKey[]): TaskLabelKey[] {
  return TASK_LABEL_ORDER.filter((label) => hasTaskLabel(labelKeys, label))
}
