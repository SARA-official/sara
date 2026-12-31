import type { StatusKey } from './status-keys'

/**
 * Without zod on purpose: the browser needs these on every page, long before it checks an answer.
 * Import this file by its path there; everything else gets it from the package as before.
 */
export const TASK_WORKFLOW_STATUS_KEYS = [
  'backlog',
  'todo',
  'in_progress',
  'review',
  'done',
  'cancelled',
] as const satisfies readonly StatusKey[]

export type TaskWorkflowStatusKey = (typeof TASK_WORKFLOW_STATUS_KEYS)[number]

export const TASK_LABEL_KEYS = [
  'tasks.labels.overdue',
  'tasks.labels.dueSoon',
  'tasks.labels.urgent',
  'tasks.labels.paused',
  'tasks.labels.stopped',
  'tasks.labels.completed',
] as const
export type TaskLabelKey = (typeof TASK_LABEL_KEYS)[number]
