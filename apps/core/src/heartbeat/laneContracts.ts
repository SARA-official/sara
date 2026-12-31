import type { ProcessFutureActionId } from '../processes/processStatusVocabulary'
import {
  getCapturedRuntimeEnvironment,
  type RuntimeEnvironment,
} from '../config/runtimeEnvironment'
import {
  getRuntimeHeartbeatQueueName,
  type RuntimeHeartbeatQueueKind,
} from '../queues/runtimeQueueNames'

export type HeartbeatLaneExecutionMode = 'queued' | 'inline_control' | 'scheduled_control'
export type HeartbeatLeaseRecoverySafety =
  | 'safe_reclaim_after_expiry'
  | 'manual_review'
  | 'not_applicable'

export interface HeartbeatLaneContract {
  id: string
  processFamily: string
  label: string
  executionMode: HeartbeatLaneExecutionMode
  queue: string | null
  dbLedger: string
  leaseTable: string | null
  leaseIdField: string | null
  leaseOwnerField: string | null
  leaseUntilField: string | null
  statusField: string | null
  claimPath: string
  releasePath: string
  executorPath: string
  retryBehavior: string
  permanentErrorBehavior: string
  expiredLeaseRecovery: HeartbeatLeaseRecoverySafety
  dryRunActions: ProcessFutureActionId[]
  notes: string
}

const queued = 'queued' as const
const inline = 'inline_control' as const
const scheduled = 'scheduled_control' as const

export const HEARTBEAT_LANE_CONTRACTS: HeartbeatLaneContract[] = [
  {
    id: 'connector.fetch',
    processFamily: 'heartbeat.connector_fetch',
    label: 'Connector fetch',
    executionMode: queued,
    queue: 'queue.heartbeat.connector',
    dbLedger: 'integration_account + pipeline_run',
    leaseTable: 'integration_account',
    leaseIdField: 'id',
    leaseOwnerField: 'processing_lease_owner',
    leaseUntilField: 'processing_lease_until',
    statusField: 'status',
    claimPath: 'claimIntegrationLease + PipelineRunStore.claimConnector',
    releasePath: 'releaseIntegrationLease',
    executorPath: 'heartbeat/executors/connectorFetchExecutor.ts',
    retryBehavior: 'Uses integration next_retry_at/next_sync_at plus pipeline_run attempt state.',
    permanentErrorBehavior:
      'Stores durable integration heartbeat error and pipeline_run permanent error.',
    expiredLeaseRecovery: 'safe_reclaim_after_expiry',
    dryRunActions: ['release_expired_lease', 'retry_failed'],
    notes: 'Provider rate limits and credential state must be checked before retry.',
  },
  {
    id: 'email.spam_scan',
    processFamily: 'heartbeat.email_spam_scan',
    label: 'Email spam scan',
    executionMode: queued,
    queue: 'queue.heartbeat.spam',
    dbLedger: 'email_message + pipeline_run',
    leaseTable: 'email_message',
    leaseIdField: 'id',
    leaseOwnerField: 'spam_lease_owner',
    leaseUntilField: 'spam_lease_until',
    statusField: 'spam_state',
    claimPath: 'claimSpamLease + PipelineRunStore.claimSpamScan',
    releasePath: 'releaseSpamLease',
    executorPath: 'heartbeat/executors/emailSpamExecutor.ts',
    retryBehavior: 'Uses pipeline_run attempts and email_message retry timestamps.',
    permanentErrorBehavior: 'Stores spam_state error/spam_error and pipeline_run permanent error.',
    expiredLeaseRecovery: 'safe_reclaim_after_expiry',
    dryRunActions: ['release_expired_lease', 'retry_failed'],
    notes:
      'Reclaim is safe after lease expiry because spam processing is idempotent on email_message.',
  },
  {
    id: 'email.gate',
    processFamily: 'heartbeat.email_gate',
    label: 'Email gate',
    executionMode: queued,
    queue: 'queue.heartbeat.gate',
    dbLedger: 'email_message + pipeline_run',
    leaseTable: 'email_message',
    leaseIdField: 'id',
    leaseOwnerField: 'gate_lease_owner',
    leaseUntilField: 'gate_lease_until',
    statusField: 'gate_state',
    claimPath: 'claimGateLease + PipelineRunStore.claimGate',
    releasePath: 'releaseGateLease',
    executorPath: 'heartbeat/executors/emailGateExecutor.ts',
    retryBehavior: 'Uses pipeline_run attempts and gate_state/gate_error.',
    permanentErrorBehavior: 'Stores gate_state error/gate_error and pipeline_run permanent error.',
    expiredLeaseRecovery: 'safe_reclaim_after_expiry',
    dryRunActions: ['release_expired_lease', 'retry_failed'],
    notes: 'Gate is deterministic and safe to rerun after lease expiry.',
  },
  {
    id: 'email.enrich',
    processFamily: 'heartbeat.email_enrich',
    label: 'Email enrich',
    executionMode: queued,
    queue: 'queue.heartbeat.enrich',
    dbLedger: 'email_message + pipeline_run',
    leaseTable: 'email_message',
    leaseIdField: 'id',
    leaseOwnerField: 'enrich_lease_owner',
    leaseUntilField: 'enrich_lease_until',
    statusField: 'ai_processing_state',
    claimPath: 'claimEnrichLease + PipelineRunStore.claimEnrich',
    releasePath: 'releaseEnrichLease',
    executorPath: 'heartbeat/executors/emailEnrichExecutor.ts',
    retryBehavior: 'Uses pipeline_run attempts and email_message next enrich retry state.',
    permanentErrorBehavior:
      'Stores ai_processing_state failed/ai_error and pipeline_run permanent error.',
    expiredLeaseRecovery: 'manual_review',
    dryRunActions: ['release_expired_lease', 'retry_failed'],
    notes: 'May call AI/classification paths; inspect model/config/rate limits before retry.',
  },
  {
    id: 'feed.materialize',
    processFamily: 'heartbeat.feed_materialize',
    label: 'Feed materialize',
    executionMode: queued,
    queue: 'queue.heartbeat.feed',
    dbLedger: 'email_message + pipeline_run',
    leaseTable: 'email_message',
    leaseIdField: 'id',
    leaseOwnerField: 'feed_lease_owner',
    leaseUntilField: 'feed_lease_until',
    statusField: 'feed_state',
    claimPath: 'claimFeedLease + PipelineRunStore.claimFeedMaterialize',
    releasePath: 'releaseFeedLease',
    executorPath: 'heartbeat/executors/feedMaterializeExecutor.ts',
    retryBehavior: 'Uses pipeline_run attempts and feed_state/feed_error.',
    permanentErrorBehavior: 'Stores feed_state error/feed_error and pipeline_run permanent error.',
    expiredLeaseRecovery: 'safe_reclaim_after_expiry',
    dryRunActions: ['release_expired_lease', 'retry_failed'],
    notes: 'Materialization should remain deterministic and safe to rerun.',
  },
  {
    id: 'asset.extract',
    processFamily: 'heartbeat.asset_extract',
    label: 'Asset extract',
    executionMode: queued,
    queue: 'queue.heartbeat.asset_extract',
    dbLedger: 'asset_processing_jobs + asset_text_extraction_attempt',
    leaseTable: 'asset_processing_jobs',
    leaseIdField: 'id',
    leaseOwnerField: 'locked_by',
    leaseUntilField: null,
    statusField: 'status',
    claimPath: 'AssetService.claimProcessingJob',
    releasePath:
      'AssetService completion/failure update + AssetTextBackfillService stale lock recovery',
    executorPath: 'heartbeat/executors/assetExtractExecutor.ts',
    retryBehavior: 'Uses asset processing attempts/not_before scheduling and dead-letter behavior.',
    permanentErrorBehavior: 'Stores durable failed/dead-letter asset processing state.',
    expiredLeaseRecovery: 'manual_review',
    dryRunActions: ['retry_failed'],
    notes:
      'Extraction can be CPU/storage heavy; asset_processing_jobs has locked_at/locked_by but no lease_until column.',
  },
  {
    id: 'activity.aggregate',
    processFamily: 'heartbeat.activity_aggregate',
    label: 'Activity aggregate',
    executionMode: queued,
    queue: 'queue.heartbeat.activity_aggregate',
    dbLedger: 'aggregation_checkpoints + pipeline_run',
    leaseTable: 'aggregation_checkpoints',
    leaseIdField: 'id',
    leaseOwnerField: 'lease_owner',
    leaseUntilField: 'lease_until',
    statusField: 'status',
    claimPath:
      'ActivityAggregationService.claimCheckpoint + PipelineRunStore.claimActivityAggregate',
    releasePath: 'ActivityAggregationService checkpoint update path',
    executorPath: 'heartbeat/executors/activityAggregateExecutor.ts',
    retryBehavior: 'Uses checkpoint lease/retry state.',
    permanentErrorBehavior: 'Stores checkpoint/pipeline error state.',
    expiredLeaseRecovery: 'safe_reclaim_after_expiry',
    dryRunActions: ['release_expired_lease', 'retry_failed'],
    notes: 'Checkpointed aggregation should be safe to resume from durable cursor state.',
  },
  {
    id: 'object.enrich',
    processFamily: 'heartbeat.object_enrich',
    label: 'Object enrich',
    executionMode: queued,
    queue: 'queue.heartbeat.object_enrich',
    dbLedger: 'object_enrichment_job + pipeline_run',
    leaseTable: 'object_enrichment_job',
    leaseIdField: 'id',
    leaseOwnerField: 'lease_owner',
    leaseUntilField: 'lease_until',
    statusField: 'status',
    claimPath: 'objectEnrichLane claim + PipelineRunStore.claimObjectEnrich',
    releasePath: 'ObjectEnrichmentJobService completion/failure update',
    executorPath: 'heartbeat/executors/objectEnrichExecutor.ts',
    retryBehavior:
      'Uses object_enrichment_job attempts/lease state and pipeline_run contention handling.',
    permanentErrorBehavior:
      'Stores durable object_enrichment_job failure and object_ref enrichment_error.',
    expiredLeaseRecovery: 'manual_review',
    dryRunActions: ['release_expired_lease', 'retry_failed'],
    notes:
      'Can trigger prepared metadata/object intelligence writes; inspect duplicate/idempotency failures before retry.',
  },
  {
    id: 'prepared.advance',
    processFamily: 'heartbeat.prepared_advance',
    label: 'Prepared retrieval advance',
    executionMode: queued,
    queue: 'queue.heartbeat.prepared',
    dbLedger: 'prepared_job + prepared_object_requirement',
    leaseTable: 'prepared_job',
    leaseIdField: 'id',
    leaseOwnerField: 'lease_owner',
    leaseUntilField: 'lease_until',
    statusField: 'status',
    claimPath: 'PreparedAdvanceLane + PreparedWorkLedgerService.claim',
    releasePath: 'PreparedWorkLedgerService complete/fail/cancel',
    executorPath: 'heartbeat/executors/preparedAdvanceExecutor.ts',
    retryBehavior: 'prepared_job exclusively owns classified bounded retries and backoff.',
    permanentErrorBehavior:
      'Stores a durable permanent error on both prepared_job and its current requirement generation.',
    expiredLeaseRecovery: 'safe_reclaim_after_expiry',
    dryRunActions: ['release_expired_lease', 'retry_failed'],
    notes:
      'Advances only registry-backed chunk, embedding, and retrieval-index work within tenant rollout gates.',
  },
  {
    id: 'memory.firewall',
    processFamily: 'heartbeat.memory_firewall',
    label: 'Memory Firewall',
    executionMode: queued,
    queue: 'queue.heartbeat.memory_firewall',
    dbLedger: 'memory_firewall_job',
    leaseTable: 'memory_firewall_job',
    leaseIdField: 'id',
    leaseOwnerField: 'lease_owner',
    leaseUntilField: 'lease_until',
    statusField: 'status',
    claimPath: 'MemoryFirewallLane claim + MemoryFirewallService.claimJob',
    releasePath: 'MemoryFirewallService.executeClaimedJob terminal update',
    executorPath: 'heartbeat/executors/memoryFirewallExecutor.ts',
    retryBehavior: 'Lease-fenced bounded retries from the durable promotion ledger.',
    permanentErrorBehavior: 'Candidate remains reviewable and the job records a durable failure.',
    expiredLeaseRecovery: 'safe_reclaim_after_expiry',
    dryRunActions: ['release_expired_lease', 'retry_failed'],
    notes: 'Only this worker path may promote prepared memory into canonical knowledge records.',
  },
  {
    id: 'automation.schedule_dispatch',
    processFamily: 'heartbeat.automation_schedule_dispatch',
    label: 'Automation schedule dispatch',
    executionMode: inline,
    queue: null,
    dbLedger: 'automation_run/workflow schedules',
    leaseTable: null,
    leaseIdField: null,
    leaseOwnerField: null,
    leaseUntilField: null,
    statusField: null,
    claimPath: 'tickJob inline control lane',
    releasePath: 'not_applicable',
    executorPath: 'heartbeat/tickJob.ts',
    retryBehavior: 'Bounded inline dispatch only; downstream workflow runtime owns retries.',
    permanentErrorBehavior: 'Recorded in tick health/downstream workflow ledgers.',
    expiredLeaseRecovery: 'not_applicable',
    dryRunActions: [],
    notes: 'Must stay bounded; migrate if it becomes provider/AI-heavy.',
  },
  {
    id: 'task_tool.mutation_repair',
    processFamily: 'heartbeat.task_tool_mutation_repair',
    label: 'Task tool mutation repair',
    executionMode: inline,
    queue: null,
    dbLedger: 'task/tool mutation ledgers',
    leaseTable: null,
    leaseIdField: null,
    leaseOwnerField: null,
    leaseUntilField: null,
    statusField: null,
    claimPath: 'tickJob inline control lane',
    releasePath: 'not_applicable',
    executorPath: 'heartbeat/tickJob.ts',
    retryBehavior: 'Bounded repair pass only.',
    permanentErrorBehavior: 'Recorded in tick health/domain ledgers.',
    expiredLeaseRecovery: 'not_applicable',
    dryRunActions: [],
    notes: 'Keep separate from broad task-agent recovery.',
  },
  {
    id: 'ai_employee.runtime_reentry',
    processFamily: 'heartbeat.ai_employee_runtime_reentry',
    label: 'AI employee runtime reentry',
    executionMode: inline,
    queue: null,
    dbLedger: 'agent_runs/ai employee ledgers',
    leaseTable: null,
    leaseIdField: null,
    leaseOwnerField: null,
    leaseUntilField: null,
    statusField: null,
    claimPath: 'tickJob inline control lane',
    releasePath: 'not_applicable',
    executorPath: 'heartbeat/tickJob.ts',
    retryBehavior: 'Bounded reentry scheduling only; agent runtime owns retries.',
    permanentErrorBehavior: 'Recorded in agent/AI employee ledgers.',
    expiredLeaseRecovery: 'not_applicable',
    dryRunActions: [],
    notes: 'Do not perform long AI work inside the tick.',
  },
  {
    id: 'tool_broker.result_retention',
    processFamily: 'heartbeat.tool_broker_result_retention',
    label: 'Tool Broker result retention',
    executionMode: scheduled,
    queue: null,
    dbLedger: 'asset + asset_version + upload_resource_lifecycle + tool_broker_run',
    leaseTable: null,
    leaseIdField: null,
    leaseOwnerField: null,
    leaseUntilField: null,
    statusField: 'status',
    claimPath:
      'ToolBrokerResultRetentionSweepService bounded platform discovery + tenant-scoped cleanup',
    releasePath:
      'AssetService cleanupInternalToolBrokerResults row lock + storage removal + terminal lifecycle state',
    executorPath: 'toolbroker/ToolBrokerResultRetentionSweepService.ts',
    retryBehavior:
      'Failed versions remain eligible for a later bounded heartbeat sweep; no tenant is retried inline.',
    permanentErrorBehavior:
      'Failures remain represented by the unreclaimed internal asset version and aggregate tick error.',
    expiredLeaseRecovery: 'not_applicable',
    dryRunActions: [],
    notes:
      'Default-on maintenance only. The service bounds each tick to 10 tenants and 25 versions per tenant and re-enters tenant context before cleanup.',
  },
  {
    id: 'contacts.purge',
    processFamily: 'heartbeat.contacts_purge',
    label: 'Contact retention purge',
    executionMode: scheduled,
    queue: null,
    dbLedger: 'contact_retention_schedule + person + contact_lifecycle_tombstone',
    leaseTable: 'contact_retention_schedule',
    leaseIdField: 'id',
    leaseOwnerField: 'lease_owner',
    leaseUntilField: 'lease_until',
    statusField: null,
    claimPath: 'ContactRetentionLane.runScheduled + per-contact purge claim',
    releasePath: 'ContactRetentionLane schedule update + per-contact completion/retry',
    executorPath: 'heartbeat/executors/contactRetentionExecutor.ts',
    retryBehavior:
      'Failed contacts receive a bounded retry time; the hourly schedule retries sweeps.',
    permanentErrorBehavior: 'Failure remains visible in retention metrics and contact retry state.',
    expiredLeaseRecovery: 'safe_reclaim_after_expiry',
    dryRunActions: [],
    notes:
      'Explicitly enabled only after isolated rehearsal and separate purge activation approval.',
  },
  {
    id: 'outbound.send_drain',
    processFamily: 'heartbeat.outbound_send_drain',
    label: 'Outbound mail delivery',
    executionMode: scheduled,
    queue: null,
    dbLedger: 'outbound_send + outbound_send_attempt',
    leaseTable: 'outbound_send',
    leaseIdField: 'id',
    leaseOwnerField: 'lease_owner',
    leaseUntilField: 'lease_until',
    statusField: 'send_status',
    claimPath:
      'OutboundSendService.processQueued claimNext (FOR UPDATE SKIP LOCKED + conditional update)',
    releasePath: 'OutboundSendService completeClaim/failClaim; expired lease -> delivery_unknown',
    executorPath: 'services/outbound/delivery/OutboundSendDrain.ts',
    retryBehavior:
      'Only confirmed non-acceptance (preflight, 429) is retried within the proposed policy; ambiguous outcomes are never retried automatically.',
    permanentErrorBehavior:
      'Stays failed or delivery_unknown on outbound_send with a classified last_error for human action.',
    expiredLeaseRecovery: 'manual_review',
    dryRunActions: [],
    notes:
      'Sends real mail: off unless HEARTBEAT_OUTBOUND_DRAIN_ENABLED=true is set after owner activation (D8).',
  },
  {
    id: 'contacts.waiting_assessor',
    processFamily: 'heartbeat.contacts_waiting_assessor',
    label: 'Contacts waiting assessor',
    executionMode: scheduled,
    queue: null,
    dbLedger: 'contact_waiting_assessment + contact_waiting_assessment_run',
    leaseTable: null,
    leaseIdField: null,
    leaseOwnerField: null,
    leaseUntilField: null,
    statusField: null,
    claimPath:
      'Round-robin discovery by contact_waiting_assessment_run.assessed_at; bounded owners and contacts per tick',
    releasePath: 'not_applicable',
    executorPath: 'services/contacts/attention/WaitingAssessorLane.ts',
    retryBehavior:
      'A contact that fails is counted and retried on a later tick; nothing is claimed or blocked.',
    permanentErrorBehavior:
      'A conversation the rules cannot decide stays unknown and is counted in the run record; no direction is ever guessed.',
    expiredLeaseRecovery: 'not_applicable',
    dryRunActions: [],
    notes:
      'Writes derived assessments: off unless HEARTBEAT_CONTACTS_WAITING_ASSESSOR_ENABLED=true is set after owner activation (D3). Inert while its migration is unapplied. Read-only preview: apps/core/src/scripts/contacts-waiting-assessor.ts.',
  },
]

const byFamily = new Map(
  HEARTBEAT_LANE_CONTRACTS.map((contract) => [contract.processFamily, contract])
)
const byId = new Map(HEARTBEAT_LANE_CONTRACTS.map((contract) => [contract.id, contract]))

const runtimeQueueKindByLane: Partial<Record<string, RuntimeHeartbeatQueueKind>> = {
  'connector.fetch': 'connector',
  'email.spam_scan': 'spam',
  'email.gate': 'gate',
  'email.enrich': 'enrich',
  'feed.materialize': 'feed',
  'asset.extract': 'asset_extract',
  'activity.aggregate': 'activity_aggregate',
  'object.enrich': 'object_enrich',
  'prepared.advance': 'prepared_advance',
  'memory.firewall': 'memory_firewall',
  'artifact.render': 'artifact_render',
}

export function getHeartbeatLaneQueueName(
  laneId: string,
  runtimeEnvironment: RuntimeEnvironment
): string | null {
  if (!Object.hasOwn(runtimeQueueKindByLane, laneId)) return null
  const queueKind = runtimeQueueKindByLane[laneId]
  return queueKind ? getRuntimeHeartbeatQueueName(queueKind, runtimeEnvironment) : null
}

function withRuntimeQueue(
  contract: HeartbeatLaneContract,
  runtimeEnvironment: RuntimeEnvironment
): HeartbeatLaneContract {
  const queue = getHeartbeatLaneQueueName(contract.id, runtimeEnvironment)
  return queue ? { ...contract, queue } : contract
}

export function getHeartbeatLaneContracts(
  runtimeEnvironment: RuntimeEnvironment = getCapturedRuntimeEnvironment()
): HeartbeatLaneContract[] {
  return HEARTBEAT_LANE_CONTRACTS.map((contract) => withRuntimeQueue(contract, runtimeEnvironment))
}

export function getHeartbeatLaneContractByFamily(
  family: string | null | undefined,
  runtimeEnvironment: RuntimeEnvironment = getCapturedRuntimeEnvironment()
): HeartbeatLaneContract | null {
  const contract = family ? (byFamily.get(family) ?? null) : null
  return contract ? withRuntimeQueue(contract, runtimeEnvironment) : null
}

export function getHeartbeatLaneContract(
  id: string | null | undefined,
  runtimeEnvironment: RuntimeEnvironment = getCapturedRuntimeEnvironment()
): HeartbeatLaneContract | null {
  const contract = id ? (byId.get(id) ?? byFamily.get(id) ?? null) : null
  return contract ? withRuntimeQueue(contract, runtimeEnvironment) : null
}
