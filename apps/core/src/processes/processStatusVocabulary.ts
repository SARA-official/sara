export const PROCESS_STATUSES = [
  'healthy',
  'running',
  'waiting',
  'paused',
  'blocked',
  'failed',
  'partial',
  'completed',
  'disabled',
  'legacy',
  'stale',
  'unknown',
] as const

export type ProcessStatus = (typeof PROCESS_STATUSES)[number]

export const PROCESS_CLASSIFICATIONS = [
  'required',
  'transitional',
  'legacy',
  'noisy',
  'stale',
  'broken',
  'duplicate',
  'unknown',
] as const

export type ProcessClassification = (typeof PROCESS_CLASSIFICATIONS)[number]

export const PROCESS_FUTURE_ACTIONS = [
  'restart_worker',
  'retry_failed',
  'continue_import',
  'reconnect_account',
  'pause_processing',
  'resume_processing',
  'clear_stale_active_job',
  'release_expired_lease',
  'disable_unsupported_provider',
  'mark_abandoned',
] as const

export type ProcessFutureActionId = (typeof PROCESS_FUTURE_ACTIONS)[number]

export const PROCESS_ACTION_RISKS = ['low', 'medium', 'high', 'critical'] as const

export type ProcessActionRisk = (typeof PROCESS_ACTION_RISKS)[number]

const failedLedgerStatuses = new Set(['error', 'failed', 'dead_letter', 'permanent_error'])
const runningLedgerStatuses = new Set(['running', 'processing', 'in_progress', 'active'])
const waitingLedgerStatuses = new Set(['pending', 'queued', 'waiting', 'scheduled'])
const pausedLedgerStatuses = new Set(['paused'])
const completedLedgerStatuses = new Set(['success', 'succeeded', 'completed', 'done'])
const partialLedgerStatuses = new Set(['partial', 'partial_failure'])
const blockedLedgerStatuses = new Set(['blocked', 'needs_input', 'cancelled'])
const disabledLedgerStatuses = new Set(['disabled', 'revoked'])

export function isProcessStatus(value: unknown): value is ProcessStatus {
  return typeof value === 'string' && PROCESS_STATUSES.includes(value as ProcessStatus)
}

export function isProcessClassification(value: unknown): value is ProcessClassification {
  return (
    typeof value === 'string' && PROCESS_CLASSIFICATIONS.includes(value as ProcessClassification)
  )
}

export function normalizeLedgerStatus(value: unknown): ProcessStatus {
  const status = String(value ?? '')
    .trim()
    .toLowerCase()
  if (!status) return 'unknown'
  if (failedLedgerStatuses.has(status)) return 'failed'
  if (runningLedgerStatuses.has(status)) return 'running'
  if (waitingLedgerStatuses.has(status)) return 'waiting'
  if (pausedLedgerStatuses.has(status)) return 'paused'
  if (completedLedgerStatuses.has(status)) return 'completed'
  if (partialLedgerStatuses.has(status)) return 'partial'
  if (blockedLedgerStatuses.has(status)) return 'blocked'
  if (disabledLedgerStatuses.has(status)) return 'disabled'
  return 'unknown'
}

export function combineProcessStatuses(statuses: ProcessStatus[]): ProcessStatus {
  if (!statuses.length) return 'unknown'
  if (statuses.includes('stale')) return 'stale'
  if (statuses.includes('failed')) return 'failed'
  if (statuses.includes('blocked')) return 'blocked'
  if (statuses.includes('partial')) return 'partial'
  if (statuses.includes('running')) return 'running'
  if (statuses.includes('waiting')) return 'waiting'
  if (statuses.includes('paused')) return 'paused'
  if (statuses.every((status) => status === 'disabled')) return 'disabled'
  if (statuses.every((status) => status === 'legacy')) return 'legacy'
  if (statuses.every((status) => status === 'completed')) return 'completed'
  if (statuses.every((status) => status === 'healthy')) return 'healthy'
  if (statuses.includes('completed')) return 'partial'
  return statuses[0] ?? 'unknown'
}
