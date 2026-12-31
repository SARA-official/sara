/**
 * Heartbeat Runtime Types
 *
 * Type definitions for the Heartbeat scheduling system.
 * Heartbeat uses BullMQ repeatable jobs to dispatch lane work deterministically.
 *
 * Spec: docs/heartbeat-dev-v1/01-runtime-foundation.md
 */

/**
 * Heartbeat lanes define the processing pipeline stages.
 * Each lane has its own discovery rules, batch size, and executor logic.
 */
export type HeartbeatLane =
  | 'lagebild.refresh' // Stored per-user sections, built by durable dispatch jobs
  | 'connector.fetch' // Poll provider and ingest changes
  | 'email.spam_scan' // Classify spam before enrichment
  | 'email.gate' // Production Email Gate chain: Lane A -> Lane B -> Lane D
  | 'email.enrich' // AI summary/action-items extraction
  | 'feed.materialize' // Upsert prepared read models for chat/tools
  | 'asset.extract' // Native document text extraction and OCR for DAM assets
  | 'activity.aggregate' // Aggregate activity_events into derived intelligence state
  | 'object.enrich' // Prepare unified object metadata sidecars
  | 'prepared.advance' // Advance chunk, embedding, and retrieval-index preparation
  | 'memory.firewall' // Review-gated relation and memory promotion
  | 'artifact.render' // Render queued artifact revisions through the PPW render pipeline
  | 'automation.schedule_dispatch' // Dispatch workflow schedule runs from heartbeat tick
  | 'task_tool.mutation_repair' // Repair failed task tool mutations before AI dispatch
  | 'ai_employee.runtime_reentry' // Re-enter AI employee task sessions
  | 'ai_budget.reservation_expiry' // Expire stale pre-egress liabilities under tenant context
  | 'tool_broker.result_retention' // Reclaim expired internal Tool Broker result backing
  | 'integration.sync_run_reaper' // Close abandoned open sync runs across tenants
  | 'work_capture.purge' // Reclaim due capture media/receipts and chat trash past its restore window
  | 'contacts.purge' // Sweep due contact retention work
  | 'outbound.send_drain' // Deliver queued outbound mail (off unless explicitly activated)
  | 'contacts.waiting_assessor' // Derive who is waiting on whom (off unless explicitly activated)

export const HEARTBEAT_EXPECTED_LANES: HeartbeatLane[] = [
  'lagebild.refresh',
  'connector.fetch',
  'email.spam_scan',
  'email.gate',
  'email.enrich',
  'feed.materialize',
  'asset.extract',
  'activity.aggregate',
  'object.enrich',
  'prepared.advance',
  'memory.firewall',
  'artifact.render',
  'automation.schedule_dispatch',
  'task_tool.mutation_repair',
  'ai_employee.runtime_reentry',
  'ai_budget.reservation_expiry',
  'tool_broker.result_retention',
  'integration.sync_run_reaper',
  'work_capture.purge',
  'contacts.purge',
  'outbound.send_drain',
  'contacts.waiting_assessor',
]

/**
 * The `prepared_job.lane` values the `prepared.advance` heartbeat lane may execute.
 *
 * This is the DEFAULT work-lane set, not a cap: `HEARTBEAT_PREPARED_ADVANCE_WORK_LANES` narrows it
 * for a rollout. It is a different concept from `HEARTBEAT_ENABLED_LANES`, which switches whole
 * heartbeat lanes on and off and never looks at `prepared_job.lane`.
 */
export const PREPARED_ADVANCE_WORK_LANES = [
  'prepared.chunk',
  'prepared.embedding',
  'prepared.signal',
  'prepared.retrieval_index',
  'prepared.atomic_unit',
  'prepared.refresh',
  'prepared.object_wiki',
] as const

export type PreparedAdvanceWorkLane = (typeof PREPARED_ADVANCE_WORK_LANES)[number]

/**
 * Tick job data - minimal metadata only.
 * The tick is a dispatcher; it does NOT contain provider-specific params.
 * Lane-specific work is dispatched via separate queue jobs.
 */
export interface HeartbeatTickJobData {
  worker_id: string
  tick_number: number
  tick_started_at: string // ISO timestamp
}

/** Dispatchers run beside the scheduler, never on its single worker slot. */
export type HeartbeatDispatchTask =
  | Exclude<HeartbeatLane, 'task_tool.mutation_repair'>
  | 'email.gate.recovery'
  | 'lagebild.build'
  | 'lagebild.prep'

export interface HeartbeatDispatchJobData extends HeartbeatTickJobData {
  task: HeartbeatDispatchTask
  origin?: import('../services/NotificationService').NotificationOrigin
  trigger?: 'executor_capacity_refill'
  lagebild?: { tenantId: string; userId: string; section: import('../services/lagebild/types').LagebildBuildSection; onDemand?: boolean
    /** Asked for by the user himself, so it is built whoever "Heute" is prepared for. */
    requested?: boolean
    /** One opening of the page: these sections first, then the one above. */
    before?: import('../services/lagebild/types').LagebildBuildSection[] }
  calendarPrep?: import('../services/lagebild/BriefingPrepService').BriefingPrepJob
}

export interface HeartbeatLaneDispatchResult {
  lane: HeartbeatLane
  discovered: number
  claimed: number
  enqueued: number
  errors: number
  status?: 'queued' | 'ran' | 'skipped' | 'failed'
  skip_reason?: string
  error?: string
  task_candidates?: number
  task_safety_candidates?: number
  cursor?: string | null
  dispatch_job_id?: string
  /** Work lane -> refusal reason -> count, including partial-success and refill batches. */
  claims_refused?: Record<string, Record<string, number>>
  refill_batches?: Record<string, Pick<HeartbeatLaneDispatchResult,
    'discovered' | 'claimed' | 'enqueued' | 'errors' | 'status' | 'claims_refused'>>
  aged_late_cleanup_tombstone_count?: number
  aged_late_cleanup_tombstone_count_scope?: 'probed_tenants'
  /** Chat trash purge: one entry per tenant whose page threw, with the database code and text. */
  chat_message_errors?: Array<{ tenant_id: string; code: string | null; message: string }>
}

/**
 * Worker identity configuration.
 * Each heartbeat worker instance has a unique ID for lease ownership.
 */
export interface WorkerIdConfig {
  prefix: string // e.g., 'heartbeat'
  hostname: string // system hostname
  pid: number // process ID
  instance_id: string // unique instance identifier
}

/**
 * Lane-specific batch configuration.
 * Controls how many items each lane processes per tick.
 */
export interface LaneBatchConfig {
  connector: number // Default: 20
  spam: number // Default: 100
  gate: number // Default: 100
  enrich: number // Default: 50
  feed: number // Default: 25
  assetExtract: number // Default: 5
  activityAggregate: number // Default: 500
  objectEnrich: number // Default: 10
  preparedAdvance: number // Default: 5
  memoryFirewall: number // Default: 10
  /**
   * PPW-402 render lane. Optional: `createHeartbeatConfig` (outside this train) has no default
   * assignment yet, so the tick falls back to `ARTIFACT_RENDER_DEFAULT_BATCH_SIZE`.
   */
  artifactRender?: number
}

/**
 * Retry schedule configuration.
 * Array of delays in seconds for each retry attempt.
 * Length determines max attempts (1 immediate + N retries).
 */
export type RetrySchedule = number[]

/**
 * Complete Heartbeat runtime configuration.
 */
export interface HeartbeatConfig {
  enabled: boolean
  enabledLanes: HeartbeatLane[]
  intervalSeconds: number // 60-300 range
  imapConnectorIntervalSeconds: number // Default: 60, range 60-3600
  leaseSeconds: number // Lease duration for claimed work
  workerId: string // Unique worker identifier
  maxAttempts: number // Maximum retry attempts before permanent_error
  retryScheduleSeconds: RetrySchedule // Delays for each retry attempt
  batchSizes: LaneBatchConfig
  /** Effective `prepared_job.lane` values the `prepared.advance` lane may discover and execute. */
  preparedAdvanceWorkLanes: PreparedAdvanceWorkLane[]
  activityAggregateEnabled: boolean
  activityAggregateIntervalSeconds: number
  assetExtractEnabled: boolean
  assetExtractOcrBatchSize: number
  objectEnrichEnabled: boolean
  objectEnrichMaxAttempts: number
  memoryFirewallEnabled: boolean
}

/**
 * Tick dispatch result.
 * Returned by the tick job processor after dispatching lane work.
 */
export interface TickDispatchResult {
  tick_number: number
  worker_id: string
  started_at: string
  finished_at: string
  lanes: (HeartbeatLaneDispatchResult & {
    /** Actual per-job results; counters above include normal and recovery dispatches. */
    dispatches?: Partial<Record<HeartbeatDispatchTask, HeartbeatLaneDispatchResult>>
  })[]
  status: 'success' | 'partial_failure' | 'failure'
}

/**
 * Heartbeat runtime state.
 * Used for health checks and observability.
 */
export interface HeartbeatRuntimeState {
  enabled: boolean
  workerId: string
  lastTickAt: string | null
  tickCount: number
  lanes: {
    lane: HeartbeatLane
    lagMs: number | null // Time since last successful dispatch
    stuckLeaseCount: number
  }[]
}

/**
 * Queue names for heartbeat lanes.
 * These are separate from the tick queue.
 */
export const HEARTBEAT_LANE_QUEUES = {
  CONNECTOR: 'queue.heartbeat.connector',
  SPAM: 'queue.heartbeat.spam',
  GATE: 'queue.heartbeat.gate',
  ENRICH: 'queue.heartbeat.enrich',
  FEED: 'queue.heartbeat.feed',
  ASSET_EXTRACT: 'queue.heartbeat.asset_extract',
  ACTIVITY_AGGREGATE: 'queue.heartbeat.activity_aggregate',
  OBJECT_ENRICH: 'queue.heartbeat.object_enrich',
  PREPARED_ADVANCE: 'queue.heartbeat.prepared',
  MEMORY_FIREWALL: 'queue.heartbeat.memory_firewall',
  ARTIFACT_RENDER: 'queue.heartbeat.artifact_render',
} as const

/**
 * Tick queue name.
 */
export const HEARTBEAT_TICK_QUEUE = 'queue.heartbeat.tick.v2'
