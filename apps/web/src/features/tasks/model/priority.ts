/**
 * Priority: the key, its catalogue key, and the mark the card draws.
 *
 * A priority is a machine key from the contract. Nothing here reads a label, and nothing here
 * assigns a colour — the mark is a shape decision (filled, ring, nothing at all) and the shape is
 * what carries the meaning when colour is unavailable.
 */

import type { TaskPriorityKey } from '@sara/contracts'

/** Ascending, lowest first. The order is the contract's, not a sort the client invents. */
export const TASK_PRIORITY_KEYS = ['low', 'medium', 'high', 'urgent'] as const

/**
 * How the 6px dot is drawn.
 *
 * From the canon: urgent is filled, high is a ring, and medium and low draw nothing. A card without
 * a dot is a card whose priority is unremarkable — that is information, and painting four dots in
 * four shades would destroy it.
 */
export type TaskPriorityMark = 'filled' | 'ring' | 'none'

const PRIORITY_MARK: Readonly<Record<TaskPriorityKey, TaskPriorityMark>> = {
  low: 'none',
  medium: 'none',
  high: 'ring',
  urgent: 'filled',
}

export function taskPriorityMark(priority: TaskPriorityKey): TaskPriorityMark {
  return PRIORITY_MARK[priority] ?? 'none'
}

/**
 * The catalogue key for a priority.
 *
 * Fully qualified, like every key this feature produces, and resolved with the root translator —
 * one notice renders keys from `tasks.*`, `status.*` and `errors.*` in the same sentence, so a
 * namespaced translator would resolve a third of them and print the rest as their own names.
 */
export function taskPriorityTranslationKey(priority: TaskPriorityKey): string {
  return `tasks.priority.${priority}`
}

/** Narrows an unknown value — a URL parameter, say — to a priority key. */
export function isTaskPriorityKey(value: unknown): value is TaskPriorityKey {
  return typeof value === 'string' && TASK_PRIORITY_KEYS.indexOf(value as TaskPriorityKey) >= 0
}
