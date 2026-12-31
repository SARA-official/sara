/**
 * Heartbeat Lane Types
 *
 * Shared type definitions for all lane modules.
 * Each lane implements the LaneModule interface.
 *
 * Spec: docs/heartbeat-dev-v1/03-scheduler-and-dispatcher.md
 */

import type { Kysely } from 'kysely'
import type { Queue } from 'bullmq'
import type { Database } from '../../config/database'
import type { PreparedWorkEnvelopeV1 } from '../../services/prepared-work/PreparedWorkLedgerService'
import type { HeartbeatEmailCanarySnapshot } from '../rollout'
import type { HeartbeatDispatchJobData, HeartbeatLane, PreparedAdvanceWorkLane } from '../types'

/**
 * A single item discovered by a lane.
 */
export interface LaneItem {
  tenant_id: string
  id: string
}

/**
 * Integration account item (connector lane).
 */
export interface IntegrationAccountItem extends LaneItem {
  lane: 'connector.fetch'
  account_id: string
  provider: 'google' | 'microsoft' | 'imap' | 'caldav'
}

/**
 * Email message item (spam, enrich, feed lanes).
 */
export interface EmailMessageItem extends LaneItem {
  lane: 'email.spam_scan' | 'email.gate' | 'email.enrich' | 'feed.materialize'
  message_id: string
  /** Exact expiry from the successful spam claim, used as the queue generation. */
  spam_lease_until?: Date
  /** Exact expiry from the successful feed claim, used as the queue generation. */
  feed_lease_until?: Date
}

/**
 * Tenant/workspace item for derived activity aggregation.
 */
export interface ActivityAggregateItem extends LaneItem {
  lane: 'activity.aggregate'
  workspace_id: string
  checkpoint_id?: string | null
  newest_event_created_at?: string | null
  newest_event_id?: string | null
  new_event_count?: number
}

/**
 * Asset processing job item for native text extraction/OCR.
 */
export interface AssetExtractItem extends LaneItem {
  lane: 'asset.extract'
  asset_id: string
  asset_version_id: string
  job_id: string
  job_type: 'text_extract' | 'ocr'
  priority: number
  prepared_job_id: string | null
  prepared_work_envelope?: PreparedWorkEnvelopeV1 | null
  prepared_work_lease_generation?: number | null
}

/**
 * Object enrichment job item.
 */
export interface ObjectEnrichItem extends LaneItem {
  lane: 'object.enrich'
  object_ref_id: string
  object_type: string
  object_id: string
  job_id: string
  prepared_job_id: string | null
  prepared_work_envelope?: PreparedWorkEnvelopeV1 | null
  prepared_work_lease_generation?: number | null
}

export interface PreparedAdvanceItem extends LaneItem {
  lane: 'prepared.advance'
  prepared_job_id: string
  object_ref_id: string | null
  prepared_lane: PreparedAdvanceWorkLane
  prepared_work_envelope?: PreparedWorkEnvelopeV1 | null
  prepared_work_lease_generation?: number | null
  /** Exact durable expiry returned by the ledger claim; dispatch must not invent a later lease. */
  prepared_work_lease_until?: Date | null
}

export interface MemoryFirewallItem extends LaneItem {
  lane: 'memory.firewall'
  candidate_kind: 'relation' | 'memory'
  candidate_id: string
  action: 'promote_relation' | 'promote_memory' | 'invalidate'
  job_id: string
  lease_generation?: number | null
}

/**
 * Discovery result from a lane module.
 */
export interface LaneDiscoveryResult {
  items: Array<LaneItem>
  has_more: boolean
}

/**
 * Claim result from a lane module.
 */
export interface LaneClaimResult {
  claimed: boolean
  item: LaneItem
  lease_until?: Date
  /** Content-safe refusal reason (for example an admission verdict) when claimed is false. */
  reason?: string
}

/**
 * Dispatch result from a lane module.
 */
export interface LaneDispatchResult {
  lane: HeartbeatLane
  discovered: number
  claimed: number
  dispatched: number
  errors: Array<{ item_id: string; error: string }>
}

/**
 * Options for lane module operations.
 */
export interface LaneModuleOptions {
  db: Kysely<Database>
  queue: Queue
  worker_id: string
  batch_size: number
  lease_duration_seconds: number
  /** Discovery-scoped authority used only by the four canonical inbound-email processing lanes. */
  email_canary_snapshot?: HeartbeatEmailCanarySnapshot
  /** Immediate handoff uses the canonical discovery predicates for this exact stored mail. */
  email_message_scope?: { tenant_id: string; message_id: string }
  /**
   * Effective `prepared_job.lane` values the `prepared.advance` lane may work on. Absent means the
   * lane resolves the set from its own environment, which is what a direct lane test does.
   */
  prepared_advance_work_lanes?: readonly PreparedAdvanceWorkLane[]
  /** Real persisted heartbeat attribution; a refill must not invent its own maintenance tick. */
  prepared_advance_dispatch?: Pick<HeartbeatDispatchJobData, 'tick_number' | 'trigger'>
  /** Present only while Demo prepared isolation is active; Wiki work is routed to this input. */
  prepared_advance_wiki_queue?: Queue
}

/**
 * The lane module contract.
 *
 * All lanes must implement this interface:
 * - discover(): Find items that need processing
 * - claim(): Atomically claim a lease on an item
 * - dispatch(): Queue executor jobs for claimed items
 *
 * Spec: docs/heartbeat-dev-v1/03-scheduler-and-dispatcher.md
 */
export interface LaneModule {
  /**
   * Discover items that need processing.
   * Returns up to batch_size items matching the lane's predicate.
   */
  discover(options: LaneModuleOptions): Promise<LaneDiscoveryResult>

  /**
   * Attempt to claim a lease on a single item.
   * Returns whether the claim was successful.
   */
  claim(item: LaneItem, options: LaneModuleOptions): Promise<LaneClaimResult>

  /**
   * Dispatch executor jobs for claimed items.
   * Queues jobs to the lane's BullMQ queue.
   */
  dispatch(items: LaneItem[], options: LaneModuleOptions): Promise<LaneDispatchResult>
}

/**
 * Job data for lane executor jobs.
 */
export interface LaneExecutorJobData {
  tenant_id: string
  lane: HeartbeatLane
  item_id: string
  item_type:
    | 'integration_account'
    | 'email_message'
    | 'calendar_event'
    | 'asset_processing_job'
    | 'activity_aggregate'
    | 'object_enrichment_job'
    | 'prepared_job'
    | 'memory_firewall_job'
    // PPW-402 render lane (7298d2278); keeps queue-side LaneExecutorJobData assignable here.
    | 'artifact_render_operation'
  workspace_id?: string
  worker_id: string
  claimed_at: string
  lease_until: string
  activity_run_key?: string
  checkpoint_worker_key?: string
  asset_id?: string
  asset_version_id?: string
  asset_job_type?: 'text_extract' | 'ocr'
  object_ref_id?: string
  object_type?: string
  object_id?: string
  candidate_kind?: 'relation' | 'memory'
  candidate_id?: string
  memory_firewall_action?: 'promote_relation' | 'promote_memory' | 'invalidate'
  lease_generation?: number | null
  prepared_job_id?: string | null
  prepared_lane?: PreparedAdvanceWorkLane
  prepared_work_envelope?: PreparedWorkEnvelopeV1 | null
  prepared_work_lease_generation?: number | null
}

/**
 * Executor job result.
 */
export interface LaneExecutorResult {
  success: boolean
  item_id: string
  error?: string
  next_retry_at?: string
}
