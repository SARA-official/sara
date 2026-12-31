import { chatThreadReadableBy, withheldChatSource } from './ProactivePrivacy'
import {
  getAgentSession,
  listSessionRunDetailsPage,
  listSessionStepDetailsPage,
  listOpenTaskSessionAsksPage,
  lockTaskSessionRecoveryAsk,
  listDueSessionCandidatesPageForSessionService,
  listAgentSessionRecoveryTenantsPage,
  listUsageCostRowsPageForSessionService,
  listUsageCostRowsForRuns,
  type SessionServiceUsageCostRow,
  listSessionPreviewPageForSessionService,
  getUsageOriginDispatchForSessionService,
  listUsageFamilyDispatchesPageForSessionService,
  listRoutineRunPrincipalsPageForSessionService,
  getProcessSessionIdentityForSessionService,
  listRuntimeRunSummaryPageForSessionService,
  createRunForSessionService,
  appendStepForSessionService,
  createTaskSessionForSessionService,
  findTaskSessionForSessionService,
  wakeTaskSessionForSessionService,
  lockSessionAskOwnerForSessionService,
  listTaskLivenessSessionsPageForSessionService,
  listTaskLivenessRunsPageForSessionService,
  listTaskLivenessStepsPageForSessionService,
  getSessionSourceBindingForSessionService,
  readDiagnosticRunOwners,
  lockAgentSession,
  lockUnfinishedRunForSessionCancellation,
  cancelUnfinishedRunForSessionService,
  cancelSessionForSessionService,
  getSessionCompactionStateForSessionService,
  updateSessionCompactionForSessionService,
  finishRunForSessionService,
  getStepByToolCallForSessionService,
  getWorkPlannerOriginRunForSessionService,
  getWorkPlannerSessionBindingForSessionService,
  resumeSessionAfterAskForSessionService,
  lockRecoveryConfirmationStepForSessionService,
  completeRecoveryConfirmationStepForSessionService,
  resumeSessionAfterRecoveryForSessionService,
  claimSessionForSessionService,
  releaseSessionForSessionService,
  updateSessionFailureForSessionService,
} from '../db/repositories/agentSession'
import type { TenantScope } from '../db/base'
import { getDatabaseTenantContext, runWithDatabaseTenantContext } from './DatabaseTenantContext'
import { NotificationService } from './NotificationService'
import { closeAsksOfEndedSessions } from './AgentSessionAskClosure'
import { initializeRunReadHistory } from './chat/ChatRunReadHistory'
import { loadTaskHumanQuestionOwner } from './TaskWaitRecipient'
import crypto from 'crypto'
import { getDatabase, type Database } from '../config/database'
import { sql, type Kysely, type Transaction } from 'kysely'
import { coreEngine } from '../coreengine'
import { agentRuntimeService } from './AgentRuntimeService'
import { type NativeToolDefinition } from '../ai-runtime/messages/chatTurnTypes'
import { taskContextService, type TaskContextBundle } from './TaskContextService'
import { taskslabService } from './TasksLabService'
import { taskService, type TaskResult, type TaskSubtask } from './TaskService'
import { publishTaskRealtimeEvent } from './TaskRealtimeService'
import { OperationError } from '../utils/errors'
import {
  getDefaultAgentLoopVersionId,
  getAgentLoopStrategy,
  resolveRunnableAgentLoopVersionId,
} from '../ai-employees/registry'
import { getCanonicalAgentSourceAdapter } from '../ai-employees/canonical'
import { loadChatCapabilities } from '../ai-employees/canonical/sources/chat/capabilities'
import { getCanonicalAgentChatToolDefinitions } from '../ai-employees/canonical/tools/surfaces/chat'
import { readChatToolSurface } from '../ai-employees/canonical/tools/surfaces/resolver'
import { resolveCanonicalAiEmployeeSourceTuple } from '../ai-employees/sourceAdapter'
import {
  getCanonicalAgentToolAliases,
  getCanonicalAgentToolRegistryEntry,
  type ExposedCanonicalAgentToolName,
} from '../ai-employees/canonical/tools'
import {
  WaitRequestService,
  type WorkPlannerInputSiblingNodeBinding,
  type WaitRequest,
} from '../ai-employees/canonical/runtime/WaitRequestService'
import {
  createRuntimeEventFanoutErrorReporter,
  fanoutRuntimeEvent,
  persistRuntimeEventInTransaction,
} from '../ai-employees/canonical/runtime/emitRuntimeEvent'
import { createRuntimeEventDualWriteFanout } from '../ai-employees/canonical/runtime/runtimeEventDualWrite'
import { runtimeEventDraftForWaitTransition } from '../ai-employees/canonical/runtime/WaitRequestRuntime'
import { withSessionWakeCause } from '../ai-employees/canonical/runtime/SessionWakeInbox'
import type { RuntimeEventEnvelope } from '../ai-employees/canonical/runtime/runtimeEvents'
import {
  canCancelAgentSession,
  isAgentSessionCancellationTerminal,
} from '../ai-employees/canonical/runtime/sessionCancellation'
import {
  receiveRedirectCurrentRunCommand,
  type ReceiveRedirectCurrentRunResult,
} from '../ai-employees/canonical/runtime/CommandInbox'
import {
  TASK_LIVENESS_VERSION,
  assertSharedWorkResponsibilityBinding,
  classifyTaskLiveness,
  SharedWorkResponsibilityError,
  type SharedWorkResponsibilityBinding,
  type TaskLivenessEvidence,
  type TaskLivenessProjection,
} from '../coordination/shared-work'

type AgentSessionDb = Kysely<Database> | Transaction<Database>

/** Preserve explicit caller-owned connections while repositories consume real transactions. */
function withSessionRepositoryScope<T>(
  db: AgentSessionDb, tenantId: string, operation: (scope: TenantScope) => Promise<T>,
): Promise<T> {
  if (db.isTransaction) return operation({ tenantId, trx: db as Transaction<Database> })
  return db.transaction().execute(trx => operation({ tenantId, trx }))
}

/** Existing complete detail APIs traverse each repository continuation. */
async function collectAllSessionRepositoryPages<Row>(
  load: (after: string | null) => Promise<{ rows: Row[]; next: string | null }>,
): Promise<Row[]> {
  const rows: Row[] = []
  let after: string | null = null
  do {
    const page = await load(after)
    rows.push(...page.rows)
    after = page.next
  } while (after !== null)
  return rows
}

export interface AgentSessionCancellationResult {
  session_id: string
  status: 'cancelled'
  run_id: string | null
  already_cancelled: boolean
}

const LIVENESS_RUNTIME_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/

function recordObject(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

export interface AgentTaskLivenessSessionFact {
  readonly tenantId: string
  readonly sessionId: string
  readonly agentId: string
  readonly status: string
  readonly decisionState: string | null
  readonly lockStatus: 'idle' | 'processing' | 'yielding'
  readonly activeRunId: string | null
  readonly lockExpiresAt: Date | null
  readonly nextRecheckAt: Date | null
  readonly lastForcedYieldReason: string | null
}

export interface AgentTaskLivenessRuntimeFacts {
  readonly sessions: readonly AgentTaskLivenessSessionFact[]
  readonly runs: readonly {
    readonly tenantId: string
    readonly runId: string
    readonly sessionId: string
    readonly finishedAt: Date | null
  }[]
  readonly queuedEvents: readonly {
    readonly tenantId: string
    readonly eventId: string
    readonly sessionId: string
  }[]
  readonly recoverySteps: readonly {
    readonly tenantId: string
    readonly stepId: string
    readonly sessionId: string
    readonly status: 'unknown'
  }[]
}

export interface AgentSessionLivenessDependencies {
  readonly loadRuntimeFacts?: (input: {
    tenantId: string
    taskId: string
    responsibleEmployeeId: string
  }) => Promise<AgentTaskLivenessRuntimeFacts>
  readonly waitRequests?: Pick<WaitRequestService, 'listOpenWaits'>
}

function livenessRef(kind: string, id: string): `${string}:${string}` {
  if (!LIVENESS_RUNTIME_ID.test(id)) {
    throw new SharedWorkResponsibilityError(
      'RESPONSIBILITY_REF_INVALID',
      `Runtime ${kind} id is not a bounded coordination reference component.`
    )
  }
  return `${kind}:${id}`
}

function runtimeEvidence(
  kind: Exclude<TaskLivenessEvidence['kind'], 'deliberate_park'>,
  ref: `${string}:${string}`
): TaskLivenessEvidence {
  return { kind, ref, reasonRef: null, reevaluateAt: null }
}

function compareLivenessEvidence(left: TaskLivenessEvidence, right: TaskLivenessEvidence): number {
  const leftKey = `${left.kind}\u0000${left.ref}`
  const rightKey = `${right.kind}\u0000${right.ref}`
  return leftKey < rightKey ? -1 : leftKey > rightKey ? 1 : 0
}

/** Pure projection over already tenant-scoped observations. */
export function composeAgentTaskLiveness(input: {
  readonly binding: SharedWorkResponsibilityBinding
  readonly runtime: AgentTaskLivenessRuntimeFacts
  readonly waits: readonly WaitRequest[]
  readonly observedAt: Date
}): TaskLivenessProjection {
  assertSharedWorkResponsibilityBinding(input.binding, input.observedAt)
  const { mandate, task } = input.binding
  const evidence: TaskLivenessEvidence[] = [
    ...input.binding.evidence.map(
      (source): TaskLivenessEvidence =>
        source.kind === 'deliberate_park'
          ? {
              kind: source.kind,
              ref: source.ref,
              reasonRef: source.reasonRef,
              reevaluateAt: source.reevaluateAt,
            }
          : runtimeEvidence(source.kind, source.ref)
    ),
    ...composeAgentSessionEvidence({
      tenantId: mandate.tenantId,
      responsibleEmployeeId: mandate.responsibleEmployeeId,
      runtime: input.runtime,
      waits: input.waits,
      observedAt: input.observedAt,
    }),
  ]
  if (task.blocked) evidence.push(runtimeEvidence('blocker', task.taskRef))

  const unique = new Map<string, TaskLivenessEvidence>()
  for (const item of evidence) unique.set(`${item.kind}\u0000${item.ref}`, item)
  const terminal = task.state !== 'active'
  const projectedEvidence = terminal ? [] : [...unique.values()].sort(compareLivenessEvidence)
  return {
    schemaVersion: TASK_LIVENESS_VERSION,
    tenantId: mandate.tenantId,
    taskRef: mandate.scope.taskRef,
    responsibilityRef: mandate.responsibilityRef,
    responsibleEmployeeId: mandate.responsibleEmployeeId,
    mandateVersion: mandate.mandateVersion,
    observedAt: input.observedAt.toISOString(),
    terminal,
    state: classifyTaskLiveness(terminal, projectedEvidence),
    evidence: projectedEvidence,
  }
}

/** AgentSession-owned observations only. Absence is not a global liveness verdict. */
export function composeAgentSessionEvidence(input: {
  readonly tenantId: string
  readonly responsibleEmployeeId: string
  readonly runtime: AgentTaskLivenessRuntimeFacts
  readonly waits: readonly WaitRequest[]
  readonly observedAt: Date
}): readonly TaskLivenessEvidence[] {
  const sessionIds = new Set(input.runtime.sessions.map(({ sessionId }) => sessionId))

  for (const session of input.runtime.sessions) {
    livenessRef('session', session.sessionId)
    if (session.activeRunId) livenessRef('run', session.activeRunId)
  }
  for (const run of input.runtime.runs) {
    livenessRef('run', run.runId)
    livenessRef('session', run.sessionId)
  }
  for (const event of input.runtime.queuedEvents) {
    livenessRef('event', event.eventId)
    livenessRef('session', event.sessionId)
  }
  for (const step of input.runtime.recoverySteps) {
    livenessRef('step', step.stepId)
    livenessRef('session', step.sessionId)
  }
  for (const wait of input.waits) {
    livenessRef('wait', wait.requestId)
    livenessRef('session', wait.sessionId)
  }

  if (input.runtime.sessions.some(({ agentId }) => agentId !== input.responsibleEmployeeId)) {
    throw new SharedWorkResponsibilityError(
      'RESPONSIBILITY_EVIDENCE_INVALID',
      'Runtime liveness evidence belongs to a different responsible employee.'
    )
  }

  for (const observation of [
    ...input.runtime.sessions,
    ...input.runtime.runs,
    ...input.runtime.queuedEvents,
    ...input.runtime.recoverySteps,
    ...input.waits,
  ]) {
    if (observation.tenantId !== input.tenantId) {
      throw new SharedWorkResponsibilityError(
        'RESPONSIBILITY_TENANT_MISMATCH',
        'Runtime liveness evidence crossed tenants.'
      )
    }
  }
  for (const observation of [
    ...input.runtime.runs,
    ...input.runtime.queuedEvents,
    ...input.runtime.recoverySteps,
    ...input.waits.map((wait) => ({ sessionId: wait.sessionId })),
  ]) {
    if (!sessionIds.has(observation.sessionId)) {
      throw new SharedWorkResponsibilityError(
        'RESPONSIBILITY_EVIDENCE_INVALID',
        'Runtime liveness evidence references a session outside the task scope.'
      )
    }
  }

  const evidence: TaskLivenessEvidence[] = []
  const runById = new Map(input.runtime.runs.map((run) => [run.runId, run]))
  const observedAtMs = input.observedAt.getTime()

  for (const session of input.runtime.sessions) {
    const activeRun = session.activeRunId ? runById.get(session.activeRunId) : undefined
    if (
      activeRun &&
      activeRun.sessionId === session.sessionId &&
      activeRun.finishedAt === null &&
      session.lockStatus === 'processing' &&
      session.lockExpiresAt !== null &&
      session.lockExpiresAt.getTime() > observedAtMs
    ) {
      evidence.push(runtimeEvidence('active_run', livenessRef('run', activeRun.runId)))
    }
    if (
      session.lockStatus === 'yielding' &&
      session.lastForcedYieldReason?.trim() &&
      session.nextRecheckAt !== null &&
      session.nextRecheckAt.getTime() > observedAtMs
    ) {
      evidence.push({
        kind: 'deliberate_park',
        ref: livenessRef('session', session.sessionId),
        reasonRef: livenessRef('session_reason', session.sessionId),
        reevaluateAt: session.nextRecheckAt.toISOString(),
      })
    }
  }
  for (const event of input.runtime.queuedEvents) {
    evidence.push(runtimeEvidence('durable_queue', livenessRef('event', event.eventId)))
  }
  for (const wait of input.waits) {
    if (wait.status !== 'open') {
      throw new SharedWorkResponsibilityError(
        'RESPONSIBILITY_EVIDENCE_INVALID',
        'WaitRequestService returned a non-open wait from listOpenWaits.'
      )
    }
    evidence.push(runtimeEvidence('typed_wait', livenessRef('wait', wait.requestId)))
  }
  for (const step of input.runtime.recoverySteps) {
    evidence.push(runtimeEvidence('recovery', livenessRef('step', step.stepId)))
  }
  const unique = new Map<string, TaskLivenessEvidence>()
  for (const item of evidence) unique.set(`${item.kind}\u0000${item.ref}`, item)
  return [...unique.values()].sort(compareLivenessEvidence)
}

type SessionDecisionState =
  | 'ready_to_act'
  | 'needs_follow_up'
  | 'waiting_for_human'
  | 'waiting_for_ai'
  | 'blocked'
  | 'escalate'
  | 'done_candidate'

type ToolStatus = 'available' | 'hidden' | 'blocked' | 'missing'

type ToolMatrixItem = {
  tool_key: string
  label: string
  category: 'context' | 'interaction' | 'draft' | 'execution' | 'scheduling'
  status: ToolStatus
  reason: string
  read_only: boolean
  requires_approval: boolean
  source_namespace?: string
  handler_kind?: string
  coreengine_intent?: string | null
  aliases?: string[]
}

export function buildCanonicalAgentSourceContextInput(params: {
  tenantId: string
  sourceType: 'task' | 'chat' | 'chore' | 'research' | 'routine' | 'mail_routine'
  sourceEntityId: string
  agentId: string
  versionId: string
  requestedByUserId: string | null
}) {
  const common = {
    tenantId: params.tenantId,
    agentId: params.agentId,
    versionId: params.versionId,
    requestedByUserId: params.requestedByUserId,
  }
  switch (params.sourceType) {
    case 'task':
      return {
        ...common,
        taskId: params.sourceEntityId,
        // This builder feeds the read-only tool-matrix display, not a run. An explicit null keeps
        // task context from falling back to a resolved Ask and inventing a display principal.
        triggerActorUserId: null,
      }
    case 'chat':
      return { ...common, chatThreadId: params.sourceEntityId }
    case 'chore':
      return { ...common, choreId: params.sourceEntityId }
    case 'research':
      return { ...common, dispatchId: params.sourceEntityId }
    case 'mail_routine':
    case 'routine':
      return { ...common, sourceEntityId: params.sourceEntityId }
  }
}

type TaskRuntimeSnapshot = {
  id: string
  title: string
  description: string | null
  status: string
  control_state: string
  priority: string
  due_date: Date | null
  project_id: string | null
  company_id: string | null
  contact_id: string | null
  initiative_id: string | null
  hat_id: string | null
  assignee_user_profile_id: string | null
  assigned_agent_id: string | null
  created_by_user_profile_id: string | null
  created_by_agent_id: string | null
  updated_at: Date
  subtask_total: number
  completed_subtask_count: number
  comment_count: number
}

type TaskSnapshotDbRow = {
  id: string
  title: string
  description: string | null
  status: string
  control_state: string
  priority: string
  due_date: Date | null
  project_id: string | null
  company_id: string | null
  contact_id: string | null
  initiative_id: string | null
  hat_id: string | null
  assignee_user_profile_id: string | null
  assigned_agent_id: string | null
  created_by_user_profile_id: string | null
  created_by_agent_id: string | null
  updated_at: Date
}

type MentionTarget = {
  type: 'user' | 'agent'
  id: string
  label: string
}

type TaskRuntimeSubtask = TaskSubtask

type ExecutedTaskAction =
  | { type: 'subtask.create'; title: string }
  | { type: 'subtask.assign'; title: string; assignee_label: string | null }
  | { type: 'subtask.start'; title: string }
  | { type: 'subtask.complete'; title: string }
  | { type: 'subtask.block'; title: string; reason: string }
  | { type: 'result.create'; title: string; status: string }
  | { type: 'result.update'; title: string; status: string }
  | { type: 'result.finalize'; title: string }
  | { type: 'comment.create'; body: string; mention_labels: string[] }
  | { type: 'interaction.ask_human'; question: string }
  | { type: 'interaction.wait_for_dependency'; reason: string }
  | { type: 'task.move_status'; status: string }

type SessionAskRow = {
  id: string
  session_id: string
  tenant_id: string
  tool_call_id: string
  resume_token: string
  resume_payload: Record<string, unknown>
  surface_type: string
  surface_ref: Record<string, unknown>
  status: string
  created_at: Date
  resolved_at: Date | null
}

type CreateSessionAskParams = {
  sessionId: string
  tenantId: string
  runId: string
  toolCallId: string
  taskId: string
  sourceCommentId: string | null
  decisionState: SessionDecisionState
  reasons: string[]
  recommendedNextStep: string
  recovery?: {
    schema: 'sara.step-recovery.confirmation.v1'
    runId: string
    stepId: string
    options: readonly ['confirm_completed', 'confirm_not_executed']
  }
}

export interface WorkPlannerInputAskInTransactionInput {
  tenantId: string
  sessionId: string
  /** Real canonical `agent_session_run.id` from the broker binding, never a planner run id. */
  agentSessionRunId: string
  threadId: string
  researchRunId: string
  workPlannerRunId: string
  brokerRunId: string
  nodeId: string
  leaseGeneration: number
  scopeRevision: number
  question: string
  now?: Date
}

export interface WorkPlannerInputAskInTransactionResult {
  ask: SessionAskRow
  wait: WaitRequest
  openedWaitEvent: RuntimeEventEnvelope | null
}

export interface WorkPlannerInputRequestLookup {
  tenantId: string
  sessionId: string
  /** The actual agent_session_run referenced by the wait, never a WorkPlanner run id. */
  agentSessionRunId: string
  threadId: string
  researchRunId: string
  workPlannerRunId: string
  brokerRunId: string
  currentNodes: readonly WorkPlannerInputSiblingNodeBinding[]
}

export interface WorkPlannerInputRequest {
  /** Internal Ask identity used only by the authorized consumer; never serialize this field. */
  ask_id: string
  request_id: string
  question: string
  node_id: string
  lease_generation: number
  scope_revision: number
}

export interface ResolveWorkPlannerInputAskInTransactionInput extends WorkPlannerInputRequestLookup {
  askId: string
  requestId: string
  nodeId: string
  leaseGeneration: number
  scopeRevision: number
  requestKey: string
}

export interface ResolveWorkPlannerInputAskInTransactionResult {
  askId: string
  requestId: string
  resolvedWait: WaitRequest
  resolvedWaitEvent: RuntimeEventEnvelope
}

type PendingEventRow = {
  id: string
  session_id: string
  tenant_id: string
  event_type: string
  dedupe_key: string | null
  merge_key: string | null
  event_payload: Record<string, unknown>
  created_at: Date
  processed_at: Date | null
}

type SessionRunRow = {
  id: string
  session_id: string
  tenant_id: string
  run_type: string
  execution_mode: string
  agent_loop_version: string
  decision_state_before: string | null
  decision_state_after: string | null
  stop_reason: string | null
  prompt_hash: string | null
  policy_id: string | null
  model_id: string | null
  tool_scope_hash: string | null
  tool_scope_snapshot_json: Record<string, unknown>
  action_log_id: string | null
  cumulative_prompt_tokens: number
  cumulative_completion_tokens: number
  executed_action_count: number
  error_json: Record<string, unknown> | null
  started_at: Date
  finished_at: Date | null
  created_at: Date
  updated_at: Date
}

type RuntimeRunListCursor = {
  startedAt: string
  runId: string
}

export type AgentRuntimeRunListStatus = 'running' | 'ended' | 'failed' | 'abandoned'

export interface AgentRuntimeRunListInput {
  isPlatformAdmin?: boolean
  tenantId: string
  /** Server-authenticated actor, never a client filter. */
  userId?: string
  source?: string
  status?: AgentRuntimeRunListStatus
  cursor?: string
  limit?: number
}

export interface AgentRuntimeRunListRow {
  content_restricted?: boolean
  id: string
  session_id: string
  source: string
  source_entity_type: string
  source_entity_id: string
  source_href: string | null
  started_at: string
  finished_at: string | null
  duration_ms: number
  status: AgentRuntimeRunListStatus
  decision_state_after: string | null
  stop_reason: string | null
  models: string[]
  model_source: 'provider_attempt' | 'run' | 'unknown'
  cost: {
    status: 'unknown' | 'incomplete' | 'known'
    amounts: Array<{
      currency: string | null
      amount_micros: string
      quality: 'estimated' | 'provider_reported' | 'reconciled'
    }>
    attempt_count: number
    unknown_event_count: string
  }
}

type AgentRuntimeUsageStatus = 'unknown' | 'incomplete' | 'known'

type AgentRuntimeUsageMetric = {
  status: AgentRuntimeUsageStatus
  value: string | null
  known_attempt_count: number
  attempt_count: number
}

type AgentRuntimeUsageSummary = {
  status: AgentRuntimeUsageStatus
  attempt_count: number
  input_tokens: AgentRuntimeUsageMetric
  output_tokens: AgentRuntimeUsageMetric
  total_tokens: AgentRuntimeUsageMetric
}

type AgentRuntimeUsageCostAmount = {
  currency: string | null
  amount_micros: string
  quality: 'estimated' | 'provider_reported' | 'reconciled'
}

type AgentRuntimeUsageCostSummary = {
  status: AgentRuntimeUsageStatus
  attempt_count: number
  projected_attempt_count: number
  unknown_event_count: string
  amounts: AgentRuntimeUsageCostAmount[]
}

type AgentRuntimeUsageAttempt = {
  id: string
  parent_attempt_id: string | null
  requested_model: string
  resolved_model: string
  provider: string
  usage: {
    status: AgentRuntimeUsageStatus
    quality: 'provider_reported' | 'estimated' | 'unknown'
    input_tokens: string | null
    output_tokens: string | null
    total_tokens: string | null
  }
  cost: AgentRuntimeUsageCostSummary
}

type AgentRuntimeUsageRun = {
  run_id: string
  run_model_id: string | null
  attempts: AgentRuntimeUsageAttempt[]
  usage: AgentRuntimeUsageSummary
  cost: AgentRuntimeUsageCostSummary
}

type AgentRuntimeUsageTreeNode = {
  session_id: string
  parent_session_id: string | null
  dispatch_id: string | null
  runs: AgentRuntimeUsageRun[]
  own_run_usage: AgentRuntimeUsageSummary
  own_run_cost: AgentRuntimeUsageCostSummary
  children: AgentRuntimeUsageTreeNode[]
}

type AgentRuntimeUsageTree = {
  schema: 'agent_runtime_usage_tree.v1'
  accounting_scope: 'provider_attempts_linked_to_session_runs'
  topology_status: 'complete' | 'incomplete'
  context_token_attribution: {
    status: 'unavailable'
    reason_code: 'provider_input_usage_not_split_by_persisted_context'
  }
  root: AgentRuntimeUsageTreeNode
  subtree_usage: AgentRuntimeUsageSummary
  subtree_cost: AgentRuntimeUsageCostSummary
}

type AgentRuntimeUsageDispatchRow = {
  id: string
  parent_session_id: string
  child_session_id: string
  binding_valid: boolean
}

type AgentRuntimeUsageCostAccumulator = {
  projection_row_count: number
  unknown_event_count: bigint
  hasIncompleteProjection: boolean
  amounts: Map<
    string,
    { currency: string | null; quality: AgentRuntimeUsageCostAmount['quality']; amount: bigint }
  >
}

type AgentRuntimeUsageAttemptAccumulator = {
  id: string
  parent_attempt_id: string | null
  requested_model: string
  resolved_model: string
  provider: string
  usage: AgentRuntimeUsageAttempt['usage']
  cost: AgentRuntimeUsageCostAccumulator
}

type AgentRuntimeUsageRunAccumulator = {
  run_id: string
  session_id: string
  run_model_id: string | null
  attempts: Map<string, AgentRuntimeUsageAttemptAccumulator>
}

function accumulateUsageRow(
  runs: Map<string, AgentRuntimeUsageRunAccumulator>,
  row: SessionServiceUsageCostRow
) {
  let run = runs.get(row.run_id)
  if (!run) {
    run = {
      run_id: row.run_id,
      session_id: row.session_id,
      run_model_id: row.run_model_id,
      attempts: new Map(),
    }
    runs.set(run.run_id, run)
  }
  if (!row.attempt_id) return

  let attempt = run.attempts.get(row.attempt_id)
  if (!attempt) {
    const usageQuality = row.outcome_present ? (row.usage_quality ?? 'unknown') : 'unknown'
    const usageStatus: AgentRuntimeUsageStatus =
      !row.outcome_present || usageQuality === 'unknown'
        ? 'unknown'
        : row.input_tokens === null || row.output_tokens === null || row.total_tokens === null
          ? 'incomplete'
          : 'known'
    attempt = {
      id: row.attempt_id,
      parent_attempt_id: row.parent_attempt_id,
      requested_model: row.requested_model ?? 'unknown',
      resolved_model: row.resolved_model ?? 'unknown',
      provider: row.provider ?? 'unknown',
      usage: {
        status: usageStatus,
        quality: usageQuality,
        input_tokens: row.input_tokens,
        output_tokens: row.output_tokens,
        total_tokens: row.total_tokens,
      },
      cost: {
        projection_row_count: 0,
        unknown_event_count: 0n,
        hasIncompleteProjection: false,
        amounts: new Map(),
      },
    }
    run.attempts.set(attempt.id, attempt)
  }

  if (row.cost_attempt_id !== null) {
    attempt.cost.projection_row_count += 1
    attempt.cost.unknown_event_count += BigInt(row.cost_unknown_event_count ?? '0')
    if (row.cost_unknown_event_count !== '0') attempt.cost.hasIncompleteProjection = true

    const quality = row.cost_effective_quality
    const amount = row.cost_effective_amount_micros
    if (
      amount === null ||
      row.cost_currency === null ||
      quality === null ||
      quality === 'unknown'
    ) {
      attempt.cost.hasIncompleteProjection = true
    } else {
      const amountKey = `${row.cost_currency}|${quality}`
      const current = attempt.cost.amounts.get(amountKey) ?? {
        currency: row.cost_currency,
        quality,
        amount: 0n,
      }
      current.amount += BigInt(amount)
      attempt.cost.amounts.set(amountKey, current)
    }
  }
}

function usageMetric(
  attempts: readonly Pick<AgentRuntimeUsageAttempt, 'usage'>[],
  field: 'input_tokens' | 'output_tokens' | 'total_tokens'
): AgentRuntimeUsageMetric {
  if (attempts.length === 0) {
    return { status: 'known', value: '0', known_attempt_count: 0, attempt_count: 0 }
  }

  let knownTotal = 0n
  let knownAttemptCount = 0
  for (const attempt of attempts) {
    const value = attempt.usage[field]
    if (value === null || attempt.usage.status === 'unknown') continue
    knownTotal += BigInt(value)
    knownAttemptCount += 1
  }

  return {
    status:
      knownAttemptCount === attempts.length
        ? 'known'
        : knownAttemptCount > 0
          ? 'incomplete'
          : 'unknown',
    value: knownAttemptCount > 0 ? knownTotal.toString() : null,
    known_attempt_count: knownAttemptCount,
    attempt_count: attempts.length,
  }
}

function summarizeUsage(
  attempts: readonly Pick<AgentRuntimeUsageAttempt, 'usage'>[]
): AgentRuntimeUsageSummary {
  const inputTokens = usageMetric(attempts, 'input_tokens')
  const outputTokens = usageMetric(attempts, 'output_tokens')
  const totalTokens = usageMetric(attempts, 'total_tokens')
  const status =
    attempts.length === 0 ||
    (inputTokens.status === 'known' &&
      outputTokens.status === 'known' &&
      totalTokens.status === 'known')
      ? 'known'
      : inputTokens.status === 'unknown' &&
          outputTokens.status === 'unknown' &&
          totalTokens.status === 'unknown'
        ? 'unknown'
        : 'incomplete'

  return {
    status,
    attempt_count: attempts.length,
    input_tokens: inputTokens,
    output_tokens: outputTokens,
    total_tokens: totalTokens,
  }
}

function summarizeCost(
  attempts: readonly AgentRuntimeUsageAttemptAccumulator[]
): AgentRuntimeUsageCostSummary {
  let projectedAttemptCount = 0
  let unknownEventCount = 0n
  const amountTotals = new Map<
    string,
    { currency: string | null; quality: AgentRuntimeUsageCostAmount['quality']; amount: bigint }
  >()

  for (const attempt of attempts) {
    const cost = attempt.cost
    if (cost.projection_row_count > 0) projectedAttemptCount += 1
    unknownEventCount += cost.unknown_event_count
    for (const [key, amount] of cost.amounts) {
      const current = amountTotals.get(key) ?? { ...amount, amount: 0n }
      current.amount += amount.amount
      amountTotals.set(key, current)
    }
  }

  const hasAmounts = amountTotals.size > 0
  const hasIncompleteEvidence = attempts.some(
    (attempt) => attempt.cost.projection_row_count === 0 || attempt.cost.hasIncompleteProjection
  )
  const hasUnpricedProjection = attempts.some(
    (attempt) => attempt.cost.projection_row_count > 0 && attempt.cost.amounts.size === 0
  )
  const status: AgentRuntimeUsageStatus =
    attempts.length === 0 || (hasAmounts && !hasIncompleteEvidence && !hasUnpricedProjection)
      ? 'known'
      : hasAmounts
        ? 'incomplete'
        : 'unknown'

  return {
    status,
    attempt_count: attempts.length,
    projected_attempt_count: projectedAttemptCount,
    unknown_event_count: unknownEventCount.toString(),
    amounts: [...amountTotals.values()]
      .map((amount) => ({
        currency: amount.currency,
        amount_micros: amount.amount.toString(),
        quality: amount.quality,
      }))
      .sort(
        (left, right) =>
          (left.currency ?? '').localeCompare(right.currency ?? '') ||
          left.quality.localeCompare(right.quality)
      ),
  }
}

const AGENT_RUNTIME_RUN_LIST_LIMIT = 100
const AGENT_RUNTIME_RUN_LIST_CURSOR_TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/
const AGENT_RUNTIME_RUN_LIST_CURSOR_UUID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

function decodeRuntimeRunListCursor(cursor: string | undefined): RuntimeRunListCursor | null {
  if (!cursor) return null
  if (cursor.length > 512) throw new Error('Invalid run cursor')

  try {
    const decoded = Buffer.from(cursor, 'base64url').toString('utf8')
    if (Buffer.from(decoded, 'utf8').toString('base64url') !== cursor) {
      throw new Error('Invalid run cursor')
    }
    const value = JSON.parse(decoded) as Partial<RuntimeRunListCursor>
    if (
      typeof value.startedAt !== 'string' ||
      !AGENT_RUNTIME_RUN_LIST_CURSOR_TIMESTAMP.test(value.startedAt) ||
      Number.isNaN(Date.parse(value.startedAt)) ||
      typeof value.runId !== 'string' ||
      !AGENT_RUNTIME_RUN_LIST_CURSOR_UUID.test(value.runId)
    ) {
      throw new Error('Invalid run cursor')
    }
    return { startedAt: value.startedAt, runId: value.runId }
  } catch {
    throw new Error('Invalid run cursor')
  }
}

function encodeRuntimeRunListCursor(cursor: RuntimeRunListCursor): string {
  return Buffer.from(JSON.stringify(cursor), 'utf8').toString('base64url')
}

type LatestHumanDirective = {
  comment_id: string
  parent_comment_id: string | null
  body: string
  mentioned_agent_ids: string[]
}

export type StepRecoveryConfirmationAnswer = 'confirm_completed' | 'confirm_not_executed'

export type StepRecoveryConfirmationResult =
  | { status: 'resolved'; sessionId: string; stepId: string }
  | {
      status: 'blocked'
      code: 'STEP_RECOVERY_CONTINUATION_OWNER_REQUIRED'
      sessionId: string
      stepId: string
    }

/**
 * Cap on deterministic runtime actions per run. It used to double as the native decision loop's
 * iteration cap; that loop is gone, and the canonical runtime owns its own cap (30) together with
 * escalate-on-cap handling.
 */
const MAX_DETERMINISTIC_ACTIONS_PER_RUN = 5

function stableHash(value: unknown): string {
  return crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex')
}

function toIsoTimestamp(value: Date | string | null | undefined): string | null {
  if (!value) return null
  const date = value instanceof Date ? value : new Date(value)
  return Number.isNaN(date.getTime()) ? null : date.toISOString()
}

function readStringField(value: unknown, key: string): string | null {
  if (!value || typeof value !== 'object') return null
  const field = (value as Record<string, unknown>)[key]
  return typeof field === 'string' ? field : null
}

function buildTaskSnapshotFingerprint(params: {
  task: TaskRuntimeSnapshot
  subtasks: TaskRuntimeSubtask[]
  latestResult: TaskResult | null
}): string {
  return stableHash({
    task: {
      id: params.task.id,
      status: params.task.status,
      title: params.task.title,
      description: params.task.description ?? null,
      due_date: toIsoTimestamp(params.task.due_date),
      project_id: params.task.project_id,
      company_id: params.task.company_id,
      contact_id: params.task.contact_id,
      initiative_id: params.task.initiative_id,
      hat_id: params.task.hat_id,
      assignee_user_profile_id: params.task.assignee_user_profile_id,
      assigned_agent_id: params.task.assigned_agent_id,
      updated_at: toIsoTimestamp(params.task.updated_at),
      subtask_total: params.task.subtask_total,
      completed_subtask_count: params.task.completed_subtask_count,
      comment_count: params.task.comment_count,
    },
    subtasks: params.subtasks.map((subtask) => ({
      id: subtask.id,
      title: subtask.title,
      status: subtask.status,
      completed: subtask.completed,
      blocked_reason: subtask.blocked_reason ?? null,
      sort_order: subtask.sort_order,
      assignee_user_profile_id: subtask.assignee_user_profile_id,
      due_date: toIsoTimestamp(subtask.due_date),
      started_at: toIsoTimestamp(subtask.started_at),
      completed_at: toIsoTimestamp(subtask.completed_at),
      updated_at: toIsoTimestamp(subtask.updated_at),
    })),
    latest_result: params.latestResult
      ? {
          id: params.latestResult.id,
          status: params.latestResult.status,
          title: params.latestResult.title,
          updated_at: toIsoTimestamp(params.latestResult.updated_at),
        }
      : null,
  })
}

function buildActiveReferenceBundle(params: {
  task: TaskRuntimeSnapshot
  taskSnapshotHash: string
  latestTaskResult: TaskResult | null
  focusSubtaskId: string | null
  focusSubtaskTitle: string | null
  latestDirectiveCommentId: string | null
  latestResolvedAskId: string | null
  openAskIds: string[]
}): Record<string, unknown> {
  return {
    task_id: params.task.id,
    task_updated_at: toIsoTimestamp(params.task.updated_at),
    task_snapshot_hash: params.taskSnapshotHash,
    latest_result_id: params.latestTaskResult?.id ?? null,
    latest_result_updated_at: params.latestTaskResult?.updated_at ?? null,
    focus_subtask_id: params.focusSubtaskId,
    focus_subtask_title: params.focusSubtaskTitle,
    latest_directive_comment_id: params.latestDirectiveCommentId,
    latest_resolved_ask_id: params.latestResolvedAskId,
    open_ask_ids: params.openAskIds,
  }
}

function labelizeToolKey(toolKey: string): string {
  return toolKey
    .replaceAll('_', ' ')
    .replaceAll('.', ' ')
    .replace(/\b\w/g, (letter) => letter.toUpperCase())
}

function mapCanonicalAgentNativeToolToMatrixItem(tool: NativeToolDefinition): ToolMatrixItem {
  const registryEntry = getCanonicalAgentToolRegistryEntry(
    tool.name as ExposedCanonicalAgentToolName
  )
  const metadata =
    tool.metadata && typeof tool.metadata === 'object' && !Array.isArray(tool.metadata)
      ? (tool.metadata as Record<string, unknown>)
      : {}
  const concurrencyClass =
    typeof metadata.concurrency_class === 'string' ? metadata.concurrency_class : ''
  const sideEffects = metadata.side_effects === true
  const category: ToolMatrixItem['category'] =
    tool.name.includes('interaction') ||
    tool.name.includes('comment') ||
    tool.name === 'chat_message_create'
      ? 'interaction'
      : tool.name.includes('artifact')
        ? 'draft'
        : concurrencyClass === 'calendar_read'
          ? 'scheduling'
          : sideEffects
            ? 'execution'
            : 'context'

  return {
    tool_key: tool.name,
    label: labelizeToolKey(tool.name),
    category,
    status: 'available',
    reason: 'Available in the resolved Ver.E native tool surface for this session.',
    read_only: !sideEffects,
    requires_approval: false,
    source_namespace: 'canonical_agent_native',
    handler_kind: registryEntry.handlerKind,
    coreengine_intent: registryEntry.coreEngineIntent ?? null,
    aliases: registryEntry.aliases,
  }
}

function hasImportantOpenTaskFields(params: {
  task: TaskRuntimeSnapshot
  contextBundle: Pick<TaskContextBundle, 'context_gaps'> | null
}) {
  const missingFields = params.contextBundle?.context_gaps ?? []
  return !params.task.hat_id || missingFields.length > 0
}

function extractUsageFromJson(resultJson?: Record<string, unknown> | null): {
  input: number | null
  output: number | null
} {
  const usage = resultJson?.usage && typeof resultJson.usage === 'object' ? resultJson.usage : null
  if (!usage || Array.isArray(usage)) {
    return { input: null, output: null }
  }

  const maybeNumber = (value: unknown): number | null =>
    typeof value === 'number' && Number.isFinite(value) ? Math.max(0, Math.floor(value)) : null

  const input =
    maybeNumber((usage as Record<string, unknown>).input_tokens) ??
    maybeNumber((usage as Record<string, unknown>).prompt_tokens)
  const output =
    maybeNumber((usage as Record<string, unknown>).output_tokens) ??
    maybeNumber((usage as Record<string, unknown>).completion_tokens)

  return {
    input,
    output,
  }
}

function addMinutes(base: Date, minutes: number): Date {
  return new Date(base.getTime() + minutes * 60_000)
}

function inferLoopStatus(decisionState: SessionDecisionState): string {
  if (decisionState === 'done_candidate') return 'completed'
  if (decisionState === 'blocked' || decisionState === 'escalate') return 'yielding'
  return 'active'
}

function resolveExecutionMode(policy: {
  enabled: boolean
  autonomy_level: string
  action_rules_json: Record<string, unknown>
}): 'shadow' | 'live' {
  if (!policy.enabled) {
    return 'shadow'
  }
  const requested = String(policy.action_rules_json.execution_mode || '').toLowerCase()
  if (requested === 'propose' || requested === 'shadow') {
    return 'shadow'
  }
  if (
    requested === 'comment_only' ||
    requested === 'guided' ||
    requested === 'autonomous' ||
    requested === 'live'
  ) {
    return 'live'
  }
  if (policy.autonomy_level === 'autonomous') {
    return 'live'
  }
  return 'shadow'
}

function buildToolMatrix(params: {
  decisionState: SessionDecisionState
  actionRules: Record<string, unknown>
  collaborationRules: Record<string, unknown>
}): ToolMatrixItem[] {
  const mayComment = Boolean(params.actionRules.may_comment)
  const mayCreateSubtasks = Boolean(params.actionRules.may_create_subtasks)
  const mayExecuteSubtasks =
    params.actionRules.may_execute_subtasks === undefined
      ? mayCreateSubtasks
      : Boolean(params.actionRules.may_execute_subtasks)
  const mayCompleteSubtasks =
    params.actionRules.may_complete_subtasks === undefined
      ? mayExecuteSubtasks
      : Boolean(params.actionRules.may_complete_subtasks)
  const mayDelegateToHumans = Boolean(params.actionRules.may_delegate_subtasks_to_humans)
  const mayFinalizeParentTask = Boolean(params.actionRules.may_finalize_parent_task)
  const mayChangeStatus = Boolean(params.actionRules.may_change_status)
  const allowTagUsers = Boolean(params.collaborationRules.allow_tag_users)
  const allowTagAgents = Boolean(params.collaborationRules.allow_tag_agents)

  const decisionState = params.decisionState

  return [
    {
      tool_key: 'tasks.read_current',
      label: 'Read Current Task',
      category: 'context',
      status: 'available',
      reason: 'Required to inspect the current task before acting',
      read_only: true,
      requires_approval: false,
    },
    {
      tool_key: 'tasks.protocol.read_current',
      label: 'Read Task Protocol',
      category: 'context',
      status: 'available',
      reason: 'Required to resolve task handling protocol',
      read_only: true,
      requires_approval: false,
    },
    {
      tool_key: 'tasks.context_bundle.read',
      label: 'Read Task Context Bundle',
      category: 'context',
      status: 'available',
      reason: 'Required to load linked task context',
      read_only: true,
      requires_approval: false,
    },
    {
      tool_key: 'tasks.context_gaps.read',
      label: 'Read Context Gaps',
      category: 'context',
      status: 'available',
      reason: 'Required to identify missing planning context',
      read_only: true,
      requires_approval: false,
    },
    {
      tool_key: 'tasks.close_readiness.read',
      label: 'Read Close Readiness',
      category: 'context',
      status: 'available',
      reason: 'Required to decide whether the task can finalize',
      read_only: true,
      requires_approval: false,
    },
    {
      tool_key: 'hat.context_bundle.read',
      label: 'Read Hat Context Bundle',
      category: 'context',
      status: 'available',
      reason: 'Required to load the linked hat context',
      read_only: true,
      requires_approval: false,
    },
    {
      tool_key: 'initiative.bundle.read',
      label: 'Read Initiative Bundle',
      category: 'context',
      status: 'available',
      reason: 'Required to load initiative goals, deliverables, and stakeholders',
      read_only: true,
      requires_approval: false,
    },
    {
      tool_key: 'project.read_current',
      label: 'Read Project',
      category: 'context',
      status: 'available',
      reason: 'Required to load linked project context',
      read_only: true,
      requires_approval: false,
    },
    {
      tool_key: 'company.read_current',
      label: 'Read Company',
      category: 'context',
      status: 'available',
      reason: 'Required to load linked company context',
      read_only: true,
      requires_approval: false,
    },
    {
      tool_key: 'contact.read_current',
      label: 'Read Contact',
      category: 'context',
      status: 'available',
      reason: 'Required to load linked contact context',
      read_only: true,
      requires_approval: false,
    },
    {
      tool_key: 'tasks.comment.create',
      label: 'Add Task Comment',
      category: 'interaction',
      status:
        decisionState === 'ready_to_act' || decisionState === 'needs_follow_up'
          ? mayComment
            ? 'available'
            : 'blocked'
          : 'hidden',
      reason: mayComment ? 'Allowed by TasksLab policy' : 'Commenting is disabled by policy',
      read_only: false,
      requires_approval: false,
    },
    {
      tool_key: 'tasks.result.create',
      label: 'Create Task Result',
      category: 'draft',
      status:
        decisionState === 'ready_to_act' || decisionState === 'done_candidate'
          ? 'available'
          : 'hidden',
      reason:
        decisionState === 'ready_to_act' || decisionState === 'done_candidate'
          ? 'Available to persist the actual deliverable.'
          : 'Only relevant while acting or finalizing.',
      read_only: false,
      requires_approval: false,
    },
    {
      tool_key: 'tasks.result.update',
      label: 'Update Task Result',
      category: 'draft',
      status:
        decisionState === 'ready_to_act' || decisionState === 'done_candidate'
          ? 'available'
          : 'hidden',
      reason:
        decisionState === 'ready_to_act' || decisionState === 'done_candidate'
          ? 'Available to revise the current deliverable.'
          : 'Only relevant while acting or finalizing.',
      read_only: false,
      requires_approval: false,
    },
    {
      tool_key: 'tasks.result.validate',
      label: 'Validate Task Result',
      category: 'draft',
      status:
        decisionState === 'ready_to_act' || decisionState === 'done_candidate'
          ? 'available'
          : 'hidden',
      reason:
        decisionState === 'ready_to_act' || decisionState === 'done_candidate'
          ? 'Available to validate the deliverable before finalizing the task.'
          : 'Only relevant while acting or finalizing.',
      read_only: true,
      requires_approval: false,
    },
    {
      tool_key: 'tasks.result.finalize',
      label: 'Finalize Task Result',
      category: 'draft',
      status: mayFinalizeParentTask && decisionState === 'done_candidate' ? 'available' : 'hidden',
      reason:
        mayFinalizeParentTask && decisionState === 'done_candidate'
          ? 'Available to finalize the deliverable before closing the task.'
          : 'Only relevant when the task is ready to finalize.',
      read_only: false,
      requires_approval: false,
    },
    {
      tool_key: 'tasks.subtask.create',
      label: 'Create Subtasks',
      category: 'execution',
      status:
        decisionState === 'ready_to_act' ? (mayCreateSubtasks ? 'available' : 'blocked') : 'hidden',
      reason: mayCreateSubtasks
        ? 'Allowed by TasksLab policy'
        : 'Subtask creation is disabled by policy',
      read_only: false,
      requires_approval: false,
    },
    {
      tool_key: 'tasks.subtask.assign',
      label: 'Assign Subtask',
      category: 'execution',
      status:
        decisionState === 'ready_to_act' || decisionState === 'waiting_for_human'
          ? mayDelegateToHumans
            ? 'available'
            : 'blocked'
          : 'hidden',
      reason: mayDelegateToHumans
        ? 'Allowed by TasksLab policy'
        : 'Human subtask assignment is disabled by policy',
      read_only: false,
      requires_approval: false,
    },
    {
      tool_key: 'tasks.subtask.start',
      label: 'Start Subtask',
      category: 'execution',
      status:
        decisionState === 'ready_to_act'
          ? mayExecuteSubtasks
            ? 'available'
            : 'blocked'
          : 'hidden',
      reason: mayExecuteSubtasks
        ? 'Allowed by TasksLab policy'
        : 'Subtask execution is disabled by policy',
      read_only: false,
      requires_approval: false,
    },
    {
      tool_key: 'tasks.subtask.complete',
      label: 'Complete Subtask',
      category: 'execution',
      status:
        decisionState === 'ready_to_act'
          ? mayCompleteSubtasks
            ? 'available'
            : 'blocked'
          : 'hidden',
      reason: mayCompleteSubtasks
        ? 'Allowed by TasksLab policy'
        : 'Subtask completion is disabled by policy',
      read_only: false,
      requires_approval: false,
    },
    {
      tool_key: 'tasks.subtask.block',
      label: 'Block Subtask',
      category: 'execution',
      status:
        decisionState === 'ready_to_act' || decisionState === 'blocked'
          ? mayExecuteSubtasks
            ? 'available'
            : 'blocked'
          : 'hidden',
      reason: mayExecuteSubtasks
        ? 'Allowed by TasksLab policy'
        : 'Subtask execution is disabled by policy',
      read_only: false,
      requires_approval: false,
    },
    {
      tool_key: 'task.move_status',
      label: 'Move Task Status',
      category: 'execution',
      status:
        decisionState === 'ready_to_act' || decisionState === 'done_candidate'
          ? mayChangeStatus || mayFinalizeParentTask
            ? 'available'
            : 'blocked'
          : 'hidden',
      reason:
        mayChangeStatus || mayFinalizeParentTask
          ? 'Allowed by TasksLab policy'
          : 'Status changes are disabled by policy',
      read_only: false,
      requires_approval: false,
    },
    {
      tool_key: 'tasks.interaction.ask_human',
      label: 'Ask Human',
      category: 'interaction',
      status:
        decisionState === 'waiting_for_human' || decisionState === 'needs_follow_up'
          ? 'available'
          : 'hidden',
      reason:
        decisionState === 'waiting_for_human' || decisionState === 'needs_follow_up'
          ? 'Use when the task needs a human response.'
          : 'Ask-human is only available while waiting for a human.',
      read_only: false,
      requires_approval: false,
    },
    {
      tool_key: 'tasks.interaction.wait_for_dependency',
      label: 'Wait For Dependency',
      category: 'interaction',
      status: decisionState === 'waiting_for_ai' ? 'available' : 'hidden',
      reason:
        decisionState === 'waiting_for_ai'
          ? 'Use when another AI employee or dependency must finish first.'
          : 'Dependency waiting is only available while waiting for AI.',
      read_only: true,
      requires_approval: false,
    },
    {
      tool_key: 'mention_user',
      label: 'Mention User',
      category: 'interaction',
      status:
        decisionState === 'waiting_for_human'
          ? allowTagUsers
            ? 'available'
            : 'blocked'
          : 'hidden',
      reason: allowTagUsers ? 'Allowed by TasksLab policy' : 'User tagging is disabled by policy',
      read_only: false,
      requires_approval: false,
    },
    {
      tool_key: 'mention_agent',
      label: 'Mention AI Employee',
      category: 'interaction',
      status:
        decisionState === 'waiting_for_ai' ? (allowTagAgents ? 'available' : 'blocked') : 'hidden',
      reason: allowTagAgents
        ? 'Allowed by TasksLab policy'
        : 'AI employee tagging is disabled by policy',
      read_only: false,
      requires_approval: false,
    },
    {
      tool_key: 'schedule_recheck',
      label: 'Schedule Recheck',
      category: 'scheduling',
      status: 'available',
      reason: 'Heartbeat can revisit this session later',
      read_only: true,
      requires_approval: false,
    },
  ]
}

function createDeterministicSubtasks(task: TaskRuntimeSnapshot): string[] {
  const cleanTitle = task.title.trim()
  return [
    `Clarify scope and outcome for "${cleanTitle}"`,
    `Draft first execution plan for "${cleanTitle}"`,
    `Review dependencies, owners, and timing for "${cleanTitle}"`,
  ]
}

function toStatusLabel(status: string) {
  switch (status) {
    case 'todo':
      return 'To Do'
    case 'in_progress':
      return 'In Progress'
    default:
      return status.replaceAll('_', ' ')
  }
}

function isSubtaskOpen(subtask: TaskRuntimeSubtask): boolean {
  return subtask.status !== 'completed'
}

function isRunnableSubtaskStatus(status: string): boolean {
  return status === 'pending' || status === 'in_progress'
}

function sortSubtasksForExecution(subtasks: TaskRuntimeSubtask[]): TaskRuntimeSubtask[] {
  return [...subtasks].sort((left, right) => {
    const leftDue = left.due_date ? new Date(left.due_date).getTime() : Number.MAX_SAFE_INTEGER
    const rightDue = right.due_date ? new Date(right.due_date).getTime() : Number.MAX_SAFE_INTEGER
    if (leftDue !== rightDue) return leftDue - rightDue
    if (left.sort_order !== right.sort_order) return left.sort_order - right.sort_order
    return new Date(left.created_at).getTime() - new Date(right.created_at).getTime()
  })
}

function getOpenSubtaskCounts(subtasks: TaskRuntimeSubtask[]) {
  return subtasks.reduce(
    (acc, subtask) => {
      if (subtask.status !== 'completed') {
        acc.open_total += 1
      }
      if (subtask.status === 'completed') acc.completed_total += 1
      if (subtask.status === 'blocked') acc.blocked_total += 1
      return acc
    },
    {
      open_total: 0,
      completed_total: 0,
      blocked_total: 0,
    }
  )
}

function canAgentExecuteSubtask(params: {
  subtask: TaskRuntimeSubtask
  currentAgentId: string
  parentAssignedAgentId: string | null
}) {
  const { subtask, currentAgentId, parentAssignedAgentId } = params
  if (!isSubtaskOpen(subtask) || !isRunnableSubtaskStatus(subtask.status)) {
    return false
  }
  if (subtask.assignee_user_profile_id) {
    return false
  }
  return parentAssignedAgentId === currentAgentId
}

function resolveParentCompletionStatus(policy: {
  autonomy_level: string
  action_rules_json: Record<string, unknown>
}): 'review' | 'done' | null {
  const requested = String(policy.action_rules_json.execution_mode || '').toLowerCase()
  if (requested === 'comment_only' || requested === 'shadow' || requested === 'propose') {
    return null
  }
  if (requested === 'autonomous' || policy.autonomy_level === 'autonomous') {
    return 'done'
  }
  return 'review'
}

function buildDeterministicTaskResult(params: {
  task: TaskRuntimeSnapshot
  subtasks: TaskRuntimeSubtask[]
  hatContextExcerpt: string | null
  promptPreview?: Record<string, unknown> | null
  contextBundle?: Pick<TaskContextBundle, 'protocol' | 'sources' | 'context_gaps'> | null
  blockedByMissingContext?: boolean
}): {
  title: string
  content: string
  metadata: Record<string, unknown>
} {
  const trimExcerpt = (value: unknown, limit = 1200): string | null => {
    if (typeof value !== 'string') return null
    const cleaned = value.trim()
    if (!cleaned) return null
    return cleaned.length > limit ? `${cleaned.slice(0, limit)}…` : cleaned
  }

  const objective = params.task.description?.trim() || params.task.title.trim()
  const completedSubtasks = params.subtasks.filter((subtask) => subtask.status === 'completed')
  const subtaskLines = (completedSubtasks.length > 0 ? completedSubtasks : params.subtasks).map(
    (subtask) => `- ${subtask.title}`
  )
  const workspaceBrief = params.contextBundle?.sources.workspace_brief as
    | Record<string, unknown>
    | null
    | undefined
  const preparedEmails = Array.isArray(workspaceBrief?.emails)
    ? (workspaceBrief.emails as Array<Record<string, unknown>>)
    : []
  const preparedEmailSummaries = params.blockedByMissingContext
    ? []
    : preparedEmails.slice(0, 3).map((email, index) => {
        const subject =
          typeof email.subject_display === 'string' && email.subject_display.trim().length > 0
            ? email.subject_display.trim()
            : typeof email.subject === 'string' && email.subject.trim().length > 0
              ? email.subject.trim()
              : `Email ${index + 1}`
        const snippet =
          typeof email.snippet === 'string' && email.snippet.trim().length > 0
            ? email.snippet.trim()
            : null
        const receivedAt =
          typeof email.received_at === 'string' && email.received_at.trim().length > 0
            ? email.received_at.trim()
            : null
        return `- ${subject}${snippet ? ` — ${snippet}` : ''}${receivedAt ? ` (${receivedAt})` : ''}`
      })
  const sections = [`# ${params.task.title.trim()} Result`, '', '## Objective', objective]
  if (preparedEmailSummaries.length > 0) {
    sections.push('', '## Summary', preparedEmailSummaries.join('\n'))
  }
  sections.push(
    '',
    '## Delivered Work',
    params.blockedByMissingContext
      ? '- No final deliverable was produced yet because required context is missing.'
      : subtaskLines.length > 0
        ? subtaskLines.join('\n')
        : '- No explicit subtasks were present.'
  )

  const contextLines: string[] = []
  if (params.contextBundle) {
    contextLines.push(`- Protocol: ${params.contextBundle.protocol.protocol}`)
    if (params.contextBundle.sources.resolved_prompt_preview) {
      contextLines.push('- Resolved prompt preview loaded')
    }
    if (params.contextBundle.sources.hat) {
      const hat = params.contextBundle.sources.hat as Record<string, unknown> | null
      const hatName =
        typeof hat?.hat === 'object' && hat?.hat && !Array.isArray(hat.hat)
          ? typeof (hat.hat as Record<string, unknown>).name === 'string'
            ? ((hat.hat as Record<string, unknown>).name as string)
            : null
          : null
      const summary =
        typeof hatName === 'string' && hatName.trim().length > 0
          ? `Hat context loaded: ${hatName.trim()}`
          : 'Hat context loaded'
      contextLines.push(summary)
    }
    if (params.contextBundle.sources.initiative) {
      const initiativeBundle = params.contextBundle.sources.initiative as Record<string, unknown>
      const initiative = initiativeBundle?.initiative as Record<string, unknown> | undefined
      const initiativeName =
        typeof initiative?.name === 'string' && initiative.name.trim().length > 0
          ? initiative.name.trim()
          : null
      contextLines.push(
        initiativeName
          ? `Initiative context loaded: ${initiativeName}`
          : '- Initiative context loaded'
      )
    }
    if (params.contextBundle.sources.project) {
      const project = params.contextBundle.sources.project as Record<string, unknown>
      const projectName =
        typeof project?.name === 'string' && project.name.trim().length > 0
          ? project.name.trim()
          : null
      contextLines.push(
        projectName ? `Project context loaded: ${projectName}` : '- Project context loaded'
      )
    }
    if (params.contextBundle.sources.company) {
      const company = params.contextBundle.sources.company as Record<string, unknown>
      const companyName =
        typeof company?.name === 'string' && company.name.trim().length > 0
          ? company.name.trim()
          : null
      contextLines.push(
        companyName ? `Company context loaded: ${companyName}` : '- Company context loaded'
      )
    }
    if (params.contextBundle.sources.contact) {
      const contact = params.contextBundle.sources.contact as Record<string, unknown>
      const contactName =
        typeof contact?.full_name === 'string' && contact.full_name.trim().length > 0
          ? contact.full_name.trim()
          : typeof contact?.name === 'string' && contact.name.trim().length > 0
            ? contact.name.trim()
            : null
      contextLines.push(
        contactName ? `Contact context loaded: ${contactName}` : '- Contact context loaded'
      )
    }
    if (params.contextBundle.sources.workspace_brief) {
      contextLines.push('- Workspace brief loaded')
    }
  }
  if (params.promptPreview) {
    const resolved = params.promptPreview.resolved as Record<string, unknown> | undefined
    const promptSegments = Array.isArray(params.promptPreview.prompt_segments)
      ? (params.promptPreview.prompt_segments as Array<Record<string, unknown>>)
      : []
    const finalPrompt = trimExcerpt(resolved?.final_prompt, 1600)
    const corePrompt = trimExcerpt(resolved?.system_core_prompt, 600)
    const userOverlay = trimExcerpt(resolved?.user_overlay_prompt, 400)
    const hatInjection = trimExcerpt(resolved?.hat_prompt_injection, 600)
    const hatOverlay = trimExcerpt(resolved?.hat_agent_overlay, 400)
    const previewLines: string[] = []
    if (corePrompt) previewLines.push(`- Agent core: ${corePrompt}`)
    if (userOverlay) previewLines.push(`- User overlay: ${userOverlay}`)
    if (hatInjection) previewLines.push(`- Hat injection: ${hatInjection}`)
    if (hatOverlay) previewLines.push(`- Hat overlay: ${hatOverlay}`)
    if (finalPrompt) previewLines.push(`- Final prompt excerpt: ${finalPrompt}`)
    if (promptSegments.length > 0) {
      previewLines.push(
        `- Prompt segments: ${promptSegments
          .map((segment) => {
            const slot = typeof segment.slot === 'string' ? segment.slot : 'segment'
            return slot
          })
          .join(', ')}`
      )
    }
    if (previewLines.length > 0) {
      sections.push('', '## Resolved Prompt Preview', previewLines.join('\n'))
    }
  }
  if (params.hatContextExcerpt) {
    contextLines.push(`- Hat excerpt: ${params.hatContextExcerpt}`)
  }
  if (contextLines.length > 0) {
    sections.push('', '## Context Used', contextLines.join('\n'))
  }
  if (params.contextBundle?.context_gaps?.length) {
    sections.push(
      '',
      '## Missing Context',
      params.contextBundle.context_gaps.map((gap) => `- ${gap}`).join('\n')
    )
  }

  sections.push(
    '',
    '## Outcome',
    params.blockedByMissingContext
      ? `This task run paused before finalization for "${params.task.title.trim()}" because required context is missing. Review the missing context section, link the initiative or other required records, then re-run the task.`
      : `This task run produced a structured draft result for "${params.task.title.trim()}". Review and refine this deliverable as needed.`
  )

  return {
    title: params.blockedByMissingContext
      ? `${params.task.title.trim()} - Context Needed`
      : `${params.task.title.trim()} Result`,
    content: sections.join('\n'),
    metadata: {
      source: 'agent_session',
      task_status: params.task.status,
      completed_subtask_count: completedSubtasks.length,
      subtask_titles: completedSubtasks.map((subtask) => subtask.title),
      blocked_by_missing_context: Boolean(params.blockedByMissingContext),
      prepared_email_count: preparedEmails.length,
      context_sources_used: params.contextBundle
        ? Object.keys(params.contextBundle.sources).filter((key) =>
            Boolean((params.contextBundle?.sources as Record<string, unknown>)[key])
          )
        : [],
      context_gaps: params.contextBundle?.context_gaps ?? [],
    },
  }
}

export class AgentSessionService {
  private readonly leaseMinutes = 5
  private taskContactColumnCache: 'contact_id' | 'person_id' | null | undefined

  constructor(private readonly livenessDependencies: AgentSessionLivenessDependencies = {}) {}

  private async resolveTaskOwnerBinding(
    db: AgentSessionDb,
    tenantId: string,
    taskId: string
  ): Promise<{ userId: string | null; profileId: string | null }> {
    const task = await db
      .selectFrom('task')
      .select(['created_by_user_profile_id', 'assignee_user_profile_id'])
      .where('tenant_id', '=', tenantId)
      .where('id', '=', taskId)
      .executeTakeFirst()
    const profileId = task?.created_by_user_profile_id ?? task?.assignee_user_profile_id ?? null
    if (!profileId) return { userId: null, profileId: null }

    const profile = await (db as any)
      .selectFrom('user_profiles')
      .select(['id', 'user_id'])
      .where('tenant_id', '=', tenantId)
      .where('id', '=', profileId)
      .executeTakeFirst()
    return {
      userId: typeof profile?.user_id === 'string' ? profile.user_id : null,
      profileId: profile?.id ?? profileId,
    }
  }

  /** Resolve only immutable/same-tenant source lineage; missing or unknown lineage fails closed. */
  private async resolveSessionOwnerBinding(
    db: AgentSessionDb,
    session: {
      id: string
      tenant_id: string
      source_entity_type: string
      source_entity_id: string
    },
    visited = new Set<string>()
  ): Promise<{ userId: string | null; profileId: string | null }> {
    if (visited.has(session.id) || visited.size >= 8) return { userId: null, profileId: null }
    visited.add(session.id)

    if (session.source_entity_type === 'chat_thread') {
      const thread = await db
        .selectFrom('chat_threads')
        .select('owner_user_id')
        .where('tenant_id', '=', session.tenant_id)
        .where('id', '=', session.source_entity_id)
        .executeTakeFirst()
      return {
        userId: typeof thread?.owner_user_id === 'string' ? thread.owner_user_id : null,
        profileId: null,
      }
    }

    if (session.source_entity_type === 'task') {
      return this.resolveTaskOwnerBinding(db, session.tenant_id, session.source_entity_id)
    }

    if (session.source_entity_type === 'ai_chore') {
      const chore = await db
        .selectFrom('ai_chore')
        .select(['origin_session_id', 'origin_source_type', 'origin_source_id'])
        .where('tenant_id', '=', session.tenant_id)
        .where('id', '=', session.source_entity_id)
        .executeTakeFirst()
      if (!chore) return { userId: null, profileId: null }

      if (chore.origin_session_id) {
        const parent = await withSessionRepositoryScope(db, session.tenant_id, scope => getSessionSourceBindingForSessionService(scope, chore.origin_session_id))
        if (parent) return this.resolveSessionOwnerBinding(db, parent, visited)
      }

      if (chore.origin_source_id && chore.origin_source_type === 'task') {
        return this.resolveTaskOwnerBinding(db, session.tenant_id, chore.origin_source_id)
      }
      if (chore.origin_source_id && chore.origin_source_type === 'chat_thread') {
        const thread = await db
          .selectFrom('chat_threads')
          .select('owner_user_id')
          .where('tenant_id', '=', session.tenant_id)
          .where('id', '=', chore.origin_source_id)
          .executeTakeFirst()
        return {
          userId: typeof thread?.owner_user_id === 'string' ? thread.owner_user_id : null,
          profileId: null,
        }
      }
      return { userId: null, profileId: null }
    }

    if (session.source_entity_type === 'agent_subprocess_dispatch') {
      const dispatch = await db
        .selectFrom('agent_subprocess_dispatch')
        .select(['root_session_id', 'child_session_id'])
        .where('tenant_id', '=', session.tenant_id)
        .where('id', '=', session.source_entity_id)
        .where('child_session_id', '=', session.id)
        .executeTakeFirst()
      if (!dispatch?.root_session_id) return { userId: null, profileId: null }
      const root = await withSessionRepositoryScope(db, session.tenant_id, scope => getSessionSourceBindingForSessionService(scope, dispatch.root_session_id))
      if (root) return this.resolveSessionOwnerBinding(db, root, visited)
    }

    return { userId: null, profileId: null }
  }

  /**
   * Durably stop a session and its current run. The terminal session state blocks scheduled/manual
   * re-entry, while the canonical loop's per-iteration cancellation poll observes the terminal run
   * and aborts the currently executing worker at its next checkpoint.
   */
  async cancelSession(params: {
    tenantId: string
    sessionId: string
    actorUserId: string
    tenantAdmin: boolean
  }): Promise<AgentSessionCancellationResult> {
    if (!params.tenantId || !params.actorUserId) {
      throw new OperationError('Tenant and actor context are required', 'UNAUTHORIZED', 401)
    }

    return getDatabase()
      .transaction()
      .execute(async (trx) => {
        const session = await lockAgentSession({ tenantId: params.tenantId, trx }, params.sessionId)

        if (!session) throw new OperationError('Session not found', 'NOT_FOUND', 404)

        const owner = await this.resolveSessionOwnerBinding(trx, session)
        if (
          !canCancelAgentSession({
            actorUserId: params.actorUserId,
            authenticatedTenantId: params.tenantId,
            sessionTenantId: session.tenant_id,
            tenantAdmin: params.tenantAdmin,
            sourceOwnerUserId: owner.userId,
          })
        ) {
          throw new OperationError(
            'Only the source owner or a workspace administrator may cancel this session',
            'FORBIDDEN',
            403
          )
        }

        if (
          session.source_entity_type === 'chat_thread' ||
          session.source_entity_type === 'agent_subprocess_dispatch'
        ) {
          throw new OperationError(
            'Use the source-specific cancellation action for this session',
            'SOURCE_CANCEL_REQUIRED',
            409
          )
        }

        const wasCancelled =
          session.status === 'cancelled' || session.decision_state === 'cancelled_by_user'
        if (wasCancelled) {
          await closeAsksOfEndedSessions(trx, {
            tenantId: params.tenantId, sessionId: session.id, reason: 'session_cancelled',
          })
          return {
            session_id: session.id,
            status: 'cancelled',
            run_id: null,
            already_cancelled: true,
          }
        }

        const now = new Date()
        if (session.source_entity_type === 'ai_chore') {
          const chore = await trx
            .selectFrom('ai_chore')
            .select('status')
            .where('tenant_id', '=', params.tenantId)
            .where('id', '=', session.source_entity_id)
            .forUpdate()
            .executeTakeFirst()
          if (chore && ['done', 'failed'].includes(chore.status)) {
            throw new OperationError('Chore is already terminal', 'SESSION_NOT_ACTIVE', 409)
          }
          if (chore && chore.status !== 'cancelled') {
            await trx
              .updateTable('ai_chore')
              .set({
                status: 'cancelled',
                completed_at: now,
                updated_at: now,
                error_json: {
                  code: 'AI_CHORE_CANCELLED_BY_USER',
                  message: 'Cancelled by user',
                  cancelled_by_user_id: params.actorUserId,
                  cancelled_at: now.toISOString(),
                },
              })
              .where('tenant_id', '=', params.tenantId)
              .where('id', '=', session.source_entity_id)
              .where('status', 'in', ['pending', 'in_progress'])
              .execute()
          }
        }

        const activeRun = await lockUnfinishedRunForSessionCancellation(
          { tenantId: params.tenantId, trx }, session.id, session.active_run_id,
        )
        const runId = activeRun?.id ?? null

        if (runId) {
          await cancelUnfinishedRunForSessionService({ tenantId: params.tenantId, trx }, session.id, runId, now)
        }

        await cancelSessionForSessionService({ tenantId: params.tenantId, trx }, session.id, session.session_version, now)

        await closeAsksOfEndedSessions(trx, {
          tenantId: params.tenantId, sessionId: session.id, reason: 'session_cancelled',
        })

        await trx
          .updateTable('agent_session_pending_event')
          .set({ processed_at: now, disposition: 'session_ended' })
          .where('tenant_id', '=', params.tenantId)
          .where('session_id', '=', session.id)
          .where('processed_at', 'is', null)
          .where('created_at', '<=', now)
          .execute()

        await this.appendEvent(
          {
            sessionId: session.id,
            tenantId: params.tenantId,
            runId,
            eventType: 'session.cancelled',
            payload: {
              actor_user_id: params.actorUserId,
              target_owner_user_id: owner.userId,
              target_owner_profile_id: owner.profileId,
              reason: 'user_requested_cancel',
              requested_at: now.toISOString(),
            },
          },
          trx
        )

        return {
          session_id: session.id,
          status: 'cancelled',
          run_id: runId,
          already_cancelled: false,
        }
      })
  }

  private async getSessionForTenant(tenantId: string, sessionId: string) {
    return getAgentSession({ tenantId }, sessionId)
  }

  private async getTaskContactColumn(): Promise<'contact_id' | 'person_id' | null> {
    if (this.taskContactColumnCache !== undefined) {
      return this.taskContactColumnCache
    }

    const detected = await sql<{ column_name: string }>`
      select column_name
      from information_schema.columns
      where table_schema = 'public'
        and table_name = 'task'
        and column_name in ('contact_id', 'person_id')
    `.execute(getDatabase())

    const columns = new Set(detected.rows.map((row) => row.column_name))
    this.taskContactColumnCache = columns.has('contact_id')
      ? 'contact_id'
      : columns.has('person_id')
        ? 'person_id'
        : null

    return this.taskContactColumnCache
  }

  private async appendEvent(
    params: {
      sessionId: string
      tenantId: string
      runId?: string | null
      eventType: string
      payload?: Record<string, unknown>
    },
    db: AgentSessionDb = getDatabase()
  ) {
    await db
      .insertInto('agent_session_event')
      .values({
        id: crypto.randomUUID(),
        session_id: params.sessionId,
        tenant_id: params.tenantId,
        run_id: params.runId ?? null,
        event_type: params.eventType,
        event_payload: params.payload ?? {},
        created_at: new Date(),
      })
      .execute()
  }

  private async appendContextBlock(params: {
    sessionId: string
    tenantId: string
    blockType: string
    generation: number
    content: string
    metadata?: Record<string, unknown>
  }) {
    await getDatabase()
      .insertInto('agent_session_context_block')
      .values({
        id: crypto.randomUUID(),
        session_id: params.sessionId,
        tenant_id: params.tenantId,
        block_type: params.blockType,
        generation: params.generation,
        content: params.content,
        metadata: params.metadata ?? {},
        created_at: new Date(),
      })
      .execute()
  }

  private async maybeCompactSession(params: {
    sessionId: string
    tenantId: string
    runId: string
    task: TaskRuntimeSnapshot
    decisionState: SessionDecisionState
    recommendedNextStep: string
    executionMode: 'shadow' | 'live'
    executedActions: ExecutedTaskAction[]
    latestResolvedAskEvent: PendingEventRow | null
    latestDirectiveBody: string | null
    latestDirectiveCommentId: string | null
    latestHumanDirectiveEvent: PendingEventRow | null
    openAsks: SessionAskRow[]
    appendStep: (params: {
      toolCallId: string
      toolKey: string
      handlerKind: string
      inputJson?: Record<string, unknown>
      normalizedInputJson?: Record<string, unknown>
      resultJson?: Record<string, unknown>
      resultStatus?: string
      latencyMs?: number
      tokenUsageInput?: number | null
      tokenUsageOutput?: number | null
      actionLogId?: string | null
      errorJson?: Record<string, unknown> | null
    }) => Promise<void>
  }) {
    const session = await getSessionCompactionStateForSessionService({ tenantId: params.tenantId }, params.sessionId)

    if (!session) {
      return null
    }

    const currentGeneration = Number(session.compaction_generation ?? 0)
    const generationBlocks = await getDatabase()
      .selectFrom('agent_session_context_block')
      .select(['block_type', 'content', 'created_at'])
      .where('tenant_id', '=', params.tenantId)
      .where('session_id', '=', params.sessionId)
      .where('generation', '=', currentGeneration)
      .orderBy('created_at', 'asc')
      .execute()

    const blockCount = generationBlocks.length
    const contentSize = generationBlocks.reduce(
      (sum, block) => sum + (block.content?.length || 0),
      0
    )
    const openAskCount = params.openAsks.length
    const directiveLabel = params.latestDirectiveBody
      ? params.latestDirectiveBody.slice(0, 180)
      : null
    const resolvedAskLabel = params.latestResolvedAskEvent
      ? String(
          params.latestResolvedAskEvent.event_payload?.reply_body ?? 'Task reply received.'
        ).slice(0, 180)
      : null
    const shouldCompact =
      blockCount >= 8 ||
      contentSize >= 12000 ||
      params.executedActions.length > 0 ||
      openAskCount > 0 ||
      Boolean(directiveLabel) ||
      Boolean(resolvedAskLabel)

    if (!shouldCompact) {
      return null
    }

    const nextGeneration = currentGeneration + 1
    const compactedAt = new Date()
    const actionSummary =
      params.executedActions.length > 0
        ? params.executedActions
            .map((action) => {
              if (action.type === 'subtask.create') {
                return `Created subtask "${action.title}"`
              }
              if (action.type === 'subtask.assign') {
                return `Assigned subtask "${action.title}"`
              }
              if (action.type === 'subtask.start') {
                return `Started subtask "${action.title}"`
              }
              if (action.type === 'subtask.complete') {
                return `Completed subtask "${action.title}"`
              }
              if (action.type === 'subtask.block') {
                return `Blocked subtask "${action.title}": ${action.reason}`
              }
              if (action.type === 'result.create') {
                return `Created task result "${action.title}" (${action.status})`
              }
              if (action.type === 'result.update') {
                return `Updated task result "${action.title}" (${action.status})`
              }
              if (action.type === 'result.finalize') {
                return `Finalized task result "${action.title}"`
              }
              if (action.type === 'interaction.ask_human') {
                return `Asked human: ${action.question}`
              }
              if (action.type === 'interaction.wait_for_dependency') {
                return `Waited for dependency: ${action.reason}`
              }
              if (action.type === 'task.move_status') {
                return `Moved status to ${toStatusLabel(action.status)}`
              }
              return `Added comment: ${action.body}`
            })
            .join(' | ')
        : 'No task mutation was written in this run.'
    const openLoopBits = [
      resolvedAskLabel ? `Resolved ask reply: ${resolvedAskLabel}` : null,
      directiveLabel ? `Latest human directive: ${directiveLabel}` : null,
      openAskCount > 0
        ? `Open asks still waiting: ${openAskCount}`
        : 'No open asks remain after this run.',
      params.latestDirectiveCommentId
        ? `Latest directive comment id: ${params.latestDirectiveCommentId}`
        : null,
    ].filter(Boolean)

    await Promise.all([
      this.appendContextBlock({
        sessionId: params.sessionId,
        tenantId: params.tenantId,
        blockType: 'system_summary',
        generation: nextGeneration,
        content: `Session ${params.sessionId} on task ${params.task.id} (${params.task.title}). Current decision: ${params.decisionState}. Execution mode: ${params.executionMode}. Prompt next step: ${params.recommendedNextStep}`,
        metadata: {
          task_id: params.task.id,
          task_status: params.task.status,
          task_priority: params.task.priority,
        },
      }),
      this.appendContextBlock({
        sessionId: params.sessionId,
        tenantId: params.tenantId,
        blockType: 'decision_summary',
        generation: nextGeneration,
        content: `${params.decisionState}: ${params.recommendedNextStep}`,
        metadata: {
          reasons: [],
        },
      }),
      this.appendContextBlock({
        sessionId: params.sessionId,
        tenantId: params.tenantId,
        blockType: 'action_summary',
        generation: nextGeneration,
        content: actionSummary,
        metadata: {
          executed_actions: params.executedActions,
        },
      }),
      this.appendContextBlock({
        sessionId: params.sessionId,
        tenantId: params.tenantId,
        blockType: 'open_loops',
        generation: nextGeneration,
        content: openLoopBits.join(' · '),
        metadata: {
          open_ask_count: openAskCount,
          latest_directive_comment_id: params.latestDirectiveCommentId,
          latest_resolved_ask_id: readStringField(
            params.latestResolvedAskEvent?.event_payload,
            'ask_id'
          ),
        },
      }),
      updateSessionCompactionForSessionService(
        { tenantId: params.tenantId }, params.sessionId, nextGeneration, compactedAt,
      ),
      getDatabase()
        .insertInto('agent_session_event')
        .values({
          id: crypto.randomUUID(),
          session_id: params.sessionId,
          tenant_id: params.tenantId,
          run_id: params.runId,
          event_type: 'session.compacted',
          event_payload: {
            from_generation: currentGeneration,
            to_generation: nextGeneration,
            block_count: blockCount,
            content_size: contentSize,
            open_ask_count: openAskCount,
          },
          created_at: compactedAt,
        })
        .execute(),
      params.appendStep({
        toolCallId: crypto.randomUUID(),
        toolKey: 'runtime.compaction',
        handlerKind: 'runtime_meta',
        inputJson: {
          session_id: params.sessionId,
          current_generation: currentGeneration,
          block_count: blockCount,
          content_size: contentSize,
        },
        normalizedInputJson: {
          session_id: params.sessionId,
          current_generation: currentGeneration,
          block_count: blockCount,
          content_size: contentSize,
        },
        resultJson: {
          compacted: true,
          from_generation: currentGeneration,
          to_generation: nextGeneration,
          block_count: blockCount,
          content_size: contentSize,
        },
      }),
    ])

    return {
      from_generation: currentGeneration,
      to_generation: nextGeneration,
      block_count: blockCount,
      content_size: contentSize,
    }
  }

  private async getOpenAsks(
    sessionId: string,
    tenantId: string,
    db: AgentSessionDb = getDatabase()
  ): Promise<SessionAskRow[]> {
    return (await db
      .selectFrom('agent_session_ask')
      .selectAll()
      .where('tenant_id', '=', tenantId)
      .where('session_id', '=', sessionId)
      .where('status', '=', 'open')
      .orderBy('created_at', 'desc')
      .execute()) as SessionAskRow[]
  }

  private async getPendingEvents(sessionId: string, tenantId: string): Promise<PendingEventRow[]> {
    return (await getDatabase()
      .selectFrom('agent_session_pending_event')
      .selectAll()
      .where('tenant_id', '=', tenantId)
      .where('session_id', '=', sessionId)
      .where('processed_at', 'is', null)
      .orderBy('created_at', 'asc')
      .execute()) as PendingEventRow[]
  }

  private async createRun(params: {
    sessionId: string
    tenantId: string
    runId: string
    runType: string
    executionMode: 'shadow' | 'live'
    decisionStateBefore: string | null
    promptHash: string | null
    policyId: string | null
    modelId: string | null
    toolScopeHash: string | null
    agentLoopVersion: string
    toolScopeSnapshot?: Record<string, unknown> | null
  }): Promise<SessionRunRow> {
    const now = new Date()
    return (await createRunForSessionService({ tenantId: params.tenantId }, {
        id: params.runId,
        session_id: params.sessionId,
        run_type: params.runType,
        execution_mode: params.executionMode,
        agent_loop_version: params.agentLoopVersion,
        decision_state_before: params.decisionStateBefore,
        decision_state_after: null,
        stop_reason: null,
        prompt_hash: params.promptHash,
        policy_id: params.policyId,
        model_id: params.modelId,
        tool_scope_hash: params.toolScopeHash,
        tool_scope_snapshot_json: initializeRunReadHistory(params.toolScopeSnapshot),
        action_log_id: null,
        cumulative_prompt_tokens: 0,
        cumulative_completion_tokens: 0,
        executed_action_count: 0,
        error_json: null,
        started_at: now,
        finished_at: null,
        created_at: now,
        updated_at: now,
      })) as SessionRunRow
  }

  private async appendStep(params: {
    id?: string
    sessionId: string
    tenantId: string
    runId: string
    stepIndex: number
    toolCallId: string
    toolKey: string
    handlerKind: string
    inputJson?: Record<string, unknown>
    normalizedInputJson?: Record<string, unknown>
    resultJson?: Record<string, unknown>
    resultStatus?: string
    latencyMs?: number
    tokenUsageInput?: number | null
    tokenUsageOutput?: number | null
    actionLogId?: string | null
    errorJson?: Record<string, unknown> | null
  }) {
    const stepId = params.id ?? crypto.randomUUID()
    await appendStepForSessionService({ tenantId: params.tenantId }, {
        id: stepId,
        session_id: params.sessionId,
        run_id: params.runId,
        step_index: params.stepIndex,
        tool_call_id: params.toolCallId,
        tool_key: params.toolKey,
        handler_kind: params.handlerKind,
        input_json: params.inputJson ?? {},
        normalized_input_json: params.normalizedInputJson ?? params.inputJson ?? {},
        result_json: params.resultJson ?? {},
        result_status: params.resultStatus ?? 'success',
        latency_ms: params.latencyMs ?? 0,
        token_usage_input: params.tokenUsageInput ?? null,
        token_usage_output: params.tokenUsageOutput ?? null,
        action_log_id: params.actionLogId ?? null,
        error_json: params.errorJson ?? null,
        created_at: new Date(),
      })

    return stepId
  }

  private async finishRun(params: {
    runId: string
    sessionId: string
    tenantId: string
    decisionState: SessionDecisionState
    stopReason: string
    actionLogId?: string | null
    promptHash: string | null
    policyId: string | null
    modelId: string | null
    toolScopeHash: string | null
    cumulativePromptTokens?: number
    cumulativeCompletionTokens?: number
    executedActionCount?: number
    errorJson?: Record<string, unknown> | null
  }) {
    await finishRunForSessionService(
      { tenantId: params.tenantId }, params.sessionId, params.runId, {
        decision_state_after: params.decisionState,
        stop_reason: params.stopReason,
        action_log_id: params.actionLogId ?? null,
        prompt_hash: params.promptHash,
        policy_id: params.policyId,
        model_id: params.modelId,
        tool_scope_hash: params.toolScopeHash,
        cumulative_prompt_tokens: params.cumulativePromptTokens ?? 0,
        cumulative_completion_tokens: params.cumulativeCompletionTokens ?? 0,
        executed_action_count: params.executedActionCount ?? 0,
        error_json: params.errorJson ?? null,
        finished_at: new Date(),
        updated_at: new Date(),
      }
    )
  }

  async getRuns(tenantId: string, sessionId: string) {
    return collectAllSessionRepositoryPages(after =>
      listSessionRunDetailsPage({ tenantId }, sessionId, { after }))
  }

  async listRuns(input: AgentRuntimeRunListInput): Promise<{
    runs: AgentRuntimeRunListRow[]
    next_cursor: string | null
    has_more: boolean
  }> {
    const limit = input.limit ?? 50
    if (!Number.isInteger(limit) || limit < 1 || limit > AGENT_RUNTIME_RUN_LIST_LIMIT) {
      throw new Error(`limit must be between 1 and ${AGENT_RUNTIME_RUN_LIST_LIMIT}`)
    }

    const cursor = decodeRuntimeRunListCursor(input.cursor)
    const page = await listRuntimeRunSummaryPageForSessionService(
      { tenantId: input.tenantId },
      { userId: input.userId ?? getDatabaseTenantContext()?.userId, source: input.source,
        status: input.status, before: cursor },
      { size: limit },
    )
    const hasMore = page.next !== null
    const selectedRows = page.rows
    const runIds = selectedRows.map((run) => run.id)

    const runCostStats = runIds.length
      ? await sql<{
          run_id: string
          attempt_count: number
          projected_attempt_count: number
          unknown_projection_count: number
          unknown_event_count: string
          resolved_models: string[] | null
        }>`
          SELECT
            attempt.run_id AS run_id,
            COUNT(DISTINCT attempt.id)::int AS attempt_count,
            COUNT(DISTINCT attempt.id) FILTER (WHERE cost.attempt_id IS NOT NULL)::int AS projected_attempt_count,
            COUNT(*) FILTER (
              WHERE cost.attempt_id IS NOT NULL AND cost.effective_amount_micros IS NULL
            )::int AS unknown_projection_count,
            COALESCE(SUM(cost.unknown_event_count), 0)::text AS unknown_event_count,
            ARRAY_AGG(DISTINCT attempt.resolved_model ORDER BY attempt.resolved_model)
              FILTER (WHERE attempt.resolved_model IS NOT NULL) AS resolved_models
          FROM public.ai_provider_attempt AS attempt
          LEFT JOIN public.ai_usage_cost_projection_v1 AS cost
            ON cost.tenant_id = attempt.tenant_id
            AND cost.attempt_id = attempt.id
          WHERE attempt.tenant_id = ${input.tenantId}::uuid
            AND attempt.run_id IN (${sql.join(runIds.map((id) => sql`${id}`))})
          GROUP BY attempt.run_id
        `.execute(getDatabase())
      : { rows: [] }

    const runCostAmounts = runIds.length
      ? await sql<{
          run_id: string
          currency: string | null
          amount_micros: string
          quality: 'estimated' | 'provider_reported' | 'reconciled'
        }>`
          SELECT
            attempt.run_id AS run_id,
            cost.currency AS currency,
            SUM(cost.effective_amount_micros)::text AS amount_micros,
            cost.effective_quality AS quality
          FROM public.ai_provider_attempt AS attempt
          JOIN public.ai_usage_cost_projection_v1 AS cost
            ON cost.tenant_id = attempt.tenant_id
            AND cost.attempt_id = attempt.id
          WHERE attempt.tenant_id = ${input.tenantId}::uuid
            AND attempt.run_id IN (${sql.join(runIds.map((id) => sql`${id}`))})
            AND cost.effective_amount_micros IS NOT NULL
          GROUP BY attempt.run_id, cost.currency, cost.effective_quality
          ORDER BY cost.currency, cost.effective_quality
        `.execute(getDatabase())
      : { rows: [] }

    const statsByRun = new Map(runCostStats.rows.map((stats) => [stats.run_id, stats]))
    const amountsByRun = new Map<string, AgentRuntimeRunListRow['cost']['amounts']>()
    for (const row of runCostAmounts.rows) {
      const amounts = amountsByRun.get(row.run_id) ?? []
      amounts.push({
        currency: row.currency,
        amount_micros: row.amount_micros,
        quality: row.quality,
      })
      amountsByRun.set(row.run_id, amounts)
    }

    const threadIds = selectedRows.filter(run => run.source_entity_type === 'chat_thread')
      .map(run => run.source_entity_id)
    const readableThreads = !input.isPlatformAdmin && input.userId && threadIds.length
      ? new Set((await this.diagnosticThreads(input.tenantId, input.userId)
          .select('id').where('id', 'in', threadIds).execute()).map(row => row.id))
      : null

    const runs = selectedRows.map((run): AgentRuntimeRunListRow => {
      const stats = statsByRun.get(run.id)
      const amounts = amountsByRun.get(run.id) ?? []
      const attemptCount = stats?.attempt_count ?? 0
      const unknownEventCount = stats?.unknown_event_count ?? '0'
      const hasIncompleteCostEvidence =
        stats !== undefined &&
        (stats.projected_attempt_count < stats.attempt_count ||
          stats.unknown_projection_count > 0 ||
          BigInt(unknownEventCount) > 0n)
      const costStatus =
        attemptCount === 0
          ? 'known'
          : amounts.length === 0
            ? 'unknown'
            : hasIncompleteCostEvidence
              ? 'incomplete'
              : 'known'
      const resolvedModels = stats?.resolved_models ?? []
      const models =
        resolvedModels.length > 0 ? resolvedModels : run.fallback_model ? [run.fallback_model] : []
      const isFailed = run.has_error || run.stop_reason === 'failed'
      const privateChat = run.source_entity_type === 'chat_thread' && readableThreads && !readableThreads.has(run.source_entity_id)

      return {
        ...(privateChat && { content_restricted: true }),
        id: run.id,
        session_id: run.session_id,
        source: run.source,
        source_entity_type: run.source_entity_type,
        source_entity_id: run.source_entity_id,
        source_href:
          run.source_entity_type === 'task'
            ? `/tasks?task=${encodeURIComponent(run.source_entity_id)}`
            : run.source_entity_type === 'chat_thread' && !privateChat
              ? `/chat?conversation=${encodeURIComponent(run.source_entity_id)}`
              : null,
        started_at: run.started_at,
        finished_at: run.finished_at,
        duration_ms: run.duration_ms,
        status: run.stop_reason === 'abandoned' && run.finished_at !== null ? 'abandoned' : isFailed ? 'failed' : run.finished_at === null ? 'running' : 'ended',
        decision_state_after: run.decision_state_after,
        stop_reason: run.stop_reason,
        models,
        model_source:
          resolvedModels.length > 0 ? 'provider_attempt' : run.fallback_model ? 'run' : 'unknown',
        cost: {
          status: costStatus,
          amounts,
          attempt_count: attemptCount,
          unknown_event_count: unknownEventCount,
        },
      }
    })

    const lastRun = runs[runs.length - 1]
    return {
      runs,
      next_cursor:
        hasMore && lastRun
          ? encodeRuntimeRunListCursor({ startedAt: lastRun.started_at, runId: lastRun.id })
          : null,
      has_more: hasMore,
    }
  }

  async getSteps(tenantId: string, sessionId: string, runId?: string) {
    return collectAllSessionRepositoryPages(after =>
      listSessionStepDetailsPage({ tenantId }, sessionId, runId, { after }))
  }

  private async loadTaskLivenessRuntimeFacts(input: {
    tenantId: string
    taskId: string
    responsibleEmployeeId: string
  }): Promise<AgentTaskLivenessRuntimeFacts> {
    const db = getDatabase()
    const sessionRows = await collectAllSessionRepositoryPages(after => listTaskLivenessSessionsPageForSessionService(
      { tenantId: input.tenantId }, input.taskId, input.responsibleEmployeeId, { after },
    ))
    const sessions: AgentTaskLivenessSessionFact[] = sessionRows.map((session) => ({
      tenantId: session.tenant_id,
      sessionId: session.id,
      agentId: session.agent_id,
      status: session.status,
      decisionState: session.decision_state,
      lockStatus: session.lock_status,
      activeRunId: session.active_run_id,
      lockExpiresAt: session.lock_expires_at,
      nextRecheckAt: session.next_recheck_at,
      lastForcedYieldReason: session.last_forced_yield_reason,
    }))
    if (sessions.length === 0) {
      return { sessions, runs: [], queuedEvents: [], recoverySteps: [] }
    }

    const sessionIds = sessions.map(({ sessionId }) => sessionId)
    const runIds = sessions.flatMap(({ activeRunId }) => (activeRunId ? [activeRunId] : []))
    const [runRows, eventRows, stepRows] = await Promise.all([
      runIds.length === 0
        ? Promise.resolve([])
        : collectAllSessionRepositoryPages(after => listTaskLivenessRunsPageForSessionService(
            { tenantId: input.tenantId }, sessionIds, runIds, { after },
          )),
      db
        .selectFrom('agent_session_pending_event')
        .select(['id', 'tenant_id', 'session_id'])
        .where('tenant_id', '=', input.tenantId)
        .where('session_id', 'in', sessionIds)
        .where('processed_at', 'is', null)
        .execute(),
      collectAllSessionRepositoryPages(after => listTaskLivenessStepsPageForSessionService(
        { tenantId: input.tenantId }, sessionIds, { after },
      )),
    ])

    return {
      sessions,
      runs: runRows.map((run) => ({
        tenantId: run.tenant_id,
        runId: run.id,
        sessionId: run.session_id,
        finishedAt: run.finished_at,
      })),
      queuedEvents: eventRows.map((event) => ({
        tenantId: event.tenant_id,
        eventId: event.id,
        sessionId: event.session_id,
      })),
      recoverySteps: stepRows.map((step) => ({
        tenantId: step.tenant_id,
        stepId: step.id,
        sessionId: step.session_id,
        status: 'unknown' as const,
      })),
    }
  }

  private async loadTaskSessionObservations(input: {
    readonly tenantId: string
    readonly taskId: string
    readonly responsibleEmployeeId: string
  }): Promise<{ runtime: AgentTaskLivenessRuntimeFacts; waits: WaitRequest[] }> {
    const runtime = this.livenessDependencies.loadRuntimeFacts
      ? await this.livenessDependencies.loadRuntimeFacts({
          tenantId: input.tenantId,
          taskId: input.taskId,
          responsibleEmployeeId: input.responsibleEmployeeId,
        })
      : await this.loadTaskLivenessRuntimeFacts({
          tenantId: input.tenantId,
          taskId: input.taskId,
          responsibleEmployeeId: input.responsibleEmployeeId,
        })
    const waitRequests =
      this.livenessDependencies.waitRequests ?? new WaitRequestService(getDatabase())
    const waits = (
      await Promise.all(
        runtime.sessions.map(({ sessionId }) =>
          waitRequests.listOpenWaits({ tenantId: input.tenantId, sessionId })
        )
      )
    ).flat()
    return { runtime, waits }
  }

  /** Only source-local evidence; never classifies an entire Task as stranded. */
  async inspectTaskSessionEvidence(input: {
    readonly tenantId: string
    readonly taskId: string
    readonly responsibleEmployeeId: string
    readonly observedAt?: Date
  }): Promise<{ observedAt: string; evidence: readonly TaskLivenessEvidence[] }> {
    const observedAt = input.observedAt ?? new Date()
    const { runtime, waits } = await this.loadTaskSessionObservations(input)
    return {
      observedAt: observedAt.toISOString(),
      evidence: composeAgentSessionEvidence({
        tenantId: input.tenantId,
        responsibleEmployeeId: input.responsibleEmployeeId,
        runtime,
        waits,
        observedAt,
      }),
    }
  }

  /**
   * Read-only full liveness composition for one authoritative task responsibility.
   * It inspects existing session/run/event/step and typed-wait owners and writes nothing.
   * Do not expose this full verdict until every other canonical continuation source exists.
   */
  async inspectTaskLiveness(input: {
    readonly binding: SharedWorkResponsibilityBinding
    readonly observedAt?: Date
  }): Promise<TaskLivenessProjection> {
    const observedAt = input.observedAt ?? new Date()
    assertSharedWorkResponsibilityBinding(input.binding, observedAt)
    if (input.binding.task.state !== 'active') {
      return composeAgentTaskLiveness({
        binding: input.binding,
        runtime: { sessions: [], runs: [], queuedEvents: [], recoverySteps: [] },
        waits: [],
        observedAt,
      })
    }

    const taskId = input.binding.task.taskRef.slice('task:'.length)
    const { runtime, waits } = await this.loadTaskSessionObservations({
      tenantId: input.binding.mandate.tenantId,
      taskId,
      responsibleEmployeeId: input.binding.mandate.responsibleEmployeeId,
    })
    return composeAgentTaskLiveness({ binding: input.binding, runtime, waits, observedAt })
  }

  private async getLatestResolvedAsk(
    sessionId: string,
    tenantId: string
  ): Promise<SessionAskRow | null> {
    return (
      ((await getDatabase()
        .selectFrom('agent_session_ask')
        .selectAll()
        .where('tenant_id', '=', tenantId)
        .where('session_id', '=', sessionId)
        .where('status', '=', 'resolved')
        .orderBy('resolved_at', 'desc')
        .executeTakeFirst()) as SessionAskRow | undefined) || null
    )
  }

  private async getLatestHumanTaskDirective(
    tenantId: string,
    taskId: string
  ): Promise<LatestHumanDirective | null> {
    const latestComment = await getDatabase()
      .selectFrom('task_comment')
      .select(['id', 'parent_comment_id', 'body'])
      .where('tenant_id', '=', tenantId)
      .where('task_id', '=', taskId)
      .where('deleted_at', 'is', null)
      .where(sql<boolean>`author_user_profile_id is not null`)
      .where('parent_comment_id', 'is', null)
      .orderBy('created_at', 'desc')
      .executeTakeFirst()

    if (!latestComment || !latestComment.body?.trim()) {
      return null
    }

    const mentions = await getDatabase()
      .selectFrom('task_comment_mention')
      .select(['mentioned_agent_id'])
      .where('tenant_id', '=', tenantId)
      .where('task_comment_id', '=', latestComment.id)
      .where(sql<boolean>`mentioned_agent_id is not null`)
      .execute()

    return {
      comment_id: latestComment.id,
      parent_comment_id: latestComment.parent_comment_id,
      body: latestComment.body.trim(),
      mentioned_agent_ids: mentions
        .map((row) => row.mentioned_agent_id)
        .filter((value): value is string => Boolean(value)),
    }
  }

  /**
   * Recovery-only persistence seam for the existing canonical confirmation Ask surface.
   *
   * Model-selected Ask/Wait decisions are owned atomically by `CoreEngineRuntimeAuthority` and
   * must never call this persistence helper. Step recovery is different: CoreEngine has already
   * decided that the prior side effect is unknown, and this helper materializes the existing
   * structured confirmation surface inside the caller's fenced recovery transaction.
   */
  private async createAskInTransaction(params: CreateSessionAskParams, trx: Transaction<Database>) {
    // Serialize the read-before-insert dedupe on the owning session. Without this lock, two
    // concurrent ask tools could both observe no open ask and each create a distinct wait.
    const owningSession = await lockSessionAskOwnerForSessionService({ tenantId: params.tenantId, trx }, params.sessionId)
    const existing = await this.getOpenAsks(params.sessionId, params.tenantId, trx)
    const existingAsk = params.recovery
      ? existing.find((candidate) => {
          const payload = (candidate.resume_payload || {}) as Record<string, unknown>
          const recovery = payload.recovery as Record<string, unknown> | undefined
          return (
            recovery?.schema === params.recovery?.schema &&
            recovery?.run_id === params.recovery?.runId &&
            recovery?.step_id === params.recovery?.stepId &&
            candidate.tool_call_id === params.toolCallId
          )
        })
      : existing[0]
    const recipient = await loadTaskHumanQuestionOwner(trx, params.tenantId, params.taskId)
    const ask =
      existingAsk ??
      ((await trx
        .insertInto('agent_session_ask')
        .values({
          id: crypto.randomUUID(),
          session_id: params.sessionId,
          tenant_id: params.tenantId,
          tool_call_id: params.toolCallId,
          resume_token: crypto.randomUUID(),
          resume_payload: {
            task_id: params.taskId,
            recipient_user_profile_id: recipient?.userProfileId ?? null,
            originating_comment_id: params.sourceCommentId,
            reasons: params.reasons,
            recommended_next_step: params.recommendedNextStep,
            ...(params.recovery
              ? {
                  recovery: {
                    schema: params.recovery.schema,
                    run_id: params.recovery.runId,
                    step_id: params.recovery.stepId,
                    options: params.recovery.options,
                  },
                }
              : {}),
          },
          surface_type: 'task_comment',
          surface_ref: {
            task_id: params.taskId,
            comment_id: params.sourceCommentId,
          },
          status: 'open',
          created_at: new Date(),
          resolved_at: null,
        })
        .returningAll()
        .executeTakeFirstOrThrow()) as SessionAskRow)

    const waitService = new WaitRequestService(trx)
    const openWaits = await waitService.listOpenWaits({
      tenantId: params.tenantId,
      sessionId: params.sessionId,
    })
    const existingWait = openWaits.find(
      (wait) => wait.kind === 'human_question' && wait.payload.ask_id === ask.id
    )
    let openedWaitEvent: RuntimeEventEnvelope | null = null
    if (!existingWait) {
      // On P06-integrated trees the write-ahead step already exists at this point. On the P07
      // pre-build base the post-hoc step is written after the tool returns, so the nullable
      // reference deliberately stays empty and the stable call id remains the origin fence.
      const step = await getStepByToolCallForSessionService({ tenantId: params.tenantId, trx }, params.runId, ask.tool_call_id)
      const opened = await waitService.openWait({
        kind: 'human_question',
        refs: {
          tenantId: params.tenantId,
          sessionId: params.sessionId,
          runId: params.runId,
          stepId: step?.id ?? null,
          callId: ask.tool_call_id,
        },
        payload: { ask_id: ask.id },
      })
      if (opened.outcome !== 'opened') {
        throw new Error(`Could not open human_question wait: ${opened.outcome}`)
      }
      if (owningSession.agent_loop_version === 'canonical') {
        openedWaitEvent = (
          await persistRuntimeEventInTransaction(
            trx,
            runtimeEventDraftForWaitTransition(opened.wait, 'wait.opened')
          )
        ).event
      }
    }

    if (!existingAsk) {
      await this.appendEvent(
        {
          sessionId: params.sessionId,
          tenantId: params.tenantId,
          runId: params.runId,
          eventType: 'ask.created',
          payload: {
            ask_id: ask.id,
            tool_call_id: ask.tool_call_id,
            resume_token: ask.resume_token,
            decision_state: params.decisionState,
          },
        },
        trx
      )
    }

    return { ask, openedWaitEvent }
  }

  /** Recovery-only seam: the caller owns the surrounding fenced transaction and postcommit fanout. */
  async createRecoveryAskInTransaction(
    params: CreateSessionAskParams & { recovery: NonNullable<CreateSessionAskParams['recovery']> },
    trx: Transaction<Database>
  ) {
    return this.createAskInTransaction(params, trx)
  }

  /**
   * Persist the one canonical Ask for a parked Evidence Research input request. The question
   * remains in `agent_session_ask.resume_payload`; the human_question wait stores only `ask_id`.
   * The caller holds the WorkPlanner and Broker fences before this method takes the session lock.
   */
  async createWorkPlannerInputAskInTransaction(
    input: WorkPlannerInputAskInTransactionInput,
    trx: Transaction<Database>
  ): Promise<WorkPlannerInputAskInTransactionResult> {
    const question = input.question.trim()
    if (
      !question ||
      question.length > 1_200 ||
      !Number.isSafeInteger(input.leaseGeneration) ||
      input.leaseGeneration < 0 ||
      !Number.isSafeInteger(input.scopeRevision) ||
      input.scopeRevision < 0
    ) {
      throw new Error('WORKPLANNER_INPUT_ASK_INVALID')
    }
    const now = input.now ?? new Date()
    const session = await lockAgentSession({ tenantId: input.tenantId, trx }, input.sessionId)
    if (
      !session ||
      session.agent_loop_version !== 'canonical' ||
      session.source_entity_type !== 'chat_thread' ||
      session.source_entity_id !== input.threadId
    ) {
      throw new Error('WORKPLANNER_INPUT_SESSION_BINDING_MISMATCH')
    }
    const origin = await getWorkPlannerOriginRunForSessionService(
      { tenantId: input.tenantId, trx }, input.agentSessionRunId, input.sessionId, input.threadId,
    )
    if (!origin) throw new Error('WORKPLANNER_INPUT_ORIGIN_BINDING_MISMATCH')

    const callId = `workplanner-input:${input.nodeId}:${input.leaseGeneration}`
    const surfaceRef = {
      schema: 'sara.workplanner.input-request.v1',
      thread_id: input.threadId,
      research_run_id: input.researchRunId,
      workplanner_run_id: input.workPlannerRunId,
      broker_run_id: input.brokerRunId,
      node_id: input.nodeId,
      lease_generation: input.leaseGeneration,
      scope_revision: input.scopeRevision,
    }
    const existingOpenAsks = await this.getOpenAsks(input.sessionId, input.tenantId, trx)
    const existing = existingOpenAsks.find((candidate) => {
      const ref = candidate.surface_ref
      return (
        candidate.surface_type === 'workplanner_input' &&
        ref.schema === surfaceRef.schema &&
        ref.thread_id === surfaceRef.thread_id &&
        ref.research_run_id === surfaceRef.research_run_id &&
        ref.workplanner_run_id === surfaceRef.workplanner_run_id &&
        ref.broker_run_id === surfaceRef.broker_run_id &&
        ref.node_id === surfaceRef.node_id &&
        ref.lease_generation === surfaceRef.lease_generation &&
        ref.scope_revision === surfaceRef.scope_revision
      )
    })
    const ask =
      existing ??
      ((await trx
        .insertInto('agent_session_ask')
        .values({
          id: crypto.randomUUID(),
          session_id: input.sessionId,
          tenant_id: input.tenantId,
          tool_call_id: callId,
          resume_token: crypto.randomUUID(),
          resume_payload: {
            schema: 'sara.workplanner.input-request.v1',
            question,
          },
          surface_type: 'workplanner_input',
          surface_ref: surfaceRef,
          status: 'open',
          created_at: now,
          resolved_at: null,
        })
        .returningAll()
        .executeTakeFirstOrThrow()) as SessionAskRow)

    const waitService = new WaitRequestService(trx)
    const existingWait = (
      await waitService.listOpenWaits({
        tenantId: input.tenantId,
        sessionId: input.sessionId,
      })
    ).find(
      (candidate) => candidate.kind === 'human_question' && candidate.payload.ask_id === ask.id
    )
    let wait = existingWait ?? null
    let openedWaitEvent: RuntimeEventEnvelope | null = null
    if (!wait) {
      const opened = await waitService.openWait({
        kind: 'human_question',
        refs: {
          tenantId: input.tenantId,
          sessionId: input.sessionId,
          runId: input.agentSessionRunId,
          stepId: null,
          callId,
        },
        payload: { ask_id: ask.id },
        now,
      })
      if (opened.outcome !== 'opened') {
        throw new Error(`WORKPLANNER_INPUT_WAIT_${opened.outcome.toUpperCase()}`)
      }
      wait = opened.wait
      openedWaitEvent = (
        await persistRuntimeEventInTransaction(
          trx,
          runtimeEventDraftForWaitTransition(opened.wait, 'wait.opened', now)
        )
      ).event
    }
    if (!existing) {
      await this.appendEvent(
        {
          sessionId: input.sessionId,
          tenantId: input.tenantId,
          runId: input.agentSessionRunId,
          eventType: 'ask.created',
          payload: { ask_id: ask.id, tool_call_id: callId, surface_type: 'workplanner_input' },
        },
        trx
      )
    }
    return { ask, wait, openedWaitEvent }
  }

  /**
   * Return the oldest still-current input request for the exact authorized Evidence Research
   * operation. The caller supplies node bindings read from the current tenant-qualified planner
   * run; this method intersects them with the canonical Ask and Wait records and the live session
   * version before exposing the single next request.
   */
  async getCurrentWorkPlannerInputRequest(
    input: WorkPlannerInputRequestLookup,
    db: AgentSessionDb = getDatabase()
  ): Promise<WorkPlannerInputRequest | null> {
    return (await this.listCurrentWorkPlannerInputRequests(input, db))[0] ?? null
  }

  async listCurrentWorkPlannerInputRequests(
    input: WorkPlannerInputRequestLookup,
    db: AgentSessionDb = getDatabase()
  ): Promise<WorkPlannerInputRequest[]> {
    const session = await withSessionRepositoryScope(db, input.tenantId, scope =>
      getWorkPlannerSessionBindingForSessionService(scope, input.sessionId),
    )
    if (
      !session ||
      session.source_entity_type !== 'chat_thread' ||
      session.source_entity_id !== input.threadId
    ) {
      return []
    }

    const nodes = new Map(input.currentNodes.map((node) => [node.nodeId, node]))
    if (nodes.size === 0) return []
    const asks = await this.getOpenAsks(input.sessionId, input.tenantId, db)
    const waits = await new WaitRequestService(db).listOpenWaits({
      tenantId: input.tenantId,
      sessionId: input.sessionId,
    })
    const waitByAskId = new Map<string, WaitRequest>()
    for (const wait of waits) {
      if (
        wait.kind === 'human_question' &&
        wait.status === 'open' &&
        wait.runId === input.agentSessionRunId &&
        wait.expectedSessionVersion === session.session_version &&
        typeof wait.payload.ask_id === 'string'
      ) {
        waitByAskId.set(wait.payload.ask_id, wait)
      }
    }

    const candidates = asks.flatMap((ask) => {
      if (ask.surface_type !== 'workplanner_input') return []
      const ref = recordObject(ask.surface_ref)
      const nodeId = typeof ref.node_id === 'string' ? ref.node_id : null
      const node = nodeId ? nodes.get(nodeId) : undefined
      const wait = waitByAskId.get(ask.id)
      const resume = recordObject(ask.resume_payload)
      const question = resume.question
      if (
        !node ||
        !wait ||
        ref.schema !== 'sara.workplanner.input-request.v1' ||
        ref.thread_id !== input.threadId ||
        ref.research_run_id !== input.researchRunId ||
        ref.workplanner_run_id !== input.workPlannerRunId ||
        ref.broker_run_id !== input.brokerRunId ||
        ref.lease_generation !== node.leaseGeneration ||
        ref.scope_revision !== node.scopeRevision ||
        ask.tool_call_id !== `workplanner-input:${node.nodeId}:${node.leaseGeneration}` ||
        wait.callId !== ask.tool_call_id ||
        wait.payload.ask_id !== ask.id ||
        resume.schema !== 'sara.workplanner.input-request.v1' ||
        typeof question !== 'string' ||
        question.trim().length === 0 ||
        question.length > 1_200
      ) {
        return []
      }
      return [{ ask, wait, node, question }]
    })
    candidates.sort((left, right) => {
      const byCreatedAt = left.ask.created_at.getTime() - right.ask.created_at.getTime()
      return byCreatedAt || left.ask.id.localeCompare(right.ask.id)
    })
    return candidates.map((current) => ({
      ask_id: current.ask.id,
      request_id: current.wait.requestId,
      question: current.question,
      node_id: current.node.nodeId,
      lease_generation: current.node.leaseGeneration,
      scope_revision: current.node.scopeRevision,
    }))
  }

  /** Resolve the exact canonical Ask and Wait for one owner-authorized research answer. */
  async resolveWorkPlannerInputAskInTransaction(
    input: ResolveWorkPlannerInputAskInTransactionInput,
    trx: Transaction<Database>
  ): Promise<ResolveWorkPlannerInputAskInTransactionResult | null> {
    const ask = await trx
      .selectFrom('agent_session_ask')
      .select(['id', 'tool_call_id', 'resume_payload', 'surface_ref'])
      .where('tenant_id', '=', input.tenantId)
      .where('session_id', '=', input.sessionId)
      .where('id', '=', input.askId)
      .where('surface_type', '=', 'workplanner_input')
      .where('status', '=', 'open')
      .forUpdate()
      .executeTakeFirst()
    if (!ask) return null
    const ref = recordObject(ask.surface_ref)
    const resume = recordObject(ask.resume_payload)
    const waits = await new WaitRequestService(trx).listOpenWaits({
      tenantId: input.tenantId,
      sessionId: input.sessionId,
    })
    const wait = waits.find(
      (candidate) =>
        candidate.requestId === input.requestId &&
        candidate.kind === 'human_question' &&
        candidate.runId === input.agentSessionRunId &&
        candidate.callId === ask.tool_call_id &&
        candidate.payload.ask_id === ask.id
    )
    if (
      !wait ||
      ref.schema !== 'sara.workplanner.input-request.v1' ||
      ref.thread_id !== input.threadId ||
      ref.research_run_id !== input.researchRunId ||
      ref.workplanner_run_id !== input.workPlannerRunId ||
      ref.broker_run_id !== input.brokerRunId ||
      ref.node_id !== input.nodeId ||
      ref.lease_generation !== input.leaseGeneration ||
      ref.scope_revision !== input.scopeRevision ||
      ask.tool_call_id !== `workplanner-input:${input.nodeId}:${input.leaseGeneration}` ||
      resume.schema !== 'sara.workplanner.input-request.v1' ||
      typeof resume.question !== 'string' ||
      resume.question.trim().length === 0 ||
      resume.question.length > 1_200
    ) {
      return null
    }

    const now = new Date()
    const resolution = await new WaitRequestService(trx).resolveWaitAsSystem({
      requestId: wait.requestId,
      tenantId: input.tenantId,
      mechanic: 'reply',
      resolution: {
        outcome: 'workplanner_input_provided',
        ask_id: ask.id,
        request_key: input.requestKey,
        lease_generation: input.leaseGeneration,
        scope_revision: input.scopeRevision,
      },
      now,
    })
    if (resolution.outcome !== 'resolved') return null

    const resolvedAsk = await trx
      .updateTable('agent_session_ask')
      .set({ status: 'resolved', resolved_at: now })
      .where('tenant_id', '=', input.tenantId)
      .where('session_id', '=', input.sessionId)
      .where('id', '=', ask.id)
      .where('surface_type', '=', 'workplanner_input')
      .where('status', '=', 'open')
      .returning('id')
      .executeTakeFirst()
    if (!resolvedAsk) throw new Error('WORKPLANNER_INPUT_ASK_RESOLUTION_CONFLICT')

    await this.appendEvent(
      {
        sessionId: input.sessionId,
        tenantId: input.tenantId,
        runId: input.agentSessionRunId,
        eventType: 'ask.resolved',
        payload: {
          ask_id: ask.id,
          wait_request_id: wait.requestId,
          tool_call_id: ask.tool_call_id,
          surface_type: 'workplanner_input',
          workplanner_run_id: input.workPlannerRunId,
          node_id: input.nodeId,
          lease_generation: input.leaseGeneration,
          scope_revision: input.scopeRevision,
        },
      },
      trx
    )
    const resolvedWaitEvent = (
      await persistRuntimeEventInTransaction(
        trx,
        runtimeEventDraftForWaitTransition(resolution.wait, 'wait.resolved', now)
      )
    ).event
    return {
      askId: ask.id,
      requestId: wait.requestId,
      resolvedWait: resolution.wait,
      resolvedWaitEvent,
    }
  }

  async resolveAsksFromTaskComment(params: {
    tenantId: string
    taskId: string
    commentId: string
    parentCommentId: string | null
    body: string
    userId: string
  }) {
    if (!params.parentCommentId) {
      return []
    }

    const openAsks = await collectAllSessionRepositoryPages(after =>
      listOpenTaskSessionAsksPage({ tenantId: params.tenantId }, params.taskId, { after }))

    if (!openAsks.length) {
      return []
    }

    const matchingAsks = openAsks.filter((ask) => {
      const surfaceRef = (ask.surface_ref || {}) as Record<string, unknown>
      const resumePayload = (ask.resume_payload || {}) as Record<string, unknown>
      const recovery = resumePayload.recovery as Record<string, unknown> | undefined
      // Recovery confirmation is a structured, exact-step operation. A prose task comment must
      // not silently choose one of its two mutation semantics; P07 can call the explicit API below.
      return (
        surfaceRef.comment_id === params.parentCommentId &&
        recovery?.schema !== 'sara.step-recovery.confirmation.v1'
      )
    })

    if (!matchingAsks.length) {
      return []
    }

    const resumedSessionIds: string[] = []

    for (const ask of matchingAsks as Array<{
      id: string
      session_id: string
      tool_call_id: string
      resume_payload: Record<string, unknown>
      surface_ref: Record<string, unknown>
    }>) {
      const resumed = await getDatabase()
        .transaction()
        .execute(async (trx) => {
          const now = new Date()
          const resolvedAsk = await trx
            .updateTable('agent_session_ask')
            .set({
              status: 'resolved',
              resolved_at: now,
              resume_payload: {
                ...ask.resume_payload,
                reply_comment_id: params.commentId,
                reply_body: params.body,
                replied_by_user_id: params.userId,
                replied_at: now.toISOString(),
              },
            })
            .where('id', '=', ask.id)
            .where('tenant_id', '=', params.tenantId)
            .where('status', '=', 'open')
            .returning('id')
            .executeTakeFirst()
          if (!resolvedAsk) return { resumed: false, resolvedWaitEvent: null }

          await new NotificationService(trx).resolveTaskQuestionNotifications({
            tenantId: params.tenantId,
            askId: ask.id,
          })

          const waitService = new WaitRequestService(trx)
          let wait = (
            await waitService.listOpenWaits({
              tenantId: params.tenantId,
              sessionId: ask.session_id,
            })
          ).find(
            (candidate) =>
              candidate.kind === 'human_question' && candidate.payload.ask_id === ask.id
          )

          // Compatibility for an ask opened immediately before the P07 rollout. The backfilled wait
          // is created and consumed inside this same transaction, so no untracked park record is
          // introduced and the existing reply remains deliverable.
          if (!wait) {
            const opened = await waitService.openWait({
              kind: 'human_question',
              refs: {
                tenantId: params.tenantId,
                sessionId: ask.session_id,
                callId: ask.tool_call_id,
              },
              payload: { ask_id: ask.id },
              now,
            })
            if (opened.outcome !== 'opened') {
              throw new Error(`Could not backfill human_question wait: ${opened.outcome}`)
            }
            wait = opened.wait
          }

          const waitResolution = await waitService.resolveWaitAsSystem({
            requestId: wait.requestId,
            tenantId: params.tenantId,
            mechanic: 'reply',
            resolution: {
              outcome: 'human_answered',
              ask_id: ask.id,
              reply_comment_id: params.commentId,
            },
            now,
          })
          if (waitResolution.outcome !== 'resolved') {
            throw new Error(`Could not resolve human_question wait: ${waitResolution.outcome}`)
          }

          const dedupeKey = `ask.resolved:${ask.id}:${params.commentId}`
          const existingPending = await trx
            .selectFrom('agent_session_pending_event')
            .select(['id'])
            .where('session_id', '=', ask.session_id)
            .where('dedupe_key', '=', dedupeKey)
            .executeTakeFirst()

          if (!existingPending) {
            await trx
              .insertInto('agent_session_pending_event')
              .values({
                id: crypto.randomUUID(),
                session_id: ask.session_id,
                tenant_id: params.tenantId,
                event_type: 'ask.resolved',
                dedupe_key: dedupeKey,
                merge_key: 'ask.resolved',
                event_payload: {
                  ask_id: ask.id,
                  wait_request_id: wait.requestId,
                  tool_call_id: ask.tool_call_id,
                  reply_comment_id: params.commentId,
                  reply_body: params.body,
                  parent_comment_id: params.parentCommentId,
                },
                created_at: now,
                processed_at: now,
                disposition: 'record_only',
              })
              .execute()
          }

          const resumedSession = await resumeSessionAfterAskForSessionService(
            { tenantId: params.tenantId, trx }, ask.session_id, wait.expectedSessionVersion, now,
          )

          await this.appendEvent(
            {
              sessionId: ask.session_id,
              tenantId: params.tenantId,
              eventType: 'ask.resolved',
              payload: {
                ask_id: ask.id,
                wait_request_id: wait.requestId,
                tool_call_id: ask.tool_call_id,
                reply_comment_id: params.commentId,
                parent_comment_id: params.parentCommentId,
              },
            },
            trx
          )
          const resolvedWaitEvent =
            resumedSession?.agent_loop_version === 'canonical'
              ? (
                  await persistRuntimeEventInTransaction(
                    trx,
                    runtimeEventDraftForWaitTransition(waitResolution.wait, 'wait.resolved', now)
                  )
                ).event
              : null
          return { resumed: Boolean(resumedSession), resolvedWaitEvent }
        })

      if (resumed.resolvedWaitEvent) {
        await fanoutRuntimeEvent(resumed.resolvedWaitEvent, {
          fanout: createRuntimeEventDualWriteFanout(getDatabase()),
          onFanoutError: createRuntimeEventFanoutErrorReporter('agent_session_reply_wait_resolved'),
        })
      }
      if (resumed.resumed) resumedSessionIds.push(ask.session_id)
    }

    return resumedSessionIds
  }

  /**
   * P09 task-message ingress. The comment is already durable through CoreEngine; this facade adds
   * only the canonical session command and its ordered receipt event. It deliberately leaves wait,
   * wake, and scheduling state unchanged.
   */
  async redirectCurrentTaskRunFromUserMessage(params: {
    tenantId: string
    taskId: string
    commentId: string
    body: string
    userId: string
    excludedSessionIds?: readonly string[]
  }): Promise<ReceiveRedirectCurrentRunResult> {
    const db = getDatabase()
    const result = await receiveRedirectCurrentRunCommand({
      db,
      tenantId: params.tenantId,
      taskId: params.taskId,
      commentId: params.commentId,
      userId: params.userId,
      text: params.body,
      excludedSessionIds: params.excludedSessionIds,
    })
    if (result.outcome === 'received') {
      await fanoutRuntimeEvent(result.event, {
        fanout: createRuntimeEventDualWriteFanout(db, {
          sourceType: 'task',
          taskId: params.taskId,
          userId: params.userId,
        }),
        onFanoutError: createRuntimeEventFanoutErrorReporter(
          'agent_session_redirect_current_run_received'
        ),
      })
    }
    return result
  }

  /**
   * P06/P07 seam for a structured recovery answer.
   *
   * `confirm_completed` can be implemented safely now: the exact ask, run, tool_call_id and step
   * are locked and settled with the resume signal in one transaction. `confirm_not_executed`
   * deliberately remains fail-closed because no owner can continue that exact persisted run and
   * tool_call_id; resolving the ask and launching a fresh run would only disguise a re-plan as a
   * durable step retry.
   */
  async resolveStepRecoveryConfirmation(params: {
    tenantId: string
    taskId: string
    askId: string
    replyCommentId: string
    replyBody: string
    userId: string
    answer: StepRecoveryConfirmationAnswer
  }): Promise<StepRecoveryConfirmationResult> {
    if (params.answer !== 'confirm_completed' && params.answer !== 'confirm_not_executed') {
      throw new Error('STEP_RECOVERY_ANSWER_INVALID: prose is not a recovery confirmation')
    }
    const db = getDatabase()
    const committed: {
      result: StepRecoveryConfirmationResult
      resolvedWaitEvent: RuntimeEventEnvelope | null
    } = await db.transaction().execute(async (trx) => {
      const ask = await lockTaskSessionRecoveryAsk(
        { tenantId: params.tenantId, trx }, params.askId)
      if (
        !ask ||
        ask.status !== 'open' ||
        ask.source_entity_type !== 'task' ||
        ask.source_entity_id !== params.taskId
      ) {
        throw new Error('STEP_RECOVERY_ASK_NOT_OPEN: exact recovery ask is not available')
      }

      const resumePayload = (ask.resume_payload || {}) as Record<string, unknown>
      const recovery = resumePayload.recovery as Record<string, unknown> | undefined
      const surfaceRef = (ask.surface_ref || {}) as Record<string, unknown>
      const stepId = typeof recovery?.step_id === 'string' ? recovery.step_id : null
      const runId = typeof recovery?.run_id === 'string' ? recovery.run_id : null
      const options = Array.isArray(recovery?.options) ? recovery.options : []
      if (
        recovery?.schema !== 'sara.step-recovery.confirmation.v1' ||
        !stepId ||
        !runId ||
        !options.includes(params.answer) ||
        surfaceRef.task_id !== params.taskId
      ) {
        throw new Error('STEP_RECOVERY_ASK_CORRELATION_INVALID: recovery metadata is incomplete')
      }

      const step = await lockRecoveryConfirmationStepForSessionService(
        { tenantId: params.tenantId, trx }, stepId, ask.session_id, runId, ask.tool_call_id,
      )
      if (!step || !['running', 'unknown'].includes(step.status)) {
        throw new Error('STEP_RECOVERY_STEP_NOT_OPEN: exact correlated step is not unresolved')
      }

      if (params.answer === 'confirm_not_executed') {
        return {
          result: {
            status: 'blocked',
            code: 'STEP_RECOVERY_CONTINUATION_OWNER_REQUIRED',
            sessionId: ask.session_id,
            stepId,
          } as const,
          resolvedWaitEvent: null,
        }
      }

      const now = new Date()
      const waitService = new WaitRequestService(trx)
      let wait = (
        await waitService.listOpenWaits({
          tenantId: params.tenantId,
          sessionId: ask.session_id,
        })
      ).find(
        (candidate) => candidate.kind === 'human_question' && candidate.payload.ask_id === ask.id
      )
      // Compatibility for recovery asks that were committed immediately before the P07 draft was
      // integrated. The backfill is resolved in this transaction and is never exposed as a second
      // independently resumable capability.
      if (!wait) {
        const opened = await waitService.openWait({
          kind: 'human_question',
          refs: {
            tenantId: params.tenantId,
            sessionId: ask.session_id,
            runId,
            stepId,
            callId: ask.tool_call_id,
          },
          payload: { ask_id: ask.id },
          now,
        })
        if (opened.outcome !== 'opened') {
          throw new Error(`Could not backfill recovery human_question wait: ${opened.outcome}`)
        }
        wait = opened.wait
      }

      const priorError =
        step.error_json && typeof step.error_json === 'object' && !Array.isArray(step.error_json)
          ? (step.error_json as Record<string, unknown>)
          : {}
      await completeRecoveryConfirmationStepForSessionService(
        { tenantId: params.tenantId, trx }, stepId, now, {
            ...priorError,
            recovery_confirmation: {
              answer: params.answer,
              reply_comment_id: params.replyCommentId,
              replied_by_user_id: params.userId,
              replied_at: now.toISOString(),
            },
          }
      )

      await trx
        .updateTable('agent_session_ask')
        .set({
          status: 'resolved',
          resolved_at: now,
          resume_payload: {
            ...resumePayload,
            recovery_answer: params.answer,
            reply_comment_id: params.replyCommentId,
            reply_body: params.replyBody,
            replied_by_user_id: params.userId,
            replied_at: now.toISOString(),
          },
        })
        .where('id', '=', ask.id)
        .where('status', '=', 'open')
        .execute()

      const waitResolution = await waitService.resolveWaitAsSystem({
        requestId: wait.requestId,
        tenantId: params.tenantId,
        mechanic: 'reply',
        resolution: {
          outcome: 'human_answered',
          ask_id: ask.id,
          run_id: runId,
          step_id: stepId,
          recovery_answer: params.answer,
          reply_comment_id: params.replyCommentId,
        },
        now,
      })
      if (waitResolution.outcome !== 'resolved') {
        throw new Error(`Could not resolve recovery human_question wait: ${waitResolution.outcome}`)
      }

      const dedupeKey = `step-recovery.confirmed:${ask.id}:${params.replyCommentId}`
      await trx
        .insertInto('agent_session_pending_event')
        .values({
          id: crypto.randomUUID(),
          session_id: ask.session_id,
          tenant_id: params.tenantId,
          event_type: 'ask.resolved',
          dedupe_key: dedupeKey,
          merge_key: 'ask.resolved',
          event_payload: {
            ask_id: ask.id,
            run_id: runId,
            step_id: stepId,
            wait_request_id: wait.requestId,
            tool_call_id: ask.tool_call_id,
            recovery_answer: params.answer,
            reply_comment_id: params.replyCommentId,
          },
          created_at: now,
          processed_at: now,
          disposition: 'record_only',
        })
        .execute()

      await trx
        .insertInto('agent_session_event')
        .values({
          id: crypto.randomUUID(),
          session_id: ask.session_id,
          tenant_id: params.tenantId,
          run_id: runId,
          event_type: 'step_recovery.confirmed',
          event_payload: {
            ask_id: ask.id,
            step_id: stepId,
            tool_call_id: ask.tool_call_id,
            answer: params.answer,
            reply_comment_id: params.replyCommentId,
          },
          created_at: now,
        })
        .execute()

      const resumedSession = await resumeSessionAfterRecoveryForSessionService(
        { tenantId: params.tenantId, trx }, ask.session_id, wait.expectedSessionVersion, now,
      )
      if (!resumedSession) {
        throw new Error('Could not resume recovery session at the wait OCC version.')
      }

      const resolvedWaitEvent =
        ask.agent_loop_version === 'canonical'
          ? (
              await persistRuntimeEventInTransaction(
                trx,
                runtimeEventDraftForWaitTransition(waitResolution.wait, 'wait.resolved', now)
              )
            ).event
          : null

      return {
        result: { status: 'resolved', sessionId: ask.session_id, stepId },
        resolvedWaitEvent,
      }
    })

    if (committed.resolvedWaitEvent) {
      await fanoutRuntimeEvent(committed.resolvedWaitEvent, {
        fanout: createRuntimeEventDualWriteFanout(db),
        onFanoutError: createRuntimeEventFanoutErrorReporter(
          'agent_session_step_recovery_wait_resolved'
        ),
      })
    }
    return committed.result
  }

  private async loadTaskSnapshot(
    tenantId: string,
    taskId: string
  ): Promise<TaskRuntimeSnapshot | null> {
    const db = getDatabase()
    const taskContactColumn = await this.getTaskContactColumn()
    const taskContactSelect =
      taskContactColumn === 'contact_id'
        ? 'contact_id'
        : taskContactColumn === 'person_id'
          ? 'person_id as contact_id'
          : sql<null>`null`.as('contact_id')
    const task = (await db
      .selectFrom('task')
      .select([
        'id',
        'title',
        'description',
        'status',
        'control_state',
        'priority',
        'due_date',
        'project_id',
        'company_id',
        taskContactSelect,
        'initiative_id',
        'hat_id',
        'assignee_user_profile_id',
        'assigned_agent_id',
        'created_by_user_profile_id',
        'created_by_agent_id',
        'updated_at',
      ] as any)
      .where('tenant_id', '=', tenantId)
      .where('id', '=', taskId)
      .where('deleted_at', 'is', null)
      .executeTakeFirst()) as TaskSnapshotDbRow | undefined
    if (!task) return null

    const [subtaskStats, commentStats] = await Promise.all([
      db
        .selectFrom('task_subtask')
        .select([
          (eb) => eb.fn.count<number>('id').as('subtask_total'),
          (eb) =>
            eb.fn
              .sum<number>(sql<number>`case when completed then 1 else 0 end`)
              .as('completed_subtask_count'),
        ])
        .where('task_id', '=', taskId)
        .executeTakeFirst(),
      db
        .selectFrom('task_comment')
        .select([(eb) => eb.fn.count<number>('id').as('comment_count')])
        .where('task_id', '=', taskId)
        .where('deleted_at', 'is', null)
        .executeTakeFirst(),
    ])

    return {
      id: task.id,
      title: task.title,
      description: task.description ?? null,
      status: task.status,
      control_state: task.control_state ?? 'active',
      priority: task.priority,
      due_date: task.due_date ?? null,
      project_id: task.project_id ?? null,
      company_id: task.company_id ?? null,
      contact_id: task.contact_id ?? null,
      initiative_id: task.initiative_id ?? null,
      hat_id: task.hat_id ?? null,
      assignee_user_profile_id: task.assignee_user_profile_id ?? null,
      assigned_agent_id: task.assigned_agent_id ?? null,
      created_by_user_profile_id: task.created_by_user_profile_id ?? null,
      created_by_agent_id: task.created_by_agent_id ?? null,
      updated_at: task.updated_at,
      subtask_total: Number(subtaskStats?.subtask_total ?? 0),
      completed_subtask_count: Number(subtaskStats?.completed_subtask_count ?? 0),
      comment_count: Number(commentStats?.comment_count ?? 0),
    }
  }

  private async loadTaskSubtasks(tenantId: string, taskId: string): Promise<TaskRuntimeSubtask[]> {
    return sortSubtasksForExecution(await taskService.listSubtasks(taskId, tenantId))
  }

  private getLatestFocusSubtaskId(
    pendingEvents: PendingEventRow[],
    fallbackSession?: { focus_subtask_id?: string | null } | null
  ): string | null {
    for (const event of [...pendingEvents].reverse()) {
      if (typeof event.event_payload?.focus_subtask_id === 'string') {
        return event.event_payload.focus_subtask_id
      }
    }
    return fallbackSession?.focus_subtask_id ?? null
  }

  private selectFocusedSubtask(params: {
    subtasks: TaskRuntimeSubtask[]
    currentAgentId: string
    parentAssignedAgentId: string | null
    preferredSubtaskId: string | null
  }): {
    focusedSubtask: TaskRuntimeSubtask | null
    waitState: SessionDecisionState | null
  } {
    const openSubtasks = params.subtasks.filter(isSubtaskOpen)
    if (!openSubtasks.length) {
      return {
        focusedSubtask: null,
        waitState: null,
      }
    }

    const preferred = params.preferredSubtaskId
      ? (openSubtasks.find((subtask) => subtask.id === params.preferredSubtaskId) ?? null)
      : null

    if (
      preferred &&
      canAgentExecuteSubtask({
        subtask: preferred,
        currentAgentId: params.currentAgentId,
        parentAssignedAgentId: params.parentAssignedAgentId,
      })
    ) {
      return {
        focusedSubtask: preferred,
        waitState: null,
      }
    }

    const actionable = openSubtasks.find((subtask) =>
      canAgentExecuteSubtask({
        subtask,
        currentAgentId: params.currentAgentId,
        parentAssignedAgentId: params.parentAssignedAgentId,
      })
    )

    if (actionable) {
      return {
        focusedSubtask: actionable,
        waitState: null,
      }
    }

    const preferredOpen = preferred ?? openSubtasks[0]!
    if (preferredOpen.assignee_user_profile_id) {
      return {
        focusedSubtask: preferredOpen,
        waitState: 'waiting_for_human',
      }
    }
    if (preferredOpen.status === 'waiting_for_human') {
      return {
        focusedSubtask: preferredOpen,
        waitState: 'waiting_for_human',
      }
    }
    if (preferredOpen.status === 'blocked') {
      return {
        focusedSubtask: preferredOpen,
        waitState: 'blocked',
      }
    }

    return {
      focusedSubtask: preferredOpen,
      waitState: null,
    }
  }

  private async hasRuntimeAction(params: {
    tenantId: string
    sessionId: string
    eventType: string
    actionKey: string
  }) {
    const existing = await getDatabase()
      .selectFrom('agent_session_event')
      .select(['id'])
      .where('tenant_id', '=', params.tenantId)
      .where('session_id', '=', params.sessionId)
      .where('event_type', '=', params.eventType)
      .where(sql<boolean>`event_payload->>'action_key' = ${params.actionKey}`)
      .executeTakeFirst()

    return Boolean(existing)
  }

  private async resolveMentionTargets(params: {
    tenantId: string
    task: TaskRuntimeSnapshot
    agentId: string
    evaluationState: SessionDecisionState
    focusedSubtask?: TaskRuntimeSubtask | null
  }): Promise<MentionTarget[]> {
    const targets: MentionTarget[] = []

    if (
      params.evaluationState === 'waiting_for_human' &&
      params.focusedSubtask?.assignee_user_profile_id
    ) {
      const userProfile = await getDatabase()
        .selectFrom('user_profiles' as any)
        .select(['id', 'display_name', 'full_name'])
        .where('tenant_id', '=', params.tenantId as any)
        .where('id', '=', params.focusedSubtask.assignee_user_profile_id as any)
        .executeTakeFirst()

      if (userProfile) {
        targets.push({
          type: 'user',
          id: userProfile.id as string,
          label:
            (userProfile.display_name as string | null) ||
            (userProfile.full_name as string | null) ||
            'Owner',
        })
        return targets
      }
    }

    if (params.evaluationState === 'waiting_for_human' && params.task.created_by_user_profile_id) {
      const userProfile = await getDatabase()
        .selectFrom('user_profiles' as any)
        .select(['id', 'display_name', 'full_name'])
        .where('tenant_id', '=', params.tenantId as any)
        .where('id', '=', params.task.created_by_user_profile_id as any)
        .executeTakeFirst()

      if (userProfile) {
        targets.push({
          type: 'user',
          id: userProfile.id as string,
          label:
            (userProfile.display_name as string | null) ||
            (userProfile.full_name as string | null) ||
            'Owner',
        })
      }
    }

    if (
      params.evaluationState === 'waiting_for_ai' &&
      params.task.created_by_agent_id &&
      params.task.created_by_agent_id !== params.agentId
    ) {
      const agent = await getDatabase()
        .selectFrom('agent')
        .select(['id', 'display_name', 'name'])
        .where('tenant_id', '=', params.tenantId)
        .where('id', '=', params.task.created_by_agent_id)
        .executeTakeFirst()

      if (agent) {
        targets.push({
          type: 'agent',
          id: agent.id,
          label: agent.display_name || agent.name || 'AI Employee',
        })
      }
    }

    return targets
  }

  private async ensureTaskSessionInDatabase(
    db: AgentSessionDb,
    params: {
      tenantId: string
      taskId: string
      agentId: string
      reason: string
      payload?: Record<string, unknown>
    },
    agentLoopVersion: string,
    now: Date,
    enqueueWake: boolean
  ) {
    const existing = await withSessionRepositoryScope(db, params.tenantId, scope =>
      findTaskSessionForSessionService(scope, params.taskId, params.agentId, agentLoopVersion),
    )

    const session =
      existing ||
      (await withSessionRepositoryScope(db, params.tenantId, scope => createTaskSessionForSessionService(scope, {
          id: crypto.randomUUID(),
          session_type: 'task',
          source_entity_type: 'task',
          source_entity_id: params.taskId,
          agent_id: params.agentId,
          agent_loop_version: agentLoopVersion,
          policy_id: null,
          model_id: null,
          status: 'active',
          decision_state: null,
          awaiting_input: false,
          last_prompt_hash: null,
          last_action_log_id: null,
          next_recheck_at: now,
          lock_status: 'idle',
          session_version: 1,
          active_run_id: null,
          lock_acquired_at: null,
          lock_expires_at: null,
          last_task_snapshot_hash: null,
          last_task_snapshot_at: null,
          cumulative_prompt_tokens: 0,
          cumulative_completion_tokens: 0,
          compaction_generation: 0,
          last_compacted_at: null,
          failure_fingerprint: null,
          consecutive_failures: 0,
          last_forced_yield_reason: null,
          active_tool_scope_hash: null,
          focus_subtask_id: null,
          focus_subtask_title: null,
          created_at: now,
          updated_at: now,
        })))

    const focusSubtaskId =
      typeof params.payload?.focus_subtask_id === 'string' ? params.payload.focus_subtask_id : null
    if (enqueueWake) {
      const dedupeKey = `${params.reason}:${params.taskId}:${params.agentId}:${focusSubtaskId ?? 'none'}`
      const existingPending = await db
        .selectFrom('agent_session_pending_event')
        .select(['id'])
        .where('session_id', '=', session.id)
        .where('dedupe_key', '=', dedupeKey)
        .where('processed_at', 'is', null)
        .executeTakeFirst()

      if (!existingPending) {
        const causeId = crypto.randomUUID()
        await db
          .insertInto('agent_session_pending_event')
          .values({
            id: causeId,
            session_id: session.id,
            tenant_id: params.tenantId,
            event_type: params.reason,
            dedupe_key: dedupeKey,
            merge_key: params.reason,
            event_payload: withSessionWakeCause(params.payload ?? {}, {
              causeId,
              tenantId: params.tenantId,
              sessionId: session.id,
              sourceRunId: session.active_run_id,
              reason: params.reason,
              availableAt: now,
            }),
            created_at: now,
            processed_at: null,
          })
          .execute()
      }
    }

    await withSessionRepositoryScope(db, params.tenantId, scope => wakeTaskSessionForSessionService(scope, session.id, {
        next_recheck_at:
          session.next_recheck_at && session.next_recheck_at < now ? session.next_recheck_at : now,
        status: 'active',
        focus_subtask_id: focusSubtaskId ?? session.focus_subtask_id ?? null,
        focus_subtask_title:
          (typeof params.payload?.focus_subtask_title === 'string'
            ? params.payload.focus_subtask_title
            : null) ??
          session.focus_subtask_title ??
          null,
        updated_at: now,
      }))

    return { session, created: existing === undefined }
  }

  async ensureTaskSession(params: {
    tenantId: string
    taskId: string
    agentId: string
    reason: string
    payload?: Record<string, unknown>
  }) {
    const db = getDatabase()
    const now = new Date()
    const agentLoopVersion = resolveRunnableAgentLoopVersionId(
      typeof params.payload?.agent_loop_version === 'string'
        ? params.payload.agent_loop_version
        : null
    )
    const { session } = await db
      .transaction()
      .execute((trx) => this.ensureTaskSessionInDatabase(trx, params, agentLoopVersion, now, true))

    await this.appendEvent({
      sessionId: session.id,
      tenantId: params.tenantId,
      eventType: 'session.wake',
      payload: {
        reason: params.reason,
      },
    })

    return session.id
  }

  /**
   * Transaction-local variant for a CoreEngine operation that must create or wake the canonical
   * Task session atomically with its own action and pending event. The caller owns the transaction;
   * this method never opens or commits a second one.
   */
  async ensureTaskSessionInTransaction(
    trx: Transaction<Database>,
    params: {
      tenantId: string
      taskId: string
      agentId: string
      reason: string
      payload?: Record<string, unknown>
    }
  ) {
    const now = new Date()
    const agentLoopVersion = resolveRunnableAgentLoopVersionId(
      typeof params.payload?.agent_loop_version === 'string'
        ? params.payload.agent_loop_version
        : null
    )
    const { session, created } = await this.ensureTaskSessionInDatabase(
      trx,
      params,
      agentLoopVersion,
      now,
      false
    )
    await this.appendEvent(
      {
        sessionId: session.id,
        tenantId: params.tenantId,
        eventType: 'session.wake',
        payload: { reason: params.reason },
      },
      trx
    )
    return {
      sessionId: session.id,
      disposition: created ? ('created' as const) : ('existing' as const),
    }
  }

  async wakeTaskSessionForTask(params: {
    tenantId: string
    taskId: string
    reason: string
    explicitAgentIds?: string[]
    payload?: Record<string, unknown>
  }) {
    const task = await this.loadTaskSnapshot(params.tenantId, params.taskId)
    if (!task) return []
    if (task.status === 'backlog' || task.control_state !== 'active') return []

    const agentIds = new Set<string>()
    if (task.assigned_agent_id) {
      agentIds.add(task.assigned_agent_id)
    }
    for (const agentId of params.explicitAgentIds || []) {
      if (agentId) agentIds.add(agentId)
    }

    const sessionIds: string[] = []
    for (const agentId of agentIds) {
      sessionIds.push(
        await this.ensureTaskSession({
          tenantId: params.tenantId,
          taskId: params.taskId,
          agentId,
          reason: params.reason,
          payload: params.payload,
        })
      )
    }
    return sessionIds
  }

  private async claimSession(tenantId: string, sessionId: string) {
    const now = new Date()
    const expiresAt = addMinutes(now, this.leaseMinutes)
    const current = await this.getSessionForTenant(tenantId, sessionId)

    if (!current) return null
    if (
      current.lock_status === 'processing' &&
      current.lock_expires_at &&
      current.lock_expires_at > now
    ) {
      return null
    }

    const runId = crypto.randomUUID()
    const claimed = await claimSessionForSessionService({ tenantId }, sessionId, {
        lock_status: 'processing',
        active_run_id: runId,
        lock_acquired_at: now,
        lock_expires_at: expiresAt,
        updated_at: now,
        session_version: current.session_version + 1,
      })

    if (claimed?.source_entity_type === 'task' && claimed.source_entity_id) {
      publishTaskRealtimeEvent({
        tenantId,
        taskId: claimed.source_entity_id,
        kind: 'task.runtime.changed',
        source: 'agent_session.claim',
        payload: {
          session_id: claimed.id,
          status: claimed.status,
          lock_status: claimed.lock_status,
          active_run_id: claimed.active_run_id,
          decision_state: claimed.decision_state,
        },
      })
    }

    return claimed
  }

  private async releaseSession(params: {
    tenantId: string
    taskId: string | null
    sessionId: string
    runId: string
    decisionState: SessionDecisionState
    promptHash: string
    policyId: string | null
    modelId: string | null
    actionLogId?: string | null
    toolScopeHash: string
    nextRecheckAt: Date | null
    awaitingInput: boolean
    lastForcedYieldReason?: string | null
    focusSubtaskId?: string | null
    focusSubtaskTitle?: string | null
    taskSnapshotHash?: string | null
    taskSnapshotAt?: Date | null
  }) {
    await getDatabase().transaction().execute(async (trx) => {
      const updated = await releaseSessionForSessionService(
        { tenantId: params.tenantId, trx }, params.sessionId, params.runId, {
          status: inferLoopStatus(params.decisionState),
          decision_state: params.decisionState,
          awaiting_input: params.awaitingInput,
          last_prompt_hash: params.promptHash,
          last_action_log_id: params.actionLogId ?? null,
          next_recheck_at: params.nextRecheckAt,
          policy_id: params.policyId,
          model_id: params.modelId,
          active_tool_scope_hash: params.toolScopeHash,
          lock_status: params.awaitingInput ? 'yielding' : 'idle',
          active_run_id: null,
          lock_acquired_at: null,
          lock_expires_at: null,
          last_task_snapshot_hash: params.taskSnapshotHash ?? null,
          last_task_snapshot_at: params.taskSnapshotAt ?? null,
          last_forced_yield_reason: params.lastForcedYieldReason ?? null,
          focus_subtask_id: params.focusSubtaskId ?? null,
          focus_subtask_title: params.focusSubtaskTitle ?? null,
          updated_at: new Date(),
        }
      )
      if (updated && inferLoopStatus(params.decisionState) === 'completed') {
        await closeAsksOfEndedSessions(trx, {
          tenantId: params.tenantId, sessionId: params.sessionId, reason: 'session_terminal_state',
        })
      }
    })

    if (params.taskId) {
      publishTaskRealtimeEvent({
        tenantId: params.tenantId,
        taskId: params.taskId,
        kind: 'task.runtime.changed',
        source: 'agent_session.release',
        payload: {
          session_id: params.sessionId,
          decision_state: params.decisionState,
          awaiting_input: params.awaitingInput,
          next_recheck_at: params.nextRecheckAt?.toISOString() ?? null,
          active_run_id: null,
        },
      })
    }
  }

  private async recordFailure(params: {
    sessionId: string
    tenantId: string
    runId?: string | null
    toolKey: string
    payload: Record<string, unknown>
    error: unknown
  }) {
    const session = await getAgentSession({ tenantId: params.tenantId }, params.sessionId)
    if (!session) return

    const errorClass = params.error instanceof Error ? params.error.name || 'Error' : 'RuntimeError'
    const fingerprint = stableHash({
      session_type: session.session_type,
      session_id: session.id,
      tool_key: params.toolKey,
      normalized_payload: params.payload,
      error_class: errorClass,
    })
    const repeated = session.failure_fingerprint === fingerprint
    const consecutiveFailures = repeated ? session.consecutive_failures + 1 : 1
    const forceYield = consecutiveFailures >= 3
    const now = new Date()

    await updateSessionFailureForSessionService({ tenantId: params.tenantId }, params.sessionId, {
        failure_fingerprint: fingerprint,
        consecutive_failures: consecutiveFailures,
        decision_state: forceYield ? 'blocked' : session.decision_state,
        awaiting_input: forceYield,
        last_forced_yield_reason: forceYield ? errorClass : null,
        next_recheck_at: forceYield ? addMinutes(now, 30) : addMinutes(now, 10),
        lock_status: forceYield ? 'yielding' : 'idle',
        active_run_id: null,
        lock_acquired_at: null,
        lock_expires_at: null,
        updated_at: now,
      })

    await this.appendEvent({
      sessionId: params.sessionId,
      tenantId: params.tenantId,
      runId: params.runId ?? null,
      eventType: forceYield ? 'session.force_yield' : 'session.error',
      payload: {
        error_class: errorClass,
        message: params.error instanceof Error ? params.error.message : String(params.error),
        consecutive_failures: consecutiveFailures,
      },
    })
  }

  /**
   * Compatibility facade for callers that still address a persisted session directly.
   *
   * There is only one runnable loop: the canonical AI Employee strategy. Rollout gates may control
   * scheduling, but they must never select a second decision implementation or a model-facing
   * write path that can bypass typed CoreEngine authority.
   */
  async processSession(
    sessionId: string,
    tenantId?: string,
    runType: 'manual' | 'heartbeat' | 'webhook' | 'system' = 'manual'
  ) {
    if (!tenantId) {
      throw new OperationError('Tenant context is required', 'UNAUTHORIZED', 401)
    }
    const session = await getProcessSessionIdentityForSessionService({ tenantId }, sessionId)

    if (!session) {
      throw new OperationError('Session not found', 'NOT_FOUND', 404)
    }
    if (
      isAgentSessionCancellationTerminal({
        status: session.status,
        decisionState: session.decision_state,
      })
    ) {
      return null
    }
    if (
      !['task', 'chat_thread', 'ai_chore', 'agent_subprocess_dispatch'].includes(
        session.source_entity_type
      )
    ) {
      throw new OperationError('Unsupported session source', 'INVALID_INPUT', 400)
    }
    if (!['task', 'chat', 'chore', 'research'].includes(session.session_type)) {
      throw new OperationError('Unsupported session type', 'INVALID_INPUT', 400)
    }

    const versionId = resolveRunnableAgentLoopVersionId(session.agent_loop_version)
    const sourceType = this.getCanonicalAgentSourceType(session)
    if (!sourceType) {
      throw new OperationError('Unsupported session source', 'INVALID_INPUT', 400)
    }

    return getAgentLoopStrategy(versionId).execute({
      tenantId: session.tenant_id,
      taskId: session.source_entity_type === 'task' ? session.source_entity_id : null,
      sessionType: session.session_type as 'task' | 'chat' | 'chore' | 'research',
      sourceType,
      sourceEntityType: session.source_entity_type as
        | 'task'
        | 'chat_thread'
        | 'ai_chore'
        | 'agent_subprocess_dispatch',
      sourceEntityId: session.source_entity_id,
      chatThreadId: session.source_entity_type === 'chat_thread' ? session.source_entity_id : null,
      choreId: session.source_entity_type === 'ai_chore' ? session.source_entity_id : null,
      agentSessionId: session.id,
      agentId: session.agent_id,
      versionId,
      source: runType,
      requestedByUserId: null,
      triggerId: session.id,
      reason: runType === 'heartbeat' ? 'compat_due_session' : 'compat_process_session',
      overrideVersionId: versionId,
    })
  }

  async processDueSessions(limit = 20) {
    if (!Number.isInteger(limit) || limit < 0 || BigInt(limit) > 9223372036854775807n) {
      throw new Error('Session processing limit must fit a non-negative database integer')
    }
    if (limit === 0) return []
    const now = new Date()
    const loopVersion = getDefaultAgentLoopVersionId()
    type Candidate = Awaited<ReturnType<typeof listDueSessionCandidatesPageForSessionService>>['rows'][number]
    const candidates: Candidate[] = []

    async function collectTenantCandidates(tenantId: string) {
      await runWithDatabaseTenantContext(
        { tenantId, userId: null, tenantRole: 'worker', isPlatformAdmin: false },
        async () => {
          let after: string | null = null
          let collected = 0
          do {
            const page = await listDueSessionCandidatesPageForSessionService(
              { tenantId }, now, loopVersion, { after, size: Math.min(500, limit - collected) },
            )
            candidates.push(...page.rows)
            collected += page.rows.length
            after = page.next
          } while (after !== null && collected < limit)
        },
      )
    }

    const scopedTenantId = getDatabaseTenantContext()?.tenantId
    if (scopedTenantId) {
      await collectTenantCandidates(scopedTenantId)
    } else {
      let after: string | null = null
      do {
        const page = await listAgentSessionRecoveryTenantsPage({ after })
        for (const tenant of page.rows) await collectTenantCandidates(tenant.id)
        after = page.next
      } while (after !== null)
    }
    // Every global top-N row lies in its tenant's top-N prefix. Preserve timestamp microseconds.
    candidates.sort((left, right) =>
      left.ordering_token < right.ordering_token ? -1 : left.ordering_token > right.ordering_token ? 1
        : left.id < right.id ? -1 : left.id > right.id ? 1 : 0,
    )
    const processed = []
    for (const session of candidates.slice(0, limit)) {
      const result = await runWithDatabaseTenantContext(
        { tenantId: session.tenant_id, userId: null, tenantRole: 'worker', isPlatformAdmin: false },
        () => this.processSession(session.id, session.tenant_id, 'heartbeat'),
      )
      if (result) processed.push(result)
    }
    return processed
  }

  private diagnosticThreads(tenantId: string, userId: string) {
    return getDatabase().selectFrom('chat_threads')
      .where('tenant_id', '=', tenantId)
      .where(chatThreadReadableBy('chat_threads', userId))
      .where(sql<boolean>`NOT EXISTS (SELECT 1 FROM object_ref withheld
        WHERE withheld.tenant_id = chat_threads.tenant_id AND withheld.object_type = 'chat_thread'
          AND withheld.object_id = chat_threads.id AND ${withheldChatSource(userId)})`)
  }

  async diagnosticAccess(tenantId: string, sessionId: string, userId: string) {
    const [session, runs] = await Promise.all([
      getSessionSourceBindingForSessionService({ tenantId }, sessionId),
      readDiagnosticRunOwners({ tenantId }, sessionId, userId),
    ])
    let sourceOwner: string | null = null
    if (session?.source_entity_type === 'chat_thread') {
      const thread = await this.diagnosticThreads(tenantId, userId).select('owner_user_id')
        .where('id', '=', session.source_entity_id).executeTakeFirst()
      if (!thread) return { wholeSession: false, readableRuns: new Set<string>() }
      sourceOwner = thread.owner_user_id
    } else if (session && ['ai_chore', 'agent_subprocess_dispatch'].includes(session.source_entity_type)) {
      sourceOwner = (await this.resolveSessionOwnerBinding(getDatabase(), session)).userId
    }
    const readableRuns = new Set(runs.filter(run => {
      if (run.chat_turn_id) return run.readable && run.requested_by_user_id === userId
      return (run.principal ?? sourceOwner) === userId
    }).map(run => run.id))
    // Session-wide context is not attributable to a single turn in mixed sessions.
    const wholeSession = readableRuns.size === runs.length &&
      (sourceOwner === userId || (runs.length > 0 && session?.source_entity_type !== 'chat_thread'))
    return { wholeSession, readableRuns }
  }

  async getSessionPreview(params: {
    tenantId: string
    /** Server-authenticated actor, never a client filter. */
    userId?: string
    isPlatformAdmin?: boolean
    sessionType?: string
    sourceEntityId?: string
    agentId?: string
    limit?: number
    cursor?: string
  }) {
    const db = getDatabase()
    const userId = params.userId ?? getDatabaseTenantContext()?.userId
    const page = await listSessionPreviewPageForSessionService(
      { tenantId: params.tenantId },
      { userId, sessionType: params.sessionType,
        sourceEntityId: params.sourceEntityId, agentId: params.agentId },
      { after: params.cursor, size: Math.max(1, Math.min(params.limit ?? 75, 200)) },
    )
    const sessions = page.rows

    const taskIds = sessions
      .filter((session) => session.source_entity_type === 'task')
      .map((session) => session.source_entity_id)
    const chatThreadIds = sessions
      .filter((session) => session.source_entity_type === 'chat_thread')
      .map((session) => session.source_entity_id)

    const [tasks, chatThreads] = await Promise.all([
      taskIds.length
        ? db
            .selectFrom('task')
            .select(['id', 'title', 'status', 'priority', 'due_date'])
            .where('tenant_id', '=', params.tenantId)
            .where('id', 'in', taskIds)
            .execute()
        : [],
      chatThreadIds.length && (params.isPlatformAdmin || userId)
        ? (params.isPlatformAdmin
            ? db.selectFrom('chat_threads').where('tenant_id', '=', params.tenantId)
            : this.diagnosticThreads(params.tenantId, userId!))
            .select(['id', 'title', 'current_mode', 'context_type', 'agent_status'])
            .where('id', 'in', chatThreadIds)
            .execute()
        : [],
    ])
    const taskById = new Map(tasks.map((task) => [task.id, task]))
    const chatThreadById = new Map(chatThreads.map((thread) => [thread.id, thread]))
    const routineSourceBySessionId = await this.loadRoutineSources(
      params.tenantId,
      sessions.filter((session) => session.session_type === 'routine' || session.session_type === 'task')
    )

    return {
      next_cursor: page.next,
      has_more: page.next !== null,
      sessions: sessions.map((session: any) => ({
        id: session.id,
        session_type: session.session_type,
        source_entity_type: session.source_entity_type,
        source_entity_id: session.source_entity_id,
        source_label:
          session.source_entity_type === 'task'
            ? (taskById.get(session.source_entity_id)?.title ?? 'Untitled task')
            : session.source_entity_type === 'chat_thread'
              ? (chatThreadById.get(session.source_entity_id)?.title ?? 'Untitled chat')
              : session.session_type === 'routine'
                ? `Routine ‚${routineSourceBySessionId.get(session.id)?.name ?? session.source_entity_id}‘`
                : `${session.source_entity_type} ${session.source_entity_id}`,
        source_principal_label: routineSourceBySessionId.get(session.id)?.principal ?? null,
        source_summary:
          session.source_entity_type === 'task'
            ? [
                taskById.get(session.source_entity_id)?.status
                  ? `Task status: ${taskById.get(session.source_entity_id)?.status}`
                  : null,
                taskById.get(session.source_entity_id)?.priority
                  ? `Priority: ${taskById.get(session.source_entity_id)?.priority}`
                  : null,
                taskById.get(session.source_entity_id)?.due_date
                  ? `Due: ${taskById.get(session.source_entity_id)?.due_date?.toISOString()}`
                  : null,
              ]
                .filter(Boolean)
                .join(' · ')
            : session.source_entity_type === 'chat_thread'
              ? [
                  chatThreadById.get(session.source_entity_id)?.current_mode
                    ? `Chat mode: ${chatThreadById.get(session.source_entity_id)?.current_mode}`
                    : null,
                  chatThreadById.get(session.source_entity_id)?.context_type
                    ? `Context: ${chatThreadById.get(session.source_entity_id)?.context_type}`
                    : null,
                  chatThreadById.get(session.source_entity_id)?.agent_status
                    ? `Agent status: ${chatThreadById.get(session.source_entity_id)?.agent_status}`
                    : null,
                ]
                  .filter(Boolean)
                  .join(' · ')
              : '',
        source_href:
          session.source_entity_type === 'task'
            ? `/tasks`
            : session.source_entity_type === 'chat_thread'
              ? `/chat?conversation=${session.source_entity_id}`
              : null,
        agent_id: session.agent_id,
        model_id: session.model_id,
        agent_label:
          session.agent_display_name ||
          session.agent_name ||
          session.agent_role_name ||
          session.agent_role ||
          'AI Employee',
        status: session.status,
        decision_state: session.decision_state,
        last_forced_yield_reason: session.last_forced_yield_reason ?? null,
        awaiting_input: session.awaiting_input,
        next_recheck_at: session.next_recheck_at?.toISOString() ?? null,
        lock_status: session.lock_status,
        active_run_id: session.active_run_id,
        focus_subtask_id: session.focus_subtask_id,
        focus_subtask_title: session.focus_subtask_title,
        ...(session.source_entity_type === 'chat_thread' && !params.isPlatformAdmin &&
          !chatThreadById.has(session.source_entity_id) && {
            content_restricted: true, source_label: null, source_summary: null,
            source_href: null, focus_subtask_title: null,
          }),
        created_at: session.created_at.toISOString(),
        updated_at: session.updated_at.toISOString(),
      })),
    }
  }

  async getPromptPreview(tenantId: string, sessionId: string) {
    const session = await getAgentSession({ tenantId }, sessionId)
    if (!session) return null

    if (session.session_type !== 'task' || session.source_entity_type !== 'task') {
      return null
    }

    const task = await this.loadTaskSnapshot(tenantId, session.source_entity_id)
    if (!task) return null

    return agentRuntimeService.getResolvedPromptPreview(tenantId, session.agent_id, task.hat_id)
  }

  /** Routine names and run principals for routine and task sessions. */
  private async loadRoutineSources(
    tenantId: string,
    sessions: ReadonlyArray<{ id: string; source_entity_id: string; session_type: string }>
  ): Promise<Map<string, { name: string | null; principal: string | null }>> {
    if (!sessions.length) return new Map()
    const db = getDatabase()
    const routineIds = sessions.filter(session => session.session_type === 'routine').map(session => session.source_entity_id)
    const [automations, runs] = await Promise.all([
      routineIds.length ? db
        .selectFrom('automation_run as run')
        .innerJoin('automation', (join) =>
          join.onRef('automation.id', '=', 'run.automation_id').onRef('automation.tenant_id', '=', 'run.tenant_id')
        )
        .select(['run.id as run_id', 'automation.name as name'])
        .where('run.tenant_id', '=', tenantId)
        .where('run.id', 'in', routineIds)
        .execute() : Promise.resolve([]),
      collectAllSessionRepositoryPages(after => listRoutineRunPrincipalsPageForSessionService(
        { tenantId }, sessions.map(session => session.id), { after },
      )),
    ])
    const principalBySession = new Map<string, string>()
    const taskSessionIds = new Set(sessions.filter(session => session.session_type === 'task').map(session => session.id))
    for (const run of runs) {
      const principal = run.principal_user_id
      if (typeof principal === 'string') principalBySession.set(run.session_id, principal)
      else if (taskSessionIds.has(run.session_id)) principalBySession.delete(run.session_id)
    }
    const principalIds = [...new Set(principalBySession.values())]
    const profiles = principalIds.length
      ? await (db as any)
          .selectFrom('user_profiles')
          .select(['user_id', 'display_name', 'full_name', 'email'])
          .where('tenant_id', '=', tenantId)
          .where('user_id', 'in', principalIds)
          .execute()
      : []
    const principalName = new Map<string, string | null>(
      profiles.map((profile: any) => [profile.user_id, profile.display_name || profile.full_name || profile.email || null])
    )
    const nameByRun = new Map(automations.map((row) => [row.run_id, row.name]))
    return new Map(
      sessions.map((session) => {
        const principalId = principalBySession.get(session.id)
        return [session.id, {
          name: nameByRun.get(session.source_entity_id) ?? null,
          principal: principalId ? (principalName.get(principalId) ?? principalId) : null,
        }]
      })
    )
  }

  private getCanonicalAgentSourceType(session: {
    session_type: string
    source_entity_type: string
  }): 'task' | 'chat' | 'chore' | 'research' | 'routine' | 'mail_routine' | null {
    return (
      resolveCanonicalAiEmployeeSourceTuple({
        sessionType: session.session_type,
        sourceEntityType: session.source_entity_type,
      })?.sourceType ?? null
    )
  }

  private async getCanonicalAgentNativeToolMatrix(
    tenantId: string,
    session: {
      agent_id: string
      agent_loop_version: string
      session_type: string
      source_entity_type: string
      source_entity_id: string
    }
  ): Promise<ToolMatrixItem[] | null> {
    if (session.agent_loop_version !== 'canonical') {
      return null
    }

    const sourceType = this.getCanonicalAgentSourceType(session)
    if (!sourceType) {
      return null
    }

    if (sourceType === 'chat') {
      // Diagnostics have no live turn. Resolve the current workspace catalog without
      // dispatching a chat or reading the conversation. The run snapshot is scoped separately.
      const db = getDatabase()
      const [capabilities, surface] = await Promise.all([
        loadChatCapabilities(db, tenantId),
        readChatToolSurface(db, tenantId),
      ])
      return getCanonicalAgentChatToolDefinitions(capabilities, tenantId, surface)
        .map(mapCanonicalAgentNativeToolToMatrixItem)
    }

    const sourceAdapter = getCanonicalAgentSourceAdapter(sourceType)
    const contextInput = buildCanonicalAgentSourceContextInput({
      tenantId,
      sourceType,
      sourceEntityId: session.source_entity_id,
      agentId: session.agent_id,
      versionId: session.agent_loop_version,
      // A display of the tool matrix is not a run: nobody is acting, so no commenter or assignee
      // profile is passed off as a requester. Task inputs also pin triggerActorUserId to null so a
      // historical resolved Ask cannot be mistaken for the actor of this display.
      requestedByUserId: null,
    })

    const context = await sourceAdapter.loadContext(contextInput)
    return sourceAdapter.getToolDefinitions(context).map(mapCanonicalAgentNativeToolToMatrixItem)
  }

  async getTools(tenantId: string, sessionId: string) {
    const session = await getAgentSession({ tenantId }, sessionId)
    if (!session) return null
    const canonicalAgentTools = await this.getCanonicalAgentNativeToolMatrix(tenantId, session)
    if (canonicalAgentTools) {
      return {
        tools: canonicalAgentTools,
      }
    }
    const policy = await taskslabService.getEffectivePolicy(tenantId, session.agent_id)
    const decisionState = (session.decision_state || 'ready_to_act') as SessionDecisionState
    return {
      tools: buildToolMatrix({
        decisionState,
        actionRules: policy.action_rules_json,
        collaborationRules: policy.collaboration_rules_json,
      }),
    }
  }

  async getToolRegistry(tenantId: string, sessionId: string) {
    const session = await getAgentSession({ tenantId }, sessionId)
    if (!session) return null

    const [catalog, sessionTools, runs, steps] = await Promise.all([
      getDatabase()
        .selectFrom('tool_catalog')
        .selectAll()
        .where('status', '=', 'active')
        .orderBy('category', 'asc')
        .orderBy('tool_key', 'asc')
        .execute(),
      this.getTools(tenantId, sessionId),
      this.getRuns(tenantId, sessionId),
      this.getSteps(tenantId, sessionId),
    ])
    const currentSurface = sessionTools?.tools ?? []
    const latestRun = runs[0] ?? null
    const latestRunToolSnapshot =
      latestRun && latestRun.tool_scope_snapshot_json ? latestRun.tool_scope_snapshot_json : null
    const snapshotTools = Array.isArray(
      (latestRunToolSnapshot as Record<string, unknown> | null)?.tools
    )
      ? (((latestRunToolSnapshot as Record<string, unknown>).tools || []) as Array<
          Record<string, unknown>
        >)
      : []
    const snapshotToolKeys = new Set(
      snapshotTools
        .map((tool) => tool.name ?? tool.tool_key ?? tool.key)
        .filter((tool): tool is string => typeof tool === 'string' && tool.trim().length > 0)
    )
    const currentToolKeys = new Set(currentSurface.map((tool) => String(tool.tool_key)))
    const catalogKeys = new Set(catalog.map((tool) => tool.tool_key))
    const aliasMap = getCanonicalAgentToolAliases()
    const usedStepTools = Array.from(
      new Set(
        steps.map((step) => step.tool_key).filter((tool) => tool && !tool.startsWith('runtime.'))
      )
    ).sort()
    const stepToolsMissingFromCurrentSurface = usedStepTools.filter(
      (tool) => !currentToolKeys.has(tool) && !snapshotToolKeys.has(tool)
    )
    const currentToolsMissingFromCatalog = Array.from(currentToolKeys)
      .filter((tool) => !catalogKeys.has(tool))
      .sort()
    const legacyAliasesActiveInCatalog = catalog
      .map((tool) => tool.tool_key)
      .filter((tool) => aliasMap.has(tool))
      .sort()

    return {
      catalog,
      session_tools: currentSurface,
      current_surface: currentSurface,
      latest_run_tool_snapshot: latestRunToolSnapshot,
      used_step_tools: usedStepTools,
      diagnostics: {
        schema: 'agent_runtime_tool_registry_diagnostics.v1',
        canonical_source: 'canonical_agent_code_registry',
        catalog_role: 'synced_search_ui_audit_mirror',
        latest_run_id: latestRun?.id ?? null,
        latest_run_tool_scope_hash: latestRun?.tool_scope_hash ?? null,
        latest_run_snapshot_available: Boolean(latestRunToolSnapshot),
        current_tools_missing_from_catalog: currentToolsMissingFromCatalog,
        step_tools_missing_from_current_or_snapshot_surface: stepToolsMissingFromCurrentSurface,
        legacy_aliases_active_in_catalog: legacyAliasesActiveInCatalog,
      },
    }
  }

  async getRunUsage(scope: TenantScope, sessionId: string, runIds: readonly string[]) {
    const rows = await listUsageCostRowsForRuns(scope, sessionId, runIds)
    const runs = new Map<string, AgentRuntimeUsageRunAccumulator>()
    for (const row of rows) accumulateUsageRow(runs, row)

    const summaries = new Map<string, Pick<AgentRuntimeUsageRun, 'usage' | 'cost'>>()
    for (const run of runs.values()) {
      const attempts = [...run.attempts.values()]
      summaries.set(run.run_id, { usage: summarizeUsage(attempts), cost: summarizeCost(attempts) })
    }
    return summaries
  }

  async getUsageTree(
    tenantId: string,
    selectedSessionId: string
  ): Promise<AgentRuntimeUsageTree> {
    type UsageTreeNodeAccumulator = {
      session_id: string
      parent_session_id: string | null
      dispatch_id: string | null
      runs: Map<string, AgentRuntimeUsageRunAccumulator>
      children: UsageTreeNodeAccumulator[]
    }

    const selectedSession = await getSessionSourceBindingForSessionService({ tenantId }, selectedSessionId)
    let topologyComplete = selectedSession !== undefined
    let familyRootSessionId: string | null = selectedSession ? selectedSessionId : null

    if (selectedSession?.source_entity_type === 'agent_subprocess_dispatch') {
      const originDispatch = await getUsageOriginDispatchForSessionService({ tenantId }, selectedSession.source_entity_id, selectedSessionId)
      if (originDispatch?.binding_valid) {
        familyRootSessionId = originDispatch.root_session_id
      } else {
        familyRootSessionId = null
        topologyComplete = false
      }
    }

    const dispatchRows = await collectAllSessionRepositoryPages(after => listUsageFamilyDispatchesPageForSessionService(
      { tenantId }, familyRootSessionId, { after },
    ))

    const root: UsageTreeNodeAccumulator = {
      session_id: selectedSessionId,
      parent_session_id: null,
      dispatch_id: null,
      runs: new Map(),
      children: [],
    }
    const nodesBySession = new Map<string, UsageTreeNodeAccumulator>([[selectedSessionId, root]])
    let pendingDispatches = dispatchRows.filter((dispatch) => dispatch.binding_valid)

    while (pendingDispatches.length > 0) {
      let attachedInPass = false
      const remaining: AgentRuntimeUsageDispatchRow[] = []
      for (const dispatch of pendingDispatches) {
        const parent = nodesBySession.get(dispatch.parent_session_id)
        if (!parent) {
          remaining.push(dispatch)
          continue
        }

        if (
          dispatch.child_session_id === selectedSessionId ||
          nodesBySession.has(dispatch.child_session_id)
        ) {
          topologyComplete = false
          attachedInPass = true
          continue
        }

        const child: UsageTreeNodeAccumulator = {
          session_id: dispatch.child_session_id,
          parent_session_id: dispatch.parent_session_id,
          dispatch_id: dispatch.id,
          runs: new Map(),
          children: [],
        }
        parent.children.push(child)
        nodesBySession.set(child.session_id, child)
        attachedInPass = true
      }

      if (!attachedInPass) {
        break
      }
      pendingDispatches = remaining
    }

    if (
      dispatchRows.some(
        (dispatch) => !dispatch.binding_valid && nodesBySession.has(dispatch.parent_session_id)
      )
    ) {
      topologyComplete = false
    }

    const sessionIds = [...nodesBySession.keys()]
    const usageRows = await collectAllSessionRepositoryPages(after => listUsageCostRowsPageForSessionService(
      { tenantId }, sessionIds, { after },
    ))

    for (const row of usageRows) {
      const node = nodesBySession.get(row.session_id)
      if (node) accumulateUsageRow(node.runs, row)
    }

    const collectAttempts = (
      node: UsageTreeNodeAccumulator
    ): AgentRuntimeUsageAttemptAccumulator[] => {
      const own = [...node.runs.values()].flatMap((run) => [...run.attempts.values()])
      return own.concat(...node.children.map(collectAttempts))
    }

    const toPublicAttempt = (
      attempt: AgentRuntimeUsageAttemptAccumulator
    ): AgentRuntimeUsageAttempt => ({
      id: attempt.id,
      parent_attempt_id: attempt.parent_attempt_id,
      requested_model: attempt.requested_model,
      resolved_model: attempt.resolved_model,
      provider: attempt.provider,
      usage: attempt.usage,
      cost: summarizeCost([attempt]),
    })

    const toPublicNode = (node: UsageTreeNodeAccumulator): AgentRuntimeUsageTreeNode => {
      const runAccumulators = [...node.runs.values()]
      const attempts = runAccumulators.flatMap((run) => [...run.attempts.values()])
      const publicRuns: AgentRuntimeUsageRun[] = runAccumulators.map((run) => {
        const runAttempts = [...run.attempts.values()]
        const publicAttempts = runAttempts.map(toPublicAttempt)
        return {
          run_id: run.run_id,
          run_model_id: run.run_model_id,
          attempts: publicAttempts,
          usage: summarizeUsage(publicAttempts),
          cost: summarizeCost(runAttempts),
        }
      })

      return {
        session_id: node.session_id,
        parent_session_id: node.parent_session_id,
        dispatch_id: node.dispatch_id,
        runs: publicRuns,
        own_run_usage: summarizeUsage(attempts.map(toPublicAttempt)),
        own_run_cost: summarizeCost(attempts),
        children: node.children.map(toPublicNode),
      }
    }

    const subtreeAttempts = collectAttempts(root)
    return {
      schema: 'agent_runtime_usage_tree.v1',
      accounting_scope: 'provider_attempts_linked_to_session_runs',
      topology_status: topologyComplete ? 'complete' : 'incomplete',
      context_token_attribution: {
        status: 'unavailable',
        reason_code: 'provider_input_usage_not_split_by_persisted_context',
      },
      root: toPublicNode(root),
      subtree_usage: summarizeUsage(subtreeAttempts.map(toPublicAttempt)),
      subtree_cost: summarizeCost(subtreeAttempts),
    }
  }

  /** Full working note for the history view, without unrelated trace rows or wire metadata. */
  async getTraceContextBlock(tenantId: string, sessionId: string, contextBlockId: string) {
    return getDatabase()
      .selectFrom('agent_session_context_block')
      .select(['id', 'content'])
      .where('tenant_id', '=', tenantId)
      .where('session_id', '=', sessionId)
      .where('id', '=', contextBlockId)
      .where('block_type', '=', 'transcript_summary')
      .executeTakeFirst()
  }

  async getTrace(tenantId: string, sessionId: string) {
    const [session, events, blocks, blockTotal, asks, runs, steps] = await Promise.all([
      getAgentSession({ tenantId }, sessionId),
      getDatabase()
        .selectFrom('agent_session_event')
        .selectAll()
        .where('tenant_id', '=', tenantId)
        .where('session_id', '=', sessionId)
        .orderBy('created_at', 'desc')
        .limit(100)
        .execute(),
      getDatabase()
        .selectFrom('agent_session_context_block')
        .selectAll()
        .where('tenant_id', '=', tenantId)
        .where('session_id', '=', sessionId)
        .orderBy('created_at', 'desc')
        .execute(),
      getDatabase()
        .selectFrom('agent_session_context_block')
        .select((eb) => eb.fn.countAll<string>().as('count'))
        .where('tenant_id', '=', tenantId)
        .where('session_id', '=', sessionId)
        .executeTakeFirstOrThrow(),
      getDatabase()
        .selectFrom('agent_session_ask')
        .selectAll()
        .where('tenant_id', '=', tenantId)
        .where('session_id', '=', sessionId)
        .orderBy('created_at', 'desc')
        .execute(),
      this.getRuns(tenantId, sessionId),
      this.getSteps(tenantId, sessionId),
    ])

    if (!session) return null
    const usageTree = await this.getUsageTree(tenantId, sessionId)
    const contextBlocksTotalValue = Number(blockTotal.count)
    const contextBlocksTotal =
      Number.isSafeInteger(contextBlocksTotalValue) && contextBlocksTotalValue >= 0
        ? contextBlocksTotalValue
        : null

    return {
      session,
      events,
      context_blocks: blocks,
      context_blocks_total: contextBlocksTotal,
      asks,
      runs,
      steps,
      usage_tree: usageTree,
    }
  }

  async getCapabilities(tenantId: string, sessionId: string) {
    const session = await getAgentSession({ tenantId }, sessionId)
    if (!session) return null

    const promptPreview = await this.getPromptPreview(tenantId, sessionId)
    const tools = await this.getTools(tenantId, sessionId)
    return {
      effective_policy_id: promptPreview?.effective_policy_id ?? null,
      effective_model_config_id: promptPreview?.effective_model_config_id ?? null,
      effective_capabilities: promptPreview?.effective_capabilities ?? null,
      tool_matrix: tools?.tools ?? [],
    }
  }
}

export const agentSessionService = new AgentSessionService()
