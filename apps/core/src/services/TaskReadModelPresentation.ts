import type { TaskWorkflowStatusKey } from '@sara/contracts'

export type TaskPresentationLabelKey =
  | 'tasks.labels.overdue'
  | 'tasks.labels.dueSoon'
  | 'tasks.labels.urgent'
  | 'tasks.labels.paused'
  | 'tasks.labels.stopped'
  | 'tasks.labels.completed'

export function deriveTaskPresentation(input: {
  status: TaskWorkflowStatusKey
  priority: string
  controlState: string
  dueDate: Date | string | null
  completedSubtasks: number
  totalSubtasks: number
  now?: Date
}) {
  const total = Math.max(0, input.totalSubtasks)
  const completed = Math.min(total, Math.max(0, input.completedSubtasks))
  const percent =
    total > 0 ? Math.round((completed / total) * 100) : input.status === 'done' ? 100 : 0
  const labelKeys: TaskPresentationLabelKey[] = []

  if (input.status === 'done') labelKeys.push('tasks.labels.completed')
  if (input.priority === 'urgent') labelKeys.push('tasks.labels.urgent')
  if (input.controlState === 'paused') labelKeys.push('tasks.labels.paused')
  if (input.controlState === 'stopped') labelKeys.push('tasks.labels.stopped')

  if (input.dueDate && input.status !== 'done' && input.status !== 'cancelled') {
    const now = input.now ?? new Date()
    const dueDate = input.dueDate instanceof Date ? input.dueDate : new Date(input.dueDate)
    const dueInMs = dueDate.getTime() - now.getTime()
    if (dueInMs < 0) labelKeys.push('tasks.labels.overdue')
    else if (dueInMs <= 7 * 24 * 60 * 60 * 1000) labelKeys.push('tasks.labels.dueSoon')
  }

  return {
    progress: {
      completed,
      total,
      percent,
      label_key: 'tasks.progress.completed' as const,
      label_params: { completed, total, percent },
    },
    label_keys: labelKeys,
  }
}
