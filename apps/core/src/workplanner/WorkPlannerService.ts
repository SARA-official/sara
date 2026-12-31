import * as agentSessionRepository from '../db/repositories/agentSession'
import { createHash } from 'node:crypto'
import { sql, type Kysely, type Selectable, type SelectQueryBuilder, type Transaction } from 'kysely'
import { getDatabase, type Database } from '../config/database'
import { env } from '../config/env'
import { isAfterBackgroundProcessingCutoff } from '../workers/processingCutoff'
import { isEvidenceResearchReportRecoveryInScope } from './EvidenceResearchChatReport'
import { classifyWorkPlannerRuntimeHealth, DEFAULT_WORKPLANNER_RUNTIME_HEALTH_POLICY } from './WorkPlannerRuntimeHealth'
import { EvidenceSynthesizerService } from '../services/evidence/EvidenceSynthesizerService'
import { SignatureStatusVerificationService } from '../services/evidence/SignatureStatusVerificationService'
import { redactSensitiveErrorMessage } from '../services/logging/SensitiveLogRedaction'
import { MailboxOwnerScopeError } from '../services/MailIdentityService'
import { PreparedSourceChainService } from '../services/prepared-metadata/PreparedSourceChainService'
import { EmailMailboxScopeError, EmailRetrievalGatewayService } from '../services/retrieval/EmailRetrievalGatewayService'
import { ToolBrokerService } from '../toolbroker/ToolBrokerService'
import {
  createRuntimeEventFanoutErrorReporter,
  fanoutRuntimeEvent,
} from '../ai-employees/canonical/runtime/emitRuntimeEvent'
import { runtimeEventDraftForWaitTransition } from '../ai-employees/canonical/runtime/WaitRequestRuntime'
import { createRuntimeEventDualWriteFanout } from '../ai-employees/canonical/runtime/runtimeEventDualWrite'
import {
  EmailRetrievalWorkPlannerNodeExecutor,
  type WorkPlannerNodeExecutionContext,
  type WorkPlannerNodeExecutor,
} from './EmailRetrievalWorkPlannerNodeExecutor'
import { AssetExtractionWorkPlannerNodeExecutor } from './AssetExtractionWorkPlannerNodeExecutor'
import {
  EvidenceDossierWorkPlannerNodeExecutor,
  EvidenceSynthesisWorkPlannerNodeExecutor,
  PreparedSourceChainWorkPlannerNodeExecutor,
} from './CaseResearchWorkPlannerNodeExecutors'
import {
  ToolBrokerBriefFinalPackNodeExecutor,
  ToolBrokerBriefSourceNodeExecutor,
} from './ToolBrokerBriefNodeExecutors'
import { EvidenceResearchWorkPlannerNodeExecutor } from './EvidenceResearchWorkPlannerNodeExecutors'
import { chronologicalEvaluationAdmissionDependencies } from './EvidenceResearchNodePlans'
import { YouTubeWorkPlannerExecutor } from '../youtube/host/WorkPlannerExecutor'
import {
  WorkPlannerToolBrokerBriefEmailReader,
  WorkPlannerToolBrokerBriefSemanticConnectorReader,
} from './WorkPlannerToolBrokerBriefReaders'
import {
  admitWorkPlannerFanout,
  describeWorkPlannerFanoutBudgetExhaustion,
  resolveWorkPlannerFanoutBudget,
  workPlannerNodeDepth,
} from './WorkPlannerFanoutBudget'
import type { WorkPlannerDispatchPort } from './WorkPlannerDispatchPort'
import { WorkPlannerSpecializedPoolDispatchCoordinator } from './runtime/WorkPlannerSpecializedPoolDispatchCoordinator'
import {
  WORKPLANNER_CONTINUATION_VERSION,
  WORKPLANNER_PLAN_VERSION_V1,
  WORKPLANNER_PLAN_VERSION_V2,
  WORKPLANNER_RESULT_VERSION,
  type WorkPlannerBudgetProfile,
  type WorkPlannerDynamicChildNodePlan,
  type WorkPlannerEnvironment,
  type WorkPlannerEventCategory,
  type WorkPlannerExecutionPool,
  type WorkPlannerNodeContinuation,
  type WorkPlannerNodeExecutionResult,
  type WorkPlannerNodePlan,
  type WorkPlannerNodePlanV2,
  type WorkPlannerNodeSnapshot,
  type WorkPlannerNodeStatus,
  type WorkPlannerPartialResult,
  type WorkPlannerPlan,
  type WorkPlannerProgressDisposition,
  type WorkPlannerProgressSliceState,
  type WorkPlannerRunSnapshot,
  type WorkPlannerRunStatus,
} from './types'

const TERMINAL_RUN_STATUSES = new Set<WorkPlannerRunStatus>([
  'partial',
  'completed',
  'failed',
  'cancelled',
  'timed_out',
])

const ACTIVE_NODE_STATUSES: WorkPlannerNodeStatus[] = [
  'queued',
  'dispatched',
  'retry_scheduled',
  'running',
  'waiting_for_background',
  'waiting_for_user',
]

const ALLOWED_NODE_TYPES = new Set<WorkPlannerNodePlan['node_type']>([
  'email_retrieval',
  'prepared_lookup',
  'entity_resolve',
  'provider_live_read',
  'provider_synced_read',
  'retrieval_sparse',
  'retrieval_dense',
  'retrieval_graph',
  'retrieval_rerank',
  'evidence_span_lookup',
  'evidence_synthesize',
  'extraction_job_start',
  'extraction_job_wait',
  'request_normalization',
  'source_partition',
  'candidate_discovery',
  'participant_verification',
  'attachment_discovery',
  'document_retrieval',
  'evidence_evaluation',
  'dossier_reduction',
  'answer_synthesis',
  'chat_delivery',
  'final_pack',
])

const ALLOWED_EXECUTION_POOLS = new Set<WorkPlannerExecutionPool>([
  'coordinator',
  'database',
  'preparation',
  'model',
])

const FORBIDDEN_PERSISTED_KEY =
  /(?:^|_)(?:raw_body|raw_headers|raw_payload|provider_payload|raw_request|raw_response|access_token|refresh_token|api_key|authorization|cookie|file_bytes)(?:$|_)/i

const SAFE_PERSISTED_BOOLEAN_POLICY_KEYS = new Set([
  'raw_source_inspected',
  'raw_bodies_included',
  'raw_headers_included',
  'file_bytes_accessed',
])

const CONTINUATION_OUTPUT_KEY = '_workplanner_continuation'
const EVIDENCE_REF_KEYS = [
  'candidate_refs',
  'source_chain_refs',
  'evidence_refs',
  'visual_page_refs',
  'dossier_refs',
  'contradiction_refs',
] as const

const BUDGET_PROFILE_DEADLINE_MS: Record<WorkPlannerBudgetProfile, number> = {
  fast: 30_000,
  balanced: 120_000,
  deep: 900_000,
  forensic: 3_600_000,
  background_exhaustive: 21_600_000,
}

export class WorkPlannerError extends Error {
  constructor(
    public readonly code:
      | 'PLAN_INVALID'
      | 'RUN_NOT_FOUND'
      | 'RUN_NOT_READY'
      | 'RUN_TERMINAL'
      | 'NODE_EXECUTOR_UNAVAILABLE'
      | 'NODE_EXECUTOR_AMBIGUOUS'
      | 'NODE_CONTINUATION_INVALID'
      | 'NODE_CONTINUATION_UNSUPPORTED'
      | 'NODE_LEASE_LOST'
      | 'NODE_TIMEOUT'
      | 'NODE_STALLED'
      | 'SLICE_DEADLINE_REACHED'
      | 'SLICE_INVALID'
      | 'RUN_DEADLINE_EXCEEDED'
      | 'PERSISTED_PAYLOAD_UNSAFE'
      | 'MAILBOX_SCOPE_REFUSED'
      | 'FINISH_NOW_STOPPED',
    message: string,
    public readonly retryable = false
  ) {
    super(message)
    this.name = 'WorkPlannerError'
  }
}

/** Research has an inactivity limit, not a lifetime limit. Only completed node work renews it. */
export function createWorkPlannerNodeWatchdog(input: {
  controller: AbortController
  longRunning: boolean
  timeoutMs?: number
  stallWindowMs?: number
  metrics: Record<string, unknown>
  resumeAfterWait?: boolean
}) {
  const configured = Number(process.env.WORKPLANNER_NODE_STALL_TIMEOUT_MS)
  const stallWindowMs =
    input.stallWindowMs ??
    (Number.isFinite(configured) && configured >= 60_000 && configured <= 21_600_000
      ? Math.floor(configured)
      : 300_000)
  const previousActivity = asRecord(input.metrics.liveness)
  let activityBaseline = previousActivity.reset_authorized_at || (input.resumeAfterWait && previousActivity.suspended_at)
    ? Date.now() : Date.parse(String(previousActivity.last_activity_at ?? ''))
  if (!Number.isFinite(activityBaseline)) activityBaseline = Date.now()
  let timer: ReturnType<typeof setTimeout> | undefined
  const liveness = {
    timeout_policy: input.longRunning ? 'inactivity' : 'wall_clock',
    stall_window_ms: input.longRunning ? stallWindowMs : null,
    last_activity_at: typeof asRecord(input.metrics.liveness).last_activity_at === 'string'
      ? String(asRecord(input.metrics.liveness).last_activity_at) : new Date().toISOString(),
    active_since_at: new Date(activityBaseline).toISOString(),
    current_stage: 'execution',
    stage_started_at: new Date().toISOString(),
    timings_ms: { ...asRecord(previousActivity.timings_ms) } as Record<string, number>,
  }
  input.metrics.liveness = liveness
  const arm = () => {
    if (timer) clearTimeout(timer)
    if (!input.longRunning && input.timeoutMs === undefined) return
    timer = setTimeout(
      () =>
        input.controller.abort(
          new WorkPlannerError(
            input.longRunning ? 'NODE_STALLED' : 'NODE_TIMEOUT',
            input.longRunning
              ? `Research node received no completed work or checkpoint for ${stallWindowMs} ms (WORKPLANNER_NODE_STALL_TIMEOUT_MS); last stage: ${liveness.current_stage}; last activity: ${liveness.last_activity_at}.`
              : `WorkPlanner node exceeded its ${input.timeoutMs} ms budget.`,
            !input.longRunning
          )
        ),
      input.longRunning ? Math.max(0, stallWindowMs - (Date.now() - activityBaseline)) : input.timeoutMs
    )
  }
  arm()
  return {
    async measureStage<T>(stage: string, operation: () => Promise<T>): Promise<T> {
      if (!input.longRunning) return operation()
      input.controller.signal.throwIfAborted()
      liveness.current_stage = stage
      liveness.stage_started_at = new Date().toISOString()
      const started = Date.now()
      try {
        const result = await operation()
        input.controller.signal.throwIfAborted()
        activityBaseline = Date.now()
        liveness.last_activity_at = new Date(activityBaseline).toISOString()
        if (input.longRunning) arm()
        return result
      } finally {
        liveness.timings_ms[stage] = Date.now() - started
        // Keep the stage that failed visible; never count failure/maintenance as progress.
      }
    },
    stop() {
      if (timer) clearTimeout(timer)
    },
  }
}

function isLongRunningResearchNode(node: { input_json: unknown }): boolean {
  const input = asRecord(node.input_json)
  if (input.operation === 'evidence_research.report_snapshot') return false
  return String(input.operation ?? '').startsWith('evidence_research.') ||
    (typeof input.research_run_id === 'string' &&
      ['ensure_asset_text', 'wait_for_asset_text'].includes(String(input.operation)))
}

export interface CreateWorkPlannerRunInput {
  tenantId: string
  requestedBy?: string | null
  parentBrokerRunId?: string | null
  idempotencyKey: string
  plan: WorkPlannerPlan
  ingressEnvironment?: WorkPlannerEnvironment | null
  ingressReleaseSha?: string | null
  initialQueueIntent?: {
    queueName: string
    userId?: string | null
    trigger: 'start' | 'recover'
  }
}

export interface ProcessWorkPlannerRunInput {
  tenantId: string
  runId: string
  workerId: string
  maxParallelism?: number
  maxNodesPerInvocation?: number
  leaseMs?: number
  sliceDeadlineAt?: Date | string
  sliceMs?: number
  workerEnvironment?: WorkPlannerEnvironment | null
  workerReleaseSha?: string | null
}

export interface ProcessWorkPlannerRunResult {
  run: WorkPlannerRunSnapshot
  shouldContinue: boolean
  retryAfterMs: number | null
  yielded: boolean
  /**
   * Another invocation already holds this run's lease. There is no work for this
   * invocation to do, but the run is not finished, so the continuation must be
   * rescheduled rather than dropped.
   */
  leaseContended?: boolean
}

export interface ExpandWorkPlannerChildrenInput {
  tenantId: string
  runId: string
  parentNodeId: string
  parentLeaseOwner: string
  parentLeaseGeneration: string | number | bigint
  /** Evidence Research revision of the currently leased parent; other capabilities omit it. */
  scopeRevision?: number
  children: WorkPlannerDynamicChildNodePlan[]
}

export interface ExpandWorkPlannerChildrenResult {
  nodes: WorkPlannerNodeSnapshot[]
  inserted_node_count: number
  /** Children the run's fan-out budget declined to create. */
  refused_node_keys: string[]
}

export interface CheckpointWorkPlannerNodeInput {
  tenantId: string
  runId: string
  nodeId: string
  workerId: string
  leaseGeneration: string | number | bigint
  metrics?: Record<string, unknown>
  checkpoint: Record<string, unknown>
  progressFingerprint: string | null
  disposition: WorkPlannerProgressDisposition
}

export interface WorkPlannerDispatchedLeaseInput {
  tenantId: string
  runId: string
  nodeId: string
  leaseOwner: string
  leaseGeneration: string | number | bigint
}

export interface CompleteWorkPlannerDispatchedNodeInput extends WorkPlannerDispatchedLeaseInput {
  output: Record<string, unknown>
  coverage?: Record<string, unknown>
  safeDetail?: Record<string, unknown>
}

export interface CompleteWorkPlannerDispatchedNodeExecutionInput extends WorkPlannerDispatchedLeaseInput {
  result: WorkPlannerNodeExecutionResult
  workerEnvironment?: WorkPlannerEnvironment
  workerReleaseSha?: string
}

export interface FailWorkPlannerDispatchedNodeExecutionInput extends WorkPlannerDispatchedLeaseInput {
  error: unknown
  durationMs?: number
  ingressReleaseSha: string
  workerEnvironment: WorkPlannerEnvironment
  workerReleaseSha: string
}

export interface ExecuteWorkPlannerDispatchedNodeInput extends WorkPlannerDispatchedLeaseInput {
  sliceDeadlineAt: Date
  signal: AbortSignal
  workerEnvironment: WorkPlannerEnvironment
  workerReleaseSha: string
  ingressReleaseSha: string
}

export interface DeferWorkPlannerDispatchedNodeInput extends WorkPlannerDispatchedLeaseInput {
  checkpoint: Record<string, unknown>
  reason: string
  resumeAt: Date
}

type WorkPlannerRunRow = Selectable<Database['workplanner_run']>
type WorkPlannerRunDeadlineRow = Pick<WorkPlannerRunRow,
  'status' | 'operation_deadline_at' | 'plan_version' | 'metrics_json' |
  'plan_json' | 'budget_profile' | 'created_at'>
type WorkPlannerLegacyDeadlineContext = Pick<WorkPlannerRunDeadlineRow,
  'metrics_json' | 'plan_json' | 'budget_profile'> & { created_at: string }
type WorkPlannerRunMaintenanceRow = Pick<WorkPlannerRunRow,
  'status' | 'operation_deadline_at' | 'plan_version'> & {
  legacy_deadline: WorkPlannerLegacyDeadlineContext | null
}
type WorkPlannerNodeRow = Selectable<Database['workplanner_node']>
const WORKPLANNER_NODE_RESULT_COLUMNS = [
  'node_key', 'status', 'required', 'output_json', 'error_json', 'parent_node_id', 'input_json',
] as const
type WorkPlannerNodeResultRow = Pick<WorkPlannerNodeRow, typeof WORKPLANNER_NODE_RESULT_COLUMNS[number]>
const WORKPLANNER_NODE_DEPENDENCY_COLUMNS = [
  'id', 'node_key', 'status', 'required', 'depends_on_json', 'error_json',
] as const
type WorkPlannerNodeDependencyRow = Pick<WorkPlannerNodeRow, typeof WORKPLANNER_NODE_DEPENDENCY_COLUMNS[number]>
// Completed/running/cancelled nodes neither seed a failed dependency nor need dependency repair.
const WORKPLANNER_NODE_DEPENDENCY_STATUSES = [
  'failed', 'queued', 'retry_scheduled', 'waiting_for_background', 'waiting_for_user', 'skipped',
] as const
type WorkPlannerEventRow = Selectable<Database['workplanner_event']>

export interface WorkPlannerCancellationFence {
  run: WorkPlannerRunRow
  activeNodes: WorkPlannerNodeRow[]
}

export interface WorkPlannerEvidenceResearchFinishFence {
  run: WorkPlannerRunRow
  nodes: WorkPlannerNodeRow[]
}

function jsonb(value: unknown) {
  return sql`${JSON.stringify(value ?? null)}::jsonb`
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

function executionInputWithFinishMarker(
  run: WorkPlannerRunRow,
  input: Record<string, unknown>
): Record<string, unknown> {
  const executionInput = { ...input }
  delete executionInput.finish_now
  delete executionInput.finish_reason
  if (run.capability_id !== 'workspace.evidence-research') return executionInput
  const marker = asRecord(asRecord(run.metrics_json).finish_now)
  if (marker.schema !== 'sara.evidence-research.finish-now.v1') return executionInput
  return {
    ...executionInput,
    finish_now: true,
    finish_reason: 'user_requested_finish_now',
  }
}

function canonicalPlannerValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalPlannerValue)
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([key, child]) => [key, canonicalPlannerValue(child)])
    )
  }
  return value
}

function plannerValuesEqual(left: unknown, right: unknown): boolean {
  return (
    JSON.stringify(canonicalPlannerValue(left)) === JSON.stringify(canonicalPlannerValue(right))
  )
}

function asStringList(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === 'string' && item.length > 0)
    : []
}

export function collectDeclaredDependencyOutputs(
  dependencies: string[],
  nodes: Array<Pick<WorkPlannerNodeRow, 'node_key' | 'status' | 'output_json'>>
): Record<string, Record<string, unknown>> {
  const declared = new Set(dependencies)
  return Object.fromEntries(
    nodes
      .filter(
        (node) => declared.has(node.node_key) && node.status === 'completed' && node.output_json
      )
      .map((node) => [node.node_key, asRecord(node.output_json)])
  )
}

export function resolveWorkPlannerDeadline(
  plan: Pick<WorkPlannerPlan, 'budget_profile' | 'metadata'>,
  createdAt: Date = new Date()
): Date {
  const metadata = asRecord(plan.metadata)
  if (typeof metadata.deadline_at === 'string') {
    const explicit = new Date(metadata.deadline_at)
    if (!Number.isNaN(explicit.getTime())) return explicit
  }
  const configuredTimeout =
    typeof metadata.run_timeout_ms === 'number' && Number.isFinite(metadata.run_timeout_ms)
      ? metadata.run_timeout_ms
      : BUDGET_PROFILE_DEADLINE_MS[plan.budget_profile]
  return new Date(createdAt.getTime() + configuredTimeout)
}

export function resolveWorkPlannerOperationDeadline(
  plan: WorkPlannerPlan,
  createdAt: Date = new Date()
): Date | null {
  if (plan.version === WORKPLANNER_PLAN_VERSION_V2) {
    return plan.operation_deadline_at === null ? null : new Date(plan.operation_deadline_at)
  }
  return resolveWorkPlannerDeadline(plan, createdAt)
}

export function resolveWorkPlannerSliceDeadline(
  input: Pick<ProcessWorkPlannerRunInput, 'sliceDeadlineAt' | 'sliceMs'>,
  now: Date = new Date()
): Date {
  if (input.sliceDeadlineAt !== undefined) {
    const explicit =
      input.sliceDeadlineAt instanceof Date
        ? input.sliceDeadlineAt
        : new Date(input.sliceDeadlineAt)
    if (Number.isNaN(explicit.getTime())) {
      throw new WorkPlannerError('SLICE_INVALID', 'Worker slice deadline must be a timestamp.')
    }
    return explicit
  }
  const sliceMs = boundedInt(input.sliceMs, 300_000, 1_000, 900_000)
  return new Date(now.getTime() + sliceMs)
}

export function advanceWorkPlannerProgressSlice(input: {
  previousFingerprint: string | null
  previousConsecutiveNoProgressSlices: number
  progressFingerprint: string | null
  disposition: WorkPlannerProgressDisposition
}): WorkPlannerProgressSliceState {
  if (input.disposition === 'waiting' || input.disposition === 'backpressure') {
    return {
      progress_fingerprint: input.previousFingerprint,
      consecutive_no_progress_slices: 0,
      circuit_breaker_open: false,
      requires_operation_decision: false,
    }
  }
  if (input.disposition === 'progressed') {
    return {
      progress_fingerprint: input.progressFingerprint,
      consecutive_no_progress_slices: 0,
      circuit_breaker_open: false,
      requires_operation_decision: false,
    }
  }

  const consecutive =
    input.progressFingerprint !== null && input.progressFingerprint === input.previousFingerprint
      ? Math.min(3, Math.max(0, input.previousConsecutiveNoProgressSlices) + 1)
      : input.progressFingerprint === null
        ? 0
        : 1
  const circuitOpen = consecutive >= 3
  return {
    progress_fingerprint: input.progressFingerprint,
    consecutive_no_progress_slices: consecutive,
    circuit_breaker_open: circuitOpen,
    requires_operation_decision: circuitOpen,
  }
}

export function resolveWorkPlannerExpiredNodeRecovery(input: {
  capabilityId?: string
  status: 'running' | 'dispatched'
  attempt: number
  maxAttempts: number
}): {
  retryable: boolean
  refundAttempt: boolean
  attemptConsumed: boolean
} {
  // A lost research lease proves transport loss, not an execution failure.
  // Checkpoints and semantic-liveness state survive; actual executor failures
  // still consume their normal attempts. This also covers forced worker swaps.
  const durableResearch = input.capabilityId === 'workspace.evidence-research'
  const refundAttempt = durableResearch || input.status === 'dispatched'
  return {
    retryable: durableResearch || (refundAttempt
      ? input.attempt <= input.maxAttempts
      : input.attempt < input.maxAttempts),
    refundAttempt,
    attemptConsumed: !refundAttempt,
  }
}

export function readWorkPlannerContinuation(output: unknown): WorkPlannerNodeContinuation | null {
  const continuation = asRecord(asRecord(output)[CONTINUATION_OUTPUT_KEY])
  if (
    continuation.version !== WORKPLANNER_CONTINUATION_VERSION ||
    typeof continuation.token !== 'string' ||
    continuation.token.length === 0 ||
    continuation.token.length > 512 ||
    typeof continuation.resume_at !== 'string' ||
    Number.isNaN(new Date(continuation.resume_at).getTime())
  ) {
    return null
  }
  return {
    version: WORKPLANNER_CONTINUATION_VERSION,
    token: continuation.token,
    resume_at: new Date(continuation.resume_at).toISOString(),
    ...(continuation.safe_state && typeof continuation.safe_state === 'object'
      ? { safe_state: asRecord(continuation.safe_state) }
      : {}),
  }
}

export function raceWithAbortSignal<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(signal.reason)
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason)
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort))
  })
}

export function dispatchWorkPlannerNodeExecution(
  executor: WorkPlannerNodeExecutor,
  context: WorkPlannerNodeExecutionContext
): Promise<WorkPlannerNodeExecutionResult> {
  if (!context.continuation) return executor.execute(context)
  if (!executor.resume) {
    throw new WorkPlannerError(
      'NODE_CONTINUATION_UNSUPPORTED',
      `Executor for ${context.nodeType} does not implement continuation resume.`
    )
  }
  return executor.resume(context, context.continuation)
}

export function resolveWorkPlannerNodeExecutor(
  executors: readonly WorkPlannerNodeExecutor[],
  nodeType: WorkPlannerNodePlan['node_type'],
  input: Readonly<Record<string, unknown>>
): WorkPlannerNodeExecutor | null {
  const matches = executors.filter((candidate) => candidate.supports(nodeType, input))
  if (matches.length > 1) {
    const operation = typeof input.operation === 'string' ? input.operation.slice(0, 128) : 'none'
    throw new WorkPlannerError(
      'NODE_EXECUTOR_AMBIGUOUS',
      `More than one WorkPlanner executor matched node type ${nodeType} and operation ${operation}.`
    )
  }
  return matches[0] ?? null
}

export function createDefaultWorkPlannerNodeExecutors(
  db: Kysely<Database> = getDatabase()
): WorkPlannerNodeExecutor[] {
  return [
    new EvidenceResearchWorkPlannerNodeExecutor(db),
    new AssetExtractionWorkPlannerNodeExecutor(db),
    new EmailRetrievalWorkPlannerNodeExecutor(new EmailRetrievalGatewayService(db)),
    new PreparedSourceChainWorkPlannerNodeExecutor(new PreparedSourceChainService(db)),
    new EvidenceSynthesisWorkPlannerNodeExecutor(
      new EvidenceSynthesizerService(),
      new SignatureStatusVerificationService(db)
    ),
    new EvidenceDossierWorkPlannerNodeExecutor(db),
    new ToolBrokerBriefSourceNodeExecutor(
      new WorkPlannerToolBrokerBriefEmailReader(new EmailRetrievalGatewayService(db)),
      new WorkPlannerToolBrokerBriefSemanticConnectorReader(new ToolBrokerService(db))
    ),
    new ToolBrokerBriefFinalPackNodeExecutor(),
    new YouTubeWorkPlannerExecutor(db),
  ]
}

export function resolveDependencyBlockedNodeKeys(
  nodes: Array<
    Pick<WorkPlannerNodeRow, 'node_key' | 'status' | 'required' | 'depends_on_json' | 'error_json'>
  >
): Set<string> {
  const activeStatuses = new Set<WorkPlannerNodeStatus>([
    'queued',
    'retry_scheduled',
    'waiting_for_background',
    'waiting_for_user',
  ])
  const upstreamFailureKeys = new Set(
    nodes.filter((node) => node.status === 'failed' && node.required).map((node) => node.node_key)
  )
  const blockedKeys = new Set<string>()

  let changed = true
  while (changed) {
    changed = false
    for (const node of nodes) {
      const previouslySkippedByDependency =
        node.status === 'skipped' && asRecord(node.error_json).code === 'DEPENDENCY_FAILED'
      if (
        (!activeStatuses.has(nodeStatus(node.status)) && !previouslySkippedByDependency) ||
        blockedKeys.has(node.node_key)
      ) {
        continue
      }
      if (
        !asStringList(node.depends_on_json).some((dependency) =>
          upstreamFailureKeys.has(dependency)
        )
      ) {
        continue
      }
      blockedKeys.add(node.node_key)
      upstreamFailureKeys.add(node.node_key)
      changed = true
    }
  }

  return blockedKeys
}

export function resolveDependencyReopenedNodeKeys(
  nodes: Array<
    Pick<WorkPlannerNodeRow, 'node_key' | 'status' | 'required' | 'depends_on_json' | 'error_json'>
  >
): Set<string> {
  const stillBlocked = resolveDependencyBlockedNodeKeys(nodes)
  return new Set(
    nodes
      .filter(
        (node) =>
          node.status === 'skipped' &&
          asRecord(node.error_json).code === 'DEPENDENCY_FAILED' &&
          !stillBlocked.has(node.node_key)
      )
      .map((node) => node.node_key)
  )
}

function iso(value: Date | string | null | undefined): string | null {
  if (!value) return null
  const date = value instanceof Date ? value : new Date(value)
  return Number.isNaN(date.getTime()) ? null : date.toISOString()
}

/**
 * The persisted, retry-deciding shape of a node failure. A mail read refused for its mailbox scope
 * (no requesting user, or no mailbox of theirs left) fails the same way on every attempt, so it is
 * terminal rather than spending the node's retries.
 */
export function workPlannerNodeFailure(error: unknown): Record<string, unknown> {
  return safeError(
    error instanceof MailboxOwnerScopeError || error instanceof EmailMailboxScopeError
      ? new WorkPlannerError('MAILBOX_SCOPE_REFUSED', error.message, false)
      : error
  )
}

function isEvidenceEvaluationNode(node: Pick<WorkPlannerNodeRow, 'input_json'>): boolean {
  return asRecord(node.input_json).operation === 'evidence_research.evidence_evaluation'
}

/** One extra attempt only for this workload's node timeout; other policies are unchanged. */
export function shouldRetryNodeFailure(node: WorkPlannerNodeRow, failure: Record<string, unknown>): boolean {
  return failure.retryable === true && node.attempt < node.max_attempts &&
    (!isEvidenceEvaluationNode(node) || (failure.code === 'NODE_TIMEOUT' && node.attempt < 2))
}

function safeError(error: unknown): Record<string, unknown> {
  if (error instanceof WorkPlannerError) {
    return { code: error.code, message: error.message, retryable: error.retryable }
  }
  const source = error instanceof Error ? error : new Error(String(error))
  return {
    code: 'NODE_EXECUTION_FAILED',
    message: redactSensitiveErrorMessage(source),
    retryable: true,
  }
}

function boundedInt(value: number | undefined, fallback: number, min: number, max: number): number {
  const resolved = Number.isFinite(value) ? Math.floor(value as number) : fallback
  return Math.min(Math.max(resolved, min), max)
}

function nodeStatus(value: string): WorkPlannerNodeStatus {
  return value as WorkPlannerNodeStatus
}

function runStatus(value: string): WorkPlannerRunStatus {
  return value as WorkPlannerRunStatus
}

export function assertSafeWorkPlannerPersistedValue(
  value: unknown,
  path = 'payload',
  depth = 0
): void {
  if (depth > 12) {
    throw new WorkPlannerError(
      'PERSISTED_PAYLOAD_UNSAFE',
      'Planner payload exceeds safe nesting depth.'
    )
  }
  if (Array.isArray(value)) {
    value.forEach((item, index) =>
      assertSafeWorkPlannerPersistedValue(item, `${path}[${index}]`, depth + 1)
    )
    return
  }
  if (!value || typeof value !== 'object') return
  for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
    const isExplicitSafePolicyFlag =
      SAFE_PERSISTED_BOOLEAN_POLICY_KEYS.has(key) && typeof child === 'boolean'
    if (FORBIDDEN_PERSISTED_KEY.test(key) && !isExplicitSafePolicyFlag) {
      throw new WorkPlannerError(
        'PERSISTED_PAYLOAD_UNSAFE',
        `Planner payload contains a forbidden persisted field at ${path}.${key}.`
      )
    }
    assertSafeWorkPlannerPersistedValue(child, `${path}.${key}`, depth + 1)
  }
}

export function validateWorkPlannerPlan(plan: WorkPlannerPlan): WorkPlannerPlan {
  if (
    plan.version !== WORKPLANNER_PLAN_VERSION_V1 &&
    plan.version !== WORKPLANNER_PLAN_VERSION_V2
  ) {
    throw new WorkPlannerError('PLAN_INVALID', 'Unsupported WorkPlanner plan version.')
  }
  if (!plan.capability_id.trim() || !plan.capability_version.trim()) {
    throw new WorkPlannerError(
      'PLAN_INVALID',
      'A WorkPlanner plan requires a capability id and version.'
    )
  }
  if (!Array.isArray(plan.nodes) || plan.nodes.length === 0 || plan.nodes.length > 32) {
    throw new WorkPlannerError(
      'PLAN_INVALID',
      'A WorkPlanner plan must contain between one and 32 nodes.'
    )
  }

  const nodeKeys = new Set<string>()
  for (const node of plan.nodes) {
    if (!/^[a-z][a-z0-9._-]{0,95}$/.test(node.node_key)) {
      throw new WorkPlannerError('PLAN_INVALID', `Invalid WorkPlanner node key: ${node.node_key}`)
    }
    if (nodeKeys.has(node.node_key)) {
      throw new WorkPlannerError('PLAN_INVALID', `Duplicate WorkPlanner node key: ${node.node_key}`)
    }
    nodeKeys.add(node.node_key)
    if (!ALLOWED_NODE_TYPES.has(node.node_type)) {
      throw new WorkPlannerError(
        'PLAN_INVALID',
        `Unsupported WorkPlanner node type: ${node.node_type}`
      )
    }
    if (
      plan.version === WORKPLANNER_PLAN_VERSION_V2 &&
      !ALLOWED_EXECUTION_POOLS.has(node.execution_pool as WorkPlannerExecutionPool)
    ) {
      throw new WorkPlannerError(
        'PLAN_INVALID',
        `WorkPlanner v2 node ${node.node_key} requires a valid execution pool.`
      )
    }
    if (
      plan.version === WORKPLANNER_PLAN_VERSION_V1 &&
      (node as WorkPlannerNodePlan & { execution_pool?: unknown }).execution_pool !== undefined
    ) {
      throw new WorkPlannerError(
        'PLAN_INVALID',
        `WorkPlanner v1 node ${node.node_key} cannot declare a v2 execution pool.`
      )
    }
    if (!node.input || Array.isArray(node.input) || typeof node.input !== 'object') {
      throw new WorkPlannerError(
        'PLAN_INVALID',
        `WorkPlanner node ${node.node_key} requires an object input.`
      )
    }
    if (node.timeout_ms !== undefined && (node.timeout_ms < 100 || node.timeout_ms > 10_800_000)) {
      throw new WorkPlannerError(
        'PLAN_INVALID',
        `WorkPlanner node ${node.node_key} has an invalid timeout.`
      )
    }
    if (node.max_attempts !== undefined && (node.max_attempts < 1 || node.max_attempts > 8)) {
      throw new WorkPlannerError(
        'PLAN_INVALID',
        `WorkPlanner node ${node.node_key} has an invalid retry limit.`
      )
    }
    assertSafeWorkPlannerPersistedValue(node.input, `plan.nodes.${node.node_key}.input`)
  }

  for (const node of plan.nodes) {
    const dependencies = [...new Set(node.depends_on ?? [])]
    if (dependencies.includes(node.node_key)) {
      throw new WorkPlannerError(
        'PLAN_INVALID',
        `WorkPlanner node ${node.node_key} cannot depend on itself.`
      )
    }
    for (const dependency of dependencies) {
      if (!nodeKeys.has(dependency)) {
        throw new WorkPlannerError(
          'PLAN_INVALID',
          `WorkPlanner node ${node.node_key} depends on unknown node ${dependency}.`
        )
      }
    }
  }

  const visiting = new Set<string>()
  const visited = new Set<string>()
  const byKey = new Map(plan.nodes.map((node) => [node.node_key, node]))
  const visit = (key: string) => {
    if (visited.has(key)) return
    if (visiting.has(key)) {
      throw new WorkPlannerError('PLAN_INVALID', 'WorkPlanner plan contains a dependency cycle.')
    }
    visiting.add(key)
    for (const dependency of byKey.get(key)?.depends_on ?? []) visit(dependency)
    visiting.delete(key)
    visited.add(key)
  }
  plan.nodes.forEach((node) => visit(node.node_key))
  const metadata = asRecord(plan.metadata)
  if (plan.version === WORKPLANNER_PLAN_VERSION_V2) {
    if (
      plan.operation_deadline_at !== null &&
      (typeof plan.operation_deadline_at !== 'string' ||
        Number.isNaN(new Date(plan.operation_deadline_at).getTime()))
    ) {
      throw new WorkPlannerError(
        'PLAN_INVALID',
        'WorkPlanner v2 operation_deadline_at must be an ISO timestamp or null.'
      )
    }
    if (metadata.run_timeout_ms !== undefined || metadata.deadline_at !== undefined) {
      throw new WorkPlannerError(
        'PLAN_INVALID',
        'WorkPlanner v2 operation deadlines belong in operation_deadline_at, not metadata.'
      )
    }
  }
  if (
    plan.version === WORKPLANNER_PLAN_VERSION_V1 &&
    metadata.run_timeout_ms !== undefined &&
    (typeof metadata.run_timeout_ms !== 'number' ||
      !Number.isFinite(metadata.run_timeout_ms) ||
      metadata.run_timeout_ms < 1_000 ||
      metadata.run_timeout_ms > 86_400_000)
  ) {
    throw new WorkPlannerError('PLAN_INVALID', 'WorkPlanner run timeout must be 1s to 24h.')
  }
  if (
    plan.version === WORKPLANNER_PLAN_VERSION_V1 &&
    metadata.deadline_at !== undefined &&
    (typeof metadata.deadline_at !== 'string' ||
      Number.isNaN(new Date(metadata.deadline_at).getTime()))
  ) {
    throw new WorkPlannerError('PLAN_INVALID', 'WorkPlanner deadline_at must be an ISO timestamp.')
  }
  assertSafeWorkPlannerPersistedValue(plan.metadata ?? {}, 'plan.metadata')
  return plan
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`
  if (!value || typeof value !== 'object') return JSON.stringify(value) ?? 'null'
  return `{${Object.entries(value as Record<string, unknown>)
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([key, child]) => `${JSON.stringify(key)}:${canonicalJson(child)}`)
    .join(',')}}`
}

function validateDynamicChildren(children: WorkPlannerDynamicChildNodePlan[]) {
  validateWorkPlannerPlan({
    version: WORKPLANNER_PLAN_VERSION_V2,
    capability_id: 'workplanner.dynamic-expansion',
    capability_version: 'v2',
    budget_profile: 'background_exhaustive',
    operation_deadline_at: null,
    nodes: children.map((node) => ({ ...node, depends_on: [] })),
  })
  const expansionKeys = new Set<string>()
  for (const child of children) {
    if (!/^[a-zA-Z0-9._:/-]{1,256}$/.test(child.expansion_key)) {
      throw new WorkPlannerError(
        'PLAN_INVALID',
        `Invalid WorkPlanner expansion key: ${child.expansion_key}`
      )
    }
    if (expansionKeys.has(child.expansion_key)) {
      throw new WorkPlannerError(
        'PLAN_INVALID',
        `Duplicate WorkPlanner expansion key: ${child.expansion_key}`
      )
    }
    expansionKeys.add(child.expansion_key)
  }
}

export function assertAcyclicExpandedGraph(
  existing: Array<{ node_key: string; depends_on_json: unknown }>,
  children: WorkPlannerDynamicChildNodePlan[]
) {
  const dependencies = new Map(
    existing.map((node) => [node.node_key, asStringList(node.depends_on_json)])
  )
  children.forEach((node) => dependencies.set(node.node_key, [...new Set(node.depends_on ?? [])]))
  for (const [nodeKey, nodeDependencies] of dependencies) {
    for (const dependency of nodeDependencies) {
      if (!dependencies.has(dependency)) {
        throw new WorkPlannerError(
          'PLAN_INVALID',
          `WorkPlanner node ${nodeKey} depends on unknown node ${dependency}.`
        )
      }
    }
  }
  const visiting = new Set<string>()
  const visited = new Set<string>()
  const visit = (nodeKey: string) => {
    if (visited.has(nodeKey)) return
    if (visiting.has(nodeKey)) {
      throw new WorkPlannerError('PLAN_INVALID', 'Expanded WorkPlanner graph contains a cycle.')
    }
    visiting.add(nodeKey)
    for (const dependency of dependencies.get(nodeKey) ?? []) visit(dependency)
    visiting.delete(nodeKey)
    visited.add(nodeKey)
  }
  dependencies.forEach((_value, nodeKey) => visit(nodeKey))
}

export function mergeWorkPlannerBarrierDependencies(input: {
  barrierNodeKey: string
  existingDependencies: readonly string[]
  childNodeKeys: readonly string[]
}): string[] {
  const keys = [...input.existingDependencies, ...input.childNodeKeys]
  for (const key of keys) {
    if (!/^[a-zA-Z0-9._:/-]{1,256}$/.test(key) || key === input.barrierNodeKey) {
      throw new WorkPlannerError('PLAN_INVALID', 'WorkPlanner dependency barrier key is invalid.')
    }
  }
  return [...new Set(keys)]
}

export function workPlannerNodeScopeRevision(input: unknown): number {
  const value = asRecord(input).scope_revision
  if (value === undefined) return 0
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw new WorkPlannerError('PLAN_INVALID', 'Evidence Research scope revision is invalid.')
  }
  return value
}

type EvidenceResearchReportSchedulingNode = Pick<
  WorkPlannerNodeRow, 'id' | 'node_key' | 'status' | 'input_json' | 'output_json'
>

/** Report delivery is independent of the still-expanding discovery barrier. */
export function dueEvidenceResearchReportNode(input: {
  run: Pick<WorkPlannerRunRow, 'capability_id' | 'status' | 'created_at' | 'cancel_requested_at'>
  nodes: readonly EvidenceResearchReportSchedulingNode[]
  now: Date
}): { parentNodeId: string; plan: WorkPlannerNodePlanV2 } | null {
  if (
    input.run.capability_id !== 'workspace.evidence-research' ||
    input.run.cancel_requested_at ||
    input.run.status === 'cancel_requested' ||
    input.run.status === 'waiting_for_user' ||
    TERMINAL_RUN_STATUSES.has(runStatus(input.run.status))
  ) return null
  const createdAtMs = new Date(input.run.created_at).getTime()
  if (!Number.isFinite(createdAtMs)) return null
  // Reserve the existing synthesis timeout for the model and independent review;
  // the 15/60-minute limits refer to delivery, not to starting the model call.
  const synthesisBudgetMs = 180_000
  const elapsedMs = input.now.getTime() - createdAtMs
  const kind = elapsedMs >= 60 * 60_000 - synthesisBudgetMs ? 'closing'
    : elapsedMs >= 15 * 60_000 - synthesisBudgetMs ? 'interim' : null
  if (!kind) return null
  const normalization = input.nodes.find(node => node.node_key === 'request_normalization')
  const partition = input.nodes.find(node => node.node_key === 'source_partition')
  if (!normalization || normalization.status !== 'completed' || !partition) return null
  const scopeRevision = workPlannerNodeScopeRevision(normalization.input_json)
  if (workPlannerNodeScopeRevision(partition.input_json) !== scopeRevision) return null
  const finalPack = input.nodes.find(node => node.node_key === 'final_pack')
  if (finalPack && (finalPack.status === 'running' || finalPack.status === 'completed')) return null
  const nodeKey = `research_report_${kind}_r${scopeRevision}`
  if (input.nodes.some(node => node.node_key === nodeKey)) return null
  const partitionInput = asRecord(partition.input_json)
  const normalizedRequest = asRecord(asRecord(partition.output_json).planned_request)
  const normalizationRequest = asRecord(asRecord(normalization.output_json).request)
  const request = Object.keys(normalizedRequest).length > 0 ? normalizedRequest : normalizationRequest
  if (Object.keys(request).length === 0) return null
  const reportRevision = scopeRevision * 3 + (kind === 'interim' ? 1 : 2)
  if (!Number.isSafeInteger(reportRevision)) {
    throw new WorkPlannerError('PLAN_INVALID', 'Evidence Research report revision is invalid.')
  }
  return {
    parentNodeId: partition.id,
    plan: {
      node_key: nodeKey,
      node_type: 'answer_synthesis',
      execution_pool: 'model',
      depends_on: [],
      input: {
        ...partitionInput,
        request,
        operation: 'evidence_research.report_snapshot',
        scope_revision: scopeRevision,
        report_kind: kind,
        report_revision: reportRevision,
        report_deadline_at: new Date(createdAtMs + (kind === 'interim' ? 15 : 60) * 60_000).toISOString(),
      },
      required: false,
      priority: 950,
      cost_class: 'medium',
      latency_class: 'fast',
      parallelizable: true,
      timeout_ms: synthesisBudgetMs,
      max_attempts: 1,
    },
  }
}

function safeWorkPlannerLeaseGeneration(value: unknown): number | null {
  if (typeof value === 'number') return Number.isSafeInteger(value) && value >= 0 ? value : null
  const decimal = typeof value === 'bigint' ? value.toString() : value
  if (typeof decimal !== 'string' || !/^(0|[1-9][0-9]*)$/.test(decimal)) return null
  try {
    const exact = BigInt(decimal)
    if (exact > BigInt(Number.MAX_SAFE_INTEGER)) return null
    const projected = Number(exact)
    return Number.isSafeInteger(projected) && BigInt(projected) === exact ? projected : null
  } catch {
    return null
  }
}

export interface WorkPlannerInputNodeBinding {
  nodeId: string
  leaseGeneration: number
  scopeRevision: number
}

export function workPlannerInputNodeBindings(
  nodes: readonly WorkPlannerNodeRow[],
  scopeRevision: number
): WorkPlannerInputNodeBinding[] {
  if (!Number.isSafeInteger(scopeRevision) || scopeRevision < 0) return []
  return workPlannerNodesForCurrentEvidenceScope([...nodes])
    .filter(
      (node) =>
        node.status === 'waiting_for_user' &&
        workPlannerNodeScopeRevision(node.input_json) === scopeRevision
    )
    .map((node) => {
      const leaseGeneration = safeWorkPlannerLeaseGeneration(node.lease_generation)
      if (leaseGeneration === null) {
        throw new WorkPlannerError('PLAN_INVALID', 'An Evidence Research input lease is invalid.')
      }
      return { nodeId: node.id, leaseGeneration, scopeRevision }
    })
}

export function isWorkPlannerNodeInScopeRevision(
  node: { parent_node_id?: string | null; input_json?: unknown },
  revision: number
): boolean {
  return !node.parent_node_id || workPlannerNodeScopeRevision(node.input_json) === revision
}

export function workPlannerBarrierDependenciesForScopeRevision(input: {
  dependencies: readonly string[]
  nodes: readonly { node_key: string; parent_node_id?: string | null; input_json?: unknown }[]
  revision: number
}): string[] {
  const byKey = new Map(input.nodes.map((node) => [node.node_key, node]))
  return input.dependencies.filter((key) => {
    const node = byKey.get(key)
    return !node || isWorkPlannerNodeInScopeRevision(node, input.revision)
  })
}

function workPlannerNodesForCurrentEvidenceScope<
  T extends {
    node_key: string
    parent_node_id?: string | null
    input_json?: unknown
  },
>(nodes: T[]): T[] {
  const normalization = nodes.find((node) => node.node_key === 'request_normalization')
  if (!normalization) return nodes
  const revision = workPlannerNodeScopeRevision(normalization.input_json)
  return nodes.filter((node) => isWorkPlannerNodeInScopeRevision(node, revision))
}

export function workPlannerDependenciesSatisfied(
  dependencies: readonly string[],
  completedNodeKeys: ReadonlySet<string>
): boolean {
  return dependencies.every((dependency) => completedNodeKeys.has(dependency))
}

export function terminalWorkPlannerCoverageJson(input: {
  completedNodeCount: number
  failedNodeCount: number
  coverageGaps: string[]
}) {
  return sql`
    jsonb_build_object(
      'completed_nodes', ${input.completedNodeCount}::integer,
      'failed_nodes', ${input.failedNodeCount}::integer,
      'coverage_gaps', ${JSON.stringify(input.coverageGaps)}::jsonb
    )
    ||
    CASE
      WHEN coverage_json ? 'execution_policy'
        THEN jsonb_build_object('execution_policy', coverage_json -> 'execution_policy')
      ELSE '{}'::jsonb
    END
  `
}

/**
 * Carries one planner-side progress stamp through to the owning broker run.
 *
 * `workplanner_run.parent_broker_run_id` is nullable, so the subquery yields
 * NULL for a planner run with no broker owner and the statement matches
 * nothing -- the no-owner case needs no branch. `completed_at is null` keeps a
 * finished broker run finished; moving its progress clock would make a done row
 * read as live.
 */
export async function stampWorkPlannerOwningBrokerRunProgress(
  database: Kysely<Database> | any,
  input: { tenantId: string; runId: string; at: Date }
): Promise<void> {
  await (database as any)
    .updateTable('tool_broker_run')
    .set({ semantic_progress_at: input.at })
    .where('tenant_id', '=', input.tenantId)
    .where('completed_at', 'is', null)
    .where('id', '=', (eb: any) =>
      eb
        .selectFrom('workplanner_run')
        .select('parent_broker_run_id')
        .where('tenant_id', '=', input.tenantId)
        .where('id', '=', input.runId)
    )
    .execute()
}

export function overlayWorkPlannerExecutionPolicy(input: {
  capabilityId: string
  nodeInput: Record<string, unknown>
  runCoverage: unknown
}): Record<string, unknown> {
  if (input.capabilityId !== 'workspace.evidence-research') return input.nodeInput
  const executionPolicy = asRecord(asRecord(input.runCoverage).execution_policy)
  const effectiveCoverageGoal = executionPolicy.effective_coverage_goal
  const overlay: Record<string, unknown> = {}
  if (
    effectiveCoverageGoal === 'targeted' ||
    effectiveCoverageGoal === 'sufficient' ||
    effectiveCoverageGoal === 'exhaustive'
  ) {
    overlay.coverage_goal = effectiveCoverageGoal
  }
  // Carries an R1 refusal forward to the nodes that still run after it, so the
  // final pack can disclose the cap instead of presenting a capped search as a
  // complete one.
  if (executionPolicy.fanout_budget_exhausted === true) {
    overlay.fanout_budget_exhausted = true
    if (typeof executionPolicy.fanout_budget_disclosure === 'string') {
      overlay.fanout_budget_disclosure = executionPolicy.fanout_budget_disclosure
    }
  }
  return Object.keys(overlay).length > 0 ? { ...input.nodeInput, ...overlay } : input.nodeInput
}

export function matchesWorkPlannerExpansionIdentity(
  existing: Pick<
    WorkPlannerNodeRow,
    | 'parent_node_id'
    | 'expansion_key'
    | 'node_type'
    | 'execution_pool'
    | 'required'
    | 'priority'
    | 'cost_class'
    | 'latency_class'
    | 'parallelizable'
    | 'timeout_ms'
    | 'max_attempts'
    | 'depends_on_json'
    | 'input_json'
  >,
  parentNodeId: string,
  child: WorkPlannerDynamicChildNodePlan
): boolean {
  const canonicalExpansionInput = (value: unknown) => {
    const input = asRecord(value)
    if (input.operation !== 'evidence_research.frontier_expansion') return input
    return {
      ...input,
      frontier_terms: Array.isArray(input.frontier_terms)
        ? input.frontier_terms.map((candidate) => {
            const term = asRecord(candidate)
            return {
              value: term.value,
              kind: term.kind,
              reason: term.reason,
              fingerprint: term.fingerprint,
              state: term.state,
            }
          })
        : [],
    }
  }
  return (
    existing.parent_node_id === parentNodeId &&
    existing.expansion_key === child.expansion_key &&
    existing.node_type === child.node_type &&
    existing.execution_pool === child.execution_pool &&
    existing.required === (child.required ?? true) &&
    existing.priority === boundedInt(child.priority, 100, 0, 1000) &&
    existing.cost_class === (child.cost_class ?? 'low') &&
    existing.latency_class === (child.latency_class ?? 'fast') &&
    existing.parallelizable === (child.parallelizable ?? true) &&
    existing.timeout_ms === boundedInt(child.timeout_ms, 10_000, 100, 10_800_000) &&
    existing.max_attempts === boundedInt(child.max_attempts, 3, 1, 8) &&
    canonicalJson(asStringList(existing.depends_on_json)) ===
      canonicalJson([...new Set(child.depends_on ?? [])]) &&
    canonicalJson(canonicalExpansionInput(existing.input_json)) ===
      canonicalJson(canonicalExpansionInput(child.input))
  )
}

function frontierFingerprints(input: unknown): string[] {
  const value = asRecord(input)
  if (value.operation !== 'evidence_research.frontier_expansion') return []
  return Array.isArray(value.frontier_terms)
    ? value.frontier_terms.flatMap((candidate) => {
        const fingerprint = asRecord(candidate).fingerprint
        return typeof fingerprint === 'string' && fingerprint.trim() ? [fingerprint.trim()] : []
      })
    : []
}

export function claimWorkPlannerEvidenceFrontier(
  child: WorkPlannerDynamicChildNodePlan,
  claimedFingerprints: Set<string>
): WorkPlannerDynamicChildNodePlan | null {
  if (asRecord(child.input).operation !== 'evidence_research.frontier_expansion') return child
  const terms = Array.isArray(child.input.frontier_terms)
    ? child.input.frontier_terms.filter((candidate) => {
        const fingerprint = asRecord(candidate).fingerprint
        return (
          typeof fingerprint === 'string' &&
          fingerprint.trim().length > 0 &&
          !claimedFingerprints.has(fingerprint.trim())
        )
      })
    : []
  if (terms.length === 0) return null
  for (const fingerprint of terms.flatMap((term) =>
    frontierFingerprints({
      operation: 'evidence_research.frontier_expansion',
      frontier_terms: [term],
    })
  )) {
    claimedFingerprints.add(fingerprint)
  }
  const identity = createHash('sha256')
    .update(
      terms
        .map((term) => String(asRecord(term).fingerprint))
        .sort()
        .join('\0')
    )
    .digest('hex')
    .slice(0, 16)
  return {
    ...child,
    expansion_key: `frontier/${identity}`,
    node_key: `evidence_frontier_${identity}`,
    input: { ...child.input, frontier_terms: terms },
  }
}

const MAX_RETRIEVAL_COVERAGE_GAP_CODES = 16

/**
 * Stable gap codes a retrieval node's gateway coverage carries (`output_json.coverage.gaps`, the
 * executor's copy of `fusion.coverage`), as `retrieval.<branch>.<code>` strings. This is how a
 * branch-level gap — a partial sparse read, an unreadable Atomic Unit representation store —
 * reaches the run's `coverage_json.coverage_gaps` and, from there, the chat projection that
 * renders the run's gaps. A gap only a node stores is a gap nobody sees.
 */
export function retrievalCoverageGapCodes(
  nodes: ReadonlyArray<Pick<WorkPlannerNodeRow, 'output_json'>>
): string[] {
  const codes = new Set<string>()
  for (const node of nodes) {
    const gaps = asRecord(asRecord(node.output_json).coverage).gaps
    if (!Array.isArray(gaps)) continue
    for (const gap of gaps) {
      const record = asRecord(gap)
      if (typeof record.code !== 'string' || !record.code) continue
      const branch = typeof record.branch === 'string' && record.branch ? record.branch : 'fusion'
      codes.add(`retrieval.${branch}.${record.code}`)
    }
  }
  return [...codes].sort().slice(0, MAX_RETRIEVAL_COVERAGE_GAP_CODES)
}

export function buildWorkPlannerPartialResult(
  nodes: Array<
    Pick<WorkPlannerNodeRow, 'node_key' | 'status' | 'required' | 'output_json' | 'error_json'> &
      Partial<Pick<WorkPlannerNodeRow, 'parent_node_id' | 'input_json'>>
  >,
  status: WorkPlannerPartialResult['status']
): WorkPlannerPartialResult {
  const currentNodes = workPlannerNodesForCurrentEvidenceScope(nodes)
  const completed = currentNodes.filter((node) => node.status === 'completed')
  const failed = currentNodes.filter((node) => node.status === 'failed')
  const running = currentNodes.filter(
    (node) => node.status === 'running' || node.status === 'dispatched'
  )
  const queued = currentNodes.filter(
    (node) => node.status === 'queued' || node.status === 'retry_scheduled'
  )
  const usableEvidence = completed.map((node) => {
    const output = asRecord(node.output_json)
    return {
      node_key: node.node_key,
      refs: [...new Set(EVIDENCE_REF_KEYS.flatMap((key) => asStringList(output[key])))],
    }
  })
  const coverageGaps = [
    ...failed.map((node) => `Node ${node.node_key} failed.`),
    ...currentNodes
      .filter(
        (node) =>
          node.status === 'skipped' && asRecord(node.error_json).code !== 'RUN_DEADLINE_EXCEEDED'
      )
      .map((node) => `Node ${node.node_key} was skipped because a dependency did not complete.`),
    ...currentNodes
      .filter((node) => node.status === 'waiting_for_user')
      .map((node) => `Node ${node.node_key} needs input before it can continue.`),
    ...currentNodes
      .filter((node) => node.status === 'waiting_for_background')
      .map((node) => `Node ${node.node_key} is waiting for background work.`),
    ...currentNodes
      .filter(
        (node) =>
          node.status === 'skipped' && asRecord(node.error_json).code === 'RUN_DEADLINE_EXCEEDED'
      )
      .map((node) => `Node ${node.node_key} did not complete before the run deadline.`),
    ...retrievalCoverageGapCodes(currentNodes),
  ]

  return {
    schema: WORKPLANNER_RESULT_VERSION,
    status,
    completed_nodes: completed.map((node) => node.node_key),
    failed_nodes: failed.map((node) => ({
      node_key: node.node_key,
      required: node.required,
      error_code: String(asRecord(node.error_json).code ?? 'NODE_EXECUTION_FAILED'),
    })),
    running_nodes: running.map((node) => node.node_key),
    queued_nodes: queued.map((node) => node.node_key),
    usable_evidence: usableEvidence,
    coverage_gaps: coverageGaps,
    recommended_next_actions:
      status === 'waiting_for_user'
        ? ['Provide the requested clarification and resume this WorkPlanner run.']
        : status === 'waiting_for_background'
          ? ['Keep the run active while background work completes.']
          : status === 'timed_out'
            ? ['Review the partial evidence and coverage gaps before making a claim.']
            : failed.length > 0
              ? ['Inspect the failed node and its coverage gap before making a final claim.']
              : [],
  }
}

// Bound each database fetch, not the complete result. A PostgreSQL cursor keeps
// one statement snapshot and avoids rescanning the graph for every page.
async function readWorkPlannerNodePages<Row>(
  transaction: Transaction<Database>,
  query: SelectQueryBuilder<any, any, Row>
): Promise<Row[]> {
  await sql`declare workplanner_node_read no scroll cursor for ${query}`.execute(transaction)
  const rows: Row[] = []
  while (true) {
    const page = await sql<Row>`fetch forward 50 from workplanner_node_read`.execute(transaction)
    rows.push(...page.rows)
    if (page.rows.length < 50) break
  }
  await sql`close workplanner_node_read`.execute(transaction)
  return rows
}

const SNAPSHOT_NODE_COLUMNS = [
  'id', 'parent_node_id', 'expansion_key', 'node_key', 'node_type', 'execution_pool',
  'input_json', 'status', 'required', 'priority', 'attempt', 'max_attempts',
  'depends_on_json', 'checkpoint_json', 'metrics_json', 'progress_fingerprint',
  'consecutive_no_progress_slices', 'dispatched_at', 'started_at', 'finished_at', 'error_json',
] as const

type SnapshotNodeRow = Pick<WorkPlannerNodeRow, typeof SNAPSHOT_NODE_COLUMNS[number]>

function snapshotNode(row: SnapshotNodeRow): WorkPlannerNodeSnapshot {
  return {
    id: row.id,
    parent_node_id: row.parent_node_id ?? null,
    expansion_key: row.expansion_key ?? null,
    node_key: row.node_key,
    node_type: row.node_type as WorkPlannerNodePlan['node_type'],
    execution_pool: (row.execution_pool ?? 'coordinator') as WorkPlannerExecutionPool,
    timeout_policy: isLongRunningResearchNode(row) ? 'inactivity' : 'wall_clock',
    status: nodeStatus(row.status),
    required: row.required,
    priority: row.priority,
    attempt: row.attempt,
    max_attempts: row.max_attempts,
    depends_on: asStringList(row.depends_on_json),
    checkpoint: asRecord(row.checkpoint_json),
    metrics: asRecord(row.metrics_json),
    progress_fingerprint: row.progress_fingerprint ?? null,
    consecutive_no_progress_slices: row.consecutive_no_progress_slices ?? 0,
    dispatched_at: iso(row.dispatched_at),
    started_at: iso(row.started_at),
    finished_at: iso(row.finished_at),
    error: row.error_json ?? null,
  }
}

function snapshotEvent(row: WorkPlannerEventRow) {
  return {
    id: row.id,
    sequence: String(row.sequence),
    node_id: row.node_id,
    category: row.category,
    event_type: row.event_type,
    status: row.status,
    detail: row.safe_detail_json ?? {},
    coverage: row.coverage_json ?? {},
    created_at: iso(row.created_at) ?? new Date().toISOString(),
  }
}

function snapshotRun(
  run: WorkPlannerRunRow,
  nodes?: SnapshotNodeRow[],
  events?: WorkPlannerEventRow[]
): WorkPlannerRunSnapshot {
  const metrics = run.metrics_json ?? {}
  const operationDeadline =
    run.operation_deadline_at ??
    (run.plan_version === WORKPLANNER_PLAN_VERSION_V1 && typeof metrics.deadline_at === 'string'
      ? metrics.deadline_at
      : null)
  return {
    id: run.id,
    trace_id: run.trace_id,
    parent_broker_run_id: run.parent_broker_run_id,
    capability_id: run.capability_id,
    capability_version: run.capability_version,
    plan_version: run.plan_version,
    budget_profile: run.budget_profile as WorkPlannerBudgetProfile,
    status: runStatus(run.status),
    status_message: run.status_message,
    coverage: run.coverage_json ?? {},
    metrics,
    deadline_at: iso(operationDeadline),
    operation_deadline_at: iso(operationDeadline),
    ingress_environment: run.ingress_environment ?? null,
    ingress_release_sha: run.ingress_release_sha ?? null,
    last_worker_environment: run.last_worker_environment ?? null,
    last_worker_release_sha: run.last_worker_release_sha ?? null,
    last_checkpoint_at: iso(run.last_checkpoint_at),
    semantic_progress_at: iso(run.semantic_progress_at),
    cancel_requested_at: iso(run.cancel_requested_at),
    started_at: iso(run.started_at),
    completed_at: iso(run.completed_at),
    created_at: iso(run.created_at) ?? new Date().toISOString(),
    updated_at: iso(run.updated_at) ?? new Date().toISOString(),
    ...(nodes ? { nodes: nodes.map(snapshotNode) } : {}),
    ...(events ? { events: events.map(snapshotEvent) } : {}),
  }
}

export class WorkPlannerService {
  private readonly executors: WorkPlannerNodeExecutor[]
  private readonly activeNodeControllers = new Map<string, Map<string, AbortController>>()
  private specializedDispatchPort: WorkPlannerDispatchPort | null

  constructor(
    private readonly db: Kysely<Database> = getDatabase(),
    executors: WorkPlannerNodeExecutor[] = createDefaultWorkPlannerNodeExecutors(db),
    specializedDispatchPort: WorkPlannerDispatchPort | null = null
  ) {
    this.executors = executors
    this.specializedDispatchPort = specializedDispatchPort
  }

  configureSpecializedDispatch(port: WorkPlannerDispatchPort | null): void {
    this.specializedDispatchPort = port
  }

  async createRun(input: CreateWorkPlannerRunInput): Promise<WorkPlannerRunSnapshot> {
    const plan = validateWorkPlannerPlan(input.plan)
    const operationDeadline = resolveWorkPlannerOperationDeadline(plan)
    const initialCoverageGoal =
      plan.capability_id === 'workspace.evidence-research'
        ? asRecord(plan.metadata).coverage_goal
        : null
    const initialCoverage =
      initialCoverageGoal === 'targeted' ||
      initialCoverageGoal === 'sufficient' ||
      initialCoverageGoal === 'exhaustive'
        ? {
            execution_policy: {
              effective_coverage_goal: initialCoverageGoal,
              effective_budget_profile: plan.budget_profile,
              effective_operation_deadline_at: operationDeadline?.toISOString() ?? null,
            },
          }
        : {}
    const runId = await (this.db as any).transaction().execute(async (transaction: any) => {
      const inserted = await transaction
        .insertInto('workplanner_run')
        .values({
          tenant_id: input.tenantId,
          requested_by: input.requestedBy ?? null,
          parent_broker_run_id: input.parentBrokerRunId ?? null,
          idempotency_key: input.idempotencyKey,
          capability_id: plan.capability_id,
          capability_version: plan.capability_version,
          plan_version: plan.version,
          budget_profile: plan.budget_profile,
          status: 'queued',
          status_message: 'Work is queued.',
          plan_json: jsonb(plan),
          coverage_json: jsonb(initialCoverage),
          metrics_json: jsonb({
            node_count: plan.nodes.length,
            ...(operationDeadline ? { deadline_at: operationDeadline.toISOString() } : {}),
          }),
          ingress_environment: input.ingressEnvironment ?? null,
          ingress_release_sha: input.ingressReleaseSha ?? null,
          operation_deadline_at: operationDeadline,
        })
        .onConflict((conflict: any) =>
          conflict.columns(['tenant_id', 'idempotency_key']).doNothing()
        )
        .returningAll()
        .executeTakeFirst()
      const run =
        inserted ??
        (await transaction
          .selectFrom('workplanner_run')
          .selectAll()
          .where('tenant_id', '=', input.tenantId)
          .where('idempotency_key', '=', input.idempotencyKey)
          .forUpdate()
          .executeTakeFirst())
      if (!run) {
        throw new WorkPlannerError('RUN_NOT_FOUND', 'The idempotent WorkPlanner run was not found.')
      }
      if (
        run.requested_by !== (input.requestedBy ?? null) ||
        run.parent_broker_run_id !== (input.parentBrokerRunId ?? null) ||
        run.capability_id !== plan.capability_id ||
        run.capability_version !== plan.capability_version ||
        run.plan_version !== plan.version ||
        !plannerValuesEqual(run.plan_json, plan)
      ) {
        throw new WorkPlannerError(
          'PLAN_INVALID',
          'The WorkPlanner idempotency key conflicts with a different causal plan.'
        )
      }

      for (const node of plan.nodes) {
        await transaction
          .insertInto('workplanner_node')
          .values({
            tenant_id: input.tenantId,
            run_id: run.id,
            parent_node_id: null,
            expansion_key: null,
            node_key: node.node_key,
            node_type: node.node_type,
            execution_pool: node.execution_pool ?? 'coordinator',
            depends_on_json: jsonb([...new Set(node.depends_on ?? [])]),
            input_json: jsonb(node.input),
            status: 'queued',
            required: node.required ?? true,
            priority: boundedInt(node.priority, 100, 0, 1000),
            cost_class: node.cost_class ?? 'low',
            latency_class: node.latency_class ?? 'fast',
            parallelizable: node.parallelizable ?? true,
            timeout_ms: boundedInt(node.timeout_ms, 10_000, 100, 10_800_000),
            max_attempts: boundedInt(node.max_attempts, 3, 1, 8),
            checkpoint_json: jsonb({}),
            consecutive_no_progress_slices: 0,
            metrics_json: jsonb({}),
          })
          .onConflict((conflict: any) => conflict.doNothing())
          .execute()
      }
      const nodes = await readWorkPlannerNodePages<Pick<WorkPlannerNodeRow,
        'node_key' | 'parent_node_id' | 'node_type' | 'execution_pool' |
        'required' | 'depends_on_json' | 'input_json'
      >>(
        transaction,
        transaction
          .selectFrom('workplanner_node')
          .select([
            'node_key', 'parent_node_id', 'node_type', 'execution_pool',
            'required', 'depends_on_json', 'input_json',
          ])
          .where('tenant_id', '=', input.tenantId)
          .where('run_id', '=', run.id)
          .where('node_key', '=', sql`any(${plan.nodes.map((node) => node.node_key)}::text[])`)
      )
      const exactNodes = plan.nodes.every((planned) => {
        const persisted = nodes.find((candidate: any) => candidate.node_key === planned.node_key)
        return (
          persisted &&
          persisted.parent_node_id === null &&
          persisted.node_type === planned.node_type &&
          persisted.execution_pool === (planned.execution_pool ?? 'coordinator') &&
          persisted.required === (planned.required ?? true) &&
          plannerValuesEqual(persisted.depends_on_json, [...new Set(planned.depends_on ?? [])]) &&
          plannerValuesEqual(persisted.input_json, planned.input)
        )
      })
      if (nodes.length < plan.nodes.length || !exactNodes) {
        throw new WorkPlannerError(
          'PLAN_INVALID',
          'The idempotent WorkPlanner run contains a conflicting or incomplete initial plan.'
        )
      }

      const planEvent = await transaction
        .selectFrom('workplanner_event')
        .select('id')
        .where('tenant_id', '=', input.tenantId)
        .where('run_id', '=', run.id)
        .where('event_type', '=', 'workplanner.plan.created')
        .executeTakeFirst()
      if (!planEvent) {
        await transaction
          .insertInto('workplanner_event')
          .values({
            tenant_id: input.tenantId,
            run_id: run.id,
            node_id: null,
            category: 'semantic_progress',
            event_type: 'workplanner.plan.created',
            status: 'queued',
            safe_detail_json: jsonb({
              capability_id: plan.capability_id,
              node_count: plan.nodes.length,
              plan_version: plan.version,
            }),
            coverage_json: jsonb({}),
          })
          .execute()
      }
      if (input.initialQueueIntent) {
        const queueName = input.initialQueueIntent.queueName.trim().slice(0, 256)
        if (!/^[a-zA-Z0-9._:/-]+$/.test(queueName)) {
          throw new WorkPlannerError('PLAN_INVALID', 'The initial queue name is invalid.')
        }
        const insertedIntent = await transaction
          .insertInto('workplanner_queue_intent')
          .values({
            tenant_id: input.tenantId,
            run_id: run.id,
            intent_key: 'initial',
            queue_name: queueName,
            user_id: input.initialQueueIntent.userId ?? null,
            trigger: input.initialQueueIntent.trigger,
            status: 'pending_dependency',
            delivery_attempts: 0,
          })
          .onConflict((conflict: any) =>
            conflict.columns(['tenant_id', 'run_id', 'intent_key']).doNothing()
          )
          .returningAll()
          .executeTakeFirst()
        const intent =
          insertedIntent ??
          (await transaction
            .selectFrom('workplanner_queue_intent')
            .selectAll()
            .where('tenant_id', '=', input.tenantId)
            .where('run_id', '=', run.id)
            .where('intent_key', '=', 'initial')
            .executeTakeFirst())
        if (
          !intent ||
          intent.queue_name !== queueName ||
          intent.user_id !== (input.initialQueueIntent.userId ?? null) ||
          intent.trigger !== input.initialQueueIntent.trigger
        ) {
          throw new WorkPlannerError(
            'PLAN_INVALID',
            'The initial WorkPlanner queue intent conflicts with the causal plan.'
          )
        }
      }
      return run.id
    })
    return this.getStatus(input.tenantId, runId)
  }

  async getStatus(tenantId: string, runId: string): Promise<WorkPlannerRunSnapshot> {
    const [run, nodes, events] = await Promise.all([
      this.getRunRow(tenantId, runId),
      this.db.transaction().execute((transaction) => readWorkPlannerNodePages(
        transaction,
        transaction
          .selectFrom('workplanner_node')
          .select(SNAPSHOT_NODE_COLUMNS)
          .where('tenant_id', '=', tenantId)
          .where('run_id', '=', runId)
          .orderBy('created_at', 'asc')
      )),
      (this.db as any)
        .selectFrom('workplanner_event')
        .selectAll()
        .where('tenant_id', '=', tenantId)
        .where('run_id', '=', runId)
        .orderBy('sequence', 'desc')
        .limit(200)
        .execute() as Promise<WorkPlannerEventRow[]>,
    ])
    if (!run) throw new WorkPlannerError('RUN_NOT_FOUND', 'WorkPlanner run not found.')
    return snapshotRun(run, nodes, [...events].reverse())
  }

  async getAccessRecord(
    tenantId: string,
    runId: string
  ): Promise<{ requested_by: string | null; error_json: unknown } | null> {
    const row = (await (this.db as any)
      .selectFrom('workplanner_run')
      .select(['requested_by', 'error_json'])
      .where('tenant_id', '=', tenantId)
      .where('id', '=', runId)
      .executeTakeFirst()) as { requested_by: string | null; error_json: unknown } | undefined
    return row ?? null
  }

  async getCausalIdentity(tenantId: string, runId: string) {
    return (this.db as any)
      .selectFrom('workplanner_run')
      .select([
        'requested_by',
        'parent_broker_run_id',
        'idempotency_key',
        'capability_id',
        'capability_version',
      ])
      .where('tenant_id', '=', tenantId)
      .where('id', '=', runId)
      .executeTakeFirst()
  }

  async expandNodeChildren(
    input: ExpandWorkPlannerChildrenInput
  ): Promise<ExpandWorkPlannerChildrenResult> {
    validateDynamicChildren(input.children)
    return (this.db as any).transaction().execute(async (trx: any) => {
      const run = (await trx
        .selectFrom('workplanner_run')
        .select([
          'id',
          'plan_version',
          'capability_id',
          'plan_json',
          'coverage_json',
          'metrics_json',
        ])
        .where('tenant_id', '=', input.tenantId)
        .where('id', '=', input.runId)
        .forUpdate()
        .executeTakeFirst()) as
        | Pick<
            WorkPlannerRunRow,
            'id' | 'plan_version' | 'capability_id' | 'plan_json' | 'coverage_json' | 'metrics_json'
          >
        | undefined
      if (!run) throw new WorkPlannerError('RUN_NOT_FOUND', 'WorkPlanner run not found.')
      if (
        run.capability_id === 'workspace.evidence-research' &&
        asRecord(asRecord(run.metrics_json).finish_now).schema ===
          'sara.evidence-research.finish-now.v1'
      ) {
        throw new WorkPlannerError(
          'FINISH_NOW_STOPPED',
          'Dynamic discovery is stopped because the owner requested an honest partial finish.'
        )
      }
      if (run.plan_version !== WORKPLANNER_PLAN_VERSION_V2) {
        throw new WorkPlannerError(
          'PLAN_INVALID',
          'Dynamic node expansion is available only for WorkPlanner v2 runs.'
        )
      }

      const parent = (await trx
        .selectFrom('workplanner_node')
        .selectAll()
        .where('tenant_id', '=', input.tenantId)
        .where('run_id', '=', input.runId)
        .where('id', '=', input.parentNodeId)
        .where('status', 'in', ['running', 'dispatched'])
        .where('lease_owner', '=', input.parentLeaseOwner)
        .where('lease_generation', '=', input.parentLeaseGeneration)
        .forUpdate()
        .executeTakeFirst()) as WorkPlannerNodeRow | undefined
      if (!parent) {
        throw new WorkPlannerError(
          'NODE_LEASE_LOST',
          'Dynamic expansion requires the current parent node lease fence.',
          true
        )
      }

      const existingGraph = await readWorkPlannerNodePages<{
        id: string
        parent_node_id: string | null
        node_key: string
        depends_on_json: unknown
        input_json: unknown
      }>(
        trx,
        trx
          .selectFrom('workplanner_node')
          .select(['id', 'parent_node_id', 'node_key', 'depends_on_json', 'input_json'])
          .where('tenant_id', '=', input.tenantId)
          .where('run_id', '=', input.runId)
      )
      assertAcyclicExpandedGraph(existingGraph, input.children)
      const isEvidenceResearch = run.capability_id === 'workspace.evidence-research'
      const scopeRevision = isEvidenceResearch ? (input.scopeRevision ?? 0) : null
      if (
        isEvidenceResearch &&
        (workPlannerNodeScopeRevision(parent.input_json) !== scopeRevision ||
          input.children.some(
            (child) => workPlannerNodeScopeRevision(child.input) !== scopeRevision
          ))
      ) {
        throw new WorkPlannerError(
          'PLAN_INVALID',
          'Evidence Research dynamic children must use the currently leased parent scope revision.'
        )
      }
      const currentScopeGraph =
        isEvidenceResearch && scopeRevision !== null
          ? existingGraph.filter((node) => isWorkPlannerNodeInScopeRevision(node, scopeRevision))
          : existingGraph
      const claimedFrontierFingerprints = new Set(
        currentScopeGraph.flatMap((node) => frontierFingerprints(node.input_json))
      )

      // Evidence Research expands until coverage/liveness settles it; other
      // capabilities keep their existing goal-based graph budgets.
      const fanoutBudget = resolveWorkPlannerFanoutBudget({
        capabilityId: run.capability_id,
        coverageGoal: asRecord(asRecord(run.coverage_json).execution_policy)
          .effective_coverage_goal,
      })
      const admission = admitWorkPlannerFanout({
        budget: fanoutBudget,
        existingNodeKeys: new Set(currentScopeGraph.map((node) => node.node_key)),
        existingNodeCount: currentScopeGraph.length,
        parentDepth: workPlannerNodeDepth(
          new Map(existingGraph.map((node) => [node.id, node])),
          parent.id
        ),
        children: input.children,
      })

      const resolved: WorkPlannerNodeRow[] = []
      const effectiveChildren: WorkPlannerDynamicChildNodePlan[] = []
      const divergentNodeKeys: string[] = []
      let insertedNodeCount = 0
      for (const requestedChild of admission.admitted) {
        const child = claimWorkPlannerEvidenceFrontier(requestedChild, claimedFrontierFingerprints)
        if (!child) continue
        effectiveChildren.push(child)
        assertSafeWorkPlannerPersistedValue(
          child.input,
          `expansion.${parent.node_key}.${child.node_key}.input`
        )
        const desired = {
          tenant_id: input.tenantId,
          run_id: input.runId,
          parent_node_id: parent.id,
          expansion_key: child.expansion_key,
          node_key: child.node_key,
          node_type: child.node_type,
          execution_pool: child.execution_pool,
          depends_on_json: jsonb([...new Set(child.depends_on ?? [])]),
          input_json: jsonb(child.input),
          status: 'queued',
          required: child.required ?? true,
          priority: boundedInt(child.priority, 100, 0, 1000),
          cost_class: child.cost_class ?? 'low',
          latency_class: child.latency_class ?? 'fast',
          parallelizable: child.parallelizable ?? true,
          timeout_ms: boundedInt(child.timeout_ms, 10_000, 100, 10_800_000),
          max_attempts: boundedInt(child.max_attempts, 3, 1, 8),
          checkpoint_json: jsonb({}),
          consecutive_no_progress_slices: 0,
          metrics_json: jsonb({}),
        }
        const inserted = (await trx
          .insertInto('workplanner_node')
          .values(desired)
          .onConflict((conflict: any) => conflict.doNothing())
          .returningAll()
          .executeTakeFirst()) as WorkPlannerNodeRow | undefined
        if (inserted) {
          insertedNodeCount += 1
          resolved.push(inserted)
          continue
        }

        const existing = (await trx
          .selectFrom('workplanner_node')
          .selectAll()
          .where('tenant_id', '=', input.tenantId)
          .where('run_id', '=', input.runId)
          .where('node_key', '=', child.node_key)
          .executeTakeFirst()) as WorkPlannerNodeRow | undefined
        // The insert conflicted, and two different situations hide behind that
        // with opposite correct answers.
        //
        // A genuine planning error: a different expansion identity already owns
        // this node_key, or this identity already owns some other node_key
        // (the (parent, expansion_key) unique index conflicted while the
        // node_key lookup found nothing). Aliasing two distinct nodes onto one
        // key would silently reroute dependencies, so the run must stop.
        //
        // A re-proposal of the same declared identity: same parent, same
        // expansion_key. WorkPlannerDynamicChildNodePlan documents exactly this
        // as idempotent, and callers rely on it -- the Evidence Research
        // source_partition governor re-proposes its whole child set on every
        // poll cycle for the life of the run. Parts of a child spec are
        // re-derived from live data on each cycle: request.source_account_ids
        // and account_emails come from loadMailSourceIdentities, ordered by
        // `is_primary desc, updated_at desc` over rows email sync rewrites every
        // few seconds, so two equally primary mailboxes swap places mid-run; an
        // asset's preparation_requirement is re-measured between document
        // retrieval passes. Byte-equal child inputs were never something a
        // caller could promise, so demanding them turned an internal bookkeeping
        // clash into a non-retryable PLAN_INVALID that killed eight runs between
        // 2026-07-26 and 2026-08-20. The first-written node keeps the key and
        // its input; a re-proposal is a no-op whose divergence is recorded on
        // the expansion event rather than raised.
        if (
          !existing ||
          existing.parent_node_id !== parent.id ||
          existing.expansion_key !== child.expansion_key
        ) {
          throw new WorkPlannerError(
            'PLAN_INVALID',
            `Dynamic expansion identity collision for node ${child.node_key}: expansion ${parent.node_key}/${child.expansion_key} cannot claim a node key another expansion identity already owns.`
          )
        }
        if (!matchesWorkPlannerExpansionIdentity(existing, parent.id, child)) {
          divergentNodeKeys.push(child.node_key)
        }
        resolved.push(existing)
      }

      const barrierNodeKey =
        run.capability_id === 'workspace.evidence-research'
          ? String(
              asRecord(asRecord(run.plan_json).metadata).dynamic_dependency_barrier_node_key ?? ''
            )
          : ''
      if (barrierNodeKey) {
        if (barrierNodeKey !== 'dossier_reduction') {
          throw new WorkPlannerError(
            'PLAN_INVALID',
            'Evidence Research declared an invalid dynamic dependency barrier.'
          )
        }
        const barrier = (await trx
          .selectFrom('workplanner_node')
          .select(['id', 'node_key', 'depends_on_json'])
          .where('tenant_id', '=', input.tenantId)
          .where('run_id', '=', input.runId)
          .where('node_key', '=', barrierNodeKey)
          .forUpdate()
          .executeTakeFirst()) as
          | Pick<WorkPlannerNodeRow, 'id' | 'node_key' | 'depends_on_json'>
          | undefined
        if (!barrier) {
          throw new WorkPlannerError(
            'PLAN_INVALID',
            'Evidence Research dynamic dependency barrier is missing.'
          )
        }
        const priorBarrierDependencies = asStringList(barrier.depends_on_json)
        const retainedBarrierDependencies =
          isEvidenceResearch && scopeRevision !== null
            ? workPlannerBarrierDependenciesForScopeRevision({
                dependencies: priorBarrierDependencies,
                nodes: existingGraph,
                revision: scopeRevision,
              })
            : priorBarrierDependencies
        const barrierDependencies = mergeWorkPlannerBarrierDependencies({
          barrierNodeKey,
          existingDependencies: retainedBarrierDependencies,
          childNodeKeys: resolved.map((node) => node.node_key),
        })
        const graphWithBarrier = existingGraph.map((node) =>
          node.node_key === barrierNodeKey
            ? { ...node, depends_on_json: barrierDependencies }
            : node
        )
        assertAcyclicExpandedGraph(graphWithBarrier, effectiveChildren)
        await trx
          .updateTable('workplanner_node')
          .set({ depends_on_json: jsonb(barrierDependencies) })
          .where('tenant_id', '=', input.tenantId)
          .where('run_id', '=', input.runId)
          .where('id', '=', barrier.id)
          .execute()
      }

      const now = new Date()
      await trx
        .insertInto('workplanner_event')
        .values({
          tenant_id: input.tenantId,
          run_id: input.runId,
          node_id: parent.id,
          category: 'semantic_progress',
          event_type: 'workplanner.node.children_expanded',
          status: parent.status,
          safe_detail_json: jsonb({
            parent_node_key: parent.node_key,
            requested_node_count: input.children.length,
            inserted_node_count: insertedNodeCount,
            reused_node_count: resolved.length - insertedNodeCount,
            refused_node_count: admission.refused.length,
            divergent_node_keys: divergentNodeKeys.slice(0, 32),
          }),
          coverage_json: jsonb({}),
        })
        .execute()
      await trx
        .updateTable('workplanner_run')
        .set({ semantic_progress_at: now, last_checkpoint_at: now })
        .where('tenant_id', '=', input.tenantId)
        .where('id', '=', input.runId)
        .execute()
      if (fanoutBudget && admission.refusal_reason) {
        const readableRefusalReason = admission.refusal_reason === 'depth_budget'
          ? `Die Recherchegrenze von ${fanoutBudget.max_depth} aufeinanderfolgenden Suchzweigen ist erreicht; weitere Zweige wurden nicht geöffnet.`
          : `Die Recherchegrenze von ${fanoutBudget.max_nodes} Arbeitsschritten ist erreicht; weitere Zweige wurden nicht geöffnet.`
        const disclosure = {
          fanout_budget_exhausted: true,
          fanout_budget_reason: admission.refusal_reason,
          fanout_budget_max_nodes: fanoutBudget.max_nodes,
          fanout_budget_max_depth: fanoutBudget.max_depth,
          fanout_budget_scope_revision: scopeRevision ?? 0,
          fanout_budget_readable_reason: readableRefusalReason,
          refused_sources: admission.refused.map(child => ({
            scope_revision: scopeRevision ?? 0,
            source_account_id: asRecord(child.input.partition).source_account_id ?? null,
            source_ref: `node:${child.node_key}`,
            reason: readableRefusalReason,
          })),
          fanout_budget_disclosure: describeWorkPlannerFanoutBudgetExhaustion({
            budget: fanoutBudget,
            reason: admission.refusal_reason,
            existingNodeCount: existingGraph.length,
            refusedNodeCount: admission.refused.length,
          }),
        }
        // Written inside execution_policy because terminalWorkPlannerCoverageJson
        // preserves exactly that key when the run terminalizes -- the disclosure
        // has to survive into the row an operator or the chat surface reads.
        await trx
          .updateTable('workplanner_run')
          .set({
            coverage_json: sql`coalesce(coverage_json, '{}'::jsonb) || jsonb_build_object(
              'execution_policy',
              coalesce(coverage_json -> 'execution_policy', '{}'::jsonb) || ${JSON.stringify(disclosure)}::jsonb
              || jsonb_build_object('refused_sources',
                coalesce(coverage_json #> '{execution_policy,refused_sources}', '[]'::jsonb)
                || ${JSON.stringify(disclosure.refused_sources)}::jsonb)
            )`,
          })
          .where('tenant_id', '=', input.tenantId)
          .where('id', '=', input.runId)
          .execute()
        await trx
          .insertInto('workplanner_event')
          .values({
            tenant_id: input.tenantId,
            run_id: input.runId,
            node_id: parent.id,
            category: 'semantic_progress',
            event_type: 'workplanner.run.fanout_budget_exhausted',
            status: parent.status,
            safe_detail_json: jsonb({
              parent_node_key: parent.node_key,
              coverage_goal: fanoutBudget.coverage_goal,
              reason: admission.refusal_reason,
              max_nodes: fanoutBudget.max_nodes,
              max_depth: fanoutBudget.max_depth,
              existing_node_count: existingGraph.length,
              refused_node_count: admission.refused.length,
            }),
            coverage_json: jsonb(disclosure),
          })
          .execute()
      }
      await this.stampOwningBrokerRunProgress(input.tenantId, input.runId, now, trx)
      return {
        nodes: resolved.map(snapshotNode),
        inserted_node_count: insertedNodeCount,
        refused_node_keys: admission.refused.map((child) => child.node_key),
      }
    })
  }

  async markNodeDispatched(input: {
    tenantId: string
    runId: string
    nodeId: string
    workerId: string
    leaseGeneration: string | number | bigint
  }): Promise<boolean> {
    const dispatchedAt = new Date()
    const updated = await (this.db as any)
      .updateTable('workplanner_node')
      .set({ status: 'dispatched', dispatched_at: dispatchedAt })
      .where('tenant_id', '=', input.tenantId)
      .where('run_id', '=', input.runId)
      .where('id', '=', input.nodeId)
      .where('status', '=', 'running')
      .where('lease_owner', '=', input.workerId)
      .where('lease_generation', '=', input.leaseGeneration)
      .returning(['id', 'node_key'])
      .executeTakeFirst()
    if (!updated) return false
    await this.appendEvent({
      tenantId: input.tenantId,
      runId: input.runId,
      nodeId: input.nodeId,
      category: 'liveness',
      eventType: 'workplanner.node.dispatched',
      status: 'dispatched',
      detail: { node_key: updated.node_key },
    })
    return true
  }

  async assertDispatchedNodeLease(
    input: WorkPlannerDispatchedLeaseInput
  ): Promise<WorkPlannerNodeSnapshot> {
    const node = await (this.db as any)
      .selectFrom('workplanner_node')
      .selectAll()
      .where('tenant_id', '=', input.tenantId)
      .where('run_id', '=', input.runId)
      .where('id', '=', input.nodeId)
      .where('status', '=', 'dispatched')
      .where('lease_owner', '=', input.leaseOwner)
      .where('lease_generation', '=', input.leaseGeneration)
      .executeTakeFirst()
    if (!node) {
      throw new WorkPlannerError(
        'NODE_LEASE_LOST',
        'The dispatched WorkPlanner node lease is no longer current.',
        true
      )
    }
    return snapshotNode(node)
  }

  async renewDispatchedNodeLease(
    input: WorkPlannerDispatchedLeaseInput & { leaseMs: number }
  ): Promise<boolean> {
    const leaseMs = boundedInt(input.leaseMs, 60_000, 1, 300_000)
    // Lease renewal fires every 250-1000 ms per dispatched node; read only the status and
    // deadline inputs, never the full run row (plan_json/metrics_json reach hundreds of KB).
    const run = await this.getRunMaintenanceRow(input.tenantId, input.runId)
    if (
      !run ||
      run.status === 'cancel_requested' ||
      TERMINAL_RUN_STATUSES.has(runStatus(run.status)) ||
      this.isRunDeadlineExceeded(run)
    ) {
      return false
    }
    const renewed = await (this.db as any)
      .updateTable('workplanner_node')
      .set({ lease_until: new Date(Date.now() + leaseMs) })
      .where('tenant_id', '=', input.tenantId)
      .where('run_id', '=', input.runId)
      .where('id', '=', input.nodeId)
      .where('status', '=', 'dispatched')
      .where('lease_owner', '=', input.leaseOwner)
      .where('lease_generation', '=', input.leaseGeneration)
      .returning(['id'])
      .executeTakeFirst()
    return Boolean(renewed)
  }

  async executeDispatchedNode(
    input: ExecuteWorkPlannerDispatchedNodeInput
  ): Promise<WorkPlannerNodeExecutionResult> {
    const node = (await (this.db as any)
      .selectFrom('workplanner_node')
      .selectAll()
      .where('tenant_id', '=', input.tenantId)
      .where('run_id', '=', input.runId)
      .where('id', '=', input.nodeId)
      .where('status', '=', 'dispatched')
      .where('lease_owner', '=', input.leaseOwner)
      .where('lease_generation', '=', input.leaseGeneration)
      .executeTakeFirst()) as WorkPlannerNodeRow | undefined
    if (!node) {
      throw new WorkPlannerError(
        'NODE_LEASE_LOST',
        'The dispatched WorkPlanner node lease is no longer current.',
        true
      )
    }
    const run = await this.getRunRow(input.tenantId, input.runId)
    if (
      !run ||
      ['cancel_requested', 'cancelled', 'timed_out'].includes(run.status) ||
      run.ingress_environment !== input.workerEnvironment ||
      run.ingress_release_sha !== input.ingressReleaseSha ||
      input.signal.aborted
    ) {
      throw new WorkPlannerError(
        'NODE_LEASE_LOST',
        'A terminal, cancelling, or aborted run rejects dispatched node execution.',
        false
      )
    }

    const executor = resolveWorkPlannerNodeExecutor(
      this.executors,
      node.node_type as WorkPlannerNodePlan['node_type'],
      asRecord(node.input_json)
    )
    if (!executor) {
      throw new WorkPlannerError(
        'NODE_EXECUTOR_UNAVAILABLE',
        `No WorkPlanner executor is available for node type ${node.node_type}.`
      )
    }

    if (run.capability_id === 'workspace.evidence-research') {
      await this.assertEvidenceResearchScopeCurrent(input.tenantId, input.runId, node)
    }
    const dependencyOutputs = await this.loadDependencyOutputs(input.tenantId, input.runId, node)
    const controller = new AbortController()
    const forwardAbort = () => controller.abort(input.signal.reason)
    input.signal.addEventListener('abort', forwardAbort, { once: true })
    if (input.signal.aborted) forwardAbort()
    node.metrics_json = { ...asRecord(node.metrics_json) }
    const watchdog = createWorkPlannerNodeWatchdog({
      controller,
      longRunning: isLongRunningResearchNode(node),
      timeoutMs: asRecord(node.input_json).operation === 'evidence_research.report_snapshot'
        ? node.timeout_ms : undefined,
      metrics: node.metrics_json as Record<string, unknown>,
      resumeAfterWait: Boolean(readWorkPlannerContinuation(node.output_json)),
    })
    try {
      const context: WorkPlannerNodeExecutionContext = {
        tenantId: input.tenantId,
        requestedBy: run.requested_by ?? null,
        runId: input.runId,
        nodeId: node.id,
        leaseOwner: input.leaseOwner,
        leaseGeneration: node.lease_generation,
        nodeKey: node.node_key,
        nodeType: node.node_type as WorkPlannerNodePlan['node_type'],
        attempt: node.attempt,
        // Same overlay the coordinator path applies. Without it the specialized
        // pool executed evidence nodes without the run's effective coverage goal,
        // so the goal reached the row and then not the node that acts on it.
        input: executionInputWithFinishMarker(
          run,
          overlayWorkPlannerExecutionPolicy({
            capabilityId: run.capability_id,
            nodeInput: asRecord(node.input_json),
            runCoverage: run.coverage_json,
          })
        ),
        dependencyOutputs,
        continuation: readWorkPlannerContinuation(node.output_json),
        checkpoint: asRecord(node.checkpoint_json),
        sliceDeadlineAt: input.sliceDeadlineAt,
        operationDeadlineAt: this.deadlineForRun(run),
        signal: controller.signal,
        measureStage: watchdog.measureStage,
        isCancellationRequested: () => this.isCancellationRequested(input.tenantId, input.runId),
        expandChildren: async (children) => {
          const expanded = await watchdog.measureStage('expand_children', () =>
            this.expandNodeChildren({
              tenantId: input.tenantId,
              runId: input.runId,
              parentNodeId: node.id,
              parentLeaseOwner: input.leaseOwner,
              parentLeaseGeneration: node.lease_generation,
              ...(run.capability_id === 'workspace.evidence-research'
                ? { scopeRevision: workPlannerNodeScopeRevision(node.input_json) }
                : {}),
              children,
            })
          )
          return {
            inserted_node_count: expanded.inserted_node_count,
            refused_node_keys: expanded.refused_node_keys,
          }
        },
        checkpointProgress: (checkpoint) =>
          watchdog.measureStage('checkpoint', () =>
            this.checkpointNodeProgress({
              tenantId: input.tenantId,
              runId: input.runId,
              nodeId: node.id,
              workerId: input.leaseOwner,
              leaseGeneration: node.lease_generation,
              ...checkpoint,
              ...(isLongRunningResearchNode(node) ? { metrics: asRecord(node.metrics_json) } : {}),
            })
          ),
      }
      let result: WorkPlannerNodeExecutionResult = await raceWithAbortSignal(
        dispatchWorkPlannerNodeExecution(executor, context),
        controller.signal
      )
      if (result.status === 'waiting_for_background') {
        const progressState = await (this.db as any)
          .selectFrom('workplanner_node')
          .select(['checkpoint_json', 'consecutive_no_progress_slices'])
          .where('tenant_id', '=', input.tenantId)
          .where('run_id', '=', input.runId)
          .where('id', '=', node.id)
          .where('status', '=', 'dispatched')
          .where('lease_owner', '=', input.leaseOwner)
          .where('lease_generation', '=', input.leaseGeneration)
          .executeTakeFirst()
        if (!isLongRunningResearchNode(node) && Number(progressState?.consecutive_no_progress_slices ?? 0) >= 3) {
          result = {
            status: 'waiting_for_user',
            output: {
              ...result.output,
              checkpoint_reason: 'circuit_breaker_open',
              requires_operation_decision: true,
              checkpoint: asRecord(progressState?.checkpoint_json),
            },
            coverage: {
              ...(result.coverage ?? {}),
              status: 'blocked',
              blocked_reason: 'circuit_breaker_open',
              requires_operation_decision: true,
            },
            safe_detail: {
              ...(result.safe_detail ?? {}),
              checkpoint_reason: 'circuit_breaker_open',
              requires_operation_decision: true,
            },
          }
        }
      }
      assertSafeWorkPlannerPersistedValue(result.output, `node.${node.node_key}.output`)
      assertSafeWorkPlannerPersistedValue(
        result.safe_detail ?? {},
        `node.${node.node_key}.safe_detail`
      )
      if (await this.isCancellationRequested(input.tenantId, input.runId)) {
        throw new WorkPlannerError(
          'NODE_LEASE_LOST',
          'Cancellation won the dispatched node completion fence.',
          false
        )
      }
      return { ...result, metrics: asRecord(node.metrics_json) }
    } catch (error) {
      if (error instanceof Error) Object.assign(error, { workPlannerNodeMetrics: node.metrics_json })
      throw error
    } finally {
      watchdog.stop()
      input.signal.removeEventListener('abort', forwardAbort)
    }
  }

  async completeDispatchedNode(
    input: CompleteWorkPlannerDispatchedNodeInput
  ): Promise<WorkPlannerNodeSnapshot> {
    return this.completeDispatchedNodeExecution({
      ...input,
      result: {
        status: 'completed',
        output: input.output,
        ...(input.coverage ? { coverage: input.coverage } : {}),
        ...(input.safeDetail ? { safe_detail: input.safeDetail } : {}),
      },
    })
  }

  async completeDispatchedNodeExecution(
    input: CompleteWorkPlannerDispatchedNodeExecutionInput
  ): Promise<WorkPlannerNodeSnapshot> {
    const continuation =
      input.result.status === 'waiting_for_background'
        ? readWorkPlannerContinuation({
            [CONTINUATION_OUTPUT_KEY]: input.result.continuation,
          })
        : null
    if (input.result.status === 'waiting_for_background' && !continuation) {
      throw new WorkPlannerError(
        'NODE_CONTINUATION_INVALID',
        'Background work requires a valid continuation token and resume_at timestamp.'
      )
    }
    const persistedOutput = continuation
      ? { ...input.result.output, [CONTINUATION_OUTPUT_KEY]: continuation }
      : input.result.output
    assertSafeWorkPlannerPersistedValue(persistedOutput, 'dispatched_node.output')
    assertSafeWorkPlannerPersistedValue(input.result.coverage ?? {}, 'dispatched_node.coverage')
    assertSafeWorkPlannerPersistedValue(
      input.result.safe_detail ?? {},
      'dispatched_node.safe_detail'
    )
    if (input.result.status === 'waiting_for_background' && input.result.metrics?.liveness) {
      asRecord(input.result.metrics.liveness).suspended_at = new Date().toISOString()
    }
    assertSafeWorkPlannerPersistedValue(input.result.metrics ?? {}, 'node.metrics')
    const status = input.result.status
    if (input.result.status === 'waiting_for_user') {
      const parked = await this.parkEvidenceResearchNodeForInput({
        tenantId: input.tenantId,
        runId: input.runId,
        nodeId: input.nodeId,
        leaseOwner: input.leaseOwner,
        leaseGeneration: input.leaseGeneration,
        expectedNodeStatus: 'dispatched',
        result: input.result,
        durationMs: 0,
        workerEnvironment: input.workerEnvironment,
        workerReleaseSha: input.workerReleaseSha,
      })
      if (parked) return parked
    }
    return (this.db as any).transaction().execute(async (transaction: any) => {
      const run = await transaction
        .selectFrom('workplanner_run')
        .select(['status'])
        .where('tenant_id', '=', input.tenantId)
        .where('id', '=', input.runId)
        .forUpdate()
        .executeTakeFirst()
      if (
        !run ||
        run.status === 'cancel_requested' ||
        TERMINAL_RUN_STATUSES.has(runStatus(run.status))
      ) {
        throw new WorkPlannerError(
          'NODE_LEASE_LOST',
          'A terminal or cancelling run rejects dispatched node output.',
          false
        )
      }
      const node = await transaction
        .updateTable('workplanner_node')
        .set({
          status,
          output_json: jsonb(persistedOutput),
          ...(input.result.metrics ? { metrics_json: jsonb(input.result.metrics) } : {}),
          run_after: continuation ? new Date(continuation.resume_at) : sql`run_after`,
          lease_owner: null,
          lease_until: null,
          finished_at: status === 'completed' ? new Date() : null,
        })
        .where('tenant_id', '=', input.tenantId)
        .where('run_id', '=', input.runId)
        .where('id', '=', input.nodeId)
        .where('status', '=', 'dispatched')
        .where('lease_owner', '=', input.leaseOwner)
        .where('lease_generation', '=', input.leaseGeneration)
        .returningAll()
        .executeTakeFirst()
      if (!node) {
        throw new WorkPlannerError(
          'NODE_LEASE_LOST',
          'Dispatched node completion lost its lease fence.',
          true
        )
      }
      // The specialized-pool completion path writes its semantic_progress event
      // directly rather than through appendEvent, so it used to stamp neither
      // clock. Both are set here for the same reason the coordinator path sets
      // them: a completed node is semantic progress on both rows.
      const progressedAt = new Date()
      await transaction
        .updateTable('workplanner_run')
        .set({
          last_worker_environment: input.workerEnvironment,
          last_worker_release_sha: input.workerReleaseSha,
          semantic_progress_at: progressedAt,
        })
        .where('tenant_id', '=', input.tenantId)
        .where('id', '=', input.runId)
        .execute()
      await this.stampOwningBrokerRunProgress(
        input.tenantId,
        input.runId,
        progressedAt,
        transaction
      )
      await transaction
        .insertInto('workplanner_event')
        .values({
          tenant_id: input.tenantId,
          run_id: input.runId,
          node_id: input.nodeId,
          category: 'semantic_progress',
          event_type:
            status === 'completed'
              ? 'workplanner.node.dispatched_completed'
              : status === 'waiting_for_user'
                ? 'workplanner.node.dispatched_needs_input'
                : 'workplanner.node.dispatched_waiting_for_background',
          status,
          safe_detail_json: jsonb({
            ...(input.result.safe_detail ?? {}),
            worker_environment: input.workerEnvironment,
            worker_release_sha: input.workerReleaseSha,
          }),
          coverage_json: jsonb(input.result.coverage ?? {}),
        })
        .execute()
      return snapshotNode(node)
    })
  }

  async failDispatchedNodeExecution(
    input: FailWorkPlannerDispatchedNodeExecutionInput
  ): Promise<WorkPlannerNodeSnapshot> {
    const safe = workPlannerNodeFailure(input.error)
    const durationMs = Math.max(0, Math.floor(input.durationMs ?? 0))
    return (this.db as any).transaction().execute(async (transaction: any) => {
      const run = await transaction
        .selectFrom('workplanner_run')
        .select(['status', 'ingress_environment', 'ingress_release_sha'])
        .where('tenant_id', '=', input.tenantId)
        .where('id', '=', input.runId)
        .forUpdate()
        .executeTakeFirst()
      if (
        !run ||
        run.status === 'cancel_requested' ||
        TERMINAL_RUN_STATUSES.has(runStatus(run.status)) ||
        run.ingress_environment !== input.workerEnvironment ||
        run.ingress_release_sha !== input.ingressReleaseSha
      ) {
        throw new WorkPlannerError(
          'NODE_LEASE_LOST',
          'A terminal or cancelling run rejects dispatched node failure.',
          false
        )
      }
      const current = (await transaction
        .selectFrom('workplanner_node')
        .selectAll()
        .where('tenant_id', '=', input.tenantId)
        .where('run_id', '=', input.runId)
        .where('id', '=', input.nodeId)
        .where('status', '=', 'dispatched')
        .where('lease_owner', '=', input.leaseOwner)
        .where('lease_generation', '=', input.leaseGeneration)
        .forUpdate()
        .executeTakeFirst()) as WorkPlannerNodeRow | undefined
      if (!current) {
        throw new WorkPlannerError(
          'NODE_LEASE_LOST',
          'Dispatched node failure lost its lease fence.',
          true
        )
      }
      const retryable = shouldRetryNodeFailure(current, safe)
      const status: Extract<WorkPlannerNodeStatus, 'retry_scheduled' | 'failed'> = retryable
        ? 'retry_scheduled'
        : 'failed'
      const retryDelayMs = Math.min(30_000, 1_000 * 2 ** Math.max(0, current.attempt - 1))
      const node = await transaction
        .updateTable('workplanner_node')
        .set({
          status,
          error_json: jsonb(safe),
          metrics_json: jsonb({ ...asRecord((input.error as { workPlannerNodeMetrics?: unknown })?.workPlannerNodeMetrics ?? current.metrics_json), duration_ms: durationMs }),
          run_after: retryable ? new Date(Date.now() + retryDelayMs) : current.run_after,
          lease_owner: null,
          lease_until: null,
          dispatched_at: null,
          finished_at: retryable ? null : new Date(),
        })
        .where('tenant_id', '=', input.tenantId)
        .where('run_id', '=', input.runId)
        .where('id', '=', input.nodeId)
        .where('status', '=', 'dispatched')
        .where('lease_owner', '=', input.leaseOwner)
        .where('lease_generation', '=', input.leaseGeneration)
        .returningAll()
        .executeTakeFirst()
      if (!node) {
        throw new WorkPlannerError(
          'NODE_LEASE_LOST',
          'Dispatched node failure lost its lease fence.',
          true
        )
      }
      await transaction
        .updateTable('workplanner_run')
        .set({
          last_worker_environment: input.workerEnvironment,
          last_worker_release_sha: input.workerReleaseSha,
        })
        .where('tenant_id', '=', input.tenantId)
        .where('id', '=', input.runId)
        .execute()
      await transaction
        .insertInto('workplanner_event')
        .values({
          tenant_id: input.tenantId,
          run_id: input.runId,
          node_id: input.nodeId,
          category: 'diagnostic',
          event_type: retryable
            ? 'workplanner.node.dispatched_retry_scheduled'
            : 'workplanner.node.dispatched_failed',
          status,
          safe_detail_json: jsonb({
            node_key: current.node_key,
            error_code: safe.code,
            retryable,
            duration_ms: durationMs,
            worker_environment: input.workerEnvironment,
            worker_release_sha: input.workerReleaseSha,
          }),
          coverage_json: jsonb({}),
        })
        .execute()
      return snapshotNode(node)
    })
  }

  async deferDispatchedNode(
    input: DeferWorkPlannerDispatchedNodeInput
  ): Promise<WorkPlannerNodeSnapshot> {
    assertSafeWorkPlannerPersistedValue(input.checkpoint, 'dispatched_node.checkpoint')
    return (this.db as any).transaction().execute(async (transaction: any) => {
      const run = await transaction
        .selectFrom('workplanner_run')
        .select(['status'])
        .where('tenant_id', '=', input.tenantId)
        .where('id', '=', input.runId)
        .forUpdate()
        .executeTakeFirst()
      if (!run || ['cancel_requested', 'cancelled', 'timed_out'].includes(run.status)) {
        throw new WorkPlannerError(
          'NODE_LEASE_LOST',
          'A terminal or cancelling run rejects dispatched node deferral.',
          false
        )
      }
      const node = await transaction
        .updateTable('workplanner_node')
        .set({
          status: 'retry_scheduled',
          attempt: sql`GREATEST(attempt - 1, 0)`,
          checkpoint_json: jsonb(input.checkpoint),
          run_after: input.resumeAt,
          lease_owner: null,
          lease_until: null,
          dispatched_at: null,
        })
        .where('tenant_id', '=', input.tenantId)
        .where('run_id', '=', input.runId)
        .where('id', '=', input.nodeId)
        .where('status', '=', 'dispatched')
        .where('lease_owner', '=', input.leaseOwner)
        .where('lease_generation', '=', input.leaseGeneration)
        .returningAll()
        .executeTakeFirst()
      if (!node) {
        throw new WorkPlannerError(
          'NODE_LEASE_LOST',
          'Dispatched node deferral lost its lease fence.',
          true
        )
      }
      await transaction
        .insertInto('workplanner_event')
        .values({
          tenant_id: input.tenantId,
          run_id: input.runId,
          node_id: input.nodeId,
          category: 'liveness',
          event_type: 'workplanner.node.dispatched_deferred',
          status: 'retry_scheduled',
          safe_detail_json: jsonb({
            reason: input.reason.slice(0, 256),
            attempt_consumed: false,
            resume_at: input.resumeAt.toISOString(),
          }),
          coverage_json: jsonb({}),
        })
        .execute()
      return snapshotNode(node)
    })
  }

  async checkpointNodeProgress(
    input: CheckpointWorkPlannerNodeInput
  ): Promise<WorkPlannerProgressSliceState> {
    assertSafeWorkPlannerPersistedValue(input.checkpoint, 'node.checkpoint')
    assertSafeWorkPlannerPersistedValue(input.metrics ?? {}, 'node.metrics')
    if (
      input.progressFingerprint !== null &&
      (input.progressFingerprint.length < 1 || input.progressFingerprint.length > 256)
    ) {
      throw new WorkPlannerError('PLAN_INVALID', 'Progress fingerprint must be 1 to 256 chars.')
    }
    const state = await (this.db as any).transaction().execute(async (trx: any) => {
      const run = await trx
        .selectFrom('workplanner_run')
        .select(['id', 'status'])
        .where('tenant_id', '=', input.tenantId)
        .where('id', '=', input.runId)
        .forUpdate()
        .executeTakeFirst()
      if (!run || ['cancel_requested', 'cancelled', 'timed_out'].includes(run.status)) {
        throw new WorkPlannerError(
          'NODE_LEASE_LOST',
          'A terminal or cancelling run rejects node checkpoints.',
          false
        )
      }
      const node = (await trx
        .selectFrom('workplanner_node')
        .select(['id', 'node_key', 'progress_fingerprint', 'consecutive_no_progress_slices'])
        .where('tenant_id', '=', input.tenantId)
        .where('run_id', '=', input.runId)
        .where('id', '=', input.nodeId)
        .where('status', 'in', ['running', 'dispatched'])
        .where('lease_owner', '=', input.workerId)
        .where('lease_generation', '=', input.leaseGeneration)
        .forUpdate()
        .executeTakeFirst()) as
        | Pick<
            WorkPlannerNodeRow,
            'id' | 'node_key' | 'progress_fingerprint' | 'consecutive_no_progress_slices'
          >
        | undefined
      if (!node) {
        throw new WorkPlannerError(
          'NODE_LEASE_LOST',
          'Checkpoint rejected because the WorkPlanner lease fence is no longer current.',
          true
        )
      }
      const next = advanceWorkPlannerProgressSlice({
        previousFingerprint: node.progress_fingerprint,
        previousConsecutiveNoProgressSlices: node.consecutive_no_progress_slices,
        progressFingerprint: input.progressFingerprint,
        disposition: input.disposition === 'unchanged' && asRecord(input.metrics?.liveness).timeout_policy === 'inactivity'
          ? 'waiting' : input.disposition,
      })
      const now = new Date()
      await trx
        .updateTable('workplanner_node')
        .set({
          checkpoint_json: jsonb(input.checkpoint),
          ...(input.metrics ? { metrics_json: jsonb({ ...input.metrics, liveness: {
            ...asRecord(input.metrics.liveness), last_activity_at: now.toISOString(),
          } }) } : {}),
          progress_fingerprint: next.progress_fingerprint,
          consecutive_no_progress_slices: next.consecutive_no_progress_slices,
        })
        .where('tenant_id', '=', input.tenantId)
        .where('id', '=', input.nodeId)
        .where('status', 'in', ['running', 'dispatched'])
        .where('lease_owner', '=', input.workerId)
        .where('lease_generation', '=', input.leaseGeneration)
        .execute()
      await trx
        .updateTable('workplanner_run')
        .set({
          last_checkpoint_at: now,
          ...(input.disposition === 'progressed' ? { semantic_progress_at: now } : {}),
        })
        .where('tenant_id', '=', input.tenantId)
        .where('id', '=', input.runId)
        .execute()
      if (input.disposition === 'progressed') {
        await this.stampOwningBrokerRunProgress(input.tenantId, input.runId, now, trx)
      }
      await trx
        .insertInto('workplanner_event')
        .values({
          tenant_id: input.tenantId,
          run_id: input.runId,
          node_id: input.nodeId,
          category:
            input.disposition === 'progressed'
              ? 'semantic_progress'
              : next.circuit_breaker_open
                ? 'diagnostic'
                : 'liveness',
          event_type: next.circuit_breaker_open
            ? 'workplanner.node.no_progress_decision_required'
            : `workplanner.node.checkpoint.${input.disposition}`,
          status: next.circuit_breaker_open ? 'decision_required' : input.disposition,
          safe_detail_json: jsonb({
            node_key: node.node_key,
            disposition: input.disposition,
            consecutive_no_progress_slices: next.consecutive_no_progress_slices,
            requires_operation_decision: next.requires_operation_decision,
          }),
          coverage_json: jsonb({}),
        })
        .execute()
      return next
    })
    return state
  }

  async lockCancellationFenceInTransaction(
    transaction: Transaction<Database>,
    tenantId: string,
    plannerRunId: string
  ): Promise<WorkPlannerCancellationFence> {
    const run = (await transaction
      .selectFrom('workplanner_run')
      .selectAll()
      .where('tenant_id', '=', tenantId)
      .where('id', '=', plannerRunId)
      .forUpdate()
      .executeTakeFirst()) as WorkPlannerRunRow | undefined
    if (!run) throw new WorkPlannerError('RUN_NOT_FOUND', 'WorkPlanner run not found.')

    const activeNodes = TERMINAL_RUN_STATUSES.has(runStatus(run.status))
      ? []
      : ((await transaction
          .selectFrom('workplanner_node')
          .selectAll()
          .where('tenant_id', '=', tenantId)
          .where('run_id', '=', plannerRunId)
          .where('status', 'in', ACTIVE_NODE_STATUSES)
          .orderBy('id', 'asc')
          .forUpdate()
          .execute()) as WorkPlannerNodeRow[])

    return { run, activeNodes }
  }

  async lockEvidenceResearchFinishFenceInTransaction(
    transaction: Transaction<Database>,
    tenantId: string,
    plannerRunId: string
  ): Promise<WorkPlannerEvidenceResearchFinishFence> {
    const run = (await transaction
      .selectFrom('workplanner_run')
      .selectAll()
      .where('tenant_id', '=', tenantId)
      .where('id', '=', plannerRunId)
      .forUpdate()
      .executeTakeFirst()) as WorkPlannerRunRow | undefined
    if (!run) throw new WorkPlannerError('RUN_NOT_FOUND', 'WorkPlanner run not found.')
    const nodes = (await transaction
      .selectFrom('workplanner_node')
      .selectAll()
      .where('tenant_id', '=', tenantId)
      .where('run_id', '=', plannerRunId)
      .orderBy('id', 'asc')
      .forUpdate()
      .execute()) as WorkPlannerNodeRow[]
    return { run, nodes }
  }

  async applyEvidenceResearchFinishNowInTransaction(
    transaction: Transaction<Database>,
    fence: WorkPlannerEvidenceResearchFinishFence,
    commandId: string
  ): Promise<boolean> {
    if (fence.run.capability_id !== 'workspace.evidence-research') {
      throw new WorkPlannerError('PLAN_INVALID', 'Finish-now is limited to Evidence Research.')
    }
    if (
      fence.run.status === 'cancel_requested' ||
      TERMINAL_RUN_STATUSES.has(runStatus(fence.run.status)) ||
      fence.nodes.some((node) => node.node_key === 'chat_delivery' && node.status === 'completed')
    ) {
      return false
    }

    const currentMetrics = asRecord(fence.run.metrics_json)
    if (asRecord(currentMetrics.finish_now).schema === 'sara.evidence-research.finish-now.v1') {
      // The owner may issue a distinct acknowledged command, but the run may only be reset once.
      return true
    }

    const now = new Date()
    const marker = {
      schema: 'sara.evidence-research.finish-now.v1',
      command_id: commandId,
      reason: 'user_requested_finish_now',
      accepted_at: now.toISOString(),
    }
    const updatedRun = await transaction
      .updateTable('workplanner_run')
      .set({
        status: 'running',
        status_message: 'Finishing with the evidence already gathered.',
        metrics_json: jsonb({ ...currentMetrics, finish_now: marker }),
        partial_result_json: null,
        final_result_json: null,
        completed_at: null,
        updated_at: now,
      })
      .where('tenant_id', '=', fence.run.tenant_id)
      .where('id', '=', fence.run.id)
      .where('status', '=', fence.run.status)
      .where('status', 'not in', Array.from(TERMINAL_RUN_STATUSES))
      .returning('id')
      .executeTakeFirst()
    if (!updatedRun) {
      throw new WorkPlannerError(
        'RUN_NOT_FOUND',
        'Finish-now lost its locked run compare-and-swap.'
      )
    }

    for (const node of fence.nodes) {
      const running = ACTIVE_NODE_STATUSES.includes(node.status)
      if (node.parent_node_id) {
        if (!running) continue
        await transaction
          .updateTable('workplanner_node')
          .set({
            status: 'failed',
            required: false,
            error_json: jsonb({ code: 'FINISH_NOW_STOPPED' }),
            lease_owner: null,
            lease_until: null,
            lease_generation: sql`lease_generation + 1`,
            dispatched_at: null,
            finished_at: now,
            updated_at: now,
          })
          .where('tenant_id', '=', fence.run.tenant_id)
          .where('run_id', '=', fence.run.id)
          .where('id', '=', node.id)
          .where('status', 'in', ACTIVE_NODE_STATUSES)
          .execute()
        continue
      }

      if (node.node_key === 'request_normalization' && node.status === 'completed') continue
      if (
        node.node_key === 'source_partition' ||
        node.node_key === 'request_normalization' ||
        ['dossier_reduction', 'answer_synthesis', 'final_pack', 'chat_delivery'].includes(
          node.node_key
        )
      ) {
        const finishNowReclaimsConsumedAttempt =
          node.attempt > 0 &&
          (node.status === 'running' ||
            node.status === 'dispatched' ||
            node.status === 'waiting_for_background' ||
            node.attempt >= node.max_attempts)
        await transaction
          .updateTable('workplanner_node')
          .set({
            status: 'queued',
            attempt: finishNowReclaimsConsumedAttempt
              ? sql`GREATEST(attempt - 1, 0)`
              : node.attempt,
            required: node.required,
            error_json: null,
            checkpoint_json: jsonb({
              ...asRecord(node.checkpoint_json),
              ...(node.output_json ? { finish_now_prior_output: node.output_json } : {}),
            }),
            output_json: null,
            run_after: now,
            lease_owner: null,
            lease_until: null,
            lease_generation: sql`lease_generation + 1`,
            dispatched_at: null,
            // A user-requested finalization starts new work, unlike an ordinary lease reclaim.
            metrics_json: jsonb({ ...asRecord(node.metrics_json), liveness: {
              ...asRecord(asRecord(node.metrics_json).liveness), reset_authorized_at: now.toISOString(),
            } }),
            started_at: null,
            finished_at: null,
            consecutive_no_progress_slices: 0,
            progress_fingerprint: null,
            updated_at: now,
          })
          .where('tenant_id', '=', fence.run.tenant_id)
          .where('run_id', '=', fence.run.id)
          .where('id', '=', node.id)
          .execute()
      }
    }
    return true
  }

  async applyEvidenceResearchInputInTransaction(
    transaction: Transaction<Database>,
    fence: WorkPlannerEvidenceResearchFinishFence,
    input: {
      tenantId: string
      researchRunId: string
      brokerRunId: string
      sessionId: string
      agentSessionRunId: string
      threadId: string
      expectedSessionVersion: number
      acceptedSessionVersion: number
      scopeRevision: number
      inputRequestId: string
      requestKey: string
      text: string
    }
  ): Promise<{
    nextInputRequest: {
      request_id: string
      question: string
      node_id: string
      lease_generation: number
      scope_revision: number
    } | null
    shouldResume: boolean
    resolvedWaitEvent: unknown
  }> {
    if (
      fence.run.capability_id !== 'workspace.evidence-research' ||
      !fence.run.parent_broker_run_id ||
      fence.run.parent_broker_run_id !== input.brokerRunId ||
      TERMINAL_RUN_STATUSES.has(runStatus(fence.run.status)) ||
      fence.run.status === 'cancel_requested' ||
      !Number.isSafeInteger(input.scopeRevision) ||
      input.scopeRevision < 0 ||
      !Number.isSafeInteger(input.expectedSessionVersion) ||
      input.expectedSessionVersion < 0 ||
      input.acceptedSessionVersion !== input.expectedSessionVersion + 1 ||
      !input.text.trim() ||
      input.text.length > 4_000
    ) {
      throw new WorkPlannerError(
        'PLAN_INVALID',
        'The Evidence Research input no longer matches its active operation.'
      )
    }

    const bindings = workPlannerInputNodeBindings(fence.nodes, input.scopeRevision)
    const waitingById = new Map(
      fence.nodes
        .filter((node) => node.status === 'waiting_for_user')
        .map((node) => [node.id, node])
    )
    const waitingNodes = bindings.flatMap((binding) => {
      const node = waitingById.get(binding.nodeId)
      return node ? [node] : []
    })
    const lookup = {
      tenantId: input.tenantId,
      sessionId: input.sessionId,
      agentSessionRunId: input.agentSessionRunId,
      threadId: input.threadId,
      researchRunId: input.researchRunId,
      workPlannerRunId: fence.run.id,
      brokerRunId: input.brokerRunId,
      currentNodes: bindings,
    }
    const { agentSessionService } = await import('../services/AgentSessionService')
    const outstanding = await agentSessionService.listCurrentWorkPlannerInputRequests(
      lookup,
      transaction
    )
    if (outstanding.length !== waitingNodes.length || outstanding.length === 0) {
      throw new Error('WORKPLANNER_INPUT_REQUEST_STALE')
    }
    const currentRequest = outstanding[0]
    if (currentRequest.request_id !== input.inputRequestId) {
      throw new Error('WORKPLANNER_INPUT_REQUEST_STALE')
    }

    const target = waitingNodes.find((node) => node.id === currentRequest.node_id)
    if (!target) throw new Error('WORKPLANNER_INPUT_REQUEST_STALE')
    const resolved = await agentSessionService.resolveWorkPlannerInputAskInTransaction(
      {
        ...lookup,
        askId: currentRequest.ask_id,
        requestId: currentRequest.request_id,
        nodeId: currentRequest.node_id,
        leaseGeneration: currentRequest.lease_generation,
        scopeRevision: currentRequest.scope_revision,
        requestKey: input.requestKey,
      },
      transaction
    )
    if (!resolved) {
      throw new Error('WORKPLANNER_INPUT_REQUEST_STALE')
    }

    const now = new Date()
    const nextCheckpoint = {
      ...asRecord(target.checkpoint_json),
      input_reply: {
        schema: 'sara.evidence-research.input-reply.v1',
        input_request_id: currentRequest.request_id,
        node_id: currentRequest.node_id,
        scope_revision: currentRequest.scope_revision,
        text: input.text,
      },
    }
    assertSafeWorkPlannerPersistedValue(nextCheckpoint, 'node.input_reply.checkpoint')
    const released = await transaction
      .updateTable('workplanner_node')
      .set({
        status: 'queued',
        checkpoint_json: jsonb(nextCheckpoint),
        consecutive_no_progress_slices: 0,
        run_after: now,
        error_json: null,
        lease_owner: null,
        lease_until: null,
        dispatched_at: null,
        finished_at: null,
      })
      .where('tenant_id', '=', input.tenantId)
      .where('run_id', '=', fence.run.id)
      .where('id', '=', target.id)
      .where('status', '=', 'waiting_for_user')
      .where('lease_generation', '=', target.lease_generation)
      .returning('id')
      .executeTakeFirst()
    if (!released) {
      throw new WorkPlannerError(
        'NODE_LEASE_LOST',
        'The Evidence Research input node changed before it could be released.',
        false
      )
    }

    const siblingBindings = bindings.filter((binding) => binding.nodeId !== target.id)
    const siblingNodes = waitingNodes.filter((node) => node.id !== target.id)
    const siblings = await agentSessionService.listCurrentWorkPlannerInputRequests(
      { ...lookup, currentNodes: siblingBindings },
      transaction
    )
    if (siblings.length !== siblingNodes.length) {
      throw new Error('WORKPLANNER_INPUT_REQUEST_STALE')
    }
    if (siblings.length > 0) {
      const { WaitRequestService } =
        await import('../ai-employees/canonical/runtime/WaitRequestService')
      const advanced = await new WaitRequestService(
        transaction
      ).advanceWorkPlannerInputSiblingWaits(
        {
          tenantId: input.tenantId,
          sessionId: input.sessionId,
          agentSessionRunId: input.agentSessionRunId,
          threadId: input.threadId,
          researchRunId: input.researchRunId,
          workPlannerRunId: fence.run.id,
          brokerRunId: input.brokerRunId,
          expectedSessionVersion: input.expectedSessionVersion,
          acceptedSessionVersion: input.acceptedSessionVersion,
          siblingNodes: siblingBindings,
          now,
        },
        transaction
      )
      if (advanced !== siblings.length) {
        throw new WorkPlannerError(
          'NODE_LEASE_LOST',
          'The sibling Evidence Research input waits could not be advanced atomically.',
          false
        )
      }
    }

    const waitingForSibling = siblings.length > 0
    const updatedRun = await transaction
      .updateTable('workplanner_run')
      .set({
        status: waitingForSibling ? 'waiting_for_user' : 'running',
        status_message: waitingForSibling
          ? 'Another clarification is required before planned work can continue.'
          : 'Evidence Research is continuing after the requested clarification.',
        final_result_json: null,
        completed_at: null,
        last_checkpoint_at: now,
        updated_at: now,
      })
      .where('tenant_id', '=', input.tenantId)
      .where('id', '=', fence.run.id)
      .where('status', '=', fence.run.status)
      .where('status', 'not in', Array.from(TERMINAL_RUN_STATUSES))
      .returning('id')
      .executeTakeFirst()
    if (!updatedRun) {
      throw new WorkPlannerError(
        'RUN_NOT_FOUND',
        'The Evidence Research input lost its planner status fence.'
      )
    }
    await transaction
      .insertInto('workplanner_event')
      .values({
        id: sql<string>`default`,
        tenant_id: input.tenantId,
        run_id: fence.run.id,
        node_id: target.id,
        sequence: sql<string>`default`,
        category: 'semantic_progress',
        event_type: 'workplanner.node.input_provided',
        status: 'queued',
        safe_detail_json: jsonb({
          input_request_id: currentRequest.request_id,
          scope_revision: currentRequest.scope_revision,
          waiting_for_sibling_input: waitingForSibling,
        }),
        coverage_json: jsonb({}),
        created_at: sql<Date>`default`,
      })
      .execute()

    const next = siblings[0]
    return {
      nextInputRequest: next
        ? {
            request_id: next.request_id,
            question: next.question,
            node_id: next.node_id,
            lease_generation: next.lease_generation,
            scope_revision: next.scope_revision,
          }
        : null,
      shouldResume: !waitingForSibling,
      resolvedWaitEvent: resolved.resolvedWaitEvent,
    }
  }

  async markCancellationRequestedInTransaction(
    transaction: Transaction<Database>,
    fence: WorkPlannerCancellationFence
  ): Promise<void> {
    if (
      fence.run.status === 'cancel_requested' ||
      TERMINAL_RUN_STATUSES.has(runStatus(fence.run.status))
    ) {
      return
    }

    const now = new Date()
    const updatedRun = await transaction
      .updateTable('workplanner_run')
      .set({
        status: 'cancel_requested',
        status_message: 'Cancellation requested.',
        cancel_requested_at: now,
      })
      .where('tenant_id', '=', fence.run.tenant_id)
      .where('id', '=', fence.run.id)
      .where('status', '=', fence.run.status)
      .where('status', 'not in', Array.from(TERMINAL_RUN_STATUSES))
      .returning('id')
      .executeTakeFirst()
    if (!updatedRun) {
      throw new WorkPlannerError(
        'RUN_NOT_FOUND',
        'WorkPlanner cancellation lost its locked run compare-and-swap.'
      )
    }

    const activeNodeIds = fence.activeNodes.map((node) => node.id)
    if (activeNodeIds.length > 0) {
      const updatedNodes = await transaction
        .updateTable('workplanner_node')
        .set({ status: 'cancelled', finished_at: now, lease_owner: null, lease_until: null })
        .where('tenant_id', '=', fence.run.tenant_id)
        .where('run_id', '=', fence.run.id)
        .where('id', 'in', activeNodeIds)
        .where('status', 'in', ACTIVE_NODE_STATUSES)
        .returning('id')
        .execute()
      if (updatedNodes.length !== activeNodeIds.length) {
        throw new WorkPlannerError(
          'NODE_LEASE_LOST',
          'WorkPlanner cancellation lost an active-node fence.'
        )
      }
    }
    // jsonb() is a RawBuilder; the typed transaction rejects it for the Record column type, the
    // same reason the other event inserts in this service run on an untyped transaction.
    await (transaction as any)
      .insertInto('workplanner_event')
      .values({
        tenant_id: fence.run.tenant_id,
        run_id: fence.run.id,
        node_id: null,
        category: 'semantic_progress',
        event_type: 'workplanner.cancel.requested',
        status: 'cancel_requested',
        safe_detail_json: jsonb({ queued_and_dispatched_nodes_cancelled: true }),
        coverage_json: jsonb({}),
      })
      .execute()
  }

  async supersedeEvidenceResearchScopeInTransaction(
    transaction: Transaction<Database>,
    input: {
      tenantId: string
      runId: string
      expectedCurrentScopeRevision: number
      scopeRevision: number
      request: Record<string, unknown>
    }
  ): Promise<void> {
    if (
      !Number.isSafeInteger(input.expectedCurrentScopeRevision) ||
      input.expectedCurrentScopeRevision < 0 ||
      !Number.isSafeInteger(input.scopeRevision) ||
      input.scopeRevision !== input.expectedCurrentScopeRevision + 1
    ) {
      throw new WorkPlannerError('PLAN_INVALID', 'Evidence Research scope revision is invalid.')
    }
    const run = await transaction
      .selectFrom('workplanner_run')
      .select(['id', 'capability_id', 'status'])
      .where('tenant_id', '=', input.tenantId)
      .where('id', '=', input.runId)
      .forUpdate()
      .executeTakeFirst()
    if (!run || run.capability_id !== 'workspace.evidence-research') {
      throw new WorkPlannerError('RUN_NOT_FOUND', 'Evidence Research WorkPlanner run not found.')
    }
    if (run.status === 'cancel_requested' || TERMINAL_RUN_STATUSES.has(runStatus(run.status))) {
      throw new WorkPlannerError(
        'RUN_TERMINAL',
        'A terminal Evidence Research operation cannot be amended.'
      )
    }

    const nodes = await transaction
      .selectFrom('workplanner_node')
      .selectAll()
      .where('tenant_id', '=', input.tenantId)
      .where('run_id', '=', input.runId)
      .orderBy('id', 'asc')
      .forUpdate()
      .execute()
    const barrier = nodes.find((node) => node.node_key === 'dossier_reduction')
    const normalization = nodes.find((node) => node.node_key === 'request_normalization')
    if (!barrier) {
      throw new WorkPlannerError('PLAN_INVALID', 'Evidence Research reduction barrier is missing.')
    }
    if (
      !normalization ||
      workPlannerNodeScopeRevision(normalization.input_json) !== input.expectedCurrentScopeRevision
    ) {
      throw new WorkPlannerError(
        'PLAN_INVALID',
        'Evidence Research scope revision changed before the amendment could be applied.'
      )
    }
    const now = new Date()
    const fixedNodeKeys = new Set([
      'request_normalization',
      'source_partition',
      'dossier_reduction',
      'answer_synthesis',
      'final_pack',
      'chat_delivery',
    ])
    for (const node of nodes) {
      if (node.parent_node_id) {
        const priorRevision = workPlannerNodeScopeRevision(node.input_json)
        if (priorRevision > input.expectedCurrentScopeRevision) {
          throw new WorkPlannerError(
            'PLAN_INVALID',
            'Evidence Research child belongs to a scope revision newer than the locked request.'
          )
        }
        if (ACTIVE_NODE_STATUSES.includes(node.status)) {
          await transaction
            .updateTable('workplanner_node')
            .set({
              status: 'cancelled',
              error_json: jsonb({
                code: 'SCOPE_SUPERSEDED',
                scope_revision: input.scopeRevision,
              }),
              lease_owner: null,
              lease_until: null,
              lease_generation: sql`lease_generation + 1`,
              dispatched_at: null,
              finished_at: now,
            })
            .where('tenant_id', '=', input.tenantId)
            .where('run_id', '=', input.runId)
            .where('id', '=', node.id)
            .execute()
        }
        continue
      }
      if (!fixedNodeKeys.has(node.node_key)) continue
      const priorOutput = node.output_json
      const output =
        priorOutput == null
          ? null
          : {
              schema: 'sara.workplanner.scope-superseded-output.v1',
              prior_scope_revision: workPlannerNodeScopeRevision(node.input_json),
              output: priorOutput,
            }
      await transaction
        .updateTable('workplanner_node')
        .set({
          input_json: jsonb({
            ...asRecord(node.input_json),
            request: input.request,
            scope_revision: input.scopeRevision,
          }),
          status: 'queued',
          attempt: 0,
          output_json: output == null ? null : jsonb(output),
          error_json: null,
          checkpoint_json: jsonb({}),
          metrics_json: jsonb({ ...asRecord(node.metrics_json), liveness: {
            ...asRecord(asRecord(node.metrics_json).liveness), reset_authorized_at: now.toISOString(),
          } }),
          run_after: now,
          lease_owner: null,
          lease_until: null,
          lease_generation: sql`lease_generation + 1`,
          dispatched_at: null,
          started_at: null,
          finished_at: null,
          consecutive_no_progress_slices: 0,
          progress_fingerprint: null,
        })
        .where('tenant_id', '=', input.tenantId)
        .where('run_id', '=', input.runId)
        .where('id', '=', node.id)
        .execute()
    }
    const currentBarrierDependencies = workPlannerBarrierDependenciesForScopeRevision({
      dependencies: asStringList(barrier.depends_on_json),
      nodes: nodes.map((node) => ({
        node_key: node.node_key,
        parent_node_id: node.parent_node_id,
        input_json: node.input_json,
      })),
      revision: input.scopeRevision,
    })
    await transaction
      .updateTable('workplanner_node')
      .set({ depends_on_json: jsonb(currentBarrierDependencies).$castTo<string[]>() })
      .where('tenant_id', '=', input.tenantId)
      .where('run_id', '=', input.runId)
      .where('id', '=', barrier.id)
      .execute()
    await transaction
      .updateTable('workplanner_run')
      .set({
        status: 'running',
        status_message: 'Evidence Research scope was amended; the current revision is restarting.',
        partial_result_json: null,
        final_result_json: null,
        coverage_json: terminalWorkPlannerCoverageJson({
          completedNodeCount: 0,
          failedNodeCount: 0,
          coverageGaps: [],
        }),
        completed_at: null,
        lease_owner: null,
        lease_until: null,
        updated_at: now,
      })
      .where('tenant_id', '=', input.tenantId)
      .where('id', '=', input.runId)
      .where('status', 'not in', [
        'cancel_requested',
        'cancelled',
        'partial',
        'completed',
        'failed',
        'timed_out',
      ])
      .execute()
  }

  async requestCancellation(tenantId: string, runId: string): Promise<WorkPlannerRunSnapshot> {
    const shouldFinalize = await (this.db as any)
      .transaction()
      .execute(async (transaction: any) => {
        const fence = await this.lockCancellationFenceInTransaction(transaction, tenantId, runId)
        if (TERMINAL_RUN_STATUSES.has(runStatus(fence.run.status))) return false
        await this.markCancellationRequestedInTransaction(transaction, fence)
        return true
      })
    if (!shouldFinalize) return this.getStatus(tenantId, runId)

    this.abortRunNodes(tenantId, runId, new DOMException('Cancellation requested.', 'AbortError'))
    return this.finalize(tenantId, runId)
  }

  async processQueuedRun(input: ProcessWorkPlannerRunInput): Promise<ProcessWorkPlannerRunResult> {
    const maxParallelism = boundedInt(input.maxParallelism, 2, 1, 4)
    const maxNodes = boundedInt(input.maxNodesPerInvocation, 8, 1, 16)
    const leaseMs = boundedInt(input.leaseMs, 60_000, 5_000, 300_000)
    const sliceDeadline = resolveWorkPlannerSliceDeadline(input)
    const initial = await this.getRunRow(input.tenantId, input.runId)
    if (!initial) throw new WorkPlannerError('RUN_NOT_FOUND', 'WorkPlanner run not found.')
    if (TERMINAL_RUN_STATUSES.has(runStatus(initial.status))) {
      return {
        run: await this.getStatus(input.tenantId, input.runId),
        shouldContinue: false,
        retryAfterMs: null,
        yielded: false,
      }
    }

    if (this.isRunDeadlineExceeded(initial)) {
      const timedOut = await this.timeOutRun(input.tenantId, input.runId)
      return { run: timedOut, shouldContinue: false, retryAfterMs: null, yielded: false }
    }

    if (initial.status === 'cancel_requested') {
      const cancelled = await this.finalize(input.tenantId, input.runId)
      return { run: cancelled, shouldContinue: false, retryAfterMs: null, yielded: false }
    }

    if (initial.status === 'waiting_for_user') {
      return {
        run: await this.getStatus(input.tenantId, input.runId),
        shouldContinue: false,
        retryAfterMs: null,
        yielded: false,
      }
    }

    if (sliceDeadline.getTime() <= Date.now()) {
      await this.checkpointRunSliceYield(input.tenantId, input.runId, sliceDeadline)
      return {
        run: await this.getStatus(input.tenantId, input.runId),
        shouldContinue: true,
        retryAfterMs: 0,
        yielded: true,
      }
    }

    const leaseAcquired = await this.acquireRunLease(
      input.tenantId,
      input.runId,
      input.workerId,
      leaseMs,
      input.workerEnvironment ?? null,
      input.workerReleaseSha ?? null
    )
    if (!leaseAcquired) {
      return {
        run: await this.getStatus(input.tenantId, input.runId),
        shouldContinue: false,
        retryAfterMs: 1_000,
        yielded: false,
        leaseContended: true,
      }
    }

    if (initial.capability_id === 'workspace.evidence-research' &&
        Date.now() - new Date(initial.created_at).getTime() >= 12 * 60_000) {
      await this.scheduleEvidenceResearchReport({
        tenantId: input.tenantId, runId: input.runId,
        workerId: input.workerId, leaseGeneration: leaseAcquired.lease_generation,
      })
    }
    await this.reopenNodesIncorrectlySkippedByOptionalDependencies(input.tenantId, input.runId)

    let remainingBudget = maxNodes
    let yielded = false
    const inFlight = new Set<Promise<void>>()
    const failures: unknown[] = []
    try {
      while (remainingBudget > 0) {
        if (Date.now() >= sliceDeadline.getTime()) {
          yielded = true
          break
        }
        if (await this.isCancellationRequested(input.tenantId, input.runId)) break
        if (await this.transitionDueContinuations(input.tenantId, input.runId)) {
          await this.appendEvent({
            tenantId: input.tenantId,
            runId: input.runId,
            category: 'semantic_progress',
            eventType: 'workplanner.continuations.due',
            status: 'retry_scheduled',
            detail: { due_continuations_scheduled: true },
          })
        }
        const claimed = await this.claimReadyNodes({
          tenantId: input.tenantId,
          runId: input.runId,
          workerId: input.workerId,
          leaseMs,
          limit: Math.min(maxParallelism - inFlight.size, remainingBudget),
          parallelOnly: inFlight.size > 0,
        })
        for (const node of claimed) {
          const execution = this.executeClaimedNode(
            input,
            node,
            leaseMs,
            initial.requested_by ?? null,
            initial.ingress_release_sha ?? null,
            sliceDeadline
          ).catch((error) => { failures.push(error) })
            .finally(() => { inFlight.delete(execution) })
          inFlight.add(execution)
        }
        remainingBudget -= claimed.length
        if (inFlight.size === 0) break
        // Reuse a freed slot immediately; a slow preparation node must not hold
        // the next evaluation behind the completion of its entire claim batch.
        await Promise.race(inFlight)
        if (failures.length > 0) throw failures[0]
        if (Date.now() >= sliceDeadline.getTime()) yielded = true
      }
      await Promise.all(inFlight)
      if (failures.length > 0) throw failures[0]
    } finally {
      // Cancellation, slice yield and errors must settle existing work before
      // finalization or lease handoff. Never detach a claimed node.
      await Promise.allSettled(inFlight)
    }
    if (Date.now() >= sliceDeadline.getTime()) yielded = true

    if (yielded) {
      await this.checkpointRunSliceYield(input.tenantId, input.runId, sliceDeadline)
    }
    const run = await this.finalize(input.tenantId, input.runId)
    // A continuation has a new invocation owner. Once this invocation has
    // settled, retaining its lease makes that continuation wait for the TTL.
    // Dispatched work still owns its live node fence and must keep the run lease.
    await this.releaseSettledRunLease(
      input.tenantId, input.runId, input.workerId, leaseAcquired.lease_generation
    )
    const activeNodeCount =
      run.nodes?.filter((node) => ACTIVE_NODE_STATUSES.includes(node.status)).length ?? 0
    const shouldContinue =
      !TERMINAL_RUN_STATUSES.has(run.status) &&
      run.status !== 'waiting_for_user' &&
      (activeNodeCount > 0 || yielded)
    const retryAfterMs = yielded
      ? 0
      : run.status === 'waiting_for_background'
        ? 5_000
        : shouldContinue
          ? 250
          : null
    return { run, shouldContinue, retryAfterMs, yielded }
  }

  async recoverExpiredLeases(input: { tenantId: string; workerId: string; limit?: number }) {
    const now = new Date()
    const limit = boundedInt(input.limit, 100, 1, 500)
    const expiredNodes = (await (this.db as any)
      .selectFrom('workplanner_node')
      .selectAll()
      .where('tenant_id', '=', input.tenantId)
      .where('status', 'in', ['running', 'dispatched'])
      .where('lease_until', '<', now)
      .orderBy('lease_until', 'asc')
      .limit(limit)
      .execute()) as WorkPlannerNodeRow[]

    let recoveredNodeCount = 0
    const runCapabilities = new Map<string, string | undefined>()
    for (const node of expiredNodes) {
      if (!runCapabilities.has(node.run_id)) {
        const run = await this.getRunRow(input.tenantId, node.run_id)
        runCapabilities.set(node.run_id, run?.capability_id)
      }
      const recovery = resolveWorkPlannerExpiredNodeRecovery({
        capabilityId: runCapabilities.get(node.run_id),
        status: node.status as 'running' | 'dispatched',
        attempt: node.attempt,
        // Other capabilities retain the existing evaluation lease allowance.
        maxAttempts: isEvidenceEvaluationNode(node) && node.status === 'running' ? 1 : node.max_attempts,
      })
      const updated = await (this.db as any)
        .updateTable('workplanner_node')
        .set({
          status: recovery.retryable ? 'retry_scheduled' : 'failed',
          attempt: recovery.refundAttempt ? sql`GREATEST(attempt - 1, 0)` : node.attempt,
          // Downtime without a worker is not active execution inactivity. Reuse
          // the existing resume marker; retain stage timings and progress state.
          ...(runCapabilities.get(node.run_id) === 'workspace.evidence-research' ? {
            metrics_json: jsonb({ ...asRecord(node.metrics_json), liveness: {
              ...asRecord(asRecord(node.metrics_json).liveness), reset_authorized_at: now.toISOString(),
            } }),
          } : {}),
          run_after: recovery.retryable ? now : node.run_after,
          lease_owner: null,
          lease_until: null,
          dispatched_at: null,
          error_json: jsonb({
            code: recovery.retryable ? 'LEASE_EXPIRED_RETRY' : 'LEASE_EXPIRED_EXHAUSTED',
            message: 'The worker lease expired before the node reached a terminal state.',
            retryable: recovery.retryable,
          }),
          finished_at: recovery.retryable ? null : now,
        })
        .where('tenant_id', '=', input.tenantId)
        .where('id', '=', node.id)
        .where('status', 'in', ['running', 'dispatched'])
        .where('lease_until', '<', now)
        .where('lease_generation', '=', node.lease_generation)
        .returning(['id'])
        .executeTakeFirst()
      if (!updated) continue
      recoveredNodeCount += 1
      await this.appendEvent({
        tenantId: input.tenantId,
        runId: node.run_id,
        nodeId: node.id,
        category: 'diagnostic',
        eventType: 'workplanner.node.lease_recovered',
        status: recovery.retryable ? 'retry_scheduled' : 'failed',
        detail: {
          node_key: node.node_key,
          worker_id: input.workerId,
          retryable: recovery.retryable,
          attempt_consumed: recovery.attemptConsumed,
          attempt_refunded: recovery.refundAttempt,
          recovery_reason: runCapabilities.get(node.run_id) === 'workspace.evidence-research'
            ? 'durable_research_lease_loss' : 'execution_lease_expired',
        },
      })
    }
    await this.recoverOrphanedReportRunLeases({ tenantId: input.tenantId, limit })
    return { recovered_node_count: recoveredNodeCount }
  }

  /** Report-only lease recovery shared by queue invocations and existing idle maintenance. */
  async recoverOrphanedReportRunLeases(input: { tenantId: string; limit?: number }): Promise<void> {
    const now = new Date()
    const limit = boundedInt(input.limit, 100, 1, 500)
    const policy = DEFAULT_WORKPLANNER_RUNTIME_HEALTH_POLICY
    const technicalBefore = new Date(now.getTime() - policy.technical_stale_after_ms)
    const semanticBefore = new Date(now.getTime() - policy.semantic_stale_after_ms)
    const startBefore = new Date(now.getTime() - policy.semantic_start_grace_ms)
    // A worker can disappear after completed research, with an expired or absent run lease.
    // Retain the ledger and wake only already-queued report assembly, never fresh/unclaimed work.
    const reportOperations = [
      'evidence_research.answer_synthesis',
      'evidence_research.final_pack',
      'evidence_research.chat_delivery_fence',
    ]
    const expiredReportRuns = await (this.db as any).selectFrom('workplanner_run as planner')
      .select(['planner.id', 'planner.lease_generation', 'planner.lease_owner', 'planner.lease_until'])
      .where('planner.tenant_id', '=', input.tenantId)
      .where('planner.capability_id', '=', 'workspace.evidence-research')
      .where('planner.status', '=', 'running')
      .where((eb: any) => eb.or([
        eb('planner.lease_until', '<', now),
        eb.and([
          eb('planner.lease_until', 'is', null), eb('planner.lease_owner', 'is', null),
          eb('planner.updated_at', '<', technicalBefore),
          eb.or([
            eb('planner.semantic_progress_at', '<', semanticBefore),
            eb.and([eb('planner.semantic_progress_at', 'is', null),
              sql<boolean>`COALESCE(planner.started_at, planner.created_at) < ${startBefore}`]),
          ]),
        ]),
      ]))
      .where('planner.cancel_requested_at', 'is', null)
      .where(sql<boolean>`EXISTS (
        SELECT 1 FROM workplanner_node AS node
        WHERE node.tenant_id = planner.tenant_id AND node.run_id = planner.id
          AND node.status = 'queued'
          AND node.input_json->>'operation' IN (${sql.join(reportOperations)})
      )`)
      .orderBy('planner.lease_until', 'asc').limit(limit).execute()
    for (const candidate of expiredReportRuns) {
      await (this.db as any).transaction().execute(async (transaction: any) => {
        const run = await transaction.selectFrom('workplanner_run').selectAll()
          .where('tenant_id', '=', input.tenantId).where('id', '=', candidate.id)
          .where('capability_id', '=', 'workspace.evidence-research')
          .where('status', '=', 'running').where('cancel_requested_at', 'is', null)
          .where('lease_generation', '=', candidate.lease_generation)
          .where('lease_owner', 'is not distinct from', candidate.lease_owner)
          .where('lease_until', 'is not distinct from', candidate.lease_until)
          .forUpdate().executeTakeFirst() as WorkPlannerRunRow | undefined
        if (!run || this.isRunDeadlineExceeded(run, new Date()) ||
            !isAfterBackgroundProcessingCutoff(run.created_at, env.SARA_BACKGROUND_PROCESSING_CUTOFF_UTC)) return
        if (!run.lease_until) {
          // A fresh unclaimed run is not an orphan: reuse the existing technical/semantic policy.
          const health = classifyWorkPlannerRuntimeHealth({ ...run, status: runStatus(run.status), now: new Date() })
          if (run.lease_owner || health.technical_liveness.state !== 'stale' ||
              health.semantic_progress.state !== 'stale') return
        } else if (new Date(run.lease_until).getTime() >= Date.now()) return
        const research = await transaction.selectFrom('evidence_research_run')
          .select(['id', 'created_at', 'input_json', 'status', 'cancelled_at', 'final_message_id'])
          .where('tenant_id', '=', input.tenantId).where('workplanner_run_id', '=', run.id)
          .where('execution_strategy', '=', 'workplanner_v2').forUpdate().executeTakeFirst()
        if (!research || research.status === 'cancelled' || research.cancelled_at ||
            research.final_message_id || !isEvidenceResearchReportRecoveryInScope(research) ||
            !isAfterBackgroundProcessingCutoff(research.created_at, env.SARA_BACKGROUND_PROCESSING_CUTOFF_UTC)) return
        const nodes = await transaction.selectFrom('workplanner_node')
          .select(['node_key', 'parent_node_id', 'input_json', 'status', 'attempt', 'max_attempts',
            'lease_owner', 'lease_until'])
          .where('tenant_id', '=', input.tenantId).where('run_id', '=', run.id).execute()
        const normalization = nodes.find((node: any) => node.node_key === 'request_normalization')
        if (!normalization || normalization.status !== 'completed') return
        const revision = workPlannerNodeScopeRevision(normalization.input_json)
        if (workPlannerNodeScopeRevision({ scope_revision: asRecord(research.input_json)._scope_revision }) !== revision) return
        const active = nodes.filter((node: any) => ACTIVE_NODE_STATUSES.includes(node.status))
        if (active.length === 0 || active.some((node: any) => node.status !== 'queued' ||
            !isWorkPlannerNodeInScopeRevision(node, revision) ||
            !reportOperations.includes(String(asRecord(node.input_json).operation)) ||
            asRecord(node.input_json).research_run_id !== research.id ||
            node.attempt >= node.max_attempts || node.lease_owner != null || node.lease_until != null)) return
        await this.persistReportRecoveryIntent(transaction, {
          tenantId: input.tenantId, runId: run.id, userId: run.requested_by,
          intentKey: `report-lease/g${run.lease_generation}`,
        })
      })
    }
  }

  private async getRunRow(tenantId: string, identifier: string, byIdempotency = false) {
    const query = (this.db as any)
      .selectFrom('workplanner_run')
      .selectAll()
      .where('tenant_id', '=', tenantId)
    return (
      byIdempotency
        ? query.where('idempotency_key', '=', identifier)
        : query.where('id', '=', identifier)
    ).executeTakeFirst() as Promise<WorkPlannerRunRow | undefined>
  }

  /** Only legacy runs without a persisted deadline need JSON deadline inputs. */
  private async getRunMaintenanceRow(tenantId: string, runId: string) {
    return (this.db as any)
      .selectFrom('workplanner_run')
      .select(['status', 'operation_deadline_at', 'plan_version',
        sql<WorkPlannerLegacyDeadlineContext | null>`CASE
          WHEN operation_deadline_at IS NULL
            AND plan_version IS DISTINCT FROM ${WORKPLANNER_PLAN_VERSION_V2}
          THEN jsonb_build_object(
            'metrics_json', jsonb_build_object('deadline_at', metrics_json->'deadline_at'),
            'plan_json', jsonb_build_object('metadata', jsonb_build_object(
              'deadline_at', plan_json->'metadata'->'deadline_at',
              'run_timeout_ms', plan_json->'metadata'->'run_timeout_ms')),
            'budget_profile', budget_profile, 'created_at', created_at)
          END`.as('legacy_deadline')])
      .where('tenant_id', '=', tenantId)
      .where('id', '=', runId)
      .executeTakeFirst() as Promise<WorkPlannerRunMaintenanceRow | undefined>
  }

  /**
   * R2 progress honesty. `workplanner_run.semantic_progress_at` and
   * `tool_broker_run.semantic_progress_at` are two clocks for one operation,
   * and until now only the planner's advanced once the engine took over. Run
   * 51e58d9b worked for 49 minutes with the broker clock frozen at +3.9 s --
   * the last stamp being the background-handoff event in
   * EvidenceResearchBrokerService -- so every observer that reads the broker
   * column raw (the tool-broker route, the run tool, the web query) saw a dead
   * job, and no watchdog could tell a working run from a stalled one.
   *
   * A run that IS working must LOOK alive on the column watchdogs key on, so
   * every planner-side semantic progress stamp now carries through to the
   * owning broker run in the same statement batch.
   *
   * Terminal broker runs are deliberately left alone: once `completed_at` is
   * set the run is finished, and moving its progress clock forward would
   * un-stall a row that is meant to read as done.
   */
  private async stampOwningBrokerRunProgress(
    tenantId: string,
    runId: string,
    at: Date,
    database: Kysely<Database> | any = this.db
  ): Promise<void> {
    await stampWorkPlannerOwningBrokerRunProgress(database, { tenantId, runId, at })
  }

  private async appendEvent(
    input: {
      tenantId: string
      runId: string
      nodeId?: string | null
      category: WorkPlannerEventCategory
      eventType: string
      status: string
      detail?: Record<string, unknown>
      coverage?: Record<string, unknown>
    },
    database: Kysely<Database> = this.db
  ) {
    assertSafeWorkPlannerPersistedValue(input.detail ?? {}, 'event.detail')
    const event = await (database as any)
      .insertInto('workplanner_event')
      .values({
        tenant_id: input.tenantId,
        run_id: input.runId,
        node_id: input.nodeId ?? null,
        category: input.category,
        event_type: input.eventType,
        status: input.status,
        safe_detail_json: jsonb(input.detail ?? {}),
        coverage_json: jsonb(input.coverage ?? {}),
      })
      .returningAll()
      .executeTakeFirst()
    if (input.category === 'semantic_progress') {
      const progressedAt = new Date()
      await (database as any)
        .updateTable('workplanner_run')
        .set({ semantic_progress_at: progressedAt })
        .where('tenant_id', '=', input.tenantId)
        .where('id', '=', input.runId)
        .execute()
      await this.stampOwningBrokerRunProgress(
        input.tenantId,
        input.runId,
        progressedAt,
        database as any
      )
    }
    return event as WorkPlannerEventRow
  }

  private async checkpointRunSliceYield(
    tenantId: string,
    runId: string,
    sliceDeadline: Date
  ): Promise<void> {
    const now = new Date()
    await (this.db as any)
      .updateTable('workplanner_run')
      .set({
        last_checkpoint_at: now,
        lease_owner: null,
        lease_until: null,
      })
      .where('tenant_id', '=', tenantId)
      .where('id', '=', runId)
      .where('status', 'not in', Array.from(TERMINAL_RUN_STATUSES))
      .execute()
    await this.appendEvent({
      tenantId,
      runId,
      category: 'liveness',
      eventType: 'workplanner.run.slice_yielded',
      status: 'running',
      detail: {
        slice_deadline_at: sliceDeadline.toISOString(),
        checkpointed_at: now.toISOString(),
        terminalized: false,
      },
    })
  }

  private async isCancellationRequested(tenantId: string, runId: string): Promise<boolean> {
    const run = await (this.db as any)
      .selectFrom('workplanner_run')
      .select('status')
      .where('tenant_id', '=', tenantId)
      .where('id', '=', runId)
      .executeTakeFirst() as Pick<WorkPlannerRunRow, 'status'> | undefined
    return run?.status === 'cancel_requested' || run?.status === 'cancelled'
  }

  private runControllerKey(tenantId: string, runId: string) {
    return `${tenantId}:${runId}`
  }

  private registerNodeController(
    tenantId: string,
    runId: string,
    nodeId: string,
    controller: AbortController
  ) {
    const key = this.runControllerKey(tenantId, runId)
    const controllers = this.activeNodeControllers.get(key) ?? new Map<string, AbortController>()
    controllers.set(nodeId, controller)
    this.activeNodeControllers.set(key, controllers)
  }

  private unregisterNodeController(tenantId: string, runId: string, nodeId: string) {
    const key = this.runControllerKey(tenantId, runId)
    const controllers = this.activeNodeControllers.get(key)
    controllers?.delete(nodeId)
    if (controllers?.size === 0) this.activeNodeControllers.delete(key)
  }

  private abortRunNodes(tenantId: string, runId: string, reason: unknown) {
    const controllers = this.activeNodeControllers.get(this.runControllerKey(tenantId, runId))
    controllers?.forEach((controller) => controller.abort(reason))
  }

  private deadlineForRun(run: WorkPlannerRunDeadlineRow | WorkPlannerRunMaintenanceRow): Date | null {
    if (run.operation_deadline_at) return new Date(run.operation_deadline_at)
    if (run.plan_version === WORKPLANNER_PLAN_VERSION_V2) return null
    // The SQL CASE supplies this context exactly when neither earlier guard applies.
    const legacy = 'legacy_deadline' in run ? run.legacy_deadline! : run
    const deadlineAt = asRecord(legacy.metrics_json).deadline_at
    if (typeof deadlineAt === 'string') {
      const persisted = new Date(deadlineAt)
      if (!Number.isNaN(persisted.getTime())) return persisted
    }
    const plan = asRecord(legacy.plan_json) as unknown as WorkPlannerPlan
    return resolveWorkPlannerDeadline(
      {
        budget_profile: legacy.budget_profile as WorkPlannerBudgetProfile,
        metadata: asRecord(plan.metadata),
      },
      legacy.created_at instanceof Date ? legacy.created_at : new Date(legacy.created_at)
    )
  }

  private isRunDeadlineExceeded(run: WorkPlannerRunDeadlineRow | WorkPlannerRunMaintenanceRow, now = new Date()): boolean {
    const deadline = this.deadlineForRun(run)
    return deadline !== null && deadline.getTime() <= now.getTime()
  }

  private async scheduleEvidenceResearchReport(input: {
    tenantId: string
    runId: string
    workerId: string
    leaseGeneration: string | number | bigint
  }): Promise<void> {
    await (this.db as any).transaction().execute(async (transaction: any) => {
      // Serialize with cancellation, scope amendment and other invocation leases.
      const run = (await transaction.selectFrom('workplanner_run')
        .select(['capability_id', 'status', 'created_at', 'cancel_requested_at'])
        .where('tenant_id', '=', input.tenantId).where('id', '=', input.runId)
        .where('lease_owner', '=', input.workerId)
        .where('lease_generation', '=', input.leaseGeneration)
        .where('lease_until', '>', new Date())
        .forUpdate().executeTakeFirst()) as Parameters<typeof dueEvidenceResearchReportNode>[0]['run'] | undefined
      if (!run) return
      const nodes = (await transaction.selectFrom('workplanner_node')
        .select(['id', 'node_key', 'status', 'input_json', 'output_json'])
        .where('tenant_id', '=', input.tenantId).where('run_id', '=', input.runId)
        .where((builder: any) => builder.or([
          builder('node_key', 'in', ['request_normalization', 'source_partition', 'final_pack']),
          builder('node_key', 'like', 'research_report_%'),
        ])).execute()) as EvidenceResearchReportSchedulingNode[]
      const due = dueEvidenceResearchReportNode({ run, nodes, now: new Date() })
      if (!due) return
      await this.insertEvidenceResearchReportNode(transaction, input, due)
    })
  }

  private async insertEvidenceResearchReportNode(
    transaction: any,
    input: { tenantId: string; runId: string },
    due: NonNullable<ReturnType<typeof dueEvidenceResearchReportNode>>
  ): Promise<boolean> {
    const node = due.plan
    assertSafeWorkPlannerPersistedValue(node.input, 'report_snapshot.input')
    const inserted = await transaction.insertInto('workplanner_node').values({
      tenant_id: input.tenantId, run_id: input.runId,
      parent_node_id: due.parentNodeId,
      expansion_key: `report/${node.input.report_kind}/r${node.input.scope_revision}`,
      node_key: node.node_key, node_type: node.node_type,
      execution_pool: node.execution_pool,
      depends_on_json: jsonb([]), input_json: jsonb(node.input),
      status: 'queued', required: node.required, priority: node.priority,
      cost_class: node.cost_class, latency_class: node.latency_class,
      parallelizable: node.parallelizable, timeout_ms: node.timeout_ms,
      max_attempts: node.max_attempts,
      checkpoint_json: jsonb({}), metrics_json: jsonb({}),
      consecutive_no_progress_slices: 0,
    }).onConflict((conflict: any) =>
      conflict.columns(['run_id', 'node_key']).doNothing()
    ).returning('id').executeTakeFirst()
    return Boolean(inserted)
  }

  /** Recover a reviewed coverage report, without reopening any business work. */
  async requestEvidenceResearchReportRecovery(tenantId: string, runId: string): Promise<boolean> {
    return (this.db as any).transaction().execute(async (transaction: any) => {
      const run = (await transaction.selectFrom('workplanner_run')
        .select(['id', 'status', 'capability_id', 'created_at', 'requested_by', 'cancel_requested_at', 'operation_deadline_at'])
        .where('tenant_id', '=', tenantId).where('id', '=', runId)
        .forUpdate().executeTakeFirst()) as WorkPlannerRunRow | undefined
      if (!run || run.capability_id !== 'workspace.evidence-research' ||
          run.status !== 'failed' || run.cancel_requested_at ||
          (run.operation_deadline_at && new Date(run.operation_deadline_at).getTime() <= Date.now())) return false
      const evidence = await transaction.selectFrom('evidence_research_run')
        .select(['id', 'status', 'input_json', 'final_message_id'])
        .where('tenant_id', '=', tenantId).where('workplanner_run_id', '=', runId)
        .where('execution_strategy', '=', 'workplanner_v2').forUpdate().executeTakeFirst()
      if (!evidence || evidence.status === 'cancelled' || evidence.final_message_id) return false
      const nodes = (await transaction.selectFrom('workplanner_node')
        .select(['id', 'node_key', 'status', 'input_json', 'output_json', 'parent_node_id'])
        .where('tenant_id', '=', tenantId).where('run_id', '=', runId).execute()) as
        Array<EvidenceResearchReportSchedulingNode & Pick<WorkPlannerNodeRow, 'parent_node_id'>>
      const currentNodes = workPlannerNodesForCurrentEvidenceScope(nodes)
      if (currentNodes.some(node =>
        asRecord(node.input_json).operation !== 'evidence_research.report_snapshot' &&
        ACTIVE_NODE_STATUSES.includes(node.status as WorkPlannerNodeStatus))) return false
      const normalization = currentNodes.find(node => node.node_key === 'request_normalization')
      if (!normalization) return false
      const revision = workPlannerNodeScopeRevision(normalization.input_json)
      if (workPlannerNodeScopeRevision({ scope_revision: asRecord(evidence.input_json)._scope_revision }) !== revision) return false
      const due = dueEvidenceResearchReportNode({
        run: { ...run, status: 'running' }, nodes: currentNodes,
        now: new Date(new Date(run.created_at).getTime() + 60 * 60_000),
      })
      if (!due) return false
      // Zero findings still require a reviewed limitation/coverage report;
      // no absence of evidence may fall back to a bare technical failure.
      due.plan.input.report_background_continues = false
      if (!await this.insertEvidenceResearchReportNode(transaction, { tenantId, runId }, due)) return false
      await this.persistReportRecoveryIntent(transaction, { tenantId, runId,
        userId: run.requested_by, intentKey: `report-closing/r${revision}` })
      await transaction.updateTable('workplanner_run').set({
        status: 'queued', completed_at: null, lease_owner: null, lease_until: null,
        status_message: 'A closing report is being prepared from the preserved research state.',
      }).where('tenant_id', '=', tenantId).where('id', '=', runId)
        .where('status', '=', 'failed').execute()
      return true
    })
  }

  private async persistReportRecoveryIntent(transaction: Transaction<Database>, input: {
    tenantId: string; runId: string; userId: string | null; intentKey: string
  }): Promise<void> {
    // Reuse the durable outbox in the same transaction as the report node/run.
    // Merely setting a previously-started run to queued is not recoverable by
    // the delivered-initial-intent scan, which deliberately admits only untouched runs.
    const [{ getWorkPlannerQueue }, { WorkPlannerQueueOutboxService }] = await Promise.all([
      import('../queues'), import('./WorkPlannerQueueOutboxService'),
    ])
    await new WorkPlannerQueueOutboxService(getWorkPlannerQueue(), this.db)
      .persistRequestInTransaction(transaction, { ...input, trigger: 'recover' })
  }

  private async transitionDueContinuations(tenantId: string, runId: string): Promise<boolean> {
    const now = new Date()
    const due = (await (this.db as any)
      .selectFrom('workplanner_node')
      .selectAll()
      .where('tenant_id', '=', tenantId)
      .where('run_id', '=', runId)
      .where('status', '=', 'waiting_for_background')
      .where('run_after', '<=', now)
      .execute()) as WorkPlannerNodeRow[]
    let transitioned = false

    for (const node of due) {
      const continuation = readWorkPlannerContinuation(node.output_json)
      if (!continuation) {
        await (this.db as any)
          .updateTable('workplanner_node')
          .set({
            status: 'failed',
            error_json: jsonb({
              code: 'NODE_CONTINUATION_INVALID',
              message: 'Background work cannot resume without a valid continuation contract.',
              retryable: false,
            }),
            finished_at: now,
          })
          .where('tenant_id', '=', tenantId)
          .where('id', '=', node.id)
          .where('status', '=', 'waiting_for_background')
          .execute()
        continue
      }
      const updated = await (this.db as any)
        .updateTable('workplanner_node')
        .set({
          status: 'retry_scheduled',
          attempt: sql`GREATEST(attempt - 1, 0)`,
          error_json: null,
        })
        .where('tenant_id', '=', tenantId)
        .where('id', '=', node.id)
        .where('status', '=', 'waiting_for_background')
        .where('run_after', '<=', now)
        .returning(['id'])
        .executeTakeFirst()
      transitioned ||= Boolean(updated)
    }
    return transitioned
  }

  private async acquireRunLease(
    tenantId: string,
    runId: string,
    workerId: string,
    leaseMs: number,
    workerEnvironment: WorkPlannerEnvironment | null,
    workerReleaseSha: string | null
  ) {
    const now = new Date()
    const leaseUntil = new Date(now.getTime() + leaseMs)
    const updated = await (this.db as any)
      .updateTable('workplanner_run')
      .set({
        status: 'running',
        status_message: 'Executing planned work.',
        started_at: sql`COALESCE(started_at, ${now})`,
        lease_owner: workerId,
        lease_until: leaseUntil,
        lease_generation: sql`lease_generation + 1`,
        last_worker_environment: workerEnvironment,
        last_worker_release_sha: workerReleaseSha,
      })
      .where('tenant_id', '=', tenantId)
      .where('id', '=', runId)
      .where('status', 'in', ['queued', 'planning', 'running', 'partial', 'waiting_for_background'])
      .where((builder: any) =>
        builder.or([
          builder('lease_until', 'is', null),
          builder('lease_until', '<', now),
          builder('lease_owner', '=', workerId),
        ])
      )
      .returning(['id', 'lease_generation'])
      .executeTakeFirst()
    if (updated) {
      await this.appendEvent({
        tenantId,
        runId,
        category: 'liveness',
        eventType: 'workplanner.run.leased',
        status: 'running',
        detail: { worker_id: workerId },
      })
    }
    return updated as Pick<WorkPlannerRunRow, 'id' | 'lease_generation'> | undefined
  }

  private async releaseSettledRunLease(
    tenantId: string,
    runId: string,
    workerId: string,
    leaseGeneration: string | number | bigint
  ) {
    await (this.db as any).updateTable('workplanner_run')
      .set({ lease_owner: null, lease_until: null })
      .where('tenant_id', '=', tenantId)
      .where('id', '=', runId)
      .where('lease_owner', '=', workerId)
      .where('lease_generation', '=', leaseGeneration)
      .where('status', 'in', ['running', 'waiting_for_background'])
      .where(sql<boolean>`NOT EXISTS (
        SELECT 1 FROM workplanner_node
        WHERE tenant_id = ${tenantId} AND run_id = ${runId}
          AND status IN ('running', 'dispatched')
      )`)
      .execute()
  }

  private async claimReadyNodes(input: {
    tenantId: string
    runId: string
    workerId: string
    leaseMs: number
    limit: number
    parallelOnly?: boolean
  }): Promise<WorkPlannerNodeRow[]> {
    const now = new Date()
    const nodes = (await (this.db as any)
      .selectFrom('workplanner_node')
      .selectAll()
      .where('tenant_id', '=', input.tenantId)
      .where('run_id', '=', input.runId)
      .where('status', 'in', ['queued', 'retry_scheduled'])
      .where('run_after', '<=', now)
      .orderBy('priority', 'desc')
      .orderBy('run_after', 'asc')
      .orderBy('created_at', 'asc')
      .execute()) as WorkPlannerNodeRow[]
    for (const node of nodes) {
      if (node.node_type !== 'evidence_evaluation' || node.attempt !== 0 || node.started_at != null) continue
      const dependencies = chronologicalEvaluationAdmissionDependencies(
        node.node_key, asRecord(node.input_json), asStringList(node.depends_on_json)
      )
      if (!dependencies) continue
      try {
        await this.assertEvidenceResearchScopeCurrent(input.tenantId, input.runId, node)
      } catch (error) {
        if (error instanceof WorkPlannerError && error.code === 'NODE_LEASE_LOST') continue
        throw error
      }
      // Apply the current canonical admission contract to untouched legacy rows.
      // The normal dependency predicate below and all claim fences stay intact.
      const normalized = await (this.db as any).updateTable('workplanner_node')
        .set({ depends_on_json: jsonb(dependencies) })
        .where('tenant_id', '=', input.tenantId).where('run_id', '=', input.runId)
        .where('id', '=', node.id).where('status', 'in', ['queued', 'retry_scheduled'])
        .where('attempt', '=', 0).where('started_at', 'is', null)
        .where('lease_generation', '=', node.lease_generation)
        .where('input_json', '=', jsonb(node.input_json))
        .where('depends_on_json', '=', jsonb(node.depends_on_json))
        .returningAll().executeTakeFirst()
      if (normalized) node.depends_on_json = normalized.depends_on_json
    }
    const completed = new Set(
      nodes.filter((node) => node.status === 'completed').map((node) => node.node_key)
    )
    const allNodes = (await (this.db as any)
      .selectFrom('workplanner_node')
      .select(['node_key', 'status', 'required'])
      .where('tenant_id', '=', input.tenantId)
      .where('run_id', '=', input.runId)
      .execute()) as Array<Pick<WorkPlannerNodeRow, 'node_key' | 'status' | 'required'>>
    allNodes.forEach((node) => {
      if (node.status === 'completed' || (node.status === 'failed' && !node.required)) {
        completed.add(node.node_key)
      }
    })
    const ready = nodes.filter((node) =>
      workPlannerDependenciesSatisfied(asStringList(node.depends_on_json), completed)
    )
    const serial = input.parallelOnly ? undefined : ready.find((node) => !node.parallelizable)
    const parallel = ready.filter((node) => node.parallelizable)
    const first = parallel[0]
    // Research discovery continuations can stay ready for hours. Keep the first
    // priority slot, but let the oldest waiting lower stage share the batch.
    // The existing row-update trigger refreshes updated_at on claim/yield, so
    // document preparation and evaluation take turns without another cursor.
    let fair: WorkPlannerNodeRow | undefined
    let oldest = Infinity
    if (!serial && input.limit > 1 &&
        String(asRecord(first?.input_json).operation ?? '').startsWith('evidence_research.')) {
      for (const node of parallel) {
        const waitingSince = node.updated_at instanceof Date ? node.updated_at.getTime()
          : node.updated_at == null ? NaN : Date.parse(String(node.updated_at))
        if (node.node_type !== first.node_type && node.priority < first.priority &&
            String(asRecord(node.input_json).operation ?? '').startsWith('evidence_research.') &&
            Number.isFinite(waitingSince) && waitingSince < oldest) {
          fair = node
          oldest = waitingSince
        }
      }
    }
    const selected = (serial ? [serial] : fair
      ? [first, fair, ...parallel.filter((node) => node !== first && node !== fair)]
      : parallel).slice(
      0,
      input.limit
    )
    const claimed: WorkPlannerNodeRow[] = []

    for (const node of selected) {
      const updated = await (this.db as any)
        .updateTable('workplanner_node')
        .set({
          status: 'running',
          attempt: sql`attempt + 1`,
          started_at: sql`COALESCE(started_at, ${now})`,
          lease_owner: input.workerId,
          lease_until: new Date(now.getTime() + input.leaseMs),
          lease_generation: sql`lease_generation + 1`,
          error_json: null,
        })
        .where('tenant_id', '=', input.tenantId)
        .where('id', '=', node.id)
        .where('status', 'in', ['queued', 'retry_scheduled'])
        .where('run_after', '<=', now)
        .whereRef('attempt', '<', 'max_attempts')
        .returningAll()
        .executeTakeFirst()
      if (updated) {
        claimed.push(updated as WorkPlannerNodeRow)
        await this.appendEvent({
          tenantId: input.tenantId,
          runId: input.runId,
          nodeId: node.id,
          category: 'semantic_progress',
          eventType: 'workplanner.node.started',
          status: 'running',
          detail: {
            node_key: node.node_key,
            node_type: node.node_type,
            attempt: Number(updated.attempt),
          },
        })
      }
    }
    return claimed
  }

  private async loadDependencyOutputs(
    tenantId: string,
    runId: string,
    node: WorkPlannerNodeRow
  ): Promise<Record<string, Record<string, unknown>>> {
    const dependencies = asStringList(node.depends_on_json)
    if (dependencies.length === 0) return {}
    const rows = (await (this.db as any)
      .selectFrom('workplanner_node')
      .select(['node_key', 'status', 'output_json'])
      .where('tenant_id', '=', tenantId)
      .where('run_id', '=', runId)
      .where('node_key', 'in', dependencies)
      .execute()) as Array<Pick<WorkPlannerNodeRow, 'node_key' | 'status' | 'output_json'>>
    return collectDeclaredDependencyOutputs(dependencies, rows)
  }

  private async assertEvidenceResearchScopeCurrent(
    tenantId: string,
    plannerRunId: string,
    node: WorkPlannerNodeRow
  ): Promise<void> {
    const nodeInput = asRecord(node.input_json)
    const researchRunId = nodeInput.research_run_id
    const nodeRevision = workPlannerNodeScopeRevision(node.input_json)
    if (typeof researchRunId !== 'string' || !researchRunId) {
      throw new WorkPlannerError(
        'NODE_LEASE_LOST',
        'Evidence Research node is not bound to its current operation.',
        true
      )
    }
    const projection = await (this.db as any)
      .selectFrom('evidence_research_run')
      .select(['workplanner_run_id', 'input_json'])
      .where('tenant_id', '=', tenantId)
      .where('id', '=', researchRunId)
      .executeTakeFirst()
    const storedRevision = asRecord(projection?.input_json)._scope_revision
    const projectionRevision =
      storedRevision === undefined ? 0 : Number.isSafeInteger(storedRevision) ? storedRevision : -1
    if (
      !projection ||
      projection.workplanner_run_id !== plannerRunId ||
      projectionRevision !== nodeRevision
    ) {
      throw new WorkPlannerError(
        'NODE_LEASE_LOST',
        'Evidence Research node belongs to a superseded scope generation.',
        true
      )
    }
  }

  private async extendClaimedNodeLease(
    tenantId: string,
    node: WorkPlannerNodeRow,
    workerId: string,
    leaseMs: number,
    runLease?: { runId: string; generation: string | number | bigint }
  ): Promise<boolean> {
    if (runLease) {
      const owned = await (this.db as any).updateTable('workplanner_run')
        .set({ lease_until: new Date(Date.now() + leaseMs) })
        .where('tenant_id', '=', tenantId).where('id', '=', runLease.runId)
        .where('status', '=', 'running').where('lease_owner', '=', workerId)
        .where('lease_generation', '=', runLease.generation).returning('id').executeTakeFirst()
      if (!owned) return false
    }
    const updated = await (this.db as any)
      .updateTable('workplanner_node')
      .set({ lease_until: new Date(Date.now() + leaseMs) })
      .where('tenant_id', '=', tenantId)
      .where('id', '=', node.id)
      .where('status', 'in', ['running', 'dispatched'])
      .where('lease_owner', '=', workerId)
      .where('lease_generation', '=', node.lease_generation)
      .returning(['id'])
      .executeTakeFirst()
    return Boolean(updated)
  }

  private async dispatchClaimedNodeToSpecializedPool(input: {
    input: ProcessWorkPlannerRunInput
    node: WorkPlannerNodeRow
    requestedBy: string | null
    ingressReleaseSha: string | null
    sliceDeadline: Date
  }): Promise<void> {
    const dispatchPort = this.specializedDispatchPort
    if (!dispatchPort) return
    if (
      !input.ingressReleaseSha ||
      !/^[0-9a-f]{40}$/.test(input.ingressReleaseSha) ||
      input.node.execution_pool === 'coordinator'
    ) {
      await this.failClaimedNode(
        input.input.tenantId,
        input.input.runId,
        input.node,
        new WorkPlannerError(
          'PLAN_INVALID',
          'Specialized WorkPlanner dispatch requires exact ingress release provenance.'
        )
      )
      return
    }

    const coordinator = new WorkPlannerSpecializedPoolDispatchCoordinator({
      authority: this,
      dispatchPort,
    })
    await coordinator.dispatch({
      tenant_id: input.input.tenantId,
      user_id: input.requestedBy,
      run_id: input.input.runId,
      node_id: input.node.id,
      node_key: input.node.node_key,
      node_type: input.node.node_type as WorkPlannerNodePlan['node_type'],
      execution_pool: input.node.execution_pool as Exclude<WorkPlannerExecutionPool, 'coordinator'>,
      lease_owner: input.input.workerId,
      lease_generation: String(input.node.lease_generation),
      slice: {
        deadline_at: input.sliceDeadline.toISOString(),
        checkpoint_on_yield: true,
      },
      ingress_release_sha: input.ingressReleaseSha,
      checkpoint: asRecord(input.node.checkpoint_json),
    })
  }

  private async executeClaimedNode(
    input: ProcessWorkPlannerRunInput,
    node: WorkPlannerNodeRow,
    leaseMs: number,
    requestedBy: string | null,
    ingressReleaseSha: string | null,
    sliceDeadline: Date
  ) {
    if (await this.isCancellationRequested(input.tenantId, input.runId)) {
      await this.cancelClaimedNode(input.tenantId, input.runId, node)
      return
    }
    if (node.execution_pool !== 'coordinator' && this.specializedDispatchPort) {
      await this.dispatchClaimedNodeToSpecializedPool({
        input,
        node,
        requestedBy,
        ingressReleaseSha,
        sliceDeadline,
      })
      return
    }
    let executor: WorkPlannerNodeExecutor | null
    try {
      executor = resolveWorkPlannerNodeExecutor(
        this.executors,
        node.node_type as WorkPlannerNodePlan['node_type'],
        asRecord(node.input_json)
      )
    } catch (error) {
      await this.failClaimedNode(input.tenantId, input.runId, node, error)
      return
    }
    if (!executor) {
      await this.failClaimedNode(
        input.tenantId,
        input.runId,
        node,
        new WorkPlannerError(
          'NODE_EXECUTOR_UNAVAILABLE',
          `No WorkPlanner executor is available for node type ${node.node_type}.`
        )
      )
      return
    }

    const started = Date.now()
    const controller = new AbortController()
    this.registerNodeController(input.tenantId, input.runId, node.id, controller)
    node.metrics_json = { ...asRecord(node.metrics_json) }
    const watchdog = createWorkPlannerNodeWatchdog({
      controller,
      longRunning: isLongRunningResearchNode(node),
      timeoutMs: node.timeout_ms,
      metrics: node.metrics_json as Record<string, unknown>,
      resumeAfterWait: Boolean(readWorkPlannerContinuation(node.output_json)),
    })
    const sliceTimeout = isLongRunningResearchNode(node)
      ? undefined
      : setTimeout(
          () => {
            controller.abort(
              new WorkPlannerError(
                'SLICE_DEADLINE_REACHED',
                'The bounded WorkPlanner worker slice reached its checkpoint boundary.',
                true
              )
            )
          },
          Math.max(0, sliceDeadline.getTime() - Date.now())
        )
    let runLease: { runId: string; generation: string | number | bigint } | undefined
    let maintenanceRunning = false
    let nextLeaseExtensionAt = Date.now() + Math.max(1_000, Math.floor(leaseMs / 3))
    const maintenanceInterval = setInterval(
      async () => {
        if (maintenanceRunning || controller.signal.aborted) return
        maintenanceRunning = true
        try {
          const run = await this.getRunMaintenanceRow(input.tenantId, input.runId)
          if (!run || run.status === 'cancel_requested' || run.status === 'cancelled') {
            controller.abort(new DOMException('Cancellation requested.', 'AbortError'))
            return
          }
          if (this.isRunDeadlineExceeded(run)) {
            controller.abort(
              new WorkPlannerError(
                'RUN_DEADLINE_EXCEEDED',
                'The WorkPlanner run reached its deadline.',
                false
              )
            )
            return
          }
          if (Date.now() < nextLeaseExtensionAt) return
          const extended = await this.extendClaimedNodeLease(
            input.tenantId,
            node,
            input.workerId,
            leaseMs,
            runLease
          )
          if (!extended) {
            controller.abort(
              new WorkPlannerError(
                'NODE_LEASE_LOST',
                'The WorkPlanner node lease fence is no longer current.',
                true
              )
            )
            return
          }
          nextLeaseExtensionAt = Date.now() + Math.max(1_000, Math.floor(leaseMs / 3))
        } catch (error) {
          controller.abort(error)
        } finally {
          maintenanceRunning = false
        }
      },
      Math.min(1_000, Math.max(250, Math.floor(leaseMs / 10)))
    )

    try {
      const continuation = readWorkPlannerContinuation(node.output_json)
      const executingRun = await this.getRunRow(input.tenantId, input.runId)
      if (isLongRunningResearchNode(node)) {
        if (executingRun?.lease_owner !== input.workerId) {
          throw new WorkPlannerError('NODE_LEASE_LOST', 'The executing research invocation lost its run lease.', true)
        }
        runLease = { runId: input.runId, generation: executingRun.lease_generation }
      }
      if (executingRun?.capability_id === 'workspace.evidence-research') {
        await this.assertEvidenceResearchScopeCurrent(input.tenantId, input.runId, node)
      }
      const dependencyOutputs = await this.loadDependencyOutputs(input.tenantId, input.runId, node)
      const persistedInput = asRecord(node.input_json)
      const context: WorkPlannerNodeExecutionContext = {
        tenantId: input.tenantId,
        requestedBy,
        runId: input.runId,
        nodeId: node.id,
        leaseOwner: input.workerId,
        leaseGeneration: node.lease_generation,
        nodeKey: node.node_key,
        nodeType: node.node_type as WorkPlannerNodePlan['node_type'],
        attempt: node.attempt,
        input: executingRun
          ? executionInputWithFinishMarker(
              executingRun,
              overlayWorkPlannerExecutionPolicy({
                capabilityId: executingRun.capability_id,
                nodeInput: persistedInput,
                runCoverage: executingRun.coverage_json,
              })
            )
          : overlayWorkPlannerExecutionPolicy({
              capabilityId: '',
              nodeInput: persistedInput,
              runCoverage: undefined,
            }),
        dependencyOutputs,
        continuation,
        checkpoint: asRecord(node.checkpoint_json),
        sliceDeadlineAt: sliceDeadline,
        operationDeadlineAt: executingRun ? this.deadlineForRun(executingRun) : null,
        runStartedAt: executingRun ? new Date(executingRun.created_at) : undefined,
        signal: controller.signal,
        measureStage: watchdog.measureStage,
        isCancellationRequested: () => this.isCancellationRequested(input.tenantId, input.runId),
        expandChildren: async (children) => {
          const expanded = await watchdog.measureStage('expand_children', () =>
            this.expandNodeChildren({
              tenantId: input.tenantId,
              runId: input.runId,
              parentNodeId: node.id,
              parentLeaseOwner: input.workerId,
              parentLeaseGeneration: node.lease_generation,
              ...(executingRun?.capability_id === 'workspace.evidence-research'
                ? { scopeRevision: workPlannerNodeScopeRevision(node.input_json) }
                : {}),
              children,
            })
          )
          return {
            inserted_node_count: expanded.inserted_node_count,
            refused_node_keys: expanded.refused_node_keys,
          }
        },
        checkpointProgress: (checkpoint) =>
          watchdog.measureStage('checkpoint', () =>
            this.checkpointNodeProgress({
              tenantId: input.tenantId,
              runId: input.runId,
              nodeId: node.id,
              workerId: input.workerId,
              leaseGeneration: node.lease_generation,
              ...checkpoint,
              ...(isLongRunningResearchNode(node) ? { metrics: asRecord(node.metrics_json) } : {}),
            })
          ),
      }
      const execution = dispatchWorkPlannerNodeExecution(executor, context)
      let result: WorkPlannerNodeExecutionResult = await raceWithAbortSignal(
        execution,
        controller.signal
      )
      if (result.status === 'waiting_for_background') {
        const progressState = await (this.db as any)
          .selectFrom('workplanner_node')
          .select(['checkpoint_json', 'consecutive_no_progress_slices'])
          .where('tenant_id', '=', input.tenantId)
          .where('run_id', '=', input.runId)
          .where('id', '=', node.id)
          .where('status', 'in', ['running', 'dispatched'])
          .where('lease_owner', '=', input.workerId)
          .where('lease_generation', '=', node.lease_generation)
          .executeTakeFirst()
        if (!isLongRunningResearchNode(node) && Number(progressState?.consecutive_no_progress_slices ?? 0) >= 3) {
          result = {
            status: 'waiting_for_user',
            output: {
              ...result.output,
              checkpoint_reason: 'circuit_breaker_open',
              requires_operation_decision: true,
              checkpoint: asRecord(progressState?.checkpoint_json),
            },
            coverage: {
              ...(result.coverage ?? {}),
              status: 'blocked',
              blocked_reason: 'circuit_breaker_open',
              requires_operation_decision: true,
            },
            safe_detail: {
              ...(result.safe_detail ?? {}),
              checkpoint_reason: 'circuit_breaker_open',
              requires_operation_decision: true,
            },
          }
        }
      }
      assertSafeWorkPlannerPersistedValue(result.output, `node.${node.node_key}.output`)
      assertSafeWorkPlannerPersistedValue(
        result.safe_detail ?? {},
        `node.${node.node_key}.safe_detail`
      )
      if (await this.isCancellationRequested(input.tenantId, input.runId)) {
        await this.cancelClaimedNode(input.tenantId, input.runId, node)
        return
      }
      await this.completeClaimedNode(
        input.tenantId,
        input.runId,
        node,
        result,
        Date.now() - started
      )
    } catch (error) {
      if (error instanceof WorkPlannerError && error.code === 'SLICE_DEADLINE_REACHED') {
        await this.softYieldClaimedNode(
          input.tenantId,
          input.runId,
          node,
          sliceDeadline,
          Date.now() - started
        )
      } else if (error instanceof WorkPlannerError && error.code === 'RUN_DEADLINE_EXCEEDED') {
        await this.timeOutRun(input.tenantId, input.runId)
      } else if (await this.isCancellationRequested(input.tenantId, input.runId)) {
        await this.cancelClaimedNode(input.tenantId, input.runId, node)
      } else {
        await this.failClaimedNode(input.tenantId, input.runId, node, error, Date.now() - started)
      }
    } finally {
      watchdog.stop()
      clearTimeout(sliceTimeout)
      clearInterval(maintenanceInterval)
      this.unregisterNodeController(input.tenantId, input.runId, node.id)
    }
  }

  private async completeClaimedNode(
    tenantId: string,
    runId: string,
    node: WorkPlannerNodeRow,
    result: WorkPlannerNodeExecutionResult,
    durationMs: number
  ) {
    if (result.status === 'waiting_for_background' && asRecord(node.metrics_json).liveness) {
      asRecord(asRecord(node.metrics_json).liveness).suspended_at = new Date().toISOString()
    }
    const status = result.status === 'completed' ? 'completed' : result.status
    if (result.status === 'waiting_for_user') {
      const parked = await this.parkEvidenceResearchNodeForInput({
        tenantId,
        runId,
        nodeId: node.id,
        leaseOwner: node.lease_owner,
        leaseGeneration: node.lease_generation,
        expectedNodeStatus: 'running',
        result,
        durationMs,
      })
      if (parked) return
    }
    const continuation =
      result.status === 'waiting_for_background'
        ? readWorkPlannerContinuation({ [CONTINUATION_OUTPUT_KEY]: result.continuation })
        : null
    if (result.status === 'waiting_for_background' && !continuation) {
      throw new WorkPlannerError(
        'NODE_CONTINUATION_INVALID',
        'Background work requires a valid continuation token and resume_at timestamp.'
      )
    }
    const persistedOutput = continuation
      ? { ...result.output, [CONTINUATION_OUTPUT_KEY]: continuation }
      : result.output
    assertSafeWorkPlannerPersistedValue(persistedOutput, `node.${node.node_key}.persisted_output`)
    const updated = await (this.db as any)
      .updateTable('workplanner_node')
      .set({
        status,
        output_json: jsonb(persistedOutput),
        metrics_json: jsonb({ ...asRecord(node.metrics_json), duration_ms: durationMs }),
        run_after: continuation ? new Date(continuation.resume_at) : node.run_after,
        lease_owner: null,
        lease_until: null,
        finished_at: status === 'completed' ? new Date() : null,
      })
      .where('tenant_id', '=', tenantId)
      .where('id', '=', node.id)
      .where('status', '=', 'running')
      .where('lease_owner', '=', node.lease_owner)
      .where('lease_generation', '=', node.lease_generation)
      .returningAll()
      .executeTakeFirst()
    if (!updated) return
    await this.appendEvent({
      tenantId,
      runId,
      nodeId: node.id,
      category: 'semantic_progress',
      eventType:
        status === 'completed'
          ? 'workplanner.node.completed'
          : status === 'waiting_for_user'
            ? 'workplanner.node.needs_input'
            : 'workplanner.node.waiting_for_background',
      status,
      detail: { node_key: node.node_key, duration_ms: durationMs, ...(result.safe_detail ?? {}) },
      coverage: result.coverage ?? {},
    })
  }

  /**
   * Persist an Evidence Research no-progress park with its canonical Ask and human_question wait.
   * The wait references the original canonical runtime run, while the node and research rows stay
   * in their existing WorkPlanner/Evidence Research ownership. This deliberately does not change
   * the foreground chat session status or reopen that turn.
   */
  private async parkEvidenceResearchNodeForInput(input: {
    tenantId: string
    runId: string
    nodeId: string
    leaseOwner: string | null
    leaseGeneration: string | number | bigint
    expectedNodeStatus: 'running' | 'dispatched'
    result: Extract<WorkPlannerNodeExecutionResult, { status: 'completed' | 'waiting_for_user' }>
    durationMs: number
    workerEnvironment?: WorkPlannerEnvironment
    workerReleaseSha?: string
  }): Promise<WorkPlannerNodeSnapshot | null> {
    if (input.result.status !== 'waiting_for_user') {
      throw new WorkPlannerError(
        'PLAN_INVALID',
        'Evidence Research input parking requires a waiting-for-user result.'
      )
    }
    const leaseGeneration = Number(input.leaseGeneration)
    if (!Number.isSafeInteger(leaseGeneration) || leaseGeneration < 0) {
      throw new WorkPlannerError('NODE_LEASE_LOST', 'The node lease generation is invalid.', false)
    }
    const transactionResult = await (this.db as any)
      .transaction()
      .execute(async (transaction: any) => {
        const fence = await this.lockEvidenceResearchFinishFenceInTransaction(
          transaction,
          input.tenantId,
          input.runId
        )
        if (fence.run.capability_id !== 'workspace.evidence-research') return null
        if (typeof input.leaseOwner !== 'string' || input.leaseOwner.length === 0) {
          throw new WorkPlannerError(
            'NODE_LEASE_LOST',
            'Evidence Research input parking requires its active node lease owner.',
            true
          )
        }
        const leaseOwner = input.leaseOwner
        if (
          !fence.run.parent_broker_run_id ||
          fence.run.status === 'cancel_requested' ||
          TERMINAL_RUN_STATUSES.has(runStatus(fence.run.status))
        ) {
          throw new WorkPlannerError(
            'NODE_LEASE_LOST',
            'A terminal or cancelling Evidence Research run rejects input parking.',
            false
          )
        }
        const node = fence.nodes.find((candidate) => candidate.id === input.nodeId)
        const dateClarification = node?.node_type === 'request_normalization' &&
          asRecord(node.input_json).operation === 'evidence_research.request_normalization' &&
          input.result.output.checkpoint_reason === 'date_range_invalid' &&
          typeof input.result.output.clarification_question === 'string' &&
          input.result.output.clarification_question.trim().length > 0 &&
          input.result.output.clarification_question.length <= 1_200
        const noProgressClarification = node && node.consecutive_no_progress_slices >= 3 &&
          input.result.output.checkpoint_reason === 'circuit_breaker_open'
        if (
          !node ||
          node.status !== input.expectedNodeStatus ||
          node.lease_owner !== leaseOwner ||
          !Number.isSafeInteger(Number(node.lease_generation)) ||
          Number(node.lease_generation) !== leaseGeneration ||
          !(dateClarification || noProgressClarification)
        ) {
          throw new WorkPlannerError(
            'NODE_LEASE_LOST',
            'The Evidence Research input request lost its current node fence.',
            false
          )
        }
        const broker = await transaction
          .selectFrom('tool_broker_run')
          .selectAll()
          .where('tenant_id', '=', input.tenantId)
          .where('id', '=', fence.run.parent_broker_run_id)
          .forUpdate()
          .executeTakeFirst()
        if (
          !broker ||
          broker.surface !== 'chat' ||
          broker.capability_id !== 'workspace.evidence-research' ||
          !broker.agent_session_id ||
          !broker.agent_session_run_id
        ) {
          throw new WorkPlannerError(
            'PLAN_INVALID',
            'Evidence Research input requires its exact chat Broker binding.'
          )
        }
        const evidence = await transaction
          .selectFrom('evidence_research_run')
          .select([
            'id',
            'thread_id',
            'chat_turn_id',
            'source_message_id',
            'tool_broker_run_id',
            'workplanner_run_id',
            'execution_strategy',
            'input_json',
          ])
          .where('tenant_id', '=', input.tenantId)
          .where('workplanner_run_id', '=', input.runId)
          .forUpdate()
          .executeTakeFirst()
        const nodeScopeRevision = workPlannerNodeScopeRevision(node.input_json)
        const inputScopeRevision = asRecord(evidence?.input_json)._scope_revision
        const scopeRevision =
          typeof inputScopeRevision === 'number' && Number.isSafeInteger(inputScopeRevision)
            ? inputScopeRevision
            : 0
        const origin = evidence
          ? await agentSessionRepository.getBrokerWorkPlannerOrigin({ tenantId: input.tenantId, trx: transaction as never }, { runId: broker.agent_session_run_id, sessionId: broker.agent_session_id, turnId: evidence.chat_turn_id, threadId: evidence.thread_id, messageId: evidence.source_message_id })
          : null
        if (
          !evidence ||
          !origin ||
          evidence.execution_strategy !== 'workplanner_v2' ||
          evidence.workplanner_run_id !== input.runId ||
          evidence.tool_broker_run_id !== broker.id ||
          !evidence.thread_id ||
          nodeScopeRevision !== scopeRevision
        ) {
          throw new WorkPlannerError(
            'PLAN_INVALID',
            'Evidence Research input no longer matches its current run and scope binding.'
          )
        }
        const { agentSessionService } = await import('../services/AgentSessionService')
        const ask = await agentSessionService.createWorkPlannerInputAskInTransaction(
          {
            tenantId: input.tenantId,
            sessionId: broker.agent_session_id,
            agentSessionRunId: broker.agent_session_run_id,
            threadId: evidence.thread_id,
            researchRunId: evidence.id,
            workPlannerRunId: input.runId,
            brokerRunId: broker.id,
            nodeId: node.id,
            leaseGeneration,
            scopeRevision,
            question:
              dateClarification
                ? String(input.result.output.clarification_question)
                : 'Die Recherche kommt innerhalb ihres aktuellen Umfangs nicht weiter. Ergänzen Sie bitte eine Klarstellung, damit sie fortgesetzt werden kann; vorhandene Quellen und Filter bleiben unverändert.',
          },
          transaction
        )
        const now = new Date()
        const updatedNode = await transaction
          .updateTable('workplanner_node')
          .set({
            status: 'waiting_for_user',
            output_json: jsonb(input.result.output),
            metrics_json: jsonb({ duration_ms: Math.max(0, Math.floor(input.durationMs)) }),
            lease_owner: null,
            lease_until: null,
            dispatched_at: null,
            finished_at: null,
          })
          .where('tenant_id', '=', input.tenantId)
          .where('run_id', '=', input.runId)
          .where('id', '=', input.nodeId)
          .where('status', '=', input.expectedNodeStatus)
          .where('lease_owner', '=', leaseOwner)
          .where('lease_generation', '=', leaseGeneration)
          .returningAll()
          .executeTakeFirst()
        if (!updatedNode) {
          throw new WorkPlannerError(
            'NODE_LEASE_LOST',
            'The Evidence Research input request lost its node lease during persistence.',
            true
          )
        }
        await transaction
          .updateTable('workplanner_run')
          .set({
            status: 'waiting_for_user',
            status_message: 'Evidence Research is waiting for a user clarification.',
            last_checkpoint_at: now,
            updated_at: now,
            ...(input.workerEnvironment
              ? { last_worker_environment: input.workerEnvironment }
              : {}),
            ...(input.workerReleaseSha ? { last_worker_release_sha: input.workerReleaseSha } : {}),
          })
          .where('tenant_id', '=', input.tenantId)
          .where('id', '=', input.runId)
          .execute()
        await this.stampOwningBrokerRunProgress(input.tenantId, input.runId, now, transaction)
        await transaction
          .insertInto('workplanner_event')
          .values({
            tenant_id: input.tenantId,
            run_id: input.runId,
            node_id: input.nodeId,
            category: 'semantic_progress',
            event_type: 'workplanner.node.needs_input',
            status: 'waiting_for_user',
            safe_detail_json: jsonb({
              checkpoint_reason: input.result.output.checkpoint_reason,
              input_request_id: ask.wait.requestId,
              lease_generation: leaseGeneration,
              scope_revision: scopeRevision,
              ...(input.workerEnvironment ? { worker_environment: input.workerEnvironment } : {}),
              ...(input.workerReleaseSha ? { worker_release_sha: input.workerReleaseSha } : {}),
            }),
            coverage_json: jsonb(input.result.coverage ?? {}),
          })
          .execute()
        return { node: snapshotNode(updatedNode), openedWaitEvent: ask.openedWaitEvent }
      })
    if (!transactionResult) return null
    if (transactionResult.openedWaitEvent) {
      await fanoutRuntimeEvent(transactionResult.openedWaitEvent, {
        fanout: createRuntimeEventDualWriteFanout(this.db),
        onFanoutError: createRuntimeEventFanoutErrorReporter('workplanner_input_wait_opened'),
      })
    }
    return transactionResult.node
  }

  private async softYieldClaimedNode(
    tenantId: string,
    runId: string,
    node: WorkPlannerNodeRow,
    sliceDeadline: Date,
    durationMs: number
  ) {
    const checkpointedAt = new Date()
    const updated = await (this.db as any)
      .updateTable('workplanner_node')
      .set({
        status: 'retry_scheduled',
        attempt: sql`GREATEST(attempt - 1, 0)`,
        run_after: checkpointedAt,
        lease_owner: null,
        lease_until: null,
        dispatched_at: null,
        metrics_json: jsonb({
          ...asRecord(node.metrics_json),
          last_slice_duration_ms: durationMs,
          last_slice_yielded_at: checkpointedAt.toISOString(),
        }),
      })
      .where('tenant_id', '=', tenantId)
      .where('id', '=', node.id)
      .where('status', 'in', ['running', 'dispatched'])
      .where('lease_owner', '=', node.lease_owner)
      .where('lease_generation', '=', node.lease_generation)
      .returning(['id'])
      .executeTakeFirst()
    if (!updated) return
    await (this.db as any)
      .updateTable('workplanner_run')
      .set({ last_checkpoint_at: checkpointedAt })
      .where('tenant_id', '=', tenantId)
      .where('id', '=', runId)
      .execute()
    await this.appendEvent({
      tenantId,
      runId,
      nodeId: node.id,
      category: 'liveness',
      eventType: 'workplanner.node.slice_yielded',
      status: 'retry_scheduled',
      detail: {
        node_key: node.node_key,
        slice_deadline_at: sliceDeadline.toISOString(),
        checkpoint_preserved: true,
        terminalized: false,
      },
    })
  }

  private async failClaimedNode(
    tenantId: string,
    runId: string,
    node: WorkPlannerNodeRow,
    error: unknown,
    durationMs = 0
  ) {
    const safe = workPlannerNodeFailure(error)
    const retryable = shouldRetryNodeFailure(node, safe)
    const status = retryable ? 'retry_scheduled' : 'failed'
    const retryDelayMs = Math.min(30_000, 1_000 * 2 ** Math.max(0, node.attempt - 1))
    const updated = await (this.db as any)
      .updateTable('workplanner_node')
      .set({
        status,
        error_json: jsonb(safe),
        metrics_json: jsonb({ ...asRecord(node.metrics_json), duration_ms: durationMs }),
        run_after: retryable ? new Date(Date.now() + retryDelayMs) : node.run_after,
        lease_owner: null,
        lease_until: null,
        finished_at: retryable ? null : new Date(),
      })
      .where('tenant_id', '=', tenantId)
      .where('id', '=', node.id)
      .where('status', '=', 'running')
      .where('lease_owner', '=', node.lease_owner)
      .where('lease_generation', '=', node.lease_generation)
      .returningAll()
      .executeTakeFirst()
    if (!updated) return
    await this.appendEvent({
      tenantId,
      runId,
      nodeId: node.id,
      category: 'diagnostic',
      eventType: retryable ? 'workplanner.node.retry_scheduled' : 'workplanner.node.failed',
      status,
      detail: {
        node_key: node.node_key,
        error_code: safe.code,
        retryable,
        duration_ms: durationMs,
      },
    })
  }

  private async cancelClaimedNode(tenantId: string, runId: string, node: WorkPlannerNodeRow) {
    const updated = await (this.db as any)
      .updateTable('workplanner_node')
      .set({ status: 'cancelled', lease_owner: null, lease_until: null, finished_at: new Date() })
      .where('tenant_id', '=', tenantId)
      .where('id', '=', node.id)
      .where('status', '=', 'running')
      .where('lease_owner', '=', node.lease_owner)
      .where('lease_generation', '=', node.lease_generation)
      .returning(['id'])
      .executeTakeFirst()
    if (!updated) return
    await this.appendEvent({
      tenantId,
      runId,
      nodeId: node.id,
      category: 'semantic_progress',
      eventType: 'workplanner.node.cancelled',
      status: 'cancelled',
      detail: { node_key: node.node_key },
    })
  }

  private async timeOutRun(tenantId: string, runId: string): Promise<WorkPlannerRunSnapshot> {
    const outcome = await (this.db as any).transaction().execute(async (transaction: any) => {
      const run = (await transaction
        .selectFrom('workplanner_run')
        .selectAll()
        .where('tenant_id', '=', tenantId)
        .where('id', '=', runId)
        .forUpdate()
        .executeTakeFirst()) as WorkPlannerRunRow | undefined
      if (!run) throw new WorkPlannerError('RUN_NOT_FOUND', 'WorkPlanner run not found.')
      if (run.status === 'cancel_requested') return 'finalize' as const
      if (TERMINAL_RUN_STATUSES.has(runStatus(run.status)) || !this.isRunDeadlineExceeded(run)) {
        return 'status' as const
      }

      const now = new Date()
      await transaction
        .updateTable('workplanner_node')
        .set({
          status: 'skipped',
          error_json: jsonb({
            code: 'RUN_DEADLINE_EXCEEDED',
            message: 'The node did not complete before the WorkPlanner run deadline.',
            retryable: false,
          }),
          lease_owner: null,
          lease_until: null,
          finished_at: now,
        })
        .where('tenant_id', '=', tenantId)
        .where('run_id', '=', runId)
        .where('status', 'in', ACTIVE_NODE_STATUSES)
        .execute()

      const nodes = (await transaction
        .selectFrom('workplanner_node')
        .select(WORKPLANNER_NODE_RESULT_COLUMNS)
        .where('tenant_id', '=', tenantId)
        .where('run_id', '=', runId)
        .orderBy('created_at', 'asc')
        .execute()) as WorkPlannerNodeResultRow[]
      const partial = buildWorkPlannerPartialResult(nodes, 'timed_out')
      const updated = await transaction
        .updateTable('workplanner_run')
        .set({
          status: 'timed_out',
          status_message: 'The run reached its deadline; partial evidence and gaps are available.',
          partial_result_json: jsonb(partial),
          final_result_json: jsonb(partial),
          coverage_json: terminalWorkPlannerCoverageJson({
            completedNodeCount: partial.completed_nodes.length,
            failedNodeCount: partial.failed_nodes.length,
            coverageGaps: partial.coverage_gaps,
          }),
          metrics_json: jsonb({ ...asRecord(run.metrics_json), timed_out_at: now.toISOString() }),
          lease_owner: null,
          lease_until: null,
          completed_at: now,
        })
        .where('tenant_id', '=', tenantId)
        .where('id', '=', runId)
        .where('status', '=', run.status)
        .returning(['id'])
        .executeTakeFirst()
      if (updated) {
        await this.appendEvent(
          {
            tenantId,
            runId,
            category: 'terminal',
            eventType: 'workplanner.run.timed_out',
            status: 'timed_out',
            detail: {
              completed_nodes: partial.completed_nodes.length,
              coverage_gap_count: partial.coverage_gaps.length,
              partial_evidence_available: partial.usable_evidence.some(
                (item) => item.refs.length > 0
              ),
            },
          },
          transaction
        )
      }
      return updated ? ('timed_out' as const) : ('status' as const)
    })
    if (outcome === 'finalize') return this.finalize(tenantId, runId)
    if (outcome === 'timed_out') {
      this.abortRunNodes(
        tenantId,
        runId,
        new WorkPlannerError(
          'RUN_DEADLINE_EXCEEDED',
          'The WorkPlanner run reached its deadline.',
          false
        )
      )
    }
    return this.getStatus(tenantId, runId)
  }

  private async finalize(tenantId: string, runId: string): Promise<WorkPlannerRunSnapshot> {
    const outcome = await (this.db as any).transaction().execute(async (transaction: any) => {
      const run = (await transaction
        .selectFrom('workplanner_run')
        .selectAll()
        .where('tenant_id', '=', tenantId)
        .where('id', '=', runId)
        .forUpdate()
        .executeTakeFirst()) as WorkPlannerRunRow | undefined
      if (!run) throw new WorkPlannerError('RUN_NOT_FOUND', 'WorkPlanner run not found.')
      if (TERMINAL_RUN_STATUSES.has(runStatus(run.status))) return 'status' as const
      if (run.status !== 'cancel_requested' && this.isRunDeadlineExceeded(run)) {
        return 'timeout' as const
      }
      if (run.status !== 'cancel_requested') {
        await this.reopenNodesIncorrectlySkippedByOptionalDependencies(tenantId, runId, transaction)
        await this.skipNodesBlockedByFailedDependencies(tenantId, runId, transaction)
      }
      const nodes = (await transaction
        .selectFrom('workplanner_node')
        .select(WORKPLANNER_NODE_RESULT_COLUMNS)
        .where('tenant_id', '=', tenantId)
        .where('run_id', '=', runId)
        .orderBy('created_at', 'asc')
        .execute()) as WorkPlannerNodeResultRow[]

      let nextStatus: WorkPlannerRunStatus = runStatus(run.status)
      if (run.status === 'cancel_requested') {
        nextStatus = 'cancelled'
      } else {
        const currentNodes = workPlannerNodesForCurrentEvidenceScope(nodes)
        const active = currentNodes.filter((node) => ACTIVE_NODE_STATUSES.includes(node.status))
        const requiredFailure = currentNodes.some(
          (node) => node.status === 'failed' && node.required
        )
        const optionalFailure = currentNodes.some(
          (node) => node.status === 'failed' && !node.required
        )
        const waitingForInput = currentNodes.some((node) => node.status === 'waiting_for_user')
        const waitingForBackground = currentNodes.some(
          (node) => node.status === 'waiting_for_background' || node.status === 'retry_scheduled'
        )
        const activeReport = active.some(node =>
          asRecord(node.input_json).operation === 'evidence_research.report_snapshot')
        // A failed source/synthesis branch must not revoke the lease fence of
        // the one report node recovering the already-persisted partial result.
        if (requiredFailure && !activeReport) nextStatus = 'failed'
        else if (waitingForInput) nextStatus = 'waiting_for_user'
        else if (waitingForBackground) nextStatus = 'waiting_for_background'
        else if (active.length > 0) nextStatus = 'running'
        else if (
          asRecord(asRecord(run.metrics_json).finish_now).schema ===
          'sara.evidence-research.finish-now.v1'
        )
          nextStatus = 'partial'
        else if (optionalFailure) nextStatus = 'partial'
        else nextStatus = 'completed'
      }

      const partial = buildWorkPlannerPartialResult(
        workPlannerNodesForCurrentEvidenceScope(nodes),
        nextStatus === 'completed'
          ? 'completed'
          : nextStatus === 'failed'
            ? 'failed'
            : nextStatus === 'cancelled'
              ? 'cancelled'
              : nextStatus === 'waiting_for_user'
                ? 'waiting_for_user'
                : nextStatus === 'waiting_for_background'
                  ? 'waiting_for_background'
                  : 'partial'
      )
      const terminal = TERMINAL_RUN_STATUSES.has(nextStatus)
      const updated = await transaction
        .updateTable('workplanner_run')
        .set({
          status: nextStatus,
          status_message:
            nextStatus === 'completed'
              ? 'Planned work completed.'
              : nextStatus === 'partial'
                ? 'Planned work completed with optional branch gaps.'
                : nextStatus === 'waiting_for_user'
                  ? 'A clarification is required before planned work can continue.'
                  : nextStatus === 'waiting_for_background'
                    ? 'Planned work is continuing in the background.'
                    : nextStatus === 'cancelled'
                      ? 'Planned work was cancelled.'
                      : nextStatus === 'failed'
                        ? 'A required planned branch failed.'
                        : 'Planned work is active.',
          partial_result_json: jsonb(partial),
          final_result_json: terminal ? jsonb(partial) : null,
          coverage_json: terminalWorkPlannerCoverageJson({
            completedNodeCount: partial.completed_nodes.length,
            failedNodeCount: partial.failed_nodes.length,
            coverageGaps: partial.coverage_gaps,
          }),
          lease_owner: terminal ? null : run.lease_owner,
          lease_until: terminal ? null : run.lease_until,
          completed_at: terminal ? new Date() : null,
        })
        .where('tenant_id', '=', tenantId)
        .where('id', '=', runId)
        .where('status', '=', run.status)
        .returningAll()
        .executeTakeFirst()
      if (updated && terminal && run.status !== nextStatus) {
        await this.appendEvent(
          {
            tenantId,
            runId,
            category: 'terminal',
            eventType: `workplanner.run.${nextStatus}`,
            status: nextStatus,
            detail: {
              completed_nodes: partial.completed_nodes.length,
              failed_nodes: partial.failed_nodes.length,
              coverage_gap_count: partial.coverage_gaps.length,
            },
          },
          transaction
        )
      }
      return 'status' as const
    })
    if (outcome === 'timeout') return this.timeOutRun(tenantId, runId)
    return this.getStatus(tenantId, runId)
  }

  private async skipNodesBlockedByFailedDependencies(
    tenantId: string,
    runId: string,
    database: Kysely<Database> = this.db
  ) {
    const nodes = (await (database as any)
      .selectFrom('workplanner_node')
      .select(WORKPLANNER_NODE_DEPENDENCY_COLUMNS)
      .where('tenant_id', '=', tenantId)
      .where('run_id', '=', runId)
      .where('status', 'in', WORKPLANNER_NODE_DEPENDENCY_STATUSES)
      .execute()) as WorkPlannerNodeDependencyRow[]
    const blockedKeys = resolveDependencyBlockedNodeKeys(nodes)
    if (blockedKeys.size === 0) return

    const blocked = nodes.filter((node) => blockedKeys.has(node.node_key))
    for (const node of blocked) {
      const updated = await (database as any)
        .updateTable('workplanner_node')
        .set({
          status: 'skipped',
          error_json: jsonb({
            code: 'DEPENDENCY_FAILED',
            message: 'A required dependency did not complete.',
            retryable: false,
          }),
          lease_owner: null,
          lease_until: null,
          finished_at: new Date(),
        })
        .where('tenant_id', '=', tenantId)
        .where('id', '=', node.id)
        .where('status', 'in', [
          'queued',
          'retry_scheduled',
          'waiting_for_background',
          'waiting_for_user',
        ])
        .returning(['id'])
        .executeTakeFirst()
      if (!updated) continue
      await this.appendEvent(
        {
          tenantId,
          runId,
          nodeId: node.id,
          category: 'semantic_progress',
          eventType: 'workplanner.node.skipped_dependency_failed',
          status: 'skipped',
          detail: { node_key: node.node_key },
        },
        database
      )
    }
  }

  private async reopenNodesIncorrectlySkippedByOptionalDependencies(
    tenantId: string,
    runId: string,
    database: Kysely<Database> = this.db
  ) {
    const nodes = (await (database as any)
      .selectFrom('workplanner_node')
      .select(WORKPLANNER_NODE_DEPENDENCY_COLUMNS)
      .where('tenant_id', '=', tenantId)
      .where('run_id', '=', runId)
      .where('status', 'in', WORKPLANNER_NODE_DEPENDENCY_STATUSES)
      .execute()) as WorkPlannerNodeDependencyRow[]
    const reopenedKeys = resolveDependencyReopenedNodeKeys(nodes)
    if (reopenedKeys.size === 0) return

    for (const node of nodes.filter((candidate) => reopenedKeys.has(candidate.node_key))) {
      const updated = await (database as any)
        .updateTable('workplanner_node')
        .set({
          status: 'queued',
          error_json: null,
          run_after: new Date(),
          lease_owner: null,
          lease_until: null,
          finished_at: null,
        })
        .where('tenant_id', '=', tenantId)
        .where('id', '=', node.id)
        .where('status', '=', 'skipped')
        .where(sql<boolean>`error_json ->> 'code' = 'DEPENDENCY_FAILED'`)
        .returning(['id'])
        .executeTakeFirst()
      if (!updated) continue
      await this.appendEvent(
        {
          tenantId,
          runId,
          nodeId: node.id,
          category: 'diagnostic',
          eventType: 'workplanner.node.dependency_reopened',
          status: 'queued',
          detail: {
            node_key: node.node_key,
            reason: 'optional_dependency_failure_does_not_block',
          },
        },
        database
      )
    }
  }
}

export const workPlannerService = new WorkPlannerService()
