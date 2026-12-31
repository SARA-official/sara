export const STATUS_KEYS = [
  'not_started',
  'backlog',
  'todo',
  'pending',
  'queued',
  'running',
  'in_progress',
  'review',
  'needs_input',
  'paused',
  'blocked',
  'done',
  'completed',
  'completed_with_warnings',
  'failed',
  'cancelled',
  'archived',
] as const
export type StatusKey = (typeof STATUS_KEYS)[number]

export const STATUS_TRANSLATION_KEY: Record<StatusKey, string> = {
  not_started: 'status.notStarted',
  backlog: 'status.backlog',
  todo: 'status.todo',
  pending: 'status.pending',
  queued: 'status.queued',
  running: 'status.running',
  in_progress: 'status.inProgress',
  review: 'status.review',
  needs_input: 'status.needsInput',
  paused: 'status.paused',
  blocked: 'status.blocked',
  done: 'status.done',
  completed: 'status.completed',
  completed_with_warnings: 'status.completedWithWarnings',
  failed: 'status.failed',
  cancelled: 'status.cancelled',
  archived: 'status.archived',
}

export type StatusTone = 'neutral' | 'info' | 'progress' | 'attention' | 'success' | 'danger'

export const STATUS_TONE: Record<StatusKey, StatusTone> = {
  not_started: 'neutral',
  backlog: 'neutral',
  todo: 'info',
  pending: 'info',
  queued: 'info',
  running: 'progress',
  in_progress: 'progress',
  review: 'attention',
  needs_input: 'attention',
  paused: 'attention',
  blocked: 'attention',
  done: 'success',
  completed: 'success',
  completed_with_warnings: 'attention',
  failed: 'attention',
  cancelled: 'neutral',
  archived: 'neutral',
}

export function isStatusKey(value: unknown): value is StatusKey {
  return typeof value === 'string' && STATUS_KEYS.includes(value as StatusKey)
}

export const RUNTIME_EVENT_PHASES = ['started', 'running', 'completed', 'errored'] as const
export type RuntimeEventPhase = (typeof RUNTIME_EVENT_PHASES)[number]

export interface RuntimeEvent {
  status_key: string
  phase: RuntimeEventPhase
  state: string
}

export function isRuntimeEventPhase(value: unknown): value is RuntimeEventPhase {
  return typeof value === 'string' && RUNTIME_EVENT_PHASES.includes(value as RuntimeEventPhase)
}

export function isRuntimeEvent(value: unknown): value is RuntimeEvent {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false

  const record = value as Record<string, unknown>
  return (
    typeof record.status_key === 'string' &&
    isRuntimeEventPhase(record.phase) &&
    typeof record.state === 'string'
  )
}
