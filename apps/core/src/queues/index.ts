import { isDemoHot } from '../config/demoHot'
import type { HeartbeatDispatchJobData } from '../heartbeat/types'
/**
 * BullMQ Queue Definitions
 *
 * Centralized queue setup for all async job processing
 * Following spec Chapter 4.2.2: The Asynchronous Event Bus (BullMQ)
 *
 * Queues:
 * - queue.ingest: Receives raw webhooks (high throughput)
 * - queue.planner: Runs the "Planner" Agent (Reasoning)
 * - queue.writer: Runs the "Writer" Agent (Drafting)
 * - queue.learner: Background jobs for Diff calculation and Embedding generation
 * - queue.agentic: Runs deterministic AgenticEngine step loop
 * - queue.workflow.run: Runs compiled WorkflowRuntime traversal jobs
 * - queue.workplanner.run: Runs durable Tool Broker research DAGs
 * - queue.evidence_research: Runs persistent workspace evidence research jobs
 * - queue.heartbeat.tick: Heartbeat scheduler repeatable job (dispatcher-only)
 * - queue.heartbeat.connector: Connector fetch executor jobs
 * - queue.heartbeat.spam: Spam scan executor jobs
 * - queue.heartbeat.gate: Production Email Gate executor jobs (Lane A -> Lane B -> Lane D)
 * - queue.heartbeat.enrich: Enrichment executor jobs
 * - queue.heartbeat.feed: Feed materialization executor jobs
 * - queue.heartbeat.activity_aggregate: Activity Intelligence aggregation executor jobs
 * - queue.heartbeat.object_enrich: Unified object metadata enrichment executor jobs
 */

import { Queue, type Job } from 'bullmq'
import { getBullMQRedisConnection } from '../config/redis'
import {
  getCapturedProductionWorkerCutoverEnabled,
  getCapturedRuntimeEnvironment,
  type RuntimeEnvironment,
} from '../config/runtimeEnvironment'
import type { PreparedWorkEnvelopeV1 } from '../services/prepared-work/PreparedWorkLedgerService'
import { getRuntimeBuildMetadata } from '../services/RuntimeInstanceHeartbeatService'
import type { ArtifactRenderJobData } from '../artifacts/worker/types'
import type { WorkPlannerPoolJobData } from '../workplanner/runtime/WorkPlannerPoolContracts'
import type { WorkPlannerPoolQueueTransport } from '../workplanner/runtime/WorkPlannerPoolDispatcher'
import type { WorkPlannerLogicalPool } from '../workplanner/runtime/WorkPlannerPoolSettings'
import { queueKindForLogicalPool } from '../workplanner/runtime/WorkPlannerPoolSettings'
import {
  getReviewCenterPredictionJobId,
  getReviewCenterPredictionQueueName,
  getProposalReviewPredictionJobId,
  getActionApprovalPredictionJobId,
  getRuntimeInteractiveQueueName,
  getRuntimeHeartbeatQueueName,
  getRuntimeQueueName,
  getCommunicationRebuildQueueName,
  resolveInteractiveProducerQueueName,
  resolveAiEmployeeProducerQueueName,
  isReleaseSha,
  type RuntimeQueueJobProvenance,
  withIngressRuntimeProvenance,
} from './runtimeQueueNames'
import { failedJobRetention } from './failedRetention'

export * from './runtimeQueueNames'
export type { WorkPlannerPoolJobData } from '../workplanner/runtime/WorkPlannerPoolContracts'

/**
 * Job Data Types
 */

export interface IngestJobData {
  tenant_id: string
  source: 'email' | 'whatsapp' | 'linkedin' | 'calendar' | 'webhook'
  source_event_id: string
  raw_data: Record<string, unknown>
}

export interface PlannerJobData {
  tenant_id: string
  interaction_id: string
  context: {
    contact_id?: string
    project_id?: string
    recent_events: string[]
  }
}

export interface WriterJobData {
  tenant_id: string
  proposal_id: string
  type: 'draft_reply' | 'summary' | 'next_action'
  context: {
    interaction_id: string
    contact_id?: string
    project_id?: string
  }
}

export interface LearnerJobData {
  tenant_id: string
  user_id?: string | null
  type:
    | 'diff_calculation'
    | 'embedding_generation'
    | 'snapshot_creation'
    | 'knowledge_refresh'
    | 'knowledge_backfill'
    | 'knowledge_embedding_batch_poll'
    | 'outbound_send_due'
  entity_id: string
  entity_type: string
  knowledge_job_id?: string
  backfill_scope?: 'all' | 'knowledge_fragment' | 'legacy_ai_summaries' | 'semantic_memory_seed'
  embedding_batch_id?: string
}

export interface AgenticRunJobData {
  tenant_id: string
  run_id: string
  trigger: 'process_queue' | 'resume' | 'step'
}

export interface WorkflowRunJobData {
  tenant_id: string
  run_id: string
  automation_id: string
  user_id: string
  trigger: 'manual' | 'schedule' | 'event' | 'resume'
}

export interface WorkPlannerJobData extends RuntimeQueueJobProvenance {
  tenant_id: string
  user_id?: string | null
  run_id: string
  trigger: 'start' | 'continue' | 'recover'
  /** Outbox intent that owns this dispatch; transport identity only. */
  queue_intent_id?: number
  /** Transport identity only. Durable retry state remains in WorkPlanner. */
  continuation_sequence?: number
  /** Bounded delivery retry; WorkPlanner execution attempts remain in the durable node ledger. */
  handoff_attempt?: number
}

export interface EvidenceResearchJobData {
  tenant_id: string
  user_id?: string | null
  run_id: string
  trigger: 'chat' | 'tool' | 'continue' | 'export'
}

export interface ReviewCenterPredictionJobData extends RuntimeQueueJobProvenance {
  source_kind?: never
  tenant_id: string
  user_id: string
  review_item_id: string
  expected_revision: number
  expected_source_hash: string
}

export interface ProposalReviewPredictionJobData extends RuntimeQueueJobProvenance {
  source_kind: 'ai_proposal'
  tenant_id: string
  user_id: string
  proposal_id: string
  /** Exact PostgreSQL updated_at::text token; the worker reloads it before trusting this job. */
  expected_revision: string
  expected_source_hash: string
}

export interface ActionApprovalPredictionJobData extends RuntimeQueueJobProvenance {
  source_kind: 'action_approval'
  tenant_id: string
  user_id: string
  action_log_id: string
  /** Exact PostgreSQL updated_at::text token; the worker reloads it before trusting this job. */
  expected_revision: string
  expected_source_hash: string
}

export type ReviewCenterPredictionQueueJobData =
  | ReviewCenterPredictionJobData
  | ProposalReviewPredictionJobData
  | ActionApprovalPredictionJobData

export interface EnqueueReviewCenterPredictionInput {
  tenantId: string
  reviewerId: string
  reviewItemId: string
  expectedRevision: number
  expectedSourceHash: string
}

export interface EnqueueProposalReviewPredictionInput {
  tenantId: string
  userId: string
  proposalId: string
  expectedRevision: string
  expectedSourceHash: string
}

export interface EnqueueActionApprovalPredictionInput {
  tenantId: string
  userId: string
  actionLogId: string
  expectedRevision: string
  expectedSourceHash: string
}

export interface CommunicationRebuildJobData {
  tenant_id: string
  user_id: string
  communication_rebuild_job_id: string
  offset?: number
}

/** Exact durable session claim for a heartbeat scheduled recheck. */
export interface ScheduledWakeClaim {
  sessionId: string
  causeId: string | null
  nextRecheckAt: string
  sessionVersion: number
  updatedAt: string
  taskDueSource?: {
    taskId: string
    dueDateToken: string
    assignmentVersion: string
    mandateVersion: string | null
    taskUpdatedAtToken: string
  }
}

export interface AiEmployeeRunJobData extends RuntimeQueueJobProvenance {
  tenant_id: string
  task_id?: string | null
  session_type?: 'task' | 'chat' | 'chore' | 'research' | 'routine' | 'mail_routine'
  source_type?: 'task' | 'chat' | 'chore' | 'research' | 'routine' | 'mail_routine'
  source_entity_type?: 'task' | 'chat_thread' | 'ai_chore' | 'agent_subprocess_dispatch' | 'automation_run' | 'email_message'
  source_entity_id?: string | null
  chat_thread_id?: string | null
  chat_turn_id?: string | null
  chat_source_message_id?: string | null
  /** Server-owned preparation on chat open; never an instruction to run the agent. */
  chat_context_prewarm?: true
  chat_context_compare?: { turnId: string; ciphertext: string; nonce: string; tag: string; keyVersion: string }
  /** Durable proactive slot preparation, consumed by the existing proactive worker. */
  proactive_admission_id?: string
  browser_time_zone?: string | null
  agent_session_id?: string | null
  chore_id?: string | null
  /** The routine's text for a run with source `routine`; a server-owned job field. */
  routine_text?: string | null
  agent_id: string
  version_id: string
  source: 'heartbeat' | 'manual' | 'webhook' | 'system'
  requested_by_user_id: string | null
  /**
   * Auth id of the human whose comment or change woke the task; payload JSON, never model input.
   * Absent: not recorded. `null`: recorded that no single human started the run.
   */
  trigger_actor_user_id?: string | null
  trigger_id: string | null
  reason: string
  override_version_id: string | null
  queue_job_id: string
  scheduled_wake_claim?: ScheduledWakeClaim
}

/**
 * Heartbeat tick job data.
 * Minimal metadata only - dispatcher does not contain provider params.
 */
export interface HeartbeatTickJobData {
  worker_id: string
  tick_number: number
  tick_started_at: string
}

/**
 * Lane executor job data.
 * Used by all lane executor queues.
 */
export interface LaneExecutorJobData {
  tenant_id: string
  lane:
    | 'connector.fetch'
    | 'email.spam_scan'
    | 'email.gate'
    | 'email.enrich'
    | 'feed.materialize'
    | 'asset.extract'
    | 'activity.aggregate'
    | 'object.enrich'
    | 'memory.firewall'
    | 'artifact.render'
  item_id: string
  item_type:
    | 'integration_account'
    | 'email_message'
    | 'calendar_event'
    | 'asset_processing_job'
    | 'activity_aggregate'
    | 'object_enrichment_job'
    | 'memory_firewall_job'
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
  lease_generation?: number | null
  /** PPW-402 render lane fields (queue-side job data; executor payload is `ArtifactRenderJobData`). */
  artifact_id?: string
  revision_id?: string
  operation_fence?: number
  prepared_job_id?: string | null
  prepared_work_envelope?: PreparedWorkEnvelopeV1 | null
  prepared_work_lease_generation?: number | null
}

/**
 * Create a queue with default configuration
 */
function createQueue<T>(name: string, options: { singleAttempt?: boolean } = {}): Queue<T> {
  const connection = getBullMQRedisConnection(name)

  const queue = new Queue<T>(name, {
    connection,
    defaultJobOptions: {
      attempts: options.singleAttempt ? 1 : 3,
      backoff: options.singleAttempt
        ? undefined
        : {
            type: 'exponential',
            delay: 2000,
          },
      removeOnComplete: {
        count: 1000, // Keep last 1000 completed jobs
        age: 7 * 24 * 3600, // 7 days
      },
      // Bounded and named in one place (queues/failedRetention.ts); the process view shows it per queue.
      removeOnFail: failedJobRetention('default'),
    },
  })

  // Error handling
  queue.on('error', (error) => {
    console.error(`❌ Queue "${name}" error:`, error.message)
  })

  console.log(`✅ Queue "${name}" created`)

  return queue
}

function createRuntimeProvenanceQueue<T extends object>(
  name: string,
  options: { singleAttempt?: boolean; stampProvenance?: boolean } = {}
): Queue<T> {
  const queue = createQueue<T>(name, options)
  if (options.stampProvenance === false) return queue

  const originalAdd = queue.add.bind(queue)
  queue.add = (async (jobName, data, jobOptions) => {
    const runtimeEnvironment = getCapturedRuntimeEnvironment()
    const ingressReleaseSha = getRuntimeBuildMetadata().build_commit
    const stampedData = withIngressRuntimeProvenance(data as object, {
      runtimeEnvironment,
      ingressReleaseSha,
    }) as typeof data
    return originalAdd(jobName, stampedData, jobOptions)
  }) as typeof queue.add
  return queue
}

/**
 * Queue instances (singleton pattern)
 */
let ingestQueueInstance: Queue<IngestJobData> | null = null
let plannerQueueInstance: Queue<PlannerJobData> | null = null
let writerQueueInstance: Queue<WriterJobData> | null = null
let learnerQueueInstance: Queue<LearnerJobData> | null = null
let agenticQueueInstance: Queue<AgenticRunJobData> | null = null
let workflowRunQueueInstance: Queue<WorkflowRunJobData> | null = null
const workPlannerQueueInstances = new Map<string, Queue<WorkPlannerJobData>>()
const workPlannerPoolQueueInstances = new Map<string, Queue<WorkPlannerPoolJobData>>()
let evidenceResearchQueueInstance: Queue<EvidenceResearchJobData> | null = null
let communicationRebuildQueueInstance: Queue<CommunicationRebuildJobData> | null = null
let heartbeatDispatchQueueInstance: Queue<HeartbeatDispatchJobData> | null = null
let heartbeatMailDispatchQueueInstance: Queue<HeartbeatDispatchJobData> | null = null
let heartbeatTickQueueInstance: Queue<HeartbeatTickJobData> | null = null
const aiEmployeeRunQueueInstances = new Map<string, Queue<AiEmployeeRunJobData>>()
const reviewCenterPredictionQueueInstances = new Map<
  string,
  Queue<ReviewCenterPredictionQueueJobData>
>()
let heartbeatConnectorQueueInstance: Queue<LaneExecutorJobData> | null = null
let heartbeatSpamQueueInstance: Queue<LaneExecutorJobData> | null = null
let heartbeatGateQueueInstance: Queue<LaneExecutorJobData> | null = null
let heartbeatEnrichQueueInstance: Queue<LaneExecutorJobData> | null = null
let heartbeatFeedQueueInstance: Queue<LaneExecutorJobData> | null = null
let heartbeatAssetExtractQueueInstance: Queue<LaneExecutorJobData> | null = null
let heartbeatActivityAggregateQueueInstance: Queue<LaneExecutorJobData> | null = null
let heartbeatObjectEnrichQueueInstance: Queue<LaneExecutorJobData> | null = null
let heartbeatPreparedAdvanceQueueInstance: Queue<LaneExecutorJobData> | null = null
let heartbeatPreparedAdvanceWikiQueueInstance: Queue<LaneExecutorJobData> | null = null
let heartbeatMemoryFirewallQueueInstance: Queue<LaneExecutorJobData> | null = null
let heartbeatArtifactRenderQueueInstance: Queue<ArtifactRenderJobData> | null = null

/**
 * Get queue instances
 */
export function getIngestQueue(): Queue<IngestJobData> {
  if (!ingestQueueInstance) {
    ingestQueueInstance = createQueue<IngestJobData>('queue.ingest')
  }
  return ingestQueueInstance
}

export function getPlannerQueue(): Queue<PlannerJobData> {
  if (!plannerQueueInstance) {
    plannerQueueInstance = createQueue<PlannerJobData>('queue.planner')
  }
  return plannerQueueInstance
}

export function getWriterQueue(): Queue<WriterJobData> {
  if (!writerQueueInstance) {
    writerQueueInstance = createQueue<WriterJobData>('queue.writer')
  }
  return writerQueueInstance
}

export function getLearnerQueue(): Queue<LearnerJobData> {
  if (!learnerQueueInstance) {
    learnerQueueInstance = createQueue<LearnerJobData>('queue.learner')
  }
  return learnerQueueInstance
}

/** Wake the existing dispatcher after a committed human send's undo window. */
export async function enqueueOutboundSendDue(input: {
  tenantId: string
  userId: string
  sendId: string
  holdUntil: Date | string
}): Promise<void> {
  try {
    const dueAt = new Date(input.holdUntil).getTime()
    if (!Number.isFinite(dueAt)) throw new Error('Invalid outbound hold deadline')
    await getLearnerQueue().add('outbound_send_due', {
      type: 'outbound_send_due',
      tenant_id: input.tenantId,
      user_id: input.userId,
      entity_id: input.sendId,
      entity_type: 'outbound_send',
    }, {
      delay: Math.max(0, dueAt - Date.now()),
      jobId: `outbound-send-due-${input.sendId}-${dueAt}`,
      attempts: 1, // Delivery retries remain owned by the existing outbound retry policy.
    })
  } catch {
    // A Redis outage must not turn an already committed human click into a failed request.
    // The heartbeat drain will discover the durable queued row.
    console.warn(JSON.stringify({ event: 'outbound.due_enqueue_failed',
      tenant_id: input.tenantId, user_id: input.userId, send_id: input.sendId }))
  }
}

export function getAgenticQueue(): Queue<AgenticRunJobData> {
  if (!agenticQueueInstance) {
    agenticQueueInstance = createQueue<AgenticRunJobData>('queue.agentic')
  }
  return agenticQueueInstance
}

export function getWorkflowRunQueue(): Queue<WorkflowRunJobData> {
  if (!workflowRunQueueInstance) {
    workflowRunQueueInstance = createQueue<WorkflowRunJobData>(
      getRuntimeQueueName(getCapturedRuntimeEnvironment(), 'workflow.run')
    )
  }
  return workflowRunQueueInstance
}

export function getWorkPlannerQueue(
  options: {
    queueName?: string
    stampProvenance?: boolean
  } = {}
): Queue<WorkPlannerJobData> {
  const queueName =
    options.queueName ??
    resolveInteractiveProducerQueueName({
      runtimeEnvironment: getCapturedRuntimeEnvironment(),
      kind: 'workplanner_coordinator',
      productionWorkerCutoverEnabled: getCapturedProductionWorkerCutoverEnabled(),
    })
  const instanceKey = `${queueName}:${options.stampProvenance === false ? 'passthrough' : 'stamped'}`
  let queue = workPlannerQueueInstances.get(instanceKey)
  if (!queue) {
    queue = createRuntimeProvenanceQueue<WorkPlannerJobData>(queueName, {
      singleAttempt: true,
      stampProvenance: options.stampProvenance,
    })
    workPlannerQueueInstances.set(instanceKey, queue)
  }
  return queue
}

/**
 * Specialized WorkPlanner pool transport. Constructors are exported for the
 * Lane-A DAG dispatcher, but no pool queue is registered by default startup.
 */
export function getWorkPlannerPoolQueue(input: {
  logicalPool: WorkPlannerLogicalPool
  runtimeEnvironment?: RuntimeEnvironment
}): Queue<WorkPlannerPoolJobData> {
  const runtimeEnvironment = input.runtimeEnvironment ?? getCapturedRuntimeEnvironment()
  const queueName = getRuntimeInteractiveQueueName(
    runtimeEnvironment,
    queueKindForLogicalPool(input.logicalPool)
  )
  let queue = workPlannerPoolQueueInstances.get(queueName)
  if (!queue) {
    // Pool jobs inherit ingress provenance from the originating durable run.
    // Re-stamping here would erase the original ingress release identity.
    queue = createQueue<WorkPlannerPoolJobData>(queueName, { singleAttempt: true })
    workPlannerPoolQueueInstances.set(queueName, queue)
  }
  return queue
}

export function getWorkPlannerPoolQueueTransport(): WorkPlannerPoolQueueTransport {
  return {
    async add(queueName, jobName, data, options) {
      const queue = getWorkPlannerPoolQueue({
        logicalPool: data.logical_pool,
        runtimeEnvironment: data.runtime_environment,
      })
      if (queue.name !== queueName) {
        throw new Error(
          `WorkPlanner pool transport queue mismatch: expected=${queue.name} requested=${queueName}.`
        )
      }
      await queue.add(jobName, data, options)
    },
  }
}

export function getEvidenceResearchQueue(): Queue<EvidenceResearchJobData> {
  if (!evidenceResearchQueueInstance) {
    evidenceResearchQueueInstance = createQueue<EvidenceResearchJobData>(
      getRuntimeQueueName(getCapturedRuntimeEnvironment(), 'evidence_research')
    )
  }
  return evidenceResearchQueueInstance
}

export async function closeEvidenceResearchQueue(): Promise<void> {
  if (!evidenceResearchQueueInstance) return
  await evidenceResearchQueueInstance.close()
  evidenceResearchQueueInstance = null
}

export function getCommunicationRebuildQueue(): Queue<CommunicationRebuildJobData> {
  if (!communicationRebuildQueueInstance) {
    communicationRebuildQueueInstance = createQueue<CommunicationRebuildJobData>(
      getCommunicationRebuildQueueName(getCapturedRuntimeEnvironment())
    )
  }
  return communicationRebuildQueueInstance
}

/** Derived worker input owned by heartbeat_tick; it cannot consume executor work. */
export function getHeartbeatDispatchQueue(): Queue<HeartbeatDispatchJobData> {
  if (!heartbeatDispatchQueueInstance) {
    heartbeatDispatchQueueInstance = createQueue<HeartbeatDispatchJobData>(
      getRuntimeHeartbeatQueueName('dispatch', getCapturedRuntimeEnvironment()),
      { singleAttempt: true }
    )
  }
  return heartbeatDispatchQueueInstance
}

/** Mail dispatch has its own slots; executor queues and leases remain unchanged. */
export function getHeartbeatMailDispatchQueue(): Queue<HeartbeatDispatchJobData> {
  if (!heartbeatMailDispatchQueueInstance) {
    heartbeatMailDispatchQueueInstance = createQueue<HeartbeatDispatchJobData>(
      getRuntimeHeartbeatQueueName('dispatch_mail', getCapturedRuntimeEnvironment()),
      { singleAttempt: true }
    )
  }
  return heartbeatMailDispatchQueueInstance
}

export function getHeartbeatTickQueue(): Queue<HeartbeatTickJobData> {
  if (!heartbeatTickQueueInstance) {
    heartbeatTickQueueInstance = createQueue<HeartbeatTickJobData>(
      getRuntimeHeartbeatQueueName('tick', getCapturedRuntimeEnvironment())
    )
  }
  return heartbeatTickQueueInstance
}

export function getAiEmployeeRunQueue(
  sourceType?: AiEmployeeRunJobData['source_type'],
  lane?: 'proactive'
): Queue<AiEmployeeRunJobData> {
  const queueName = resolveAiEmployeeProducerQueueName({
    sourceType,
    lane,
    runtimeEnvironment: getCapturedRuntimeEnvironment(),
    productionWorkerCutoverEnabled: getCapturedProductionWorkerCutoverEnabled(),
  })
  let queue = aiEmployeeRunQueueInstances.get(queueName)
  if (!queue) {
    queue = createRuntimeProvenanceQueue<AiEmployeeRunJobData>(queueName)
    aiEmployeeRunQueueInstances.set(queueName, queue)
  }
  return queue
}

/** Includes every durable Demo input for recovery, cancellation and rolling queue splits. */
export function getAiEmployeeRunQueues(): Queue<AiEmployeeRunJobData>[] {
  return [...new Set([getAiEmployeeRunQueue(), getAiEmployeeRunQueue('chat'), getAiEmployeeRunQueue('chat', 'proactive')])]
}

/** Preserve the existing durable job's input during a rolling split or recovery. */
export async function resolveAiEmployeeRunQueueForJob(
  sourceType: AiEmployeeRunJobData['source_type'],
  jobId: string,
  lane?: 'proactive'
): Promise<Queue<AiEmployeeRunJobData>> {
  const selected = getAiEmployeeRunQueue(sourceType, lane)
  if (isDemoHot) return selected
  for (const previous of getAiEmployeeRunQueues()) {
    if (selected !== previous && await previous.getJob(jobId)) return previous
  }
  return selected
}

export function getReviewCenterPredictionQueue(): Queue<ReviewCenterPredictionQueueJobData> {
  const queueName = getReviewCenterPredictionQueueName(getCapturedRuntimeEnvironment())
  let queue = reviewCenterPredictionQueueInstances.get(queueName)
  if (!queue) {
    queue = createRuntimeProvenanceQueue<ReviewCenterPredictionQueueJobData>(queueName)
    reviewCenterPredictionQueueInstances.set(queueName, queue)
  }
  return queue
}

const LEGACY_PROPOSAL_PREDICTION_SERVICE_STACK = /ReviewCenterPredictionService\.ts:232:\d+/
const LEGACY_PROPOSAL_PREDICTION_SERVICE_WRAPPER_STACK = /ReviewCenterPredictionService\.ts:455:\d+/
const LEGACY_PROPOSAL_PREDICTION_WORKER_STACK = /workers\/index\.ts:1132:\d+/
const PROPOSAL_PREDICTION_PROVENANCE_LOG_SCAN_LIMIT = 8

function hasExactProposalPredictionPayload(
  job: Job<ReviewCenterPredictionQueueJobData>,
  input: EnqueueProposalReviewPredictionInput,
  runtimeEnvironment: RuntimeEnvironment
): boolean {
  const data = job.data
  const expectedKeys = [
    'source_kind',
    'tenant_id',
    'user_id',
    'proposal_id',
    'expected_revision',
    'expected_source_hash',
    'runtime_environment',
    'ingress_release_sha',
  ]

  return (
    Object.keys(data).length === expectedKeys.length &&
    expectedKeys.every((key) => Object.hasOwn(data, key)) &&
    data.source_kind === 'ai_proposal' &&
    data.tenant_id === input.tenantId &&
    data.user_id === input.userId &&
    data.proposal_id === input.proposalId &&
    data.expected_revision === input.expectedRevision &&
    data.expected_source_hash === input.expectedSourceHash &&
    data.runtime_environment === runtimeEnvironment &&
    isReleaseSha(data.ingress_release_sha) &&
    !Object.hasOwn(data, 'review_item_id')
  )
}

function hasOriginalMissingReviewItemStack(job: Job<ReviewCenterPredictionQueueJobData>): boolean {
  const stack = job.stacktrace?.[0]
  if (
    !stack ||
    job.stacktrace?.length !== 1 ||
    !/^Cannot read properties of undefined \(reading ['"]trim['"]\)$/.test(
      job.failedReason ?? ''
    ) ||
    !stack.startsWith('TypeError:') ||
    !stack.includes('captureReviewCenterPrediction')
  ) {
    return false
  }

  return (
    LEGACY_PROPOSAL_PREDICTION_SERVICE_STACK.test(stack) &&
    LEGACY_PROPOSAL_PREDICTION_SERVICE_WRAPPER_STACK.test(stack) &&
    LEGACY_PROPOSAL_PREDICTION_WORKER_STACK.test(stack)
  )
}

async function hasValidOldWorkerProvenance(
  queue: Queue<ReviewCenterPredictionQueueJobData>,
  jobId: string,
  job: Job<ReviewCenterPredictionQueueJobData>,
  runtimeEnvironment: RuntimeEnvironment
): Promise<boolean> {
  const { logs, count } = await queue.getJobLogs(
    jobId,
    0,
    PROPOSAL_PREDICTION_PROVENANCE_LOG_SCAN_LIMIT - 1,
    false
  )
  if (
    !Number.isSafeInteger(count) ||
    count < 0 ||
    count > PROPOSAL_PREDICTION_PROVENANCE_LOG_SCAN_LIMIT ||
    logs.length !== count
  ) {
    return false
  }

  const provenanceLines = logs.filter((line) => line.startsWith('runtime_provenance '))
  if (provenanceLines.length !== 1) return false

  const match =
    /^runtime_provenance ingress_environment=([a-z_]+) ingress_release_sha=([0-9a-f]{40}) worker_environment=([a-z_]+) worker_release_sha=([0-9a-f]{40}) compatibility_mode=disabled$/.exec(
      provenanceLines[0]
    )
  if (!match) return false

  const [, ingressEnvironment, ingressReleaseSha, workerEnvironment, workerReleaseSha] = match
  return (
    ingressEnvironment === runtimeEnvironment &&
    workerEnvironment === runtimeEnvironment &&
    ingressReleaseSha === job.data.ingress_release_sha &&
    isReleaseSha(workerReleaseSha) &&
    workerReleaseSha !== ingressReleaseSha
  )
}

async function isRetryableLegacyProposalPrediction(
  queue: Queue<ReviewCenterPredictionQueueJobData>,
  jobId: string,
  job: Job<ReviewCenterPredictionQueueJobData>,
  input: EnqueueProposalReviewPredictionInput,
  runtimeEnvironment: RuntimeEnvironment
): Promise<boolean> {
  if (
    job.name !== 'review_center_prediction.capture' ||
    job.attemptsMade !== 1 ||
    job.opts.attempts !== 1 ||
    !hasExactProposalPredictionPayload(job, input, runtimeEnvironment) ||
    !hasOriginalMissingReviewItemStack(job)
  ) {
    return false
  }

  return hasValidOldWorkerProvenance(queue, jobId, job, runtimeEnvironment)
}

export async function enqueueProposalReviewPrediction(
  input: EnqueueProposalReviewPredictionInput
): Promise<void> {
  const jobId = getProposalReviewPredictionJobId(input)
  const queue = getReviewCenterPredictionQueue()
  const runtimeEnvironment = getCapturedRuntimeEnvironment()
  const existingJob = await queue.getJob(jobId)

  if (!existingJob) {
    await queue.add(
      'review_center_prediction.capture',
      {
        source_kind: 'ai_proposal',
        tenant_id: input.tenantId,
        user_id: input.userId,
        proposal_id: input.proposalId,
        expected_revision: input.expectedRevision,
        expected_source_hash: input.expectedSourceHash,
      },
      { jobId, attempts: 1 }
    )
    return
  }

  if (
    existingJob.id !== jobId ||
    (await existingJob.getState()) !== 'failed' ||
    !(await isRetryableLegacyProposalPrediction(
      queue,
      jobId,
      existingJob,
      input,
      runtimeEnvironment
    ))
  ) {
    return
  }

  try {
    await existingJob.retry('failed')
  } catch (retryError) {
    // Concurrent opens can observe the same failed job. BullMQ's retry script is
    // atomic; only suppress the loser after verifying the winning state change.
    const currentJob = await queue.getJob(jobId)
    if (!currentJob || (await currentJob.getState()) === 'failed') throw retryError
  }
}

export async function enqueueActionApprovalPrediction(
  input: EnqueueActionApprovalPredictionInput
): Promise<void> {
  const jobId = getActionApprovalPredictionJobId(input)
  await getReviewCenterPredictionQueue().add(
    'review_center_prediction.capture',
    {
      source_kind: 'action_approval',
      tenant_id: input.tenantId,
      user_id: input.userId,
      action_log_id: input.actionLogId,
      expected_revision: input.expectedRevision,
      expected_source_hash: input.expectedSourceHash,
    },
    { jobId, attempts: 1 }
  )
}

export async function enqueueReviewCenterPrediction(
  input: EnqueueReviewCenterPredictionInput
): Promise<void> {
  const jobId = getReviewCenterPredictionJobId(input)
  await getReviewCenterPredictionQueue().add(
    'review_center_prediction.capture',
    {
      tenant_id: input.tenantId,
      user_id: input.reviewerId,
      review_item_id: input.reviewItemId,
      expected_revision: input.expectedRevision,
      expected_source_hash: input.expectedSourceHash,
    },
    { jobId }
  )
}

/**
 * Lane executor queues - one for each processing lane.
 */
export function getHeartbeatConnectorQueue(): Queue<LaneExecutorJobData> {
  if (!heartbeatConnectorQueueInstance) {
    heartbeatConnectorQueueInstance = createQueue<LaneExecutorJobData>(
      getRuntimeHeartbeatQueueName('connector', getCapturedRuntimeEnvironment())
    )
  }
  return heartbeatConnectorQueueInstance
}

export function getHeartbeatSpamQueue(): Queue<LaneExecutorJobData> {
  if (!heartbeatSpamQueueInstance) {
    heartbeatSpamQueueInstance = createQueue<LaneExecutorJobData>(
      getRuntimeHeartbeatQueueName('spam', getCapturedRuntimeEnvironment())
    )
  }
  return heartbeatSpamQueueInstance
}

export function getHeartbeatGateQueue(): Queue<LaneExecutorJobData> {
  if (!heartbeatGateQueueInstance) {
    heartbeatGateQueueInstance = createQueue<LaneExecutorJobData>(
      getRuntimeHeartbeatQueueName('gate', getCapturedRuntimeEnvironment())
    )
  }
  return heartbeatGateQueueInstance
}

export function getHeartbeatEnrichQueue(): Queue<LaneExecutorJobData> {
  if (!heartbeatEnrichQueueInstance) {
    heartbeatEnrichQueueInstance = createQueue<LaneExecutorJobData>(
      getRuntimeHeartbeatQueueName('enrich', getCapturedRuntimeEnvironment())
    )
  }
  return heartbeatEnrichQueueInstance
}

export function getHeartbeatFeedQueue(): Queue<LaneExecutorJobData> {
  if (!heartbeatFeedQueueInstance) {
    heartbeatFeedQueueInstance = createQueue<LaneExecutorJobData>(
      getRuntimeHeartbeatQueueName('feed', getCapturedRuntimeEnvironment())
    )
  }
  return heartbeatFeedQueueInstance
}

export function getHeartbeatAssetExtractQueue(): Queue<LaneExecutorJobData> {
  if (!heartbeatAssetExtractQueueInstance) {
    heartbeatAssetExtractQueueInstance = createQueue<LaneExecutorJobData>(
      getRuntimeHeartbeatQueueName('asset_extract', getCapturedRuntimeEnvironment()),
      { singleAttempt: true }
    )
  }
  return heartbeatAssetExtractQueueInstance
}

export function getHeartbeatActivityAggregateQueue(): Queue<LaneExecutorJobData> {
  if (!heartbeatActivityAggregateQueueInstance) {
    heartbeatActivityAggregateQueueInstance = createQueue<LaneExecutorJobData>(
      getRuntimeHeartbeatQueueName('activity_aggregate', getCapturedRuntimeEnvironment())
    )
  }
  return heartbeatActivityAggregateQueueInstance
}

export function getHeartbeatObjectEnrichQueue(): Queue<LaneExecutorJobData> {
  if (!heartbeatObjectEnrichQueueInstance) {
    heartbeatObjectEnrichQueueInstance = createQueue<LaneExecutorJobData>(
      getRuntimeHeartbeatQueueName('object_enrich', getCapturedRuntimeEnvironment()),
      { singleAttempt: true }
    )
  }
  return heartbeatObjectEnrichQueueInstance
}

export function getHeartbeatPreparedAdvanceQueue(): Queue<LaneExecutorJobData> {
  if (!heartbeatPreparedAdvanceQueueInstance) {
    heartbeatPreparedAdvanceQueueInstance = createQueue<LaneExecutorJobData>(
      getRuntimeHeartbeatQueueName('prepared_advance', getCapturedRuntimeEnvironment()),
      { singleAttempt: true }
    )
  }
  return heartbeatPreparedAdvanceQueueInstance
}

export function getHeartbeatPreparedAdvanceWikiQueue(): Queue<LaneExecutorJobData> {
  if (!heartbeatPreparedAdvanceWikiQueueInstance) {
    heartbeatPreparedAdvanceWikiQueueInstance = createQueue<LaneExecutorJobData>(
      getRuntimeHeartbeatQueueName('prepared_advance_wiki', getCapturedRuntimeEnvironment()),
      { singleAttempt: true }
    )
  }
  return heartbeatPreparedAdvanceWikiQueueInstance
}

export function getHeartbeatMemoryFirewallQueue(): Queue<LaneExecutorJobData> {
  if (!heartbeatMemoryFirewallQueueInstance) {
    heartbeatMemoryFirewallQueueInstance = createQueue<LaneExecutorJobData>(
      getRuntimeHeartbeatQueueName('memory_firewall', getCapturedRuntimeEnvironment())
    )
  }
  return heartbeatMemoryFirewallQueueInstance
}

/**
 * PPW-402 render lane queue. `singleAttempt` like the asset extract lane (assetExtractQueue
 * :496-504): the durable `artifact_render_operation` row owns retry/backoff through its fence
 * CAS + watchdog, so the queue must never re-deliver a job the database already rescheduled.
 */
export function getHeartbeatArtifactRenderQueue(): Queue<ArtifactRenderJobData> {
  if (!heartbeatArtifactRenderQueueInstance) {
    heartbeatArtifactRenderQueueInstance = createQueue<ArtifactRenderJobData>(
      getRuntimeHeartbeatQueueName('artifact_render', getCapturedRuntimeEnvironment()),
      { singleAttempt: true }
    )
  }
  return heartbeatArtifactRenderQueueInstance
}

/**
 * Get all queues
 */
export function getAllQueues(): Queue[] {
  return [
    getIngestQueue(),
    getPlannerQueue(),
    getWriterQueue(),
    getLearnerQueue(),
    getAgenticQueue(),
    getWorkflowRunQueue(),
    getWorkPlannerQueue(),
    getEvidenceResearchQueue(),
    getCommunicationRebuildQueue(),
    getHeartbeatTickQueue(),
    ...(heartbeatDispatchQueueInstance ? [heartbeatDispatchQueueInstance] : []),
    ...(heartbeatMailDispatchQueueInstance ? [heartbeatMailDispatchQueueInstance] : []),
    ...getAiEmployeeRunQueues(),
    getReviewCenterPredictionQueue(),
    getHeartbeatConnectorQueue(),
    getHeartbeatSpamQueue(),
    getHeartbeatGateQueue(),
    getHeartbeatEnrichQueue(),
    getHeartbeatFeedQueue(),
    getHeartbeatAssetExtractQueue(),
    getHeartbeatActivityAggregateQueue(),
    getHeartbeatObjectEnrichQueue(),
    getHeartbeatPreparedAdvanceQueue(),
    ...(heartbeatPreparedAdvanceWikiQueueInstance
      ? [heartbeatPreparedAdvanceWikiQueueInstance]
      : []),
    getHeartbeatMemoryFirewallQueue(),
    getHeartbeatArtifactRenderQueue(),
  ]
}

/**
 * Close all queues
 */
export async function closeAllQueues(): Promise<void> {
  const queues = Array.from(
    new Set([
      ...getAllQueues(),
      ...workPlannerQueueInstances.values(),
      ...workPlannerPoolQueueInstances.values(),
      ...aiEmployeeRunQueueInstances.values(),
      ...reviewCenterPredictionQueueInstances.values(),
    ])
  )

  await Promise.all(
    queues.map(async (queue) => {
      await queue.close()
      console.log(`🔌 Queue "${queue.name}" closed`)
    })
  )

  // Reset instances
  ingestQueueInstance = null
  plannerQueueInstance = null
  writerQueueInstance = null
  learnerQueueInstance = null
  agenticQueueInstance = null
  workflowRunQueueInstance = null
  workPlannerQueueInstances.clear()
  workPlannerPoolQueueInstances.clear()
  evidenceResearchQueueInstance = null
  heartbeatTickQueueInstance = null
  heartbeatDispatchQueueInstance = null
  heartbeatMailDispatchQueueInstance = null
  aiEmployeeRunQueueInstances.clear()
  reviewCenterPredictionQueueInstances.clear()
  heartbeatConnectorQueueInstance = null
  heartbeatSpamQueueInstance = null
  heartbeatGateQueueInstance = null
  heartbeatEnrichQueueInstance = null
  heartbeatFeedQueueInstance = null
  heartbeatAssetExtractQueueInstance = null
  heartbeatActivityAggregateQueueInstance = null
  heartbeatObjectEnrichQueueInstance = null
  heartbeatPreparedAdvanceQueueInstance = null
  heartbeatPreparedAdvanceWikiQueueInstance = null
  heartbeatMemoryFirewallQueueInstance = null
  heartbeatArtifactRenderQueueInstance = null
}
