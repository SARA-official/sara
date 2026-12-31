import type { HeartbeatLaneExecutionMode } from '../heartbeat/laneContracts'
import type {
  ProcessActionRisk,
  ProcessClassification,
  ProcessFutureActionId,
  ProcessStatus,
} from './processStatusVocabulary'

export type ProcessScope = 'platform' | 'tenant' | 'account' | 'object'

export type ProcessOwnerLayer =
  | 'runtime'
  | 'queue'
  | 'heartbeat'
  | 'import'
  | 'asset'
  | 'knowledge'
  | 'agentic'
  | 'automation'
  | 'communication'
  | 'legacy'

export interface ProcessFutureAction {
  id: ProcessFutureActionId
  label: string
  risk: ProcessActionRisk
  requiresApproval: boolean
  implemented: false
}

export interface ProcessRegistryEntry {
  id: string
  label: string
  description: string
  scope: ProcessScope
  ownerLayer: ProcessOwnerLayer
  ownerService: string
  queues: string[]
  dbLedgers: string[]
  statusSources: string[]
  apiSurfaces: string[]
  uiSurfaces: string[]
  classification: ProcessClassification
  hiddenByDefault: boolean
  safeReadChecks: string[]
  futureActions: ProcessFutureAction[]
  notes: string
}

export interface ProcessSourceStatuses {
  registry?: ProcessClassification
  queue?: ProcessStatus
  db?: ProcessStatus
  runtime?: ProcessStatus
  health?: ProcessStatus
}

export interface ProcessCounts {
  total?: number
  waiting?: number
  active?: number
  delayed?: number
  failed?: number
  completed?: number
  paused?: number
  pending?: number
  running?: number
  blocked?: number
  stale?: number
  partial?: number
  disabled?: number
  legacy?: number
  unknown?: number
  [key: string]: number | undefined
}

export interface ProcessOwner {
  layer: ProcessOwnerLayer
  service: string
  queues: string[]
  dbLedgers: string[]
}

export interface ProcessVisibility {
  hiddenByDefault: boolean
  apiSurfaces: string[]
  uiSurfaces: string[]
}

export interface ProcessDetailLinks {
  api?: string[]
  ui?: string[]
}

export interface ProcessRecoveryMetadata {
  lane_id: string | null
  dry_run_available: boolean
  dry_run_actions: ProcessFutureActionId[]
  expired_lease_recovery: 'safe_reclaim_after_expiry' | 'manual_review' | 'not_applicable' | null
  lease_table: string | null
  lease_owner_field: string | null
  lease_until_field: string | null
  contract_notes: string | null
}

export interface ProcessOverviewItem {
  process_id: string
  family: string
  label: string
  scope: ProcessScope
  tenant_id: string | null
  tenant_name: string | null
  account_id: string | null
  account_label: string | null
  provider: string | null
  status: ProcessStatus
  classification: ProcessClassification
  source_statuses: ProcessSourceStatuses
  counts: ProcessCounts
  last_activity_at: string | null
  latest_email_at?: string | null
  oldest_pending_at: string | null
  stale_reason: string | null
  last_error_class: string | null
  last_error_message_safe: string | null
  owner: ProcessOwner
  visibility: ProcessVisibility
  detail_links: ProcessDetailLinks
  recovery: ProcessRecoveryMetadata
  future_actions: ProcessFutureAction[]
}

export interface ProcessOverviewWarning {
  source: string
  message: string
}

export interface ProcessOverviewSummary {
  total: number
  by_status: Record<ProcessStatus, number>
  by_classification: Record<ProcessClassification, number>
  stale_count: number
  failed_count: number
  blocked_count: number
  running_count: number
  waiting_count: number
}

export interface ProcessSourceFreshness {
  generated_at: string
  db: {
    ok: boolean
    latest_heartbeat_tick_at: string | null
    runtime_instances: number
    latest_worker_seen_at: string | null
    latest_core_seen_at: string | null
  }
  redis: {
    ok: boolean
    queues_checked: number
  }
  registry: {
    entries: number
  }
}

export interface ProcessOverviewResponse {
  generated_at: string
  source_freshness: ProcessSourceFreshness
  summary: ProcessOverviewSummary
  items: ProcessOverviewItem[]
  queues?: ProcessQueueOverview[]
  lanes?: ProcessLaneOverview[]
  warnings: ProcessOverviewWarning[]
}

export interface ProcessLaneOverview {
  lane: string
  label: string
  execution: HeartbeatLaneExecutionMode | 'no_contract'
  queue_name: string | null
  consumer_count: number | null
  waiting: number | null
  oldest_pending_at: string | null
  oldest_pending_complete: boolean
  no_consumer_pending: boolean
}

/** Runtime-scoped queue metadata only; job payloads and tenant identifiers are never exposed. */
export interface ProcessQueueOverview {
  queue_name: string
  read_ok: boolean
  consumer_count: number | null
  no_consumer_pending?: boolean
  counts: ProcessCounts
  oldest_pending_at: string | null
  oldest_pending_complete: boolean
  /** Named limit of the failed store for this queue (queues/failedRetention.ts), e.g. "letzte 1000, höchstens 14 Tage". */
  failed_retention: string
  /** Explicit sample from the already-read failed store; never presented as its complete history. */
  terminal_failures?: Array<{
    job_id: string; reason: string; raw_reason: string | null; attempts: number; max_attempts: number
  }>
  /** Expected outcomes the workers completed or retried instead of failing (plan 21.5); null = not readable. */
  expected_outcomes: Partial<
    Record<
      | 'no_match'
      | 'tenant_locked'
      | 'serialization_conflict_retried'
      | 'serialization_conflict_exhausted',
      number
    >
  > | null
}

export interface ProcessOverviewOptions {
  tenantId: string | null
  isPlatformAdmin: boolean
  includeLegacy: boolean
  includeTestTenants: boolean
  family?: string
  classification?: ProcessClassification
  status?: ProcessStatus
}
