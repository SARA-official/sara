import { withheldChatSource } from '../operations/chatSource'
import { hasPendingChatMemory } from './chatQueuedMemory'
import { CHAT_OWNER_FEEDBACK_MESSAGE_KEY, LEGACY_TOOL_NAMES_BY_CANONICAL, normalizeLegacyToolName, withLegacyToolNames } from '@sara/contracts'
import { taskStatusGroupSql, taskStatusJoin, taskStatusLabelSql } from '../../services/BoardTaskStatusService'
import { taskInactivityDaysSql, taskMovementAuditFields, taskNotMovingSql } from '../../services/taskMovement'
import { excludeExternalAgentSession } from '../../services/chat/ExternalSessionPredicate'
import { chatSourceAdmissionSql } from '../../services/chat/ChatMessageSender'
import { pendingEventUuidReference } from '../../services/chat/pendingEventUuidReference'
import { chatThreadReadableBy, ordinaryChatThreadVisibility as repositoryOrdinaryChatThreadVisibility } from '../../services/ProactivePrivacy'
import type { ChatRuntimeBookkeepingGroup as RepositoryBookkeepingGroup } from '../../ai-employees/canonical/runtime/runtimeBookkeepingOutbox'
import type { RuntimeEventEnvelope as RepositoryRuntimeEventEnvelope } from '../../ai-employees/canonical/runtime/runtimeEvents'
import { executeReadOnlyDatabaseQuery, executeReadOnlyDatabaseTransaction } from '../../config/database-query-access'
import { getDatabaseTenantContext } from '../../services/DatabaseTenantContext'
import { redactSensitiveText } from '../../services/logging/SensitiveLogRedaction'
import { OperationError } from '../../utils/errors'
import { readableChatMemoryThreads } from './atomicUnitContext'
import { chatBoundToolResultKeys, compactedToolReceiptKeys } from '../../services/chat/ChatCompactedToolResultAuthority'
import { workspaceObjectAiVisibility } from './objectRef'
import {
  selectOpenTaskHumanQuestionRows,
  type OpenTaskHumanQuestionFilters,
} from './taskHumanQuestionRows'
import {
  sql,
  type Insertable,
  type Kysely,
  type Transaction,
  type RawBuilder,
  type Selectable,
  type SelectQueryBuilder,
  type Updateable,
} from 'kysely'
import type { Database } from '../../config/database'
import { defineColumns, tenantSelect, tenantUpdate, type TenantScope } from '../base'
import { resolveTenantConnection, resolvePlatformConnection } from '../connection'
import { keysetPage, MAX_PAGE_SIZE } from '../paging'
import { proactiveWakeSourcePredicate as lifecycleProactiveWakeSourcePredicate } from '../../services/ProactivePolicy'
import { admittedPlannerQuestionTurn } from '../../services/chat/PlannerQuestionCarrier'
import type { RunLeaseFence as RepositoryRunLeaseFence } from '../../ai-employees/canonical/runtime/RunLeaseService'
import type { AgentLoopRunInput as RepositoryLoopRunInput } from '../../ai-employees/types'
import type { SessionRecord as RepositoryLoopSessionRecord } from '../../ai-employees/canonical/runtime/loopPromptCompaction'
import { assignedToOwnEmployeeSql, taskMayStartSql } from '../../services/work/orderStart'
import { CHAT_TEST_ACTOR_PATTERN as repositoryChatTestActorPattern } from '../../ai-employees/types'

import {
  CANONICAL_CHAT_FINALIZER_SEED_KEY,
  CANONICAL_CHAT_FINALIZER_SEED_SCHEMA,
} from '../../coreengine/journal/writeActionLog'

export interface AgentSessionPageInput {
  after?: string | null
  size?: number
}

/** Narrow candidates only; durable payloads are loaded by ID after admission. */
export async function listCanonicalChatFinalizerTailsPage(
  scope: TenantScope,
  page: AgentSessionPageInput = {}
) {
  const db = scope.trx ?? resolveTenantConnection(scope.tenantId)
  const candidatesQuery = db
    .selectFrom('agent_session_step as step')
    .where('step.tenant_id', '=', scope.tenantId)
    .modifyFront(sql`/* repo:agent_session_step.finalizer_tails */`)
    .innerJoin('agent_session_run as run', (join) =>
      join
        .onRef('run.id', '=', 'step.run_id')
        .onRef('run.session_id', '=', 'step.session_id')
        .onRef('run.tenant_id', '=', 'step.tenant_id')
    )
    .innerJoin('agent_session as session', (join) =>
      join
        .onRef('session.id', '=', 'step.session_id')
        .onRef('session.tenant_id', '=', 'step.tenant_id')
    )
    .innerJoin('chat_turn as turn', (join) =>
      join
        .onRef('turn.id', '=', 'run.chat_turn_id')
        .onRef('turn.agent_session_id', '=', 'session.id')
        .onRef('turn.tenant_id', '=', 'session.tenant_id')
    )
    .innerJoin('action_log as action', (join) =>
      join
        .onRef('action.id', '=', 'step.action_log_id')
        .onRef('action.tenant_id', '=', 'step.tenant_id')
    )
    .select(['step.id', 'step.created_at', 'run.lease_expires_at'])
    .select([
      'session.agent_id as candidate_agent_id',
      'turn.requested_by_user_id as candidate_owner_user_id',
      'run.lease_owner as candidate_lease_owner',
      sql<string>`run.lease_generation::text`.as('candidate_lease_generation'),
      sql<string>`run.lease_expires_at::text`.as('candidate_lease_expires_at_token'),
    ])
    .where('step.tool_key', '=', 'chat_message_create')
    .where('step.status', '=', 'completed')
    .where('step.result_status', '=', 'success')
    .where('step.action_log_id', 'is not', null)
    .where('step.core_engine_idempotency_key', 'is not', null)
    .where(sql<boolean>`step.result_json #>> '{runtime_authority,step_settled}' = 'true'`)
    .where(sql<boolean>`step.result_json #>> '{runtime_authority,step_id}' = step.id::text`)
    .where('run.finished_at', 'is not', null)
    .where('run.chat_turn_id', 'is not', null)
    .where('run.stop_reason', '=', 'chat_message_create')
    .where('run.decision_state_after', '=', 'done_candidate')
    .where('run.lease_owner', 'is not', null)
    .where('run.lease_expires_at', 'is not', null)
    .where(sql<boolean>`run.lease_expires_at <= statement_timestamp()`)
    .where(sql<boolean>`session.active_run_id IS DISTINCT FROM run.id`)
    .where('session.source_entity_type', '=', 'chat_thread')
    .whereRef('session.source_entity_id', '=', 'turn.thread_id')
    .where('turn.status', '=', 'completed')
    .where('turn.terminal_reason', '=', 'assistant_reply_persisted')
    .where('turn.final_message_id', 'is not', null)
    .where('turn.requested_by_user_id', 'is not', null)
    .where('action.source', '=', 'chat')
    .where('action.status', '=', 'queued')
    .where('action.result_json', 'is', null)
    .whereRef('action.agent_id', '=', 'session.agent_id')
    .whereRef('action.idempotency_key', '=', 'step.core_engine_idempotency_key')
    .where(sql<boolean>`action.intent_json ->> 'intent' = 'chat.message.create'`)
    .where(
      sql<boolean>`action.plan_json -> ${CANONICAL_CHAT_FINALIZER_SEED_KEY} ->> 'schema' = ${CANONICAL_CHAT_FINALIZER_SEED_SCHEMA}`
    )
    .where(
      sql<boolean>`action.plan_json -> ${CANONICAL_CHAT_FINALIZER_SEED_KEY} ->> 'tenant_id' = step.tenant_id::text`
    )
    .where(
      sql<boolean>`action.plan_json -> ${CANONICAL_CHAT_FINALIZER_SEED_KEY} ->> 'turn_id' = turn.id::text`
    )
    .where(
      sql<boolean>`action.plan_json -> ${CANONICAL_CHAT_FINALIZER_SEED_KEY} ->> 'session_id' = session.id::text`
    )
    .where(
      sql<boolean>`action.plan_json -> ${CANONICAL_CHAT_FINALIZER_SEED_KEY} ->> 'run_id' = run.id::text`
    )
    .where(
      sql<boolean>`action.plan_json -> ${CANONICAL_CHAT_FINALIZER_SEED_KEY} ->> 'tool_call_id' = step.tool_call_id`
    )
    .where(
      sql<boolean>`action.plan_json -> ${CANONICAL_CHAT_FINALIZER_SEED_KEY} ->> 'agent_id' = session.agent_id::text`
    )
    .where(
      sql<boolean>`action.plan_json -> ${CANONICAL_CHAT_FINALIZER_SEED_KEY} ->> 'idempotency_key' = step.core_engine_idempotency_key`
    )

  const query = db
    .selectFrom(candidatesQuery.as('candidate'))
    .select([
      'id',
      'created_at',
      'lease_expires_at',
      'candidate_agent_id',
      'candidate_owner_user_id',
      'candidate_lease_owner',
      'candidate_lease_generation',
      'candidate_lease_expires_at_token',
    ])
  return keysetPage({
    query,
    key: ['lease_expires_at', 'created_at', 'id'],
    after: page.after,
    size: page.size,
  })
}

function recoverableAgentStepCondition() {
  return sql<boolean>`(
    step.status IN ('running', 'unknown') OR (
      step.status = 'completed' AND step.result_status = 'success'
      AND step.tool_key = 'artifact_create'
      AND step.result_json->>'tool_result' LIKE '%"CARD_PERSIST_FAILED"%'
      AND EXISTS (
        SELECT 1 FROM chat_turn turn
        JOIN agent_session session ON session.id = turn.agent_session_id
          AND session.tenant_id = turn.tenant_id
        WHERE turn.tenant_id = step.tenant_id AND turn.agent_session_id = step.session_id
          AND turn.active_run_id = step.run_id AND turn.final_message_id IS NULL
          AND turn.status NOT IN ('completed', 'failed', 'cancelled')
          AND session.active_run_id = step.run_id AND session.status = 'active'
          AND session.source_entity_type = 'chat_thread' AND session.source_entity_id = turn.thread_id
      )
    )
  )`
}

export async function listInterruptedAgentRunsPage(
  scope: TenantScope,
  now: Date,
  page: AgentSessionPageInput = {}
) {
  const db = scope.trx ?? resolveTenantConnection(scope.tenantId)
  const candidates = db
    .selectFrom('agent_session_step as step')
    .where('step.tenant_id', '=', scope.tenantId)
    .innerJoin('agent_session_run as run', (join) =>
      join
        .onRef('run.id', '=', 'step.run_id')
        .onRef('run.session_id', '=', 'step.session_id')
        .onRef('run.tenant_id', '=', 'step.tenant_id')
    )
    .select(['step.run_id', 'step.session_id', 'step.tenant_id'])
    .where(recoverableAgentStepCondition())
    // Only an expired run lease proves that the current worker no longer owns this unfinished run.
    .where('run.finished_at', 'is', null)
    .where('run.lease_expires_at', '<=', now)
    .groupBy(['step.run_id', 'step.session_id', 'step.tenant_id'])
  const query = db
    .selectFrom(candidates.as('candidate'))
    .select(['run_id', 'session_id', 'tenant_id'])
  return keysetPage({ query, key: 'run_id', after: page.after, size: page.size })
}

export async function listExpiredReadOnlyWaitRunsPage(
  scope: TenantScope,
  now: Date,
  page: AgentSessionPageInput = {}
) {
  const db = scope.trx ?? resolveTenantConnection(scope.tenantId)
  const candidates = db
    .selectFrom('agent_session_run as run')
    .where('run.tenant_id', '=', scope.tenantId)
    .innerJoin('agent_session as session', (join) =>
      join
        .onRef('session.tenant_id', '=', 'run.tenant_id')
        .onRef('session.id', '=', 'run.session_id')
        .onRef('session.active_run_id', '=', 'run.id')
    )
    .select(['run.id as run_id', 'run.tenant_id', 'run.session_id', 'run.lease_expires_at'])
    .where('run.finished_at', 'is', null)
    .where('run.lease_expires_at', '<=', now)
    .where('session.status', '=', 'active')
    .where('session.source_entity_type', '=', 'task')
    .where('session.lock_status', '=', 'processing')
    .where('session.next_recheck_at', 'is', null)
    .where((eb) =>
      eb.exists(
        eb
          .selectFrom('agent_session_pending_event as cause')
          .select('cause.id')
          .whereRef('cause.tenant_id', '=', 'run.tenant_id')
          .whereRef('cause.session_id', '=', 'run.session_id')
          .where('cause.event_type', '=', 'wait.resolved')
          .where('cause.processed_at', 'is', null)
      )
    )
  const query = db
    .selectFrom(candidates.as('candidate'))
    .select(['run_id', 'tenant_id', 'session_id', 'lease_expires_at'])
  return keysetPage({
    query,
    key: ['lease_expires_at', 'run_id'],
    after: page.after,
    size: page.size,
  })
}

export async function listHistoricalOrphanRunsPage(
  scope: TenantScope,
  page: AgentSessionPageInput = {}
) {
  const db = scope.trx ?? resolveTenantConnection(scope.tenantId)
  const candidates = db
    .selectFrom('agent_session_run as run')
    .where('run.tenant_id', '=', scope.tenantId)
    .innerJoin('agent_session as session', (join) =>
      join
        .onRef('session.tenant_id', '=', 'run.tenant_id')
        .onRef('session.id', '=', 'run.session_id')
    )
    .select(['run.id as run_id', 'run.tenant_id', 'run.session_id', 'run.updated_at'])
    .where('run.finished_at', 'is', null)
    .where('run.lease_expires_at', 'is', null)
    .where('run.updated_at', '<', sql<Date>`statement_timestamp() - interval '30 days'`)
    .where(sql<boolean>`session.active_run_id IS DISTINCT FROM run.id`)
    .where(
      sql<boolean>`NOT EXISTS (
      SELECT 1 FROM agent_session_step step
      WHERE step.tenant_id = run.tenant_id AND step.run_id = run.id
    )`
    )
  const query = db
    .selectFrom(candidates.as('candidate'))
    .select(['run_id', 'tenant_id', 'session_id', 'updated_at'])
  return keysetPage({ query, key: ['updated_at', 'run_id'], after: page.after, size: page.size })
}

export async function listRecoverableAgentStepIdsPage(
  scope: TenantScope,
  runId: string,
  page: AgentSessionPageInput = {}
) {
  const db = scope.trx ?? resolveTenantConnection(scope.tenantId)
  const query = db
    .selectFrom('agent_session_step as step')
    .where('step.tenant_id', '=', scope.tenantId)
    .select(['step.id', 'step.step_index'])
    .where('step.run_id', '=', runId)
    .where(recoverableAgentStepCondition())
  return keysetPage({ query, key: ['step_index', 'id'], after: page.after, size: page.size })
}

/** The tenant directory is platform data; tenant work runs only after selecting one ID. */
export async function listAgentSessionRecoveryTenantsPage(page: AgentSessionPageInput = {}) {
  const query = resolvePlatformConnection().selectFrom('tenant').select('id')
  return keysetPage({ query, key: 'id', after: page.after, size: page.size })
}

export const agentSessionColumns = defineColumns('agent_session', {
  list: [
    'id',
    'tenant_id',
    'session_type',
    'source_entity_type',
    'source_entity_id',
    'agent_id',
    'agent_loop_version',
    'policy_id',
    'model_id',
    'status',
    'decision_state',
    'awaiting_input',
    'last_prompt_hash',
    'last_action_log_id',
    'next_recheck_at',
    'lock_status',
    'session_version',
    'active_run_id',
    'lock_acquired_at',
    'lock_expires_at',
    'last_task_snapshot_hash',
    'last_task_snapshot_at',
    'cumulative_prompt_tokens',
    'cumulative_completion_tokens',
    'compaction_generation',
    'last_compacted_at',
    'failure_fingerprint',
    'consecutive_failures',
    'last_forced_yield_reason',
    'active_tool_scope_hash',
    'focus_subtask_id',
    'focus_subtask_title',
    'created_at',
    'updated_at',
  ] as const,
  detail: [
    'id',
    'tenant_id',
    'session_type',
    'source_entity_type',
    'source_entity_id',
    'agent_id',
    'agent_loop_version',
    'policy_id',
    'model_id',
    'status',
    'decision_state',
    'awaiting_input',
    'last_prompt_hash',
    'last_action_log_id',
    'next_recheck_at',
    'lock_status',
    'session_version',
    'active_run_id',
    'lock_acquired_at',
    'lock_expires_at',
    'last_task_snapshot_hash',
    'last_task_snapshot_at',
    'cumulative_prompt_tokens',
    'cumulative_completion_tokens',
    'compaction_generation',
    'last_compacted_at',
    'failure_fingerprint',
    'consecutive_failures',
    'last_forced_yield_reason',
    'active_tool_scope_hash',
    'focus_subtask_id',
    'focus_subtask_title',
    'created_at',
    'updated_at',
  ] as const,
})
export const agentSessionStepColumns = defineColumns('agent_session_step', {
  list: [
    'id',
    'session_id',
    'run_id',
    'tenant_id',
    'step_index',
    'tool_call_id',
    'tool_key',
    'handler_kind',
    'result_status',
    'latency_ms',
    'token_usage_input',
    'token_usage_output',
    'action_log_id',
    'created_at',
    'attempt',
    'input_hash',
    'status',
    'started_at',
    'completed_at',
    'core_engine_idempotency_key',
  ] as const,
  detail: [
    'id',
    'session_id',
    'run_id',
    'tenant_id',
    'step_index',
    'tool_call_id',
    'tool_key',
    'handler_kind',
    'input_json',
    'normalized_input_json',
    'result_json',
    'result_status',
    'latency_ms',
    'token_usage_input',
    'token_usage_output',
    'action_log_id',
    'error_json',
    'created_at',
    'attempt',
    'input_hash',
    'status',
    'checkpoint_json',
    'started_at',
    'completed_at',
    'core_engine_idempotency_key',
  ] as const,
})

/**
 * The stored result as a conversation needs it. `runtime_timings` is telemetry and every step repeats a full
 * `runtime_references` snapshot; together they were 393 of 401 MB in one thread. Only the newest snapshot is ever used,
 * so each step keeps what selects it (`getStepRuntimeReferences` reads that one). A result without its own
 * `tool_result` is read as a whole by the conversation and stays untouched, except the settled reply receipt, whose
 * timings the replay removes anyway. `#> '{}'` unpacks the stored value once instead of once per field.
 */
function conversationStepResult(step: string): RawBuilder<Record<string, unknown> | null> {
  return sql<Record<string, unknown> | null>`(SELECT CASE
    WHEN jsonb_typeof(r) = 'object' AND jsonb_typeof(r->'tool_result') <> 'null' THEN
      (r - 'runtime_timings' - 'runtime_references') || CASE
        WHEN jsonb_typeof(r->'runtime_references') = 'object' THEN jsonb_build_object('runtime_references', jsonb_build_object(
          'schema', r->'runtime_references'->'schema', 'snapshot_kind', r->'runtime_references'->'snapshot_kind'))
        WHEN r ? 'runtime_references' THEN jsonb_build_object('runtime_references', r->'runtime_references')
        ELSE '{}'::jsonb END
    WHEN ${sql.ref(`${step}.tool_key`)} = 'chat_message_create' AND jsonb_typeof(r) = 'object' AND NOT r ? 'error_code'
      AND r->>'status' IS DISTINCT FROM 'error' AND jsonb_typeof(r->'message_id') = 'string'
      AND r#>'{runtime_authority,step_settled}' = 'true'::jsonb AND jsonb_typeof(r#>'{runtime_authority,step_id}') = 'string'
      THEN r - 'runtime_timings'
    ELSE r END
    FROM (SELECT ${sql.ref(`${step}.result_json`)} #> '{}' AS r OFFSET 0) AS stored)`
}
const conversationStepColumns = agentSessionStepColumns.detail.filter(column => column !== 'result_json')

/** The one full reference snapshot that `conversationStepResult` left out. */
export function getStepRuntimeReferences(scope: TenantScope, sessionId: string, stepId: string) {
  return tenantSelect(scope, 'agent_session_step').where('session_id', '=', sessionId).where('id', '=', stepId)
    .select(sql<unknown>`result_json->'runtime_references'`.as('runtime_references')).executeTakeFirst()
}

/** Complete single-session read; callers establish the server-owned scope. */
export function getAgentSession(scope: TenantScope, sessionId: string) {
  return tenantSelect(scope, 'agent_session')
    .select(agentSessionColumns.detail)
    .where('id', '=', sessionId)
    .executeTakeFirst()
}

/** Payloads are read only for an admitted individual durable step. */
export function getAgentSessionStep(scope: TenantScope, stepId: string) {
  return tenantSelect(scope, 'agent_session_step')
    .select(agentSessionStepColumns.detail)
    .where('id', '=', stepId)
    .executeTakeFirst()
}

export interface AgentStepRunLeaseIdentity {
  tenantId: string
  sessionId?: string
  runId: string
  owner: string
  generation: number
}

/** Session-before-run ordering matches foreground writers and their FK lock order. */
export async function lockAgentSessionStepRun(
  scope: TenantScope,
  lease: AgentStepRunLeaseIdentity,
  durabilityReady: boolean,
  now: Date
) {
  if (!scope.trx) throw new Error('Step recovery locks require the owning transaction')
  const owningSession = tenantSelect(scope, 'agent_session_run')
    .select('session_id')
    .where('id', '=', lease.runId)
  let sessionQuery = tenantSelect(scope, 'agent_session')
    .select('id')
    .where('id', '=', owningSession)
  if (lease.sessionId) sessionQuery = sessionQuery.where('id', '=', lease.sessionId)
  const session = await sessionQuery.forNoKeyUpdate().executeTakeFirst()
  if (!session) return false
  let query = tenantSelect(scope, 'agent_session_run')
    .select('id')
    .where('session_id', '=', session.id)
    .where('id', '=', lease.runId)
    .where('finished_at', 'is', null)
  if (durabilityReady)
    query = query
      .where('lease_owner', '=', lease.owner)
      .where('lease_generation', '=', lease.generation)
      .where('lease_expires_at', '>', now)
  return Boolean(await query.forNoKeyUpdate().executeTakeFirst())
}

export function getAgentStepDispatchIdentity(
  scope: TenantScope,
  runId: string,
  toolCallId: string,
  durabilityReady: boolean
) {
  const query = tenantSelect(scope, 'agent_session_step')
    .where('run_id', '=', runId)
    .where('tool_call_id', '=', toolCallId)
  return durabilityReady
    ? query
        .select(['id', 'session_id', 'tenant_id', 'tool_key', 'input_hash', 'status', 'result_status', 'error_json'])
        .executeTakeFirst()
    : query
        .select(['id', 'session_id', 'tenant_id', 'tool_key', 'result_status', 'error_json', 'normalized_input_json'])
        .executeTakeFirst()
}

/** Exact run and open-step predicates remain the recovery settlement fence. */
export function settleRecoveringAgentStep(
  scope: TenantScope,
  stepId: string,
  runId: string,
  patch: Updateable<Database['agent_session_step']>
) {
  return tenantUpdate(scope, 'agent_session_step')
    .set(patch)
    .where('id', '=', stepId)
    .where('run_id', '=', runId)
    .where('status', 'in', ['running', 'unknown'])
    .returning('id')
    .executeTakeFirst()
}

export function parkAgentSessionForRecovery(
  scope: TenantScope,
  sessionId: string,
  runId: string,
  patch: Updateable<Database['agent_session']>
) {
  return tenantUpdate(scope, 'agent_session')
    .set(patch)
    .where('id', '=', sessionId)
    .where('active_run_id', '=', runId)
    .returning('id')
    .executeTakeFirst()
}

export function getCompletedArtifactRecoveryStep(
  scope: TenantScope,
  sessionId: string,
  runId: string,
  stepId: string
) {
  return tenantSelect(scope, 'agent_session_step')
    .select(agentSessionStepColumns.detail)
    .where('session_id', '=', sessionId)
    .where('run_id', '=', runId)
    .where('id', '=', stepId)
    .where('tool_key', '=', 'artifact_create')
    .where('status', '=', 'completed')
    .where('result_status', '=', 'success')
    .forUpdate()
    .executeTakeFirst()
}

export function markRecoveredArtifactCard(
  scope: TenantScope,
  stepId: string,
  runId: string,
  resultJson: Record<string, unknown>
) {
  return tenantUpdate(scope, 'agent_session_step')
    .set({ result_json: resultJson })
    .where('id', '=', stepId)
    .where('run_id', '=', runId)
    .where('status', '=', 'completed')
    .execute()
}

export function getExactAgentStepAuthority(
  scope: TenantScope,
  runId: string,
  stepId: string,
  toolCallId: string
) {
  const db = scope.trx ?? resolveTenantConnection(scope.tenantId)
  return db
    .selectFrom('agent_session_step as step')
    .where('step.tenant_id', '=', scope.tenantId)
    .innerJoin('action_log as action', (join) =>
      join
        .onRef('action.id', '=', 'step.action_log_id')
        .onRef('action.tenant_id', '=', 'step.tenant_id')
    )
    .select([
      'step.session_id as step_session_id',
      'step.core_engine_idempotency_key',
      'step.action_log_id',
      'step.tool_key',
      'step.result_json as step_result_json',
      'action.source as action_source',
      'action.status as action_status',
      'action.agent_id as action_agent_id',
      'action.idempotency_key as action_idempotency_key',
      'action.intent_json as action_intent_json',
      'action.plan_json as action_plan_json',
      'action.result_json as action_result_json',
    ])
    .where('step.run_id', '=', runId)
    .where('step.id', '=', stepId)
    .where('step.tool_call_id', '=', toolCallId)
    .where('step.status', '=', 'completed')
    .where('step.result_status', '=', 'success')
    .where('action.source', 'in', ['agent', 'chat'])
    .executeTakeFirst()
}

export function lockAgentSessionForReadOnlyRecovery(scope: TenantScope, sessionId: string) {
  return tenantSelect(scope, 'agent_session')
    .select([
      'id',
      'active_run_id',
      'status',
      'source_entity_type',
      'lock_status',
      'next_recheck_at',
    ])
    .where('id', '=', sessionId)
    .forNoKeyUpdate()
    .executeTakeFirst()
}

export function lockAgentRunForReadOnlyRecovery(scope: TenantScope, runId: string) {
  return tenantSelect(scope, 'agent_session_run')
    .select(['id', 'finished_at', 'lease_owner', 'lease_generation', 'lease_expires_at'])
    .where('id', '=', runId)
    .forNoKeyUpdate()
    .executeTakeFirst()
}

export function lockHistoricalOrphanSession(scope: TenantScope, sessionId: string) {
  return tenantSelect(scope, 'agent_session')
    .select(['id', 'active_run_id'])
    .where('id', '=', sessionId)
    .forNoKeyUpdate()
    .skipLocked()
    .executeTakeFirst()
}

export function lockHistoricalOrphanRun(scope: TenantScope, sessionId: string, runId: string) {
  return tenantSelect(scope, 'agent_session_run')
    .select([
      'id',
      'decision_state_before',
      'decision_state_after',
      'stop_reason',
      'error_json',
      'updated_at',
    ])
    .where('session_id', '=', sessionId)
    .where('id', '=', runId)
    .where('finished_at', 'is', null)
    .where('lease_expires_at', 'is', null)
    .where('updated_at', '<', sql<Date>`statement_timestamp() - interval '30 days'`)
    .forNoKeyUpdate()
    .skipLocked()
    .executeTakeFirst()
}

export function getAnyAgentRunStep(scope: TenantScope, runId: string) {
  return tenantSelect(scope, 'agent_session_step')
    .select('id')
    .where('run_id', '=', runId)
    .executeTakeFirst()
}

export function finishReadOnlyRecoveryRun(
  scope: TenantScope,
  runId: string,
  lease: { owner: string; generation: number },
  settledAt: Date
) {
  return tenantUpdate(scope, 'agent_session_run')
    .set({
      stop_reason: 'worker_interrupted_after_read_only_steps',
      error_json: { error_code: 'WORKER_INTERRUPTED_AFTER_READ_ONLY_STEPS' },
      finished_at: settledAt,
      updated_at: settledAt,
    })
    .where('id', '=', runId)
    .where('finished_at', 'is', null)
    .where('lease_owner', '=', lease.owner)
    .where('lease_generation', '=', lease.generation)
    .where('lease_expires_at', '>', settledAt)
    .returning('id')
    .executeTakeFirst()
}

export function rescheduleReadOnlyRecoverySession(
  scope: TenantScope,
  sessionId: string,
  runId: string,
  settledAt: Date
) {
  return tenantUpdate(scope, 'agent_session')
    .set({
      lock_status: 'idle',
      active_run_id: null,
      next_recheck_at: settledAt,
      updated_at: settledAt,
    })
    .where('id', '=', sessionId)
    .where('active_run_id', '=', runId)
    .returning('id')
    .executeTakeFirst()
}

export function listAgentRunRecoveryStepStatesPage(
  scope: TenantScope,
  runId: string,
  page: AgentSessionPageInput = {}
) {
  const query = tenantSelect(scope, 'agent_session_step')
    .select(['id', 'status', 'result_status', 'tool_key'])
    .where('run_id', '=', runId)
  return keysetPage({ query, key: 'id', after: page.after, size: page.size })
}

export const agentSessionRunColumns = defineColumns('agent_session_run', {
  list: [
    'id',
    'session_id',
    'tenant_id',
    'run_type',
    'execution_mode',
    'agent_loop_version',
    'decision_state_before',
    'decision_state_after',
    'stop_reason',
    'prompt_hash',
    'policy_id',
    'model_id',
    'tool_scope_hash',
    'scope_kind',
    'action_log_id',
    'ingress_environment',
    'ingress_release_sha',
    'last_worker_environment',
    'last_worker_release_sha',
    'cumulative_prompt_tokens',
    'cumulative_completion_tokens',
    'executed_action_count',
    'rejected_steps',
    'repaired_calls',
    'lease_owner',
    'lease_expires_at',
    'lease_generation',
    'chat_turn_id',
    'started_at',
    'finished_at',
    'created_at',
    'updated_at',
  ] as const,
  detail: [
    'id',
    'session_id',
    'tenant_id',
    'run_type',
    'execution_mode',
    'agent_loop_version',
    'decision_state_before',
    'decision_state_after',
    'stop_reason',
    'prompt_hash',
    'policy_id',
    'model_id',
    'tool_scope_hash',
    'tool_scope_snapshot_json',
    'scope_kind',
    'action_log_id',
    'ingress_environment',
    'ingress_release_sha',
    'last_worker_environment',
    'last_worker_release_sha',
    'cumulative_prompt_tokens',
    'cumulative_completion_tokens',
    'executed_action_count',
    'rejected_steps',
    'repaired_calls',
    'error_json',
    'lease_owner',
    'lease_expires_at',
    'lease_generation',
    'chat_turn_id',
    'started_at',
    'finished_at',
    'created_at',
    'updated_at',
  ] as const,
})

/** Locks the same session serialization point used by CoreEngine mutations. */
export function lockAgentSession(scope: TenantScope, sessionId: string) {
  return tenantSelect(scope, 'agent_session')
    .select(agentSessionColumns.detail)
    .where('id', '=', sessionId)
    .forNoKeyUpdate()
    .executeTakeFirst()
}

export function lockAgentSessionRun(scope: TenantScope, sessionId: string, runId: string) {
  return tenantSelect(scope, 'agent_session_run')
    .select(agentSessionRunColumns.detail)
    .where('session_id', '=', sessionId)
    .where('id', '=', runId)
    .forNoKeyUpdate()
    .executeTakeFirst()
}

export function getFencedAgentSessionStep(scope: TenantScope, runId: string, stepId: string) {
  return tenantSelect(scope, 'agent_session_step')
    .select(agentSessionStepColumns.detail)
    .where('run_id', '=', runId)
    .where('id', '=', stepId)
    .executeTakeFirst()
}

export function getSubprocessParentChatRun(scope: TenantScope, sessionId: string, runId: string) {
  return tenantSelect(scope, 'agent_session_run')
    .select(['chat_turn_id', 'finished_at'])
    .where('session_id', '=', sessionId)
    .where('id', '=', runId)
    .executeTakeFirst()
}

export function getSubprocessParentPolicySession(scope: TenantScope, sessionId: string) {
  return tenantSelect(scope, 'agent_session')
    .select([
      'id',
      'tenant_id',
      'agent_id',
      'session_type',
      'source_entity_type',
      'source_entity_id',
      'policy_id',
    ])
    .where('id', '=', sessionId)
    .executeTakeFirst()
}

export function getSubprocessParentEvidenceRun(
  scope: TenantScope,
  sessionId: string,
  runId: string
) {
  return tenantSelect(scope, 'agent_session_run')
    .select(['id', 'chat_turn_id', 'tool_scope_snapshot_json', 'finished_at'])
    .where('session_id', '=', sessionId)
    .where('id', '=', runId)
    .executeTakeFirst()
}

export function lockSubprocessCancellationSession(scope: TenantScope, sessionId: string) {
  return tenantSelect(scope, 'agent_session')
    .select(['id', 'tenant_id', 'agent_id', 'session_version', 'source_entity_type'])
    .where('id', '=', sessionId)
    .forNoKeyUpdate()
    .executeTakeFirst()
}

export function lockSubprocessCancellationRun(
  scope: TenantScope,
  sessionId: string,
  runId: string
) {
  return tenantSelect(scope, 'agent_session_run')
    .select(['id', 'finished_at', 'lease_owner', 'lease_generation'])
    .where('session_id', '=', sessionId)
    .where('id', '=', runId)
    .forNoKeyUpdate()
    .executeTakeFirst()
}

export async function isSubprocessParentLeaseAlive(
  scope: TenantScope,
  input: {
    runId: string
    owner: string
    generation: number
  }
) {
  const db = scope.trx ?? resolveTenantConnection(scope.tenantId)
  const result = await sql<{ alive: boolean }>`
    select exists (
      select 1
      from agent_session_run lease
      where lease.tenant_id = ${scope.tenantId}
        and lease.id = ${input.runId}
        and lease.finished_at is null
        and lease.lease_owner = ${input.owner}
        and lease.lease_generation = ${input.generation}
        and lease.lease_expires_at > statement_timestamp()
    ) as alive
  `.execute(db)
  return result.rows[0]?.alive === true
}

export function getSubprocessParentStepIdentity(
  scope: TenantScope,
  input: {
    runId: string
    stepId: string
    toolCallId: string
  }
) {
  return tenantSelect(scope, 'agent_session_step')
    .select('id')
    .where('run_id', '=', input.runId)
    .where('id', '=', input.stepId)
    .where('tool_call_id', '=', input.toolCallId)
    .executeTakeFirst()
}

export function lockSubprocessHumanCancellationSession(scope: TenantScope, sessionId: string) {
  return tenantSelect(scope, 'agent_session')
    .select(['id', 'tenant_id', 'source_entity_type', 'source_entity_id', 'agent_id'])
    .where('id', '=', sessionId)
    .forNoKeyUpdate()
    .executeTakeFirst()
}

export function lockSubprocessChildSessionForHumanCancellation(
  scope: TenantScope,
  childSessionId: string,
  subprocessId: string
) {
  return tenantSelect(scope, 'agent_session')
    .select(['id', 'status', 'decision_state', 'active_run_id', 'session_version'])
    .where('id', '=', childSessionId)
    .where('source_entity_type', '=', 'agent_subprocess_dispatch')
    .where('source_entity_id', '=', subprocessId)
    .forNoKeyUpdate()
    .executeTakeFirst()
}

export function lockActiveSubprocessChildRun(
  scope: TenantScope,
  sessionId: string,
  activeRunId: string | null
) {
  let query = tenantSelect(scope, 'agent_session_run')
    .select('id')
    .where('session_id', '=', sessionId)
    .where('finished_at', 'is', null)
    .orderBy('started_at', 'desc')
    .limit(1)
    .forNoKeyUpdate()
  if (activeRunId) query = query.where('id', '=', activeRunId)
  return query.executeTakeFirst()
}

function foregroundStepWriteGuard(lease: AgentStepRunLeaseIdentity, durabilityReady: boolean) {
  return sql`
    with step_session_lock as materialized (
      select session.id
      from agent_session session
      where session.tenant_id = ${lease.tenantId}
        and session.id = (
          select session_id from agent_session_run
          where tenant_id = ${lease.tenantId} and id = ${lease.runId}
        )
        ${lease.sessionId ? sql`and session.id = ${lease.sessionId}` : sql``}
      for no key update of session
    ), step_run_lock as materialized (
      select run.id, run.session_id
        ${durabilityReady ? sql`, run.lease_owner, run.lease_generation, run.lease_expires_at` : sql``}
      from agent_session_run run
      inner join step_session_lock session on session.id = run.session_id
      where run.tenant_id = ${lease.tenantId}
        and run.id = ${lease.runId}
        and run.finished_at is null
      for no key update of run
    ), step_live_run as materialized (
      select id, session_id from step_run_lock
      ${
        durabilityReady
          ? sql`where lease_owner = ${lease.owner}
        and lease_generation = ${lease.generation}
        and lease_expires_at > clock_timestamp()`
          : sql``
      }
    )
  `
}

export interface AgentSessionStepWriteIdentity {
  sessionId: string
  tenantId: string
  runId: string
  runLeaseOwner: string
  runLeaseGeneration: number
  stepIndex: number
  toolCallId: string
  toolKey: string
  inputJson: Record<string, unknown>
  normalizedInputJson: Record<string, unknown>
  checkpointJson?: Record<string, unknown>
}
export interface AgentSessionStepWriteOutcome {
  stepId: string
  lifecycle: string
  startedAt: Date
  completedAt: Date | null
  resultStatus: string
  resultJson: Record<string, unknown>
  latencyMs: number
  actionLogId: string | null
  errorJson?: Record<string, unknown> | null
}
export async function insertFencedAgentSessionStep(
  scope: TenantScope,
  identity: AgentSessionStepWriteIdentity,
  outcome: AgentSessionStepWriteOutcome,
  durabilityReady: boolean,
  inputHash: string | null,
  coreEngineIdempotencyKey: string | null,
  boundedResultJson: Record<string, unknown>,
  writeAt: Date
) {
  if (!scope.trx || scope.tenantId !== identity.tenantId)
    throw new Error('Step insertion requires its tenant transaction')
  const writeGuard = foregroundStepWriteGuard(
    {
      sessionId: identity.sessionId,
      runId: identity.runId,
      tenantId: identity.tenantId,
      owner: identity.runLeaseOwner,
      generation: identity.runLeaseGeneration,
    },
    durabilityReady
  )
  return durabilityReady
    ? await sql<{ id: string }>`
      ${writeGuard}
      insert into agent_session_step (
        id, session_id, run_id, tenant_id, step_index, tool_call_id, tool_key, handler_kind,
        input_json, normalized_input_json, result_json, result_status, latency_ms,
        token_usage_input, token_usage_output, action_log_id, error_json, created_at, attempt,
        input_hash, status, checkpoint_json, started_at, completed_at,
        core_engine_idempotency_key
      )
      select
        ${outcome.stepId}, ${identity.sessionId}, lease.id, ${identity.tenantId},
        ${identity.stepIndex}, ${identity.toolCallId}, ${identity.toolKey}, 'native_tool_use',
        ${JSON.stringify(identity.inputJson)}::jsonb,
        ${JSON.stringify(identity.normalizedInputJson)}::jsonb,
        ${JSON.stringify(boundedResultJson)}::jsonb, ${outcome.resultStatus},
        ${outcome.latencyMs}, null, null, ${outcome.actionLogId},
        ${outcome.errorJson ? JSON.stringify(outcome.errorJson) : null}::jsonb,
        ${writeAt}, 1, ${inputHash}, ${outcome.lifecycle},
        ${identity.checkpointJson ? JSON.stringify(identity.checkpointJson) : null}::jsonb, ${outcome.startedAt},
        ${outcome.completedAt}, ${coreEngineIdempotencyKey}
      from step_live_run lease
      where true
      on conflict (run_id, tool_call_id) do nothing
      returning id
    `.execute(scope.trx!)
    : await sql<{ id: string }>`
      ${writeGuard}
      insert into agent_session_step (
        id, session_id, run_id, tenant_id, step_index, tool_call_id, tool_key, handler_kind,
        input_json, normalized_input_json, result_json, result_status, latency_ms,
        token_usage_input, token_usage_output, action_log_id, error_json, created_at
      )
      select
        ${outcome.stepId}, ${identity.sessionId}, run.id, ${identity.tenantId},
        ${identity.stepIndex}, ${identity.toolCallId}, ${identity.toolKey}, 'native_tool_use',
        ${JSON.stringify(identity.inputJson)}::jsonb,
        ${JSON.stringify(identity.normalizedInputJson)}::jsonb,
        ${JSON.stringify(boundedResultJson)}::jsonb, ${outcome.resultStatus},
        ${outcome.latencyMs}, null, null, ${outcome.actionLogId},
        ${outcome.errorJson ? JSON.stringify(outcome.errorJson) : null}::jsonb,
        ${writeAt}
      from step_live_run run
      where true
      on conflict (run_id, tool_call_id) do nothing
      returning id
    `.execute(scope.trx!)
}

export type AgentSessionStepSettleInput = {
  tenantId: string
  runId: string
  runLeaseOwner: string
  runLeaseGeneration: number
  stepId: string
  toolKey: string
  resultStatus: string
  resultJson: Record<string, unknown>
  latencyMs: number
  actionLogId: string | null
  errorJson?: Record<string, unknown> | null
}
export async function settleFencedAgentSessionStep(
  scope: TenantScope,
  params: AgentSessionStepSettleInput,
  boundedResultJson: Record<string, unknown>,
  durabilityReady: boolean,
  writeAt: Date
) {
  if (!scope.trx || scope.tenantId !== params.tenantId)
    throw new Error('Step settlement requires its tenant transaction')
  const writeGuard = foregroundStepWriteGuard(
    {
      runId: params.runId,
      tenantId: params.tenantId,
      owner: params.runLeaseOwner,
      generation: params.runLeaseGeneration,
    },
    durabilityReady
  )
  return durabilityReady
    ? await sql<{ id: string }>`
      ${writeGuard}
      update agent_session_step step
      set result_json = ${JSON.stringify(boundedResultJson)}::jsonb,
          result_status = ${params.resultStatus},
          latency_ms = ${params.latencyMs},
          action_log_id = ${params.actionLogId},
          error_json = ${params.errorJson ? JSON.stringify(params.errorJson) : null}::jsonb,
          status = ${params.resultStatus === 'error' ? 'failed' : 'completed'},
          completed_at = ${writeAt}
      where step.tenant_id = ${params.tenantId}
        and step.id = ${params.stepId}
        and step.run_id = ${params.runId}
        and step.status = 'running'
        and exists (
          select 1
          from step_live_run lease
          where lease.id = step.run_id
        )
      returning step.id
    `.execute(scope.trx!)
    : await sql<{ id: string }>`
      ${writeGuard}
      update agent_session_step step
      set result_json = ${JSON.stringify(boundedResultJson)}::jsonb,
          result_status = ${params.resultStatus},
          latency_ms = ${params.latencyMs},
          action_log_id = ${params.actionLogId},
          error_json = ${params.errorJson ? JSON.stringify(params.errorJson) : null}::jsonb
      where step.tenant_id = ${params.tenantId}
        and step.id = ${params.stepId}
        and step.run_id = ${params.runId}
        and step.result_status = 'running'
        and exists (
          select 1
          from step_live_run run
          where run.id = step.run_id
        )
      returning step.id
    `.execute(scope.trx!)
}

/**
 * Chat lifecycle locks: message -> turn -> session -> run -> thread, all FOR NO KEY UPDATE.
 * The order is explained at ChatTurnLifecycleService.lockSessionBeforeMessage.
 */
export function lifecycleLockChatSession(scope: TenantScope, sessionId: string, threadId: string) {
  return tenantSelect(scope, 'agent_session')
    .select(agentSessionColumns.detail)
    .where('id', '=', sessionId)
    .where('session_type', '=', 'chat')
    .where('source_entity_type', '=', 'chat_thread')
    .where('source_entity_id', '=', threadId)
    .forNoKeyUpdate()
    .executeTakeFirst()
}

export function lifecycleLockSessionNoKeyUpdate(scope: TenantScope, sessionId: string) {
  return tenantSelect(scope, 'agent_session')
    .select(agentSessionColumns.detail)
    .where('id', '=', sessionId)
    .forNoKeyUpdate()
    .executeTakeFirst()
}

export function lifecycleRequireLockedSession(scope: TenantScope, sessionId: string) {
  return tenantSelect(scope, 'agent_session')
    .select(agentSessionColumns.detail)
    .where('id', '=', sessionId)
    .forNoKeyUpdate()
    .executeTakeFirstOrThrow()
}

export function lifecycleLockUnfinishedRun(scope: TenantScope, runId: string) {
  return tenantSelect(scope, 'agent_session_run')
    .select('id')
    .where('id', '=', runId)
    .where('finished_at', 'is', null)
    .forNoKeyUpdate()
    .executeTakeFirst()
}

export function lifecycleCountExecutedSteps(scope: TenantScope, runId: string) {
  return tenantSelect(scope, 'agent_session_step')
    .select(sql<number>`count(*)::integer`.as('executed_action_count'))
    .where('run_id', '=', runId)
    .where('result_status', '!=', 'running')
    .executeTakeFirstOrThrow()
}

export function lifecycleFindAnySessionRunStep(
  scope: TenantScope,
  sessionId: string,
  runId: string
) {
  return tenantSelect(scope, 'agent_session_step')
    .select('id')
    .where('session_id', '=', sessionId)
    .where('run_id', '=', runId)
    .executeTakeFirst()
}

export function lifecycleFindUnfinishedTurnRun(
  scope: TenantScope,
  sessionId: string,
  turnId: string
) {
  return tenantSelect(scope, 'agent_session_run')
    .select('id')
    .where('session_id', '=', sessionId)
    .where('chat_turn_id', '=', turnId)
    .where('finished_at', 'is', null)
    .executeTakeFirst()
}

/** This is an explicit latest-row lookup, not a silently truncated result list. */
export function lifecycleLatestTurnRun(scope: TenantScope, sessionId: string, turnId: string) {
  return tenantSelect(scope, 'agent_session_run')
    .select(agentSessionRunColumns.detail)
    .where('session_id', '=', sessionId)
    .where('chat_turn_id', '=', turnId)
    .orderBy('started_at', 'desc')
    .orderBy('id', 'desc')
    .limit(1)
    .executeTakeFirst()
}

export function lifecycleReadRunInTurn(
  scope: TenantScope,
  sessionId: string,
  runId: string,
  turnId: string
) {
  return tenantSelect(scope, 'agent_session_run')
    .select(agentSessionRunColumns.detail)
    .where('session_id', '=', sessionId)
    .where('id', '=', runId)
    .where('chat_turn_id', '=', turnId)
    .executeTakeFirst()
}

export function lifecycleReadFinishedBackgroundDeliveryRun(
  scope: TenantScope,
  sessionId: string,
  runId: string,
  turnId: string
) {
  return tenantSelect(scope, 'agent_session_run')
    .select('id')
    .where('id', '=', runId)
    .where('session_id', '=', sessionId)
    .where('chat_turn_id', '=', turnId)
    .where('decision_state_before', '=', 'background_result_ready')
    .where('finished_at', 'is not', null)
    .executeTakeFirst()
}

// AgentSessionService persistence operations. Transaction fences remain at the caller.

type SessionServiceSessionPatch = Updateable<Database['agent_session']>
type SessionServiceRunPatch = Updateable<Database['agent_session_run']>

/** A shared task or thread is not authority for the tool results of every turn. */
export async function readDiagnosticRunOwners(scope: TenantScope, sessionId: string, userId: string) {
  const db = scope.trx ?? resolveTenantConnection(scope.tenantId)
  return db.selectFrom('agent_session_run as run')
    .leftJoin('chat_turn as turn', join => join.onRef('turn.tenant_id', '=', 'run.tenant_id')
      .onRef('turn.agent_session_id', '=', 'run.session_id').onRef('turn.id', '=', 'run.chat_turn_id'))
    .leftJoin('chat_threads as thread', join => join.onRef('thread.tenant_id', '=', 'turn.tenant_id')
      .onRef('thread.id', '=', 'turn.thread_id'))
    .select(['run.id', 'run.chat_turn_id', 'turn.requested_by_user_id',
      sql<string | null>`run.tool_scope_snapshot_json #>> '{run_principal,user_id}'`.as('principal'),
      sql<boolean>`(${chatThreadReadableBy('thread', userId)})
        AND EXISTS (SELECT 1 FROM chat_messages message WHERE message.thread_id = thread.id
          AND message.id = turn.user_message_id AND message.deleted_at IS NULL
          AND message.superseded_by_message_id IS NULL AND message.ai_context_enabled)
        AND NOT EXISTS (SELECT 1 FROM object_ref withheld WHERE withheld.tenant_id = run.tenant_id
          AND ${withheldChatSource(userId)}
          AND ((withheld.object_type = 'chat_thread' AND withheld.object_id = thread.id)
            OR (withheld.object_type = 'chat_message' AND withheld.object_id = turn.user_message_id)
            OR (withheld.object_type = 'chat_turn' AND withheld.object_id = turn.id)
            OR (withheld.object_type = 'chat_run' AND withheld.object_id = run.id)))`.as('readable')])
    .where('run.tenant_id', '=', scope.tenantId)
    .where('run.session_id', '=', sessionId)
    .execute()
}

export function getSessionSourceBindingForSessionService(scope: TenantScope, sessionId: string) {
  return tenantSelect(scope, 'agent_session')
    .select(['id', 'tenant_id', 'source_entity_type', 'source_entity_id'])
    .where('id', '=', sessionId)
    .executeTakeFirst()
}

export function getSessionCompactionStateForSessionService(scope: TenantScope, sessionId: string) {
  return tenantSelect(scope, 'agent_session')
    .select(['id', 'compaction_generation', 'last_compacted_at', 'status', 'decision_state'])
    .where('id', '=', sessionId)
    .executeTakeFirst()
}

export function updateSessionCompactionForSessionService(
  scope: TenantScope,
  sessionId: string,
  generation: number,
  compactedAt: Date
) {
  return tenantUpdate(scope, 'agent_session')
    .set({
      compaction_generation: generation,
      last_compacted_at: compactedAt,
      updated_at: compactedAt,
    })
    .where('id', '=', sessionId)
    .execute()
}

export function lockUnfinishedRunForSessionCancellation(
  scope: TenantScope,
  sessionId: string,
  activeRunId: string | null
) {
  let query = tenantSelect(scope, 'agent_session_run')
    .select('id')
    .where('session_id', '=', sessionId)
    .where('finished_at', 'is', null)
    .orderBy('started_at', 'desc')
    .limit(1)
    .forNoKeyUpdate()
  if (activeRunId) query = query.where('id', '=', activeRunId)
  return query.executeTakeFirst()
}

export function cancelUnfinishedRunForSessionService(
  scope: TenantScope,
  sessionId: string,
  runId: string,
  now: Date
) {
  return tenantUpdate(scope, 'agent_session_run')
    .set({
      decision_state_after: 'cancelled',
      stop_reason: 'cancelled_by_user',
      error_json: { message: 'Cancelled by user' },
      finished_at: now,
      updated_at: now,
    })
    .where('session_id', '=', sessionId)
    .where('id', '=', runId)
    .where('finished_at', 'is', null)
    .execute()
}

export function cancelSessionForSessionService(
  scope: TenantScope,
  sessionId: string,
  version: number,
  now: Date
) {
  return tenantUpdate(scope, 'agent_session')
    .set({
      status: 'cancelled',
      decision_state: 'cancelled_by_user',
      awaiting_input: false,
      lock_status: 'idle',
      active_run_id: null,
      lock_acquired_at: null,
      lock_expires_at: null,
      next_recheck_at: null,
      last_forced_yield_reason: 'cancelled_by_user',
      session_version: version + 1,
      updated_at: now,
    })
    .where('id', '=', sessionId)
    .execute()
}

export function finishRunForSessionService(
  scope: TenantScope,
  sessionId: string,
  runId: string,
  patch: SessionServiceRunPatch
) {
  return tenantUpdate(scope, 'agent_session_run')
    .set(patch)
    .where('session_id', '=', sessionId)
    .where('id', '=', runId)
    .execute()
}

export function getStepByToolCallForSessionService(
  scope: TenantScope,
  runId: string,
  toolCallId: string
) {
  return tenantSelect(scope, 'agent_session_step')
    .select('id')
    .where('run_id', '=', runId)
    .where('tool_call_id', '=', toolCallId)
    .executeTakeFirst()
}

export function getWorkPlannerOriginRunForSessionService(
  scope: TenantScope,
  runId: string,
  sessionId: string,
  threadId: string
) {
  const db = scope.trx ?? resolveTenantConnection(scope.tenantId)
  return db
    .selectFrom('agent_session_run as origin')
    .where('origin.tenant_id', '=', scope.tenantId)
    .innerJoin('chat_turn as turn', (join) =>
      join
        .onRef('turn.id', '=', 'origin.chat_turn_id')
        .onRef('turn.tenant_id', '=', 'origin.tenant_id')
    )
    .select('origin.id')
    .where('origin.id', '=', runId)
    .where('origin.session_id', '=', sessionId)
    .where('turn.thread_id', '=', threadId)
    .executeTakeFirst()
}

export function getWorkPlannerSessionBindingForSessionService(
  scope: TenantScope,
  sessionId: string
) {
  return tenantSelect(scope, 'agent_session')
    .select(['session_version', 'source_entity_type', 'source_entity_id'])
    .where('id', '=', sessionId)
    .executeTakeFirst()
}

export function resumeSessionAfterAskForSessionService(
  scope: TenantScope,
  sessionId: string,
  expectedVersion: number,
  now: Date
) {
  return tenantUpdate(scope, 'agent_session')
    .set({
      status: 'active',
      awaiting_input: false,
      lock_status: 'idle',
      next_recheck_at: now,
      updated_at: now,
    })
    .where('id', '=', sessionId)
    .where('session_version', '=', expectedVersion)
    .returning(['id', 'agent_loop_version'])
    .executeTakeFirst()
}

export function lockRecoveryConfirmationStepForSessionService(
  scope: TenantScope,
  stepId: string,
  sessionId: string,
  runId: string,
  toolCallId: string
) {
  return tenantSelect(scope, 'agent_session_step')
    .select(['id', 'session_id', 'run_id', 'tool_call_id', 'status', 'error_json'])
    .where('id', '=', stepId)
    .where('session_id', '=', sessionId)
    .where('run_id', '=', runId)
    .where('tool_call_id', '=', toolCallId)
    .forUpdate()
    .executeTakeFirst()
}

export function completeRecoveryConfirmationStepForSessionService(
  scope: TenantScope,
  stepId: string,
  now: Date,
  errorJson: Record<string, unknown>
) {
  return tenantUpdate(scope, 'agent_session_step')
    .set({
      status: 'completed',
      result_status: 'success',
      completed_at: now,
      error_json: errorJson,
    })
    .where('id', '=', stepId)
    .where('status', 'in', ['running', 'unknown'])
    .execute()
}

export function resumeSessionAfterRecoveryForSessionService(
  scope: TenantScope,
  sessionId: string,
  expectedVersion: number,
  now: Date
) {
  return tenantUpdate(scope, 'agent_session')
    .set({
      status: 'active',
      decision_state: 'recovery_confirmed_completed',
      awaiting_input: false,
      lock_status: 'idle',
      next_recheck_at: now,
      updated_at: now,
    })
    .where('id', '=', sessionId)
    .where('session_version', '=', expectedVersion)
    .returning('id')
    .executeTakeFirst()
}

export function claimSessionForSessionService(
  scope: TenantScope,
  sessionId: string,
  patch: SessionServiceSessionPatch
) {
  return tenantUpdate(scope, 'agent_session')
    .set(patch)
    .where('id', '=', sessionId)
    .returning(agentSessionColumns.detail)
    .executeTakeFirst()
}

export function releaseSessionForSessionService(
  scope: TenantScope,
  sessionId: string,
  runId: string,
  patch: SessionServiceSessionPatch
) {
  return tenantUpdate(scope, 'agent_session')
    .set(patch)
    .where('id', '=', sessionId)
    .where('active_run_id', '=', runId)
    .returning('id')
    .executeTakeFirst()
}

export function updateSessionFailureForSessionService(
  scope: TenantScope,
  sessionId: string,
  patch: SessionServiceSessionPatch
) {
  return tenantUpdate(scope, 'agent_session').set(patch).where('id', '=', sessionId).execute()
}

export function getFinalizedAgentChatReceipt(
  scope: TenantScope,
  sessionId: string,
  runId: string,
  messageId: string
) {
  const db = scope.trx ?? resolveTenantConnection(scope.tenantId)
  return db
    .selectFrom('chat_turn as turn')
    .where('turn.tenant_id', '=', scope.tenantId)
    .innerJoin('chat_messages as message', (join) =>
      join
        .onRef('message.chat_turn_id', '=', 'turn.id')
        .onRef('message.thread_id', '=', 'turn.thread_id')
        .onRef('message.id', '=', 'turn.final_message_id')
    )
    .innerJoin('agent_session_run as run', (join) =>
      join
        .onRef('run.tenant_id', '=', 'turn.tenant_id')
        .onRef('run.session_id', '=', 'turn.agent_session_id')
        .onRef('run.id', '=', 'message.agent_session_run_id')
    )
    .select(['turn.id'])
    .where('turn.agent_session_id', '=', sessionId)
    .where('turn.status', '=', 'completed')
    .where('turn.terminal_reason', '=', 'assistant_reply_persisted')
    .where('message.id', '=', messageId)
    .where('message.role', '=', 'assistant')
    .where('message.agent_session_id', '=', sessionId)
    .where('message.agent_session_run_id', '=', runId)
    .where('run.id', '=', runId)
    .where('run.finished_at', 'is not', null)
    .where('run.stop_reason', '=', 'chat_message_create')
    .where('run.decision_state_after', '=', 'done_candidate')
    .executeTakeFirst()
}

export function getQueuedAgentChatFinalizerReceipt(
  scope: TenantScope,
  sessionId: string,
  runId: string,
  messageId: string,
  seed: { turn_id: string; agent_id: string }
) {
  const db = scope.trx ?? resolveTenantConnection(scope.tenantId)
  return db
    .selectFrom('chat_turn as turn')
    .where('turn.tenant_id', '=', scope.tenantId)
    .innerJoin('chat_messages as message', (join) =>
      join
        .onRef('message.chat_turn_id', '=', 'turn.id')
        .onRef('message.thread_id', '=', 'turn.thread_id')
        .onRef('message.id', '=', 'turn.final_message_id')
    )
    .innerJoin('agent_session as session', (join) =>
      join
        .onRef('session.tenant_id', '=', 'turn.tenant_id')
        .onRef('session.id', '=', 'turn.agent_session_id')
    )
    .innerJoin('agent_session_run as run', (join) =>
      join
        .onRef('run.tenant_id', '=', 'turn.tenant_id')
        .onRef('run.session_id', '=', 'turn.agent_session_id')
        .onRef('run.id', '=', 'message.agent_session_run_id')
    )
    .select([
      'turn.id',
      'turn.thread_id',
      'turn.agent_session_id',
      'turn.final_message_id',
      'message.content as message_content',
      'session.agent_id as session_agent_id',
    ])
    .where('turn.agent_session_id', '=', sessionId)
    .where('turn.id', '=', seed.turn_id)
    .where('turn.status', '=', 'completed')
    .where('turn.terminal_reason', '=', 'assistant_reply_persisted')
    .where('message.id', '=', messageId)
    .where('message.role', '=', 'assistant')
    .where('message.agent_session_id', '=', sessionId)
    .where('message.agent_session_run_id', '=', runId)
    .where('session.agent_id', '=', seed.agent_id)
    .where(sql<boolean>`session.active_run_id IS DISTINCT FROM run.id`)
    .where('session.source_entity_type', '=', 'chat_thread')
    .whereRef('session.source_entity_id', '=', 'turn.thread_id')
    .where('run.chat_turn_id', '=', seed.turn_id)
    .where('run.id', '=', runId)
    .where('run.finished_at', 'is not', null)
    .where('run.stop_reason', '=', 'chat_message_create')
    .where('run.decision_state_after', '=', 'done_candidate')
    .executeTakeFirst()
}

export function getAgentSessionRun(scope: TenantScope, runId: string) {
  return tenantSelect(scope, 'agent_session_run')
    .select(agentSessionRunColumns.detail)
    .where('id', '=', runId)
    .executeTakeFirst()
}

export function getAgentSessionRunInSession(scope: TenantScope, sessionId: string, runId: string) {
  return tenantSelect(scope, 'agent_session_run')
    .select(agentSessionRunColumns.detail)
    .where('session_id', '=', sessionId)
    .where('id', '=', runId)
    .executeTakeFirst()
}

export function correlateSubprocessSpawnStep(
  scope: TenantScope,
  input: {
    actionLogId: string
    idempotencyKey: string
    runId: string
    stepId: string
    toolCallId: string
    leaseOwner: string
    leaseGeneration: number
    now: Date
  }
) {
  return tenantUpdate(scope, 'agent_session_step')
    .set({ action_log_id: input.actionLogId, core_engine_idempotency_key: input.idempotencyKey })
    .where('run_id', '=', input.runId)
    .where('id', '=', input.stepId)
    .where('tool_call_id', '=', input.toolCallId)
    .where((eb) =>
      eb.exists(
        eb
          .selectFrom('agent_session_run as lease')
          .select('lease.id')
          .whereRef('lease.id', '=', 'agent_session_step.run_id')
          .whereRef('lease.tenant_id', '=', 'agent_session_step.tenant_id')
          .where('lease.finished_at', 'is', null)
          .where('lease.lease_owner', '=', input.leaseOwner)
          .where('lease.lease_generation', '=', input.leaseGeneration)
          .where('lease.lease_expires_at', '>', input.now)
      )
    )
    .returning('id')
    .executeTakeFirst()
}

export function cancelSubprocessChildRun(
  scope: TenantScope,
  input: {
    sessionId: string
    runId: string
    reason: string
    actorUserId: string
    now: Date
  }
) {
  return tenantUpdate(scope, 'agent_session_run')
    .set({
      decision_state_after: 'cancelled',
      stop_reason: 'cancelled_by_user',
      error_json: {
        code: 'AGENT_SUBPROCESS_CANCELLED_BY_HUMAN',
        reason: input.reason,
        actor_user_id: input.actorUserId,
      },
      finished_at: input.now,
      updated_at: input.now,
    })
    .where('session_id', '=', input.sessionId)
    .where('id', '=', input.runId)
    .where('finished_at', 'is', null)
    .execute()
}

export function cancelSubprocessChildSession(
  scope: TenantScope,
  input: {
    sessionId: string
    sessionVersion: number
    now: Date
  }
) {
  return tenantUpdate(scope, 'agent_session')
    .set({
      status: 'cancelled',
      decision_state: 'cancelled_by_user',
      awaiting_input: false,
      lock_status: 'idle',
      active_run_id: null,
      lock_acquired_at: null,
      lock_expires_at: null,
      next_recheck_at: null,
      last_forced_yield_reason: 'cancelled_by_user',
      session_version: input.sessionVersion + 1,
      updated_at: input.now,
    })
    .where('id', '=', input.sessionId)
    .execute()
}

export function createSubprocessAgentSession(
  scope: TenantScope,
  input: {
    childSessionId: string
    ownerEmployeeId: string
    dispatchId: string
    agentLoopVersion: string
    policyId: string | null
    modelId: string | null
    now: Date
  }
) {
  const db = scope.trx ?? resolveTenantConnection(scope.tenantId)
  return db
    .insertInto('agent_session')
    .values({
      tenant_id: scope.tenantId,
      id: input.childSessionId,
      session_type: 'research',
      source_entity_type: 'agent_subprocess_dispatch',
      source_entity_id: input.dispatchId,
      agent_id: input.ownerEmployeeId,
      agent_loop_version: input.agentLoopVersion,
      policy_id: input.policyId,
      model_id: input.modelId,
      status: 'active',
      decision_state: null,
      awaiting_input: false,
      last_prompt_hash: null,
      last_action_log_id: null,
      next_recheck_at: input.now,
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
      created_at: input.now,
      updated_at: input.now,
    })
    .returning('id')
    .executeTakeFirst()
}

export function lifecycleLockExpiredPreparationRun(
  scope: TenantScope,
  input: { sessionId: string; runId: string },
  turnId: string
) {
  return tenantSelect(scope, 'agent_session_run')
    .select(['id', 'lease_owner', 'lease_generation', 'tool_scope_snapshot_json'])
    .where('session_id', '=', input.sessionId)
    .where('chat_turn_id', '=', turnId)
    .where('id', '=', input.runId)
    .where('finished_at', 'is', null)
    .where('lease_generation', '>', 0)
    .where('executed_action_count', '=', 0)
    .where(sql<boolean>`lease_expires_at IS NOT NULL AND lease_expires_at <= clock_timestamp()`)
    .forNoKeyUpdate()
    .executeTakeFirst()
}

export function lifecycleRetirePreparationRun(
  scope: TenantScope,
  input: { sessionId: string; runId: string; runtimeFailure?: unknown },
  turnId: string,
  lease: { owner: string; generation: number },
  now: Date
) {
  return tenantUpdate(scope, 'agent_session_run')
    .set({
      decision_state_after: 'blocked',
      stop_reason: 'chat_preparation_retry',
      error_json: {
        code: 'RUN_LEASE_LOST',
        phase: 'turn.bindings.capture',
        message: 'Preparation lease expired before model or tool execution; one retry queued.',
        recovered_by: 'chat_turn_lifecycle',
        cause: input.runtimeFailure,
      },
      finished_at: now,
      updated_at: now,
    })
    .where('session_id', '=', input.sessionId)
    .where('id', '=', input.runId)
    .where('chat_turn_id', '=', turnId)
    .where('lease_owner', '=', lease.owner)
    .where('lease_generation', '=', lease.generation)
    .where('finished_at', 'is', null)
    .where(sql<boolean>`lease_expires_at <= clock_timestamp()`)
    .returning('id')
    .executeTakeFirst()
}

export function lifecycleStampCompletedWriteRefusal(
  scope: TenantScope,
  sessionId: string,
  runId: string,
  proof: { leaseOwner: string; leaseGeneration: number }
) {
  return tenantUpdate(scope, 'agent_session_run')
    .set({
      error_json: sql<Record<string, unknown>>`COALESCE(error_json, '{}'::jsonb) ||
                jsonb_build_object('completed_write_refusal', ${JSON.stringify(proof)}::jsonb)`,
    })
    .where('id', '=', runId)
    .where('session_id', '=', sessionId)
    .where('finished_at', 'is', null)
    .where('lease_owner', '=', proof.leaseOwner)
    .where('lease_generation', '=', proof.leaseGeneration)
    .where(sql<boolean>`lease_expires_at <= clock_timestamp()`)
    .returning('id')
    .executeTakeFirst()
}

export function lifecycleFencePreviousRunForReplay(
  scope: TenantScope,
  sessionId: string,
  runId: string,
  turnId: string
) {
  return tenantUpdate(scope, 'agent_session_run')
    .set({
      decision_state_after: 'cancelled',
      stop_reason: 'chat_turn_replayed',
      error_json: {
        message: 'Superseded by the same-turn queue replay with no writes or unconfirmed steps.',
        recovered_by: 'chat_turn_lifecycle',
        reason: 'chat_turn_replayed',
      },
      finished_at: sql<Date>`clock_timestamp()`,
      lease_owner: null,
      lease_expires_at: sql<Date>`clock_timestamp()`,
      lease_generation: sql<number>`lease_generation + 1`,
      updated_at: sql<Date>`clock_timestamp()`,
    })
    .where('id', '=', runId)
    .where('session_id', '=', sessionId)
    .where('chat_turn_id', '=', turnId)
    .where('finished_at', 'is', null)
    .where('lease_owner', 'is not', null)
    .where('lease_generation', '>', 0)
    .where(sql<boolean>`lease_expires_at IS NOT NULL AND lease_expires_at <= clock_timestamp()`)
    .returning('id')
    .executeTakeFirst()
}

export function lifecycleRenewReplacementRunBinding(
  scope: TenantScope,
  input: { sessionId: string; runId: string },
  turnId: string,
  now: Date
) {
  return tenantUpdate(scope, 'agent_session_run')
    .set({ chat_turn_id: turnId, updated_at: now })
    .where('id', '=', input.runId)
    .where('session_id', '=', input.sessionId)
    .where('chat_turn_id', '=', turnId)
    .where('finished_at', 'is', null)
    .where('lease_owner', 'is not', null)
    .where('lease_generation', '>', 0)
    .where(sql<boolean>`lease_expires_at IS NOT NULL AND lease_expires_at > clock_timestamp()`)
    .returning('id')
    .executeTakeFirst()
}

export function lifecycleBindClaimedRunToTurn(
  scope: TenantScope,
  input: { sessionId: string; runId: string; turnId: string },
  now: Date
) {
  return tenantUpdate(scope, 'agent_session_run')
    .set({ chat_turn_id: input.turnId, updated_at: now })
    .where('id', '=', input.runId)
    .where('session_id', '=', input.sessionId)
    .execute()
}

export function lifecycleReleaseSessionForBackgroundResult(
  scope: TenantScope,
  input: { sessionId: string; originRunId: string },
  sessionVersion: number,
  now: Date
) {
  return tenantUpdate(scope, 'agent_session')
    .set({
      status: 'active',
      decision_state: 'background_result_ready',
      awaiting_input: false,
      lock_status: 'idle',
      active_run_id: null,
      lock_acquired_at: null,
      lock_expires_at: null,
      updated_at: now,
      session_version: sessionVersion + 1,
    })
    .where('id', '=', input.sessionId)
    .where((eb) =>
      eb.or([eb('active_run_id', 'is', null), eb('active_run_id', '=', input.originRunId)])
    )
    .execute()
}

export function lifecycleMarkBackgroundRunDelivered(scope: TenantScope, runId: string, now: Date) {
  return tenantUpdate(scope, 'agent_session_run')
    .set({
      decision_state_after: 'done_candidate',
      stop_reason: 'background_result_delivered',
      error_json: null,
      updated_at: now,
    })
    .where('id', '=', runId)
    .execute()
}

export function lifecycleFillAuthoritativeRunCounters(
  scope: TenantScope,
  runId: string,
  patch: Record<string, unknown>
) {
  return tenantUpdate(scope, 'agent_session_run')
    .set(patch as never)
    .where('id', '=', runId)
    .where('finished_at', 'is not', null)
    .where('stop_reason', '=', 'chat_message_create')
    .where('decision_state_after', '=', 'done_candidate')
    .execute()
}

export function lifecycleLockExpiredTurnRun(
  scope: TenantScope,
  sessionId: string,
  runId: string,
  turnId: string,
  lease: { owner: string; generation: number }
) {
  return tenantSelect(scope, 'agent_session_run')
    .select(['id', 'error_json'])
    .where('id', '=', runId)
    .where('session_id', '=', sessionId)
    .where('chat_turn_id', '=', turnId)
    .where('finished_at', 'is', null)
    .where('lease_owner', '=', lease.owner)
    .where('lease_generation', '=', lease.generation)
    .where('lease_generation', '>', 0)
    .where(sql<boolean>`lease_expires_at IS NOT NULL AND lease_expires_at <= clock_timestamp()`)
    .forNoKeyUpdate()
    .executeTakeFirst()
}

export function lifecycleFindUnconfirmedRunStep(
  scope: TenantScope,
  sessionId: string,
  runId: string
) {
  return tenantSelect(scope, 'agent_session_step')
    .select('id')
    .where('session_id', '=', sessionId)
    .where('run_id', '=', runId)
    .where((eb) =>
      eb.or([
        eb('status', 'in', ['running', 'unknown']),
        eb.and([
          eb('status', '=', 'failed'),
          sql<boolean>`(error_json ->> 'error_code' = 'SIDE_EFFECT_UNKNOWN' OR error_json ->> 'schema' = 'sara.step-recovery.side-effect-unknown.v1')`,
        ]),
      ])
    )
    .executeTakeFirst()
}

export function lifecycleFindUnavailableContinuationStep(
  scope: TenantScope,
  sessionId: string,
  runId: string
) {
  return tenantSelect(scope, 'agent_session_step')
    .select('id')
    .where('session_id', '=', sessionId)
    .where('run_id', '=', runId)
    .where('status', '=', 'failed')
    .where(
      sql<boolean>`error_json ->> 'schema' = 'sara.step-recovery.continuation-unavailable.v1' AND error_json ->> 'error_code' = 'STEP_CONTINUATION_UNAVAILABLE' AND error_json ->> 'retryable_by_agent' = 'false'`
    )
    .executeTakeFirst()
}

export function lifecycleWakeKnowledgeSession(
  scope: TenantScope,
  sessionId: string,
  now: Date,
  releaseFinishedRun: boolean
) {
  return tenantUpdate(scope, 'agent_session')
    .set({
      next_recheck_at: now,
      ...(releaseFinishedRun
        ? { status: 'yielding', decision_state: 'wake_successor_pending', lock_status: 'idle' }
        : {}),
      updated_at: now,
    })
    .where('id', '=', sessionId)
    .execute()
}

export function lifecycleWakeIdleBackgroundSession(scope: TenantScope, sessionId: string) {
  return tenantUpdate(scope, 'agent_session')
    .set({
      status: 'active',
      decision_state: 'background_result_ready',
      awaiting_input: false,
      session_version: sql<number>`session_version + 1`,
      updated_at: new Date(),
    })
    .where('id', '=', sessionId)
    .where('active_run_id', 'is', null)
    .execute()
}

export function lifecycleSetIdleSessionState(
  scope: TenantScope,
  sessionId: string,
  sessionPatch: Updateable<Database['agent_session']>
) {
  return tenantUpdate(scope, 'agent_session')
    .set(sessionPatch)
    .where('id', '=', sessionId)
    .where('active_run_id', 'is', null)
    .returning('id')
    .executeTakeFirst()
}

/** A recipient lookup returns one most recently active matching session. */
export function getMailboxRecipientSession(
  scope: TenantScope,
  employeeId: string,
  relatedTaskId?: string
) {
  let query = tenantSelect(scope, 'agent_session').select('id').where('agent_id', '=', employeeId)
  if (relatedTaskId !== undefined) {
    query = query
      .where('source_entity_type', '=', 'task')
      .where('source_entity_id', '=', relatedTaskId)
  }
  return query.orderBy('updated_at', 'desc').executeTakeFirst()
}

export function getAgentSessionEmployee(scope: TenantScope, sessionId: string) {
  return tenantSelect(scope, 'agent_session')
    .select(['id', 'agent_id'])
    .where('id', '=', sessionId)
    .executeTakeFirst()
}

export function lockAgentSessionForTrigger(scope: TenantScope, sessionId: string) {
  return tenantSelect(scope, 'agent_session')
    .select(agentSessionColumns.detail)
    .where('id', '=', sessionId)
    .forNoKeyUpdate()
    .executeTakeFirst()
}

export function blockAgentSessionAfterTriggerFailure(
  scope: TenantScope,
  sessionId: string,
  reason: string,
  now: Date
) {
  return tenantUpdate(scope, 'agent_session')
    .set({
      decision_state: 'blocked',
      awaiting_input: true,
      lock_status: 'yielding',
      last_forced_yield_reason: reason,
      updated_at: now,
    })
    .where('id', '=', sessionId)
    .execute()
}

export function getLatestTaskAgentRunForTrigger(scope: TenantScope, taskId: string) {
  const db = scope.trx ?? resolveTenantConnection(scope.tenantId)
  return db
    .selectFrom('agent_session_run as run')
    .where('run.tenant_id', '=', scope.tenantId)
    .innerJoin('agent_session as session', 'session.id', 'run.session_id')
    .select('run.started_at')
    .where('session.tenant_id', '=', scope.tenantId)
    .where('session.source_entity_type', '=', 'task')
    .where('session.source_entity_id', '=', taskId)
    .orderBy('run.started_at', 'desc')
    .limit(1)
    .executeTakeFirst()
}

export function getActiveUnfinishedSessionRunForTrigger(
  scope: TenantScope,
  sessionId: string,
  runId: string
) {
  return tenantSelect(scope, 'agent_session_run')
    .select('id')
    .where('session_id', '=', sessionId)
    .where('id', '=', runId)
    .where('finished_at', 'is', null)
    .executeTakeFirst()
}

export function lockTaskSessionForDueTrigger(
  scope: TenantScope,
  taskId: string,
  agentId: string | null,
  version: string
) {
  return tenantSelect(scope, 'agent_session')
    .select([
      'id',
      'tenant_id',
      'agent_id',
      'agent_loop_version',
      'status',
      'updated_at',
      'next_recheck_at',
    ])
    .where('session_type', '=', 'task')
    .where('source_entity_type', '=', 'task')
    .where('source_entity_id', '=', taskId)
    .where('agent_id', '=', agentId)
    .where('agent_loop_version', '=', version)
    .forNoKeyUpdate()
    .executeTakeFirst()
}

export function getPostDueTaskRunForTrigger(scope: TenantScope, sessionId: string, dueAt: Date) {
  return tenantSelect(scope, 'agent_session_run')
    .select(['started_at', 'finished_at'])
    .where('session_id', '=', sessionId)
    .where('started_at', '>=', dueAt)
    .orderBy('started_at', 'desc')
    .limit(1)
    .executeTakeFirst()
}

export function updateAgentSessionTriggerSchedule(
  scope: TenantScope,
  sessionId: string,
  nextRecheckAt: Date | null,
  updatedAt: Date,
  releaseClaim = false
) {
  return tenantUpdate(scope, 'agent_session')
    .set({ next_recheck_at: nextRecheckAt, updated_at: updatedAt, ...(releaseClaim ? { lock_status: 'idle' as const } : {}) })
    .where('id', '=', sessionId)
    .returning(agentSessionColumns.detail)
    .executeTakeFirst()
}

export function parkUnauthenticatedChatTimerForTrigger(
  scope: TenantScope,
  sessionId: string,
  availableAt: Date | null,
  hasPending: boolean,
  now: Date
) {
  return tenantUpdate(scope, 'agent_session')
    .set({
      next_recheck_at: availableAt,
      lock_status: hasPending ? 'idle' : 'yielding',
      ...(hasPending ? {} : { decision_state: 'blocked', awaiting_input: true }),
      last_forced_yield_reason: 'chat_timer_requester_unavailable',
      updated_at: now,
    })
    .where('id', '=', sessionId)
    .returning(agentSessionColumns.detail)
    .executeTakeFirstOrThrow()
}

export function claimDueAgentSessionForTrigger(
  scope: TenantScope,
  sessionId: string,
  updatedAt: Date
) {
  return tenantUpdate(scope, 'agent_session')
    .set({ lock_status: 'processing', updated_at: updatedAt })
    .where('id', '=', sessionId)
    .returning(agentSessionColumns.detail)
    .executeTakeFirstOrThrow()
}

export function lockSessionAskOwnerForSessionService(scope: TenantScope, sessionId: string) {
  return tenantSelect(scope, 'agent_session')
    .select(['id', 'agent_loop_version'])
    .where('id', '=', sessionId)
    .forNoKeyUpdate()
    .executeTakeFirstOrThrow()
}

export function getProcessSessionIdentityForSessionService(scope: TenantScope, sessionId: string) {
  return tenantSelect(scope, 'agent_session')
    .select([
      'id',
      'tenant_id',
      'session_type',
      'source_entity_type',
      'source_entity_id',
      'agent_id',
      'agent_loop_version',
      'status',
      'decision_state',
    ])
    .where('id', '=', sessionId)
    .executeTakeFirst()
}

export function listTaskLivenessSessionsPageForSessionService(
  scope: TenantScope,
  taskId: string,
  agentId: string,
  page: AgentSessionPageInput = {}
) {
  const query = tenantSelect(scope, 'agent_session')
    .select([
      'id',
      'tenant_id',
      'agent_id',
      'status',
      'decision_state',
      'lock_status',
      'active_run_id',
      'lock_expires_at',
      'next_recheck_at',
      'last_forced_yield_reason',
    ])
    .where('session_type', '=', 'task')
    .where('source_entity_type', '=', 'task')
    .where('source_entity_id', '=', taskId)
    .where('agent_id', '=', agentId)
  return keysetPage({ query, key: 'id', after: page.after, size: page.size })
}

export function listTaskLivenessRunsPageForSessionService(
  scope: TenantScope,
  sessionIds: readonly string[],
  runIds: readonly string[],
  page: AgentSessionPageInput = {}
) {
  const query = tenantSelect(scope, 'agent_session_run')
    .select(['id', 'tenant_id', 'session_id', 'finished_at'])
    .where('session_id', 'in', sessionIds)
    .where('id', 'in', runIds)
  return keysetPage({ query, key: 'id', after: page.after, size: page.size })
}

export function listTaskLivenessStepsPageForSessionService(
  scope: TenantScope,
  sessionIds: readonly string[],
  page: AgentSessionPageInput = {}
) {
  const query = tenantSelect(scope, 'agent_session_step')
    .select(['id', 'tenant_id', 'session_id', 'status'])
    .where('session_id', 'in', sessionIds)
    .where('status', '=', 'unknown')
  return keysetPage({ query, key: 'id', after: page.after, size: page.size })
}

export interface AgentTaskTriggerBinding {
  id: string
  assigned_agent_id: string | null
  agent_loop_version: string
  updated_at: Date
}
export function getDurableTaskWakeReceiptForTrigger(
  scope: TenantScope,
  task: AgentTaskTriggerBinding,
  dispatchedAt: Date,
  currentSnapshotHash?: string | null
) {
  const db = scope.trx ?? resolveTenantConnection(scope.tenantId)
  let query = db
    .selectFrom('agent_session as session')
    .where('session.tenant_id', '=', scope.tenantId)
    .innerJoin('agent_session_run as run', 'run.session_id', 'session.id')
    .select('run.id')
    .where('session.session_type', '=', 'task')
    .where('session.source_entity_type', '=', 'task')
    .where('session.source_entity_id', '=', task.id)
    .where('session.agent_id', '=', task.assigned_agent_id ?? '')
    .where('session.agent_loop_version', '=', task.agent_loop_version)
    .where('session.last_task_snapshot_at', '=', task.updated_at)
    .where('run.started_at', '>=', dispatchedAt)
  if (typeof currentSnapshotHash === 'string') {
    query = query.where('session.last_task_snapshot_hash', '=', currentSnapshotHash)
  }
  return query.limit(1).executeTakeFirst()
}

export function getOpenTaskSessionWaitForTrigger(
  scope: TenantScope,
  task: AgentTaskTriggerBinding
) {
  const db = scope.trx ?? resolveTenantConnection(scope.tenantId)
  return db
    .selectFrom('agent_session as session')
    .where('session.tenant_id', '=', scope.tenantId)
    .innerJoin('agent_session_wait as wait', 'wait.session_id', 'session.id')
    .select('wait.request_id')
    .where('session.source_entity_type', '=', 'task')
    .where('session.source_entity_id', '=', task.id)
    .where('session.agent_id', '=', task.assigned_agent_id ?? '')
    .where('session.agent_loop_version', '=', task.agent_loop_version)
    .where('wait.status', '=', 'open')
    .executeTakeFirst()
}

export function getTaskSessionSnapshotForTrigger(
  scope: TenantScope,
  task: AgentTaskTriggerBinding
) {
  const db = scope.trx ?? resolveTenantConnection(scope.tenantId)
  return db
    .selectFrom('agent_session')
    .where('tenant_id', '=', scope.tenantId)
    .select(['status', 'decision_state', 'last_task_snapshot_at', 'last_task_snapshot_hash'])
    .where('session_type', '=', 'task')
    .where('source_entity_type', '=', 'task')
    .where('source_entity_id', '=', task.id)
    .where('agent_id', '=', task.assigned_agent_id ?? '')
    .where('agent_loop_version', '=', task.agent_loop_version)
    .executeTakeFirst()
}

export function lifecycleResetIdleSession(
  scope: TenantScope,
  sessionId: string,
  patch: Updateable<Database['agent_session']>
) {
  return tenantUpdate(scope, 'agent_session')
    .set(patch)
    .where('id', '=', sessionId)
    .where('active_run_id', 'is', null)
    .execute()
}

export function lifecycleClaimSession(
  scope: TenantScope,
  input: { sessionId: string; runId: string },
  sessionVersion: number,
  takeoverRunId: string | null,
  now: Date
) {
  let query = tenantUpdate(scope, 'agent_session')
    .set({
      status: 'active',
      decision_state: null,
      awaiting_input: false,
      lock_status: 'processing',
      active_run_id: input.runId,
      lock_acquired_at: now,
      lock_expires_at: null,
      updated_at: now,
      session_version: sessionVersion + 1,
    })
    .where('id', '=', input.sessionId)
  query = takeoverRunId
    ? query.where('active_run_id', '=', takeoverRunId)
    : query.where((eb) =>
        eb.or([eb('active_run_id', 'is', null), eb('active_run_id', '=', input.runId)])
      )
  return query.returning('session_version').executeTakeFirst()
}

export function lifecycleReadSessionStatus(scope: TenantScope, sessionId: string, lock: boolean) {
  let query = tenantSelect(scope, 'agent_session').select('status').where('id', '=', sessionId)
  if (lock) query = query.forNoKeyUpdate()
  return query.executeTakeFirst()
}

export function lifecycleLockRepairableSession(
  scope: TenantScope,
  sessionId: string,
  requireFailed: boolean
) {
  let query = tenantSelect(scope, 'agent_session')
    .select(['id', 'next_recheck_at'])
    .where('id', '=', sessionId)
    .where('active_run_id', 'is', null)
  if (requireFailed)
    query = query
      .where('status', '=', 'failed')
      .where('decision_state', '=', 'blocked')
      .where('lock_status', '=', 'idle')
  return query.forNoKeyUpdate().executeTakeFirst()
}

export function lifecycleUpdateLegacyRunUsage(
  scope: TenantScope,
  runId: string,
  patch: Record<string, unknown>,
  requireOpen: boolean
) {
  let query = tenantUpdate(scope, 'agent_session_run').set(patch).where('id', '=', runId)
  if (requireOpen) query = query.where('finished_at', 'is', null)
  return query.execute()
}

export function lifecycleReleaseFinishedSession(
  scope: TenantScope,
  sessionId: string,
  activeRunId: string,
  patch: Updateable<Database['agent_session']>
) {
  return tenantUpdate(scope, 'agent_session')
    .set(patch)
    .where('id', '=', sessionId)
    .where('active_run_id', '=', activeRunId)
    .returning('id')
    .executeTakeFirst()
}

export function lockWorkGateAgentRun(scope: TenantScope, sessionId: string, runId: string) {
  return tenantSelect(scope, 'agent_session_run')
    .select(agentSessionRunColumns.detail)
    .select(sql<boolean>`lease_expires_at > clock_timestamp()`.as('lease_current'))
    .where('session_id', '=', sessionId)
    .where('id', '=', runId)
    .forNoKeyUpdate()
    .executeTakeFirst()
}

export function lockWorkGateAgentStep(
  scope: TenantScope,
  input: {
    sessionId: string
    runId: string
    stepId: string
    toolCallId: string
  }
) {
  return tenantSelect(scope, 'agent_session_step')
    .select(agentSessionStepColumns.detail)
    .where('session_id', '=', input.sessionId)
    .where('run_id', '=', input.runId)
    .where('id', '=', input.stepId)
    .where('tool_call_id', '=', input.toolCallId)
    .forUpdate()
    .executeTakeFirst()
}

export function listWorkGateRecipientSessionsPage(
  scope: TenantScope,
  input: {
    taskId: string
    employeeId: string
    preferredSessionId?: string | null
  },
  page: AgentSessionPageInput = {}
) {
  let query = tenantSelect(scope, 'agent_session')
    .select([
      'id',
      'tenant_id',
      'session_type',
      'source_entity_type',
      'source_entity_id',
      'agent_id',
      'agent_loop_version',
    ])
    .where('session_type', '=', 'task')
    .where('source_entity_type', '=', 'task')
    .where('source_entity_id', '=', input.taskId)
    .where('agent_id', '=', input.employeeId)
    .where('agent_loop_version', '=', 'canonical')
  if (input.preferredSessionId) query = query.where('id', '=', input.preferredSessionId)
  return keysetPage({ query, key: 'id', after: page.after, size: page.size })
}

export function lockWorkGateAgentSessionsPage(
  scope: TenantScope,
  ids: readonly string[],
  page: AgentSessionPageInput = {}
) {
  const query = tenantSelect(scope, 'agent_session')
    .select(agentSessionColumns.list)
    .where('id', 'in', ids)
    .forNoKeyUpdate()
  return keysetPage({ query, key: 'id', after: page.after, size: page.size })
}

export function getWorkGateSourceSession(scope: TenantScope, sessionId: string) {
  return tenantSelect(scope, 'agent_session')
    .select(['agent_id', 'source_entity_type', 'source_entity_id'])
    .where('id', '=', sessionId)
    .executeTakeFirst()
}

export function getWorkGateCompletionSession(scope: TenantScope, sessionId: string) {
  return tenantSelect(scope, 'agent_session')
    .select([
      'id',
      'tenant_id',
      'source_entity_type',
      'source_entity_id',
      'agent_id',
      'agent_loop_version',
      'session_version',
      'active_run_id',
      'status',
    ])
    .where('id', '=', sessionId)
    .executeTakeFirst()
}

export function getWorkGateCompletionRun(scope: TenantScope, sessionId: string, runId: string) {
  return tenantSelect(scope, 'agent_session_run')
    .select([
      'id',
      'tenant_id',
      'session_id',
      'agent_loop_version',
      'finished_at',
      'lease_owner',
      'lease_generation',
    ])
    .select(sql<boolean>`lease_expires_at > clock_timestamp()`.as('lease_current'))
    .where('session_id', '=', sessionId)
    .where('id', '=', runId)
    .executeTakeFirst()
}

export function getWorkGateSourceRun(scope: TenantScope, runId: string) {
  return tenantSelect(scope, 'agent_session_run')
    .select(['session_id', 'agent_loop_version', 'lease_owner', 'lease_generation'])
    .where('id', '=', runId)
    .executeTakeFirst()
}

export function getWorkGateSourceStep(scope: TenantScope, stepId: string) {
  return tenantSelect(scope, 'agent_session_step')
    .select(['session_id', 'run_id', 'tool_call_id'])
    .where('id', '=', stepId)
    .executeTakeFirst()
}

export function getWorkGateCurrentRuntime(scope: TenantScope, sessionId: string, runId: string) {
  const db = scope.trx ?? resolveTenantConnection(scope.tenantId)
  return db
    .selectFrom('agent_session_run')
    .where('agent_session_run.tenant_id', '=', scope.tenantId)
    .innerJoin('agent_session', (join) =>
      join
        .onRef('agent_session.tenant_id', '=', 'agent_session_run.tenant_id')
        .onRef('agent_session.id', '=', 'agent_session_run.session_id')
    )
    .select([
      'agent_session.active_run_id',
      'agent_session.session_version',
      'agent_session_run.finished_at',
      'agent_session_run.lease_owner',
      'agent_session_run.lease_generation',
      sql<boolean>`agent_session_run.lease_expires_at > clock_timestamp()`.as('lease_current'),
    ])
    .where('agent_session_run.session_id', '=', sessionId)
    .where('agent_session_run.id', '=', runId)
    .executeTakeFirst()
}

export function retainWorkGateAgentSessionWake(
  scope: TenantScope,
  sessionId: string,
  patch: Pick<
    Updateable<Database['agent_session']>,
    'lock_status' | 'updated_at' | 'status' | 'next_recheck_at'
  >
) {
  return tenantUpdate(scope, 'agent_session').set(patch).where('id', '=', sessionId).execute()
}

export function listWorkGateSubprocessBindingsPage(
  scope: TenantScope,
  sourceSessionId: string,
  page: AgentSessionPageInput = {}
) {
  const db = scope.trx ?? resolveTenantConnection(scope.tenantId)
  const candidates = db
    .selectFrom('agent_subprocess_dispatch as dispatch')
    .where('dispatch.tenant_id', '=', scope.tenantId)
    .leftJoin('agent_subprocess_result as terminal', (join) =>
      join
        .onRef('terminal.tenant_id', '=', 'dispatch.tenant_id')
        .onRef('terminal.subprocess_id', '=', 'dispatch.id')
    )
    .leftJoin('agent_session_step as source_step', (join) =>
      join
        .onRef('source_step.tenant_id', '=', 'dispatch.tenant_id')
        .onRef('source_step.session_id', '=', 'dispatch.parent_session_id')
        .onRef('source_step.run_id', '=', 'dispatch.parent_run_id')
        .onRef('source_step.id', '=', 'dispatch.parent_step_id')
    )
    .select([
      'dispatch.id as dispatch_id',
      'dispatch.tenant_id as dispatch_tenant_id',
      'dispatch.owner_employee_id',
      'dispatch.parent_session_id',
      'dispatch.parent_run_id',
      'dispatch.parent_step_id',
      'dispatch.parent_tool_call_id',
      'source_step.id as source_step_id',
      'source_step.tool_call_id as source_tool_call_id',
      'terminal.id as result_id',
      'terminal.tenant_id as result_tenant_id',
      'terminal.subprocess_id as result_subprocess_id',
      'terminal.terminal_status',
      'terminal.result_json',
      'terminal.schema_valid',
      'terminal.outbox_state',
      'terminal.delivered_at',
    ])
    .where('dispatch.parent_session_id', '=', sourceSessionId)

  const query = db
    .selectFrom(candidates.as('candidate'))
    .select([
      'dispatch_id',
      'dispatch_tenant_id',
      'owner_employee_id',
      'parent_session_id',
      'parent_run_id',
      'parent_step_id',
      'parent_tool_call_id',
      'source_step_id',
      'source_tool_call_id',
      'result_id',
      'result_tenant_id',
      'result_subprocess_id',
      'terminal_status',
      'result_json',
      'schema_valid',
      'outbox_state',
      'delivered_at',
    ])
  return keysetPage({ query, key: 'dispatch_id', after: page.after, size: page.size })
}

/** Exactly one requested run, locked in the caller's already sorted acquisition order. */
export function lifecycleLockTakeoverRun(scope: TenantScope, runId: string) {
  return tenantSelect(scope, 'agent_session_run')
    .select(agentSessionRunColumns.detail)
    .select([
      sql<boolean>`lease_expires_at IS NOT NULL AND lease_expires_at <= clock_timestamp()`.as(
        'lease_expired'
      ),
      sql<boolean>`lease_expires_at IS NOT NULL AND lease_expires_at > clock_timestamp()`.as(
        'lease_live'
      ),
    ])
    .where('id', '=', runId)
    .forNoKeyUpdate()
    .executeTakeFirst()
}

export function lifecycleListReplayStepStatesPage(
  scope: TenantScope,
  sessionId: string,
  runId: string,
  page: AgentSessionPageInput = {}
) {
  const query = tenantSelect(scope, 'agent_session_step')
    .select(['id', 'status', 'result_status', 'tool_key'])
    .where('session_id', '=', sessionId)
    .where('run_id', '=', runId)
  return keysetPage({ query, key: 'id', ...page })
}

export function lifecycleListCompletedToolStepIdsPage(
  scope: TenantScope,
  sessionId: string,
  runId: string,
  toolKey: string,
  page: AgentSessionPageInput = {}
) {
  const query = tenantSelect(scope, 'agent_session_step')
    .select(['id', 'step_index'])
    .where('session_id', '=', sessionId)
    .where('run_id', '=', runId)
    .where('tool_key', '=', toolKey)
    .where('status', '=', 'completed')
    .where('result_status', '=', 'success')
  return keysetPage({ query, key: ['step_index', 'id'], ...page })
}

export function lifecycleReadToolStepResult(scope: TenantScope, stepId: string) {
  return tenantSelect(scope, 'agent_session_step')
    .select(['id', 'result_json'])
    .where('id', '=', stepId)
    .executeTakeFirst()
}

export function lifecycleListAuthorityStepsPage(
  scope: TenantScope,
  sessionId: string,
  runId: string,
  page: AgentSessionPageInput = {}
) {
  const query = tenantSelect(scope, 'agent_session_step')
    .select(['id', 'tool_call_id'])
    .where('session_id', '=', sessionId)
    .where('run_id', '=', runId)
    .where('tool_key', '=', 'chat_message_create')
    .where('status', '=', 'completed')
    .where('result_status', '=', 'success')
    .where(sql<boolean>`result_json #>> '{runtime_authority,step_settled}' = 'true'`)
    .where(sql<boolean>`result_json #>> '{runtime_authority,step_id}' = id::text`)
  return keysetPage({ query, key: 'id', ...page })
}

export function lifecycleLockCommitRun(
  scope: TenantScope,
  sessionId: string,
  runId: string,
  owner: string,
  generation: number
) {
  return whereRunLeaseHeld(
    tenantSelect(scope, 'agent_session_run')
      .select(['id', 'finished_at', 'stop_reason', 'decision_state_after'])
      .where('session_id', '=', sessionId)
      .where('id', '=', runId),
    { owner, generation }
  )
    .forNoKeyUpdate()
    .executeTakeFirst()
}

export function lifecycleListCommitStepCandidatesPage(
  scope: TenantScope,
  input: {
    sessionId: string
    runId: string
    toolCallId: string
    idempotencyKey: string
    state: 'running' | 'completed'
    actionLogId?: string
    stepId?: string
  },
  page: AgentSessionPageInput = {}
) {
  let query = tenantSelect(scope, 'agent_session_step')
    .select(['id', 'action_log_id', 'step_index', 'started_at'])
    .where('session_id', '=', input.sessionId)
    .where('run_id', '=', input.runId)
    .where('tool_call_id', '=', input.toolCallId)
    .where('tool_key', '=', 'chat_message_create')
    .where('core_engine_idempotency_key', '=', input.idempotencyKey)
    .where('status', '=', input.state)
    .where('result_status', '=', input.state === 'running' ? 'running' : 'success')
    .forUpdate()
  if (input.actionLogId) query = query.where('action_log_id', '=', input.actionLogId)
  if (input.stepId) query = query.where('id', '=', input.stepId)
  return keysetPage({ query, key: 'id', ...page })
}

type CreateRunForSessionServiceData = Pick<
  Insertable<Database['agent_session_run']>,
  | 'id'
  | 'session_id'
  | 'run_type'
  | 'execution_mode'
  | 'agent_loop_version'
  | 'decision_state_before'
  | 'decision_state_after'
  | 'stop_reason'
  | 'prompt_hash'
  | 'policy_id'
  | 'model_id'
  | 'tool_scope_hash'
  | 'tool_scope_snapshot_json'
  | 'action_log_id'
  | 'cumulative_prompt_tokens'
  | 'cumulative_completion_tokens'
  | 'executed_action_count'
  | 'error_json'
  | 'started_at'
  | 'finished_at'
  | 'created_at'
  | 'updated_at'
>
export function createRunForSessionService(
  scope: TenantScope,
  data: CreateRunForSessionServiceData
) {
  const db = scope.trx ?? resolveTenantConnection(scope.tenantId)
  return db
    .insertInto('agent_session_run')
    .columns([
      'tenant_id',
      'id',
      'session_id',
      'run_type',
      'execution_mode',
      'agent_loop_version',
      'decision_state_before',
      'decision_state_after',
      'stop_reason',
      'prompt_hash',
      'policy_id',
      'model_id',
      'tool_scope_hash',
      'tool_scope_snapshot_json',
      'action_log_id',
      'cumulative_prompt_tokens',
      'cumulative_completion_tokens',
      'executed_action_count',
      'error_json',
      'started_at',
      'finished_at',
      'created_at',
      'updated_at',
    ])
    .expression(
      sql`values (${sql.join([scope.tenantId, data.id, data.session_id, data.run_type, data.execution_mode, data.agent_loop_version, data.decision_state_before, data.decision_state_after, data.stop_reason, data.prompt_hash, data.policy_id, data.model_id, data.tool_scope_hash, data.tool_scope_snapshot_json, data.action_log_id, data.cumulative_prompt_tokens, data.cumulative_completion_tokens, data.executed_action_count, data.error_json, data.started_at, data.finished_at, data.created_at, data.updated_at])})`
    )
    .returning(agentSessionRunColumns.detail)
    .executeTakeFirstOrThrow()
}

type AppendStepForSessionServiceData = Pick<
  Insertable<Database['agent_session_step']>,
  | 'id'
  | 'session_id'
  | 'run_id'
  | 'step_index'
  | 'tool_call_id'
  | 'tool_key'
  | 'handler_kind'
  | 'input_json'
  | 'normalized_input_json'
  | 'result_json'
  | 'result_status'
  | 'latency_ms'
  | 'token_usage_input'
  | 'token_usage_output'
  | 'action_log_id'
  | 'error_json'
  | 'created_at'
>
export function appendStepForSessionService(
  scope: TenantScope,
  data: AppendStepForSessionServiceData
) {
  const db = scope.trx ?? resolveTenantConnection(scope.tenantId)
  return db
    .insertInto('agent_session_step')
    .columns([
      'tenant_id',
      'id',
      'session_id',
      'run_id',
      'step_index',
      'tool_call_id',
      'tool_key',
      'handler_kind',
      'input_json',
      'normalized_input_json',
      'result_json',
      'result_status',
      'latency_ms',
      'token_usage_input',
      'token_usage_output',
      'action_log_id',
      'error_json',
      'created_at',
    ])
    .expression(
      sql`values (${sql.join([scope.tenantId, data.id, data.session_id, data.run_id, data.step_index, data.tool_call_id, data.tool_key, data.handler_kind, data.input_json, data.normalized_input_json, data.result_json, data.result_status, data.latency_ms, data.token_usage_input, data.token_usage_output, data.action_log_id, data.error_json, data.created_at])})`
    )
    .execute()
}

type CreateTaskSessionForSessionServiceData = Pick<
  Insertable<Database['agent_session']>,
  | 'id'
  | 'session_type'
  | 'source_entity_type'
  | 'source_entity_id'
  | 'agent_id'
  | 'agent_loop_version'
  | 'policy_id'
  | 'model_id'
  | 'status'
  | 'decision_state'
  | 'awaiting_input'
  | 'last_prompt_hash'
  | 'last_action_log_id'
  | 'next_recheck_at'
  | 'lock_status'
  | 'session_version'
  | 'active_run_id'
  | 'lock_acquired_at'
  | 'lock_expires_at'
  | 'last_task_snapshot_hash'
  | 'last_task_snapshot_at'
  | 'cumulative_prompt_tokens'
  | 'cumulative_completion_tokens'
  | 'compaction_generation'
  | 'last_compacted_at'
  | 'failure_fingerprint'
  | 'consecutive_failures'
  | 'last_forced_yield_reason'
  | 'active_tool_scope_hash'
  | 'focus_subtask_id'
  | 'focus_subtask_title'
  | 'created_at'
  | 'updated_at'
>
export function createTaskSessionForSessionService(
  scope: TenantScope,
  data: CreateTaskSessionForSessionServiceData
) {
  const db = scope.trx ?? resolveTenantConnection(scope.tenantId)
  return db
    .insertInto('agent_session')
    .values({ ...data, tenant_id: scope.tenantId })
    .returning(agentSessionColumns.detail)
    .executeTakeFirstOrThrow()
}

export function findTaskSessionForSessionService(
  scope: TenantScope,
  taskId: string,
  agentId: string,
  loopVersion: string
) {
  return tenantSelect(scope, 'agent_session')
    .select(agentSessionColumns.detail)
    .where('session_type', '=', 'task')
    .where('source_entity_type', '=', 'task')
    .where('source_entity_id', '=', taskId)
    .where('agent_id', '=', agentId)
    .where('agent_loop_version', '=', loopVersion)
    .forNoKeyUpdate()
    .executeTakeFirst()
}

export function wakeTaskSessionForSessionService(
  scope: TenantScope,
  sessionId: string,
  patch: SessionServiceSessionPatch
) {
  return tenantUpdate(scope, 'agent_session').set(patch).where('id', '=', sessionId).execute()
}

export function lifecycleTerminalizeRun(
  scope: TenantScope,
  input: {
    runId: string
    decisionState: string
    runDecisionState?: string
    stopReason: string
    errorJson: Record<string, unknown> | null
    completedAt: Date
    deferRunFinishedAt?: boolean
    runCounters?: {
      executedActionCount: number
      promptTokens?: number
      completionTokens?: number
    } | null
    respectProviderDeadline?: boolean
    stallFence?: ChatRunStallFence
    stalledTerminalTurn?: boolean
  }
) {
  let terminalization = tenantUpdate(scope, 'agent_session_run')
    .set({
      decision_state_after: input.runDecisionState ?? input.decisionState,
      stop_reason: input.stopReason,
      error_json: input.errorJson,
      ...(input.runCounters
        ? {
            executed_action_count: input.runCounters.executedActionCount,
            ...(typeof input.runCounters.promptTokens === 'number'
              ? { cumulative_prompt_tokens: input.runCounters.promptTokens }
              : {}),
            ...(typeof input.runCounters.completionTokens === 'number'
              ? { cumulative_completion_tokens: input.runCounters.completionTokens }
              : {}),
          }
        : {}),
      ...(input.deferRunFinishedAt ? {} : { finished_at: input.completedAt }),
      updated_at: input.completedAt,
      ...(input.stallFence ? { lease_expires_at: input.completedAt } : {}),
    })
    .where('id', '=', input.runId)
    .where('finished_at', 'is', null)
  if (input.respectProviderDeadline)
    terminalization = terminalization.where(sql<boolean>`NOT EXISTS (
          SELECT 1 FROM ai_provider_attempt AS attempt
          LEFT JOIN ai_provider_attempt_outcome AS outcome
            ON outcome.tenant_id = attempt.tenant_id AND outcome.attempt_id = attempt.id
          WHERE attempt.tenant_id = ${scope.tenantId} AND attempt.run_id = ${input.runId}
            AND attempt.deadline_at > statement_timestamp() AND outcome.attempt_id IS NULL
        )`)
  if (input.stallFence) {
    terminalization = terminalization
      .where(stalledChatRunPredicate('agent_session_run', input.stallFence,
        input.stalledTerminalTurn ? 'terminal_turn_write' : 'open_turn_write'))
      .where(stalledChatRunMayFinalize('agent_session_run'))
  }
  return terminalization.executeTakeFirst()
}

export function lifecycleFeedbackSourceQuery(
  db: Kysely<Database>,
  turn: Pick<
    Selectable<Database['chat_turn']>,
    | 'id'
    | 'tenant_id'
    | 'thread_id'
    | 'user_message_id'
    | 'agent_session_id'
    | 'agent_id'
    | 'requested_by_user_id'
  >,
  allowCompleted = false,
  authorCheck?: 'before-claim' | 'while-waiting'
) {
  // The access probe can identify a missing author that registration can fill. Only the
  // strict query admits content to the claim or validates a published decision.
  const sharedUserMessage = sql`message.role = 'user' AND thread.visibility = 'tenant'`
  const missingSharedCreator = sql`ref.object_type = 'chat_message' AND ${sharedUserMessage}
    AND ref.source_kind = 'user_created'
    AND ref.creator_user_id IS NULL
    AND (ref.visibility_scope = 'tenant' OR ref.owner_user_id = turn.requested_by_user_id)`
  const projection = authorCheck
    ? sql`EXISTS (SELECT 1 FROM public.object_ref AS ref
        WHERE ref.tenant_id = turn.tenant_id AND ref.object_id = turn.user_message_id
          AND ${missingSharedCreator}) AS needs_author,
      (${sharedUserMessage} AND NOT EXISTS (SELECT 1 FROM public.object_ref AS ref
        WHERE ref.tenant_id = turn.tenant_id AND ref.object_id = turn.user_message_id
          AND ref.object_type = 'chat_message')) AS awaiting_registration`
    : sql`message.content, message.created_at, session.awaiting_input,
        (message.role = 'system' AND message.semantic_type = 'agent_message') AS planner_question,
        (EXISTS (SELECT 1 FROM public.chat_message_attachments attachment
          WHERE attachment.tenant_id = turn.tenant_id AND attachment.message_id = message.id)
        OR EXISTS (SELECT 1 FROM public.chat_upload_draft upload
          WHERE upload.tenant_id = turn.tenant_id AND upload.consumed_message_id = message.id)
        OR COALESCE(message.sources NOT IN ('[]'::jsonb, 'null'::jsonb), false)
        OR COALESCE(message.used_snippets NOT IN ('[]'::jsonb, 'null'::jsonb), false)) AS has_context_references`
  return sql<{
    content: string | null
    created_at: Date
    has_context_references: boolean
    awaiting_input: boolean
    planner_question: boolean
    needs_author?: boolean
    awaiting_registration?: boolean
  }>`
      SELECT ${projection}
      FROM public.chat_turn AS turn
      JOIN public.chat_threads AS thread ON thread.id = turn.thread_id AND thread.tenant_id = turn.tenant_id
      JOIN public.chat_messages AS message ON message.id = turn.user_message_id AND message.thread_id = turn.thread_id
      JOIN public.agent_session AS session ON session.id = turn.agent_session_id AND session.tenant_id = turn.tenant_id
      WHERE turn.tenant_id = ${turn.tenant_id} AND turn.id = ${turn.id} AND turn.thread_id = ${turn.thread_id}
        AND turn.user_message_id = ${turn.user_message_id} AND turn.agent_session_id = ${turn.agent_session_id}
        AND turn.agent_id = ${turn.agent_id} AND turn.requested_by_user_id IS NOT DISTINCT FROM ${turn.requested_by_user_id}::uuid
        AND turn.cancel_requested_at IS NULL
        AND ${
          allowCompleted
            ? sql`(turn.status = 'completed' OR (turn.final_message_id IS NULL AND turn.status IN ('queued', 'dispatching', 'running')))`
            : sql`turn.final_message_id IS NULL AND turn.status IN ('queued', 'dispatching', 'running')`
        }
        AND (message.role = 'user' OR ${lifecycleProactiveWakeSourcePredicate('turn', 'message')}
          OR ${admittedPlannerQuestionTurn(db, 'turn')})
        AND message.deleted_at IS NULL AND message.ai_context_enabled AND message.superseded_by_message_id IS NULL
        AND message.message_key IS DISTINCT FROM ${CHAT_OWNER_FEEDBACK_MESSAGE_KEY}
        AND NOT thread.is_archived AND (thread.visibility <> 'private' OR thread.owner_user_id = ${turn.requested_by_user_id})
        AND session.agent_id = turn.agent_id AND session.session_type = 'chat'
        AND session.source_entity_type = 'chat_thread' AND session.source_entity_id = turn.thread_id
        AND EXISTS (SELECT 1 FROM public.user_roles AS membership WHERE membership.tenant_id = turn.tenant_id
          AND membership.user_id = turn.requested_by_user_id AND membership.role IN ('admin', 'user'))
        AND NOT EXISTS (SELECT 1 FROM public.object_ref AS ref WHERE ref.tenant_id = turn.tenant_id
          AND ((ref.object_type = 'chat_thread' AND ref.object_id = turn.thread_id)
            OR (ref.object_type = 'chat_turn' AND ref.object_id = turn.id)
            OR (ref.object_type = 'chat_message' AND ref.object_id = turn.user_message_id))
          AND (ref.no_ai_usage OR ref.deleted_at IS NOT NULL
            OR (ref.object_type = 'chat_message' AND message.role = 'user' AND (ref.source_kind <> 'user_created'
              OR (ref.creator_user_id IS DISTINCT FROM turn.requested_by_user_id
                ${authorCheck ? sql`AND (${missingSharedCreator}) IS NOT TRUE` : sql``})))))
        ${
          allowCompleted
            ? sql`AND NOT EXISTS (
          SELECT 1 FROM public.chat_messages understanding
          WHERE understanding.thread_id = turn.thread_id AND understanding.semantic_type = 'understanding'
            AND understanding.message_params->>'sara_writer_source' = 'chat_turn:' || turn.id::text
            AND ((understanding.ai_context_enabled = false AND understanding.ai_context_toggled_at IS NOT NULL)
              OR understanding.superseded_by_message_id IS NOT NULL
              OR EXISTS (SELECT 1 FROM public.object_ref hidden
                WHERE hidden.tenant_id = turn.tenant_id AND hidden.object_type = 'chat_message'
                  AND hidden.object_id = understanding.id AND (hidden.no_ai_usage OR hidden.deleted_at IS NOT NULL))))`
            : sql``
        }
        ${authorCheck === 'while-waiting' ? sql`` : sql`AND (turn.status <> 'queued' OR (
          NOT EXISTS (SELECT 1 FROM public.agent_session_run AS active WHERE active.tenant_id = session.tenant_id AND active.id = session.active_run_id AND active.finished_at IS NULL)
          AND NOT EXISTS (SELECT 1 FROM public.chat_turn AS prior WHERE prior.tenant_id = turn.tenant_id
            AND prior.thread_id = turn.thread_id AND prior.id <> turn.id
            AND (prior.status IN ('dispatching', 'running') OR (prior.status = 'queued'
              AND (prior.created_at, prior.id) < (turn.created_at, turn.id))))))`}
    `
}

export function lifecyclePersistFinalWriteMetrics(
  scope: TenantScope,
  input: {
    sessionId: string
    runId: string
    actionLogId?: string | null
    turnId: string
    stepId: string
    messageId: string
    metrics: Record<string, number>
  }
) {
  return sql<{ id: string }>`UPDATE public.agent_session_step AS step
            SET result_json=jsonb_set(step.result_json, '{runtime_timings}',
              COALESCE(step.result_json->'runtime_timings', '{}'::jsonb) || ${JSON.stringify(input.metrics)}::jsonb)
            WHERE step.tenant_id=${scope.tenantId}::uuid AND step.session_id=${input.sessionId}::uuid
              AND step.run_id=${input.runId}::uuid AND step.id=${input.stepId}::uuid
              AND step.tool_key='chat_message_create' AND step.result_status='success'
              AND step.action_log_id=${input.actionLogId}::uuid
              AND step.result_json #>> '{runtime_authority,step_settled}'='true'
              AND step.result_json #>> '{runtime_authority,step_id}'=step.id::text
              AND step.result_json->>'message_id'=${input.messageId}
              AND EXISTS (SELECT 1 FROM public.chat_turn AS turn
                WHERE turn.tenant_id=step.tenant_id AND turn.id=${input.turnId}::uuid
                  AND turn.status='completed' AND turn.agent_session_id=step.session_id AND turn.final_message_id=${input.messageId}::uuid)
            RETURNING step.id`.execute(scope.trx ?? resolveTenantConnection(scope.tenantId))
}

export function lifecycleReadSiblingKnowledgeContinuation(
  scope: TenantScope,
  input: {
    sessionId: string
    lastRunId: string
    eventType: string
    threadId: string
    turnId: string
    messageId: string
    userId: string
    originRunId: string
  }
) {
  return (scope.trx ?? resolveTenantConnection(scope.tenantId))
    .selectFrom('agent_session_pending_event as prior')
    .innerJoin('agent_session_run as prior_run', (join) =>
      join
        .onRef('prior_run.tenant_id', '=', 'prior.tenant_id')
        .onRef('prior_run.session_id', '=', 'prior.session_id')
        .on(sql<boolean>`prior_run.id::text = prior.event_payload ->> 'continuation_run_id'`)
    )
    .select('prior.id')
    .where('prior.tenant_id', '=', scope.tenantId)
    .where('prior.session_id', '=', input.sessionId)
    .where('prior.event_type', '=', input.eventType)
    .where('prior_run.id', '=', input.lastRunId)
    .where('prior_run.chat_turn_id', 'is', null)
    .where(
      'prior.event_payload',
      '@>',
      JSON.stringify({
        thread_id: input.threadId,
        chat_turn_id: input.turnId,
        user_message_id: input.messageId,
        requested_by_user_id: input.userId,
        origin_run_id: input.originRunId,
      })
    )
    .executeTakeFirst()
}

export function latestHumanTaskActivityExpression(taskAlias: 'task' | 'source_task') {
  const updatedAt = sql.ref(`${taskAlias}.updated_at`)
  const tenantId = sql.ref(`${taskAlias}.tenant_id`)
  const taskId = sql.ref(`${taskAlias}.id`)
  return sql<Date | null>`greatest(
    ${updatedAt},
    (select max(comment.created_at)
     from task_comment as comment
     where comment.tenant_id = ${tenantId}
       and comment.task_id = ${taskId}
       and comment.author_user_profile_id is not null)
  )`
}

export function listTaskSessionRetirementCandidatesPage(
  scope: TenantScope,
  runnableVersionIds: readonly string[],
  page: AgentSessionPageInput = {}
) {
  const db = scope.trx ?? resolveTenantConnection(scope.tenantId)
  const candidates = db
    .selectFrom('agent_session as retirement_session')
    .where('retirement_session.tenant_id', '=', scope.tenantId)
    .leftJoin('task as retirement_task', (join) =>
      join
        .onRef('retirement_task.tenant_id', '=', 'retirement_session.tenant_id')
        .onRef('retirement_task.id', '=', 'retirement_session.source_entity_id')
    )
    .select([
      'retirement_session.id',
      'retirement_session.tenant_id',
      'retirement_session.session_type',
      'retirement_session.source_entity_type',
      'retirement_session.source_entity_id',
      'retirement_session.agent_id as assigned_agent_id',
      'retirement_session.agent_loop_version as agent_loop_version',
      'retirement_session.status as status',
      'retirement_session.updated_at as updated_at',
      'retirement_session.next_recheck_at as next_recheck_at',
      'retirement_session.session_version as session_version',
      'retirement_session.active_run_id as active_run_id',
    ])
    .where('retirement_session.session_type', '=', 'task')
    .where('retirement_session.source_entity_type', '=', 'task')
    .where('retirement_session.agent_loop_version', 'in', runnableVersionIds)
    .where((eb) =>
      eb.or([
        eb('retirement_task.id', 'is', null),
        eb('retirement_task.deleted_at', 'is not', null),
        eb('retirement_task.status', 'in', ['done', 'cancelled']),
        // Its scheduled causes can never run; close them once.
        eb('retirement_session.status', '=', 'escalated'),
      ])
    )
    .where((eb) =>
      eb.or([
        eb('retirement_session.next_recheck_at', 'is not', null),
        eb.exists(
          eb
            .selectFrom('agent_session_pending_event as retirement_cause')
            .select('retirement_cause.id')
            .whereRef('retirement_cause.tenant_id', '=', 'retirement_session.tenant_id')
            .whereRef('retirement_cause.session_id', '=', 'retirement_session.id')
            .where('retirement_cause.event_type', 'in', [
              'session.task_due_wake',
              'session.timer_wake',
            ])
            .where('retirement_cause.processed_at', 'is', null)
        ),
      ])
    )
    .select(
      sql<string>`to_char(retirement_session.updated_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US')`.as(
        'ordering_token'
      )
    )
  const query = db
    .selectFrom(candidates.as('candidate'))
    .select([
      'id',
      'tenant_id',
      'session_type',
      'source_entity_type',
      'source_entity_id',
      'assigned_agent_id',
      'agent_loop_version',
      'status',
      'updated_at',
      'next_recheck_at',
      'session_version',
      'active_run_id',
      'ordering_token',
    ])
  return keysetPage({ query, key: ['updated_at', 'id'], after: page.after, size: page.size })
}

/** Statuses in which no scheduled wake may start a session of any source. */
const ENDED_SESSION_STATUSES = ['done', 'cancelled', 'failed', 'paused']

/**
 * The one definition of "ended for scheduled wakes", shared by the due scan, the due-wake writer
 * and the claim. `escalated` ends every source except chat: the runtime refuses a scheduled claim on
 * an escalated non-chat session and resumes an escalated chat. New input for an ended session moves
 * it back to a runnable status (see retainPendingSessionWakeCauseInStatePatch).
 */
export function isEndedForScheduledWake(session: { status: string; source_entity_type: string }): boolean {
  return ENDED_SESSION_STATUSES.includes(session.status) ||
    (session.status === 'escalated' && session.source_entity_type !== 'chat_thread')
}

export function listDueAgentSessionsPage(
  scope: TenantScope,
  runnableVersionIds: readonly string[],
  sourceEntityTypes: readonly string[],
  cutoffConfigured: boolean,
  page: AgentSessionPageInput = {}
) {
  const db = scope.trx ?? resolveTenantConnection(scope.tenantId)
  const candidates = db
    .selectFrom('agent_session as session')
    .where('session.tenant_id', '=', scope.tenantId)
    .select([
      'session.id',
      'session.tenant_id',
      'session.session_type',
      'session.source_entity_type',
      'session.source_entity_id',
      'session.agent_id as assigned_agent_id',
      'session.agent_loop_version as agent_loop_version',
      'session.status as status',
      'session.updated_at as updated_at',
      'session.next_recheck_at as next_recheck_at',
      'session.session_version as session_version',
      'session.active_run_id as active_run_id',
    ])
    .where(
      sql<boolean>`NOT EXISTS (SELECT 1 FROM user_settings proactive_binding
      WHERE proactive_binding.tenant_id=session.tenant_id AND proactive_binding.key='sara.proactive'
        AND proactive_binding.value->>'session_id'=session.id::text)`
    )
    .where('session.next_recheck_at', 'is not', null)
    .where('session.next_recheck_at', '<=', sql<Date>`NOW()`)
    .where('session.status', 'not in', ENDED_SESSION_STATUSES)
    .where((eb) => eb.or([
      eb('session.status', '!=', 'escalated'),
      eb('session.source_entity_type', '=', 'chat_thread'),
    ]))
    .where('session.source_entity_type', 'in', [...sourceEntityTypes])
    .where('session.agent_loop_version', 'in', runnableVersionIds)
    .select(
      sql<string>`to_char(session.next_recheck_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US')`.as(
        'ordering_token'
      )
    )
    .select(
      cutoffConfigured
        ? sql<Date | null>`case
        when session.source_entity_type = 'task' then (
          select ${latestHumanTaskActivityExpression('source_task')}
          from task as source_task
          where source_task.tenant_id = session.tenant_id
            and source_task.id = session.source_entity_id
        )
        when session.source_entity_type = 'chat_thread' then (
          select GREATEST(max(message.created_at), (
            select (binding.value->>'activated_at')::timestamptz from user_settings binding
            where binding.tenant_id=session.tenant_id and binding.key='sara.proactive'
              and binding.value->>'session_id'=session.id::text
              and binding.value->>'thread_id'=session.source_entity_id::text
              and binding.value->>'enabled'='true'
          ))
          from chat_messages as message
          inner join chat_threads as thread on thread.id = message.thread_id
          where thread.tenant_id = session.tenant_id
            and thread.id = session.source_entity_id
            and message.role = 'user'
            and message.deleted_at IS NULL
        )
        when session.source_entity_type = 'automation_run' then (
          select run.created_at from automation_run run
          where run.tenant_id = session.tenant_id and run.id = session.source_entity_id
        )
        when session.source_entity_type = 'agent_subprocess_dispatch' then (
          -- A Research child has no direct human source. Inherit the cutoff eligibility of the
          -- exact parent run that created its immutable dispatch, not the child's creation time:
          -- an old, pre-cutoff parent must not become runnable merely by creating a child later.
          select parent_run.started_at
          from agent_subprocess_dispatch as dispatch
          inner join agent_session_run as parent_run
            on parent_run.tenant_id = dispatch.tenant_id
           and parent_run.id = dispatch.parent_run_id
           and parent_run.session_id = dispatch.parent_session_id
          where dispatch.tenant_id = session.tenant_id
            and dispatch.id = session.source_entity_id
            and dispatch.child_session_id = session.id
        )
        else null
      end`.as('source_human_activity_at')
        : sql<Date | null>`null`.as('source_human_activity_at')
    )
  const query = db
    .selectFrom(candidates.as('candidate'))
    .select([
      'id',
      'tenant_id',
      'session_type',
      'source_entity_type',
      'source_entity_id',
      'assigned_agent_id',
      'agent_loop_version',
      'status',
      'updated_at',
      'next_recheck_at',
      'session_version',
      'active_run_id',
      'ordering_token',
      'source_human_activity_at',
    ])
  return keysetPage({ query, key: ['next_recheck_at', 'id'], after: page.after, size: page.size })
}

export function getTriggerSubprocessParentRun(
  scope: TenantScope,
  dispatchId: string,
  sessionId: string
) {
  const db = scope.trx ?? resolveTenantConnection(scope.tenantId)
  return db
    .selectFrom('agent_subprocess_dispatch as dispatch')
    .where('dispatch.tenant_id', '=', scope.tenantId)
    .innerJoin('agent_session_run as parent_run', (join) =>
      join
        .onRef('parent_run.tenant_id', '=', 'dispatch.tenant_id')
        .onRef('parent_run.id', '=', 'dispatch.parent_run_id')
        .onRef('parent_run.session_id', '=', 'dispatch.parent_session_id')
    )
    .select('parent_run.started_at')
    .where('dispatch.id', '=', dispatchId)
    .where('dispatch.child_session_id', '=', sessionId)
    .executeTakeFirst()
}

/** Runtime list summaries never transfer the run's JSON payloads. Legacy cursors remain accepted. */
export async function listRuntimeRunSummaryPageForSessionService(
  scope: TenantScope,
  input: {
    userId?: string | null
    source?: string
    status?: 'running' | 'ended' | 'abandoned' | 'failed'
    before?: { startedAt: string; runId: string } | null
  },
  page: AgentSessionPageInput = {}
) {
  const db = scope.trx ?? resolveTenantConnection(scope.tenantId)
  let candidates = db
    .selectFrom('agent_session_run as run')
    .where('run.tenant_id', '=', scope.tenantId)
    .innerJoin('agent_session as session', (join) =>
      join
        .onRef('session.id', '=', 'run.session_id')
        .onRef('session.tenant_id', '=', 'run.tenant_id')
    )
    .select([
      'run.id as id',
      'run.session_id as session_id',
      'run.model_id as fallback_model',
      'run.decision_state_after as decision_state_after',
      'run.stop_reason as stop_reason',
      'session.session_type as source',
      'session.source_entity_type as source_entity_type',
      'session.source_entity_id as source_entity_id',
      sql<boolean>`run.error_json IS NOT NULL`.as('has_error'),
      sql<string>`to_char("run"."started_at" AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`.as(
        'started_at'
      ),
      sql<
        string | null
      >`CASE WHEN "run"."finished_at" IS NULL THEN NULL ELSE to_char("run"."finished_at" AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') END`.as(
        'finished_at'
      ),
      sql<number>`GREATEST(0, FLOOR(EXTRACT(EPOCH FROM (COALESCE("run"."finished_at", CURRENT_TIMESTAMP) - "run"."started_at")) * 1000))::double precision`.as(
        'duration_ms'
      ),
    ])
    .where(agentSessionVisibilityPredicate('session', input.userId))
  if (input.source) candidates = candidates.where('session.session_type', '=', input.source)
  if (input.status === 'running' || input.status === 'ended') {
    candidates = candidates
      .where('run.finished_at', input.status === 'running' ? 'is' : 'is not', null)
      .where(
        sql<boolean>`("run"."error_json" IS NULL AND "run"."stop_reason" IS DISTINCT FROM 'failed')`
      )
  } else if (input.status === 'abandoned') {
    candidates = candidates
      .where('run.stop_reason', '=', 'abandoned')
      .where('run.finished_at', 'is not', null)
  } else if (input.status === 'failed') {
    candidates = candidates
      .where(sql<boolean>`("run"."error_json" IS NOT NULL OR "run"."stop_reason" = 'failed')`)
      .where(sql<boolean>`run.stop_reason IS DISTINCT FROM 'abandoned'`)
  }
  if (input.before)
    candidates = candidates.where(
      sql<boolean>`("run"."started_at", "run"."id") < (${input.before.startedAt}::timestamptz, ${input.before.runId}::uuid)`
    )
  const query = db
    .selectFrom(candidates.as('candidate'))
    .select([
      'id',
      'session_id',
      'fallback_model',
      'decision_state_after',
      'stop_reason',
      'source',
      'source_entity_type',
      'source_entity_id',
      'has_error',
      'started_at',
      'finished_at',
      'duration_ms',
    ])
  return keysetPage({
    query,
    key: [
      { column: 'started_at', direction: 'desc' },
      { column: 'id', direction: 'desc' },
    ],
    ...page,
  })
}

export function listRoutineRunPrincipalsPageForSessionService(
  scope: TenantScope,
  sessionIds: readonly string[],
  page: AgentSessionPageInput = {}
) {
  const query = tenantSelect(scope, 'agent_session_run')
    .select(['id', 'session_id', 'created_at'])
    .select(
      sql<string | null>`CASE
      WHEN jsonb_typeof(tool_scope_snapshot_json #> '{run_principal,user_id}') = 'string'
      THEN tool_scope_snapshot_json #>> '{run_principal,user_id}' ELSE NULL END`.as(
        'principal_user_id'
      )
    )
    .where('session_id', 'in', sessionIds)
  return keysetPage({ query, key: ['created_at', 'id'], ...page })
}

export function renewAgentRunLease(
  scope: TenantScope,
  lease: RepositoryRunLeaseFence & { runId: string },
  now: Date,
  expiresAt: Date
) {
  const db = scope.trx ?? resolveTenantConnection(scope.tenantId)
  return db
    .updateTable('agent_session_run')
    .where('tenant_id', '=', scope.tenantId)
    .set({ lease_expires_at: expiresAt, updated_at: now })
    .where('id', '=', lease.runId)
    .where('finished_at', 'is', null)
    .where('lease_owner', '=', lease.owner)
    .where('lease_generation', '=', lease.generation)
    .where('lease_expires_at', '>', now)
    .returning('id')
    .executeTakeFirst()
}

export function recognizeCompletedRunLeaseReply(
  scope: TenantScope,
  lease: RepositoryRunLeaseFence & { runId: string },
  now: Date
) {
  const db = scope.trx ?? resolveTenantConnection(scope.tenantId)
  return db
    .selectFrom('agent_session_run as run')
    .where('run.tenant_id', '=', scope.tenantId)
    .innerJoin('chat_turn as turn', (join) =>
      join
        .onRef('turn.tenant_id', '=', 'run.tenant_id')
        .onRef('turn.agent_session_id', '=', 'run.session_id')
        .onRef('turn.id', '=', 'run.chat_turn_id')
    )
    .innerJoin('chat_messages as message', (join) =>
      join
        .onRef('message.id', '=', 'turn.final_message_id')
        .onRef('message.chat_turn_id', '=', 'turn.id')
        .onRef('message.thread_id', '=', 'turn.thread_id')
        .onRef('message.agent_session_id', '=', 'run.session_id')
        .onRef('message.agent_session_run_id', '=', 'run.id')
    )
    .select('run.lease_expires_at')
    .where('run.id', '=', lease.runId)
    .where('run.lease_owner', '=', lease.owner)
    .where('run.lease_generation', '=', lease.generation)
    .where('run.lease_expires_at', '>', now)
    .where('run.finished_at', 'is not', null)
    .where('run.stop_reason', '=', 'chat_message_create')
    .where('run.decision_state_after', '=', 'done_candidate')
    .where('turn.status', '=', 'completed')
    .where('turn.terminal_reason', '=', 'assistant_reply_persisted')
    .where('message.role', '=', 'assistant')
    .executeTakeFirst()
}

export function claimExpiredAgentRunLease(
  scope: TenantScope,
  runId: string,
  owner: string,
  now: Date,
  expiresAt: Date
) {
  const db = scope.trx ?? resolveTenantConnection(scope.tenantId)
  return db
    .updateTable('agent_session_run')
    .where('tenant_id', '=', scope.tenantId)
    .set((eb) => ({
      lease_owner: owner,
      lease_expires_at: expiresAt,
      lease_generation: eb('lease_generation', '+', 1),
      updated_at: now,
    }))
    .where('id', '=', runId)
    .where('finished_at', 'is', null)
    .where((eb) => eb.or([eb('lease_expires_at', 'is', null), eb('lease_expires_at', '<=', now)]))
    .returning(['id', 'lease_generation'])
    .executeTakeFirst()
}

export function releaseAgentRunLease(
  scope: TenantScope,
  lease: RepositoryRunLeaseFence & { runId: string },
  now: Date
) {
  const db = scope.trx ?? resolveTenantConnection(scope.tenantId)
  return db
    .updateTable('agent_session_run')
    .where('tenant_id', '=', scope.tenantId)
    .set({ lease_expires_at: now, updated_at: now })
    .where('id', '=', lease.runId)
    .where('finished_at', 'is', null)
    .where('lease_owner', '=', lease.owner)
    .where('lease_generation', '=', lease.generation)
    .returning('id')
    .executeTakeFirst()
}

export function listProactiveAgentSessionBindingsPage(
  scope: TenantScope,
  page: AgentSessionPageInput = {}
) {
  const db = scope.trx ?? resolveTenantConnection(scope.tenantId)
  const query = db
    .selectFrom('user_settings as binding')
    .where('binding.tenant_id', '=', scope.tenantId)
    .innerJoin('agent_session as session', (join) =>
      join
        .onRef('session.tenant_id', '=', 'binding.tenant_id')
        .on(sql<boolean>`binding.value->>'session_id'=session.id::text`)
    )
    .select([
      'binding.tenant_id',
      'binding.user_id',
      'session.id',
      'session.source_entity_id',
      'session.agent_loop_version',
      'session.agent_id',
      'session.source_entity_type',
      'binding.value',
    ])
    .where('binding.key', '=', 'sara.proactive')
    .where('session.source_entity_type', '=', 'chat_thread')
  return keysetPage({ query, key: 'user_id', after: page.after, size: page.size })
}

export async function getUsageOriginDispatchForSessionService(
  scope: TenantScope,
  dispatchId: string,
  sessionId: string
) {
  const db = scope.trx ?? resolveTenantConnection(scope.tenantId)
  const result = await sql<{ root_session_id: string; binding_valid: boolean }>`
        SELECT
          dispatch.root_session_id::text AS root_session_id,
          (
            root_session.id IS NOT NULL
            AND parent_session.id IS NOT NULL
            AND child_session.id IS NOT NULL
            AND child_session.source_entity_type = 'agent_subprocess_dispatch'
            AND child_session.source_entity_id = dispatch.id
            AND EXISTS (
              SELECT 1
              FROM public.agent_session_run AS parent_run
              WHERE parent_run.tenant_id = dispatch.tenant_id
                AND parent_run.session_id = dispatch.parent_session_id
                AND parent_run.id = dispatch.parent_run_id
            )
            AND EXISTS (
              SELECT 1
              FROM public.agent_session_step AS parent_step
              WHERE parent_step.tenant_id = dispatch.tenant_id
                AND parent_step.session_id = dispatch.parent_session_id
                AND parent_step.run_id = dispatch.parent_run_id
                AND parent_step.id = dispatch.parent_step_id
                AND parent_step.tool_key = ANY(${withLegacyToolNames(['helper_run_start'])}::text[])
                AND parent_step.tool_call_id = dispatch.parent_tool_call_id
            )
          ) AS binding_valid
        FROM public.agent_subprocess_dispatch AS dispatch
        LEFT JOIN public.agent_session AS root_session
          ON root_session.tenant_id = dispatch.tenant_id
          AND root_session.id = dispatch.root_session_id
        LEFT JOIN public.agent_session AS parent_session
          ON parent_session.tenant_id = dispatch.tenant_id
          AND parent_session.id = dispatch.parent_session_id
        LEFT JOIN public.agent_session AS child_session
          ON child_session.tenant_id = dispatch.tenant_id
          AND child_session.id = dispatch.child_session_id
        WHERE dispatch.tenant_id = ${scope.tenantId}::uuid
          AND dispatch.id = ${dispatchId}::uuid
          AND dispatch.child_session_id = ${sessionId}::uuid
      `.execute(db)
  return result.rows[0]
}

export function listUsageFamilyDispatchesPageForSessionService(
  scope: TenantScope,
  rootSessionId: string | null,
  page: AgentSessionPageInput = {}
) {
  const db = scope.trx ?? resolveTenantConnection(scope.tenantId)
  const candidates = sql<{
    id: string
    parent_session_id: string
    child_session_id: string
    binding_valid: boolean
    created_at: Date
  }>`(
      SELECT
        dispatch.id::text AS id,
        dispatch.created_at AS created_at,
        dispatch.parent_session_id::text AS parent_session_id,
        dispatch.child_session_id::text AS child_session_id,
        (
          root_session.id IS NOT NULL
          AND parent_session.id IS NOT NULL
          AND child_session.id IS NOT NULL
          AND child_session.source_entity_type = 'agent_subprocess_dispatch'
          AND child_session.source_entity_id = dispatch.id
          AND EXISTS (
            SELECT 1
            FROM public.agent_session_run AS parent_run
            WHERE parent_run.tenant_id = dispatch.tenant_id
              AND parent_run.session_id = dispatch.parent_session_id
              AND parent_run.id = dispatch.parent_run_id
          )
          AND EXISTS (
            SELECT 1
            FROM public.agent_session_step AS parent_step
            WHERE parent_step.tenant_id = dispatch.tenant_id
              AND parent_step.session_id = dispatch.parent_session_id
              AND parent_step.run_id = dispatch.parent_run_id
              AND parent_step.id = dispatch.parent_step_id
              AND parent_step.tool_key = ANY(${withLegacyToolNames(['helper_run_start'])}::text[])
              AND parent_step.tool_call_id = dispatch.parent_tool_call_id
          )
      ) AS binding_valid
      FROM public.agent_subprocess_dispatch AS dispatch
      LEFT JOIN public.agent_session AS root_session
        ON root_session.tenant_id = dispatch.tenant_id
        AND root_session.id = dispatch.root_session_id
      LEFT JOIN public.agent_session AS parent_session
        ON parent_session.tenant_id = dispatch.tenant_id
        AND parent_session.id = dispatch.parent_session_id
      LEFT JOIN public.agent_session AS child_session
        ON child_session.tenant_id = dispatch.tenant_id
        AND child_session.id = dispatch.child_session_id
      WHERE dispatch.tenant_id = ${scope.tenantId}::uuid
        AND dispatch.root_session_id = ${rootSessionId}::uuid
    )`
  const query = db
    .selectFrom(candidates.as('candidate'))
    .select(['id', 'parent_session_id', 'child_session_id', 'binding_valid', 'created_at'])
  return keysetPage({ query, key: ['created_at', 'id'], ...page })
}

export function loopLifecycleClearSessionWake(scope: TenantScope, sessionId: string, at: Date) {
  return tenantUpdate(scope, 'agent_session')
    .set({ next_recheck_at: null, updated_at: at })
    .where('id', '=', sessionId)
    .execute()
}

export function loopLifecycleSetSessionWake(
  scope: TenantScope,
  sessionId: string,
  nextWake: Date | null
) {
  return tenantUpdate(scope, 'agent_session')
    .set({ next_recheck_at: nextWake })
    .where('id', '=', sessionId)
    .execute()
}

export function loopLifecycleSetChoreWake(
  scope: TenantScope,
  sessionId: string,
  patch: Updateable<Database['agent_session']>
) {
  return tenantUpdate(scope, 'agent_session').set(patch).where('id', '=', sessionId).execute()
}

export function loopLifecycleReadSourceSession(
  scope: TenantScope,
  input: {
    sourceEntityId: string
    agentId: string
    sessionType: string
    sourceEntityType: string
    loopVersion: string
  }
) {
  return tenantSelect(scope, 'agent_session')
    .select(agentSessionColumns.detail)
    .where('session_type', '=', input.sessionType)
    .where('source_entity_type', '=', input.sourceEntityType)
    .where('source_entity_id', '=', input.sourceEntityId)
    .where('agent_id', '=', input.agentId)
    .where('agent_loop_version', '=', input.loopVersion)
    .orderBy('updated_at', 'desc')
    .executeTakeFirst()
}

export function loopLifecycleReadRoutedChatSession(
  scope: TenantScope,
  sessionId: string,
  sourceEntityId: string,
  agentId: string,
  loopVersion: string
) {
  return tenantSelect(scope, 'agent_session')
    .select(agentSessionColumns.detail)
    .where('id', '=', sessionId)
    .where('session_type', '=', 'chat')
    .where('source_entity_type', '=', 'chat_thread')
    .where('source_entity_id', '=', sourceEntityId)
    .where('agent_id', '=', agentId)
    .where('agent_loop_version', '=', loopVersion)
    .executeTakeFirst()
}

export function loopLifecycleReuseSession(
  scope: TenantScope,
  input: Pick<RepositoryLoopRunInput, 'agentId' | 'scheduledWakeClaim'>,
  reusableExisting: Pick<
    RepositoryLoopSessionRecord,
    'id' | 'session_version' | 'last_task_snapshot_hash' | 'last_task_snapshot_at' | 'updated_at'
  >,
  sourceRuntime: { sourceType: string; sessionType: string; sourceEntityType: string },
  sourceEntityId: string,
  reenterFailedTaskSession: boolean,
  task: { id: string; updated_at: Date },
  patch: Updateable<Database['agent_session']>,
  loopVersion = 'canonical'
) {
  return tenantUpdate(scope, 'agent_session')
    .set(patch)
    .where('id', '=', reusableExisting.id)
    .$if(Boolean(input.scheduledWakeClaim), (query) => {
      const claim = input.scheduledWakeClaim!
      return query
        .where('session_version', '=', claim.sessionVersion)
        .where('updated_at', '=', new Date(claim.updatedAt))
        .where('next_recheck_at', '=', new Date(claim.nextRecheckAt))
        .where('session_type', '=', sourceRuntime.sessionType)
        .where('source_entity_type', '=', sourceRuntime.sourceEntityType)
        .where('source_entity_id', '=', sourceEntityId)
        .where('agent_id', '=', input.agentId)
        .where('agent_loop_version', '=', loopVersion)
        .where('status', 'not in', ['done', 'cancelled', 'failed', 'paused'])
    })
    .$if(Boolean(input.scheduledWakeClaim) && sourceRuntime.sourceType === 'task', (query) =>
      query.where((eb) =>
        eb.exists(
          eb
            .selectFrom('task')
            .select('task.id')
            .where('task.tenant_id', '=', scope.tenantId)
            .where('task.id', '=', sourceEntityId)
            .where('task.assigned_agent_id', '=', input.agentId)
            .where('task.agent_loop_version', '=', loopVersion)
            .where('task.status', 'not in', ['done', 'cancelled'])
            .where('task.control_state', '=', 'active')
            .where('task.deleted_at', 'is', null)
        )
      )
    )
    .$if(reenterFailedTaskSession, (query) =>
      query
        .where('session_type', '=', 'task')
        .where('source_entity_type', '=', 'task')
        .where('source_entity_id', '=', sourceEntityId)
        .where('agent_id', '=', input.agentId)
        .where('agent_loop_version', '=', loopVersion)
        .where('status', '=', 'failed')
        .where('session_version', '=', reusableExisting.session_version)
        .where('last_task_snapshot_hash', '=', reusableExisting.last_task_snapshot_hash)
        .where('last_task_snapshot_at', '=', reusableExisting.last_task_snapshot_at)
        .where('updated_at', '=', reusableExisting.updated_at)
        .where((eb) =>
          eb.exists(
            eb
              .selectFrom('task')
              .select('task.id')
              .where('task.tenant_id', '=', scope.tenantId)
              .where('task.id', '=', task.id)
              .where('task.assigned_agent_id', '=', input.agentId)
              .where('task.agent_loop_version', '=', loopVersion)
              // Canonical task context retains Date millisecond precision only. Compare at that
              // same precision in PostgreSQL; direct timestamptz equality would reject an
              // unchanged task whose stored version has non-zero microseconds. A same-ms edit
              // remains indistinguishable until the opaque full-precision token contract lands.
              .where(sql<boolean>`date_trunc('milliseconds', task.updated_at) = ${task.updated_at}`)
              .where('task.status', 'not in', ['done', 'cancelled'])
              .where('task.control_state', '=', 'active')
              .where('task.deleted_at', 'is', null)
          )
        )
    )
    .returning(agentSessionColumns.detail)
    .executeTakeFirst()
}

export function loopLifecycleInsertSession(
  scope: TenantScope,
  data: Omit<Insertable<Database['agent_session']>, 'tenant_id'>
) {
  const db = scope.trx ?? resolveTenantConnection(scope.tenantId)
  return db
    .insertInto('agent_session')
    .values({ ...data, tenant_id: scope.tenantId })
    .returning(agentSessionColumns.detail)
    .executeTakeFirst()
}

export function listSessionPreviewPageForSessionService(
  scope: TenantScope,
  input: {
    userId?: string | null
    sessionType?: string
    sourceEntityId?: string
    agentId?: string
  },
  page: AgentSessionPageInput = {}
) {
  const db = scope.trx ?? resolveTenantConnection(scope.tenantId)
  let candidates = db
    .selectFrom('agent_session as session')
    .where('session.tenant_id', '=', scope.tenantId)
    .leftJoin('agent as agent', 'agent.id', 'session.agent_id')
    .select([
      'session.id',
      'session.session_type',
      'session.source_entity_type',
      'session.source_entity_id',
      'session.agent_id',
      'session.model_id',
      'session.status',
      'session.decision_state',
      'session.last_forced_yield_reason',
      'session.awaiting_input',
      'session.next_recheck_at',
      'session.lock_status',
      'session.active_run_id',
      'session.focus_subtask_id',
      'session.focus_subtask_title',
      'session.created_at',
      'session.updated_at',
      'agent.display_name as agent_display_name',
      'agent.name as agent_name',
      'agent.role_name as agent_role_name',
      'agent.role as agent_role',
    ])
    .where(agentSessionVisibilityPredicate('session', input.userId))

  if (input.sessionType) {
    candidates = candidates.where('session.session_type', '=', input.sessionType)
  }
  if (input.sourceEntityId) {
    candidates = candidates.where('session.source_entity_id', '=', input.sourceEntityId)
  }
  if (input.agentId) {
    candidates = candidates.where('session.agent_id', '=', input.agentId)
  }

  const query = db
    .selectFrom(candidates.as('candidate'))
    .select([
      'id',
      'session_type',
      'source_entity_type',
      'source_entity_id',
      'agent_id',
      'model_id',
      'status',
      'decision_state',
      'last_forced_yield_reason',
      'awaiting_input',
      'next_recheck_at',
      'lock_status',
      'active_run_id',
      'focus_subtask_id',
      'focus_subtask_title',
      'created_at',
      'updated_at',
      'agent_display_name',
      'agent_name',
      'agent_role_name',
      'agent_role',
    ])
  return keysetPage({
    query,
    key: [
      { column: 'updated_at', direction: 'desc' },
      { column: 'id', direction: 'desc' },
    ],
    ...page,
  })
}

export interface LoopLifecycleRunProvenanceInput {
  sessionId: string
  continuationProvenance?: {
    eventId: string
    threadId: string
    sourceMessageId: string
    requestedByUserId: string
  }
  taskProvenance?: { taskId: string; createdAt: Date; agentId: string }
}

export function loopLifecycleToolScopeSnapshot(
  scope: TenantScope,
  input: LoopLifecycleRunProvenanceInput,
  snapshot: Record<string, unknown>,
  now: Date,
  loopVersion = 'canonical'
) {
  const source = input.continuationProvenance
  const taskSource = input.taskProvenance
  // Knowledge continuations deliberately have no primary chat_turn_id. Inherit only the
  // exact scheduled cause's source run, inside the existing INSERT (no serial read/RPC).
  // The executor already authorizes this cause; bind every durable source identity again here.
  return source
    ? sql<Record<string, unknown>>`
    ${JSON.stringify(snapshot)}::jsonb || coalesce((
      SELECT jsonb_strip_nulls(jsonb_build_object(
        'origin', CASE WHEN parent.tool_scope_snapshot_json ->> 'origin' IN ('acceptance', 'lane_test')
          THEN parent.tool_scope_snapshot_json ->> 'origin' END,
        'test_actor', CASE WHEN parent.tool_scope_snapshot_json ->> 'test_actor' ~ '^lane:[a-z0-9][a-z0-9:-]{0,47}$'
          THEN parent.tool_scope_snapshot_json ->> 'test_actor' END
      ))
      FROM agent_session_pending_event cause
      JOIN agent_session_run parent ON parent.tenant_id = cause.tenant_id
        AND parent.session_id = cause.session_id
        AND parent.id = CASE WHEN cause.event_payload ->> 'origin_run_id' ~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'
          THEN (cause.event_payload ->> 'origin_run_id')::uuid END
      JOIN chat_turn source_turn ON source_turn.tenant_id = parent.tenant_id
        AND source_turn.id = parent.chat_turn_id AND source_turn.agent_session_id = parent.session_id
      JOIN chat_messages source_message ON source_message.id = source_turn.user_message_id
        AND source_message.thread_id = source_turn.thread_id AND source_message.role = 'user'
        AND source_message.deleted_at IS NULL
      WHERE cause.tenant_id = ${scope.tenantId}::uuid AND cause.session_id = ${input.sessionId}::uuid
        AND cause.id = ${source.eventId}::uuid AND cause.event_type = 'chat.knowledge.pending'
        AND cause.processed_at IS NULL AND cause.event_payload ->> 'state' = 'ready'
        AND source_turn.thread_id = ${source.threadId}::uuid
        AND source_turn.user_message_id = ${source.sourceMessageId}::uuid
        AND source_turn.requested_by_user_id = ${source.requestedByUserId}::uuid
        AND cause.event_payload ->> 'thread_id' = source_turn.thread_id::text
        AND cause.event_payload ->> 'chat_turn_id' = source_turn.id::text
        AND cause.event_payload ->> 'user_message_id' = source_turn.user_message_id::text
        AND cause.event_payload ->> 'requested_by_user_id' = source_turn.requested_by_user_id::text
    ), '{}'::jsonb)
  `
    : taskSource
      ? sql<Record<string, unknown>>`
    ${JSON.stringify(snapshot)}::jsonb || coalesce((
      SELECT jsonb_strip_nulls(jsonb_build_object(
        'origin', CASE WHEN provenance.payload ->> 'run_origin' IN ('acceptance', 'lane_test')
          THEN provenance.payload ->> 'run_origin' END,
        'test_actor', CASE WHEN provenance.payload ->> 'test_actor' ~ ${repositoryChatTestActorPattern.source}
          THEN provenance.payload ->> 'test_actor' END
      ))
      FROM (SELECT coalesce((
        SELECT revision.patch -> 'run_provenance'
        FROM task AS source_task
        JOIN user_profiles AS creator ON creator.tenant_id = source_task.tenant_id
          AND creator.id = source_task.created_by_user_profile_id
        JOIN LATERAL (
          SELECT candidate.tenant_id, candidate.activity_id, candidate.activity_created_at, candidate.patch
          FROM audit_revisions AS candidate
          WHERE candidate.tenant_id = ${scope.tenantId}::uuid
            AND candidate.table_name = 'task' AND candidate.record_pk = ${taskSource.taskId}
            AND candidate.op = 'I'
            AND candidate.created_at >= ${taskSource.createdAt}::timestamptz
            AND candidate.created_at <= ${now}::timestamptz
          LIMIT 1
        ) AS revision ON true
        JOIN audit_activity AS activity ON activity.tenant_id = revision.tenant_id
          AND activity.id = revision.activity_id AND activity.created_at = revision.activity_created_at
          AND activity.created_at >= ${taskSource.createdAt}::timestamptz
          AND activity.created_at <= ${now}::timestamptz
        WHERE source_task.tenant_id = ${scope.tenantId}::uuid AND source_task.id = ${taskSource.taskId}::uuid
          AND source_task.assigned_agent_id = ${taskSource.agentId}::uuid
          AND source_task.agent_loop_version = ${loopVersion}
          AND activity.action = 'create' AND activity.status = 'success'
          AND activity.entity_type = 'task' AND activity.entity_id = source_task.id::text
          AND activity.actor_type = 'user' AND activity.actor_id = creator.user_id
        LIMIT 1
      ), (
        SELECT jsonb_strip_nulls(jsonb_build_object(
          'run_origin', previous.tool_scope_snapshot_json ->> 'origin',
          'test_actor', previous.tool_scope_snapshot_json ->> 'test_actor'
        ))
        FROM agent_session_run AS previous
        WHERE previous.tenant_id = ${scope.tenantId}::uuid AND previous.session_id = ${input.sessionId}::uuid
          AND previous.chat_turn_id IS NULL
          AND (previous.tool_scope_snapshot_json ? 'origin' OR previous.tool_scope_snapshot_json ? 'test_actor')
        ORDER BY previous.started_at, previous.id LIMIT 1
      )) AS payload OFFSET 0) AS provenance
    ), '{}'::jsonb)
  `
      : snapshot
}

export function loopLifecycleInsertRun(
  scope: TenantScope,
  data: Omit<Insertable<Database['agent_session_run']>, 'tenant_id'>,
  provenanceEventId?: string | null,
  chatTurnId?: string | null
) {
  const db = scope.trx ?? resolveTenantConnection(scope.tenantId)
  const markerWriter =
    provenanceEventId && chatTurnId
      ? db.with('locked_provenance_turn', (qb) =>
          qb
            .selectFrom('chat_turn')
            .select('id')
            .where('tenant_id', '=', scope.tenantId)
            .where('id', '=', chatTurnId)
            .forKeyShare()
        )
      : db
  const writer = provenanceEventId
    ? markerWriter.with('consumed_test_actor', (qb) => {
        const update = qb
          .updateTable('agent_session_pending_event')
          .set({ event_payload: sql`event_payload - 'test_actor' - 'run_origin'` })
          .where('tenant_id', '=', scope.tenantId)
          .where('session_id', '=', data.session_id)
          .where('id', '=', provenanceEventId)
        return (
          chatTurnId
            ? update.where(sql<boolean>`exists (select 1 from locked_provenance_turn)`)
            : update
        ).returning('id')
      })
    : db
  return writer
    .insertInto('agent_session_run')
    .values({ ...data, tenant_id: scope.tenantId })
    .returning(agentSessionRunColumns.detail)
    .executeTakeFirstOrThrow()
}

export interface SessionServiceUsageCostRow {
  run_id: string
  session_id: string
  run_model_id: string | null
  attempt_id: string | null
  parent_attempt_id: string | null
  requested_model: string | null
  resolved_model: string | null
  provider: string | null
  outcome_present: boolean
  usage_quality: 'provider_reported' | 'estimated' | 'unknown' | null
  input_tokens: string | null
  output_tokens: string | null
  total_tokens: string | null
  cost_attempt_id: string | null
  cost_currency: string | null
  cost_effective_amount_micros: string | null
  cost_effective_quality: 'estimated' | 'provider_reported' | 'reconciled' | 'unknown' | null
  cost_unknown_event_count: string | null
  run_started_at: Date
  cost_sku: string | null
  cost_unit: string | null
}

function usageCostRowsQuery(
  tenantId: string,
  selection: { sessionIds: readonly string[] } | { sessionId: string; runIds: readonly string[] }
) {
  const scopedAttempts = 'runIds' in selection
    ? sql`WITH page_attempts AS MATERIALIZED (
        SELECT tenant_id, id, run_id, parent_attempt_id, requested_model, resolved_model, resolved_provider
        FROM public.ai_provider_attempt
        WHERE tenant_id = ${tenantId}::uuid AND run_id = ANY(${selection.runIds}::text[])
      )`
    : sql``
  const attemptTable = 'runIds' in selection
    ? sql`page_attempts`
    : sql`public.ai_provider_attempt`
  const runFilter = 'runIds' in selection
    ? sql`run.session_id = ${selection.sessionId}::uuid AND run.id = ANY(${selection.runIds}::uuid[])`
    : sql`run.session_id = ANY(${selection.sessionIds}::uuid[])`
  // Keep the lateral lookup correlated. Without OFFSET 0, PostgreSQL can
  // flatten the join and aggregate tenant-wide costs before matching attempts.
  const costJoin = 'runIds' in selection
    ? sql`LEFT JOIN LATERAL (
        SELECT attempt_id, currency, sku, unit, effective_amount_micros,
          effective_quality, unknown_event_count
        FROM public.ai_usage_cost_projection_v1
        WHERE tenant_id = ${tenantId}::uuid AND attempt_id = attempt.id
        OFFSET 0
      ) AS cost ON true`
    : sql`LEFT JOIN public.ai_usage_cost_projection_v1 AS cost
        ON cost.tenant_id = attempt.tenant_id
        AND cost.attempt_id = attempt.id`
  return sql<SessionServiceUsageCostRow>`
      ${scopedAttempts}
      SELECT
        run.id::text AS run_id,
        run.started_at AS run_started_at,
        run.session_id::text AS session_id,
        run.model_id AS run_model_id,
        attempt.id::text AS attempt_id,
        attempt.parent_attempt_id::text AS parent_attempt_id,
        attempt.requested_model AS requested_model,
        attempt.resolved_model AS resolved_model,
        attempt.resolved_provider AS provider,
        (outcome.attempt_id IS NOT NULL) AS outcome_present,
        outcome.usage_quality AS usage_quality,
        outcome.input_tokens::text AS input_tokens,
        outcome.output_tokens::text AS output_tokens,
        outcome.total_tokens::text AS total_tokens,
        cost.attempt_id::text AS cost_attempt_id,
        cost.currency AS cost_currency,
        cost.sku AS cost_sku,
        cost.unit AS cost_unit,
        cost.effective_amount_micros::text AS cost_effective_amount_micros,
        cost.effective_quality AS cost_effective_quality,
        cost.unknown_event_count::text AS cost_unknown_event_count
      FROM public.agent_session_run AS run
      LEFT JOIN ${attemptTable} AS attempt
        ON attempt.tenant_id = run.tenant_id
        AND attempt.run_id = run.id::text
      LEFT JOIN public.ai_provider_attempt_outcome AS outcome
        ON outcome.tenant_id = attempt.tenant_id
        AND outcome.attempt_id = attempt.id
      ${costJoin}
      WHERE run.tenant_id = ${tenantId}::uuid
        AND ${runFilter}
    `
}

export async function listUsageCostRowsForRuns(
  scope: TenantScope,
  sessionId: string,
  runIds: readonly string[]
) {
  const db = scope.trx ?? resolveTenantConnection(scope.tenantId)
  const result = await usageCostRowsQuery(scope.tenantId, { sessionId, runIds }).execute(db)
  return result.rows
}

/** The view groups by tenant, attempt, SKU, unit and currency; this key preserves every cost row. */
export function listUsageCostRowsPageForSessionService(
  scope: TenantScope,
  sessionIds: readonly string[],
  page: AgentSessionPageInput = {}
) {
  const db = scope.trx ?? resolveTenantConnection(scope.tenantId)
  const candidates = sql<SessionServiceUsageCostRow>`(${usageCostRowsQuery(scope.tenantId, { sessionIds })})`
  const query = db
    .selectFrom(candidates.as('candidate'))
    .select([
      'run_id',
      'session_id',
      'run_model_id',
      'attempt_id',
      'parent_attempt_id',
      'requested_model',
      'resolved_model',
      'provider',
      'outcome_present',
      'usage_quality',
      'input_tokens',
      'output_tokens',
      'total_tokens',
      'cost_attempt_id',
      'cost_currency',
      'cost_effective_amount_micros',
      'cost_effective_quality',
      'cost_unknown_event_count',
      'run_started_at',
      'cost_sku',
      'cost_unit',
    ])
  return keysetPage({
    query,
    key: [
      'session_id',
      'run_started_at',
      'run_id',
      'attempt_id',
      'cost_currency',
      'cost_sku',
      'cost_unit',
    ],
    ...page,
  })
}

export function loopLifecycleReadRunMessageProvenance(
  scope: TenantScope,
  input: { chatTurnId: string; sessionId: string; threadId: string }
) {
  return (
    (scope.trx ?? resolveTenantConnection(scope.tenantId))
      .selectFrom('chat_turn as turn')
      .innerJoin('chat_threads as thread', (join) =>
        join
          .onRef('thread.id', '=', 'turn.thread_id')
          .onRef('thread.tenant_id', '=', 'turn.tenant_id')
      )
      .innerJoin('chat_messages as message', (join) =>
        join
          .onRef('message.id', '=', 'turn.user_message_id')
          .onRef('message.thread_id', '=', 'turn.thread_id')
      )
      .leftJoin('agent_session_pending_event as provenance', (join) =>
        join
          .onRef('provenance.tenant_id', '=', 'turn.tenant_id')
          .on('provenance.session_id', '=', input.sessionId)
          .on(
            'provenance.dedupe_key',
            '=',
            sql<string>`'chat:user_message:' || turn.thread_id::text || ':' || turn.user_message_id::text`
          )
      )
      .select([
        'message.message_params',
        'provenance.id as provenance_event_id',
        sql<string | null>`coalesce(provenance.event_payload ->> 'test_actor', (
              SELECT previous.tool_scope_snapshot_json ->> 'test_actor'
              FROM agent_session_run previous
              WHERE previous.tenant_id = turn.tenant_id AND previous.chat_turn_id = turn.id
                AND previous.tool_scope_snapshot_json ->> 'test_actor' IS NOT NULL
              ORDER BY previous.started_at LIMIT 1
            ))`.as('test_actor'),
      ])
      .where('turn.tenant_id', '=', scope.tenantId)
      .where('turn.id', '=', input.chatTurnId)
      .where('turn.thread_id', '=', input.threadId)
      // Initial queued turns may be unbound; claimRun below the run insert owns
      // admission. A different bound session must never supply this run's metadata.
      .where((eb) =>
        eb.or([
          eb('turn.agent_session_id', '=', input.sessionId),
          eb('turn.agent_session_id', 'is', null),
        ])
      )
      .where('message.role', '=', 'user')
      .executeTakeFirst()
  )
}

export function loopLifecycleLockBackgroundChatAdmission(
  scope: TenantScope,
  input: {
    sessionId: string
    threadId: string
    agentId: string
    loopVersion: string
    bootstrap?: { sessionVersion: number; updatedAt: Date }
  }
) {
  let query = tenantSelect(scope, 'agent_session')
    .select(['id', 'active_run_id'])
    .where('id', '=', input.sessionId)
    .where('session_type', '=', 'chat')
    .where('source_entity_type', '=', 'chat_thread')
    .where('source_entity_id', '=', input.threadId)
    .where('agent_id', '=', input.agentId)
    .where('agent_loop_version', '=', input.loopVersion)
  if (input.bootstrap)
    query = query
      .where('session_version', '=', input.bootstrap.sessionVersion)
      .where('updated_at', '=', input.bootstrap.updatedAt)
      .where('active_run_id', 'is', null)
  return query.forNoKeyUpdate().executeTakeFirst()
}

export function loopLifecycleClaimRunPointer(
  scope: TenantScope,
  sessionId: string,
  runId: string,
  now: Date,
  chatGuard?: { sessionVersion: number; updatedAt: Date }
) {
  let query = tenantUpdate(scope, 'agent_session')
    .set({ active_run_id: runId, lock_status: 'processing', updated_at: now })
    .where('id', '=', sessionId)
  if (chatGuard)
    query = query
      .where('active_run_id', 'is', null)
      .where('session_version', '=', chatGuard.sessionVersion)
      .where('updated_at', '=', chatGuard.updatedAt)
  return query.returning('id').executeTakeFirst()
}

export function loopLifecycleLockUnfinishedCommitRun(
  scope: TenantScope,
  sessionId: string,
  runId: string,
  owner: string,
  generation: number
) {
  return whereRunLeaseHeld(
    tenantSelect(scope, 'agent_session_run')
      .select('id')
      .where('session_id', '=', sessionId)
      .where('id', '=', runId)
      .where('finished_at', 'is', null),
    { owner, generation }
  )
    .forNoKeyUpdate()
    .executeTakeFirst()
}

export interface AgentRunGuardLease {
  owner: string
  generation: number
}

export async function writeAgentRunToolScopeForGuard(
  scope: TenantScope,
  input: {
    sessionId: string
    runId: string
    toolScopeHash: string
    toolScopeSnapshot: Record<string, unknown>
  },
  fence: AgentRunGuardLease | null
) {
  let query = tenantUpdate(scope, 'agent_session_run')
    .set({
      tool_scope_hash: input.toolScopeHash,
      tool_scope_snapshot_json: input.toolScopeSnapshot,
      updated_at: new Date(),
    })
    .where('session_id', '=', input.sessionId)
    .where('id', '=', input.runId)
    .where('finished_at', 'is', null)
  if (fence)
    query = query
      .where('lease_owner', '=', fence.owner)
      .where('lease_generation', '=', fence.generation)
      .where('lease_expires_at', '>', sql<Date>`statement_timestamp()`)
  return Boolean(await query.returning('id').executeTakeFirst())
}

export function writeAgentRunTerminalForGuard(
  scope: TenantScope,
  runId: string,
  patch: Updateable<Database['agent_session_run']>,
  fence: AgentRunGuardLease | null
) {
  let query = tenantUpdate(scope, 'agent_session_run')
    .set(patch)
    .where('id', '=', runId)
    .where('finished_at', 'is', null)
  if (fence)
    query = query
      .where('lease_owner', '=', fence.owner)
      .where('lease_generation', '=', fence.generation)
      .where('lease_expires_at', '>', sql<Date>`statement_timestamp()`)
  return query.returning('id').executeTakeFirst()
}

export function getAgentRunTerminalRefusalState(scope: TenantScope, runId: string) {
  return tenantSelect(scope, 'agent_session_run')
    .select([
      'finished_at',
      'lease_owner',
      'lease_generation',
      'lease_expires_at',
      sql<Date>`statement_timestamp()`.as('observed_at'),
    ])
    .where('id', '=', runId)
    .executeTakeFirst()
}

export function getAgentRunCancellationState(
  scope: TenantScope,
  runId: string,
  options: { sessionId?: string; includeLease: boolean; db?: Kysely<Database> | Transaction<Database> },
) {
  const { sessionId, includeLease } = options
  // A single read does not need a wrapping transaction: pass the caller's executor so one stop
  // check stays one statement instead of beginning and committing around it.
  const executor = options.db ?? scope.trx ?? resolveTenantConnection(scope.tenantId)
  return executor.selectFrom('agent_session_run')
    .select(['agent_session_run.decision_state_after', 'agent_session_run.stop_reason'])
    .where('agent_session_run.tenant_id', '=', scope.tenantId)
    .where('agent_session_run.id', '=', runId)
    .$if(sessionId !== undefined, query => query
      .leftJoin('agent_session as stop_session', join => join
        .on('stop_session.id', '=', sessionId!)
        .onRef('stop_session.tenant_id', '=', 'agent_session_run.tenant_id'))
      .select(['stop_session.status as session_status', 'stop_session.decision_state as session_decision_state']))
    .$if(includeLease, query => query.select([
      'agent_session_run.lease_owner',
      'agent_session_run.lease_generation',
      'agent_session_run.lease_expires_at',
    ]))
    .executeTakeFirst()
}

export function whereRunLeaseHeld<O>(
  query: SelectQueryBuilder<Database, 'agent_session_run', O>,
  fence: AgentRunGuardLease | null,
  at?: Date
): SelectQueryBuilder<Database, 'agent_session_run', O> {
  if (!fence) return query
  return query
    .where('lease_owner', '=', fence.owner)
    .where('lease_generation', '=', fence.generation)
    .where('lease_expires_at', '>', at ?? sql<Date>`statement_timestamp()`)
}

/** Per-tenant prefix; the caller merges tenant prefixes before applying its existing global budget. */
export function listDueSessionCandidatesPageForSessionService(
  scope: TenantScope,
  now: Date,
  loopVersion: string,
  page: AgentSessionPageInput = {}
) {
  const query = tenantSelect(scope, 'agent_session')
    .select(['id', 'tenant_id', 'updated_at'])
    .select(
      sql<string>`to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US')`.as(
        'ordering_token'
      )
    )
    .where('status', '=', 'active')
    .where('agent_loop_version', '=', loopVersion)
    .where((eb) => eb.or([eb('next_recheck_at', 'is', null), eb('next_recheck_at', '<=', now)]))
  return keysetPage({ query, key: ['updated_at', 'id'], ...page })
}

/** Page narrow IDs first, then hydrate only that page in a single tenant-scoped detail read. */
export async function listSessionRunDetailsPage(scope: TenantScope, sessionId: string, page: AgentSessionPageInput = {}) {
  const ids = await keysetPage({
    query: tenantSelect(scope, 'agent_session_run').select(['id', 'started_at']).where('session_id', '=', sessionId),
    key: [{ column: 'started_at', direction: 'desc' }, 'id'], after: page.after, size: page.size,
  })
  if (!ids.rows.length) return { rows: [], next: ids.next }
  const details = await tenantSelect(scope, 'agent_session_run')
    .select(agentSessionRunColumns.detail).where('session_id', '=', sessionId)
    .where('id', 'in', ids.rows.map(row => row.id)).execute()
  const byId = new Map(details.map(row => [row.id, row]))
  return { rows: ids.rows.map(row => { const detail = byId.get(row.id); if (!detail) throw new Error('AGENT_SESSION_PAGE_DETAIL_UNAVAILABLE'); return detail }), next: ids.next }
}

export async function listSessionStepDetailsPage(scope: TenantScope, sessionId: string, runId?: string, page: AgentSessionPageInput = {}) {
  let query = tenantSelect(scope, 'agent_session_step').select(['id', 'step_index']).where('session_id', '=', sessionId)
  if (runId) query = query.where('run_id', '=', runId)
  const ids = await keysetPage({ query, key: ['step_index', 'id'], after: page.after, size: page.size })
  if (!ids.rows.length) return { rows: [], next: ids.next }
  let detailQuery = tenantSelect(scope, 'agent_session_step').select(agentSessionStepColumns.detail)
    .where('session_id', '=', sessionId).where('id', 'in', ids.rows.map(row => row.id))
  if (runId) detailQuery = detailQuery.where('run_id', '=', runId)
  const byId = new Map((await detailQuery.execute()).map(row => [row.id, row]))
  return { rows: ids.rows.map(row => { const detail = byId.get(row.id); if (!detail) throw new Error('AGENT_SESSION_PAGE_DETAIL_UNAVAILABLE'); return detail }), next: ids.next }
}

export async function listOpenTaskSessionAsksPage(scope: TenantScope, taskId: string, page: AgentSessionPageInput = {}) {
  const db = scope.trx ?? resolveTenantConnection(scope.tenantId)
  const candidates = db.selectFrom('agent_session_ask as ask')
    .where('ask.tenant_id', '=', scope.tenantId)
    .innerJoin('agent_session as session', join => join.onRef('session.tenant_id', '=', 'ask.tenant_id').onRef('session.id', '=', 'ask.session_id'))
    .select('ask.id').where('ask.status', '=', 'open').where('session.session_type', '=', 'task')
    .where('session.source_entity_type', '=', 'task').where('session.source_entity_id', '=', taskId)
  const ids = await keysetPage({ query: db.selectFrom(candidates.as('candidate')).select('id'), key: 'id', after: page.after, size: page.size })
  if (!ids.rows.length) return { rows: [], next: ids.next }
  const rows = await tenantSelect(scope, 'agent_session_ask')
    .select(['id', 'session_id', 'tool_call_id', 'resume_payload', 'surface_ref'])
    .where('id', 'in', ids.rows.map(row => row.id)).orderBy('id').execute()
  const byId = new Map(rows.map(row => [row.id, row]))
  return { rows: ids.rows.map(row => {
    const detail = byId.get(row.id)
    if (!detail) throw new Error('AGENT_SESSION_PAGE_DETAIL_UNAVAILABLE')
    return detail
  }), next: ids.next }
}

export function lockTaskSessionRecoveryAsk(scope: TenantScope, askId: string) {
  const db = scope.trx ?? resolveTenantConnection(scope.tenantId)
  return db.selectFrom('agent_session_ask as ask').where('ask.tenant_id', '=', scope.tenantId)
    .innerJoin('agent_session as session', join => join.onRef('session.tenant_id', '=', 'ask.tenant_id').onRef('session.id', '=', 'ask.session_id'))
    .select(['ask.id', 'ask.session_id', 'ask.tool_call_id', 'ask.resume_payload', 'ask.surface_ref', 'ask.status',
      'session.source_entity_type', 'session.source_entity_id', 'session.agent_loop_version'])
    .where('ask.id', '=', askId).forUpdate('ask').forNoKeyUpdate('session').executeTakeFirst()
}

export async function listTriggerCandidateTasksPage(
  scope: TenantScope,
  input: { runnableVersionIds: readonly string[]; changedTasksOnly?: boolean; taskCursor?: string | null },
  cutoff: { configured: boolean; epochMs: number | null },
  exactTaskId?: string,
  page: AgentSessionPageInput = {},
) {
  const db = scope.trx ?? resolveTenantConnection(scope.tenantId)
  const runnableVersionIds = input.runnableVersionIds
  let query = db
    .selectFrom('task')
    .where('tenant_id', '=', scope.tenantId)
    .select([
      'id',
      'tenant_id',
      'assigned_agent_id',
      'agent_loop_version',
      'status',
      'control_state',
      'updated_at',
      'due_date',
    ])
    .where('deleted_at', 'is', null)
    .where('assigned_agent_id', 'is not', null)
    .where('agent_loop_version', 'in', runnableVersionIds)
    .where('status', 'not in', ['done', 'cancelled'])
    .where('control_state', '=', 'active')
    // Keeps the queue clean. The rule itself is the start guard in ai-employees/canonical/index.ts.
    .where(assignedToOwnEmployeeSql)
    .where(taskMayStartSql)

  if (cutoff.configured) {
    query = query.select(latestHumanTaskActivityExpression('task').as('latest_human_activity_at'))
  }

  if (input.changedTasksOnly) {
    // Existing trigger observations are the durable inbox for task creation/status/snapshot changes.
    // An enqueue is not a receipt: keep recovering a lost queue job until a matching run exists.
    query = query.where(sql<boolean>`NOT EXISTS (
      SELECT 1 FROM ai_employee_task_trigger observed
      WHERE observed.tenant_id = task.tenant_id AND observed.task_id = task.id
        AND observed.agent_id = task.assigned_agent_id
        AND observed.agent_loop_version = task.agent_loop_version
        AND observed.last_seen_task_updated_at = task.updated_at
        AND (observed.last_dispatch_reason IN (
          'self_update_ignored', 'self_review_comment_ignored', 'terminal_session_snapshot_unchanged'
        ) OR (observed.last_dispatched_at IS NOT NULL AND EXISTS (
          SELECT 1 FROM agent_session receipt
          JOIN agent_session_run run ON run.session_id = receipt.id AND run.tenant_id = receipt.tenant_id
          WHERE receipt.tenant_id = task.tenant_id AND receipt.session_type = 'task'
            AND receipt.source_entity_type = 'task' AND receipt.source_entity_id = task.id
            AND receipt.agent_id = task.assigned_agent_id
            AND receipt.agent_loop_version = task.agent_loop_version
            AND receipt.last_task_snapshot_at = task.updated_at AND receipt.status <> 'failed'
            AND run.started_at >= observed.last_dispatched_at
        )))
    )`)
    query = query.where(sql<boolean>`NOT EXISTS (
      SELECT 1 FROM agent_session waiting
      JOIN agent_session_wait wait ON wait.session_id = waiting.id AND wait.tenant_id = waiting.tenant_id
      WHERE waiting.tenant_id = task.tenant_id AND waiting.source_entity_type = 'task'
        AND waiting.source_entity_id = task.id AND waiting.agent_id = task.assigned_agent_id
        AND waiting.agent_loop_version = task.agent_loop_version AND wait.status = 'open'
    )`)
    // Excluded backlog remains available to the safety sweep and its explicit cutoff diagnostics.
    if (cutoff.configured) {
      query = cutoff.epochMs === null
        ? query.where(sql<boolean>`false`)
        : query.where(latestHumanTaskActivityExpression('task'), '>', new Date(cutoff.epochMs))
    }

  }
  if (input.taskCursor) {
    query = query.where('id', '>', input.taskCursor)
  }
  if (exactTaskId) query = query.where('id', '=', exactTaskId)


  // UTC text preserves PostgreSQL microseconds when merging the tenant pages in the caller.
  const priority = input.changedTasksOnly ? sql<string>`to_char(coalesce((
    SELECT max(observed.updated_at) FROM ai_employee_task_trigger observed
    WHERE observed.tenant_id = task.tenant_id AND observed.task_id = task.id
      AND observed.agent_id = task.assigned_agent_id
      AND observed.agent_loop_version = task.agent_loop_version
  ), task.updated_at) AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS.US')` : sql<string>`''`
  const candidates = query.select(priority.as('candidate_priority'))
  const outer = db.selectFrom(candidates.as('candidate')).select([
    'id', 'tenant_id', 'assigned_agent_id', 'agent_loop_version', 'status', 'control_state',
    'updated_at', 'due_date', 'candidate_priority',
  ]).$if(cutoff.configured, q => q.select(sql<Date | string | null>`candidate.latest_human_activity_at`.as('latest_human_activity_at')))
  return keysetPage({ query: outer, key: input.changedTasksOnly ? ['candidate_priority', 'id'] : ['id'], after: page.after, size: page.size })
}

export function writeLoopRunSnapshot(scope: TenantScope, runId: string,
  values: Pick<Updateable<Database['agent_session_run']>, 'tool_scope_snapshot_json' | 'tool_scope_hash' | 'updated_at'>,
  sessionId?: string) {
  let query = tenantUpdate(scope, 'agent_session_run').set(values).where('id', '=', runId)
  if (sessionId) query = query.where('session_id', '=', sessionId)
  return query.execute()
}

export function countLoopSessionRuns(scope: TenantScope, sessionId: string) {
  return tenantSelect(scope, 'agent_session_run').where('session_id', '=', sessionId)
    .select(({ fn }) => fn.countAll<string>().as('count')).executeTakeFirst()
}

export async function listLoopReadInventoryPage(scope: TenantScope, sessionId: string, runId: string,
  includeResults: boolean, page: AgentSessionPageInput = {}) {
  const ids = await keysetPage({ query: tenantSelect(scope, 'agent_session_step').select('id')
    .where('session_id', '=', sessionId).where('run_id', '=', runId).where('tool_key', '=', 'workspace_read'),
    key: 'id', after: page.after, size: page.size })
  if (!ids.rows.length) return { rows: [], next: ids.next }
  const rows = await tenantSelect(scope, 'agent_session_step')
    .select(['id', 'status', 'input_json', 'normalized_input_json', 'tool_call_id'])
    .where('session_id', '=', sessionId).where('run_id', '=', runId).where('id', 'in', ids.rows.map(row => row.id))
    .$if(includeResults, query => query.select('result_json')).execute()
  const byId = new Map(rows.map(row => [row.id, row]))
  return { rows: ids.rows.map(row => {
    const detail = byId.get(row.id)
    if (!detail) throw new Error('AGENT_SESSION_PAGE_DETAIL_UNAVAILABLE')
    return detail
  }), next: ids.next }
}

export function getReplayPromptRun(scope: TenantScope, sessionId: string, runId: string, turnId: string) {
  const db = scope.trx ?? resolveTenantConnection(scope.tenantId)
  return db.selectFrom('agent_session_run').where('tenant_id', '=', scope.tenantId).select(['id', 'tool_scope_snapshot_json']).where('session_id', '=', sessionId)
        .where('id', '=', runId).where('chat_turn_id', '=', turnId).executeTakeFirst()
}

export function chatQuickReplyEvidence(scope: TenantScope, threadId: string) { return sql<boolean>`EXISTS (SELECT 1 FROM agent_session_step AS step
      JOIN chat_turn AS turn ON turn.tenant_id = step.tenant_id AND turn.active_run_id = step.run_id
      WHERE step.tenant_id = ${scope.tenantId} AND turn.thread_id = ${threadId}
        AND turn.final_message_id = chat_messages.id AND step.result_status = 'success'
        AND step.tool_key = 'chat_message_create'
        AND step.result_json->>'fallback_reason' IN ('explicit_model_social_reply', 'explicit_model_lean_reply'))` }

export function getCompactionStepTurns(scope: TenantScope, sessionId: string, threadId: string, stepIds: readonly string[]) {
  const db = scope.trx ?? resolveTenantConnection(scope.tenantId)
  return db.selectFrom('agent_session_step as step').where('step.tenant_id', '=', scope.tenantId)
      .innerJoin('agent_session_run as run', join => join.onRef('run.tenant_id', '=', 'step.tenant_id')
        .onRef('run.session_id', '=', 'step.session_id').onRef('run.id', '=', 'step.run_id'))
      .innerJoin('chat_turn as turn', join => join.onRef('turn.tenant_id', '=', 'run.tenant_id')
        .onRef('turn.agent_session_id', '=', 'run.session_id').onRef('turn.id', '=', 'run.chat_turn_id'))
      .select(['step.id', 'step.run_id', 'turn.id as turn_id']).where('step.session_id', '=', sessionId)
      .where('turn.thread_id', '=', threadId).where('step.id', 'in', stepIds).execute()
}

export function getCompactionRunTurns(scope: TenantScope, sessionId: string, threadId: string, runIds: readonly string[]) {
  const db = scope.trx ?? resolveTenantConnection(scope.tenantId)
  return db.selectFrom('agent_session_run as run').where('run.tenant_id', '=', scope.tenantId)
      .innerJoin('chat_turn as turn', join => join.onRef('turn.tenant_id', '=', 'run.tenant_id')
        .onRef('turn.agent_session_id', '=', 'run.session_id').onRef('turn.id', '=', 'run.chat_turn_id'))
      .select(['run.id', 'turn.id as turn_id'])
      .where('run.session_id', '=', sessionId).where('turn.thread_id', '=', threadId)
      .where('run.id', 'in', runIds).execute()
}

export function getEvidenceStatusPinSteps(scope: TenantScope, sessionId: string, stepIds: readonly string[]) {
  const db = scope.trx ?? resolveTenantConnection(scope.tenantId)
  return db
    .selectFrom('agent_session_step as step').where('step.tenant_id', '=', scope.tenantId)
    .innerJoin('agent_session_run as session_run', (join) =>
      join
        .onRef('session_run.id', '=', 'step.run_id')
        .onRef('session_run.tenant_id', '=', 'step.tenant_id')
        .onRef('session_run.session_id', '=', 'step.session_id')
    )
    .select([
      'step.id',
      'step.tenant_id',
      'step.session_id',
      'step.run_id',
      'step.tool_call_id',
      'step.tool_key',
      'step.handler_kind',
      'step.input_json',
      'step.normalized_input_json',
      'step.result_json',
      'step.result_status',
      'step.status',
      'step.error_json',
    ])
    .where('step.session_id', '=', sessionId)
    .where('step.id', 'in', stepIds)
    .execute()
}

export function getChatContextSession(scope: TenantScope, sessionId: string) {
  const db = scope.trx ?? resolveTenantConnection(scope.tenantId)
  return db
        .selectFrom('agent_session as session').where('session.tenant_id', '=', scope.tenantId)
        .leftJoin('agent as agent', 'agent.id', 'session.agent_id')
        .select([
          'session.id',
          'session.tenant_id',
          'session.session_type',
          'session.source_entity_type',
          'session.source_entity_id',
          'session.agent_id',
          'session.agent_loop_version',
          'session.policy_id',
          'session.model_id',
          'session.status',
          'session.decision_state',
          'session.awaiting_input',
          'session.last_prompt_hash',
          'session.last_action_log_id',
          'session.next_recheck_at',
          'session.lock_status',
          'session.session_version',
          'session.active_run_id',
          'session.lock_acquired_at',
          'session.lock_expires_at',
          'session.last_task_snapshot_hash',
          'session.last_task_snapshot_at',
          'session.cumulative_prompt_tokens',
          'session.cumulative_completion_tokens',
          'session.compaction_generation',
          'session.last_compacted_at',
          'session.failure_fingerprint',
          'session.consecutive_failures',
          'session.last_forced_yield_reason',
          'session.active_tool_scope_hash',
          'session.focus_subtask_id',
          'session.focus_subtask_title',
          'session.created_at',
          'session.updated_at',
          'agent.name as agent_name',
          'agent.display_name as agent_display_name',
          'agent.role as agent_role',
          'agent.role_name as agent_role_name',
          'agent.avatar_url as agent_avatar_url',
        ])
        .where('session.id', '=', sessionId)
        .executeTakeFirst()
}

export function getReplayCoveredRunIds(scope: TenantScope, sessionId: string, runIds: readonly string[]) {
  const db = scope.trx ?? resolveTenantConnection(scope.tenantId)
  return db.selectFrom('agent_session_run').where('tenant_id', '=', scope.tenantId).select('id').where('session_id', '=', sessionId)
          .where(sql<boolean>`COALESCE(scope_kind, '') <> 'chat_memory_pass'`)
          .where('id', 'in', runIds).execute()
}

export function getReplayCoveredSteps(scope: TenantScope, sessionId: string, stepIds: readonly string[]) {
  const db = scope.trx ?? resolveTenantConnection(scope.tenantId)
  return db.selectFrom('agent_session_step as step').where('step.tenant_id', '=', scope.tenantId)
          .innerJoin('agent_session_run as context_run', (join) => join
            .onRef('context_run.id', '=', 'step.run_id')
            .onRef('context_run.tenant_id', '=', 'step.tenant_id')
            .onRef('context_run.session_id', '=', 'step.session_id'))
          .select(conversationStepColumns.map(column => `step.${column}` as const))
          .select(conversationStepResult('step').as('result_json')).where('step.session_id', '=', sessionId)
          .where(sql<boolean>`COALESCE(context_run.scope_kind, '') <> 'chat_memory_pass'`)
          .where('step.id', 'in', stepIds).execute()
}

/** Ids and tool keys of the covered steps; same scope and filters as `getReplayCoveredSteps`, no bodies. */
export function getReplayCoveredStepIndex(scope: TenantScope, sessionId: string, stepIds: readonly string[]) {
  const db = scope.trx ?? resolveTenantConnection(scope.tenantId)
  return db.selectFrom('agent_session_step as step').where('step.tenant_id', '=', scope.tenantId)
          .innerJoin('agent_session_run as context_run', (join) => join
            .onRef('context_run.id', '=', 'step.run_id')
            .onRef('context_run.tenant_id', '=', 'step.tenant_id')
            .onRef('context_run.session_id', '=', 'step.session_id'))
          .select(['step.id', 'step.tool_key']).where('step.session_id', '=', sessionId)
          .where(sql<boolean>`COALESCE(context_run.scope_kind, '') <> 'chat_memory_pass'`)
          .where('step.id', 'in', stepIds).execute()
}

// A legacy checkpoint ends at its timestamp. A history section covers its
// entire last millisecond, so the next range starts at an inclusive instant.
type ChatStepBoundary = Date | { atOrAfter: Date }

function chatContextStepsQuery(scope: TenantScope, sessionId: string, boundary?: ChatStepBoundary | null) {
  const db = scope.trx ?? resolveTenantConnection(scope.tenantId)
  let query = db
    .selectFrom('agent_session_step as step').where('step.tenant_id', '=', scope.tenantId)
    .innerJoin('agent_session_run as context_run', (join) => join
      .onRef('context_run.id', '=', 'step.run_id')
      .onRef('context_run.tenant_id', '=', 'step.tenant_id')
      .onRef('context_run.session_id', '=', 'step.session_id'))
    .select('context_run.chat_turn_id as context_turn_id')
    .where('step.session_id', '=', sessionId)
    .where(sql<boolean>`COALESCE(context_run.scope_kind, '') <> 'chat_memory_pass'`)
    .orderBy('step.created_at', 'asc')
    .orderBy('step.step_index', 'asc')

  if (boundary instanceof Date) {
    query = query.where('step.created_at', '>', boundary)
  } else if (boundary) {
    query = query.where('step.created_at', '>=', boundary.atOrAfter)
  }

  return query
}
export function listChatContextStepIndexPage(scope: TenantScope, sessionId: string, boundary?: ChatStepBoundary | null,
  page: AgentSessionPageInput & { createdBefore?: Date } = {}) {
  const db = scope.trx ?? resolveTenantConnection(scope.tenantId)
  const candidates = chatContextStepsQuery(scope, sessionId, boundary).clearOrderBy()
    .$if(!!page.createdBefore, query => query.where('step.created_at', '<', page.createdBefore!))
    .select(['step.id', 'step.run_id', 'step.created_at', 'step.step_index'])
  const query = db.selectFrom(candidates.as('candidate')).select(['id', 'run_id', 'created_at', 'step_index', 'context_turn_id'])
  return keysetPage({ query, key: ['created_at', 'step_index', 'id'], after: page.after, size: page.size })
}
export function getChatContextStepDetails(scope: TenantScope, sessionId: string, ids: readonly string[], boundary?: ChatStepBoundary | null) {
  return chatContextStepsQuery(scope, sessionId, boundary)
    .select(conversationStepColumns.map(column => `step.${column}` as const))
    .select(conversationStepResult('step').as('result_json')).where('step.id', 'in', ids).execute()
}

export async function listReplayReadProofsPage(scope: TenantScope, sessionId: string, callIds: readonly string[], tools: readonly string[], page: AgentSessionPageInput = {}) {
  const query = tenantSelect(scope, 'agent_session_step').where('session_id', '=', sessionId)
    .where('tool_call_id', 'in', callIds).where('tool_key', 'in', tools).where('result_status', '=', 'success')
  const ids = await keysetPage({ query: query.select('id'), key: 'id', after: page.after, size: page.size })
  if (!ids.rows.length) return { rows: [], next: ids.next }
  const rows = await query.select(['id', 'run_id', 'tenant_id', 'session_id', 'tool_key', 'tool_call_id', 'result_status',
    'normalized_input_json', 'input_json', 'created_at']).select(conversationStepResult('agent_session_step').as('result_json')).where('id', 'in', ids.rows.map(row => row.id)).execute()
  const byId = new Map(rows.map(row => [row.id, row]))
  return { rows: ids.rows.map(row => {
    const detail = byId.get(row.id)
    if (!detail) throw new Error('AGENT_SESSION_PAGE_DETAIL_UNAVAILABLE')
    return detail
  }), next: ids.next }
}

type ChatFileHistoryKey = { created_at_key: string; step_index: number; id: string }

export async function listChatFileHistoryPage(scope: TenantScope, threadId: string, page: AgentSessionPageInput & {
  afterKey?: ChatFileHistoryKey | null
  openStepIds?: ReadonlySet<string>
} = {}) {
  const db = scope.trx ?? resolveTenantConnection(scope.tenantId)
  let candidates = db.selectFrom('agent_session_step as step').where('step.tenant_id', '=', scope.tenantId)
    .innerJoin('agent_session as session', join => join.onRef('session.tenant_id', '=', 'step.tenant_id').onRef('session.id', '=', 'step.session_id'))
    .where('session.session_type', '=', 'chat').where('session.source_entity_type', '=', 'chat_thread')
    .where('session.source_entity_id', '=', threadId).where('step.tool_key', 'in', withLegacyToolNames(['workspace_read', 'connected_system_read']))
    .where('step.result_status', 'in', ['success', 'running'])
    .select(['step.id', 'step.created_at', 'step.step_index', 'step.result_status',
      sql<string>`to_char(step.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`.as('created_at_key')])
  if (page.afterKey) {
    const key = page.afterKey
    const newer = sql<boolean>`(step.created_at, step.step_index, step.id) >
      (${key.created_at_key}::timestamptz, ${key.step_index}::integer, ${key.id}::uuid)`
    // A running row can become successful without moving its creation key.
    candidates = candidates.where(page.openStepIds?.size
      ? sql<boolean>`(${newer} OR step.id = ANY(${[...page.openStepIds]}::uuid[]))`
      : newer)
  }
  const query = db.selectFrom(candidates.as('candidate')).selectAll()
  const ids = await keysetPage({ query, key: ['created_at', 'step_index', 'id'], after: page.after, size: page.size })
  const last = ids.rows.at(-1)
  const lastKey: ChatFileHistoryKey | null = last && !page.openStepIds?.has(last.id)
    ? { created_at_key: last.created_at_key, step_index: last.step_index, id: last.id } : null
  const openStepIds = ids.rows.filter(row => row.result_status === 'running').map(row => row.id)
  const successful = ids.rows.filter(row => row.result_status === 'success')
  if (!successful.length) return { rows: [], next: ids.next, lastKey, openStepIds }
  const result = await executeReadOnlyDatabaseQuery(db, sql<{ candidate_step_id: string; run_id: string; tool_key: string; domain: string | null; records: unknown; source_refs: unknown }>`
      -- Drive the lookup by this page's step IDs. Joining the whole session first
      -- rescanned the entire Proactive history for each page. Decode each approved
      -- tool envelope once, even when both provenance and records are needed.
      WITH page_steps AS MATERIALIZED (
        SELECT step.id, step.tenant_id, step.session_id, step.run_id, step.tool_key,
          COALESCE(step.normalized_input_json, step.input_json)->>'domain' AS domain,
          step.result_json
        FROM public.agent_session_step step
        WHERE step.tenant_id = ${scope.tenantId}::uuid
          AND step.id = ANY(${successful.map(row => row.id)}::uuid[])
          AND step.tool_key = ANY(${withLegacyToolNames(['workspace_read', 'connected_system_read'])}::text[])
          AND step.result_status = 'success'
      ), file_rows AS MATERIALIZED (
        SELECT step.id AS candidate_step_id, step.run_id, step.tool_key, step.domain,
          step.result_json->'tool_result' AS body, step.result_json AS original
        FROM page_steps step
        JOIN public.agent_session session ON session.id = step.session_id
          AND session.tenant_id = step.tenant_id
        WHERE session.session_type = 'chat' AND session.source_entity_type = 'chat_thread'
          AND session.source_entity_id = ${threadId}::uuid
      ), file_steps AS MATERIALIZED (
        SELECT candidate_step_id, run_id, tool_key, domain,
          CASE WHEN body IS NULL THEN original WHEN jsonb_typeof(body) = 'string'
            THEN (body #>> '{}')::jsonb ELSE body END AS envelope
        FROM file_rows
      )
      SELECT candidate_step_id, run_id, tool_key, domain, envelope->'result'->'provenance'->'source_refs' AS source_refs,
        (SELECT jsonb_agg(jsonb_build_object(
          'ref', record->>'ref', 'visibility_scope', record->'visibility'->>'scope',
          'attachments', (SELECT jsonb_agg(jsonb_build_object('asset_id', attachment->>'asset_id'))
            FROM jsonb_array_elements(CASE WHEN jsonb_typeof(record->'attachments') = 'array'
              THEN record->'attachments' ELSE '[]'::jsonb END) attachment)))
         FROM jsonb_array_elements(CASE WHEN jsonb_typeof(envelope->'result'->'records') = 'array'
           THEN envelope->'result'->'records' ELSE '[]'::jsonb END) record) AS records
      FROM file_steps
    `.compile(db), 'chat.files.history')
  const byId = new Map(result.rows.map(row => [row.candidate_step_id, row]))
  return { rows: successful.map(({ id, created_at_key, step_index }) => {
    const detail = byId.get(id)
    if (!detail) throw new Error('AGENT_SESSION_PAGE_DETAIL_UNAVAILABLE')
    const { candidate_step_id: _id, ...projection } = detail
    return { ...projection, id, created_at_key, step_index }
  }), next: ids.next, lastKey, openStepIds }
}

export function getLateCheckpointMessages(scope: TenantScope, input: {
  threadId: string; sessionId: string; messageIds: readonly string[]; runIds: readonly string[]; userId: string; before: Date;
}) {
  const db = scope.trx ?? resolveTenantConnection(scope.tenantId)
  return db.selectFrom('chat_messages as message')
            .innerJoin('chat_threads as thread', 'thread.id', 'message.thread_id').where('thread.tenant_id', '=', scope.tenantId)
            .innerJoin('chat_turn as source_turn', 'source_turn.id', 'message.chat_turn_id')
            .innerJoin('agent_session_run as source_run', 'source_run.id', 'message.agent_session_run_id')
            .innerJoin('chat_messages as source_human', 'source_human.id', 'source_turn.user_message_id')
            .select(['message.id', 'message.thread_id', 'message.role', 'message.content', 'message.reasoning_content', 'message.used_snippets', 'message.sources', 'message.semantic_type', 'message.message_key', 'message.message_params', 'message.superseded_by_message_id', 'message.agent_session_id', 'message.agent_session_run_id', 'message.chat_turn_id', 'message.ai_context_enabled', 'message.ai_context_toggled_at', 'message.ai_context_toggled_by', 'message.deleted_at', 'message.deleted_by', 'message.purge_at', 'message.deletion_reason', 'message.created_at'])
            .where('message.thread_id', '=', input.threadId)
            .where('message.id', 'in', input.messageIds).where('message.role', '=', 'assistant')
            .where('message.deleted_at', 'is', null).where('message.agent_session_id', '=', input.sessionId)
            .where('message.agent_session_run_id', 'in', input.runIds)
            .where('source_run.tenant_id', '=', scope.tenantId).where('source_run.session_id', '=', input.sessionId)
            .whereRef('source_run.chat_turn_id', '=', 'source_turn.id')
            .where('source_turn.tenant_id', '=', scope.tenantId).where('source_turn.thread_id', '=', input.threadId)
            .where('source_turn.agent_session_id', '=', input.sessionId)
            .where('source_turn.requested_by_user_id', '=', input.userId)
            .whereRef('source_turn.final_message_id', '=', 'message.id')
            .where('source_turn.cancel_requested_at', 'is', null).where('source_turn.status', '=', 'completed')
            .where('source_human.thread_id', '=', input.threadId).where('source_human.role', '=', 'user')
            .where('source_human.created_at', '<', input.before)
            .where('source_human.deleted_at', 'is', null).where('source_human.ai_context_enabled', '=', true)
            .execute()
}

export function lockAddressedCommandSession(scope: TenantScope, input: { sessionId: string }) {
  const db = scope.trx ?? resolveTenantConnection(scope.tenantId)
  return db
      .selectFrom('agent_session').where('tenant_id', '=', scope.tenantId)
      .select([
        'id',
        'source_entity_type',
        'source_entity_id',
        'agent_id',
        'status',
        'session_version',
      ])

      .where('id', '=', input.sessionId)
      .forNoKeyUpdate()
      .executeTakeFirst()
}

export function receiveAddressedCommandSessionVersion(scope: TenantScope, input: { sessionId: string, acceptedVersion: number, receivedAt: Date, expectedVersion: number }) {
  const db = scope.trx ?? resolveTenantConnection(scope.tenantId)
  return db
      .updateTable('agent_session').where('tenant_id', '=', scope.tenantId)
      .set({
        session_version: input.acceptedVersion,
        next_recheck_at: input.receivedAt,
        updated_at: input.receivedAt,
      })

      .where('id', '=', input.sessionId)
      .where('session_version', '=', input.expectedVersion)
      .executeTakeFirstOrThrow()
}

export function applyAddressedCommandSessionVersion(scope: TenantScope, input: { sessionId: string, acceptedVersion: number, receivedAt: Date, expectedVersion: number }) {
  const db = scope.trx ?? resolveTenantConnection(scope.tenantId)
  return db
    .updateTable('agent_session').where('tenant_id', '=', scope.tenantId)
    .set({ session_version: input.acceptedVersion, updated_at: input.receivedAt })

    .where('id', '=', input.sessionId)
    .where('session_version', '=', input.expectedVersion)
    .returning('id')
    .executeTakeFirst()
}

export function getLiveCommandRunLease(scope: TenantScope, input: { sessionId: string, runId: string, leaseFence: Parameters<typeof whereRunLeaseHeld>[1], now: Date | undefined }) {
  const db = scope.trx ?? resolveTenantConnection(scope.tenantId)
  return whereRunLeaseHeld(
    db
      .selectFrom('agent_session_run').where('tenant_id', '=', scope.tenantId)
      .select('id')

      .where('session_id', '=', input.sessionId)
      .where('id', '=', input.runId)
      .where('finished_at', 'is', null),
    input.leaseFence,
    input.now
  ).executeTakeFirst()
}

export function lockCommandRunInputSession(scope: TenantScope, input: { sessionId: string }) {
  const db = scope.trx ?? resolveTenantConnection(scope.tenantId)
  return db
      .selectFrom('agent_session').where('tenant_id', '=', scope.tenantId)
      .select(['id', 'status', 'active_run_id'])

      .where('id', '=', input.sessionId)
      .forNoKeyUpdate()
      .executeTakeFirst()
}

export function lockCommandRunInputLease(scope: TenantScope, input: { sessionId: string, runId: string, leaseFence: Parameters<typeof whereRunLeaseHeld>[1], now: Date }) {
  const db = scope.trx ?? resolveTenantConnection(scope.tenantId)
  return whereRunLeaseHeld(
      db
        .selectFrom('agent_session_run').where('tenant_id', '=', scope.tenantId)
        .select(['id', 'finished_at'])

        .where('session_id', '=', input.sessionId)
        .where('id', '=', input.runId),
      input.leaseFence,
      input.now
    )
      .forNoKeyUpdate()
      .executeTakeFirst()
}

export function getRedirectCommandActiveRun(scope: TenantScope, input: { sessionId: string, runId: string }) {
  const db = scope.trx ?? resolveTenantConnection(scope.tenantId)
  return db
          .selectFrom('agent_session_run').where('tenant_id', '=', scope.tenantId)
          .select(['id', 'finished_at'])

          .where('session_id', '=', input.sessionId)
          .where('id', '=', input.runId)
          .executeTakeFirst()
}

export function lockDeferredChatWorkingSession(scope: TenantScope, input: { sessionId: string, runId: string }) {
  const db = scope.trx ?? resolveTenantConnection(scope.tenantId)
  // Materialize the row lock before taking the sequence lock. Both remain held by the writer's
  // existing transaction, in the same session-then-advisory order as the event/outbox writer.
  return db.with(cte => cte('working_session').materialized(), qb => qb
    .selectFrom('agent_session_run as run').where('run.tenant_id', '=', scope.tenantId)
    .innerJoin('agent_session as session', join => join.onRef('session.id', '=', 'run.session_id')
      .onRef('session.tenant_id', '=', 'run.tenant_id'))
    .select(['session.id', 'session.source_entity_id'])
    .where('run.session_id', '=', input.sessionId).where('run.id', '=', input.runId)
    .where('session.session_type', '=', 'chat').where('session.source_entity_type', '=', 'chat_thread')
    .forKeyShare('session'))
    .selectFrom('working_session').select(['id', 'source_entity_id'])
    .select(sql<void>`pg_advisory_xact_lock(hashtextextended(
      'sara.runtime-event.sequence:' || id::text, 0))`.as('sequence_lock'))
    .executeTakeFirst()
}

export function lockWakeTerminalSession(scope: TenantScope, input: { sessionId: string }) {
  const db = scope.trx ?? resolveTenantConnection(scope.tenantId)
  return db
    .selectFrom('agent_session').where('tenant_id', '=', scope.tenantId)
    .select(['id', 'active_run_id', 'source_entity_type', 'source_entity_id'])

    .where('id', '=', input.sessionId)
    .forNoKeyUpdate()
    .executeTakeFirst()
}

export function lockWakeTerminalRun(scope: TenantScope, input: { sessionId: string, runId: string }) {
  const db = scope.trx ?? resolveTenantConnection(scope.tenantId)
  return db
    .selectFrom('agent_session_run').where('tenant_id', '=', scope.tenantId)
    .select(['finished_at'])

    .where('session_id', '=', input.sessionId)
    .where('id', '=', input.runId)
    .forNoKeyUpdate()
    .executeTakeFirst()
}

export function getWakeSessionIdentity(scope: TenantScope, input: { sessionId: string }) {
  const db = scope.trx ?? resolveTenantConnection(scope.tenantId)
  return db
      .selectFrom('agent_session').where('tenant_id', '=', scope.tenantId)
      .select([
        'id',
        'session_type',
        'source_entity_type',
        'source_entity_id',
        'agent_id',
        'agent_loop_version',
      ])

      .where('id', '=', input.sessionId)
      .executeTakeFirst()
}

export function lockWakeBoundarySession(scope: TenantScope, input: { sessionId: string }) {
  const db = scope.trx ?? resolveTenantConnection(scope.tenantId)
  return db
      .selectFrom('agent_session').where('tenant_id', '=', scope.tenantId)
      .select([
        'id',
        'status',
        'active_run_id',
        'session_type',
        'source_entity_type',
        'source_entity_id',
        'agent_id',
        'agent_loop_version',
        'next_recheck_at',
        'updated_at',
      ])

      .where('id', '=', input.sessionId)
      .forNoKeyUpdate()
      .executeTakeFirst()
}

export function lockWakeBoundaryRunLease(scope: TenantScope, input: { sessionId: string, runId: string, leaseFence: Parameters<typeof whereRunLeaseHeld>[1], now: Date }) {
  const db = scope.trx ?? resolveTenantConnection(scope.tenantId)
  return whereRunLeaseHeld(
      db
        .selectFrom('agent_session_run').where('tenant_id', '=', scope.tenantId)
        .select(['id', 'finished_at', 'chat_turn_id'])

        .where('session_id', '=', input.sessionId)
        .where('id', '=', input.runId),
      input.leaseFence,
      input.now
    )
      .forNoKeyUpdate()
      .executeTakeFirst()
}

export function advanceWakeBoundarySchedule(scope: TenantScope, input: { sessionId: string, runId: string, nextRecheckAt: Date | null, now: Date, previousUpdatedAt: Date }) {
  const db = scope.trx ?? resolveTenantConnection(scope.tenantId)
  return db
            .updateTable('agent_session').where('tenant_id', '=', scope.tenantId)
            .set({
              next_recheck_at: input.nextRecheckAt,
              updated_at: new Date(
                Math.max(input.now.getTime(), input.previousUpdatedAt.getTime() + 1)
              ),
            })

            .where('id', '=', input.sessionId)
            .where('active_run_id', '=', input.runId)
            .returning('id')
            .executeTakeFirst()
}

export function lockWakeAcknowledgementSession(scope: TenantScope, input: { sessionId: string }) {
  const db = scope.trx ?? resolveTenantConnection(scope.tenantId)
  return db
      .selectFrom('agent_session').where('tenant_id', '=', scope.tenantId)
      .select([
        'id',
        'tenant_id',
        'status',
        'source_entity_type',
        'source_entity_id',
        'active_run_id',
        'next_recheck_at',
      ])

      .where('id', '=', input.sessionId)
      .forNoKeyUpdate()
      .executeTakeFirst()
}

export function lockWakeAcknowledgementRun(scope: TenantScope, input: { sessionId: string, runId: string }) {
  const db = scope.trx ?? resolveTenantConnection(scope.tenantId)
  return db
      .selectFrom('agent_session_run').where('tenant_id', '=', scope.tenantId)
      .select(['id', 'finished_at'])

      .where('session_id', '=', input.sessionId)
      .where('id', '=', input.runId)
      .forNoKeyUpdate()
      .executeTakeFirst()
}

export function getLatestWakeSessionRun(scope: TenantScope, input: { sessionId: string }) {
  const db = scope.trx ?? resolveTenantConnection(scope.tenantId)
  return db
          .selectFrom('agent_session_run').where('tenant_id', '=', scope.tenantId)
          .select('id')

          .where('session_id', '=', input.sessionId)
          .orderBy('started_at', 'desc')
          .orderBy('created_at', 'desc')
          .orderBy('id', 'desc')
          .executeTakeFirst()
}

export function resumeWaitRequestSession(scope: TenantScope, input: { sessionId: string, now: Date, expectedVersion: number }) {
  const db = scope.trx ?? resolveTenantConnection(scope.tenantId)
  return db
    .updateTable('agent_session').where('tenant_id', '=', scope.tenantId)
    .set({
      status: 'active',
      awaiting_input: false,
      lock_status: 'idle',
      next_recheck_at: sql<Date>`least(coalesce(next_recheck_at, ${input.now}), ${input.now})`,
      updated_at: input.now,
    })
    .where('id', '=', input.sessionId)

    .where('session_version', '=', input.expectedVersion)
    .where('status', 'not in', ['done', 'completed', 'cancelled', 'failed', 'paused', 'escalated'])
    .returning('id')
    .executeTakeFirst()
}

export function getWaitRequestSessionVersion(scope: TenantScope, input: { sessionId: string }) {
  const db = scope.trx ?? resolveTenantConnection(scope.tenantId)
  return db
      .selectFrom('agent_session').where('tenant_id', '=', scope.tenantId)
      .select(['id', 'session_version'])
      .where('id', '=', input.sessionId)

      .executeTakeFirst()
}

export function getWaitDiagnosisSessionVersion(scope: TenantScope, input: { sessionId: string }) {
  const db = scope.trx ?? resolveTenantConnection(scope.tenantId)
  return db
      .selectFrom('agent_session').where('tenant_id', '=', scope.tenantId)
      .select('session_version')
      .where('id', '=', input.sessionId)
      .executeTakeFirst()
}

export function lockWaitSiblingSessionVersion(scope: TenantScope, input: { sessionId: string }) {
  const db = scope.trx ?? resolveTenantConnection(scope.tenantId)
  return db
      .selectFrom('agent_session').where('tenant_id', '=', scope.tenantId)
      .select('session_version')

      .where('id', '=', input.sessionId)
      .forNoKeyUpdate()
      .executeTakeFirst()
}

export function lockRuntimeEventSession(scope: TenantScope, input: { sessionId: string }) {
  const db = scope.trx ?? resolveTenantConnection(scope.tenantId)
  return db
    .selectFrom('agent_session').where('tenant_id', '=', scope.tenantId)
    .select(['id', 'status', 'session_type', 'source_entity_type', 'lock_status', 'next_recheck_at'])
    .where('id', '=', input.sessionId)

    .forKeyShare()
    .executeTakeFirst()
}

export function advancePromptCompactionGeneration(scope: TenantScope, input: { sessionId: string, generation: number, expectedGeneration: number, createdAt: Date }) {
  const db = scope.trx ?? resolveTenantConnection(scope.tenantId)
  return db
      .updateTable('agent_session').where('tenant_id', '=', scope.tenantId)
      .set({
        compaction_generation: input.generation,
        last_compacted_at: input.createdAt,
        updated_at: input.createdAt,
      })
      .where('id', '=', input.sessionId)

      .where('compaction_generation', '=', input.expectedGeneration)
      .returning('id')
      .executeTakeFirst()
}

export function getOpenChatReadContinuationRun(scope: TenantScope, input: { sessionId: string, turnId: string, sourceMessageId: string, excludedRunId: string }) {
  const db = scope.trx ?? resolveTenantConnection(scope.tenantId)
  return db.selectFrom('agent_session_run').where('tenant_id', '=', scope.tenantId)
    .select('tool_scope_snapshot_json')
    .where('session_id', '=', input.sessionId)
    .where('run_type', '=', 'chat').where('chat_turn_id', '=', input.turnId)
    .where('id', '!=', input.excludedRunId)
    .where(sql<string>`tool_scope_snapshot_json -> 'open_chat_read_continuations' -> 'anchor' ->> 'turn_id'`, '=', input.turnId)
    .where(sql<string>`tool_scope_snapshot_json -> 'open_chat_read_continuations' -> 'anchor' ->> 'source_message_id'`, '=', input.sourceMessageId)
    .orderBy('started_at', 'desc').orderBy('id', 'desc').executeTakeFirst()
}

export function getWorkingSummaryLeafStep(scope: TenantScope, input: { sessionId: string, runId: string, toolCallId: string, toolKey: string }) {
  const db = scope.trx ?? resolveTenantConnection(scope.tenantId)
  return db.selectFrom('agent_session_step').where('tenant_id', '=', scope.tenantId).select(['id', 'run_id', 'result_json', 'normalized_input_json', 'input_json', 'created_at'])
    .where('session_id', '=', input.sessionId).where('run_id', '=', input.runId)
    .where('tool_call_id', '=', input.toolCallId).where('tool_key', '=', input.toolKey).where('result_status', '=', 'success').executeTakeFirst()
}

export function getWorkingSummaryStepRevisions(scope: TenantScope, input: { sessionId: string, stepIds: string[] }) {
  const db = scope.trx ?? resolveTenantConnection(scope.tenantId)
  return db.selectFrom('agent_session_step').where('tenant_id', '=', scope.tenantId)
    .select(['id', 'run_id', 'tool_key', 'tool_call_id', sql<string>`xmin::text || ':' || ctid::text`.as('read_summary_step_revision')])
    .where('session_id', '=', input.sessionId).where('id', 'in', input.stepIds)
    .where('result_status', '=', 'success').execute()
}

export function getWorkingSummaryColdSteps(scope: TenantScope, input: { sessionId: string, stepIds: string[] }) {
  const db = scope.trx ?? resolveTenantConnection(scope.tenantId)
  return db.selectFrom('agent_session_step').where('tenant_id', '=', scope.tenantId)
    .select(['id', 'result_json', 'run_id', 'tool_key', 'tool_call_id', 'normalized_input_json', 'input_json', sql<string>`xmin::text || ':' || ctid::text`.as('read_summary_step_revision')])
    .where('session_id', '=', input.sessionId).where('id', 'in', input.stepIds)
    .where('result_status', '=', 'success').execute()
}

export function getWorkingSummaryProofStep(scope: TenantScope, input: { sessionId: string, stepId: string }) {
  const db = scope.trx ?? resolveTenantConnection(scope.tenantId)
  return db.selectFrom('agent_session_step').where('tenant_id', '=', scope.tenantId).select(['result_json', 'run_id', 'tool_key', 'tool_call_id', 'normalized_input_json', 'input_json'])
      .where('session_id', '=', input.sessionId).where('id', '=', input.stepId)
      .where('result_status', '=', 'success').executeTakeFirst()
}

export function lockBookkeepingChatSession(scope: TenantScope, input: { sessionId: string }) {
  const db = scope.trx ?? resolveTenantConnection(scope.tenantId)
  return db.with(cte => cte('bookkeeping_session').materialized(), qb => qb
    .selectFrom('agent_session').where('tenant_id', '=', scope.tenantId).select(['id', 'source_entity_id'])
    .where('id', '=', input.sessionId)
    .where('session_type', '=', 'chat').where('source_entity_type', '=', 'chat_thread')
    .forKeyShare())
    .selectFrom('bookkeeping_session').select(['id', 'source_entity_id'])
    .select(sql<void>`pg_advisory_xact_lock(hashtextextended(
      'sara.runtime-event.sequence:' || id::text, 0))`.as('sequence_lock'))
    .executeTakeFirst()
}

export function getBookkeepingChatRun(scope: TenantScope, input: { sessionId: string, runId: string }) {
  const db = scope.trx ?? resolveTenantConnection(scope.tenantId)
  return db.selectFrom('agent_session_run').where('tenant_id', '=', scope.tenantId).select('id')
      .where('session_id', '=', input.sessionId)
      .where('id', '=', input.runId).executeTakeFirst()
}

export function getRuntimeDualWriteSourceSession(scope: TenantScope, input: { sessionId: string }) {
  const db = scope.trx ?? resolveTenantConnection(scope.tenantId)
  return db
      .selectFrom('agent_session').where('tenant_id', '=', scope.tenantId)
      .select(['source_entity_type', 'source_entity_id'])

      .where('id', '=', input.sessionId)
      .executeTakeFirst()
      .then((row) => row ?? null)
}

export function incrementCanonicalDispatchCounters(scope: TenantScope, input: { runId: string, stepId: string, rejected: number, repaired: number }) {
  const db = scope.trx ?? resolveTenantConnection(scope.tenantId)
  return db.updateTable('agent_session_run').where('tenant_id', '=', scope.tenantId).set({
    // Historical NULL stays unknown; a newly created run has the migration's 0/0 defaults.
    rejected_steps: sql<number>`rejected_steps + ${input.rejected}`,
    repaired_calls: sql<number>`repaired_calls + case when exists (
      select 1 from agent_session_step step where step.tenant_id = ${scope.tenantId}
        and step.id = ${input.stepId} and step.run_id = ${input.runId}
        and step.checkpoint_json->>'canonical_dispatch_repaired_call' = 'true'
    ) then 0 else ${input.repaired} end`,
  }).where('id', '=', input.runId).execute()
}

export function lockRedirectTaskCommandSession(scope: TenantScope, input: { taskId: string; commentId: string; text: string; excludedSessionIds?: readonly string[] }) {
  const db = scope.trx ?? resolveTenantConnection(scope.tenantId)
  let query = db
      .selectFrom('agent_session as session').where('session.tenant_id', '=', scope.tenantId)
      .innerJoin('task as task', (join) =>
        join
          .onRef('task.id', '=', 'session.source_entity_id')
          .onRef('task.tenant_id', '=', 'session.tenant_id')
          .onRef('task.assigned_agent_id', '=', 'session.agent_id')
      )
      .innerJoin('task_comment as comment', (join) =>
        join
          .onRef('comment.task_id', '=', 'task.id')
          .onRef('comment.tenant_id', '=', 'task.tenant_id')
      )
      .select([
        'session.id',
        'session.session_type',
        'session.source_entity_type',
        'session.agent_loop_version',
        'session.status',
        'session.active_run_id',
        sql<string | null>`(
          SELECT author.user_id::text
          FROM public.user_profiles AS author
          WHERE author.id = comment.author_user_profile_id
            AND author.tenant_id = comment.tenant_id
          LIMIT 1
        )`.as('author_user_id'),
      ])

      .where('task.id', '=', input.taskId)
      .where('comment.id', '=', input.commentId)
      .where('comment.body', '=', input.text)
      .where('comment.author_user_profile_id', 'is not', null)
      .where('comment.deleted_at', 'is', null)
      .where('session.agent_loop_version', '=', 'canonical')
      .orderBy('session.updated_at', 'desc')
  if (input.excludedSessionIds?.length) query = query.where('session.id', 'not in', [...input.excludedSessionIds])
  return query.forNoKeyUpdate('session').forUpdate(['task', 'comment']).executeTakeFirst()
}

export function acknowledgeWakeSessionSchedule(scope: TenantScope, input: {
  sessionId: string; nextRecheckAt: Date | null; acknowledgedAt: Date; activeRunId: string | null
}) {
  let query = tenantUpdate(scope, 'agent_session')
    .set({ next_recheck_at: input.nextRecheckAt, updated_at: input.acknowledgedAt })
    .where('id', '=', input.sessionId)
  query = input.activeRunId === null
    ? query.where('active_run_id', 'is', null) : query.where('active_run_id', '=', input.activeRunId)
  return query.execute()
}

export function waitSessionVersionPredicate(tenantId: string) {
  return sql<number>`(SELECT session.session_version FROM agent_session session
    WHERE session.tenant_id = ${tenantId}::uuid AND session.id = agent_session_wait.session_id)`
}

export function endedWaitSessionPredicate(tenantId: string) {
  return sql<boolean>`EXISTS (SELECT 1 FROM agent_session session
    LEFT JOIN task ON session.source_entity_type = 'task' AND task.id = session.source_entity_id
      AND task.tenant_id = session.tenant_id
    WHERE session.tenant_id = ${tenantId}::uuid AND session.id = agent_session_wait.session_id
      AND (session.status IN ('cancelled', 'failed', 'completed', 'abandoned') OR task.deleted_at IS NOT NULL))`
}

interface CompactionStepSelector {
  stepIds: string[]
  calls?: Array<{ runId: string; callId: string }>
}

type HandleSelection = CompactionStepSelector & { sessionId: string; threadId: string; userId: string }
type OriginalSelection = CompactionStepSelector & {
  sessionId: string; userId: string; sourceEntityType: 'chat_thread' | 'task'; conversationId: string
  runIds: string[]; messageIds: string[]
  includeTurnSteps?: boolean
}

function compactionStepSelector(input: CompactionStepSelector) {
  const byId = sql<boolean>`step.id = ANY(${input.stepIds}::uuid[])`
  if (!input.calls?.length) return byId
  const byCall = sql<boolean>`(step.run_id, step.tool_call_id) IN (
    SELECT run_id, call_id FROM unnest(${input.calls.map(call => call.runId)}::uuid[],
      ${input.calls.map(call => call.callId)}::text[]) AS wanted(run_id, call_id)
  )`
  return input.stepIds.length ? sql<boolean>`(${byId} OR ${byCall})` : byCall
}

function compactionHandleSteps(scope: TenantScope, input: HandleSelection) {
  return brokerRecoverableStepQuery(scope, input)
    .innerJoin('chat_threads as thread', join => join.onRef('thread.id', '=', 'source_session.source_entity_id')
      .onRef('thread.tenant_id', '=', 'step.tenant_id'))
    .where('thread.owner_user_id', '=', input.userId)
    .select(['step.id', 'step.run_id', 'step.tool_call_id', 'step.tool_key', 'step.result_status'])
    .select(conversationStepResult('step').as('result_json'))
    .execute()
}

/** Bind only the requested positions to their actual session. A turn without tools still has a row.
 * Unlike a public handle this selection belongs to a server-held original range. It grants no
 * disclosure by itself: all dependent sources are checked together before any position is shown. */
/** `held`: row versions whose two bodies the caller still has. Such a row says only its version and state. */
export function compactionOriginalQuery(scope: TenantScope, input: OriginalSelection, history = false, held: readonly string[] = []) {
  const db = scope.trx ?? resolveTenantConnection(scope.tenantId)
  const chat = input.sourceEntityType === 'chat_thread'
  const selected = db.selectFrom('agent_session as s')
    .innerJoin('agent_session_run as r', join => join.onRef('r.tenant_id', '=', 's.tenant_id').onRef('r.session_id', '=', 's.id'))
    .leftJoin('agent_session_step as step', join => join.onRef('step.tenant_id', '=', 's.tenant_id')
      .onRef('step.session_id', '=', 's.id').onRef('step.run_id', '=', 'r.id')
      .on(history ? sql<boolean>`(step.tool_key <> 'chat_message_create' OR step.result_status <> 'success')` :
        input.includeTurnSteps ? sql<boolean>`true` : compactionStepSelector(input))
      .on(sql<boolean>`((step.status = 'completed' AND step.result_status = 'success')
        OR (step.status = 'failed' AND step.result_status = 'error'))`))
    .where('s.tenant_id', '=', scope.tenantId).where('s.id', '=', input.sessionId)
    .where('s.session_type', '=', chat ? 'chat' : 'task').where('s.source_entity_type', '=', input.sourceEntityType)
    .where('s.source_entity_id', '=', input.conversationId).where(agentSessionVisibilityPredicate('s', input.userId))
    .where(history ? sql<boolean>`r.chat_turn_id IN (SELECT turn.id FROM chat_turn turn
      JOIN history ON history.id = turn.user_message_id AND history.role = 'user' AND history.open
      WHERE turn.tenant_id = s.tenant_id AND turn.agent_session_id = s.id AND turn.thread_id = s.source_entity_id)`
      : sql<boolean>`(r.id = ANY(${input.runIds}::uuid[]) OR r.id IN (
        SELECT run_id FROM agent_session_step WHERE session_id = s.id AND tenant_id = s.tenant_id
          AND id = ANY(${input.stepIds}::uuid[]))
        ${chat && input.messageIds.length ? sql`OR r.chat_turn_id IN (SELECT turn.id FROM chat_turn turn
          WHERE turn.tenant_id = s.tenant_id AND turn.agent_session_id = s.id AND turn.thread_id = s.source_entity_id
            AND (turn.user_message_id = ANY(${input.messageIds}::uuid[]) OR turn.final_message_id = ANY(${input.messageIds}::uuid[])))` : sql``})`)
    .$if(!history, query => query.select('step.step_index'))
    .select(['step.created_at', 'step.completed_at',
      sql<boolean>`r.run_type = 'system' AND r.scope_kind = 'chat_memory_pass'`.as('memory_pass')])
    .orderBy('step.created_at').orderBy('step.step_index').orderBy('step.id')
    .select(['r.id as run_id', 'step.id', 'step.tool_call_id', 'step.tool_key', 'step.result_status'])
    // Every update of a row gives it a new xmin, so the same version has the same bodies.
    .select(sql<string>`step.id::text || ':' || step.xmin::text`.as('version'))
    .select(sql<Record<string, any> | null>`CASE WHEN step.id::text || ':' || step.xmin::text = ANY(${held}::text[])
      THEN NULL ELSE step.input_json END`.as('input_json'))
    .select(sql<Record<string, unknown> | null>`CASE WHEN step.id::text || ':' || step.xmin::text = ANY(${held}::text[])
      THEN NULL ELSE ${conversationStepResult('step')} END`.as('result_json'))
  if (!chat) return selected.innerJoin('task as t', join => join.onRef('t.tenant_id', '=', 's.tenant_id')
    .onRef('t.id', '=', 's.source_entity_id')).where('t.deleted_at', 'is', null)
    .where(workspaceObjectAiVisibility('task', 't', input.userId))
    .select([sql<null>`NULL`.as('question'), sql<null>`NULL`.as('answer'), sql<boolean>`false`.as('event'),
      sql<boolean>`true`.as('question_open'), sql<boolean>`true`.as('active'), sql<boolean>`true`.as('private'), sql<boolean>`false`.as('stopped')])

  return selected.innerJoin('chat_threads as h', join => join.onRef('h.tenant_id', '=', 's.tenant_id')
    .onRef('h.id', '=', 's.source_entity_id')).where('h.owner_user_id', '=', input.userId)
    .innerJoin('chat_turn as t', join => join.onRef('t.tenant_id', '=', 's.tenant_id').onRef('t.thread_id', '=', 'h.id')
      .onRef('t.agent_session_id', '=', 's.id').onRef('t.id', '=', 'r.chat_turn_id'))
    .where('t.requested_by_user_id', '=', input.userId)
    .innerJoin('chat_messages as q', join => join.onRef('q.id', '=', 't.user_message_id').onRef('q.thread_id', '=', 'h.id'))
    .where(sql<boolean>`((q.role = 'user' AND (q.message_params #>> '{sender,user_id}' IS NULL OR
      q.message_params #>> '{sender,user_id}' = t.requested_by_user_id::text))
      ${history ? sql`` : sql`OR ${lifecycleProactiveWakeSourcePredicate('t', 'q')} OR ${admittedPlannerQuestionTurn(db, 't')}`})`)
    .where(sql<boolean>`NOT EXISTS (SELECT FROM object_ref withheld WHERE withheld.tenant_id = s.tenant_id
      AND ((withheld.object_type = 'chat_thread' AND withheld.object_id = h.id)
        OR (withheld.object_type = 'chat_turn' AND withheld.object_id = t.id)
        OR (withheld.object_type = 'chat_run' AND withheld.object_id = r.id))
      AND ${withheldChatSource(input.userId)})`)
    .select(['q.id as question', 't.final_message_id as answer', sql<boolean>`q.role = 'system'`.as('event'),
      sql<boolean>`h.visibility = 'private'`.as('private'),
      sql<boolean>`q.ai_context_enabled IS TRUE AND q.deleted_at IS NULL AND q.superseded_by_message_id IS NULL
        AND NOT EXISTS (SELECT FROM object_ref withheld WHERE withheld.tenant_id = s.tenant_id
          AND withheld.object_type = 'chat_message' AND withheld.object_id = q.id AND ${withheldChatSource(input.userId)})`.as('question_open'),
      // Stopping an answer withdraws nothing. Its reads keep the ordinary source check and say that the answer was stopped.
      sql<boolean>`t.status = 'cancelled' OR t.cancel_requested_at IS NOT NULL`.as('stopped'),
      // A turn that ended with a line of the system, as a stopped one does, has no answer that could be closed.
      sql<boolean>`(t.final_message_id IS NULL OR EXISTS (
        SELECT FROM chat_messages a WHERE a.id = t.final_message_id AND a.thread_id = t.thread_id AND a.chat_turn_id = t.id
          AND (a.role = 'system' OR a.role = 'assistant' AND a.ai_context_enabled AND a.deleted_at IS NULL AND a.superseded_by_message_id IS NULL
          AND NOT EXISTS (SELECT FROM object_ref withheld WHERE withheld.tenant_id = s.tenant_id
            AND withheld.object_type = 'chat_message' AND withheld.object_id = a.id AND ${withheldChatSource(input.userId)}))))`.as('active')])
}

function compactionOriginalSteps(scope: TenantScope, input: OriginalSelection) {
  return compactionOriginalQuery(scope, input).execute()
}

export function getCompactionLookupStepDetails(scope: TenantScope, input: HandleSelection): ReturnType<typeof compactionHandleSteps>
export function getCompactionLookupStepDetails(scope: TenantScope, input: OriginalSelection): ReturnType<typeof compactionOriginalSteps>
export function getCompactionLookupStepDetails(scope: TenantScope, input: HandleSelection | OriginalSelection) {
  return 'sourceEntityType' in input ? compactionOriginalSteps(scope, input) : compactionHandleSteps(scope, input)
}

export function listDeferredWorkingStepsPage(scope: TenantScope, input: {
  sessionId: string; runId: string; stepIndexes: number[]; after?: string | null
}) {
  const query = tenantSelect(scope, 'agent_session_step')
    .select(['id', 'step_index', 'tool_key', 'created_at'])
    .where('session_id', '=', input.sessionId).where('run_id', '=', input.runId)
    .where('step_index', 'in', input.stepIndexes)
  return keysetPage({ query, key: [{column:'created_at', direction:'desc'}, {column:'id', direction:'desc'}], after: input.after })
}

export async function listCalendarCoverageStepsPage(scope: TenantScope, input: {
  sessionId: string; runId: string; after?: string | null
}) {
  const candidates = tenantSelect(scope, 'agent_session_step').select('id')
    .where('session_id', '=', input.sessionId).where('run_id', '=', input.runId)
    .where('tool_key', '=', 'workspace_read').where('result_status', 'in', ['success', 'error'])
  const page = await keysetPage({ query: candidates, key: 'id', after: input.after })
  if (!page.rows.length) return { rows: [], next: page.next }
  const details = await tenantSelect(scope, 'agent_session_step').select(agentSessionStepColumns.detail)
    .where('session_id', '=', input.sessionId).where('run_id', '=', input.runId)
    .where('id', 'in', page.rows.map(row => row.id)).execute()
  const byId = new Map(details.map(row => [row.id, row]))
  return { rows: page.rows.map(row => {
    const detail = byId.get(row.id)
    if (!detail) throw new Error('AGENT_SESSION_PAGE_DETAIL_MISSING')
    return detail
  }), next: page.next }
}

export function getCalendarCoverageSourceAuthorization(scope: TenantScope, input: {sourceRunId: string; actorUserId: string; threadId: string; sessionId: string; sourceTurnId: string; sourceMessageId: string}) {
  const db = scope.trx ?? resolveTenantConnection(scope.tenantId)
  return sql<{ next_turn_id: string | null }>`
    SELECT (SELECT next_turn.id FROM public.chat_turn next_turn
      WHERE next_turn.tenant_id = source.tenant_id AND next_turn.thread_id = source.thread_id
        AND (next_turn.created_at, next_turn.id) > (source.created_at, source.id)
      ORDER BY next_turn.created_at, next_turn.id LIMIT 1) AS next_turn_id
    FROM public.chat_turn source
    JOIN public.chat_threads thread ON thread.id = source.thread_id AND thread.tenant_id = source.tenant_id
    JOIN public.agent_session_run source_run ON source_run.id = ${input.sourceRunId}::uuid
      AND source_run.tenant_id = source.tenant_id AND source_run.session_id = source.agent_session_id
      AND source_run.chat_turn_id = source.id AND source_run.finished_at IS NOT NULL
    JOIN public.user_roles actor ON actor.tenant_id = source.tenant_id AND actor.user_id = ${input.actorUserId}::uuid
      AND actor.role IN ('admin', 'user')
    WHERE source.tenant_id = ${scope.tenantId}::uuid AND source.thread_id = ${input.threadId}::uuid
      AND source.agent_session_id = ${input.sessionId}::uuid AND source.id = ${input.sourceTurnId}::uuid
      AND source.user_message_id = ${input.sourceMessageId}::uuid AND source.requested_by_user_id = ${input.actorUserId}::uuid
      AND source.status = 'completed' AND source.final_message_id IS NOT NULL AND thread.is_archived = false
      AND (thread.visibility <> 'private' OR thread.owner_user_id = ${input.actorUserId}::uuid)
      AND 2 = (SELECT count(*) FROM public.chat_messages message
        WHERE message.thread_id = thread.id AND message.id IN (source.user_message_id, source.final_message_id)
          AND message.deleted_at IS NULL AND message.ai_context_enabled = true AND message.superseded_by_message_id IS NULL
          AND ((message.id = source.user_message_id AND message.role = 'user') OR
            (message.id = source.final_message_id AND message.role = 'assistant' AND message.agent_session_run_id = source_run.id))
          AND NOT EXISTS (SELECT 1 FROM public.object_ref ref
            WHERE ref.tenant_id = source.tenant_id AND ref.object_type = 'chat_message' AND ref.object_id = message.id
              AND (ref.no_ai_usage OR ref.deleted_at IS NOT NULL
                OR (ref.source_kind IS NOT NULL AND ref.source_kind <> CASE WHEN message.role = 'user' THEN 'user_created' ELSE 'agent_created' END)
                OR (ref.source_provider IS NOT NULL AND ref.source_provider <> 'sara-chat')
                OR (ref.privacy_flags->>'ai_context_enabled' IS NOT NULL AND ref.privacy_flags->>'ai_context_enabled' <> 'true')
                OR (ref.privacy_flags->>'chat_visibility' IS NOT NULL AND ref.privacy_flags->>'chat_visibility' <> thread.visibility)
                OR (thread.visibility = 'private' AND ref.visibility_scope IS NOT NULL AND ref.visibility_scope <> 'scope'))))
  `.execute(db)
}

export function recordCanonicalAppliedDispatchRepair(scope: TenantScope, input: { sessionId: string; runId: string; stepId?: string; toolCallId?: string; leaseOwner?: string | null; leaseGeneration?: number | null }) {
  const db = scope.trx ?? resolveTenantConnection(scope.tenantId)
  return sql`with session_lock as materialized (
    select session.id from agent_session session
    where session.tenant_id = ${scope.tenantId} and session.id = ${input.sessionId}
    for no key update of session
  ), run_lock as materialized (
    select run.id, run.lease_owner, run.lease_generation, run.lease_expires_at
    from agent_session_run run inner join session_lock session on session.id = run.session_id
    where run.tenant_id = ${scope.tenantId} and run.id = ${input.runId}
      and run.finished_at is null for no key update of run
  ), repaired_step as (
    update agent_session_step step set checkpoint_json = coalesce(step.checkpoint_json, '{}'::jsonb)
      || '{"canonical_dispatch_repaired_call":true}'::jsonb
    where step.tenant_id = ${scope.tenantId} and step.id = ${input.stepId} and step.run_id = ${input.runId} and step.result_status = 'running'
      and coalesce(step.checkpoint_json->>'canonical_dispatch_repaired_call', 'false') <> 'true'
      and exists (select 1 from run_lock
        ${input.leaseOwner && input.leaseGeneration != null ? sql`where
          lease_owner = ${input.leaseOwner} and lease_generation = ${input.leaseGeneration}
          and lease_expires_at > clock_timestamp()` : sql``}) returning step.run_id
  ) update agent_session_run run set repaired_calls = run.repaired_calls + 1
    from repaired_step where run.tenant_id = ${scope.tenantId} and run.id = repaired_step.run_id`.execute(db)
}

export function writeCanonicalChatReplyCheckpoint(scope: TenantScope, input: { sessionId: string; runId: string; stepId?: string; toolCallId?: string; leaseOwner?: string | null; leaseGeneration?: number | null; key: 'chat_final_draft' | 'chat_source_claim_repairs'; value: unknown }) {
  const db = scope.trx ?? resolveTenantConnection(scope.tenantId)
  return sql<{ id: string }>`/* chat_reply_checkpoint */ with session_lock as materialized (
    select session.id from agent_session session
    where session.tenant_id = ${scope.tenantId} and session.id = ${input.sessionId}
    for no key update of session
  ), run_lock as materialized (
    select run.id, run.lease_owner, run.lease_generation, run.lease_expires_at
    from agent_session_run run inner join session_lock session on session.id = run.session_id
    where run.tenant_id = ${scope.tenantId} and run.id = ${input.runId}
      and run.finished_at is null for no key update of run
  ) update agent_session_step step set checkpoint_json = coalesce(step.checkpoint_json, '{}'::jsonb)
      || jsonb_build_object(${input.key}::text, ${JSON.stringify(input.value)}::jsonb)
    where step.tenant_id = ${scope.tenantId} and step.run_id = ${input.runId} and step.session_id = ${input.sessionId} and step.result_status = 'running'
      and step.tool_key = 'chat_message_create'
      and ${input.stepId ? sql`step.id = ${input.stepId}` : sql`step.tool_call_id = ${input.toolCallId}`}
      and exists (select 1 from run_lock
        ${input.leaseOwner && input.leaseGeneration != null ? sql`where
          lease_owner = ${input.leaseOwner} and lease_generation = ${input.leaseGeneration}
          and lease_expires_at > clock_timestamp()` : sql``}) returning step.id`.execute(db)
}

type ProactiveSearchHistory = { threadId: string; agentId: string; since: Date | null; before: Date }

type SettledSearchHistoryInput = { sessionId: string; after?: string | null } & (
  | { proactiveHistory: ProactiveSearchHistory; userId: string }
  | { proactiveHistory?: undefined; runId: string; sourceType: string;
      chatTurnId?: string | null; userId: string | null; toolName: string; excludeStepId?: string }
)

// Used with the canonical turn and message aliases, for both live and settled B operations.
function admittedProactiveTurnSource() {
  return sql<boolean>`message.deleted_at IS NULL AND message.ai_context_enabled AND message.superseded_by_message_id IS NULL
    AND (message.role = 'user' OR ${lifecycleProactiveWakeSourcePredicate('turn', 'message')})
    AND NOT EXISTS (SELECT 1 FROM object_ref ref WHERE ref.tenant_id = turn.tenant_id
      AND ((ref.object_type = 'chat_message' AND ref.object_id = message.id)
        OR (ref.object_type = 'chat_thread' AND ref.object_id = turn.thread_id)
        OR (ref.object_type = 'chat_turn' AND ref.object_id = turn.id))
      AND (ref.no_ai_usage OR ref.deleted_at IS NOT NULL OR
        (ref.object_type = 'chat_message' AND message.role = 'user' AND
          (ref.source_kind <> 'user_created' OR ref.creator_user_id IS DISTINCT FROM turn.requested_by_user_id))))
    AND EXISTS (SELECT 1 FROM user_roles member WHERE member.tenant_id = turn.tenant_id
      AND member.user_id = turn.requested_by_user_id AND member.role IN ('admin', 'user'))`
}

function proactiveSearchTurnsQuery(scope: TenantScope, input: ProactiveSearchHistory & {
  sessionId: string; userId: string
}) {
  const db = scope.trx ?? resolveTenantConnection(scope.tenantId)
  return db.selectFrom('chat_turn as turn')
    .innerJoin('chat_messages as message', join => join
      .onRef('message.id', '=', 'turn.user_message_id').onRef('message.thread_id', '=', 'turn.thread_id'))
    .innerJoin('agent_session_pending_event as snapshot', join => join
      .onRef('snapshot.tenant_id', '=', 'turn.tenant_id')
      .onRef('snapshot.session_id', '=', 'turn.agent_session_id')
      .on(sql<boolean>`snapshot.event_type = 'proactive.run.snapshot'
        AND snapshot.dedupe_key = 'proactive:snapshot:' || turn.id::text
        AND snapshot.event_payload->>'schema' = 'sara.proactive.run.v1'
        AND snapshot.event_payload->>'user_id' = turn.requested_by_user_id::text
        AND snapshot.event_payload->>'source_turn_id' = turn.id::text`))
    .select(['turn.id', 'snapshot.event_payload'])
    .where('turn.tenant_id', '=', scope.tenantId)
    .where('turn.thread_id', '=', input.threadId)
    .where('turn.agent_session_id', '=', input.sessionId)
    .where('turn.agent_id', '=', input.agentId)
    .where('turn.requested_by_user_id', '=', input.userId)
    .where('turn.status', 'in', ['completed', 'failed'])
    .where('turn.cancel_requested_at', 'is', null)
    .where('turn.completed_at', '<=', input.before)
    .$if(input.since !== null, query => query.where('turn.completed_at', '>', input.since!))
    .where(admittedProactiveTurnSource())
    .where(eb => eb.exists(verifiedProactiveSessionBindingQuery(scope, input)))
}

export async function listSettledCanonicalSearchStepsPage(scope: TenantScope, input: SettledSearchHistoryInput) {
  const db = scope.trx ?? resolveTenantConnection(scope.tenantId)
  const settled = db.selectFrom('agent_session_step as step').where('step.tenant_id', '=', scope.tenantId)
    .innerJoin('agent_session_run as history_run', join => join
      .onRef('history_run.id', '=', 'step.run_id')
      .onRef('history_run.tenant_id', '=', 'step.tenant_id')
      .onRef('history_run.session_id', '=', 'step.session_id'))
    .select(['step.id', 'step.started_at', 'step.completed_at']).select(sql<boolean>`step.started_at is null`.as('started_missing'))

    .where('step.session_id', '=', input.sessionId)
    .where('step.status', 'in', ['completed', 'failed'])
    .where('step.completed_at', 'is not', null)
    .where('history_run.tenant_id', '=', scope.tenantId)
    .where('history_run.session_id', '=', input.sessionId)
  const searchSince = input.proactiveHistory?.since ?? null
  const candidates = input.proactiveHistory
    ? settled.modifyFront(sql`/* proactive_search_history_steps */`)
      .where('step.tool_key', 'in', withLegacyToolNames(['workspace_read', 'connected_system_read', 'connected_result_read']))
      .where('step.completed_at', '<=', input.proactiveHistory.before)
      .where('history_run.finished_at', '<=', input.proactiveHistory.before)
      .$if(searchSince !== null, query => query.where('history_run.finished_at', '>', searchSince!))
      .innerJoin(proactiveSearchTurnsQuery(scope, {
        ...input.proactiveHistory, sessionId: input.sessionId, userId: input.userId,
      }).as('history_turn'), 'history_turn.id', 'history_run.chat_turn_id')
      .where(sql<boolean>`history_run.tool_scope_snapshot_json->'proactive' = history_turn.event_payload`)
    : settled.where('step.tool_key', '=', input.toolName)
      .$if(input.sourceType === 'chat', query => query
        .innerJoin('chat_turn as history_turn', join => join
          .onRef('history_turn.id', '=', 'history_run.chat_turn_id')
          .onRef('history_turn.tenant_id', '=', 'history_run.tenant_id')
          .onRef('history_turn.agent_session_id', '=', 'history_run.session_id'))
        .where('history_turn.id', '=', input.chatTurnId!)
        .where('history_turn.tenant_id', '=', scope.tenantId)
        .where('history_turn.requested_by_user_id', input.userId === null ? 'is' : '=', input.userId))
      .$if(input.sourceType !== 'chat', query => query.where('history_run.id', '=', input.runId))

  const query = db.selectFrom(candidates.as('candidate')).select(['id', 'started_at', 'completed_at', 'started_missing'])
  const page = await keysetPage({ query, key: [{column:'completed_at', direction:'desc'}, {column:'started_missing', direction:'desc'}, {column:'started_at', direction:'desc'}, {column:'id', direction:'desc'}], after: input.after })
  if (!page.rows.length) return { rows: [], next: page.next }
  const details = await tenantSelect(scope, 'agent_session_step')
    .select(['id', 'tool_key', 'completed_at', 'normalized_input_json', 'input_json', 'result_json', 'result_status'])
    .where('session_id', '=', input.sessionId).where('id', 'in', page.rows.map(row => row.id)).execute()
  const byId = new Map(details.map(row => [row.id, row]))
  return { rows: page.rows.map(row => {
    const detail = byId.get(row.id)
    if (!detail) throw new Error('AGENT_SESSION_PAGE_DETAIL_MISSING')
    return detail
  }), next: page.next }
}

export type ChatToolAttemptHistoryRecord = {
  ref: string
  tool: string
  outcome: 'refused' | 'failed' | 'effect_unknown'
  at: string
  scope: string
  reason: string | null
  next_action: string | null
  evidence_refs: string[]
}

type ChatToolAttemptHistoryInput = AgentSessionPageInput & {
  userId: string
  threadId: string
  turnId?: string
  from?: string
  to: string
}

const chatToolAttemptRefusalCodes = new Set([
  'SCHEMA_VALIDATION_FAILED', 'POLICY_DENIED', 'POLICY_VIOLATION', 'PERMISSION_DENIED',
  'FORBIDDEN', 'UNKNOWN_OPERATION', 'CAPABILITY_NOT_LOADED_OR_AUTHORIZED',
  'CONFIRMATION_REQUIRED', 'CONFLICT', 'REPEATED_UNSUCCESSFUL_SEARCH', 'not_offered',
])
const chatToolAttemptUncertainCodes = new Set(['SIDE_EFFECT_UNKNOWN', 'TOOL_DISPATCH_OUTCOME_UNKNOWN', 'WRITE_OUTCOME_UNCERTAIN'])
const attemptUuid = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}'
const attemptSourceRef = new RegExp(`^[a-z_]+:${attemptUuid}$`, 'u')
const attemptReasonCode = /^(?:[A-Z][A-Z0-9_]*|not_offered)$/u
const attemptTime = new Intl.DateTimeFormat('sv-SE', {
  timeZone: 'Europe/Vienna', year: 'numeric', month: '2-digit', day: '2-digit',
  hourCycle: 'h23', hour: '2-digit', minute: '2-digit', second: '2-digit', timeZoneName: 'longOffset',
})

function renderAttemptTime(at: Date): string {
  const values = Object.fromEntries(attemptTime.formatToParts(at).map(({ type, value }) => [type, value]))
  return `${values.year}-${values.month}-${values.day}T${values.hour}:${values.minute}:${values.second}${values.timeZoneName?.replace('GMT', '')}`
}

function admittedChatAttemptTurnSource(db: Kysely<Database>) {
  return sql<boolean>`((
    ${admittedProactiveTurnSource()} AND
    (message.role <> 'user' OR (message.semantic_type = 'plain' AND ${chatSourceAdmissionSql('message.message_params')}))
  ) OR (message.semantic_type = 'agent_message' AND ${admittedPlannerQuestionTurn(db, 'turn')}))`
}

// Use the same native context link as the memory block. The link proves scope only.
async function readAttemptLinkedSubject(db: Kysely<Database>, input: { tenantId: string; userId: string },
  target: { context_type: string | null; context_id: string | null; visibility: string },
) {
  const { context_type: type, context_id: id } = target
  if (!id || !type) return null
  if (type !== 'task' && type !== 'initiative' && type !== 'company' && type !== 'person') return null
  const objectType = type === 'person' ? 'contact' : type
  // The memory subject is the persisted ObjectRef. A private one grants no scope to a shared thread.
  const registered = await db.selectFrom('object_ref').select('id')
    .where('tenant_id', '=', input.tenantId).where('object_type', '=', objectType).where('object_id', '=', id)
    .where('no_ai_usage', '=', false).where('deleted_at', 'is', null)
    .$if(target.visibility === 'tenant', query => query.where('visibility_scope', '=', 'tenant'))
    .executeTakeFirst()
  if (!registered) return null
  if (type === 'task') {
    const row = await db.selectFrom('task as t').select('t.id')
      .where('t.tenant_id', '=', input.tenantId).where('t.id', '=', id).where('t.deleted_at', 'is', null)
      .where(workspaceObjectAiVisibility('task', 't', input.userId)).executeTakeFirst()
    return row ? { type, id, ref: `task:${id}` } : null
  }
  if (type === 'initiative') {
    const row = await db.selectFrom('initiative as i').select('i.id')
      .where('i.tenant_id', '=', input.tenantId).where('i.id', '=', id)
      .where(workspaceObjectAiVisibility('initiative', 'i', input.userId)).executeTakeFirst()
    return row ? { type, id, ref: `initiative:${id}` } : null
  }
  const ref = `${objectType}:${id}`
  const { readTodaySourceLabels } = await import('../../services/today/TodaySourceProjection')
  const labels = await readTodaySourceLabels(db, input, [ref])
  return labels.some(label => label.name !== null) ? { type, id, ref } : null
}

/** Read the original step rows under the same verified requester and current source admission. */
export async function readChatToolAttemptHistoryPage(
  scope: TenantScope & { db?: Kysely<Database> }, input: ChatToolAttemptHistoryInput,
) {
  const actor = getDatabaseTenantContext()
  if (actor?.tenantId !== scope.tenantId || actor.userId !== input.userId)
    throw new OperationError('The tool attempt scope is unavailable.', 'CHAT_TOOL_ATTEMPT_HISTORY_UNAVAILABLE', 404)
  const db = scope.trx ?? scope.db ?? resolveTenantConnection(scope.tenantId)
  const read = async (trx: Kysely<Database>) => {
    const principal = { tenantId: scope.tenantId, userId: input.userId }
    const admittedThreads = readableChatMemoryThreads(trx, principal)
      .where(sql<boolean>`NOT EXISTS (SELECT 1 FROM object_ref denied
        WHERE denied.tenant_id = thread.tenant_id AND denied.object_type = 'chat_thread' AND denied.object_id = thread.id
          AND (denied.no_ai_usage OR denied.deleted_at IS NOT NULL))`)
    const target = await admittedThreads.where('thread.id', '=', input.threadId)
      .where(eb => eb.or([eb('thread.external_key', 'is', null), eb.and([
        eb('thread.owner_user_id', '=', input.userId), eb('thread.category', 'is not', null),
        eb.exists(eb.selectFrom('agent_session as ext').select('ext.id')
          .whereRef('ext.id', '=', 'thread.last_agent_session_id').whereRef('ext.tenant_id', '=', 'thread.tenant_id')
          .whereRef('ext.source_entity_id', '=', 'thread.id')
          .where('ext.source_entity_type', '=', 'chat_thread').where('ext.session_type', '=', 'external')),
      ])]))
      .$if(input.turnId !== undefined, query => query.where(eb => eb.exists(
        eb.selectFrom('chat_turn as turn').select('turn.id')
          .innerJoin('chat_messages as message', join => join.onRef('message.id', '=', 'turn.user_message_id')
            .onRef('message.thread_id', '=', 'turn.thread_id'))
          .whereRef('turn.thread_id', '=', 'thread.id').whereRef('turn.tenant_id', '=', 'thread.tenant_id')
          .where('turn.id', '=', input.turnId!).where('turn.requested_by_user_id', '=', input.userId)
          .where(admittedChatAttemptTurnSource(trx)),
      )))
      .select(['thread.context_type', 'thread.context_id', 'thread.visibility', 'thread.category', 'thread.title',
        'thread.owner_user_id', 'thread.last_agent_session_id'])
      .executeTakeFirst()
    if (!target) throw new OperationError('The tool attempt scope is unavailable.', 'CHAT_TOOL_ATTEMPT_HISTORY_UNAVAILABLE', 404)
    const { readChatMemoryReceiver } = await import('../../ai-employees/canonical/sources/chat/ChatMemoryRuleContext')
    const receiver = await readChatMemoryReceiver(trx, { ...principal, threadId: input.threadId }, target)
    const subject = await readAttemptLinkedSubject(trx, principal, target)

    const at = sql<Date>`coalesce(step.completed_at, step.started_at, step.created_at)`
    const uncertainStepId = sql<string | null>`CASE WHEN step.result_json->>'diagnostic' = 'post_dispatch_outcome_unknown'
      AND step.result_json->>'uncertain_step_id' ~ ${`^${attemptUuid}$`}
      THEN (step.result_json->>'uncertain_step_id')::uuid END`
    const identity = sql<string>`coalesce(original.id,step.id)`
    const attempts = admittedThreads
      .where(eb => eb.or([eb('thread.id', '=', input.threadId), ...(subject ? [eb.and([
        eb('thread.context_type', '=', subject.type), eb('thread.context_id', '=', subject.id),
        eb('thread.external_key', 'is', null),
        ...(target.visibility === 'tenant' ? [eb('thread.visibility', '=', 'tenant')] : []),
      ])] : [])]))
      .innerJoin('chat_turn as turn', join => join.onRef('turn.tenant_id', '=', 'thread.tenant_id').onRef('turn.thread_id', '=', 'thread.id'))
      .innerJoin('chat_messages as message', join => join.onRef('message.id', '=', 'turn.user_message_id').onRef('message.thread_id', '=', 'turn.thread_id'))
      .innerJoin('agent_session as session', join => join.onRef('session.tenant_id', '=', 'turn.tenant_id')
        .onRef('session.id', '=', 'turn.agent_session_id').onRef('session.source_entity_id', '=', 'thread.id')
        .on('session.source_entity_type', '=', 'chat_thread'))
      .innerJoin('agent_session_run as run', join => join.onRef('run.tenant_id', '=', 'session.tenant_id')
        .onRef('run.session_id', '=', 'session.id').onRef('run.chat_turn_id', '=', 'turn.id'))
      .innerJoin('agent_session_step as step', join => join.onRef('step.tenant_id', '=', 'run.tenant_id')
        .onRef('step.session_id', '=', 'run.session_id').onRef('step.run_id', '=', 'run.id'))
      .leftJoin('agent_session_step as original', join => join.onRef('original.tenant_id', '=', 'step.tenant_id')
        .onRef('original.run_id', '=', 'step.run_id').onRef('original.session_id', '=', 'step.session_id')
        .onRef('original.tool_key', '=', 'step.tool_key').on(sql<boolean>`original.id = ${uncertainStepId}`))
      .where('turn.requested_by_user_id', '=', input.userId)
      .where(admittedChatAttemptTurnSource(trx))
      // Owner memory omits Test and Planner origins, including admitted delegated sends.
      .$if(receiver === 'owner', query => query.where(sql<boolean>`thread.category IS DISTINCT FROM 'dev_control'
        AND coalesce(thread.title, '') !~ '^TEST([[:space:]]|$)'
        AND message.message_params #>> '{sender,role}' IS DISTINCT FROM 'planner'
        AND CASE WHEN message.message_params #>> '{sender,class}' IS NOT NULL
          THEN message.message_params #>> '{sender,class}' NOT IN ('owner_delegate', 'agent')
          ELSE coalesce(message.message_params->>'origin', '') NOT IN ('acceptance', 'lane_test', 'agent_message')
        END`))
      .where(sql<boolean>`NOT EXISTS (SELECT 1 FROM object_ref denied
        WHERE denied.tenant_id = run.tenant_id AND (denied.no_ai_usage OR denied.deleted_at IS NOT NULL)
          AND ((denied.object_type = 'chat_run' AND denied.object_id = run.id)
            OR (denied.object_type = 'agent_session_step' AND denied.object_id = ${identity})))`)
      .where(sql<boolean>`(
        step.result_status = 'error' OR step.error_json->>'error_code' = 'SIDE_EFFECT_UNKNOWN'
      ) AND (${uncertainStepId} IS NULL OR original.id IS NOT NULL)
        AND (original.id IS NULL OR original.result_status <> 'success' OR original.completed_at >= ${input.to}::timestamptz)
        AND ${at} < ${input.to}::timestamptz`)
      .$if(input.from !== undefined, query => query.where(sql<boolean>`${at} >= ${input.from!}::timestamptz`))

    // The diagnostic and the original write-ahead step can both record the same attempt.
    // Prefer a settled original in the window. An open original uses its diagnostic evidence.
    const distinct = attempts.select([identity.as('id'), 'step.id as evidence_id', 'step.tool_key', 'thread.id as source_thread_id',
      'message.id as source_message_id', at.as('attempted_at')])
      .distinctOn(identity).orderBy(identity).orderBy(sql`original.id IS NOT NULL`).orderBy('step.id')
    const all = trx.selectFrom(distinct.as('attempt')).selectAll()
    const [{ rows, next }, count] = await Promise.all([
      keysetPage({ query: all, key: [{ column: 'attempted_at', direction: 'desc' }, { column: 'id', direction: 'desc' }],
        after: input.after, size: input.size }),
      trx.selectFrom(distinct.as('attempt')).select(eb => eb.fn.countAll<string>().as('total')).executeTakeFirstOrThrow(),
    ])
    const examined_count = Number(count.total)
    if (!rows.length) return { records: [] as ChatToolAttemptHistoryRecord[], examined_count, returned_count: 0, complete: true, next }

    // Decode the canonical result carrier inside SQL. Only these metadata fields leave it.
    const envelope = sql`CASE jsonb_typeof(step.result_json->'tool_result')
      WHEN 'object' THEN step.result_json->'tool_result'
      WHEN 'string' THEN CASE WHEN pg_input_is_valid(step.result_json->>'tool_result', 'jsonb')
        THEN (step.result_json->>'tool_result')::jsonb END
      ELSE step.result_json END`
    const details = trx.selectFrom('agent_session_step as step')
      .where('step.tenant_id', '=', scope.tenantId).where('step.id', 'in', rows.map(row => row.evidence_id))
      .select(['step.id', sql<string | null>`step.error_json->>'attempt_outcome'`.as('outcome'),
        sql<string | null>`step.error_json->>'refusal_kind'`.as('refusal_kind'),
        sql<string | null>`coalesce(step.error_json->>'code',step.error_json->>'error_code')`.as('stored_code'),
        sql<string | null>`step.result_json->>'diagnostic'`.as('diagnostic'),
        sql<boolean>`coalesce(step.error_json->'tool_attempt_audit_only', step.result_json->'tool_attempt_audit_only')
          = 'true'::jsonb`.as('advisory_writer'),
        envelope.as('envelope')])
    const stored = await trx.selectFrom(details.as('failure')).select(['id', 'outcome', 'refusal_kind', 'stored_code', 'diagnostic',
      sql<string | null>`coalesce(envelope->>'error_code',envelope #>> '{error,error_code}',envelope #>> '{error,code}',
        envelope #>> '{coverage,original_error_code}',envelope->>'code')`.as('result_code'),
      sql<string | null>`coalesce(envelope->>'outcome',envelope->>'status')`.as('result_outcome'),
      sql<string | null>`coalesce(envelope->>'what_went_wrong',envelope->>'message')`.as('reason'),
      sql<string | null>`coalesce(envelope->>'next_action',envelope->>'corrective_action')`.as('next_action'),
      sql<string | null>`CASE WHEN advisory_writer AND envelope->>'type' = 'runtime_read_continuation_advisory'
        AND envelope->'finalization_dispatched' = 'false'::jsonb THEN envelope->>'instruction' END`.as('finalization_instruction'),
      sql<unknown>`jsonb_build_array(envelope->'source_ref', envelope->'source_refs', envelope->'record_ref',
        envelope->'target_ref', envelope #> '{provenance,source_refs}', envelope #> '{result,provenance,source_refs}',
        envelope #> '{detected,source_ref}', envelope #> '{detected,source_refs}', envelope #> '{error,source_ref}',
        envelope #> '{error,source_refs}')`.as('source_links'),
    ]).execute()
    const byId = new Map(stored.map(row => [row.id, row]))
    const explicitRefs = (value: unknown) => Array.isArray(value) ? value.flat().filter(ref => ref !== null) : []
    const allRefs = [...new Set(stored.flatMap(row => explicitRefs(row.source_links)).filter(
      (ref): ref is string => typeof ref === 'string' && attemptSourceRef.test(ref),
    ))]
    const { readTodaySourceLabels } = await import('../../services/today/TodaySourceProjection')
    const { executionToolErrorDefinition } = await import('../../ai-employees/canonical/tools/executor/executionToolErrors')
    const labels = (await readTodaySourceLabels(trx, principal, allRefs))
      .filter(row => row.name !== null && (target.visibility !== 'tenant' || row.kind !== 'email'))
    const admittedRefs = new Map(labels.map(row => [row.ref, row.admission_ref ?? row.ref]))
    const semanticRefs = allRefs.filter(ref => /^(?:email_thread|email_attachment|asset|asset_version|chat_message|atomic_unit|knowledge_record):/u.test(ref) &&
      (target.visibility !== 'tenant' || !ref.startsWith('email_')))
    if (semanticRefs.length && target.last_agent_session_id) {
      const { snapshotReadSummarySource, snapshotReadSummarySourceBatch } =
        await import('../../ai-employees/canonical/runtime/readWorkingSummary')
      const sourceScope = { ...principal, threadId: input.threadId, sessionId: target.last_agent_session_id }
      const snapshots = await snapshotReadSummarySourceBatch(trx, sourceScope, semanticRefs)
      for (const ref of semanticRefs) {
        const snapshot = snapshots.has(ref) ? snapshots.get(ref) : await snapshotReadSummarySource(trx, sourceScope, ref)
        if (snapshot) admittedRefs.set(ref, ref)
      }
    }
    const publicRefs = target.visibility === 'tenant' && admittedRefs.size
      ? await trx.selectFrom('object_ref').where('tenant_id', '=', scope.tenantId)
        .where('visibility_scope', '=', 'tenant')
        .where(sql<boolean>`object_type || ':' || object_id::text = ANY(${[...admittedRefs.values()]}::text[])`)
        .select(sql<string>`object_type || ':' || object_id::text`.as('ref')).execute()
      : null
    const tenantVisible = new Set(publicRefs?.map(row => row.ref))
    const visibleRefs = new Set([...admittedRefs].filter(([, reference]) =>
      publicRefs === null || tenantVisible.has(reference)).map(([ref]) => ref))
    const records: ChatToolAttemptHistoryRecord[] = rows.map(row => {
      const detail = byId.get(row.evidence_id)
      if (!detail) throw new Error('CHAT_TOOL_ATTEMPT_HISTORY_DETAIL_MISSING')
      const ref = `agent_session_step:${row.id}`
      const reasonCode = [detail.stored_code, detail.result_code].find(code => code && attemptReasonCode.test(code)) ?? null
      const definingError = reasonCode && executionToolErrorDefinition(row.tool_key, reasonCode)
      const effectUnknown = detail.diagnostic === 'post_dispatch_outcome_unknown' || detail.outcome === 'effect_unknown' ||
        (reasonCode !== null && chatToolAttemptUncertainCodes.has(reasonCode))
      const refused = detail.outcome === 'refused' || (detail.outcome === null && (
        ['rejected', 'refused', 'abstained', 'not_executed', 'not_offered'].includes(detail.result_outcome ?? '') ||
        (reasonCode !== null && chatToolAttemptRefusalCodes.has(reasonCode))
      ))
      const sourceRef = `chat_message:${row.source_message_id}`
      const links = explicitRefs(detail.source_links)
      const admittedLinks = [...new Set(links.filter((link): link is string => typeof link === 'string' &&
        (link === sourceRef || link === `chat_thread:${row.source_thread_id}` || link === subject?.ref || visibleRefs.has(link))))]
      // Error texts can quote sources or payloads. Only exact source-free contract text or text
      // whose explicit stored sources are still admitted may cross to memory or Stand.
      const allSourcesAdmitted = links.length > 0 && links.every(link => typeof link === 'string' && admittedLinks.includes(link))
      const storedReason = allSourcesAdmitted || (definingError && [definingError.message, definingError.what_went_wrong].includes(detail.reason ?? ''))
        ? detail.reason : null
      const nextAction = allSourcesAdmitted || (definingError && detail.next_action === definingError.corrective_action)
        ? detail.next_action : detail.finalization_instruction
      const reason = storedReason && redactSensitiveText(storedReason) === storedReason ? storedReason
        : reasonCode ?? (refused && detail.refusal_kind && /^[a-z_]+$/u.test(detail.refusal_kind) ? detail.refusal_kind : null)
      const next_action = nextAction && redactSensitiveText(nextAction) === nextAction ? nextAction : null
      const admittedScope = row.source_thread_id === input.threadId ? `chat_thread:${row.source_thread_id}`
        : subject?.ref ?? `chat_thread:${row.source_thread_id}`
      return { ref, tool: row.tool_key, outcome: effectUnknown ? 'effect_unknown' : refused ? 'refused' : 'failed',
        at: renderAttemptTime(row.attempted_at), scope: admittedScope, reason, next_action,
        evidence_refs: [...new Set([ref, `agent_session_step:${row.evidence_id}`, sourceRef, ...admittedLinks])] }
    })
    return { records, examined_count, returned_count: records.length, complete: next === null, next }
  }
  return db.isTransaction ? read(db) : executeReadOnlyDatabaseTransaction(db, read, 'repeatable read')
}

export async function listPriorCanonicalWriteStepsPage(scope: TenantScope, input: {
  sessionId: string; runId: string; sourceType: string; chatTurnId?: string | null; userId: string | null;
  toolName: string; excludeStepId?: string; after?: string | null
}) {
  const db = scope.trx ?? resolveTenantConnection(scope.tenantId)
  const candidates = db.selectFrom('agent_session_step as step').where('step.tenant_id', '=', scope.tenantId)
    .innerJoin('agent_session_run as history_run', join => join
      .onRef('history_run.id', '=', 'step.run_id').onRef('history_run.tenant_id', '=', 'step.tenant_id')
      .onRef('history_run.session_id', '=', 'step.session_id'))
    .select(['step.id', 'step.started_at']).select(sql<boolean>`step.started_at is null`.as('started_missing'))
    .where('step.session_id', '=', input.sessionId)
    .where('step.tool_key', '=', input.toolName)
    .$if(Boolean(input.excludeStepId), query => query.where('step.id', '!=', input.excludeStepId!))
    .$if(input.sourceType === 'chat', query => query
      .innerJoin('chat_turn as history_turn', join => join
        .onRef('history_turn.id', '=', 'history_run.chat_turn_id')
        .onRef('history_turn.tenant_id', '=', 'history_run.tenant_id')
        .onRef('history_turn.agent_session_id', '=', 'history_run.session_id'))
      .where('history_turn.id', '=', input.chatTurnId!).where('history_turn.tenant_id', '=', scope.tenantId)
      .where('history_turn.requested_by_user_id', input.userId === null ? 'is' : '=', input.userId))
    .$if(input.sourceType !== 'chat', query => query.where('history_run.id', '=', input.runId))

  const query = db.selectFrom(candidates.as('candidate')).select(['id', 'started_at', 'started_missing'])
  const page = await keysetPage({ query, key: [{column:'started_missing', direction:'desc'}, {column:'started_at', direction:'desc'}, {column:'id', direction:'desc'}], after: input.after })
  if (!page.rows.length) return { rows: [], next: page.next }
  const details = await tenantSelect(scope, 'agent_session_step')
    .select(['id', 'normalized_input_json', 'input_json', 'result_json', 'result_status', 'action_log_id', 'error_json'])
    .where('session_id', '=', input.sessionId).where('id', 'in', page.rows.map(row => row.id)).execute()
  const byId = new Map(details.map(row => [row.id, row]))
  return { rows: page.rows.map(row => {
    const detail = byId.get(row.id)
    if (!detail) throw new Error('AGENT_SESSION_PAGE_DETAIL_MISSING')
    return detail
  }), next: page.next }
}

export function getMemoryPassHarnessRunIdentity(scope: TenantScope, input: { sessionId: string; runId: string }) {
  const db = scope.trx ?? resolveTenantConnection(scope.tenantId)
  return db.selectFrom('agent_session_run as run').where('run.tenant_id', '=', scope.tenantId)
    .innerJoin('agent_session as session', join => join
      .onRef('session.id', '=', 'run.session_id').onRef('session.tenant_id', '=', 'run.tenant_id'))
    .select(['run.chat_turn_id', 'session.source_entity_type', 'session.source_entity_id'])
    .where('run.session_id', '=', input.sessionId)
    .where('run.id', '=', input.runId).where('run.run_type', '=', 'system')
    .where(sql<boolean>`run.scope_kind = 'chat_memory_pass'`).executeTakeFirst()
}

export function lockHarnessRunIdentity(scope: TenantScope, input: { sessionId: string; runId: string }) {
  const db = scope.trx ?? resolveTenantConnection(scope.tenantId)
  return db.selectFrom('agent_session_run as run').where('run.tenant_id', '=', scope.tenantId)
    .innerJoin('agent_session as session', join => join
      .onRef('session.id', '=', 'run.session_id').onRef('session.tenant_id', '=', 'run.tenant_id'))
    .select(['run.chat_turn_id', 'session.source_entity_type', 'session.source_entity_id'])
    .where('run.session_id', '=', input.sessionId)
    .where('run.id', '=', input.runId).forKeyShare('session').executeTakeFirst()
}

export function getHarnessRunIdentity(scope: TenantScope, input: { sessionId: string; runId: string }) {
  const db = scope.trx ?? resolveTenantConnection(scope.tenantId)
  return db.selectFrom('agent_session_run as run').where('run.tenant_id', '=', scope.tenantId)
    .innerJoin('agent_session as session', join => join
      .onRef('session.id', '=', 'run.session_id').onRef('session.tenant_id', '=', 'run.tenant_id'))
    .select(['run.chat_turn_id', 'session.source_entity_type', 'session.source_entity_id'])
    .where('run.session_id', '=', input.sessionId)
    .where('run.id', '=', input.runId).executeTakeFirst()
}

export function getReplyFailureRunState(scope: TenantScope, input: { sessionId: string; runId: string }) {
  const db = scope.trx ?? resolveTenantConnection(scope.tenantId)
  return db.selectFrom('agent_session_run').where('tenant_id', '=', scope.tenantId).select('finished_at')
        .where('session_id', '=', input.sessionId)
        .where('id', '=', input.runId).executeTakeFirst()
}

export function getReplyCommittedRunState(scope: TenantScope, input: { runId: string }) {
  const db = scope.trx ?? resolveTenantConnection(scope.tenantId)
  return db
        .selectFrom('agent_session_run').where('tenant_id', '=', scope.tenantId)
        .select(['finished_at', 'stop_reason', 'decision_state_after'])
        
        .where('id', '=', input.runId)
        .executeTakeFirst()
}

export function lockSessionStateTransition(scope: TenantScope, sessionId: string) {
  return tenantSelect(scope, 'agent_session').select(['id', 'tenant_id', 'active_run_id', 'next_recheck_at'])
    .where('id', '=', sessionId).forNoKeyUpdate().executeTakeFirst()
}

export function writeSessionStateTransition(scope: TenantScope, sessionId: string,
  patch: Updateable<Database['agent_session']>) {
  return tenantUpdate(scope, 'agent_session').set(patch).where('id', '=', sessionId).execute()
}

export function getPlainLeanMemoryPassSourceMessage(scope: TenantScope, input: { turnId: string; sessionId: string; threadId: string; sourceRunId: string; requestedByUserId?: string | null; userMessageId?: string | null }) {
  const db = scope.trx ?? resolveTenantConnection(scope.tenantId)
  return db.selectFrom('chat_messages as message')
    .innerJoin('chat_turn as turn', join => join.onRef('turn.user_message_id', '=', 'message.id').onRef('turn.thread_id', '=', 'message.thread_id'))
    .innerJoin('chat_threads as thread', join => join.onRef('thread.id', '=', 'turn.thread_id').onRef('thread.tenant_id', '=', 'turn.tenant_id'))
    .innerJoin('agent_session_run as answer', join => join.onRef('answer.chat_turn_id', '=', 'turn.id').onRef('answer.tenant_id', '=', 'turn.tenant_id'))
    .innerJoin('chat_messages as reply', join => join.onRef('reply.id', '=', 'turn.final_message_id').onRef('reply.thread_id', '=', 'turn.thread_id')
      .onRef('reply.agent_session_run_id', '=', 'answer.id'))
    .where('turn.tenant_id', '=', scope.tenantId)
    .select(['message.id', 'message.content'])
    .where('turn.id', '=', input.turnId)
    .where('turn.agent_session_id', '=', input.sessionId).where('turn.requested_by_user_id', '=', input.requestedByUserId!)
    .where('thread.owner_user_id', '=', input.requestedByUserId!).where('thread.id', '=', input.threadId).where('thread.is_archived', '=', false)
    .where('turn.status', '=', 'completed').where('turn.terminal_reason', '=', 'assistant_reply_persisted')
    .where('answer.id', '=', input.sourceRunId).where('answer.session_id', '=', input.sessionId)
    .where('message.id', '=', input.userMessageId!).where('message.role', '=', 'user').where('message.semantic_type', '=', 'plain')
    .where('message.deleted_at', 'is', null).where('message.superseded_by_message_id', 'is', null).where('message.ai_context_enabled', '=', true)
    .where('reply.role', '=', 'assistant').where('reply.semantic_type', '=', 'plain')
    .where('reply.deleted_at', 'is', null).where('reply.superseded_by_message_id', 'is', null).where('reply.ai_context_enabled', '=', true)
    .where(chatSourceAdmissionSql('message.message_params')).executeTakeFirst()
}

export function getMemoryPassSourceRunOrder(scope: TenantScope, input: { sessionId: string; turnId: string; sourceRunId: string }) {
  const db = scope.trx ?? resolveTenantConnection(scope.tenantId)
  return db.selectFrom('agent_session_run').where('tenant_id', '=', scope.tenantId).select([sql<string>`started_at::text`.as('started_at'), 'id'])
    .where('session_id', '=', input.sessionId)
    .where('chat_turn_id', '=', input.turnId).where('id', '=', input.sourceRunId).executeTakeFirstOrThrow()
}

export async function listMemoryPassOwnStepsPage(scope: TenantScope, input: {
  sessionId: string; runId: string; after?: string | null; knowledgeWritesOnly?: boolean
}) {
  let steps = tenantSelect(scope, 'agent_session_step')
    .where('session_id', '=', input.sessionId).where('run_id', '=', input.runId)
  if (input.knowledgeWritesOnly) steps = steps
    .where('tool_key', 'in', ['knowledge_remember', 'knowledge_correct'])
    .where('status', '=', 'completed').where('result_status', '=', 'success')
  const page = await keysetPage({ query: steps.select('id'), key: 'id', after: input.after })
  if (!page.rows.length) return { rows: [], next: page.next }
  const rows = await steps.select(agentSessionStepColumns.detail).where('id', 'in', page.rows.map(row => row.id)).execute()
  const byId = new Map(rows.map(row => [row.id, row]))
  return { rows: page.rows.map(row => {
    const detail = byId.get(row.id)
    if (!detail) throw new Error('AGENT_SESSION_PAGE_DETAIL_MISSING')
    return detail
  }), next: page.next }
}

export function getPreviousCommittedMemoryPass(scope: TenantScope, input: {
  sessionId: string; threadId: string; requestedByUserId: string; beforeStartedAt: string; beforeRunId: string
}) {
  const db = scope.trx ?? resolveTenantConnection(scope.tenantId)
  return sql<{ pass_run_id: string; source_run_id: string; started_at: string }>`
    select job.metrics_json->'memory_pass'->>'pass_run_id' pass_run_id, answer.id source_run_id, answer.started_at::text started_at
    from prepared_job job
    join chat_turn turn on turn.tenant_id=job.tenant_id and turn.id::text=job.source_job_id
    join chat_threads thread on thread.tenant_id=turn.tenant_id and thread.id=turn.thread_id
    join agent_session_run answer on answer.tenant_id=turn.tenant_id and answer.session_id=turn.agent_session_id
      and answer.chat_turn_id=turn.id and answer.id::text=job.metrics_json->'memory_pass'->>'source_run_id'
    join agent_session_run pass on pass.tenant_id=job.tenant_id and pass.session_id=answer.session_id
      and pass.chat_turn_id=turn.id and pass.id::text=job.metrics_json->'memory_pass'->>'pass_run_id'
    join agent_session_step receipt on receipt.tenant_id=pass.tenant_id and receipt.run_id=pass.id
      and receipt.tool_key='memory_commit' and receipt.result_status='success'
    where job.tenant_id=${scope.tenantId}::uuid and job.job_version='chat_memory_pass' and job.source_job_table='chat_turn'
      and job.status='completed' and job.metrics_json->'memory_pass'->>'status'='completed'
      and job.metrics_json->'memory_pass'->>'reason'='committed'
      and job.metrics_json->'memory_pass'->>'dry_run'='false'
      and job.metrics_json->'memory_pass'->>'compaction_id' is null
      and job.metrics_json->'memory_pass'->>'background_checkpoint_id' is null
      and job.metrics_json->'memory_pass'->>'owner_feedback_no_reply' is null
      and pass.scope_kind='chat_memory_pass' and pass.finished_at is not null
      and pass.tool_scope_snapshot_json->>'compaction_id' is null
      and pass.tool_scope_snapshot_json->>'background_checkpoint_id' is null
      and receipt.result_json->'tool_result'->'pass'->>'status'='completed'
      and receipt.result_json->'tool_result'->'pass'->>'dry_run'='false'
      -- Older receipts could be marked committed even when only invalid proposals arrived.
      and (receipt.result_json #>> '{tool_result,pass,pages_incomplete}') is distinct from 'true'
      and coalesce(receipt.result_json #> '{tool_result,pass,refused_tool_calls}', '[]'::jsonb)='[]'::jsonb
      and not (receipt.result_json @? '$.tool_result.entries[*] ? (@.action == "unconfirmed" || @.action == "rejected" || @.outcome == "unconfirmed" || @.outcome == "rejected")')
      and not (receipt.result_json @? '$.tool_result.pass.confirmation.unconfirmed ? (@ > 0)')
      -- Before journal counts, every proposal still needed an unambiguous writer result.
      and (receipt.result_json #> '{tool_result,pass,confirmation}' is not null or not exists (
        select 1
        from jsonb_array_elements(jsonb_path_query_array(receipt.result_json, '$.tool_result.proposals[*]'))
          with ordinality as p(proposal,position)
        where p.proposal->>'kind' is distinct from 'question_no_store' and 1 <> (
          select count(*) from jsonb_array_elements(jsonb_path_query_array(receipt.result_json, '$.tool_result.entries[*]')) e
          where e->>'ref'=p.proposal->>'ref' and (
            e->>'proposal_ordinal'=(p.position-1)::text or (
              not (receipt.result_json @? '$.tool_result.entries[*].proposal_ordinal')
              and 1=(select count(*) from jsonb_array_elements(receipt.result_json #> '{tool_result,proposals}') sibling
                where sibling->>'ref'=p.proposal->>'ref')
            )
          ) and e->>'outcome' in ('executed','executed_no_effect')
            and (nullif(e->>'unit_id','') is not null or jsonb_typeof(e->'topic_capture')='object')
        )
      ))
      and turn.thread_id=${input.threadId}::uuid and turn.requested_by_user_id=${input.requestedByUserId}::uuid
      and turn.agent_session_id=${input.sessionId}::uuid and thread.owner_user_id=${input.requestedByUserId}::uuid
      and (answer.started_at,answer.id)<(${input.beforeStartedAt}::timestamptz,${input.beforeRunId}::uuid)
    order by answer.started_at desc,answer.id desc limit 1
  `.execute(db)
}

export async function listMemoryPassDeltaTurnsPage(scope: TenantScope, input: {
  sessionId: string; threadId: string; requestedByUserId: string; beforeStartedAt: string; beforeRunId: string;
  afterStartedAt?: string; afterRunId?: string; after?: string | null
}) {
  const db = scope.trx ?? resolveTenantConnection(scope.tenantId)
  const candidates = sql<{ turn_id: string; source_run_id: string; user_message_id: string; reply_message_id: string;
    reply_created_at: string; answer_started_at: Date }>`(
    select turn.id turn_id,answer.id source_run_id,turn.user_message_id,reply.id reply_message_id,
      reply.created_at::text reply_created_at,answer.started_at answer_started_at
    from chat_turn turn
    join chat_threads thread on thread.id=turn.thread_id and thread.tenant_id=turn.tenant_id
    join chat_messages reply on reply.id=turn.final_message_id and reply.thread_id=turn.thread_id
    join agent_session_run answer on answer.id=reply.agent_session_run_id and answer.tenant_id=turn.tenant_id
      and answer.chat_turn_id=turn.id and answer.session_id=turn.agent_session_id
    where turn.tenant_id=${scope.tenantId}::uuid and turn.thread_id=${input.threadId}::uuid
      and turn.agent_session_id=${input.sessionId}::uuid and turn.requested_by_user_id=${input.requestedByUserId}::uuid
      and thread.owner_user_id=${input.requestedByUserId}::uuid and thread.is_archived=false
      and turn.status='completed' and turn.terminal_reason='assistant_reply_persisted'
      and reply.deleted_at is null and reply.ai_context_enabled=true and reply.semantic_type='plain'
      and (answer.started_at,answer.id)<=(${input.beforeStartedAt}::timestamptz,${input.beforeRunId}::uuid)
      ${input.afterRunId ? sql`and (answer.started_at,answer.id)>(${input.afterStartedAt}::timestamptz,${input.afterRunId}::uuid)` : sql``}
  )`
  const query = db.selectFrom(candidates.as('candidate')).select(['turn_id', 'source_run_id', 'user_message_id', 'reply_message_id', 'reply_created_at', 'answer_started_at'])
  const page = await keysetPage({ query, key: ['answer_started_at', 'source_run_id'], after: input.after })
  if (!page.rows.length) return { rows: [], next: page.next }
  const replies = await db.selectFrom('chat_threads as thread').where('thread.tenant_id', '=', scope.tenantId)
    .innerJoin('chat_messages as reply', 'reply.thread_id', 'thread.id')
    .select(['reply.id', 'reply.content']).where('thread.id', '=', input.threadId)
    .where('thread.owner_user_id', '=', input.requestedByUserId)
    .where('reply.id', 'in', page.rows.map(row => row.reply_message_id)).execute()
  const byId = new Map(replies.map(row => [row.id, row.content]))
  return { rows: page.rows.map(row => {
    if (!byId.has(row.reply_message_id)) throw new Error('MEMORY_PASS_REPLY_UNAVAILABLE')
    return { ...row, reply_content: byId.get(row.reply_message_id)! }
  }), next: page.next }
}

interface AgentSessionBookkeepingOutboxRow {
  id: string
  run_id: string
  append_ordinal: string
  payload_json: RepositoryBookkeepingGroup
  projected_events_json: RepositoryRuntimeEventEnvelope[] | null
  origin_eligible: boolean
}

export function getWakeCurrentRunFinalTaskResult(scope: TenantScope, input: {sessionId: string; runId: string; agentId: string; taskId: string}) {
  const db = scope.trx ?? resolveTenantConnection(scope.tenantId)
  return db
            .selectFrom('task_result as result').where('result.tenant_id', '=', scope.tenantId)
            .innerJoin('agent_session_step as step', (join) =>
              join
                .onRef('step.tenant_id', '=', 'result.tenant_id')
                .onRef('step.session_id', '=', 'result.agent_session_id')
                .onRef('step.run_id', '=', 'result.agent_session_run_id')
                .onRef('step.id', '=', 'result.agent_session_step_id')
            )
            .select('result.id')
            
            .where('result.task_id', '=', input.taskId)
            .where('result.subtask_id', 'is', null)
            .where('result.status', '=', 'final')
            .where('result.deleted_at', 'is', null)
            .where('result.created_by_agent_id', '=', input.agentId)
            .where('result.agent_session_id', '=', input.sessionId)
            .where('result.agent_session_run_id', '=', input.runId)
            .where('step.status', '=', 'completed')
            .where('step.result_status', '=', 'success')
            .where('step.handler_kind', '=', 'tool')
            .where('step.tool_key', 'in', [
              'task_result_create',
              'task_result_update',
              'task_result_finalize',
            ])
            .limit(1)
            .executeTakeFirst()
}

export async function listUnprojectedBookkeepingGroupsPage(scope: TenantScope, input: { sessionId: string; recoveryOnly?: boolean; after?: string | null }) {
  const db = scope.trx ?? resolveTenantConnection(scope.tenantId)
  const candidates = sql<{id: string; run_id: string; append_ordinal: string; origin_eligible: boolean}>`(
    SELECT pending.id, pending.run_id, pending.append_ordinal::text,
      (origin.finished_at IS NOT NULL OR origin.lease_expires_at <= now()) IS TRUE AS origin_eligible
    FROM public.chat_runtime_bookkeeping_outbox AS pending
    JOIN public.agent_session_run AS origin ON origin.tenant_id = pending.tenant_id
      AND origin.session_id = pending.session_id AND origin.id = pending.run_id
    WHERE pending.tenant_id = ${scope.tenantId}::uuid AND pending.session_id = ${input.sessionId}::uuid
      AND pending.state <> 'delivered' AND pending.projected_events_json IS NULL
    FOR UPDATE OF pending
  )`
  // The ordering key is bigint, not its textual wire representation.
  const query = db.selectFrom(candidates.as('candidate')).select(['id', 'run_id', 'append_ordinal', 'origin_eligible'])
    .select(sql<string>`append_ordinal::bigint`.as('ordinal_key'))
  const ordered = db.selectFrom(query.as('ordered')).select(['id', 'run_id', 'append_ordinal', 'origin_eligible', 'ordinal_key'])
  const page = await keysetPage({ query: ordered, key: 'ordinal_key', after: input.after })
  if (!page.rows.length) return { rows: [] as AgentSessionBookkeepingOutboxRow[], next: page.next }
  const details = await sql<AgentSessionBookkeepingOutboxRow>`SELECT id, run_id, append_ordinal::text,
    payload_json, projected_events_json, false AS origin_eligible FROM public.chat_runtime_bookkeeping_outbox
    WHERE tenant_id = ${scope.tenantId}::uuid AND session_id = ${input.sessionId}::uuid
      AND id IN (${sql.join(page.rows.map(row => row.id))})`.execute(db)
  const byId = new Map(details.rows.map(row => [row.id, row]))
  return { rows: page.rows.map(row => {
    const detail = byId.get(row.id)
    if (!detail) throw new Error('AGENT_SESSION_BOOKKEEPING_DETAIL_MISSING')
    return { ...detail, origin_eligible: row.origin_eligible }
  }), next: page.next }
}

export async function listProjectedBookkeepingGroupsPage(scope: TenantScope, input: { sessionId: string; recoveryOnly?: boolean; after?: string | null }) {
  const db = scope.trx ?? resolveTenantConnection(scope.tenantId)
  const candidates = sql<{id: string; run_id: string; append_ordinal: string; origin_eligible: boolean}>`(
    SELECT pending.id, pending.run_id, pending.append_ordinal::text,
      (origin.finished_at IS NOT NULL OR origin.lease_expires_at <= now()) IS TRUE AS origin_eligible
    FROM public.chat_runtime_bookkeeping_outbox AS pending
    JOIN public.agent_session_run AS origin ON origin.tenant_id = pending.tenant_id
      AND origin.session_id = pending.session_id AND origin.id = pending.run_id
    WHERE pending.tenant_id = ${scope.tenantId}::uuid AND pending.session_id = ${input.sessionId}::uuid
      AND pending.state <> 'delivered' AND pending.projected_events_json IS NOT NULL
      ${input.recoveryOnly ? sql`AND (origin.finished_at IS NOT NULL OR origin.lease_expires_at <= now()) IS TRUE` : sql``}
    FOR UPDATE OF pending
  )`
  // The ordering key is bigint, not its textual wire representation.
  const query = db.selectFrom(candidates.as('candidate')).select(['id', 'run_id', 'append_ordinal', 'origin_eligible'])
    .select(sql<string>`append_ordinal::bigint`.as('ordinal_key'))
  const ordered = db.selectFrom(query.as('ordered')).select(['id', 'run_id', 'append_ordinal', 'origin_eligible', 'ordinal_key'])
  const page = await keysetPage({ query: ordered, key: 'ordinal_key', after: input.after })
  if (!page.rows.length) return { rows: [] as AgentSessionBookkeepingOutboxRow[], next: page.next }
  const details = await sql<AgentSessionBookkeepingOutboxRow>`SELECT id, run_id, append_ordinal::text,
    payload_json, projected_events_json, false AS origin_eligible FROM public.chat_runtime_bookkeeping_outbox
    WHERE tenant_id = ${scope.tenantId}::uuid AND session_id = ${input.sessionId}::uuid
      AND id IN (${sql.join(page.rows.map(row => row.id))})`.execute(db)
  const byId = new Map(details.rows.map(row => [row.id, row]))
  return { rows: page.rows.map(row => {
    const detail = byId.get(row.id)
    if (!detail) throw new Error('AGENT_SESSION_BOOKKEEPING_DETAIL_MISSING')
    return { ...detail, origin_eligible: row.origin_eligible }
  }), next: page.next }
}

export function listRecoverableBookkeepingSessionsPage(scope: TenantScope, after?: string | null) {
  const db = scope.trx ?? resolveTenantConnection(scope.tenantId)
  const candidates = sql<{ session_id: string }>`(
    SELECT DISTINCT pending.session_id FROM public.chat_runtime_bookkeeping_outbox AS pending
    JOIN public.agent_session_run AS origin ON origin.tenant_id = pending.tenant_id
      AND origin.session_id = pending.session_id AND origin.id = pending.run_id
    WHERE pending.tenant_id = ${scope.tenantId}::uuid AND pending.state <> 'delivered'
      AND (origin.finished_at IS NOT NULL OR origin.lease_expires_at <= now()) IS TRUE
  )`
  const query = db.selectFrom(candidates.as('candidate')).select(['session_id'])
  return keysetPage({ query, key: 'session_id', after })
}

export function agentSessionScope(tenantId: string, db: Kysely<Database> | Transaction<Database>): TenantScope {
  return { tenantId, trx: db.isTransaction ? db as Transaction<Database> : undefined }
}

export function getSubprocessDeliveryParentRun(scope: TenantScope, input: { sessionId: string; runId: string }) {
  return (scope.trx ?? resolveTenantConnection(scope.tenantId))
      .selectFrom('agent_session_run')
    .where('tenant_id', '=', scope.tenantId)
      .select(['id', 'session_id', 'tenant_id', 'chat_turn_id', 'finished_at'])
      
      .where('session_id', '=', input.sessionId)
      .where('id', '=', input.runId)
      .executeTakeFirst()
}

export function getSubprocessDeliveryChildSession(scope: TenantScope, input: { sessionId: string }) {
  return (scope.trx ?? resolveTenantConnection(scope.tenantId))
      .selectFrom('agent_session')
    .where('tenant_id', '=', scope.tenantId)
      .select([
        'id',
        'tenant_id',
        'agent_id',
        'source_entity_type',
        'source_entity_id',
        'active_run_id',
        'status',
      ])
      
      .where('id', '=', input.sessionId)
      .executeTakeFirst()
}

export function getSubprocessDeliveryChildRun(scope: TenantScope, input: { sessionId: string; runId: string }) {
  return (scope.trx ?? resolveTenantConnection(scope.tenantId))
      .selectFrom('agent_session_run')
    .where('tenant_id', '=', scope.tenantId)
      .select(['id', 'tenant_id', 'session_id', 'chat_turn_id', 'finished_at', 'stop_reason'])
      
      .where('session_id', '=', input.sessionId)
      .where('id', '=', input.runId)
      .executeTakeFirst()
}

export function wakeSubprocessDeliveryParentSession(scope: TenantScope, input: { sessionId: string; sessionVersion: number; now: Date }) {
  return (scope.trx ?? resolveTenantConnection(scope.tenantId))
    .updateTable('agent_session')
    .where('tenant_id', '=', scope.tenantId)
    .set({
      status: 'active',
      awaiting_input: false,
      lock_status: 'idle',
      next_recheck_at: input.now,
      updated_at: input.now,
    })
    
    .where('id', '=', input.sessionId)
    .where('session_version', '=', input.sessionVersion)
    .where('status', 'not in', ['done', 'completed', 'cancelled', 'failed', 'paused', 'escalated'])
    .where('lock_status', '!=', 'processing')
    .returning('id')
    .executeTakeFirst()
}

export function lockSubprocessDeliveryParentSession(scope: TenantScope, input: { sessionId: string }) {
  return (scope.trx ?? resolveTenantConnection(scope.tenantId))
      .selectFrom('agent_session')
    .where('tenant_id', '=', scope.tenantId)
      .select(agentSessionColumns.detail)
      
      .where('id', '=', input.sessionId)
      .forNoKeyUpdate()
      .executeTakeFirst()
}

export function lockBlockedSubprocessDeliveryParentSession(scope: TenantScope, input: { sessionId: string }) {
  return (scope.trx ?? resolveTenantConnection(scope.tenantId))
      .selectFrom('agent_session')
    .where('tenant_id', '=', scope.tenantId)
      .select(agentSessionColumns.detail)
      
      .where('id', '=', input.sessionId)
      .forNoKeyUpdate()
      .executeTakeFirst()
}

export function getPresentationSourceSession(scope: TenantScope, input: { sessionId: string }) {
  return (scope.trx ?? resolveTenantConnection(scope.tenantId))
      .selectFrom('agent_session as session')
    .where('session.tenant_id', '=', scope.tenantId)
      .select(['session.source_entity_type', 'session.source_entity_id'])
      
      .where('session.id', '=', input.sessionId)
      .executeTakeFirst()
}

export function getUnfinishedRunToolSnapshot(scope: TenantScope, input: { sessionId: string; runId: string }) {
  return (scope.trx ?? resolveTenantConnection(scope.tenantId)).selectFrom('agent_session_run')
    .where('tenant_id', '=', scope.tenantId).select('tool_scope_snapshot_json')
        .where('session_id', '=', input.sessionId)
        .where('id', '=', input.runId).where('finished_at', 'is', null).executeTakeFirst()
}

type ChatRunToolBinding = {
  sessionId: string
  runId: string
  threadId: string
  turnId: string
  agentId: string
  requesterId: string
}

function chatRunToolSnapshotQuery(scope: TenantScope, input: ChatRunToolBinding) {
  return (scope.trx ?? resolveTenantConnection(scope.tenantId))
    .selectFrom('agent_session_run as run')
    .where('run.tenant_id', '=', scope.tenantId)
    .innerJoin('agent_session as session', (join) =>
      join
        .onRef('session.id', '=', 'run.session_id')
        .onRef('session.tenant_id', '=', 'run.tenant_id')
    )
    .innerJoin('chat_turn as turn', (join) =>
      join
        .onRef('turn.id', '=', 'run.chat_turn_id')
        .onRef('turn.tenant_id', '=', 'run.tenant_id')
    )
    .select('run.tool_scope_snapshot_json as tool_scope_snapshot_json')
    .where('run.id', '=', input.runId)
    .where('run.session_id', '=', input.sessionId)
    .where('run.finished_at', 'is', null)
    .where('session.tenant_id', '=', scope.tenantId)
    .where('session.id', '=', input.sessionId)
    .where('session.agent_id', '=', input.agentId)
    .where('session.session_type', '=', 'chat')
    .where('session.source_entity_type', '=', 'chat_thread')
    .where('session.source_entity_id', '=', input.threadId)
    .where('session.active_run_id', '=', input.runId)
    .where('turn.tenant_id', '=', scope.tenantId)
    .where('turn.id', '=', input.turnId)
    .where('turn.thread_id', '=', input.threadId)
    .where('turn.agent_id', '=', input.agentId)
    .where('turn.agent_session_id', '=', input.sessionId)
    .where('turn.requested_by_user_id', '=', input.requesterId)
}

export function getBoundChatRunToolSnapshot(scope: TenantScope, input: ChatRunToolBinding) {
  return chatRunToolSnapshotQuery(scope, input)
    .where('turn.active_run_id', '=', input.runId)
    .executeTakeFirst()
}

const failedChatReply = sql<boolean>`(turn.status = 'failed' AND turn.terminal_reason = 'schema_validation_failed')`

export function getSettlingChatRunToolSnapshot(scope: TenantScope, input: ChatRunToolBinding) {
  // The reply attempt can release the turn before the session drains queued memory.
  return chatRunToolSnapshotQuery(scope, input)
    .where(eb => eb.or([
      eb.and([
        eb('turn.status', '=', 'completed'),
        eb('turn.terminal_reason', '=', 'assistant_reply_persisted'),
        eb('turn.final_message_id', 'is not', null),
      ]),
      failedChatReply,
    ]))
    .executeTakeFirst()
}

export function getActiveRunToolSnapshot(scope: TenantScope, input: { sessionId: string; runId: string; agentId: string }) {
  return (scope.trx ?? resolveTenantConnection(scope.tenantId))
      .selectFrom('agent_session_run as run')
    .where('run.tenant_id', '=', scope.tenantId)
      .innerJoin('agent_session as session', (join) =>
        join
          .onRef('session.id', '=', 'run.session_id')
          .onRef('session.tenant_id', '=', 'run.tenant_id')
      )
      .select([
        'run.tool_scope_snapshot_json as tool_scope_snapshot_json',
        'session.session_type as session_type',
        'session.source_entity_type as source_entity_type',
        'session.source_entity_id as source_entity_id',
      ])
      
      .where('run.id', '=', input.runId)
      .where('run.session_id', '=', input.sessionId)
      .where('run.finished_at', 'is', null)
      .where('session.tenant_id', '=', scope.tenantId)
      .where('session.id', '=', input.sessionId)
      .where('session.agent_id', '=', input.agentId)
      .where('session.active_run_id', '=', input.runId)
      .executeTakeFirst()
}

export function getCompanySetupSourceSession(scope: TenantScope, input: { sessionId: string }) {
  return (scope.trx ?? resolveTenantConnection(scope.tenantId))
    .selectFrom('agent_session as session')
    .where('session.tenant_id', '=', scope.tenantId)
    .select([
      'session.session_type',
      'session.source_entity_type',
      'session.source_entity_id',
      'session.agent_id',
      'session.active_run_id',
    ])
    
    .where('session.id', '=', input.sessionId)
    .executeTakeFirst()
}

export function getCompanySetupUnfinishedRun(scope: TenantScope, input: { sessionId: string; runId: string }) {
  return (scope.trx ?? resolveTenantConnection(scope.tenantId))
        .selectFrom('agent_session_run as run')
    .where('run.tenant_id', '=', scope.tenantId)
        .select(['run.id'])
        
        .where('run.session_id', '=', input.sessionId)
        .where('run.id', '=', input.runId)
        .where('run.finished_at', 'is', null)
        .executeTakeFirst()
}

export function getEvidenceResearchSubprocessAuthority(scope: TenantScope, input: { sessionId: string; runId: string; agentId: string; leaseOwner: string; leaseGeneration: number }) {
  return (scope.trx ?? resolveTenantConnection(scope.tenantId))
    .selectFrom('agent_session as child_session')
    .where('child_session.tenant_id', '=', scope.tenantId)
    .innerJoin('agent_session_run as child_run', (join: any) =>
      join
        .onRef('child_run.tenant_id', '=', 'child_session.tenant_id')
        .onRef('child_run.session_id', '=', 'child_session.id')
        .onRef('child_run.id', '=', 'child_session.active_run_id')
    )
    .innerJoin('agent_subprocess_dispatch as dispatch', (join: any) =>
      join
        .onRef('dispatch.tenant_id', '=', 'child_session.tenant_id')
        .onRef('dispatch.id', '=', 'child_session.source_entity_id')
    )
    .innerJoin('agent_session as parent_session', (join: any) =>
      join
        .onRef('parent_session.tenant_id', '=', 'dispatch.tenant_id')
        .onRef('parent_session.id', '=', 'dispatch.parent_session_id')
    )
    .innerJoin('agent_session_run as parent_run', (join: any) =>
      join
        .onRef('parent_run.tenant_id', '=', 'dispatch.tenant_id')
        .onRef('parent_run.session_id', '=', 'dispatch.parent_session_id')
        .onRef('parent_run.id', '=', 'dispatch.parent_run_id')
    )
    .innerJoin('chat_turn as source_turn', (join: any) =>
      join
        .onRef('source_turn.tenant_id', '=', 'parent_run.tenant_id')
        .onRef('source_turn.id', '=', 'parent_run.chat_turn_id')
    )
    .select([
      'child_session.id as child_session_id',
      'child_session.tenant_id as child_tenant_id',
      'child_session.agent_id as child_agent_id',
      'child_session.active_run_id as child_active_run_id',
      'child_session.source_entity_type as child_source_entity_type',
      'child_session.source_entity_id as child_source_entity_id',
      'child_run.id as child_run_id',
      'child_run.session_id as child_run_session_id',
      'child_run.finished_at as child_run_finished_at',
      'child_run.lease_owner as child_run_lease_owner',
      'child_run.lease_generation as child_run_lease_generation',
      'child_run.lease_expires_at as child_run_lease_expires_at',
      'dispatch.id as dispatch_id',
      'dispatch.tenant_id as dispatch_tenant_id',
      'dispatch.owner_employee_id as dispatch_owner_employee_id',
      'dispatch.parent_session_id as dispatch_parent_session_id',
      'dispatch.parent_run_id as dispatch_parent_run_id',
      'dispatch.child_session_id as dispatch_child_session_id',
      'dispatch.context_refs_json as dispatch_context_refs_json',
      'dispatch.allowed_tools_json as dispatch_allowed_tools_json',
      'dispatch.denied_tools_json as dispatch_denied_tools_json',
      'dispatch.write_scope_json as dispatch_write_scope_json',
      'dispatch.budget_reserved_json as dispatch_budget_reserved_json',
      'dispatch.deadline_at as dispatch_deadline_at',
      'parent_session.id as parent_session_id',
      'parent_session.session_type as parent_session_type',
      'parent_session.source_entity_type as parent_source_entity_type',
      'parent_session.source_entity_id as parent_source_entity_id',
      'parent_session.agent_id as parent_agent_id',
      'parent_run.id as parent_run_id',
      'parent_run.session_id as parent_run_session_id',
      'parent_run.chat_turn_id as parent_chat_turn_id',
      'parent_run.tool_scope_snapshot_json as parent_tool_scope_snapshot_json',
      'source_turn.id as source_turn_id',
      'source_turn.tenant_id as source_turn_tenant_id',
      'source_turn.thread_id as source_thread_id',
      'source_turn.user_message_id as source_message_id',
      'source_turn.requested_by_user_id as source_requester_id',
      'source_turn.agent_id as source_agent_id',
      'source_turn.agent_session_id as source_session_id',
    ])
    
    .where('child_session.id', '=', input.sessionId)
    .where('child_session.agent_id', '=', input.agentId)
    .where('child_session.active_run_id', '=', input.runId)
    .where('child_session.source_entity_type', '=', 'agent_subprocess_dispatch')
    .where('child_run.id', '=', input.runId)
    .where('child_run.finished_at', 'is', null)
    .where('child_run.lease_owner', '=', input.leaseOwner)
    .where('child_run.lease_generation', '=', input.leaseGeneration)
    .where('dispatch.child_session_id', '=', input.sessionId)
    .where('dispatch.owner_employee_id', '=', input.agentId)
    .where('parent_session.session_type', '=', 'chat')
    .where('parent_session.source_entity_type', '=', 'chat_thread')
    .executeTakeFirst()
}

export function getChatReadStepForReference(scope: TenantScope, input: { stepId: string; sessionId: string; runId: string; turnId: string; threadId: string }) {
  return (scope.trx ?? resolveTenantConnection(scope.tenantId)).selectFrom('agent_session_step as step')
    .where('step.tenant_id', '=', scope.tenantId)
      .innerJoin('agent_session_run as source_run', 'source_run.id', 'step.run_id')
      .innerJoin('agent_session as source_session', 'source_session.id', 'step.session_id')
      .select(['step.id', 'step.tool_call_id', 'step.result_json'])
      .where('step.id', '=', input.stepId)
      .where('step.session_id', '=', input.sessionId).where('step.run_id', '=', input.runId)
      .where('step.status', '=', 'completed').where('step.result_status', '=', 'success')
      .where('step.tool_key', 'in', withLegacyToolNames(['workspace_read', 'connected_system_read']))
      .where('source_run.tenant_id', '=', scope.tenantId).where('source_run.chat_turn_id', '=', input.turnId)
      .where('source_session.tenant_id', '=', scope.tenantId)
      .whereRef('source_run.session_id', '=', 'step.session_id')
      .where('source_session.session_type', '=', 'chat').where('source_session.source_entity_type', '=', 'chat_thread')
      .where('source_session.source_entity_id', '=', input.threadId).limit(1).executeTakeFirst()
}

export function getPresentationCompletionChatSource(scope: TenantScope, input: { runId: string; sessionId: string; threadId: string }) {
  return (scope.trx ?? resolveTenantConnection(scope.tenantId)).selectFrom('agent_session_run as run')
    .where('run.tenant_id', '=', scope.tenantId)
      .innerJoin('chat_turn as turn', join => join.onRef('turn.id', '=', 'run.chat_turn_id')
        .onRef('turn.tenant_id', '=', 'run.tenant_id'))
      .innerJoin('agent_session as session', join => join.onRef('session.id', '=', 'run.session_id')
        .onRef('session.tenant_id', '=', 'run.tenant_id'))
      .innerJoin('chat_threads as thread', join => join.onRef('thread.id', '=', 'turn.thread_id')
        .onRef('thread.tenant_id', '=', 'turn.tenant_id'))
      .select(['turn.requested_by_user_id', 'turn.cancel_requested_at', 'turn.status as turn_status',
        'turn.agent_session_id', 'turn.agent_id', 'session.agent_id as session_agent_id',
        'session.session_type', 'session.source_entity_type', 'session.source_entity_id',
        'thread.owner_user_id', 'thread.visibility'])
      .where('run.id', '=', input.runId)
      .where('run.session_id', '=', input.sessionId).where('thread.id', '=', input.threadId)
      .executeTakeFirst()
}

export function getChatCreatedTaskProofStep(scope: TenantScope, input: { agentId: string; userId: string; taskId: string }) {
  return (scope.trx ?? resolveTenantConnection(scope.tenantId))
    .selectFrom('agent_session_step as step')
    .where('step.tenant_id', '=', scope.tenantId)
    .innerJoin('action_log as action', (join) =>
      join
        .onRef('action.id', '=', 'step.action_log_id')
        .onRef('action.tenant_id', '=', 'step.tenant_id')
    )
    .innerJoin('agent_session_run as run', (join) =>
      join.onRef('run.id', '=', 'step.run_id').onRef('run.tenant_id', '=', 'step.tenant_id')
    )
    .innerJoin('chat_turn as turn', (join) =>
      join.onRef('turn.id', '=', 'run.chat_turn_id').onRef('turn.tenant_id', '=', 'run.tenant_id')
    )
    .innerJoin('chat_threads as thread', (join) =>
      join
        .onRef('thread.id', '=', 'turn.thread_id')
        .onRef('thread.tenant_id', '=', 'turn.tenant_id')
    )
    .select('step.id')
    
    .where('step.tool_key', '=', 'task_create')
    .where('step.status', '=', 'completed')
    .where('action.source', '=', 'chat')
    .where('action.status', '=', 'success')
    .where('action.actor_type', '=', 'agent')
    .where('action.actor_id', '=', input.agentId)
    .whereRef('action.idempotency_key', '=', 'step.core_engine_idempotency_key')
    .where('turn.requested_by_user_id', '=', input.userId)
    .where('thread.owner_user_id', '=', input.userId)
    .where(
      sql<boolean>`action.result_json -> 'data' @> jsonb_build_array(jsonb_build_object('type', 'task.create.result', 'task', jsonb_build_object('id', ${input.taskId}::text)))`
    )
    .executeTakeFirst()
}

export function getTaskDraftDeliverySession(scope: TenantScope, input: { sessionId: string; agentId: string; taskId: string }) {
  return (scope.trx ?? resolveTenantConnection(scope.tenantId)).selectFrom('agent_session')
    .where('tenant_id', '=', scope.tenantId).select('id')
            .where('id', '=', input.sessionId)
            .where('agent_id', '=', input.agentId).where('session_type', '=', 'task')
            .where('source_entity_type', '=', 'task').where('source_entity_id', '=', input.taskId)
            .executeTakeFirst()
}

export function getUnrepairedArgumentStep(scope: TenantScope, input: { runId: string; stepId: string }) {
  return (scope.trx ?? resolveTenantConnection(scope.tenantId)).selectFrom('agent_session_step as step')
    .where('step.tenant_id', '=', scope.tenantId)
    .select(['step.session_id', 'step.tool_key', 'step.tool_call_id', 'step.input_json'])
    .where('step.run_id', '=', input.runId)
    .where('step.id', '=', input.stepId)
    .where(sql<boolean>`not exists (select 1 from public.tool_argument_repair_log repair
      where repair.tenant_id = ${scope.tenantId}::uuid and repair.step_id = ${input.stepId}::uuid and repair.stage = 'C')`)
    .executeTakeFirst()
}

export function getBrokerChatSourceRun(scope: TenantScope, input: { runId: string; sessionId: string; turnId: string }) {
  return (scope.trx ?? resolveTenantConnection(scope.tenantId)).selectFrom('agent_session_run as source_run')
    .where('source_run.tenant_id', '=', scope.tenantId)
    .innerJoin('chat_turn as source_turn', (join) => join
      .onRef('source_turn.tenant_id', '=', 'source_run.tenant_id')
      .onRef('source_turn.id', '=', 'source_run.chat_turn_id'))
    .select(['source_run.tool_scope_snapshot_json', 'source_turn.thread_id',
      'source_turn.user_message_id', 'source_turn.requested_by_user_id'])
    
    .where('source_run.id', '=', input.runId)
    .where('source_run.session_id', '=', input.sessionId)
    .where('source_turn.id', '=', input.turnId)
    .where('source_turn.agent_session_id', '=', input.sessionId)
    .executeTakeFirst()
}

export function lockArtifactCausativeRun(scope: TenantScope, input: { sessionId: string; runId: string }) {
  return (scope.trx ?? resolveTenantConnection(scope.tenantId))
              .selectFrom('agent_session_run')
    .where('tenant_id', '=', scope.tenantId)
              .select('id')
              
              .where('session_id', '=', input.sessionId)
              .where('id', '=', input.runId)
              .forNoKeyUpdate()
              .executeTakeFirst()
}

export function lockArtifactCausativeStep(scope: TenantScope, input: { runId: string; stepId: string }) {
  return (scope.trx ?? resolveTenantConnection(scope.tenantId))
                    .selectFrom('agent_session_step')
    .where('tenant_id', '=', scope.tenantId)
                    .select('id')
                    
                    .where('run_id', '=', input.runId)
                    .where('id', '=', input.stepId)
                    .forUpdate()
                    .executeTakeFirst()
}

export function getArtifactCausativeStep(scope: TenantScope, input: { runId: string; stepId: string }) {
  return (scope.trx ?? resolveTenantConnection(scope.tenantId))
        .selectFrom('agent_session_step')
    .where('tenant_id', '=', scope.tenantId)
        .select('id')
        
        .where('run_id', '=', input.runId)
        .where('id', '=', input.stepId)
        .executeTakeFirst()
}

export function getArtifactCausativeRunSnapshot(scope: TenantScope, input: { runId: string }) {
  return (scope.trx ?? resolveTenantConnection(scope.tenantId)).selectFrom('agent_session_run')
    .where('tenant_id', '=', scope.tenantId)
          .select('tool_scope_snapshot_json')
          
          .where('id', '=', input.runId)
          .executeTakeFirst()
}

export function getArtifactPreviewSourceStep(scope: TenantScope, input: { stepId: string; runId: string; sessionId: string }) {
  return (scope.trx ?? resolveTenantConnection(scope.tenantId))
    .selectFrom('agent_session_step')
    .where('tenant_id', '=', scope.tenantId)
    .select(['step_index', 'tool_key'])
    
    .where('id', '=', input.stepId)
    .where('run_id', '=', input.runId)
    .where('session_id', '=', input.sessionId)
    .executeTakeFirst()
}

export function getArtifactPreviewSourceSession(scope: TenantScope, input: { sessionId: string }) {
  return (scope.trx ?? resolveTenantConnection(scope.tenantId))
    .selectFrom('agent_session')
    .where('tenant_id', '=', scope.tenantId)
    .select(['source_entity_type', 'source_entity_id'])
    
    .where('id', '=', input.sessionId)
    .executeTakeFirst()
}

export function getDelegationReportSession(scope: TenantScope, input: { sessionId: string }) {
  return (scope.trx ?? resolveTenantConnection(scope.tenantId))
    .selectFrom('agent_session')
    .where('tenant_id', '=', scope.tenantId)
    .select([
      'id',
      'tenant_id',
      'session_type',
      'agent_id',
      'source_entity_type',
      'source_entity_id',
      'session_version',
      'active_run_id',
      'awaiting_input',
      'agent_loop_version',
    ])
    
    .where('id', '=', input.sessionId)
    .executeTakeFirst()
}

export function getDelegationReportRun(scope: TenantScope, input: { sessionId: string; runId: string }) {
  return (scope.trx ?? resolveTenantConnection(scope.tenantId))
    .selectFrom('agent_session_run')
    .where('tenant_id', '=', scope.tenantId)
    .select([
      'id',
      'tenant_id',
      'session_id',
      'lease_owner',
      'lease_generation',
      'finished_at',
      'agent_loop_version',
      sql<boolean>`lease_expires_at > clock_timestamp()`.as('lease_current'),
    ])
    
    .where('session_id', '=', input.sessionId)
    .where('id', '=', input.runId)
    .executeTakeFirst()
}

export function getDelegationReportStep(scope: TenantScope, input: { sessionId: string; runId: string; stepId: string }) {
  return (scope.trx ?? resolveTenantConnection(scope.tenantId))
    .selectFrom('agent_session_step')
    .where('tenant_id', '=', scope.tenantId)
    .select(['id', 'tenant_id', 'session_id', 'run_id', 'tool_call_id', 'status', 'completed_at'])
    
    .where('session_id', '=', input.sessionId)
    .where('run_id', '=', input.runId)
    .where('id', '=', input.stepId)
    .executeTakeFirst()
}

export function lockDelegationResultParentSession(scope: TenantScope, input: { sessionId: string }) {
  return (scope.trx ?? resolveTenantConnection(scope.tenantId))
    .selectFrom('agent_session')
    .where('tenant_id', '=', scope.tenantId)
    .select([
      'id',
      'tenant_id',
      'agent_id',
      'source_entity_type',
      'source_entity_id',
      'status',
      'next_recheck_at',
      'lock_status',
      'active_run_id',
    ])
    
    .where('id', '=', input.sessionId)
    .forNoKeyUpdate()
    .executeTakeFirst()
}

export function updateDelegationResultParentSession(scope: TenantScope, input: { sessionId: string; patch: Updateable<Database["agent_session"]> }) {
  return (scope.trx ?? resolveTenantConnection(scope.tenantId))
    .updateTable('agent_session')
    .where('tenant_id', '=', scope.tenantId)
    .set(input.patch as never)
    
    .where('id', '=', input.sessionId)
    .execute()
}

export function lockCoreChatFinalizerSession(scope: TenantScope, input: { sessionId: string }) {
  return (scope.trx ?? resolveTenantConnection(scope.tenantId))
      .selectFrom('agent_session')
    .where('tenant_id', '=', scope.tenantId)
      .select('id')
      
      .where('id', '=', input.sessionId)
      .forNoKeyUpdate()
      .executeTakeFirst()
}

export function lockCoreChatFinalizerRun(scope: TenantScope, input: { sessionId: string; runId: string; leaseOwner: string; leaseGeneration: number }) {
  return whereRunLeaseHeld(
      (scope.trx ?? resolveTenantConnection(scope.tenantId))
        .selectFrom('agent_session_run')
    .where('tenant_id', '=', scope.tenantId)
        .select(['id', 'finished_at', 'stop_reason', 'decision_state_after'])
        
        .where('session_id', '=', input.sessionId)
        .where('id', '=', input.runId),
      { owner: input.leaseOwner, generation: input.leaseGeneration }
    )
      .forNoKeyUpdate()
      .executeTakeFirst()
}

export function lockDelegationAdmissionSession(scope: TenantScope, input: { sessionId: string }) {
  return (scope.trx ?? resolveTenantConnection(scope.tenantId))
    .selectFrom('agent_session')
    .where('tenant_id', '=', scope.tenantId)
    .select([
      'id',
      'tenant_id',
      'session_type',
      'source_entity_type',
      'source_entity_id',
      'agent_id',
      'agent_loop_version',
      'policy_id',
      'session_version',
      'active_run_id',
    ])
    
    .where('id', '=', input.sessionId)
    .forNoKeyUpdate()
    .executeTakeFirst()
}

export function lockDelegationAdmissionRun(scope: TenantScope, input: { sessionId: string; runId: string }) {
  return (scope.trx ?? resolveTenantConnection(scope.tenantId))
    .selectFrom('agent_session_run')
    .where('tenant_id', '=', scope.tenantId)
    .select([
      'id',
      'session_id',
      'tenant_id',
      'agent_loop_version',
      'policy_id',
      'tool_scope_snapshot_json',
      'finished_at',
      'lease_owner',
      'lease_generation',
      'lease_expires_at',
    ])
    
    .where('session_id', '=', input.sessionId)
    .where('id', '=', input.runId)
    .forNoKeyUpdate()
    .executeTakeFirst()
}

export function lockDelegationAdmissionStep(scope: TenantScope, input: { runId: string; stepId: string }) {
  return (scope.trx ?? resolveTenantConnection(scope.tenantId))
    .selectFrom('agent_session_step')
    .where('tenant_id', '=', scope.tenantId)
    .select(['id', 'run_id', 'tenant_id', 'tool_call_id'])
    
    .where('run_id', '=', input.runId)
    .where('id', '=', input.stepId)
    .forUpdate()
    .executeTakeFirst()
}

export function lockRuntimeWaitSession(scope: TenantScope, input: { sessionId: string }) {
  return (scope.trx ?? resolveTenantConnection(scope.tenantId))
      .selectFrom('agent_session')
    .where('tenant_id', '=', scope.tenantId)
      .select([
        'id',
        'session_version',
        'active_run_id',
        'agent_id',
        'agent_loop_version',
        'source_entity_type',
        'source_entity_id',
        'next_recheck_at',
      ])
      
      .where('id', '=', input.sessionId)
      .forNoKeyUpdate()
      .executeTakeFirstOrThrow()
}

export function lockRuntimeWaitRun(scope: TenantScope, input: { sessionId: string; runId: string }) {
  return (scope.trx ?? resolveTenantConnection(scope.tenantId))
      .selectFrom('agent_session_run')
    .where('tenant_id', '=', scope.tenantId)
      .select(['id', 'finished_at', 'lease_owner', 'lease_generation', 'lease_expires_at'])
      
      .where('session_id', '=', input.sessionId)
      .where('id', '=', input.runId)
      .forNoKeyUpdate()
      .executeTakeFirstOrThrow()
}

export function lockRuntimeWaitStep(scope: TenantScope, input: { runId: string; stepId: string }) {
  return (scope.trx ?? resolveTenantConnection(scope.tenantId))
      .selectFrom('agent_session_step')
    .where('tenant_id', '=', scope.tenantId)
      .select(['id', 'tool_call_id', 'tool_key', 'input_hash', 'status'])
      
      .where('run_id', '=', input.runId)
      .where('id', '=', input.stepId)
      .forUpdate()
      .executeTakeFirstOrThrow()
}

export function getSharedWorkOriginSession(scope: TenantScope, input: { sessionId: string }) {
  return (scope.trx ?? resolveTenantConnection(scope.tenantId))
    .selectFrom('agent_session')
    .where('tenant_id', '=', scope.tenantId)
    .select(agentSessionColumns.detail)
    
    .where('id', '=', input.sessionId)
    .executeTakeFirst()
}

export function getSharedWorkOriginRun(scope: TenantScope, input: { sessionId: string; runId: string }) {
  return (scope.trx ?? resolveTenantConnection(scope.tenantId))
    .selectFrom('agent_session_run')
    .where('tenant_id', '=', scope.tenantId)
    .select(agentSessionRunColumns.detail)
    
    .where('session_id', '=', input.sessionId)
    .where('id', '=', input.runId)
    .executeTakeFirst()
}

export function getSharedWorkOriginStep(scope: TenantScope, input: { runId: string; stepId: string }) {
  return (scope.trx ?? resolveTenantConnection(scope.tenantId))
    .selectFrom('agent_session_step')
    .where('tenant_id', '=', scope.tenantId)
    .select(agentSessionStepColumns.detail)
    
    .where('run_id', '=', input.runId)
    .where('id', '=', input.stepId)
    .executeTakeFirst()
}

export function lockSharedWorkOriginSession(scope: TenantScope, input: { sessionId: string }) {
  return (scope.trx ?? resolveTenantConnection(scope.tenantId))
    .selectFrom('agent_session')
    .where('tenant_id', '=', scope.tenantId)
    .select([
      'id',
      'tenant_id',
      'agent_id',
      'agent_loop_version',
      'session_version',
      'status',
      'lock_status',
      'active_run_id',
      'session_type',
      'source_entity_type',
      'source_entity_id',
    ])
    
    .where('id', '=', input.sessionId)
    .forNoKeyUpdate()
    .executeTakeFirst()
}

export function lockSharedWorkOriginRun(scope: TenantScope, input: { sessionId: string; runId: string }) {
  return (scope.trx ?? resolveTenantConnection(scope.tenantId))
    .selectFrom('agent_session_run')
    .where('tenant_id', '=', scope.tenantId)
    .select([
      'id',
      'session_id',
      'tenant_id',
      'lease_owner',
      'lease_generation',
      'lease_expires_at',
      'finished_at',
    ])
    
    .where('session_id', '=', input.sessionId)
    .where('id', '=', input.runId)
    .forNoKeyUpdate()
    .executeTakeFirst()
}

export function lockSharedWorkOriginStep(scope: TenantScope, input: { sessionId: string; runId: string; stepId: string; toolCallId: string; toolKey: "team_work_claim"  }) {
  return (scope.trx ?? resolveTenantConnection(scope.tenantId))
    .selectFrom('agent_session_step')
    .where('tenant_id', '=', scope.tenantId)
    .select(['id', 'tool_call_id', 'tool_key', 'status'])
    
    .where('session_id', '=', input.sessionId)
    .where('run_id', '=', input.runId)
    .where('id', '=', input.stepId)
    .where('tool_call_id', '=', input.toolCallId)
    .where('tool_key', '=', input.toolKey)
    .where('status', '=', 'running')
    .forUpdate()
    .executeTakeFirst()
}

export function lockSharedWorkWakeSession(scope: TenantScope, input: { sessionId: string }) {
  return (scope.trx ?? resolveTenantConnection(scope.tenantId))
    .selectFrom('agent_session')
    .where('tenant_id', '=', scope.tenantId)
    .select(['active_run_id'])
    
    .where('id', '=', input.sessionId)
    .forNoKeyUpdate()
    .executeTakeFirst()
}

export function lockSharedWorkCanonicalTaskSession(scope: TenantScope, input: { taskId: string; employeeId: string }) {
  return (scope.trx ?? resolveTenantConnection(scope.tenantId))
          .selectFrom('agent_session')
    .where('tenant_id', '=', scope.tenantId)
          .select([
            'id',
            'tenant_id',
            'agent_id',
            'agent_loop_version',
            'source_entity_type',
            'source_entity_id',
          ])
          
          .where('session_type', '=', 'task')
          .where('source_entity_type', '=', 'task')
          .where('source_entity_id', '=', input.taskId)
          .where('agent_id', '=', input.employeeId)
          .where('agent_loop_version', '=', 'canonical')
          .forNoKeyUpdate()
          .executeTakeFirst()
}

export function lockEnsuredSharedWorkTaskSession(scope: TenantScope, input: { sessionId: string }) {
  return (scope.trx ?? resolveTenantConnection(scope.tenantId))
          .selectFrom('agent_session')
    .where('tenant_id', '=', scope.tenantId)
          .select([
            'id',
            'tenant_id',
            'agent_id',
            'agent_loop_version',
            'source_entity_type',
            'source_entity_id',
          ])
          
          .where('id', '=', input.sessionId)
          .forNoKeyUpdate()
          .executeTakeFirst()
}

export function getLiveSubprocessPendingInputRun(scope: TenantScope, input: { sessionId: string; runId: string; leaseFence: RepositoryRunLeaseFence | null; observedAt: Date | undefined }) {
  
  return whereRunLeaseHeld(
    (scope.trx ?? resolveTenantConnection(scope.tenantId))
      .selectFrom('agent_session_run')
    .where('tenant_id', '=', scope.tenantId)
      .select('id')
      
      .where('session_id', '=', input.sessionId)
      .where('id', '=', input.runId)
      .where('finished_at', 'is', null),
    input.leaseFence,
    input.observedAt
  ).executeTakeFirst()
}

export function lockSubprocessPendingInputSession(scope: TenantScope, input: { sessionId: string }) {
  
  return (scope.trx ?? resolveTenantConnection(scope.tenantId))
    .selectFrom('agent_session')
    .where('tenant_id', '=', scope.tenantId)
    .select(['id', 'agent_id', 'status', 'lock_status', 'session_version', 'active_run_id'])
    
    .where('id', '=', input.sessionId)
    .forNoKeyUpdate()
    .executeTakeFirst()
}

export function lockSubprocessPendingInputRun(scope: TenantScope, input: { sessionId: string; runId: string; leaseFence: RepositoryRunLeaseFence | null; observedAt: Date | undefined }) {
  
  return whereRunLeaseHeld(
    (scope.trx ?? resolveTenantConnection(scope.tenantId))
      .selectFrom('agent_session_run')
    .where('tenant_id', '=', scope.tenantId)
      .select(['id', 'finished_at'])
      
      .where('session_id', '=', input.sessionId)
      .where('id', '=', input.runId),
    input.leaseFence,
    input.observedAt
  )
    .forNoKeyUpdate()
    .executeTakeFirst()
}

export function lockTerminalSubprocessPendingInputSession(scope: TenantScope, input: { sessionId: string }) {
  
  return (scope.trx ?? resolveTenantConnection(scope.tenantId))
    .selectFrom('agent_session')
    .where('tenant_id', '=', scope.tenantId)
    .select([
      'id',
      'tenant_id',
      'agent_id',
      'session_type',
      'source_entity_type',
      'source_entity_id',
      'status',
      'lock_status',
      'session_version',
      'active_run_id',
    ])
    
    .where('id', '=', input.sessionId)
    .forNoKeyUpdate()
    .executeTakeFirst()
}

export function getTerminalSubprocessPendingInputParentRun(scope: TenantScope, input: { sessionId: string; runId: string }) {
  
  return (scope.trx ?? resolveTenantConnection(scope.tenantId))
    .selectFrom('agent_session_run')
    .where('tenant_id', '=', scope.tenantId)
    .select(['id', 'session_id', 'finished_at'])
    
    .where('session_id', '=', input.sessionId)
    .where('id', '=', input.runId)
    .executeTakeFirst()
}

export function lockTerminalSubprocessPendingInputReceiptRun(scope: TenantScope, input: { sessionId: string; runId: string; leaseOwner: string; leaseGeneration: number }) {
  
  return whereRunLeaseHeld(
    (scope.trx ?? resolveTenantConnection(scope.tenantId))
      .selectFrom('agent_session_run')
    .where('tenant_id', '=', scope.tenantId)
      .select(['id', 'tool_scope_hash', 'tool_scope_snapshot_json'])
      
      .where('session_id', '=', input.sessionId)
      .where('id', '=', input.runId)
      .where('finished_at', 'is', null),
    { owner: input.leaseOwner, generation: input.leaseGeneration }
  )
    .forNoKeyUpdate()
    .executeTakeFirst()
}

export function getProviderAttemptRunIngressDetails(scope: TenantScope, input: { runIds: readonly string[] }) {
  
  return (scope.trx ?? resolveTenantConnection(scope.tenantId))
            .selectFrom('agent_session_run')
    .where('tenant_id', '=', scope.tenantId)
            .select([
              'id',
              'ingress_environment',
              'ingress_release_sha',
              'last_worker_environment',
              'last_worker_release_sha',
            ])
            
            .where('id', 'in', input.runIds)
            .execute()
}

export function getProviderAttemptRunUsageDetails(scope: TenantScope, input: { runIds: readonly string[] }) {
  
  return (scope.trx ?? resolveTenantConnection(scope.tenantId))
      .selectFrom('agent_session_run')
    .where('tenant_id', '=', scope.tenantId)
      .select(['id', 'cumulative_prompt_tokens', 'cumulative_completion_tokens'])
      
      .where('id', 'in', input.runIds)
      .execute()
}

export function lockJournalFinalizerSession(scope: TenantScope, input: { sessionId: string }) {
  
  return (scope.trx ?? resolveTenantConnection(scope.tenantId))
      .selectFrom('agent_session')
    .where('tenant_id', '=', scope.tenantId)
      .select(['id', 'agent_id', 'active_run_id', 'source_entity_type', 'source_entity_id'])
      
      .where('id', '=', input.sessionId)
      .forNoKeyUpdate()
      .executeTakeFirst()
}

export function getCurrentSharedWorkRuntimeFence(scope: TenantScope, input: { sessionId: string; sessionVersion: number; runId: string; leaseOwner: string; leaseGeneration: number; stepId: string; toolCallId: string; toolKey: "team_work_claim" | "team_work_release" }) {
  
  return (scope.trx ?? resolveTenantConnection(scope.tenantId))
      .selectFrom('agent_session as source_session')
    .where('source_session.tenant_id', '=', scope.tenantId)
      .innerJoin('agent_session_run as source_run', (join) =>
        join
          .onRef('source_run.tenant_id', '=', 'source_session.tenant_id')
          .onRef('source_run.session_id', '=', 'source_session.id')
          .onRef('source_run.id', '=', 'source_session.active_run_id')
      )
      .select('source_run.id')
      
      .where('source_session.id', '=', input.sessionId)
      .where('source_session.session_version', '=', input.sessionVersion)
      .where('source_session.status', '=', 'active')
      .where('source_session.lock_status', '=', 'processing')
      .where('source_session.active_run_id', '=', input.runId)
      .where('source_run.id', '=', input.runId)
      .where('source_run.lease_owner', '=', input.leaseOwner)
      .where('source_run.lease_generation', '=', input.leaseGeneration)
      .where('source_run.finished_at', 'is', null)
      .where(sql<boolean>`source_run.lease_expires_at > statement_timestamp()`)
      .where(
        sql<boolean>`EXISTS (
          SELECT 1 FROM public.agent_session_step AS source_step
          WHERE source_step.tenant_id = ${scope.tenantId}::uuid
            AND source_step.session_id = ${input.sessionId}::uuid
            AND source_step.run_id = ${input.runId}::uuid
            AND source_step.id = ${input.stepId}::uuid
            AND source_step.tool_call_id = ${input.toolCallId}
            AND source_step.tool_key = ${input.toolKey}
            AND source_step.status = 'running'
        )`
      )
      .executeTakeFirst()
}

export function settleRuntimeWaitStep(scope: TenantScope, input: { runId: string; stepId: string; toolCallId: string; leaseOwner: string; leaseGeneration: number; writeAt: Date; patch: Updateable<Database["agent_session_step"]> }) {
  
  return (scope.trx ?? resolveTenantConnection(scope.tenantId))
      .updateTable('agent_session_step')
    .where('tenant_id', '=', scope.tenantId)
      .set(input.patch)
      
      .where('run_id', '=', input.runId)
      .where('id', '=', input.stepId)
      .where('tool_call_id', '=', input.toolCallId)
      .where('status', '=', 'running')
      .where((eb) =>
        eb.exists(
          eb
            .selectFrom('agent_session_run as lease')
            .where('lease.tenant_id', '=', scope.tenantId)
            .select('lease.id')
            .whereRef('lease.id', '=', 'agent_session_step.run_id')
            .whereRef('lease.tenant_id', '=', 'agent_session_step.tenant_id')
            .where('lease.finished_at', 'is', null)
            .where('lease.lease_owner', '=', input.leaseOwner)
            .where('lease.lease_generation', '=', input.leaseGeneration)
            .where('lease.lease_expires_at', '>', input.writeAt)
        )
      )
      .returning('id')
      .executeTakeFirst()
}

export function finishRuntimeWaitRun(scope: TenantScope, input: { runId: string; leaseOwner: string; leaseGeneration: number; writeAt: Date; patch: Updateable<Database["agent_session_run"]> }) {
  
  return (scope.trx ?? resolveTenantConnection(scope.tenantId))
      .updateTable('agent_session_run')
    .where('tenant_id', '=', scope.tenantId)
      .set(input.patch)
      .where('id', '=', input.runId)
      .where('finished_at', 'is', null)
      .where('lease_owner', '=', input.leaseOwner)
      .where('lease_generation', '=', input.leaseGeneration)
      .where('lease_expires_at', '>', input.writeAt)
      .returning('id')
      .executeTakeFirst()
}

export function yieldRuntimeWaitSession(scope: TenantScope, input: { sessionId: string; runId: string; sessionVersion: number; patch: Updateable<Database["agent_session"]> }) {
  
  return (scope.trx ?? resolveTenantConnection(scope.tenantId))
      .updateTable('agent_session')
    .where('tenant_id', '=', scope.tenantId)
      .set(input.patch)
      .where('id', '=', input.sessionId)
      
      .where('active_run_id', '=', input.runId)
      .where('session_version', '=', input.sessionVersion)
      .returning('id')
      .executeTakeFirst()
}

export function getProcedureRunToolSnapshot(scope: TenantScope, input: { runId: string; forUpdate?: boolean }) {
  let query = tenantSelect(scope, 'agent_session_run').select('tool_scope_snapshot_json').where('id', '=', input.runId)
  if (input.forUpdate) query = query.forNoKeyUpdate()
  return query.executeTakeFirst()
}

export function writeProcedureRunToolSnapshot(scope: TenantScope, input: { snapshot: Updateable<Database["agent_session_run"]>["tool_scope_snapshot_json"]; runId: string }) {
  
  return (scope.trx ?? resolveTenantConnection(scope.tenantId))
      .updateTable('agent_session_run')
    .where('tenant_id', '=', scope.tenantId)
      .set({ tool_scope_snapshot_json: input.snapshot, updated_at: new Date() })
      
      .where('id', '=', input.runId)
      .execute()
}

export async function listTaskContextRunsPage(scope: TenantScope, input: { sessionId: string }, page: AgentSessionPageInput = {}) {
  const db = scope.trx ?? resolveTenantConnection(scope.tenantId)
  const query = db
    .selectFrom('agent_session_run as run')
    .where('run.tenant_id', '=', scope.tenantId)
    .select(agentSessionRunColumns.detail.map(column => `run.${column}` as const))
    .where('run.session_id', '=', input.sessionId)
    
    .orderBy('run.started_at', 'desc')
  const candidates = db.selectFrom(query.clearSelect().select(['run.id as __repo_id', 'run.started_at as __repo_order_0']).as('repo_candidates')).select(['__repo_id', '__repo_order_0'])
  const ids = await keysetPage({ query: candidates, key: [{ column: '__repo_order_0', direction: 'desc' }, '__repo_id'], after: page.after, size: page.size })
  if (ids.rows.length === 0) return { rows: [], next: ids.next }
  const details = await query.select('run.id as __repo_id').clearLimit().where('run.id', 'in', ids.rows.map(row => row.__repo_id)).execute()
  const byId = new Map(details.map(({ __repo_id, ...row }) => [__repo_id, row]))
  return { rows: ids.rows.flatMap(id => { const row = byId.get(id.__repo_id); return row ? [row] : [] }), next: ids.next }
}

export async function listArtifactFitRevisionStepsPage(scope: TenantScope, input: { runId: string }, page: AgentSessionPageInput = {}) {
  const db = scope.trx ?? resolveTenantConnection(scope.tenantId)
  const query = db
      .selectFrom('agent_session_step')
    .where('tenant_id', '=', scope.tenantId)
      .select(['id', 'error_json'])
      
      .where('run_id', '=', input.runId)
      .where('tool_key', '=', 'artifact_create')
      .where('result_status', '=', 'error')
  const candidates = db.selectFrom(query.clearSelect().select(['id as __repo_id']).as('repo_candidates')).select(['__repo_id'])
  const ids = await keysetPage({ query: candidates, key: ['__repo_id'], after: page.after, size: page.size })
  if (ids.rows.length === 0) return { rows: [], next: ids.next }
  const details = await query.select('id as __repo_id').clearLimit().where('id', 'in', ids.rows.map(row => row.__repo_id)).execute()
  const byId = new Map(details.map(({ __repo_id, ...row }) => [__repo_id, row]))
  return { rows: ids.rows.flatMap(id => { const row = byId.get(id.__repo_id); return row ? [row] : [] }), next: ids.next }
}

export async function listCapabilityRunToolStepsPage(scope: TenantScope, input: { sessionId: string; runId: string; toolKey: string }, page: AgentSessionPageInput = {}) {
  const db = scope.trx ?? resolveTenantConnection(scope.tenantId)
  const query = db.selectFrom('agent_session_step')
    .where('tenant_id', '=', scope.tenantId)
    .select(['input_json', 'normalized_input_json', 'result_json'])
    .where('session_id', '=', input.sessionId)
    .where('run_id', '=', input.runId).where('tool_key', '=', input.toolKey)
    .where('status', '=', 'completed').orderBy('step_index', 'desc')
  const candidates = db.selectFrom(query.clearSelect().select(['id as __repo_id', 'step_index as __repo_order_0']).as('repo_candidates')).select(['__repo_id', '__repo_order_0'])
  const ids = await keysetPage({ query: candidates, key: [{ column: '__repo_order_0', direction: 'desc' }, '__repo_id'], after: page.after, size: page.size })
  if (ids.rows.length === 0) return { rows: [], next: ids.next }
  const details = await query.select('id as __repo_id').clearLimit().where('id', 'in', ids.rows.map(row => row.__repo_id)).execute()
  const byId = new Map(details.map(({ __repo_id, ...row }) => [__repo_id, row]))
  return { rows: ids.rows.flatMap(id => { const row = byId.get(id.__repo_id); return row ? [row] : [] }), next: ids.next }
}

export async function listKnowledgeRememberChatProofsPage(scope: TenantScope, input: { sessionId: string; runId: string; turnId: string; threadId: string; userId: string; sourceMessageId: string }, page: AgentSessionPageInput = {}) {
  const db = scope.trx ?? resolveTenantConnection(scope.tenantId)
  const query = db
    .selectFrom('agent_session_step as step')
    .where('step.tenant_id', '=', scope.tenantId)
    .innerJoin('agent_session_run as run', 'run.id', 'step.run_id')
    .innerJoin('chat_turn as turn', 'turn.id', 'run.chat_turn_id')
    .innerJoin('chat_messages as source', 'source.id', 'turn.user_message_id')
    .select([
      'step.tenant_id as step_tenant_id',
      'step.session_id as step_session_id',
      'step.run_id as step_run_id',
      'step.status as step_status',
      'step.tool_key as step_tool_key',
      'step.result_status as result_status',
      'step.input_json as input_json',
      'step.result_json as result_json',
      'turn.id as turn_id',
      'turn.tenant_id as turn_tenant_id',
      'turn.requested_by_user_id as requested_by_user_id',
      'turn.user_message_id as user_message_id',
      'turn.thread_id as turn_thread_id',
      'source.id as source_message_id',
      'source.thread_id as source_thread_id',
      'source.role as source_role',
      'source.content as source_content',
      'source.superseded_by_message_id as superseded_by_message_id',
      'source.ai_context_enabled as ai_context_enabled',
    ])
    
    .where('step.session_id', '=', input.sessionId)
    .where('step.run_id', '=', input.runId)
    .where('step.tool_key', 'in', ['knowledge_remember', 'knowledge_correct'])
    .where('step.status', '=', 'completed')
    .where('step.result_status', '=', 'success')
    .where('run.tenant_id', '=', scope.tenantId)
    .where('run.session_id', '=', input.sessionId)
    .where('turn.tenant_id', '=', scope.tenantId)
    .where('turn.id', '=', input.turnId)
    .where('turn.thread_id', '=', input.threadId)
    .where('turn.requested_by_user_id', '=', input.userId)
    .where('turn.user_message_id', '=', input.sourceMessageId)
    .where('source.role', '=', 'user')
    .where('source.deleted_at', 'is', null)
    .where('source.superseded_by_message_id', 'is', null)
    .where('source.ai_context_enabled', '=', true)
    .orderBy('step.step_index', 'asc')
  const candidates = db.selectFrom(query.clearSelect().select(['step.id as __repo_id', 'step.step_index as __repo_order_0']).as('repo_candidates')).select(['__repo_id', '__repo_order_0'])
  const ids = await keysetPage({ query: candidates, key: [{ column: '__repo_order_0', direction: 'asc' }, '__repo_id'], after: page.after, size: page.size })
  if (ids.rows.length === 0) return { rows: [], next: ids.next }
  const details = await query.select('step.id as __repo_id').clearLimit().where('step.id', 'in', ids.rows.map(row => row.__repo_id)).execute()
  const byId = new Map(details.map(({ __repo_id, ...row }) => [__repo_id, row]))
  return { rows: ids.rows.flatMap(id => { const row = byId.get(id.__repo_id); return row ? [row] : [] }), next: ids.next }
}

export async function listPresentationCompletionRefusalsPage(scope: TenantScope, input: { sessionId: string; runId: string }, page: AgentSessionPageInput = {}) {
  const db = scope.trx ?? resolveTenantConnection(scope.tenantId)
  const query = db.selectFrom('agent_session_step')
    .where('tenant_id', '=', scope.tenantId)
    .select(['result_json'])
    .where('session_id', '=', input.sessionId).where('run_id', '=', input.runId)
    .where('tool_key', '=', 'chat_message_create').where('result_status', '=', 'error')
    .orderBy('step_index', 'desc')
  const candidates = db.selectFrom(query.clearSelect().select(['id as __repo_id', 'step_index as __repo_order_0']).as('repo_candidates')).select(['__repo_id', '__repo_order_0'])
  const ids = await keysetPage({ query: candidates, key: [{ column: '__repo_order_0', direction: 'desc' }, '__repo_id'], after: page.after, size: page.size })
  if (ids.rows.length === 0) return { rows: [], next: ids.next }
  const details = await query.select('id as __repo_id').clearLimit().where('id', 'in', ids.rows.map(row => row.__repo_id)).execute()
  const byId = new Map(details.map(({ __repo_id, ...row }) => [__repo_id, row]))
  return { rows: ids.rows.flatMap(id => { const row = byId.get(id.__repo_id); return row ? [row] : [] }), next: ids.next }
}

export async function listTaskDraftDeliveryReceiptsPage(scope: TenantScope, input: { sessionId: string; runId: string }, page: AgentSessionPageInput = {}) {
  const db = scope.trx ?? resolveTenantConnection(scope.tenantId)
  const query = db.selectFrom('agent_session_step')
    .where('tenant_id', '=', scope.tenantId).select('result_json')
            .where('session_id', '=', input.sessionId)
            .where('run_id', '=', input.runId).where('tool_key', '=', 'email_draft_create')
            .where('status', '=', 'completed').where('result_status', '=', 'success')
  const candidates = db.selectFrom(query.clearSelect().select(['id as __repo_id']).as('repo_candidates')).select(['__repo_id'])
  const ids = await keysetPage({ query: candidates, key: ['__repo_id'], after: page.after, size: page.size })
  if (ids.rows.length === 0) return { rows: [], next: ids.next }
  const details = await query.select('id as __repo_id').clearLimit().where('id', 'in', ids.rows.map(row => row.__repo_id)).execute()
  const byId = new Map(details.map(({ __repo_id, ...row }) => [__repo_id, row]))
  return { rows: ids.rows.flatMap(id => { const row = byId.get(id.__repo_id); return row ? [row] : [] }), next: ids.next }
}

export async function listArgumentRepairWorkspaceHistoryPage(scope: TenantScope, input: { sessionId: string; threadId: string; userId: string; token: string }, page: AgentSessionPageInput = {}) {
  const db = scope.trx ?? resolveTenantConnection(scope.tenantId)
  const query = db.selectFrom('agent_session_step as step')
    .where('step.tenant_id', '=', scope.tenantId)
      .innerJoin('agent_session_run as history_run', join => join
        .onRef('history_run.id', '=', 'step.run_id').onRef('history_run.tenant_id', '=', 'step.tenant_id')
        .onRef('history_run.session_id', '=', 'step.session_id'))
      .innerJoin('chat_turn as history_turn', join => join
        .onRef('history_turn.id', '=', 'history_run.chat_turn_id').onRef('history_turn.tenant_id', '=', 'history_run.tenant_id')
        .onRef('history_turn.agent_session_id', '=', 'history_run.session_id'))
      .select(['step.normalized_input_json', 'step.input_json', 'step.result_json'])
      .where('step.session_id', '=', input.sessionId)
      .where('step.tool_key', '=', 'workspace_read').where('step.result_status', '=', 'success')
      .where('step.status', '=', 'completed').where('step.completed_at', 'is not', null)
      .where('history_turn.thread_id', '=', input.threadId)
      .where('history_turn.requested_by_user_id', '=', input.userId)
      // Only a transfer-size prefilter. The structured continuation check below owns admission.
      .where(sql<boolean>`strpos(step.result_json::text, ${input.token}) > 0`)
  const candidates = db.selectFrom(query.clearSelect().select(['step.id as __repo_id']).as('repo_candidates')).select(['__repo_id'])
  const ids = await keysetPage({ query: candidates, key: ['__repo_id'], after: page.after, size: page.size })
  if (ids.rows.length === 0) return { rows: [], next: ids.next }
  const details = await query.select('step.id as __repo_id').clearLimit().where('step.id', 'in', ids.rows.map(row => row.__repo_id)).execute()
  const byId = new Map(details.map(({ __repo_id, ...row }) => [__repo_id, row]))
  return { rows: ids.rows.flatMap(id => { const row = byId.get(id.__repo_id); return row ? [row] : [] }), next: ids.next }
}

export async function getLatestSourceBoundSession(scope: TenantScope, input: { sessionId?: string; agentId?: string | null; sessionType?: 'chat'; sourceEntityType: 'chat_thread' | 'task'; sourceEntityId: string }) {
  let query = (scope.trx ?? resolveTenantConnection(scope.tenantId))
    .selectFrom('agent_session as session').where('session.tenant_id', '=', scope.tenantId)
    .leftJoin('agent as agent', 'agent.id', 'session.agent_id')
    .select([
      'session.id',
      'session.tenant_id',
      'session.session_type',
      'session.source_entity_type',
      'session.source_entity_id',
      'session.agent_id',
      'session.agent_loop_version',
      'session.policy_id',
      'session.model_id',
      'session.status',
      'session.decision_state',
      'session.awaiting_input',
      'session.last_prompt_hash',
      'session.last_action_log_id',
      'session.next_recheck_at',
      'session.lock_status',
      'session.session_version',
      'session.active_run_id',
      'session.lock_acquired_at',
      'session.lock_expires_at',
      'session.last_task_snapshot_hash',
      'session.last_task_snapshot_at',
      'session.cumulative_prompt_tokens',
      'session.cumulative_completion_tokens',
      'session.compaction_generation',
      'session.last_compacted_at',
      'session.failure_fingerprint',
      'session.consecutive_failures',
      'session.last_forced_yield_reason',
      'session.active_tool_scope_hash',
      'session.focus_subtask_id',
      'session.focus_subtask_title',
      'session.created_at',
      'session.updated_at',
      'agent.name as agent_name',
      'agent.display_name as agent_display_name',
      'agent.role as agent_role',
      'agent.role_name as agent_role_name',
      'agent.avatar_url as agent_avatar_url',
    ])
    .where('session.source_entity_type', '=', input.sourceEntityType)
    .where('session.source_entity_id', '=', input.sourceEntityId)
    .orderBy('session.updated_at', 'desc')
    .limit(1)

  if (input.sessionType !== undefined) {
    query = query.where('session.session_type', '=', input.sessionType)
  }

  if (input.sessionId) query = query.where('session.id', '=', input.sessionId)
  if (input.agentId) {
    query = query.where('session.agent_id', '=', input.agentId)
  }

  const row = await query.executeTakeFirst()
  return row ?? null
}

export function inactiveBudgetAttemptRunPredicate(observedAt: Date) {
  return sql<boolean>`NOT EXISTS (SELECT 1 FROM public.agent_session_run AS run
    WHERE run.tenant_id=a.tenant_id AND run.id::text=a.run_id
      AND run.finished_at IS NULL AND run.lease_expires_at > ${observedAt}::timestamptz)`
}

export function sharedWorkRuntimeFencePredicate(input: {
  tenantId: string
  sessionId: string
  sessionVersion: number
  runId: string
  leaseOwner: string
  leaseGeneration: number
  stepId: string
  toolCallId: string
  toolKey: 'team_work_claim' | 'team_work_release'
}) {
  return sql<boolean>`EXISTS (
    SELECT 1
    FROM public.agent_session AS source_session
    INNER JOIN public.agent_session_run AS source_run
      ON source_run.tenant_id = source_session.tenant_id
     AND source_run.session_id = source_session.id
     AND source_run.id = source_session.active_run_id
    WHERE source_session.tenant_id = ${input.tenantId}::uuid
      AND source_session.id = ${input.sessionId}::uuid
      AND source_session.session_version = ${input.sessionVersion}
      AND source_session.status = 'active'
      AND source_session.lock_status = 'processing'
      AND source_session.active_run_id = ${input.runId}::uuid
      AND source_run.id = ${input.runId}::uuid
      AND source_run.lease_owner = ${input.leaseOwner}
      AND source_run.lease_generation = ${input.leaseGeneration}::bigint
      AND source_run.finished_at IS NULL
      AND source_run.lease_expires_at > statement_timestamp()
      AND EXISTS (
        SELECT 1
        FROM public.agent_session_step AS source_step
        WHERE source_step.tenant_id = ${input.tenantId}::uuid
          AND source_step.session_id = ${input.sessionId}::uuid
          AND source_step.run_id = ${input.runId}::uuid
          AND source_step.id = ${input.stepId}::uuid
          AND source_step.tool_call_id = ${input.toolCallId}
          AND source_step.tool_key = ${input.toolKey}
          AND source_step.status = 'running'
      )
  )`
}


export function measureTaskDailySessionRuns(scope: TenantScope, taskId: string, defaultTimeZone: string) {
  return sql<{
    started_runs: number | string
    local_day_started_at: Date
    local_day_ends_at: Date
  }>`
    WITH run_clock AS (
      SELECT COALESCE(
        (SELECT name FROM pg_timezone_names WHERE name = creator.timezone LIMIT 1),
        ${defaultTimeZone}
      ) AS timezone
      FROM task
      LEFT JOIN user_profiles AS creator
        ON creator.tenant_id = task.tenant_id
       AND creator.id = task.created_by_user_profile_id
      WHERE task.tenant_id = ${scope.tenantId}::uuid
        AND task.id = ${taskId}::uuid
    ), bounds AS (
      SELECT
        date_trunc('day', statement_timestamp() AT TIME ZONE timezone)
          AT TIME ZONE timezone AS local_day_started_at,
        (date_trunc('day', statement_timestamp() AT TIME ZONE timezone) + interval '1 day')
          AT TIME ZONE timezone AS local_day_ends_at
      FROM run_clock
    )
    SELECT
      count(run.id)::int AS started_runs,
      bounds.local_day_started_at,
      bounds.local_day_ends_at
    FROM bounds
    LEFT JOIN agent_session AS session
      ON session.tenant_id = ${scope.tenantId}::uuid
     AND session.source_entity_type = 'task'
     AND session.source_entity_id = ${taskId}::uuid
    LEFT JOIN agent_session_run AS run
      ON run.tenant_id = session.tenant_id
     AND run.session_id = session.id
     AND run.started_at >= bounds.local_day_started_at
     AND run.started_at < bounds.local_day_ends_at
    GROUP BY bounds.local_day_started_at, bounds.local_day_ends_at
  `.execute(scope.trx ?? resolveTenantConnection(scope.tenantId))
}

type ConnectorPersistedAgentRun = {
  session_id: string
  source_entity_type: string
  source_entity_id: string
  agent_id: string
  active_run_id: string | null
  finished_at: Date | string | null
  chat_turn_id: string | null
  requested_by_user_id: string | null
  thread_id: string | null
  thread_owner_user_id: string | null
  thread_visibility: string | null
  thread_hat_id: string | null
}

export function getConnectorPersistedAgentRun(scope: TenantScope, input: { runId: string; sessionId: string; agentId: string }) {
  return sql<ConnectorPersistedAgentRun>`
      SELECT run.session_id::text AS session_id,
        session.source_entity_type,
        session.source_entity_id::text AS source_entity_id,
        session.agent_id::text AS agent_id,
        session.active_run_id::text AS active_run_id,
        run.finished_at,
        run.chat_turn_id::text AS chat_turn_id,
        turn.requested_by_user_id::text AS requested_by_user_id,
        turn.thread_id::text AS thread_id,
        thread.owner_user_id::text AS thread_owner_user_id,
        thread.visibility AS thread_visibility,
        thread.hat_id::text AS thread_hat_id
      FROM public.agent_session_run AS run
      JOIN public.agent_session AS session
        ON session.tenant_id = run.tenant_id
       AND session.id = run.session_id
      LEFT JOIN public.chat_turn AS turn
        ON turn.tenant_id = run.tenant_id
       AND turn.id = run.chat_turn_id
       AND turn.agent_session_id = session.id
       AND turn.active_run_id = run.id
      LEFT JOIN public.chat_threads AS thread
        ON thread.tenant_id = turn.tenant_id
       AND thread.id = turn.thread_id
      WHERE run.tenant_id = ${scope.tenantId}::uuid
        AND run.id = ${input.runId}::uuid
        AND run.session_id = ${input.sessionId}::uuid
        AND run.finished_at IS NULL
        AND session.active_run_id = run.id
        AND session.status = 'active'
        AND session.agent_id = ${input.agentId}::uuid
      LIMIT 1
    `.execute(scope.trx ?? resolveTenantConnection(scope.tenantId))
}

export function getDelegationCurrentAgentRunLease(scope: TenantScope, input: { sessionId: string; runId: string; leaseOwner: string; leaseGeneration: number }) {
  return sql<{ alive: boolean }>`
    SELECT EXISTS (
      SELECT 1
      FROM public.agent_session_run
      WHERE tenant_id = ${scope.tenantId}
        AND session_id = ${input.sessionId}
        AND id = ${input.runId}
        AND finished_at IS NULL
        AND lease_owner = ${input.leaseOwner}
        AND lease_generation = ${input.leaseGeneration}
        AND lease_expires_at > statement_timestamp()
    ) AS alive
  `.execute(scope.trx ?? resolveTenantConnection(scope.tenantId))
}

type RepositoryTaskStatusMoveParams = {
  tenantId: string
  taskId: string
  agentId: string
}

/** Shared actor-aware successful-step query used by trigger and final-result lifecycle checks. */
function taskStatusMoveRepositoryQuery(scope: TenantScope, params: RepositoryTaskStatusMoveParams, sessionId?: string, chat = false) {
  let query = (scope.trx ?? resolveTenantConnection(scope.tenantId))
    .selectFrom('agent_session_step as step').where('step.tenant_id', '=', scope.tenantId)
    .innerJoin('agent_session as session', (join) =>
      join
        .onRef('session.id', '=', 'step.session_id')
        .onRef('session.tenant_id', '=', 'step.tenant_id')
    )
    .where('session.tenant_id', '=', scope.tenantId)
    .where('session.session_type', '=', chat ? 'chat' : 'task')
    .where('session.source_entity_type', '=', chat ? 'chat_thread' : 'task')
    .where('session.agent_id', '=', params.agentId)
    .where('step.tool_key', '=', 'task_status_move')
    .where('step.status', '=', 'completed')
    .where('step.result_status', '=', 'success')
    .where('step.completed_at', 'is not', null)
    .where(
      sql<boolean>`step.normalized_input_json -> 'task_ids' @> ${JSON.stringify([params.taskId])}::jsonb`
    )
  if (!chat) query = query.where('session.source_entity_id', '=', params.taskId)
  if (sessionId) query = query.where('session.id', '=', sessionId)
  return query
}



export async function getLatestSuccessfulTaskStatusMoveAt(scope: TenantScope, params: RepositoryTaskStatusMoveParams) {
  const row = await taskStatusMoveRepositoryQuery(scope, params)
    .select('step.completed_at')
    .orderBy('step.completed_at', 'desc')
    .limit(1)
    .executeTakeFirst()
  return row?.completed_at ?? null
}

export async function listProvenTaskStatusMoveAttributionsPage(scope: TenantScope, params: RepositoryTaskStatusMoveParams & { sessionId: string; after?: Date; mustSpanAt?: Date; chat?: boolean }, page: AgentSessionPageInput = {}) {
  let query = taskStatusMoveRepositoryQuery(scope, params, params.sessionId, params.chat)
    .innerJoin('agent_session_run as run', (join) =>
      join
        .onRef('run.id', '=', 'step.run_id')
        .onRef('run.session_id', '=', 'session.id')
        .onRef('run.tenant_id', '=', 'session.tenant_id')
    )
    .leftJoin('chat_turn as status_turn', (join) => join
      .onRef('status_turn.id', '=', 'run.chat_turn_id')
      .onRef('status_turn.agent_session_id', '=', 'session.id')
      .onRef('status_turn.tenant_id', '=', 'session.tenant_id'))
    .leftJoin('chat_threads as status_thread', (join) => join
      .onRef('status_thread.id', '=', 'status_turn.thread_id')
      .onRef('status_thread.tenant_id', '=', 'session.tenant_id'))
    .innerJoin('audit_revisions as revision', (join) =>
      join
        .on('revision.table_name', '=', 'task')
        .on('revision.record_pk', '=', params.taskId)
        .on('revision.op', '=', 'U')
        // TaskService sets completed_at on done and clears it when reopening. Chat authorship
        // admits that exact clear only; Task lifecycle proof keeps its existing done-only rule.
        // Content edits and arbitrary completion dates never prove a status move.
        .on(
          sql<boolean>`revision.changed_fields @> ARRAY['status']::text[]
            AND revision.changed_fields <@ ARRAY['status', 'updated_at', 'completed_at']::text[]
            AND revision.after ->> 'status' = step.normalized_input_json ->> 'status'
            AND (NOT (revision.changed_fields @> ARRAY['completed_at']::text[]) OR (
              revision.after ->> 'status' = 'done'
              AND jsonb_typeof(revision.after -> 'completed_at') = 'string'
              AND (revision.after ->> 'completed_at')::timestamptz >= step.started_at
              AND (revision.after ->> 'completed_at')::timestamptz <= step.completed_at
            ) OR (
              ${params.chat === true}
              AND revision.before ->> 'status' = 'done'
              AND revision.after ->> 'status' <> 'done'
              AND jsonb_typeof(revision.before -> 'completed_at') = 'string'
              AND revision.after -> 'completed_at' = 'null'::jsonb
            ))`
        )
    )
    .innerJoin('audit_activity as activity', (join) =>
      join
        .onRef('activity.id', '=', 'revision.activity_id')
        .onRef('activity.tenant_id', '=', 'revision.tenant_id')
    )
    .select([
      'activity.id as activityId',
      'revision.id as revisionId',
      'step.id as stepId',
      'session.agent_id as agentId',
      'activity.created_at as auditAt',
      'step.started_at as stepStartedAt',
      'step.completed_at as stepCompletedAt',
      sql<string | null>`CASE WHEN session.session_type = 'chat'
        THEN status_turn.requested_by_user_id::text ELSE NULL END`.as('requesterUserId'),
    ])
    .where('run.tenant_id', '=', scope.tenantId)
    .where('run.session_id', '=', params.sessionId)
    .where('step.started_at', 'is not', null)
    .where('revision.tenant_id', '=', scope.tenantId)
    .where('activity.tenant_id', '=', scope.tenantId)
    .where('activity.actor_type', '=', 'ai_employee')
    .where('activity.actor_id', '=', params.agentId)
    .where('activity.source', '=', 'canonical-agent')
    .where('activity.action', '=', 'update')
    .where('activity.status', '=', 'success')
    .where('activity.entity_type', '=', 'task')
    .where('activity.entity_id', '=', params.taskId)
    // Match the privacy loader's journal rule: an agent audit already backed by a CoreEngine
    // command is not present in its author list and therefore cannot be an author to subtract.
    .where(
      sql<boolean>`not exists (
        select 1 from audit_activity as journal
        where journal.tenant_id = activity.tenant_id
          and journal.trace_id = activity.trace_id
          and journal.actor_id = activity.actor_id
          and journal.entity_type = 'coreengine_command'
          and journal.source like 'coreengine:%'
          and abs(extract(epoch from (journal.created_at - activity.created_at))) < 120
      )`
    )
    .whereRef('activity.created_at', '>=', 'step.started_at')
    .whereRef('activity.created_at', '<=', 'step.completed_at')
    .orderBy('step.completed_at', 'desc')
    .orderBy('activity.created_at', 'desc')


  if (params.chat) {
    // The requester comes from the authenticated turn, never an actor header or tool argument.
    query = query.where('status_turn.requested_by_user_id', 'is not', null)
      .where(sql<boolean>`session.source_entity_id::text = status_thread.id::text`)
  }
  if (params.after) {
    query = query.where('activity.created_at', '>', params.after)
  }
  if (params.mustSpanAt) {
    query = query
      .where('run.started_at', '<=', params.mustSpanAt)
      .where((eb) =>
        eb.or([eb('run.finished_at', 'is', null), eb('run.finished_at', '>=', params.mustSpanAt!)])
      )
  }

  const candidates = (scope.trx ?? resolveTenantConnection(scope.tenantId)).selectFrom(query.as('repo_candidates')).select(['activityId', 'revisionId', 'stepId', 'agentId', 'auditAt', 'stepStartedAt', 'stepCompletedAt', 'requesterUserId'])
  return keysetPage({ query: candidates, key: [{ column: 'stepCompletedAt', direction: 'desc' }, { column: 'auditAt', direction: 'desc' }, 'revisionId', 'stepId'], after: page.after, size: page.size })
}

export async function listTaskHumanAuthorProofStepsPage(scope: TenantScope, input: { taskId: string; proofTools: readonly string[] }, page: AgentSessionPageInput = {}) {
  const db = scope.trx ?? resolveTenantConnection(scope.tenantId)
  const query = db
    .selectFrom('agent_session_step as step')
    .where('step.tenant_id', '=', scope.tenantId)
    .innerJoin('agent_session as session', (join: any) => join
      .onRef('session.id', '=', 'step.session_id')
      .onRef('session.tenant_id', '=', 'step.tenant_id'))
    .select([
      'step.id as step_id',
      'step.run_id as run_id',
      'step.status as step_status',
      'step.started_at as started_at',
      'step.completed_at as completed_at',
      'step.tool_key as tool_key',
      'session.id as session_id',
      'session.agent_id as agent_id',
      'session.source_entity_type as source_entity_type',
      sql<unknown>`step.normalized_input_json -> 'task_ids'`.as('status_task_ids'),
      sql<string | null>`step.result_json ->> 'tool_result'`.as('tool_result'),
      'step.created_at as created_at',
    ])
    
    .where('step.tenant_id', '=', scope.tenantId)
    .where((eb: any) => eb.or([
      eb.and([eb('session.source_entity_type', '=', 'task'), eb('session.source_entity_id', '=', input.taskId)]),
      eb.and([
        eb('session.session_type', '=', 'chat'), eb('session.source_entity_type', '=', 'chat_thread'),
        eb('step.tool_key', '=', 'task_status_move'),
        sql<boolean>`(step.normalized_input_json -> 'task_ids' @> ${JSON.stringify([input.taskId])}::jsonb
          OR EXISTS (SELECT 1 FROM task AS status_target
            WHERE status_target.tenant_id = ${scope.tenantId} AND status_target.parent_task_id = ${input.taskId}
              AND step.normalized_input_json -> 'task_ids' @> jsonb_build_array(status_target.id::text)))`,
      ]),
    ]))
    .where('step.result_status', '=', 'success')
    .where('step.tool_key', 'in', input.proofTools)
    .orderBy('step.created_at', 'asc')
  const candidates = db.selectFrom(query.clearSelect().select(['step.id as __repo_id', 'step.created_at as __repo_order_0']).as('repo_candidates')).select(['__repo_id', '__repo_order_0'])
  const ids = await keysetPage({ query: candidates, key: [{ column: '__repo_order_0', direction: 'asc' }, '__repo_id'], after: page.after, size: page.size })
  if (ids.rows.length === 0) return { rows: [], next: ids.next }
  const details = await query.select('step.id as __repo_id').clearLimit().where('step.id', 'in', ids.rows.map(row => row.__repo_id)).execute()
  const byId = new Map(details.map(({ __repo_id, ...row }) => [__repo_id, row]))
  return { rows: ids.rows.flatMap(id => { const row = byId.get(id.__repo_id); return row ? [row] : [] }), next: ids.next }
}

export async function listEvidenceResearchHistoryStepsPage(scope: TenantScope, input: { sessionId: string; runId: string }, page: AgentSessionPageInput = {}) {
  const db = scope.trx ?? resolveTenantConnection(scope.tenantId)
  const query = db
    .selectFrom('agent_session_step')
    .where('tenant_id', '=', scope.tenantId)
    .select(['result_json', 'normalized_input_json'])
    
    .where('session_id', '=', input.sessionId)
    .where('tool_key', 'in', withLegacyToolNames(['evidence_research_start']))
    .where('result_status', '=', 'success')
    .where('run_id', '=', input.runId)
    .orderBy('step_index', 'desc').orderBy('created_at', 'desc')
  const candidates = db.selectFrom(query.clearSelect().select(['id as __repo_id', 'step_index as __repo_order_0', 'created_at as __repo_order_1']).as('repo_candidates')).select(['__repo_id', '__repo_order_0', '__repo_order_1'])
  const ids = await keysetPage({ query: candidates, key: [{ column: '__repo_order_0', direction: 'desc' }, { column: '__repo_order_1', direction: 'desc' }, '__repo_id'], after: page.after, size: page.size })
  if (ids.rows.length === 0) return { rows: [], next: ids.next }
  const details = await query.select('id as __repo_id').clearLimit().where('id', 'in', ids.rows.map(row => row.__repo_id)).execute()
  const byId = new Map(details.map(({ __repo_id, ...row }) => [__repo_id, row]))
  return { rows: ids.rows.flatMap(id => { const row = byId.get(id.__repo_id); return row ? [row] : [] }), next: ids.next }
}

export function getSessionPrincipalMailMarkerSummary(scope: TenantScope, sessionId: string) {
      const marker = sql`marker_step.result_json #> '{runtime_references,principal_mail_read}'`
      const reader = sql`case when jsonb_typeof(${marker} -> 'auth_user_id') = 'string'
        then nullif(btrim(${marker} ->> 'auth_user_id'), '') else null end`
      return (scope.trx ?? resolveTenantConnection(scope.tenantId)).selectFrom('agent_session_step as marker_step').where('marker_step.tenant_id', '=', scope.tenantId)
        .select([
          sql<number | string>`count(*)`.as('marker_count'), sql<number | string>`count(distinct ${reader})`.as('known_readers_count'),
          sql<string | null>`min(${reader})`.as('known_reader'),
          sql<boolean>`bool_or(${reader} is null or ${marker} ->> 'unconfirmed_legacy_mail' = 'true')`.as('has_unknown'),
          sql<boolean>`bool_or(${marker} ->> 'conflicting_readers' = 'true')`.as('conflicting_readers'),
          sql<string | null>`max(${marker} ->> 'legacy_reread_at')`.as('legacy_reread_at'),
        ])
        .where('marker_step.session_id', '=', sessionId)
        .where(sql<boolean>`${marker} is not null`)
        .executeTakeFirst()

}

export async function listSessionPrincipalMailHistoryPage(scope: TenantScope, sessionId: string, mailTools: readonly string[], page: AgentSessionPageInput = {}) {
  const db = scope.trx ?? resolveTenantConnection(scope.tenantId)
  const marker = sql<number>`CASE WHEN (result_json -> 'runtime_references' ? 'principal_mail_read') IS NULL THEN 2 WHEN (result_json -> 'runtime_references' ? 'principal_mail_read') THEN 1 ELSE 0 END`
  const query = db
      .selectFrom('agent_session_step').where('tenant_id', '=', scope.tenantId)
      .select([
        sql<unknown>`result_json -> 'runtime_references' -> 'principal_mail_read'`.as(
          'principal_mail_read'
        ),
        sql<boolean>`result_json -> 'runtime_references' ? 'principal_mail_read'`.as(
          'has_principal_mail_read'
        ),
        'tool_key',
        'normalized_input_json',
        'result_status',
        sql<boolean>`result_json ? 'tool_result'`.as('has_tool_result'),
        sql<unknown>`result_json ->> 'tool_result'`.as('tool_result'),
      ])
      .where('session_id', '=', sessionId)
      .where(
        sql<boolean>`(
          (result_json -> 'runtime_references' ? 'principal_mail_read')
          or (
            result_status = 'success'
            and (
              tool_key = any(${mailTools}::text[])
              or (tool_key = 'workspace_read' and normalized_input_json ->> 'domain' = 'email')
            )
          )
        )`
      )
      .orderBy(sql`(result_json -> 'runtime_references' ? 'principal_mail_read')`, 'desc')
      
  const candidates = db.selectFrom(query.clearSelect().select(['id', marker.as('__repo_marker')]).as('principal_candidates')).select(['id', '__repo_marker'])
  const ids = await keysetPage({ query: candidates, key: [{ column: '__repo_marker', direction: 'desc' }, 'id'], after: page.after, size: page.size })
  if (!ids.rows.length) return { rows: [], next: ids.next }
  const details = await query.select('id').where('id', 'in', ids.rows.map(row => row.id)).execute()
  const byId = new Map(details.map(row => [row.id, row]))
  return { rows: ids.rows.flatMap(id => { const row = byId.get(id.id); return row ? [row] : [] }), next: ids.next }
}

export async function listCoreFinalizerProofStepsPage(scope: TenantScope, input: { sessionId: string; runId: string; toolCallId: string; idempotencyKey: string; actionLogId: string ; stepId?: string }, page: AgentSessionPageInput = {}) {
  const db = scope.trx ?? resolveTenantConnection(scope.tenantId)
  const query = db
      .selectFrom('agent_session_step')
    .where('tenant_id', '=', scope.tenantId)
      .select([
        'id',
        'status',
        'result_status',
        'tool_call_id',
        'tool_key',
        'core_engine_idempotency_key',
        'action_log_id',
        'result_json',
      ])
      
      .where('session_id', '=', input.sessionId)
      .where('run_id', '=', input.runId)
      .where('tool_call_id', '=', input.toolCallId)
      .where('tool_key', '=', 'chat_message_create')
      .where('core_engine_idempotency_key', '=', input.idempotencyKey)
      .where('action_log_id', '=', input.actionLogId)
      .where('status', '=', 'completed')
      .where('result_status', '=', 'success')
      .forUpdate()
      .where((eb) => input.stepId ? eb('id', '=', input.stepId) : sql<boolean>`true`)
  const candidates = db.selectFrom(query.clearSelect().select(['id as __repo_id']).as('repo_candidates')).select(['__repo_id'])
  const ids = await keysetPage({ query: candidates, key: ['__repo_id'], after: page.after, size: page.size })
  if (ids.rows.length === 0) return { rows: [], next: ids.next }
  const details = await query.select('id as __repo_id').clearLimit().where('id', 'in', ids.rows.map(row => row.__repo_id)).execute()
  const byId = new Map(details.map(({ __repo_id, ...row }) => [__repo_id, row]))
  return { rows: ids.rows.flatMap(id => { const row = byId.get(id.__repo_id); return row ? [row] : [] }), next: ids.next }
}

export async function listJournalFinalizerProofStepsPage(scope: TenantScope, input: { sessionId: string; runId: string; toolCallId: string; idempotencyKey: string; actionLogId: string ; stepId?: string }, page: AgentSessionPageInput = {}) {
  const db = scope.trx ?? resolveTenantConnection(scope.tenantId)
  const query = db
      .selectFrom('agent_session_step')
    .where('tenant_id', '=', scope.tenantId)
      .select([
        'id',
        'action_log_id',
        'core_engine_idempotency_key',
        'result_json',
        'status',
        'result_status',
      ])
      
      .where('session_id', '=', input.sessionId)
      .where('run_id', '=', input.runId)
      .where('tool_call_id', '=', input.toolCallId)
      .where('tool_key', '=', 'chat_message_create')
      .where('core_engine_idempotency_key', '=', input.idempotencyKey)
      .where('status', '=', 'completed')
      .where('result_status', '=', 'success')
      .where('action_log_id', '=', input.actionLogId)
      .forUpdate()
      .where((eb) => input.stepId ? eb('id', '=', input.stepId) : sql<boolean>`true`)
  const candidates = db.selectFrom(query.clearSelect().select(['id as __repo_id']).as('repo_candidates')).select(['__repo_id'])
  const ids = await keysetPage({ query: candidates, key: ['__repo_id'], after: page.after, size: page.size })
  if (ids.rows.length === 0) return { rows: [], next: ids.next }
  const details = await query.select('id as __repo_id').clearLimit().where('id', 'in', ids.rows.map(row => row.__repo_id)).execute()
  const byId = new Map(details.map(({ __repo_id, ...row }) => [__repo_id, row]))
  return { rows: ids.rows.flatMap(id => { const row = byId.get(id.__repo_id); return row ? [row] : [] }), next: ids.next }
}

export function lockJournalFinalizerLeaseRun(scope: TenantScope, input: { sessionId: string; runId: string; turnId: string; lease: { mode: 'current'; owner: string; generation: number } | { mode: 'expired_recovery'; owner: string; generation: number; expiresAtToken: string } }) {
    let runQuery = (scope.trx ?? resolveTenantConnection(scope.tenantId))
      .selectFrom('agent_session_run').where('tenant_id', '=', scope.tenantId)
      .select([
        'id',
        'chat_turn_id',
        'finished_at',
        'stop_reason',
        'decision_state_after',
        'lease_owner',
        'lease_generation',
        'lease_expires_at',
      ])
      .where('session_id', '=', input.sessionId)
      .where('id', '=', input.runId)
      .where('chat_turn_id', '=', input.turnId)
      .where('finished_at', 'is not', null)
      .where('stop_reason', '=', 'chat_message_create')
      .where('decision_state_after', '=', 'done_candidate')
      .forNoKeyUpdate()
    if (input.lease.mode === 'current') {
      runQuery = runQuery
        .where('lease_owner', '=', input.lease.owner)
        .where('lease_generation', '=', input.lease.generation)
        .where('lease_expires_at', '>', sql<Date>`statement_timestamp()`)
    } else {
      runQuery = runQuery
        .where('lease_owner', '=', input.lease.owner)
        .where('lease_generation', '=', input.lease.generation)
        .where(sql<boolean>`lease_expires_at::text = ${input.lease.expiresAtToken}`)
        .where('lease_expires_at', '<=', sql<Date>`statement_timestamp()`)
    }
    return runQuery.executeTakeFirst()

}

export function getArtifactProducingRun(scope: TenantScope, sessionId: string, runId: string) {
  return tenantSelect(scope, 'agent_session_run').select('id').where('session_id', '=', sessionId).where('id', '=', runId).executeTakeFirst()
}

export async function listArtifactProducingReadStepsPage(scope: TenantScope, input: { sessionId: string; runId: string; readStepIds?: readonly string[] }, page: AgentSessionPageInput = {}) {
  const db = scope.trx ?? resolveTenantConnection(scope.tenantId)
  let query = tenantSelect(scope, 'agent_session_step')
    .where('session_id', '=', input.sessionId).where('run_id', '=', input.runId)
    .where('completed_at', 'is not', null)
    .where('tool_key', 'in', withLegacyToolNames(['workspace_read', 'connected_system_read', 'evidence_research_start', 'uconnector_connection_action', 'web_search', 'web_page_read', 'web_browse']))
  if (input.readStepIds !== undefined) query = query.where('id', 'in', input.readStepIds)
  const ids = await keysetPage({ query: query.select(['id', 'step_index']), key: ['step_index', 'id'], after: page.after, size: page.size })
  if (!ids.rows.length) return { rows: [], next: ids.next }
  const details = await query.select(['id', 'tool_key', 'result_status', sql<unknown>`result_json->'tool_result'`.as('tool_result')])
    .where('id', 'in', ids.rows.map(row => row.id)).execute()
  const byId = new Map(details.map(row => [row.id, row]))
  return { rows: ids.rows.flatMap(id => { const row = byId.get(id.id); return row ? [row] : [] }), next: ids.next }
}

export function getWorkPlannerChatOriginRun(scope: TenantScope, input: { runId: string; sessionId: string }) {
  
  return (scope.trx ?? resolveTenantConnection(scope.tenantId))
      .selectFrom('agent_session_run')
    .where('tenant_id', '=', scope.tenantId)
      .select(['chat_turn_id'])
      
      .where('id', '=', input.runId)
      .where('session_id', '=', input.sessionId)
      .executeTakeFirst()
}

export function lockWorkPlannerResearchChildSession(scope: TenantScope, input: { sessionId: string }) {
  
  return (scope.trx ?? resolveTenantConnection(scope.tenantId))
        .selectFrom('agent_session')
    .where('tenant_id', '=', scope.tenantId)
        .select(agentSessionColumns.detail)
        
        .where('id', '=', input.sessionId)
        .forNoKeyUpdate()
        .executeTakeFirst()
}

export function lockWorkPlannerResearchChildRun(scope: TenantScope, input: { sessionId: string; runId: string }) {
  
  return (scope.trx ?? resolveTenantConnection(scope.tenantId))
        .selectFrom('agent_session_run')
    .where('tenant_id', '=', scope.tenantId)
        .select(agentSessionRunColumns.detail)
        
        .where('session_id', '=', input.sessionId)
        .where('id', '=', input.runId)
        .forNoKeyUpdate()
        .executeTakeFirst()
}

export function getWorkPlannerResearchParentRun(scope: TenantScope, input: { sessionId: string; runId: string }) {
  
  return (scope.trx ?? resolveTenantConnection(scope.tenantId))
        .selectFrom('agent_session_run')
    .where('tenant_id', '=', scope.tenantId)
        .select(['id', 'session_id', 'tenant_id', 'chat_turn_id'])
        
        .where('session_id', '=', input.sessionId)
        .where('id', '=', input.runId)
        .executeTakeFirst()
}

export function getWorkPlannerResearchParentSession(scope: TenantScope, input: { sessionId: string }) {
  
  return (scope.trx ?? resolveTenantConnection(scope.tenantId))
        .selectFrom('agent_session')
    .where('tenant_id', '=', scope.tenantId)
        .select([
          'id',
          'tenant_id',
          'agent_id',
          'session_type',
          'source_entity_type',
          'source_entity_id',
          'active_run_id',
        ])
        
        .where('id', '=', input.sessionId)
        .executeTakeFirst()
}

export function getWorkPlannerDeliveryParentSession(scope: TenantScope, input: { sessionId: string }) {
  
  return (scope.trx ?? resolveTenantConnection(scope.tenantId))
        .selectFrom('agent_session')
    .where('tenant_id', '=', scope.tenantId)
        .select(['source_entity_type', 'source_entity_id'])
        
        .where('id', '=', input.sessionId)
        .executeTakeFirst()
}

export function getWorkPlannerResearchOriginIdentity(scope: TenantScope, input: { runId: string }) {
  
  return (scope.trx ?? resolveTenantConnection(scope.tenantId)).selectFrom('agent_session_run')
    .where('tenant_id', '=', scope.tenantId).select(['chat_turn_id', 'session_id'])
      .where('id', '=', input.runId).executeTakeFirst()
}

export function getWorkPlannerDeliveryOriginRun(scope: TenantScope, input: { runId: string; sessionId: string }) {
  
  return (scope.trx ?? resolveTenantConnection(scope.tenantId)).selectFrom('agent_session_run')
    .where('tenant_id', '=', scope.tenantId).select('chat_turn_id')
          .where('id', '=', input.runId)
          .where('session_id', '=', input.sessionId).executeTakeFirst()
}

export function getWorkPlannerCompletedChatOriginRun(scope: TenantScope, input: { runId: string; sessionId: string }) {
  
  return (scope.trx ?? resolveTenantConnection(scope.tenantId))
          .selectFrom('agent_session_run')
    .where('tenant_id', '=', scope.tenantId)
          .select(['chat_turn_id'])
          
          .where('id', '=', input.runId)
          .where('session_id', '=', input.sessionId)
          .executeTakeFirst()
}

export async function listWorkPlannerDeliveryReceiptRunsPage(scope: TenantScope, input: { sessionId: string; resultId: string }, page: AgentSessionPageInput = {}) {
  const db = scope.trx ?? resolveTenantConnection(scope.tenantId)
  const query = tenantSelect(scope, 'agent_session_run').where('session_id', '=', input.sessionId)
    .where(sql<boolean>`tool_scope_snapshot_json->'delivery_receipt'->>'result_id' = ${input.resultId}`)
  const ids = await keysetPage({ query: query.select('id'), key: 'id', after: page.after, size: page.size })
  if (!ids.rows.length) return { rows: [], next: ids.next }
  const details = await query.select(['id', 'tool_scope_snapshot_json']).where('id', 'in', ids.rows.map(row => row.id)).execute()
  const byId = new Map(details.map(row => [row.id, row]))
  return { rows: ids.rows.flatMap(id => { const row = byId.get(id.id); return row ? [row] : [] }), next: ids.next }
}

export async function repairWorkPlannerFinalMessageBacklinks(scope: TenantScope, input: { apply: boolean; workplannerRunId?: string; createdBefore?: Date }) {
    const runFilter = input.workplannerRunId
      ? sql`AND research.workplanner_run_id = ${input.workplannerRunId}::uuid`
      : sql``
    const cohortFilter = input.createdBefore
      ? sql`AND research.created_at < ${input.createdBefore}`
      : sql``
    const mutation = input.apply
      ? sql`, repaired AS (
          UPDATE public.evidence_research_run research
          SET final_message_id = proven.message_id, updated_at = now()
          FROM unambiguous proven
          WHERE research.tenant_id = ${scope.tenantId}::uuid
            AND research.id = proven.research_id AND research.final_message_id IS NULL
            AND research.status IN ('completed', 'completed_with_warnings')
          RETURNING research.id
        )`
      : sql``
    const repairedCount = input.apply
      ? sql`(SELECT count(*) FROM repaired)::integer`
      : sql`0::integer`
    const result = await sql<{ before: number; repaired: number; ambiguous: number }>`
      WITH candidates AS MATERIALIZED (
        SELECT research.chat_turn_id, research.created_at, research.execution_strategy, research.final_message_id, research.handoff_message_id, research.id, research.source_message_id, research.status, research.tenant_id, research.thread_id, research.tool_broker_run_id, research.user_id, research.workplanner_run_id FROM public.evidence_research_run research
        WHERE research.tenant_id = ${scope.tenantId}::uuid
          AND research.final_message_id IS NULL
          AND research.status IN ('completed', 'completed_with_warnings')
          ${runFilter} ${cohortFilter}
      ), proven AS (
        SELECT research.id AS research_id, message.id AS message_id
        FROM candidates research
        JOIN public.workplanner_run planner ON planner.tenant_id = research.tenant_id
          AND planner.id = research.workplanner_run_id
          AND planner.parent_broker_run_id = research.tool_broker_run_id
        JOIN public.tool_broker_run broker ON broker.tenant_id = research.tenant_id
          AND broker.id = planner.parent_broker_run_id
        JOIN public.agent_session_run origin ON origin.tenant_id = research.tenant_id
          AND origin.id = broker.agent_session_run_id AND origin.session_id = broker.agent_session_id
        JOIN public.agent_session session ON session.tenant_id = research.tenant_id
          AND session.id = origin.session_id
        JOIN public.chat_turn turn ON turn.tenant_id = research.tenant_id
          AND turn.id = research.chat_turn_id AND turn.id = origin.chat_turn_id
          AND turn.agent_session_id = session.id
        JOIN public.chat_threads thread ON thread.tenant_id = research.tenant_id
          AND thread.id = research.thread_id AND thread.id = turn.thread_id
        JOIN public.chat_messages source ON source.id = research.source_message_id
          AND source.id = turn.user_message_id AND source.thread_id = thread.id
          AND source.deleted_at IS NULL
        JOIN public.chat_messages message ON message.id = turn.final_message_id
          AND message.chat_turn_id = turn.id AND message.thread_id = thread.id
          AND message.agent_session_id = session.id
        JOIN public.agent_session_run delivery ON delivery.tenant_id = research.tenant_id
          AND delivery.id = message.agent_session_run_id AND delivery.session_id = session.id
          AND delivery.chat_turn_id = turn.id
          AND (delivery.id = origin.id OR delivery.decision_state_before = 'background_result_ready')
        LEFT JOIN LATERAL (
          SELECT count(*) AS total_count,
            count(*) FILTER (WHERE cause.event_payload->'session_wake_cause_application'->>'run_id' = delivery.id::text) AS exact_count,
            (jsonb_agg(cause.event_payload) FILTER (
              WHERE cause.event_payload->'session_wake_cause_application'->>'run_id' = delivery.id::text
            ))->0 AS exact_payload,
            (jsonb_agg(cause.event_payload))->0 AS sole_payload
          FROM public.agent_session_pending_event cause
          WHERE cause.tenant_id = research.tenant_id AND cause.session_id = session.id
            AND cause.event_type = 'toolbroker.background.ready'
            AND cause.event_payload->>'schema' = 'sara.chat.background-result.v1'
            AND cause.event_payload->>'chat_turn_id' = turn.id::text
            AND cause.event_payload->>'dependency_type' = 'workplanner'
        ) wake ON true
        WHERE research.execution_strategy = 'workplanner_v2'
          AND research.user_id IS NOT NULL AND research.user_id = turn.requested_by_user_id
          AND research.user_id = broker.requested_by AND research.user_id = planner.requested_by
          AND research.user_id = thread.owner_user_id
          AND session.session_type = 'chat' AND session.source_entity_type = 'chat_thread'
          AND session.source_entity_id = thread.id AND session.agent_id = turn.agent_id
          AND broker.surface = 'chat'
          AND NOT COALESCE(broker.execution_snapshot_json ? 'child_binding', FALSE)
          AND broker.capability_id = planner.capability_id
          AND broker.capability_version = planner.capability_version
          AND broker.status IN ('completed', 'partial') AND broker.cancel_requested_at IS NULL
          AND planner.status IN ('completed', 'partial') AND planner.cancel_requested_at IS NULL
          AND COALESCE(broker.result_json->>'workplanner_run_id',
            broker.metrics_json->>'terminal_workplanner_run_id') = planner.id::text
          AND (broker.result_json->>'workplanner_run_id' IS NULL
            OR broker.metrics_json->>'terminal_workplanner_run_id' IS NULL
            OR broker.result_json->>'workplanner_run_id' = broker.metrics_json->>'terminal_workplanner_run_id')
          AND turn.status = 'completed' AND turn.cancel_requested_at IS NULL
          AND thread.is_archived IS FALSE AND source.role = 'user' AND message.role = 'assistant'
          AND (
            EXISTS (
              SELECT 1 FROM public.chat_message_attachments attachment
              WHERE attachment.tenant_id = research.tenant_id AND attachment.message_id = message.id
                AND attachment.type = 'evidence_research' AND attachment.ref_id = research.id
            ) OR EXISTS (
              SELECT 1 FROM public.chat_messages handoff
              JOIN public.chat_message_attachments attachment ON attachment.message_id = handoff.id
                AND attachment.tenant_id = research.tenant_id
                AND attachment.type = 'evidence_research' AND attachment.ref_id = research.id
              WHERE handoff.id = research.handoff_message_id AND handoff.thread_id = thread.id
                AND handoff.role = 'system'
            ) OR (
              delivery.decision_state_before = 'background_result_ready' AND (
                (wake.exact_count = 1
                  AND wake.exact_payload->>'dependency_run_id' = planner.id::text
                  AND wake.exact_payload->>'broker_run_id' = broker.id::text)
                OR (wake.total_count = 1
                  AND (wake.sole_payload->'session_wake_cause_application' IS NULL
                    OR wake.sole_payload->'session_wake_cause_application' = 'null'::jsonb)
                  AND wake.sole_payload->>'dependency_run_id' = planner.id::text
                  AND wake.sole_payload->>'broker_run_id' = broker.id::text)
              )
            )
          )
      ), unambiguous AS (
        SELECT proven.research_id, proven.message_id FROM proven
        WHERE NOT EXISTS (
          SELECT 1 FROM proven other
          WHERE other.message_id = proven.message_id AND other.research_id <> proven.research_id
        ) AND NOT EXISTS (
          SELECT 1 FROM public.evidence_research_run linked
          WHERE linked.tenant_id = ${scope.tenantId}::uuid
            AND linked.final_message_id = proven.message_id AND linked.id <> proven.research_id
        )
      ) ${mutation}
      SELECT (SELECT count(*) FROM candidates)::integer AS before,
        ${repairedCount} AS repaired,
        ((SELECT count(*) FROM candidates) - (SELECT count(*) FROM unambiguous))::integer AS ambiguous
    `.execute(scope.trx ?? resolveTenantConnection(scope.tenantId))
    const row = result.rows[0]!
    return { before: row.before, repaired: row.repaired, after: row.before - row.repaired,
      ambiguous: row.ambiguous }
}

export async function listWorkPlannerReadyHandoffsPage(scope: TenantScope, input: { readyStatuses: readonly string[]; reportRecoveryScope: RawBuilder<boolean>; pendingCancellation: RawBuilder<boolean>; pendingResearchReport: RawBuilder<boolean>; failedResearchReport: RawBuilder<boolean>; pendingBrokerClose: RawBuilder<boolean> }, page: AgentSessionPageInput = {}) {
  const db = scope.trx ?? resolveTenantConnection(scope.tenantId)
  const query = db
      .selectFrom('workplanner_run as planner').where('planner.tenant_id', '=', scope.tenantId)
      .innerJoin('tool_broker_run as broker', (join: any) =>
        join
          .onRef('broker.id', '=', 'planner.parent_broker_run_id')
          .onRef('broker.tenant_id', '=', 'planner.tenant_id')
      )
      .leftJoin('agent_session_run as agent_run', (join: any) =>
        join
          .onRef('agent_run.id', '=', 'broker.agent_session_run_id')
          .onRef('agent_run.tenant_id', '=', 'planner.tenant_id')
      )
      .leftJoin('chat_turn as turn', (join: any) =>
        join
          .onRef('turn.id', '=', 'agent_run.chat_turn_id')
          .onRef('turn.tenant_id', '=', 'planner.tenant_id')
      )
      .select(['planner.id', 'planner.requested_by', 'planner.metrics_json',
        'broker.requested_by as broker_requested_by', 'broker.agent_session_run_id as source_run_id',
        'turn.thread_id'])
      .where(sql<boolean>`planner.metrics_json #>> '{chat_handoff_recovery,state}' IS DISTINCT FROM 'needs_attention'`)
      // Apply the same backlog decision to legacy handoff clauses too: blocked old failures
      // must neither recover nor occupy the bounded scan ahead of the authorized live run.
      .where(sql<boolean>`NOT EXISTS (
        SELECT 1 FROM evidence_research_run report
        WHERE report.tenant_id = planner.tenant_id AND report.workplanner_run_id = planner.id
          AND report.execution_strategy = 'workplanner_v2' AND planner.status = 'failed'
          AND NOT ${input.reportRecoveryScope})`)
      .where((eb: any) => eb.or([
        eb('planner.status', 'in', input.readyStatuses), input.pendingResearchReport, input.pendingCancellation,
      ]))
      .where((expression: any) =>
        expression.or([
          input.failedResearchReport,
          input.pendingBrokerClose,
          input.pendingResearchReport,
          input.pendingCancellation,
          expression.and([
            expression('turn.status', '=', 'background'),
            sql`NOT COALESCE(broker.execution_snapshot_json ? 'child_binding', FALSE)`,
          ]),
          expression.and([
            expression('turn.status', '=', 'completed'),
            sql`NOT COALESCE(broker.execution_snapshot_json ? 'child_binding', FALSE)`,
            sql`EXISTS (SELECT 1 FROM evidence_research_run missing
              WHERE missing.tenant_id = planner.tenant_id AND missing.workplanner_run_id = planner.id
                AND missing.tool_broker_run_id = broker.id AND missing.chat_turn_id = turn.id
                AND missing.status IN ('completed', 'completed_with_warnings')
                AND missing.final_message_id IS NULL)`,
          ]),
          expression.and([
            sql`broker.execution_snapshot_json ? 'child_binding'`,
            sql`NOT (
              broker.status IN ('partial', 'completed', 'failed', 'cancelled', 'timed_out')
              AND EXISTS (
                SELECT 1
                FROM agent_subprocess_result AS settled_result
                WHERE settled_result.tenant_id = planner.tenant_id
                  AND settled_result.subprocess_id::text =
                    broker.execution_snapshot_json->'child_binding'->>'dispatch_id'
                  AND settled_result.outbox_state = 'delivered'
                  AND COALESCE(
                    broker.metrics_json->>'terminal_workplanner_run_id',
                    broker.result_json->>'workplanner_run_id'
                  ) = planner.id::text
              )
            )`,
          ]),
        ])
      )
      .orderBy('planner.updated_at', 'asc')

  const candidates = db.selectFrom(query.clearSelect().select(['planner.id', 'planner.updated_at']).as('handoff_candidates')).select(['id', 'updated_at'])
  const ids = await keysetPage({ query: candidates, key: ['updated_at', 'id'], after: page.after, size: page.size })
  if (!ids.rows.length) return { rows: [], next: ids.next }
  const details = await query.where('planner.id', 'in', ids.rows.map(row => row.id)).execute()
  const byId = new Map(details.map(row => [row.id, row]))
  return { rows: ids.rows.flatMap(id => { const row = byId.get(id.id); return row ? [row] : [] }), next: ids.next }
}

interface OwnerPromptSourceBinding { tenantId: string; threadId: string; turnId: string; actorUserId: string | null; sessionId?: string; sourceMessageId?: string }
function ownerPromptSourceTurnQuery(scope: TenantScope, source: OwnerPromptSourceBinding, turnIds?: string[]) {
  const db = scope.trx ?? resolveTenantConnection(scope.tenantId)
  let query = db.selectFrom('chat_turn as turn').where('turn.tenant_id', '=', scope.tenantId)
    .innerJoin('agent_session as session', join => join.onRef('session.id', '=', 'turn.agent_session_id')
      .onRef('session.tenant_id', '=', 'turn.tenant_id'))
    .innerJoin('chat_messages as message', join => join.onRef('message.id', '=', 'turn.user_message_id')
      .onRef('message.thread_id', '=', 'turn.thread_id'))
    .select(['turn.id', 'turn.agent_session_id', 'turn.user_message_id', 'session.compaction_generation'])
    .where('turn.thread_id', '=', source.threadId)
    .where('turn.id', turnIds ? 'in' : '=', turnIds ?? source.turnId)
    .where('turn.requested_by_user_id', source.actorUserId === null ? 'is' : '=', source.actorUserId)
    .where(sql<boolean>`(message.role = 'user' OR ${lifecycleProactiveWakeSourcePredicate('turn', 'message')}
      OR ${admittedPlannerQuestionTurn(db, 'turn')})`)
    .where(sql<boolean>`message.deleted_at IS NULL`)
    .where('session.source_entity_type', '=', 'chat_thread').where('session.source_entity_id', '=', source.threadId)
  if (source.sessionId) query = query.where('turn.agent_session_id', '=', source.sessionId)
  if (source.sourceMessageId) query = query.where('turn.user_message_id', '=', source.sourceMessageId)
  return query
}

export function getOwnerPromptSourceTurn(scope: TenantScope, source: OwnerPromptSourceBinding) {
  return ownerPromptSourceTurnQuery(scope, source).where('message.ai_context_enabled', '=', true)
    .select('message.content').executeTakeFirst()
}
export function getOwnerPromptSourceTurnDetails(scope: TenantScope, source: OwnerPromptSourceBinding, turnIds: readonly string[]) {
  return ownerPromptSourceTurnQuery(scope, source, [...turnIds]).where('message.ai_context_enabled', '=', true)
    .select('message.content').execute()
}

/** NoAI still permits an attributed record of the tool action, without the message body. */
export function getOwnerPromptReceiptTurns(scope: TenantScope, source: OwnerPromptSourceBinding, turnIds: readonly string[]) {
  return ownerPromptSourceTurnQuery(scope, source, [...turnIds])
    .select('message.ai_context_enabled').execute()
}

type KnowledgeWriteChatSource = { queuedMemoryAfterReply?: boolean; turnId: string; threadId: string; sourceMessageId: string; userId: string; sessionId: string; runId: string }

function currentKnowledgeWriteChatSourceQuery(scope: TenantScope, input: KnowledgeWriteChatSource) {
  return (scope.trx ?? resolveTenantConnection(scope.tenantId)).selectFrom('chat_turn as turn')
    .where('turn.tenant_id', '=', scope.tenantId)
      .innerJoin('chat_messages as message', 'message.id', 'turn.user_message_id')
      .innerJoin('chat_threads as thread', 'thread.id', 'turn.thread_id')
      .innerJoin('agent_session as session', join => join.onRef('session.tenant_id', '=', 'turn.tenant_id')
        .onRef('session.id', '=', 'turn.agent_session_id'))
      .where('thread.tenant_id', '=', scope.tenantId)
      .where('turn.id', '=', input.turnId).where('turn.thread_id', '=', input.threadId)
      .where('message.thread_id', '=', input.threadId).where('turn.user_message_id', '=', input.sourceMessageId)
      .where('turn.requested_by_user_id', '=', input.userId).where('turn.agent_session_id', '=', input.sessionId)
      .where(knowledgeWriteTurnFence(input.runId, input.queuedMemoryAfterReply))
      .where('turn.cancel_requested_at', 'is', null)
      .where('session.session_type', '=', 'chat').where('session.source_entity_type', '=', 'chat_thread')
      .where('session.source_entity_id', '=', input.threadId).where('session.active_run_id', '=', input.runId)
      .where('message.role', '=', 'user').where('message.ai_context_enabled', '=', true)
      .where('message.superseded_by_message_id', 'is', null)
      .where(eb => eb.or([eb('thread.visibility', '=', 'tenant'), eb('thread.owner_user_id', '=', input.userId)]))
}

/** Only queued memory may outlive a schema failure, and only inside the same unfinished run. */
export function knowledgeWriteTurnFence(runId: string, queuedMemoryAfterReply = false) {
  return sql<boolean>`(
    (turn.status = 'running' AND turn.final_message_id IS NULL AND turn.active_run_id = ${runId}::uuid)
    OR (turn.status = 'completed' AND turn.terminal_reason = 'assistant_reply_persisted'
      AND turn.final_message_id IS NOT NULL
      AND EXISTS (SELECT 1 FROM chat_messages AS final_reply
        WHERE final_reply.id = turn.final_message_id
          AND final_reply.agent_session_run_id = ${runId}::uuid))
    ${queuedMemoryAfterReply ? sql`OR (${failedChatReply} AND EXISTS (
      SELECT 1 FROM agent_session_run AS memory_run
      WHERE memory_run.tenant_id = turn.tenant_id AND memory_run.id = ${runId}::uuid
        AND memory_run.session_id = turn.agent_session_id AND memory_run.chat_turn_id = turn.id
        AND memory_run.finished_at IS NULL))` : sql``})`
}

export function getCurrentKnowledgeWriteChatSource(scope: TenantScope, input: KnowledgeWriteChatSource) {
  return currentKnowledgeWriteChatSourceQuery(scope, input)
    .select(['message.content', 'message.created_at']).executeTakeFirst()
}

/** Reused by the live reader and by the writer when fencing the selected evidence row. */
export function knowledgeWriteChatMessageQuery(scope: TenantScope, input: { threadId: string; userId: string }) {
  const db = scope.trx ?? resolveTenantConnection(scope.tenantId)
  return db.selectFrom('chat_messages as evidence')
    .innerJoin('chat_threads as evidence_thread', 'evidence_thread.id', 'evidence.thread_id')
    .leftJoin('chat_turn as evidence_turn', join => join.onRef('evidence_turn.user_message_id', '=', 'evidence.id')
      .onRef('evidence_turn.thread_id', '=', 'evidence.thread_id').onRef('evidence_turn.tenant_id', '=', 'evidence_thread.tenant_id'))
    .leftJoin('object_ref as evidence_ref', join => join.onRef('evidence_ref.tenant_id', '=', 'evidence_thread.tenant_id')
      .onRef('evidence_ref.object_id', '=', 'evidence.id').on('evidence_ref.object_type', '=', 'chat_message'))
    .where('evidence_thread.tenant_id', '=', scope.tenantId)
    .where('evidence.thread_id', '=', input.threadId)
    .where('evidence_thread.is_archived', '=', false)
    .where('evidence.role', '=', 'user').where('evidence.ai_context_enabled', '=', true)
    .where('evidence.deleted_at', 'is', null).where('evidence.superseded_by_message_id', 'is', null)
    .where(eb => eb.or([eb('evidence_thread.visibility', '=', 'tenant'), eb('evidence_thread.owner_user_id', '=', input.userId)]))
    .where(eb => eb.or([
      eb('evidence_turn.requested_by_user_id', '=', input.userId),
      // Older private-thread messages can predate durable turns and source refs.
      eb.and([eb('evidence_turn.id', 'is', null), eb.or([
        eb.and([eb('evidence_thread.visibility', '=', 'private'), eb('evidence_thread.owner_user_id', '=', input.userId)]),
        eb('evidence_ref.creator_user_id', '=', input.userId),
      ])]),
    ]))
    .where(eb => eb.or([eb('evidence_ref.id', 'is', null), eb.and([
      eb('evidence_ref.source_kind', '=', 'user_created'), eb('evidence_ref.creator_user_id', '=', input.userId),
      eb('evidence_ref.no_ai_usage', '=', false), eb('evidence_ref.deleted_at', 'is', null),
      eb.or([eb('evidence_ref.visibility_scope', '=', 'tenant'),
        eb.and([eb('evidence_ref.visibility_scope', '=', 'scope'), eb('evidence_ref.owner_user_id', '=', input.userId)])]),
    ])]))
}

const knowledgeQuoteWhitespace = '[\t\n\v\f\r \u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff]+'
const knowledgeQuoteWhitespacePattern = new RegExp(knowledgeQuoteWhitespace, 'gu')
const knowledgeQuoteTypographic = '“”„‟«»‘’‚‛‹›'
const knowledgeQuoteStraight = '"'.repeat(6) + "'".repeat(6)
const knowledgeQuoteTypographyPattern = new RegExp('[' + knowledgeQuoteTypographic + ']', 'gu')

/** Fold the same characters in PostgreSQL's candidate query and in the original UTF-16 span check. */
export function normalizeKnowledgeWriteChatQuote(value: string) {
  return value.replace(knowledgeQuoteWhitespacePattern, ' ').replace(knowledgeQuoteTypographyPattern,
    character => knowledgeQuoteStraight[knowledgeQuoteTypographic.indexOf(character)]!)
}

/** Complete normalized-text candidates in this authorized thread, newest first. */
export function listKnowledgeWriteChatQuoteSources(scope: TenantScope, input: KnowledgeWriteChatSource, quote: string) {
  return knowledgeWriteChatMessageQuery(scope, input)
    .where(eb => eb.exists(currentKnowledgeWriteChatSourceQuery(scope, input).select('turn.id')
      .where('message.deleted_at', 'is', null)))
    .where(sql<boolean>`strpos(translate(regexp_replace(evidence.content, ${knowledgeQuoteWhitespace}, ' ', 'g'),
      ${knowledgeQuoteTypographic}, ${knowledgeQuoteStraight}), ${normalizeKnowledgeWriteChatQuote(quote)}) > 0`)
    .select(['evidence.id', 'evidence.content', 'evidence.role', 'evidence.created_at', 'evidence.message_params'])
    .orderBy('evidence.created_at', 'desc').orderBy('evidence.id', 'desc').execute()
}

export async function listTerminalBrokerSourceFailuresPage(scope: TenantScope, input: { turnId: string; capabilityId: string }, page: AgentSessionPageInput = {}) {
  const db = scope.trx ?? resolveTenantConnection(scope.tenantId)
  const query = db.selectFrom('tool_broker_run as broker')
    .where('broker.tenant_id', '=', scope.tenantId)
    .innerJoin('agent_session_run as run', 'run.id', 'broker.agent_session_run_id')
    .select(['broker.id', 'broker.capability_version', 'broker.capability_graph_snapshot_id', 'broker.intent_json', 'broker.error_json'])
    
    .where('run.tenant_id', '=', scope.tenantId)
    .where('run.chat_turn_id', '=', input.turnId)
    .where('broker.capability_id', '=', input.capabilityId)
    .where('broker.status', '=', 'failed')
  const candidates = db.selectFrom(query.clearSelect().select(['broker.id as __repo_id']).as('repo_candidates')).select(['__repo_id'])
  const ids = await keysetPage({ query: candidates, key: ['__repo_id'], after: page.after, size: page.size })
  if (ids.rows.length === 0) return { rows: [], next: ids.next }
  const details = await query.select('broker.id as __repo_id').clearLimit().where('broker.id', 'in', ids.rows.map(row => row.__repo_id)).execute()
  const byId = new Map(details.map(({ __repo_id, ...row }) => [__repo_id, row]))
  return { rows: ids.rows.flatMap(id => { const row = byId.get(id.__repo_id); return row ? [row] : [] }), next: ids.next }
}

export async function listDelegationCurrentSubprocessBindingsPage(scope: TenantScope, input: { sessionId: string }, page: AgentSessionPageInput = {}) {
  const db = scope.trx ?? resolveTenantConnection(scope.tenantId)
  const query = db
    .selectFrom('agent_subprocess_dispatch as dispatch')
    .where('dispatch.tenant_id', '=', scope.tenantId)
    .leftJoin('agent_subprocess_result as result', (join) =>
      join
        .onRef('result.tenant_id', '=', 'dispatch.tenant_id')
        .onRef('result.subprocess_id', '=', 'dispatch.id')
    )
    .leftJoin('agent_session_step as source_step', (join) =>
      join
        .onRef('source_step.tenant_id', '=', 'dispatch.tenant_id')
        .onRef('source_step.session_id', '=', 'dispatch.parent_session_id')
        .onRef('source_step.run_id', '=', 'dispatch.parent_run_id')
        .onRef('source_step.id', '=', 'dispatch.parent_step_id')
    )
    .select([
      'dispatch.id as dispatch_id',
      'dispatch.tenant_id as dispatch_tenant_id',
      'dispatch.owner_employee_id',
      'dispatch.parent_session_id',
      'dispatch.parent_tool_call_id',
      'source_step.id as source_step_id',
      'source_step.tool_call_id as source_tool_call_id',
      'result.id as result_id',
      'result.tenant_id as result_tenant_id',
      'result.subprocess_id',
      'result.terminal_status',
      'result.result_json',
      'result.evidence_refs_json',
      'result.artifact_refs_json',
      'result.created_refs_json',
      'result.unresolved_json',
      'result.next_actions_json',
      'result.schema_valid',
      'result.outbox_state',
      'result.delivered_at',
    ])
    
    .where('dispatch.parent_session_id', '=', input.sessionId)
    .orderBy('dispatch.id', 'asc')
  const candidates = db.selectFrom(query.clearSelect().select(['dispatch.id as __repo_id']).as('repo_candidates')).select(['__repo_id'])
  const ids = await keysetPage({ query: candidates, key: ['__repo_id'], after: page.after, size: page.size })
  if (ids.rows.length === 0) return { rows: [], next: ids.next }
  const details = await query.select('dispatch.id as __repo_id').clearLimit().where('dispatch.id', 'in', ids.rows.map(row => row.__repo_id)).execute()
  const byId = new Map(details.map(({ __repo_id, ...row }) => [__repo_id, row]))
  return { rows: ids.rows.flatMap(id => { const row = byId.get(id.__repo_id); return row ? [row] : [] }), next: ids.next }
}


/** Product-reader tool receipts admitted by memory-pass source offering and fresh admission. */
export const CHAT_MEMORY_PASS_TOOL_SOURCE_KEYS = ['read_source','workspace_read','web_search','web_browse','web_fetch','fetch_url','connected_system_read','connected_result_read'] as const

export function proactiveActiveSessionRun(scope: TenantScope, sessionId: string) {
  return (scope.trx ?? resolveTenantConnection(scope.tenantId)).selectFrom('agent_session_run as run')
    .where('run.tenant_id', '=', scope.tenantId)
      .innerJoin('agent_session as session', join => join.onRef('session.tenant_id', '=', 'run.tenant_id')
        .onRef('session.active_run_id', '=', 'run.id'))
      .select('run.id').where('run.session_id', '=', sessionId)
      .where('session.id', '=', sessionId).where('run.finished_at', 'is', null).executeTakeFirst()
}

export function proactiveLockResetSession(scope: TenantScope, sessionId: string) {
  return (scope.trx ?? resolveTenantConnection(scope.tenantId)).selectFrom('agent_session')
    .where('tenant_id', '=', scope.tenantId).select(agentSessionColumns.detail)
        .where('id', '=', sessionId).forUpdate().noWait().executeTakeFirstOrThrow()
}

export function proactiveUnfinishedSessionRun(scope: TenantScope, sessionId: string) {
  return (scope.trx ?? resolveTenantConnection(scope.tenantId)).selectFrom('agent_session_run')
    .where('tenant_id', '=', scope.tenantId).select('id')
        .where('session_id', '=', sessionId)
        .where('finished_at', 'is', null).executeTakeFirst()
}

export function proactiveRetireSessionSchedule(scope: TenantScope, sessionId: string, now: Date) {
  return (scope.trx ?? resolveTenantConnection(scope.tenantId)).updateTable('agent_session')
    .where('tenant_id', '=', scope.tenantId).set({ next_recheck_at: null, updated_at: now })
        .where('id', '=', sessionId).execute()
}

export function requireAgentSessionDetail(scope: TenantScope, sessionId: string) {
  return (scope.trx ?? resolveTenantConnection(scope.tenantId))
      .selectFrom('agent_session')
    .where('tenant_id', '=', scope.tenantId)
      .select(agentSessionColumns.detail)
      
      .where('id', '=', sessionId)
      .executeTakeFirstOrThrow()
}

export function proactiveUpdateSchedule(scope: TenantScope, sessionId: string, target: Date | null, keepEarlier: boolean) {
  return (scope.trx ?? resolveTenantConnection(scope.tenantId)).updateTable('agent_session')
    .where('tenant_id', '=', scope.tenantId).set({
          next_recheck_at: target && keepEarlier
            ? sql`LEAST(COALESCE(next_recheck_at, ${target}), ${target})` : target,
        }).where('id', '=', sessionId).execute()
}

export function proactiveReadActiveRun(scope: TenantScope, runId: string) {
  return (scope.trx ?? resolveTenantConnection(scope.tenantId))
            .selectFrom('agent_session_run')
    .where('tenant_id', '=', scope.tenantId)
            .select('id')
            
            .where('id', '=', runId)
            .where('finished_at', 'is', null)
            .executeTakeFirst()
}

export function proactiveSetSessionSchedule(scope: TenantScope, sessionId: string, next: Date | null) {
  return (scope.trx ?? resolveTenantConnection(scope.tenantId)).updateTable('agent_session')
    .where('tenant_id', '=', scope.tenantId).set({ next_recheck_at:
        next })
        .where('id', '=', sessionId).execute()
}

export function proactiveReadNextRecheck(scope: TenantScope, sessionId: string) {
  return (scope.trx ?? resolveTenantConnection(scope.tenantId)).selectFrom('agent_session')
    .where('tenant_id', '=', scope.tenantId).select(['next_recheck_at'])
      .where('id', '=', sessionId).executeTakeFirstOrThrow()
}

export function proactiveReadTurnRun(scope: TenantScope, sessionId: string, turnId: string) {
  return (scope.trx ?? resolveTenantConnection(scope.tenantId)).selectFrom('agent_session_run')
    .where('tenant_id', '=', scope.tenantId).select(['id', 'started_at'])
        .where('session_id', '=', sessionId)
        .where('chat_turn_id', '=', turnId).orderBy('started_at', 'asc').executeTakeFirst()
}

export function proactivePendingUnstartedWake(scope: TenantScope, sessionId: string, excludeId?: string) {
  return (scope.trx ?? resolveTenantConnection(scope.tenantId)).selectFrom('agent_session_pending_event')
    .where('tenant_id', '=', scope.tenantId).select('id')
      .where('session_id', '=', sessionId)
      .where('event_type', '=', 'proactive.wakeup')
      .where('id', '!=', excludeId ?? '00000000-0000-0000-0000-000000000000')
      .where('processed_at', 'is', null)
      .where(sql<boolean>`NOT EXISTS (SELECT 1 FROM agent_session_run started
        WHERE started.tenant_id=agent_session_pending_event.tenant_id
          AND started.session_id=agent_session_pending_event.session_id
          AND started.chat_turn_id::text=agent_session_pending_event.event_payload->>'chat_turn_id')`)
      .orderBy('created_at').executeTakeFirst()
}

export function recoveryReadBudgetFailure(scope: TenantScope, threadId: string, runId: string) {
  return (scope.trx ?? resolveTenantConnection(scope.tenantId)).selectFrom('agent_session_run as run')
    .where('run.tenant_id', '=', scope.tenantId)
    .innerJoin('agent_session as session', join => join
      .onRef('session.tenant_id', '=', 'run.tenant_id').onRef('session.id', '=', 'run.session_id'))
    .innerJoin('chat_threads as thread', join => join
      .onRef('thread.tenant_id', '=', 'session.tenant_id').onRef('thread.id', '=', 'session.source_entity_id'))
    .select(['run.error_json', 'run.tool_scope_snapshot_json', 'thread.owner_user_id'])
    .where('run.id', '=', runId)
    .where('session.source_entity_type', '=', 'chat_thread').where('thread.id', '=', threadId)
    .executeTakeFirst()
}

export function recoveryReadChatSession(scope: TenantScope, threadId: string, sessionId?: string) {
  return (scope.trx ?? resolveTenantConnection(scope.tenantId))
    .selectFrom('agent_session')
    .where('tenant_id', '=', scope.tenantId)
    .select(['id', 'active_run_id', 'decision_state'])
    
    .where('session_type', '=', 'chat')
    .where('source_entity_type', '=', 'chat_thread')
    .where('source_entity_id', '=', threadId)
    .$if(Boolean(sessionId), query => query.where('id', '=', sessionId!))
    .orderBy('updated_at', 'desc')
    .executeTakeFirst()
}

export function recoveryReadLatestRun(scope: TenantScope, sessionId: string) {
  return (scope.trx ?? resolveTenantConnection(scope.tenantId))
    .selectFrom('agent_session_run')
    .where('tenant_id', '=', scope.tenantId)
    .select(['id'])
    
    .where('session_id', '=', sessionId)
    .where('finished_at', 'is', null)
    .orderBy('started_at', 'desc')
    .executeTakeFirst()
}

export function recoveryReadBullMqReplayCandidate(scope: TenantScope, input: { turnId: string; threadId: string; sessionId: string; runId: string }, readOnlyToolKeys: string[]) {
  return (scope.trx ?? resolveTenantConnection(scope.tenantId))
      .selectFrom('chat_turn as turn')
    .where('turn.tenant_id', '=', scope.tenantId)
      .innerJoin('agent_session as session', (join) =>
        join
          .onRef('session.tenant_id', '=', 'turn.tenant_id')
          .onRef('session.id', '=', 'turn.agent_session_id')
      )
      .innerJoin('agent_session_run as run', (join) =>
        join
          .onRef('run.tenant_id', '=', 'turn.tenant_id')
          .onRef('run.id', '=', 'turn.active_run_id')
      )
      .select(['turn.id as turn_id', 'turn.queue_job_id as queue_job_id'])
      
      .where('turn.id', '=', input.turnId)
      .where('turn.thread_id', '=', input.threadId)
      .where('turn.agent_session_id', '=', input.sessionId)
      .where('turn.active_run_id', '=', input.runId)
      .where('turn.status', '=', 'running')
      .where('turn.final_message_id', 'is', null)
      .where('session.id', '=', input.sessionId)
      .where('session.session_type', '=', 'chat')
      .where('session.source_entity_type', '=', 'chat_thread')
      .where('session.source_entity_id', '=', input.threadId)
      .where('session.active_run_id', '=', input.runId)
      .where('session.status', '=', 'active')
      .where('session.lock_status', '=', 'processing')
      .where('run.id', '=', input.runId)
      .where('run.session_id', '=', input.sessionId)
      .where('run.chat_turn_id', '=', input.turnId)
      .where('run.finished_at', 'is', null)
      .where('run.lease_owner', 'is not', null)
      .where('run.lease_generation', '>', 0)
      .where(
        sql<boolean>`run.lease_expires_at IS NOT NULL AND run.lease_expires_at <= clock_timestamp()`
      )
      .where(
        sql<boolean>`NOT EXISTS (
          SELECT 1
          FROM agent_session_step AS step
          WHERE step.tenant_id = turn.tenant_id
            AND step.session_id = session.id
            AND step.run_id = run.id
            AND (step.status = 'completed'
              AND step.result_status = 'success'
              AND step.tool_key = ANY(${readOnlyToolKeys}::text[])) IS NOT TRUE
        )`
      )
      .where(
        sql<boolean>`NOT EXISTS (
          SELECT 1
          FROM chat_messages AS message
          WHERE message.thread_id = turn.thread_id
            AND message.role = 'assistant'
            AND message.semantic_type IS DISTINCT FROM 'understanding'
            AND (
              message.agent_session_run_id = run.id
              OR message.chat_turn_id = turn.id
            )
        )`
      )
      .executeTakeFirst()
}

export function recoveryReadSessionContinuation(scope: TenantScope, sessionId: string) {
  return (scope.trx ?? resolveTenantConnection(scope.tenantId))
    .selectFrom('agent_session')
    .where('tenant_id', '=', scope.tenantId)
    .select(['decision_state', 'active_run_id'])
    
    .where('id', '=', sessionId)
    .executeTakeFirst()
}

export function recoveryReadOpenStep(scope: TenantScope, sessionId: string, runId: string, settledContinuation: boolean) {
  return (scope.trx ?? resolveTenantConnection(scope.tenantId))
    .selectFrom('agent_session_step')
    .where('tenant_id', '=', scope.tenantId)
    .select('id')
    
    .where('session_id', '=', sessionId)
    .where('run_id', '=', runId)
    .where(eb => settledContinuation ? eb.or([
      eb('status', 'in', ['running', 'unknown']),
      eb.and([eb('status', '=', 'failed'), sql<boolean>`(error_json ->> 'error_code' = 'SIDE_EFFECT_UNKNOWN' OR error_json ->> 'schema' = 'sara.step-recovery.side-effect-unknown.v1')`]),
    ]) : eb('status', 'in', ['running', 'unknown']))
    .executeTakeFirst()
}

export function recoveryReadSettledContinuation(scope: TenantScope, sessionId: string, runId: string) {
  return (scope.trx ?? resolveTenantConnection(scope.tenantId)).selectFrom('agent_session_run as run')
    .where('run.tenant_id', '=', scope.tenantId)
    .innerJoin('chat_turn as turn', join => join.onRef('turn.tenant_id', '=', 'run.tenant_id').onRef('turn.active_run_id', '=', 'run.id').onRef('turn.agent_session_id', '=', 'run.session_id').onRef('turn.id', '=', 'run.chat_turn_id'))
    .select('run.id').where('run.id', '=', runId)
    .where('run.session_id', '=', sessionId).where('run.finished_at', 'is', null)
    .where('run.lease_owner', 'is not', null).where('run.lease_generation', '>', 0)
    .where(sql<boolean>`run.lease_expires_at IS NOT NULL AND run.lease_expires_at <= clock_timestamp()`)
    .where('turn.status', '=', 'running').where('turn.final_message_id', 'is', null)
    .where(sql<boolean>`EXISTS (SELECT 1 FROM agent_session_step AS step
      WHERE step.tenant_id = run.tenant_id AND step.session_id = run.session_id AND step.run_id = run.id
        AND step.status = 'failed' AND step.error_json ->> 'schema' = 'sara.step-recovery.continuation-unavailable.v1'
        AND step.error_json ->> 'error_code' = 'STEP_CONTINUATION_UNAVAILABLE'
        AND step.error_json ->> 'retryable_by_agent' = 'false')`)
    .executeTakeFirst()
}

export function recoveryReadFailedPreparation(scope: TenantScope, runId: string, sessionId: string, turnId: string, threadId: string) {
  return (scope.trx ?? resolveTenantConnection(scope.tenantId)).selectFrom('agent_session_run as run')
    .where('run.tenant_id', '=', scope.tenantId)
        .innerJoin('chat_turn as turn', join => join.onRef('turn.tenant_id', '=', 'run.tenant_id')
          .onRef('turn.id', '=', 'run.chat_turn_id').onRef('turn.agent_session_id', '=', 'run.session_id'))
        .select(['run.started_at', 'turn.user_message_id'])
        .where('run.id', '=', runId)
        .where('run.session_id', '=', sessionId).where('turn.id', '=', turnId)
        .where('turn.thread_id', '=', threadId).executeTakeFirst()
}

export function recoveryReadContinuationLease(scope: TenantScope, runId: string, sessionId: string) {
  return (scope.trx ?? resolveTenantConnection(scope.tenantId)).selectFrom('agent_session_run')
    .where('tenant_id', '=', scope.tenantId).select(['lease_owner', 'lease_generation'])
          .where('id', '=', runId).where('session_id', '=', sessionId)
          .where('finished_at', 'is', null).where('lease_generation', '>', 0)
          .where(sql<boolean>`lease_expires_at IS NOT NULL AND lease_expires_at <= clock_timestamp()`)
          .executeTakeFirst()
}

export interface ChatRunStallFence extends RepositoryRunLeaseFence {
  staleBefore: Date
}

function stalledChatRunPredicate(
  run: string, fence: ChatRunStallFence, phase: 'probe' | 'open_turn_write' | 'terminal_turn_write' = 'probe',
) {
  const column = (name: string) => sql.ref(`${run}.${name}`)
  // A reply may queue knowledge writes that legally finish after the visible turn is terminal
  // (the reply commits first; the queued write drains under the same live lease). Until every
  // announced queued call has a settled step, a terminal turn is still active work, not a stall.
  // A failed drain records the original call id in its error step and therefore also settles.
  const pendingQueuedMemory = hasPendingChatMemory(run, 'any')
  const terminalTurn = sql`turn.status IN ('completed', 'failed', 'cancelled') AND NOT ${pendingQueuedMemory}`
  // An open-turn finalization rechecks progress even though it has tentatively written the
  // terminal turn in its transaction. The caller already proved turn ownership under lock.
  const boundTurn = phase === 'probe' ? sql`turn.active_run_id = ${column('id')}` : sql`turn.id IS NOT NULL`
  const noProgress = sql`(
    session.active_run_id = ${column('id')}
    AND (${column('chat_turn_id')} IS NULL OR ${boundTurn})
    AND ${column('started_at')} <= ${fence.staleBefore}
    AND NOT EXISTS (
      SELECT 1 FROM agent_session_step AS step
      WHERE step.tenant_id = session.tenant_id AND step.run_id = ${column('id')}
        AND step.created_at > ${fence.staleBefore}
    )
    AND NOT EXISTS (
      SELECT 1 FROM ai_provider_attempt AS attempt
      LEFT JOIN ai_provider_attempt_outcome AS outcome
        ON outcome.tenant_id = attempt.tenant_id AND outcome.attempt_id = attempt.id
      WHERE attempt.tenant_id = session.tenant_id AND attempt.run_id = ${column('id')}::text
        AND (attempt.started_at > ${fence.staleBefore}
          OR (attempt.deadline_at > statement_timestamp() AND outcome.attempt_id IS NULL))
    )
  )`
  const eligible = phase === 'probe' ? sql`(${terminalTurn} OR ${noProgress})`
    : phase === 'terminal_turn_write' ? terminalTurn : noProgress
  return sql<boolean>`
    ${column('lease_owner')} = ${fence.owner}
    AND ${column('lease_generation')} = ${fence.generation}
    AND ${column('lease_expires_at')} > statement_timestamp()
    AND EXISTS (
      SELECT 1 FROM agent_session AS session
      LEFT JOIN chat_turn AS turn ON turn.tenant_id = session.tenant_id
        AND turn.id = ${column('chat_turn_id')} AND turn.agent_session_id = session.id
        AND turn.thread_id = session.source_entity_id
      WHERE session.tenant_id = ${column('tenant_id')} AND session.id = ${column('session_id')}
        AND session.session_type = 'chat' AND session.source_entity_type = 'chat_thread'
        AND ${eligible}
    )`
}

function stalledChatRunMayFinalize(run: string) {
  const column = (name: string) => sql.ref(`${run}.${name}`)
  // The P06 owner still settles running steps and an open recovery confirmation after lease
  // expiry. An already journaled unknown outcome alone does not keep the Chat session locked.
  return sql<boolean>`
    NOT EXISTS (
      SELECT 1 FROM agent_session_step AS step
      WHERE step.tenant_id = ${column('tenant_id')} AND step.run_id = ${column('id')}
        AND step.status = 'running'
    ) AND NOT EXISTS (
      SELECT 1 FROM agent_session AS session
      WHERE session.tenant_id = ${column('tenant_id')} AND session.id = ${column('session_id')}
        AND session.active_run_id = ${column('id')}
        AND session.decision_state LIKE 'recovery_blocked%'
    ) AND NOT EXISTS (
      SELECT 1 FROM agent_session_ask AS ask
      WHERE ask.tenant_id = ${column('tenant_id')} AND ask.session_id = ${column('session_id')}
        AND ask.status = 'open'
        AND ask.resume_payload -> 'recovery' ->> 'schema' = 'sara.step-recovery.confirmation.v1'
        AND ask.resume_payload -> 'recovery' ->> 'run_id' = ${column('id')}::text
    )`
}

export function recoveryReadStalledChatRun(
  scope: TenantScope,
  input: { runId: string; sessionId: string; threadId: string },
  fence: ChatRunStallFence,
) {
  const db = scope.trx ?? resolveTenantConnection(scope.tenantId)
  return db.selectFrom('agent_session_run as run')
    .innerJoin('agent_session as session', join => join.onRef('session.tenant_id', '=', 'run.tenant_id')
      .onRef('session.id', '=', 'run.session_id'))
    .leftJoin('chat_turn as turn', join => join.onRef('turn.tenant_id', '=', 'run.tenant_id')
      .onRef('turn.id', '=', 'run.chat_turn_id').onRef('turn.agent_session_id', '=', 'run.session_id'))
    .select(['run.started_at', 'run.chat_turn_id', 'run.lease_expires_at', 'turn.completed_at'])
    .select(stalledChatRunMayFinalize('run').as('may_finalize'))
    .select(sql<Date | null>`(
      SELECT max(step.created_at) FROM agent_session_step AS step
      WHERE step.tenant_id = run.tenant_id AND step.run_id = run.id
    )`.as('last_step_at'))
    .select(sql<Date | null>`(
      SELECT max(attempt.started_at) FROM ai_provider_attempt AS attempt
      WHERE attempt.tenant_id = run.tenant_id AND attempt.run_id = run.id::text
    )`.as('last_provider_attempt_at'))
    .where('run.tenant_id', '=', scope.tenantId)
    .where('run.id', '=', input.runId)
    .where('run.session_id', '=', input.sessionId)
    .where('session.source_entity_id', '=', input.threadId)
    .where('run.finished_at', 'is', null)
    .where(stalledChatRunPredicate('run', fence))
    .executeTakeFirst()
}

export function recoveryTerminalizeRun(scope: TenantScope, runId: string, reason: string, message: string, runtimeFailure: Record<string, unknown> | undefined, now: Date, stallFence?: ChatRunStallFence) {
  return (scope.trx ?? resolveTenantConnection(scope.tenantId))
        .updateTable('agent_session_run')
    .where('tenant_id', '=', scope.tenantId)
        .set({
          decision_state_after:
            reason === 'queue_wait_timeout' ? 'queue_recovered' : 'blocked',
          stop_reason: reason,
          error_json: {
            message,
            recovered_by: 'ai_employee_chat_run_recovery',
            reason: reason,
            ...(runtimeFailure ? { cause: runtimeFailure } : {}),
          },
          finished_at: now,
          ...(stallFence ? { lease_expires_at: now } : {}),
          updated_at: now,
        })
        
        .where('id', '=', runId)
        .where('finished_at', 'is', null)
        .$if(reason === 'stale_progress_timeout' || reason === 'runtime_timeout', query => query.where(sql<boolean>`NOT EXISTS (
          SELECT 1 FROM ai_provider_attempt AS attempt
          LEFT JOIN ai_provider_attempt_outcome AS outcome
            ON outcome.tenant_id = attempt.tenant_id AND outcome.attempt_id = attempt.id
          WHERE attempt.tenant_id = ${scope.tenantId} AND attempt.run_id = ${runId}
            AND attempt.deadline_at > statement_timestamp() AND outcome.attempt_id IS NULL
        )`))
        .$if(Boolean(stallFence), query => query
          .where('chat_turn_id', 'is', null)
          .where(stalledChatRunPredicate('agent_session_run', stallFence!))
          .where(stalledChatRunMayFinalize('agent_session_run')))
        .returning('id').executeTakeFirst()
}

export function recoveryReadRunCompletion(scope: TenantScope, runId: string) {
  return (scope.trx ?? resolveTenantConnection(scope.tenantId)).selectFrom('agent_session_run')
    .where('tenant_id', '=', scope.tenantId).select('finished_at')
          .where('id', '=', runId).executeTakeFirst()
}

export function recoveryReadRunState(scope: TenantScope, runId: string) {
  return (scope.trx ?? resolveTenantConnection(scope.tenantId))
        .selectFrom('agent_session_run')
    .where('tenant_id', '=', scope.tenantId)
        .select(['stop_reason', 'decision_state_after', 'finished_at', 'error_json', 'lease_owner', 'lease_generation', 'lease_expires_at', 'started_at'])
        
        .where('id', '=', runId)
        .executeTakeFirst()
}

export function eventsReadSessionIdentity(scope: TenantScope, sessionId: string) {
  return (scope.trx ?? resolveTenantConnection(scope.tenantId))
            .selectFrom('agent_session')
    .where('tenant_id', '=', scope.tenantId)
            .select(['id'])
            .where('id', '=', sessionId)
            
            .executeTakeFirst()
}

export function messagesFindReusableSession(scope: TenantScope, threadId: string, assignedAgentId: string, agentLoopVersion: string) {
  return (scope.trx ?? resolveTenantConnection(scope.tenantId))
    .selectFrom('agent_session')
    .where('tenant_id', '=', scope.tenantId)
    .select(agentSessionColumns.detail)
    
    .where('session_type', '=', 'chat')
    .where('source_entity_type', '=', 'chat_thread')
    .where('source_entity_id', '=', threadId)
    .where('agent_id', '=', assignedAgentId)
    .where('agent_loop_version', '=', agentLoopVersion)
    .orderBy('updated_at', 'desc')
    .limit(1)
    .executeTakeFirst()
}

export function messagesReadCancellationSession(scope: TenantScope, threadId: string) {
  return (scope.trx ?? resolveTenantConnection(scope.tenantId))
    .selectFrom('agent_session')
    .where('tenant_id', '=', scope.tenantId)
    .select(['id', 'active_run_id', 'lock_status', 'status'])
    
    .where('session_type', '=', 'chat')
    .where('source_entity_type', '=', 'chat_thread')
    .where('source_entity_id', '=', threadId)
    .orderBy('updated_at', 'desc')
    .executeTakeFirst()
}

export function messagesCancelUnfinishedRun(scope: TenantScope, runId: string, now: Date) {
  return (scope.trx ?? resolveTenantConnection(scope.tenantId))
      .updateTable('agent_session_run')
    .where('tenant_id', '=', scope.tenantId)
      .set({
        decision_state_after: 'cancelled',
        stop_reason: 'cancelled_by_user',
        error_json: { message: 'Cancelled by user' },
        finished_at: now,
        updated_at: now,
      })
      
      .where('id', '=', runId)
      .where('finished_at', 'is', null)
      .returning('id')
      .executeTakeFirst()
}

export function messagesCancelIdleSession(scope: TenantScope, sessionId: string, lockStatus: Selectable<Database['agent_session']>['lock_status'], patch: Updateable<Database['agent_session']>) {
  return (scope.trx ?? resolveTenantConnection(scope.tenantId))
        .updateTable('agent_session')
    .where('tenant_id', '=', scope.tenantId)
        .set(patch)
        
        .where('id', '=', sessionId)
        .where('active_run_id', 'is', null)
        .where('lock_status', '=', lockStatus)
        .returning('id')
        .executeTakeFirst()
}

export function streamReadPreparationRetry(scope: TenantScope, input: { sessionId: string; turnId: string; afterMessageId: string; threadId: string }, originRunId: string, candidateRunId: string) {
  return (scope.trx ?? resolveTenantConnection(scope.tenantId)).selectFrom('agent_session_pending_event as marker')
    .where('marker.tenant_id', '=', scope.tenantId)
      .innerJoin('agent_session_run as successor', join => join
        .onRef('successor.tenant_id', '=', 'marker.tenant_id')
        .onRef('successor.session_id', '=', 'marker.session_id'))
      .select('successor.started_at')
      .where('marker.session_id', '=', input.sessionId)
      .where('marker.event_type', '=', 'chat.preparation.retry')
      .where('marker.dedupe_key', '=', `chat:preparation-retry:${input.turnId}`)
      .where(sql<boolean>`marker.event_payload @> ${JSON.stringify({ schema: 'sara.chat-preparation-retry.v1',
        origin_run_id: originRunId, chat_turn_id: input.turnId, message_id: input.afterMessageId,
        thread_id: input.threadId })}::jsonb`)
      .where('successor.id', '=', candidateRunId).where('successor.chat_turn_id', '=', input.turnId)
      .executeTakeFirst()
}

export function streamReadToolStep(scope: TenantScope, runId: string, stepIndex: number, toolName: string) {
  return (scope.trx ?? resolveTenantConnection(scope.tenantId)).selectFrom('agent_session_step')
    .where('tenant_id', '=', scope.tenantId)
          .select(['input_json', 'normalized_input_json', 'result_json'])
          .where('run_id', '=', runId)
          .where('step_index', '=', stepIndex).where('tool_key', '=', toolName).executeTakeFirst()
}

export function streamReadCurrentStep(scope: TenantScope, runId: string) {
  return (scope.trx ?? resolveTenantConnection(scope.tenantId)).selectFrom('agent_session_step')
    .where('tenant_id', '=', scope.tenantId)
      .select(['step_index', 'tool_key', 'input_json', 'normalized_input_json', 'result_json', 'result_status'])
      .where('run_id', '=', runId)
      .orderBy('step_index', 'desc').limit(1).executeTakeFirst()
}

/** One row that moves whenever an open chat stream has something new to read: the turn, its
    session and active run (lease renewal included) and the newest progress event, which also
    covers writers that send no wake notification. A version hint only; it authorizes nothing. */
export function streamReadTurnWakeVersion(scope: TenantScope, turnId: string) {
  return (scope.trx ?? resolveTenantConnection(scope.tenantId))
    .selectFrom('chat_turn as turn')
    .leftJoin('agent_session as session', join => join
      .onRef('session.tenant_id', '=', 'turn.tenant_id')
      .onRef('session.id', '=', 'turn.agent_session_id'))
    .leftJoin('agent_session_run as run', join => join
      .onRef('run.tenant_id', '=', 'turn.tenant_id')
      .onRef('run.id', '=', 'turn.active_run_id'))
    .select(eb => [
      'turn.status as turn_status',
      'turn.updated_at as turn_updated_at',
      // Reply persistence can commit the final message id/completed_at in a path that does not
      // move updated_at again (e.g. cancelled reply recovery). The timer skip branch must see it.
      'turn.final_message_id as turn_final_message_id',
      'turn.completed_at as turn_completed_at',
      'session.status as session_status',
      'session.decision_state as session_decision_state',
      'session.updated_at as session_updated_at',
      'run.decision_state_after as run_decision_state_after',
      'run.updated_at as run_updated_at',
      eb.selectFrom('agent_session_progress_event as progress')
        .select('progress.id')
        .where('progress.tenant_id', '=', scope.tenantId)
        .whereRef('progress.session_id', '=', 'turn.agent_session_id')
        .orderBy('progress.created_at', 'desc')
        .orderBy('progress.id', 'desc')
        .limit(1)
        .as('latest_progress_id'),
    ])
    .where('turn.tenant_id', '=', scope.tenantId)
    .where('turn.id', '=', turnId)
    .executeTakeFirst()
}

export function streamReadTerminalSessionAndActiveRun(scope: TenantScope, sessionId: string) {
  return (scope.trx ?? resolveTenantConnection(scope.tenantId))
    .selectFrom('agent_session as session')
    .leftJoin('agent_session_run as run', join => join
      .onRef('run.tenant_id', '=', 'session.tenant_id')
      .onRef('run.session_id', '=', 'session.id')
      .onRef('run.id', '=', 'session.active_run_id'))
    .select([
      'session.id',
      'session.status',
      'session.decision_state',
      'session.active_run_id',
      'run.id as run_id',
      'run.decision_state_after as run_decision_state_after',
      'run.error_json as run_error_json',
    ])
    .where('session.tenant_id', '=', scope.tenantId)
    .where('session.id', '=', sessionId)
    .executeTakeFirst()
}

export function streamReadRunStart(scope: TenantScope, sessionId: string, runId: string) {
  return (scope.trx ?? resolveTenantConnection(scope.tenantId))
        .selectFrom('agent_session_run')
    .where('tenant_id', '=', scope.tenantId)
        .select(['id', 'started_at'])
        
        .where('session_id', '=', sessionId)
        .where('id', '=', runId)
        .executeTakeFirst()
}

export function streamReadSessionBinding(scope: TenantScope, threadId: string, sessionId?: string | null) {
let sessionQuery = (scope.trx ?? resolveTenantConnection(scope.tenantId))
    .selectFrom('agent_session').where('tenant_id', '=', scope.tenantId)
    .select([
      'id',
      'agent_id',
      'agent_loop_version',
      'active_run_id',
      'status',
      'decision_state',
      'updated_at',
    ])
    .where('session_type', '=', 'chat')
    .where('source_entity_type', '=', 'chat_thread')
    .where('source_entity_id', '=', threadId)
  if (sessionId) {
    sessionQuery = sessionQuery.where('id', '=', sessionId)
  }
  return sessionQuery.orderBy('updated_at', 'desc').executeTakeFirst()
}

export function listTaskRuntimeSessionsPage(scope: TenantScope, taskId: string, loopVersion: string | undefined, page: AgentSessionPageInput = {}) {
  let query = (scope.trx ?? resolveTenantConnection(scope.tenantId))
        .selectFrom('agent_session as session').where('session.tenant_id', '=', scope.tenantId)
        .leftJoin('agent as agent', 'agent.id', 'session.agent_id')
        .select([
          'session.id',
          'session.tenant_id',
          'session.session_type',
          'session.source_entity_type',
          'session.source_entity_id',
          'session.agent_id',
          'session.agent_loop_version',
          'session.status',
          'session.decision_state',
          'session.awaiting_input',
          'session.next_recheck_at',
          'session.lock_status',
          'session.active_run_id',
          'session.focus_subtask_id',
          'session.focus_subtask_title',
          'session.updated_at',
          'agent.display_name as agent_display_name',
          'agent.name as agent_name',
          'agent.role_name as agent_role_name',
          'agent.role as agent_role',
        ])
        .where('session.source_entity_type', '=', 'task')
        .where('session.source_entity_id', '=', taskId)

  if (loopVersion) query = query.where('session.agent_loop_version', '=', loopVersion)
  return keysetPage({ query: (scope.trx ?? resolveTenantConnection(scope.tenantId)).selectFrom(query.as('candidate_page')).select(['id', 'tenant_id', 'session_type', 'source_entity_type', 'source_entity_id', 'agent_id', 'agent_loop_version', 'status', 'decision_state', 'awaiting_input', 'next_recheck_at', 'lock_status', 'active_run_id', 'focus_subtask_id', 'focus_subtask_title', 'updated_at', 'agent_display_name', 'agent_name', 'agent_role_name', 'agent_role']), key: [{ column: 'updated_at', direction: 'desc' }, 'id'], after: page.after, size: page.size })
}

export async function listTaskRuntimeRunsPage(scope: TenantScope, sessionIds: string[], page: AgentSessionPageInput = {}) {
  if (!sessionIds.length) return { rows: [], next: null }
  const ids = await keysetPage({ query: tenantSelect(scope, 'agent_session_run').select(['id', 'created_at'])
    .where('session_id', 'in', sessionIds), key: [{ column: 'created_at', direction: 'desc' }, 'id'], after: page.after, size: page.size })
  const rows = ids.rows.length ? await tenantSelect(scope, 'agent_session_run').select(agentSessionRunColumns.detail)
    .where('id', 'in', ids.rows.map(row => row.id)).where('session_id', 'in', sessionIds).execute() : []
  const byId = new Map(rows.map(row => [row.id, row]))
  return { rows: ids.rows.map(row => { const detail = byId.get(row.id); if (!detail) throw new Error('An admitted agent-session page row disappeared during detail loading'); return detail }), next: ids.next }
}

export function listRecoveryBackgroundDependenciesPage(scope: TenantScope, nowMs: number, staleAfterMs: number, page: AgentSessionPageInput = {}) {
    const query = (scope.trx ?? resolveTenantConnection(scope.tenantId))
      .selectFrom('chat_turn as turn').where('turn.tenant_id', '=', scope.tenantId)
      .where(excludeExternalAgentSession('turn'))
      .leftJoin('agent_session_run as agent_run', (join) =>
        join
          .onRef('agent_run.chat_turn_id', '=', 'turn.id')
          .onRef('agent_run.tenant_id', '=', 'turn.tenant_id')
      )
      .leftJoin('tool_broker_run as broker', (join) =>
        join
          .onRef('broker.agent_session_run_id', '=', 'agent_run.id')
          .onRef('broker.tenant_id', '=', 'turn.tenant_id')
      )
      .select([
        'turn.tenant_id as tenant_id',
        'turn.id as turn_id',
        'agent_run.id as agent_run_id',
        'turn.thread_id as thread_id',
        'turn.agent_session_id as agent_session_id',
        'turn.active_run_id as active_run_id',
        'turn.updated_at as turn_updated_at',
        'broker.id as broker_run_id',
        'broker.status as broker_status',
        'broker.semantic_progress_at as broker_semantic_progress_at',
        'broker.started_at as broker_started_at',
        'broker.created_at as broker_created_at',
        'broker.completed_at as broker_completed_at',
      ])
      .where('turn.status', '=', 'background')
      .where('turn.final_message_id', 'is', null)
      .where('turn.updated_at', '<', new Date(nowMs - staleAfterMs))


  return keysetPage({ query: (scope.trx ?? resolveTenantConnection(scope.tenantId)).selectFrom(query.as('candidate_page')).select(['tenant_id', 'turn_id', 'agent_run_id', 'thread_id', 'agent_session_id', 'active_run_id', 'turn_updated_at', 'broker_run_id', 'broker_status', 'broker_semantic_progress_at', 'broker_started_at', 'broker_created_at', 'broker_completed_at']), key: ['turn_updated_at', 'turn_id', 'agent_run_id', 'broker_run_id'], after: page.after, size: page.size })
}

export function listRecoveryQueuedSessionsPage(scope: TenantScope, now: Date, cutoff: { configured: boolean; epochMs: number | null }, page: AgentSessionPageInput = {}) {
          // A worker can lose its checkout before the first run and again in its failure listener.
          // Keep the session keyset unique even when other turns are waiting behind that dispatch.
          const unclaimed = sql<boolean>`turn.status = 'dispatching' AND turn.queue_job_id IS NOT NULL
            AND turn.final_message_id IS NULL AND turn.cancel_requested_at IS NULL
            AND NOT EXISTS (SELECT 1 FROM agent_session_run started
              WHERE started.tenant_id = turn.tenant_id AND started.session_id = session.id
                AND started.chat_turn_id = turn.id)`
          let query = (scope.trx ?? resolveTenantConnection(scope.tenantId))
            .selectFrom('chat_turn as turn').where('turn.tenant_id', '=', scope.tenantId)
            .where(excludeExternalAgentSession('turn'))
            .innerJoin('agent_session as session', (join) => join
              .onRef('session.tenant_id', '=', 'turn.tenant_id')
              .onRef('session.source_entity_id', '=', 'turn.thread_id')
              .onRef('session.agent_id', '=', 'turn.agent_id')
              .onRef('session.agent_loop_version', '=', 'turn.agent_loop_version')
              .on((eb) => eb.or([
                eb('turn.agent_session_id', 'is', null),
                eb('turn.agent_session_id', '=', eb.ref('session.id')),
              ])))
            .select(['session.tenant_id', 'session.id as session_id', 'session.source_entity_id as thread_id'])
            .select(sql<string | null>`max(turn.id::text) FILTER (WHERE ${unclaimed})`.as('unclaimed_turn_id'))
            .select(sql<string | null>`max(turn.queue_job_id) FILTER (WHERE ${unclaimed})`.as('unclaimed_job_id'))
            .groupBy(['session.tenant_id', 'session.id', 'session.source_entity_id'])
            .where('turn.status', 'in', ['queued', 'dispatching'])
            .where(eb => eb.or([
              eb('turn.status', '=', 'queued'),
              eb('turn.queue_job_id', 'is', null),
              unclaimed,
              eb.exists(eb.selectFrom('agent_session_run as refused').select('refused.id')
                .whereRef('refused.tenant_id', '=', 'turn.tenant_id')
                .whereRef('refused.session_id', '=', 'session.id')
                .whereRef('refused.chat_turn_id', '=', 'turn.id')
                .where('refused.stop_reason', '=', 'chat_turn_busy')
                .where('refused.finished_at', 'is not', null).where('refused.executed_action_count', '=', 0)),
            ]))
            .where('turn.active_run_id', 'is', null)
            .where('turn.created_at', '<', new Date(now.getTime() - 60_000))
            .where('session.session_type', '=', 'chat')
            .where('session.source_entity_type', '=', 'chat_thread')
            .where('session.active_run_id', 'is', null)
            .where('session.status', '!=', 'cancelled')
          if (cutoff.configured) {
            // Match the existing Chat heartbeat's source eligibility: the thread must contain
            // human activity after the configured cutoff, not merely a recent worker write.
            query = query.where((eb) => eb.exists(eb
              .selectFrom('chat_messages as human')
              .select('human.id')
              .whereRef('human.thread_id', '=', 'session.source_entity_id')
              .where('human.role', '=', 'user')
              .where('human.created_at', '>', new Date(cutoff.epochMs!))))
          }

 return keysetPage({ query: (scope.trx ?? resolveTenantConnection(scope.tenantId)).selectFrom(query.as('candidate_page')).select(['tenant_id', 'session_id', 'thread_id', 'unclaimed_turn_id', 'unclaimed_job_id']), key: 'session_id', after: page.after, size: page.size })
}

export async function listRecoveryOrphanActiveSessionsPage(scope: TenantScope, page: AgentSessionPageInput = {}) {
    const query = (scope.trx ?? resolveTenantConnection(scope.tenantId))
      .selectFrom('agent_session as s').where('s.tenant_id', '=', scope.tenantId)
      .innerJoin('agent_session_run as r', join => join.onRef('r.id', '=', 's.active_run_id').onRef('r.tenant_id', '=', 's.tenant_id'))
      .select(['s.id as session_id', 's.active_run_id as run_id', 'r.started_at'])
      .where('s.session_type', '=', 'chat')
      .where('s.source_entity_type', '=', 'chat_thread')
      .where('s.status', '=', 'active')
      .where('s.active_run_id', 'is not', null)
      .where('r.finished_at', 'is', null)

 const ids = await keysetPage({ query: (scope.trx ?? resolveTenantConnection(scope.tenantId)).selectFrom(query.as('candidate_page')).select(['session_id', 'run_id', 'started_at']), key: ['started_at', 'session_id'], after: page.after, size: page.size })
 if (!ids.rows.length) return { rows: [], next: ids.next }
 const rows = await (scope.trx ?? resolveTenantConnection(scope.tenantId)).selectFrom('agent_session as s').where('s.tenant_id', '=', scope.tenantId)
 .innerJoin('agent_session_run as r', join => join.onRef('r.id', '=', 's.active_run_id').onRef('r.tenant_id', '=', 's.tenant_id'))
      .select([
        's.tenant_id',
        's.source_entity_id',
        's.id as session_id',
        's.active_run_id',
        'r.chat_turn_id as turn_id',
        'r.started_at',
        'r.finished_at',
        'r.stop_reason',
        'r.decision_state_after',
        'r.error_json',
        'r.lease_owner',
        'r.lease_generation',
        'r.lease_expires_at',
      ])
 .where('s.id', 'in', ids.rows.map(row => row.session_id)).where('r.id', 'in', ids.rows.map(row => row.run_id!)).execute()
 const byId = new Map(rows.map(row => [row.session_id, row]))
 return { rows: ids.rows.map(row => { const detail = byId.get(row.session_id); if (!detail) throw new Error('An admitted agent-session page row disappeared during detail loading'); return detail }), next: ids.next }
}

export function listRecoveryPresentationSessionsPage(scope: TenantScope, page: AgentSessionPageInput = {}) {
        const query = (scope.trx ?? resolveTenantConnection(scope.tenantId)).selectFrom('agent_session_pending_event as cause').where('cause.tenant_id', '=', scope.tenantId)
          .innerJoin('agent_session as session', join => join
            .onRef('session.tenant_id', '=', 'cause.tenant_id').onRef('session.id', '=', 'cause.session_id'))
          // Keep the sparse causes outside the job lookup: the old plan scanned the inbox
          // once for every eligible job. OFFSET 0 preserves this PK lookup without limiting rows.
          .innerJoinLateral(eb => eb.selectFrom('ai_knowledge_job as job')
            .select('job.id')
            .whereRef('job.tenant_id', '=', 'cause.tenant_id')
            .where('job.id', '=', pendingEventUuidReference('cause', 'job_id'))
            .where('job.job_type', '=', 'audio_presentation')
            .where(sql<boolean>`job.metadata_json #>> '{presentation_completion_delivery,message_id}' IS NULL`)
            .where(sql<boolean>`coalesce(job.metadata_json #>> '{presentation_completion_delivery,state}', '') <> 'exhausted'`)
            .where(sql<boolean>`coalesce(job.metadata_json #>> '{presentation_completion_delivery,state}', '') <> 'blocked'`)
            .offset(0).as('job'), join => join.onTrue())
          .select(['cause.tenant_id as tenant_id', 'cause.session_id as session_id'])
          .select(sql<Date | null>`(SELECT max(message.created_at) FROM chat_messages AS message
            WHERE message.thread_id = session.source_entity_id AND message.role = 'user')`.as('source_human_activity_at'))
          .where('cause.event_type', '=', 'session.presentation_finished')
          .where('cause.processed_at', 'is', null)
          .distinct()

 return keysetPage({ query: (scope.trx ?? resolveTenantConnection(scope.tenantId)).selectFrom(query.as('candidate_page')).select(['tenant_id', 'session_id', 'source_human_activity_at']), key: 'session_id', after: page.after, size: page.size })
}

export function listMessagesCancellableBrokerRunsPage(scope: TenantScope, threadId: string, page: AgentSessionPageInput = {}, turnId?: string) {
  const query = (scope.trx ?? resolveTenantConnection(scope.tenantId))
    .selectFrom('tool_broker_run as broker').where('broker.tenant_id', '=', scope.tenantId)
    .innerJoin('agent_session_run as agent_run', (join) =>
      join
        .onRef('agent_run.id', '=', 'broker.agent_session_run_id')
        .onRef('agent_run.tenant_id', '=', 'broker.tenant_id')
    )
    .innerJoin('chat_turn as turn', (join) =>
      join
        .onRef('turn.id', '=', 'agent_run.chat_turn_id')
        .onRef('turn.tenant_id', '=', 'broker.tenant_id')
    )
    .select(['broker.id'])
    .distinct()
    .where('turn.thread_id', '=', threadId)
    .$if(Boolean(turnId), (scoped) => scoped.where('turn.id', '=', turnId!))
    .where('broker.status', 'not in', ['completed', 'partial', 'failed', 'cancelled', 'timed_out'])

 return keysetPage({ query: (scope.trx ?? resolveTenantConnection(scope.tenantId)).selectFrom(query.as('candidate_page')).select(['id']), key: 'id', after: page.after, size: page.size })
}

export async function listProactiveHistoryPage(scope: TenantScope, sessionId: string,
  position: { at: string; id: string; kind: 'run' | 'wake' | 'context' } | null, size: number) {
  const db = scope.trx ?? resolveTenantConnection(scope.tenantId)
  const history = sql<{ kind: 'run' | 'wake' | 'context'; id: string; at: string; value: Record<string, unknown> }>`(
      SELECT kind, id, to_char(at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS at, value
      FROM (
        SELECT 'run'::text AS kind, run.id, run.started_at AS at,
          jsonb_build_object('started_at', run.started_at, 'finished_at', run.finished_at,
            'outcome', CASE WHEN run.finished_at IS NULL THEN 'running'
              WHEN run.stop_reason LIKE 'cancelled%' THEN 'cancelled'
              WHEN run.error_json IS NOT NULL THEN 'failed' ELSE COALESCE(run.decision_state_after, 'completed') END, 'error_code', CASE WHEN run.error_json IS NOT NULL THEN COALESCE(run.error_json->>'code', run.error_json->>'error_code', run.stop_reason) END,
            'chat_turn_id', run.chat_turn_id, 'model', run.model_id, 'config_revision', run.tool_scope_snapshot_json->'proactive'->'config_revision',
            'trigger', COALESCE((SELECT wake.event_payload->>'trigger' FROM agent_session_pending_event wake
              WHERE wake.tenant_id=run.tenant_id AND wake.session_id=run.session_id AND wake.event_type='proactive.wakeup'
                AND wake.event_payload->>'chat_turn_id'=run.chat_turn_id::text LIMIT 1), 'message'),
            'tools', (SELECT COALESCE(jsonb_agg(jsonb_build_object('name', tool_key, 'count', n)), '[]'::jsonb)
              FROM (SELECT tool_key, count(*) n FROM agent_session_step step WHERE step.tenant_id=run.tenant_id
                AND step.run_id=run.id GROUP BY tool_key) tools)) AS value
        FROM agent_session_run run WHERE run.tenant_id=${scope.tenantId}::uuid AND run.session_id=${sessionId}::uuid
        UNION ALL
        SELECT 'wake', wake.id, wake.created_at,
          jsonb_build_object('created_at',wake.created_at,'processed_at',wake.processed_at,
            'chat_turn_id',wake.event_payload->>'chat_turn_id','trigger',wake.event_payload->>'trigger','outcome',COALESCE(wake.event_payload->>'outcome',CASE WHEN wake.processed_at IS NULL THEN 'pending' END),
            'failure_code',wake.event_payload->>'failure_code','deltas',
              (SELECT COALESCE(jsonb_agg(jsonb_build_object('source', delta->'source', 'status',delta->'status',
                'count',delta->'count','total',delta->'total','has_more',delta->'has_more')), '[]'::jsonb)
               FROM jsonb_array_elements(CASE WHEN jsonb_typeof(wake.event_payload->'deltas')='array'
                 THEN wake.event_payload->'deltas' ELSE '[]'::jsonb END) delta))
          || CASE WHEN wake.event_payload ? 'wake_detail_ref'
            THEN jsonb_build_object('wake_detail_ref',wake.event_payload->'wake_detail_ref') ELSE '{}'::jsonb END
        FROM agent_session_pending_event wake WHERE wake.tenant_id=${scope.tenantId}::uuid AND wake.session_id=${sessionId}::uuid
          AND wake.event_type='proactive.wakeup'
        UNION ALL
        SELECT 'context', block.id, block.created_at,
          jsonb_build_object('block_type',block.block_type,'created_at',block.created_at,
            'content',left(block.content,2000),'char_count',length(block.content),
            'content_truncated',length(block.content)>2000)
        FROM agent_session_context_block block WHERE block.tenant_id=${scope.tenantId}::uuid AND block.session_id=${sessionId}::uuid
          AND block.block_type IN ('transcript_summary','conversation_compact')
      ) history
      ${position ? sql`WHERE (at, id, kind) < (${position.at}::timestamptz, ${position.id}::uuid, ${position.kind})` : sql``}

    
)`.as('history_page')
  return keysetPage({ query: db.selectFrom(history).select(['kind', 'id', 'at', 'value']),
    key: [{ column: 'at', direction: 'desc' }, { column: 'id', direction: 'desc' }, { column: 'kind', direction: 'desc' }], size })
}

export function runDetailsReadMemoryPassRun(scope: TenantScope, sessionId: string, turnId: string, runId: string) {
  return (scope.trx ?? resolveTenantConnection(scope.tenantId)).selectFrom('agent_session_run')
    .where('tenant_id', '=', scope.tenantId).select('id')
      .where('session_id', '=', sessionId)
      .where('chat_turn_id', '=', turnId).where('id', '=', runId).where('run_type', '=', 'system')
      .where(sql<boolean>`scope_kind = 'chat_memory_pass'`).executeTakeFirst()
}

export function runDetailsReadRun(scope: TenantScope, runId: string) {
  return (scope.trx ?? resolveTenantConnection(scope.tenantId)).selectFrom('agent_session_run as run')
    .where('run.tenant_id', '=', scope.tenantId)
      .innerJoin('agent_session as session', (join) => join.onRef('session.id', '=', 'run.session_id')
        .onRef('session.tenant_id', '=', 'run.tenant_id'))
      .leftJoin('chat_turn as receipt_turn', (join) => join.onRef('receipt_turn.id', '=', 'run.chat_turn_id')
        .onRef('receipt_turn.tenant_id', '=', 'run.tenant_id'))
      .select(['run.id', 'run.session_id', 'run.chat_turn_id', 'run.run_type', 'run.execution_mode', 'run.stop_reason',
        'run.prompt_hash', 'run.policy_id', 'run.model_id', 'run.tool_scope_hash', 'run.tool_scope_snapshot_json',
        'run.cumulative_prompt_tokens', 'run.cumulative_completion_tokens', 'run.started_at', 'run.finished_at',
        'session.source_entity_type', 'session.source_entity_id', 'receipt_turn.requested_by_user_id as receipt_user_id',
        'run.lease_generation', 'session.active_run_id'])
      .where('run.id', '=', runId).executeTakeFirst()
}

export function sourceRegistrationReadRunStart(scope: TenantScope, runId: string) {
  return (scope.trx ?? resolveTenantConnection(scope.tenantId)).selectFrom('agent_session_run')
    .where('tenant_id', '=', scope.tenantId).select('started_at')
    .where('id', '=', runId).executeTakeFirstOrThrow()
}

export function sourceRegistrationReadWriterStep(scope: TenantScope, sessionId: string, runId: string, stepId: string) {
  return (scope.trx ?? resolveTenantConnection(scope.tenantId)).selectFrom('agent_session_step as writer_step')
    .where('writer_step.tenant_id', '=', scope.tenantId)
    .innerJoin('agent_session_run as writer_run', join => join.onRef('writer_run.id', '=', 'writer_step.run_id').onRef('writer_run.tenant_id', '=', 'writer_step.tenant_id'))
    .select(['writer_step.step_index', 'writer_step.created_at', 'writer_run.started_at'])
    .where('writer_step.session_id', '=', sessionId)
    .where('writer_step.run_id', '=', runId).where('writer_step.id', '=', stepId).executeTakeFirstOrThrow()
}

export function getAgentRunForSourceTurn(scope: TenantScope, runId: string, turnId: string, lock = false) {
  const query = (scope.trx ?? resolveTenantConnection(scope.tenantId))
    .selectFrom('agent_session_run')
    .where('tenant_id', '=', scope.tenantId)
    .select(agentSessionRunColumns.detail)
    .where('id', '=', runId)
    .where('chat_turn_id', '=', turnId)
  return (lock ? query.forShare() : query).executeTakeFirst()
}

export function memoryPassReadExternalStep(scope: TenantScope, sessionId: string, stepId: string, replyAt: Date) {
  return (scope.trx ?? resolveTenantConnection(scope.tenantId)).selectFrom('agent_session_step as step')
    .where('step.tenant_id', '=', scope.tenantId)
      .innerJoin('agent_session_run as run', join => join.onRef('run.id', '=', 'step.run_id').onRef('run.tenant_id', '=', 'step.tenant_id'))
      .select(['step.result_json', 'step.run_id', 'step.created_at', 'step.tool_key', 'step.input_json'])
      .where('run.session_id', '=', sessionId)
      .where('step.id', '=', stepId).where('step.result_status', '=', 'success')
      .where('step.created_at', '<=', replyAt)
      .where('step.tool_key', 'in', withLegacyToolNames(CHAT_MEMORY_PASS_TOOL_SOURCE_KEYS))
      .where(sql<boolean>`coalesce(run.scope_kind,'')<>'chat_memory_pass'`).executeTakeFirst()
}

export async function listRunDetailsMemoryCommitStepsPage(scope: TenantScope, sessionId: string, runId: string, page: AgentSessionPageInput = {}) {
  const ids = await keysetPage({ query: tenantSelect(scope, 'agent_session_step').select('id')
    .where('session_id', '=', sessionId).where('run_id', '=', runId).where('tool_key', '=', 'memory_commit'),
    key: 'id', after: page.after, size: page.size })
  const rows = ids.rows.length ? await tenantSelect(scope, 'agent_session_step').select(['id', 'result_json'])
    .where('session_id', '=', sessionId).where('run_id', '=', runId).where('id', 'in', ids.rows.map(row => row.id)).execute() : []
  const byId = new Map(rows.map(row => [row.id, row]))
  return { rows: ids.rows.map(row => { const detail = byId.get(row.id); if (!detail) throw new Error('An admitted memory commit step disappeared during detail loading'); return detail }), next: ids.next }
}

export async function listRunDetailsStepsPage(scope: TenantScope, runId: string, page: AgentSessionPageInput = {}) {
  const ids = await keysetPage({ query: tenantSelect(scope, 'agent_session_step').select(['id', 'step_index'])
    .where('run_id', '=', runId), key: ['step_index', 'id'], after: page.after, size: page.size })
  const rows = ids.rows.length ? await tenantSelect(scope, 'agent_session_step')
    .select(['id', 'step_index', 'tool_key', 'result_status', 'latency_ms', 'created_at',
      sql<{ tool_result: unknown; queued_memory: unknown; memory_call_id: string | null }>`jsonb_build_object(
        'tool_result', result_json -> 'tool_result',
        'queued_memory', result_json -> 'queued_memory',
        'memory_call_id', CASE WHEN tool_key IN ('knowledge_remember', 'knowledge_correct')
          THEN COALESCE(result_json ->> 'original_tool_call_id', tool_call_id) END
      )`.as('result_json')])
    .where('run_id', '=', runId).where('id', 'in', ids.rows.map(row => row.id)).execute() : []
  const byId = new Map(rows.map(row => [row.id, row]))
  return { rows: ids.rows.map(row => { const detail = byId.get(row.id); if (!detail) throw new Error('An admitted agent-session page row disappeared during detail loading'); return detail }), next: ids.next }
}

export async function listMemoryPassNativeBrokerReceiptsPage(scope: TenantScope, sessionId: string, userId: string, replyAt: Date, page: AgentSessionPageInput = {}) {
  const query = (scope.trx ?? resolveTenantConnection(scope.tenantId)).selectFrom('tool_broker_run as broker').where('broker.tenant_id', '=', scope.tenantId)
    .innerJoin('agent_session_run as run', join => join.onRef('run.id', '=', 'broker.agent_session_run_id').onRef('run.tenant_id', '=', 'broker.tenant_id'))
    .select(['broker.id', 'broker.created_at'])
    .where('run.session_id', '=', sessionId).where('broker.requested_by', '=', userId).where('broker.status','=','completed')
    .where('broker.created_at', '<=', replyAt)
  const ids = await keysetPage({ query: (scope.trx ?? resolveTenantConnection(scope.tenantId)).selectFrom(query.as('candidate_page')).select(['id', 'created_at']), key: ['created_at', 'id'], after: page.after, size: page.size })
  const rows = ids.rows.length ? await (scope.trx ?? resolveTenantConnection(scope.tenantId)).selectFrom('tool_broker_run')
    .where('tenant_id', '=', scope.tenantId).select(['id', 'result_json', 'created_at']).where('id', 'in', ids.rows.map(row => row.id)).execute() : []
  const byId = new Map(rows.map(row => [row.id, row]))
  return { rows: ids.rows.map(row => { const detail = byId.get(row.id); if (!detail) throw new Error('An admitted agent-session page row disappeared during detail loading'); return detail }), next: ids.next }
}

export function listMemoryPassToolReceiptCandidatesPage(scope: TenantScope, sessionId: string, replyAt: Date, page: AgentSessionPageInput = {}) {
 const query = (scope.trx ?? resolveTenantConnection(scope.tenantId)).selectFrom('agent_session_step as step').where('step.tenant_id', '=', scope.tenantId)
    .innerJoin('agent_session_run as run', join => join.onRef('run.id', '=', 'step.run_id').onRef('run.tenant_id', '=', 'step.tenant_id'))
    .select(['step.id', 'step.tool_key', 'step.created_at'])
    .where('run.session_id', '=', sessionId).where('step.result_status', '=', 'success')
    .where('step.created_at', '<=', replyAt)
    .where('step.tool_key', 'in', withLegacyToolNames(CHAT_MEMORY_PASS_TOOL_SOURCE_KEYS))
    .where(sql<boolean>`coalesce(run.scope_kind,'')<>'chat_memory_pass'`)

 return keysetPage({ query: (scope.trx ?? resolveTenantConnection(scope.tenantId)).selectFrom(query.as('candidate_page')).select(['id', 'tool_key', 'created_at']), key: [{ column: 'created_at', direction: 'desc' }, { column: 'id', direction: 'desc' }], after: page.after, size: page.size })
}

const repositoryRunSourceReadTools = ['read_source', 'workspace_read', 'web_search', 'web_fetch', 'fetch_url', 'web_browse', 'web_page_read',
  'connected_system_read', 'connected_result_read', 'email_thread_lookup_one', 'email_thread_lookup_many', 'email_thread_search_text',
  'email_message_lookup_one', 'email_message_lookup_many', 'email_message_search', 'email_message_search_text']
export const runAuthoredArtifactTools = ['artifact_create', 'artifact_update'] as const
type RepositoryRunToolSourceRow = {
  id: string; tool_key: string; input_json: Record<string, any> | null; normalized_input_json: Record<string, any> | null;
  result_json: Record<string, any> | null; created_at: Date; run_id: string; session_id: string; agent_id: string;
  turn_id: string | null; thread_id: string | null; user_message_id: string | null; final_message_id: string | null; message_role: string | null
}
type RunningToolArtifactLookup = 'current' | 'history' | { sourceRunId: string; stepId: string }

type RunningToolArtifactSelection = { createdAt: Date; startedAt: Date; stepIndex: number; sameRunOnly?: true; includeEarlierToolResults?: true; includeBudgetCutReads?: true
  /** Shortened reads of other kinds are not loaded; without it every shortened read is. */
  budgetCutDomains?: readonly string[] }

/** One admission rule for the tool reads of a run or its thread; the callers choose what they ask each result. */
function runningToolArtifactSources(scope: TenantScope,
  input: { runId: string; sessionId: string; threadId?: string | null; userId: string },
  current: RunningToolArtifactSelection, lookup: RunningToolArtifactLookup, authoredSpec: boolean) {
  const selected = typeof lookup === 'object' ? lookup : undefined
  const history = lookup === 'history' || (selected !== undefined && selected.sourceRunId !== input.runId)
  if (history && (current.sameRunOnly || !input.threadId)) return null
  // The lateral boundaries keep the history lookup on thread -> turn -> run -> step indexes under RLS.
  const from = lookup === 'history' ? sql`
    FROM chat_turn turn
    JOIN LATERAL (
      SELECT prior_run.id,prior_run.tenant_id,prior_run.session_id,prior_run.started_at,prior_run.finished_at,prior_run.scope_kind
      FROM agent_session_run prior_run
      WHERE prior_run.tenant_id=turn.tenant_id AND prior_run.chat_turn_id=turn.id
        AND prior_run.started_at<=${current.startedAt} AND prior_run.finished_at<=${current.startedAt}
      OFFSET 0
    ) run ON true
    JOIN LATERAL (
      SELECT prior_step.id,prior_step.tenant_id,prior_step.tool_key,prior_step.input_json,prior_step.normalized_input_json,
        prior_step.result_json,prior_step.result_status,prior_step.created_at,prior_step.step_index
      FROM agent_session_step prior_step
      WHERE prior_step.tenant_id=run.tenant_id AND prior_step.run_id=run.id AND prior_step.session_id=run.session_id
      OFFSET 0
    ) step ON true` : sql`
    FROM agent_session_step step
    JOIN agent_session_run run ON run.tenant_id=step.tenant_id AND run.id=step.run_id AND run.session_id=step.session_id
    LEFT JOIN chat_turn turn ON turn.tenant_id=run.tenant_id AND turn.id=run.chat_turn_id`
  const earlierToolResults = history && current.includeEarlierToolResults
  const stepArgs = sql`(coalesce(step.input_json,'{}'::jsonb) || coalesce(step.normalized_input_json,'{}'::jsonb))`
  const documentRead = sql`(step.tool_key IN ('workspace_read','read_source')
    AND coalesce(${stepArgs}->>'domain',${stepArgs}->>'source',${stepArgs}->>'object_type')='document'
  )`
  // A document batch child can have a higher index than a writer that starts after it completes.
  const completedByWriter = sql`step.status='completed' AND step.completed_at<=${current.createdAt}`
  const completedDocumentRead = current.sameRunOnly || current.includeBudgetCutReads
    ? sql`OR (${documentRead} AND ${completedByWriter})` : sql``
  const escapedQuoteRead = current.sameRunOnly || earlierToolResults ? sql`true`
    : sql`(step.tool_key='web_browse' ${current.includeBudgetCutReads ? sql`OR ${documentRead}` : sql``})`
  const includeAuthoredSpec = !history && authoredSpec
  const resultText = sql`step.result_json->>'tool_result'`
  const normalizeWhitespace = (value: unknown) =>
    sql`regexp_replace((${value}) COLLATE "C", ${'\\s+'}, ' ', 'g')`
  const decodedResult = sql`CASE
    WHEN jsonb_typeof(step.result_json->'tool_result') <> 'string' THEN step.result_json->'tool_result'
    WHEN pg_input_is_valid(${resultText}, 'jsonb') THEN (${resultText})::jsonb
  END`
  const matchesJsonStrings = (value: unknown, quote: string) => sql<boolean>`EXISTS (
    SELECT 1 FROM jsonb_path_query(${value}, 'strict $.** ? (@.type() == "string")') AS found(value)
    WHERE position(${normalizeWhitespace(quote)} in ${normalizeWhitespace(sql`found.value #>> '{}'`)})>0
  )`
  const authoredTool = sql`step.tool_key IN (${sql.join(runAuthoredArtifactTools)})`
  const authored = (quote: string) => sql<boolean>`${completedByWriter} AND ${matchesJsonStrings(sql`step.input_json->'spec'`, quote)}`
  const observed = (quote: string) => sql<boolean>`(position(${normalizeWhitespace(quote)} in ${normalizeWhitespace(resultText)})>0
            OR ${matchesJsonStrings(decodedResult, quote)})`
  const stored = (quote: string) => sql<boolean>`position(${quote} in parsed.body)>0
            OR (${escapedQuoteRead} AND position(${JSON.stringify(quote).slice(1, -1)} in parsed.body)>0)`
  // Materialize this step's text once: each mention of the expression would unpack the stored result again.
  const parsedResult = sql`(SELECT ${resultText} AS body OFFSET 0) parsed`
  const matchesQuote = (quote: string) => includeAuthoredSpec
    ? sql<boolean>`CASE WHEN ${authoredTool} THEN ${authored(quote)}
          ELSE ${observed(quote)} END`
    : sql<boolean>`EXISTS (SELECT 1 FROM ${parsedResult}
          WHERE ${stored(quote)})`
  const quoteFlags = (quotes: readonly string[]) => {
    const array = (flags: readonly unknown[]) => sql`ARRAY[${sql.join(flags)}]::boolean[]`
    const text = sql`(SELECT ${array(quotes.map(stored))} FROM ${parsedResult})`
    return includeAuthoredSpec
      ? sql`CASE WHEN ${authoredTool} THEN ${array(quotes.map(authored))} ELSE ${array(quotes.map(observed))} END`
      : text
  }
  const budgetCutRead = current.includeBudgetCutReads ? sql<boolean>`(step.tool_key IN ('workspace_read','read_source')
          ${current.budgetCutDomains ? sql`AND coalesce(${stepArgs}->>'domain',${stepArgs}->>'source',${stepArgs}->>'object_type')
            IN (${sql.join(current.budgetCutDomains)})` : sql``}
          AND step.result_json->'persistence'->>'reason'='step_result_budget_exceeded')` : undefined
  const rows = (columns: unknown, condition: unknown) => sql`
    SELECT step.id,step.tool_key,step.input_json,step.normalized_input_json,${columns},
      step.created_at,step.step_index,run.started_at,run.id AS run_id,run.session_id,session.agent_id,
      turn.id AS turn_id,turn.thread_id,turn.user_message_id,turn.final_message_id,message.role AS message_role
    ${from}
    JOIN agent_session session ON session.tenant_id=run.tenant_id AND session.id=run.session_id
    LEFT JOIN chat_messages message ON message.id=turn.user_message_id AND message.thread_id=turn.thread_id
    LEFT JOIN chat_threads thread ON thread.tenant_id=turn.tenant_id AND thread.id=turn.thread_id
    WHERE step.tenant_id=${scope.tenantId}::uuid AND step.result_status='success'
      ${earlierToolResults ? sql`AND step.tool_key IS NOT NULL` : sql`AND step.tool_key IN (${sql.join(
        withLegacyToolNames(includeAuthoredSpec ? [...repositoryRunSourceReadTools, ...runAuthoredArtifactTools] : repositoryRunSourceReadTools))})`}
      AND step.created_at<=${current.createdAt} AND step.created_at>=run.started_at
      ${condition}
      AND coalesce(run.scope_kind,'')<>'chat_memory_pass'
      ${history ? sql`AND turn.tenant_id=${scope.tenantId}::uuid AND turn.thread_id=${input.threadId}::uuid
        AND run.id<>${input.runId}::uuid AND run.started_at<=${current.startedAt}
        AND run.finished_at IS NOT NULL AND run.finished_at<=${current.startedAt} AND step.created_at<=${current.startedAt}
        AND session.session_type='chat' AND session.source_entity_type='chat_thread'
        AND session.source_entity_id::text=${input.threadId}::text
        AND turn.agent_session_id=session.id AND turn.agent_id=session.agent_id
        AND turn.requested_by_user_id=${input.userId}::uuid AND message.role IN ('user','system')
        AND message.ai_context_enabled=true AND message.deleted_at IS NULL AND message.superseded_by_message_id IS NULL
        AND message.created_at<=step.created_at AND thread.is_archived=false
        AND (thread.visibility='tenant' OR thread.owner_user_id=${input.userId}::uuid)`
      : sql`AND step.run_id=${input.runId}::uuid AND step.session_id=${input.sessionId}::uuid
        AND (step.step_index<${current.stepIndex} ${completedDocumentRead})
        ${current.sameRunOnly ? sql`AND ${completedByWriter}` : sql``}`}
      AND NOT EXISTS(SELECT 1 FROM object_ref withheld WHERE withheld.tenant_id=step.tenant_id
        AND ((withheld.object_type='chat_run' AND withheld.object_id=run.id)
          OR (withheld.object_type='chat_turn' AND withheld.object_id=turn.id)
          OR (withheld.object_type='chat_message' AND withheld.object_id=message.id)
          OR (withheld.object_type='chat_thread' AND withheld.object_id=turn.thread_id))
        AND (withheld.no_ai_usage OR withheld.deleted_at IS NOT NULL OR withheld.visibility_scope IN ('restricted','audit_only')))
      ${selected ? sql`AND step.run_id=${selected.sourceRunId}::uuid AND step.id=${selected.stepId}::uuid FOR SHARE OF step` : sql``}`
  // Newest first across the thread; inside the run, in the order the steps were called.
  const order = history ? [{ column: 'started_at', direction: 'desc' as const }, { column: 'created_at', direction: 'desc' as const }, 'id' as const]
    : ['step_index' as const, { column: 'created_at', direction: 'desc' as const }, 'id' as const]
  return { rows, matchesQuote, quoteFlags, budgetCutRead, history, order }
}

export async function listRunningToolArtifactSourcesPage(scope: TenantScope,
  input: { runId: string; sessionId: string; threadId?: string | null; userId: string }, quote: string | readonly string[],
  current: RunningToolArtifactSelection, lookup: RunningToolArtifactLookup,
  page: AgentSessionPageInput = {}) {
  const db = scope.trx ?? resolveTenantConnection(scope.tenantId)
  const sources = runningToolArtifactSources(scope, input, current, lookup, typeof quote === 'string')
  if (!sources) return { rows: [], next: null }
  const matches = typeof quote === 'string' ? sources.matchesQuote(quote)
    : sql`EXISTS (
        -- Materialize this step's text once, including when many references are still unresolved.
        SELECT 1 FROM (SELECT step.result_json->>'tool_result' AS body OFFSET 0) parsed
        CROSS JOIN unnest(${quote}::text[]) AS requested(value)
        WHERE position(requested.value in parsed.body)>0
      )`
  const candidates = sql<RepositoryRunToolSourceRow & { step_index: number; started_at: Date }>`(
    ${sources.rows(sql`step.result_json`, sql`AND (${matches}
        ${sources.budgetCutRead ? sql`OR ${sources.budgetCutRead}` : sql``})`)}
  )`.as('candidate')
  return keysetPage({ query: db.selectFrom(candidates).selectAll('candidate'),
    key: sources.order, after: page.after, size: page.size })
}

/** The same reads for all quotes of one call, asked in one pass over the stored results. No result is
 * loaded here: each row says which of the quotes its result holds and whether it is a shortened read
 * that every quote has to look into. The rows are complete and in the order of the paged read above. */
export async function listFindingQuoteSourceCandidates(scope: TenantScope,
  input: { runId: string; sessionId: string; threadId?: string | null; userId: string }, quotes: readonly string[],
  current: RunningToolArtifactSelection, lookup: 'current' | 'history') {
  const db = scope.trx ?? resolveTenantConnection(scope.tenantId)
  const sources = runningToolArtifactSources(scope, input, current, lookup, true)
  if (!sources || !quotes.length) return []
  const columns = sql`${sources.quoteFlags(quotes)} AS quote_matches,
      coalesce(${sources.budgetCutRead ?? sql`false`},false) AS budget_cut`
  const { rows } = await sql<Omit<RepositoryRunToolSourceRow, 'result_json'> & {
    step_index: number; started_at: Date; quote_matches: (boolean | null)[]; budget_cut: boolean
  }>`
    SELECT candidate.* FROM (${sources.rows(columns, sql``)} OFFSET 0) candidate
    WHERE candidate.budget_cut OR true = ANY(candidate.quote_matches)
    ORDER BY ${sources.history ? sql`candidate.started_at DESC NULLS LAST` : sql`candidate.step_index ASC NULLS LAST`},
      candidate.created_at DESC NULLS LAST, candidate.id ASC
  `.execute(db)
  return rows
}

/** The stored results of reads the query above admitted: only what proves a quote, not their diagnostics. */
export async function readFindingQuoteStepResults(scope: TenantScope, stepIds: readonly string[]) {
  const db = scope.trx ?? resolveTenantConnection(scope.tenantId)
  if (!stepIds.length) return new Map<string, Record<string, any> | null>()
  const { rows } = await sql<{ id: string; result_json: Record<string, any> | null }>`
    SELECT step.id, (SELECT jsonb_object_agg(field.key, field.value)
        FROM jsonb_each(CASE WHEN jsonb_typeof(step.result_json)='object' THEN step.result_json END) field
        WHERE field.key IN ('tool_result','persistence')) AS result_json
    FROM agent_session_step step
    WHERE step.tenant_id=${scope.tenantId}::uuid AND step.id=ANY(${stepIds}::uuid[])
  `.execute(db)
  return new Map(rows.map(row => [row.id, row.result_json]))
}

interface RepositoryOwnerTextObservation {
  attempts: number
  verified: number
  missing: number
  diagnostic_gaps: Array<{ family: string; workload: string }>
  latest: Array<{ family: string; workload: string; expected: boolean; present: boolean }>
}
export function readOwnerTextObservation(scope: TenantScope) {
  return sql<RepositoryOwnerTextObservation>`
    WITH observed AS (
      SELECT t.id,t.created_at,t.runtime_key AS workload,t.request_summary->>'canonical_loop_source' AS source,
        t.request_summary->'owner_text_provenance' AS proof FROM ai_call_trace t
      WHERE t.tenant_id=${scope.tenantId}::uuid AND t.created_at>now()-interval '24 hours'
        AND NOT EXISTS (SELECT 1 FROM agent_session_run r WHERE r.tenant_id=t.tenant_id AND r.id=t.trace_id
          AND r.tool_scope_snapshot_json->'proactive'->>'schema'='sara.proactive.run.v1'
          AND NOT (r.tool_scope_snapshot_json->'proactive' ? 'persona_prefix'))
    ), valid AS (
      SELECT * FROM observed WHERE proof->>'schema'='sara.owner-text-provenance.v1'
        AND COALESCE(proof->>'measurement_status','valid')='valid'
        AND jsonb_typeof(proof->'expected')='boolean' AND jsonb_typeof(proof->'present')='boolean'
        AND NULLIF(proof->>'family','') IS NOT NULL AND NULLIF(proof->>'workload','') IS NOT NULL
        AND (proof->'expected'='false'::jsonb OR (length(proof->>'expected_prefix_sha256')=64
          AND translate(proof->>'expected_prefix_sha256','0123456789abcdef','')=''))
        AND (proof->'actual_prefix_sha256'='null'::jsonb OR (length(proof->>'actual_prefix_sha256')=64
          AND translate(proof->>'actual_prefix_sha256','0123456789abcdef','')=''))
    ), latest_diagnostics AS (
      SELECT DISTINCT ON(source,workload) * FROM observed
      WHERE source IN('chat','task','research','chore')
      ORDER BY source,workload,created_at DESC
    ), latest AS (
      SELECT DISTINCT ON(proof->>'family',proof->>'workload') * FROM valid
      ORDER BY proof->>'family',proof->>'workload',created_at DESC
    )
    SELECT (SELECT count(*)::int FROM ai_provider_attempt a WHERE a.tenant_id=${scope.tenantId}::uuid
      AND a.started_at>now()-interval '24 hours' AND (a.workload IN('chat.primary','chat.utility','evidence_research.synthesis')
        OR a.runtime_key IN('canonical_agent.chat','canonical_agent.relationship_research')
        OR (a.runtime_key='global.default' AND EXISTS(
          SELECT 1 FROM agent_session_run r JOIN agent_session s ON s.id=r.session_id AND s.tenant_id=r.tenant_id
          WHERE r.tenant_id=a.tenant_id AND r.id=CASE WHEN a.run_id ~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$' THEN a.run_id::uuid END
            AND s.session_type IN('task','research','chore'))))) AS attempts,
      (SELECT count(*)::int FROM valid) AS verified,
      (SELECT COALESCE(jsonb_agg(jsonb_build_object('family','canonical_agent.'||d.source,'workload',d.workload)),
        '[]'::jsonb) FROM latest_diagnostics d WHERE NOT EXISTS(SELECT 1 FROM valid v WHERE v.id=d.id)) AS diagnostic_gaps,
      (SELECT count(*)::int FROM latest WHERE proof->'expected'='true'::jsonb AND proof->'present'='false'::jsonb) AS missing,
      (SELECT COALESCE(jsonb_agg(jsonb_build_object('family',proof->>'family','workload',proof->>'workload',
        'expected',proof->'expected','present',proof->'present')),'[]'::jsonb) FROM latest) AS latest
  `.execute(scope.trx ?? resolveTenantConnection(scope.tenantId))
}

export interface AgentSessionDailyMetricSample {
  metric: 'time_to_understand' | 'first_main_input_tokens' | 'cached_token_share' | 'tool_error_rate' | 'run_count'
  local_day: string
  value: string | null
  error_count: string | null
  step_count: string | null
  eligible_runs: number | null
}

export function listAgentSessionDailyMetricSamplesPage(scope: TenantScope, now: Date, page: AgentSessionPageInput = {}) {
  const samples = sql<AgentSessionDailyMetricSample & { sample_id: string }>`(
    WITH clock AS (
      SELECT (${now.toISOString()}::timestamptz AT TIME ZONE 'Europe/Vienna')::date AS today
    ), bounds AS NOT MATERIALIZED (
      SELECT today - 7 AS first_day, today, today + 1 AS after_today FROM clock
    ), turn_candidates AS MATERIALIZED (
      SELECT ct.id AS turn_id, ct.tenant_id, ct.thread_id, ct.active_run_id, ct.created_at,
        ct.first_visible_at,
        (ct.created_at AT TIME ZONE 'Europe/Vienna')::date AS local_day
      FROM public.chat_turn ct
      JOIN public.chat_threads signal_thread ON signal_thread.tenant_id=ct.tenant_id AND signal_thread.id=ct.thread_id
      JOIN public.chat_messages source_message
        ON source_message.id = ct.user_message_id AND source_message.thread_id = ct.thread_id
        AND source_message.role = 'user'
      CROSS JOIN bounds b
      WHERE ct.tenant_id=${scope.tenantId}::uuid AND ct.created_at >= (b.first_day::timestamp AT TIME ZONE 'Europe/Vienna')
        AND ct.created_at < (b.after_today::timestamp AT TIME ZONE 'Europe/Vienna')
        AND COALESCE(source_message.message_params->>'origin', '') NOT IN ('acceptance', 'lane_test')
        AND ${repositoryOrdinaryChatThreadVisibility('signal_thread')}
    ), attributed_turns AS MATERIALIZED (
      SELECT DISTINCT ON (t.turn_id)
        t.turn_id, t.tenant_id, t.created_at,
        COALESCE(reply.agent_session_run_id, t.active_run_id) AS run_id,
        COALESCE(reply.agent_session_run_id, t.active_run_id)::text AS run_id_text,
        t.first_visible_at, t.local_day
      FROM turn_candidates t
      LEFT JOIN public.chat_messages reply
        ON reply.thread_id = t.thread_id AND reply.chat_turn_id = t.turn_id
        AND reply.role = 'assistant' AND reply.agent_session_run_id IS NOT NULL
        AND reply.semantic_type IS DISTINCT FROM 'understanding'
      WHERE COALESCE(reply.agent_session_run_id, t.active_run_id) IS NOT NULL
      ORDER BY t.turn_id, reply.created_at, reply.id
    ), steps_in_window AS MATERIALIZED (
      SELECT s.tenant_id, s.run_id, s.created_at, s.result_status
      FROM public.agent_session_step s
      CROSS JOIN bounds b
      WHERE s.tenant_id=${scope.tenantId}::uuid AND s.created_at >= (b.first_day::timestamp AT TIME ZONE 'Europe/Vienna')
        AND s.created_at < (b.after_today::timestamp AT TIME ZONE 'Europe/Vienna')
    ), eligible_run_keys AS NOT MATERIALIZED (
      SELECT existing_run.tenant_id, existing_run.id AS run_id
      FROM public.agent_session_run existing_run
      WHERE existing_run.tenant_id=${scope.tenantId}::uuid AND NOT EXISTS (
        SELECT 1 FROM public.agent_session_run test_run
        WHERE test_run.id = existing_run.id AND test_run.tenant_id = existing_run.tenant_id
          AND test_run.tool_scope_snapshot_json->>'origin' IN ('acceptance', 'lane_test')
      )
    ), turns AS MATERIALIZED (
      SELECT attributed.turn_id, attributed.tenant_id, attributed.created_at,
        attributed.run_id, attributed.run_id_text, attributed.first_visible_at, attributed.local_day
      FROM attributed_turns attributed
      JOIN eligible_run_keys eligible
        ON eligible.tenant_id = attributed.tenant_id AND eligible.run_id = attributed.run_id
    ), run_counts AS (
      SELECT local_day, COUNT(DISTINCT run_id)::int AS eligible_runs
      FROM turns GROUP BY local_day
    ), canonical_main_attempts AS NOT MATERIALIZED (
      SELECT tenant_id, run_id, id, started_at, retry_number
      FROM public.ai_provider_attempt
      WHERE tenant_id=${scope.tenantId}::uuid AND runtime_key = 'canonical_agent.chat' AND workload = 'canonical_agent.chat'
    ), first_main_attempt AS (
      SELECT DISTINCT ON (t.turn_id)
        t.turn_id, t.local_day, a.run_id, outcome.input_tokens, outcome.cached_input_tokens
      FROM turns t
      JOIN canonical_main_attempts a
        ON a.tenant_id = t.tenant_id AND a.run_id = t.run_id_text
      JOIN public.ai_provider_attempt_outcome outcome
        ON outcome.tenant_id = a.tenant_id AND outcome.attempt_id = a.id
        AND outcome.terminal_status = 'succeeded'
      ORDER BY t.turn_id, a.started_at, a.retry_number, a.id
    ), step_daily AS (
      SELECT (s.created_at AT TIME ZONE 'Europe/Vienna')::date AS local_day,
        COUNT(*)::numeric AS step_count, COUNT(DISTINCT s.run_id)::int AS eligible_runs,
        COUNT(*) FILTER (WHERE s.result_status = 'error')::numeric AS error_count
      FROM steps_in_window s
      JOIN eligible_run_keys eligible ON eligible.tenant_id = s.tenant_id AND eligible.run_id = s.run_id
      GROUP BY 1
    ), per_run_metrics AS (
      SELECT 'time_to_understand'::text AS metric, t.local_day,
        t.turn_id, EXTRACT(EPOCH FROM (t.first_visible_at - t.created_at))::numeric AS value
      FROM turns t
      WHERE t.first_visible_at IS NOT NULL AND t.first_visible_at >= t.created_at
      UNION ALL
      SELECT 'first_main_input_tokens', a.local_day, a.turn_id, a.input_tokens::numeric
      FROM first_main_attempt a WHERE a.input_tokens IS NOT NULL
      UNION ALL
      SELECT 'cached_token_share', a.local_day, a.turn_id,
        a.cached_input_tokens::numeric / NULLIF(a.input_tokens, 0)::numeric
      FROM first_main_attempt a
      WHERE a.input_tokens > 0 AND a.cached_input_tokens IS NOT NULL
    )
    SELECT metric, local_day::text, turn_id::text AS sample_id, value::text, NULL::text AS error_count, NULL::text AS step_count, NULL::int AS eligible_runs
    FROM per_run_metrics
    UNION ALL
    SELECT 'run_count', local_day::text, ''::text, NULL, NULL, NULL, eligible_runs FROM run_counts
    UNION ALL
    SELECT 'tool_error_rate', local_day::text, ''::text, NULL, error_count::text, step_count::text, eligible_runs FROM step_daily

)`.as('daily_sample')
  const db = scope.trx ?? resolveTenantConnection(scope.tenantId)
  return keysetPage({ query: db.selectFrom(samples).select(['metric', 'local_day', 'sample_id', 'value', 'error_count', 'step_count', 'eligible_runs']), key: ['metric', 'local_day', 'sample_id'], after: page.after, size: page.size })
}

export function recoveryReadLatestProviderAttempt(scope: TenantScope, runId: string) {
  return (scope.trx ?? resolveTenantConnection(scope.tenantId)).selectFrom('ai_provider_attempt as attempt')
    .where('attempt.tenant_id', '=', scope.tenantId)
    .innerJoin('agent_session_run as run', join => join
      .onRef('run.tenant_id', '=', 'attempt.tenant_id').on('run.id', '=', runId))
    .leftJoin('ai_provider_attempt_outcome as outcome', join => join
      .onRef('outcome.tenant_id', '=', 'attempt.tenant_id').onRef('outcome.attempt_id', '=', 'attempt.id'))
    .select(['attempt.resolved_provider', 'attempt.resolved_model', 'attempt.actor_user_id',
      'attempt.credential_id', 'attempt.workload', 'outcome.terminal_status',
      'outcome.http_status', 'outcome.error_code', 'run.error_json as run_error_json'])
    .where('attempt.run_id', '=', runId)
    .orderBy('attempt.started_at', 'desc').orderBy('attempt.id', 'desc').executeTakeFirst()
}

export function readAutoContactWebStep(scope: TenantScope, input: { userId: string; stepId: string; runId?: string }) {
  const db = scope.trx ?? resolveTenantConnection(scope.tenantId)

  return sql<{ result_json: unknown; input_json: Record<string, any>; tool_key: string }>`
      SELECT step.result_json, step.input_json, step.tool_key
      FROM public.agent_session_step step
      JOIN public.agent_session_run run ON run.tenant_id=step.tenant_id AND run.id=step.run_id
      JOIN public.chat_turn turn ON turn.tenant_id=run.tenant_id AND turn.id=run.chat_turn_id
      JOIN public.chat_threads thread ON thread.tenant_id=turn.tenant_id AND thread.id=turn.thread_id
      WHERE step.tenant_id=${scope.tenantId}::uuid AND step.id=${input.stepId}::uuid
        AND run.id=${input.runId}::uuid AND step.result_status='success'
        AND turn.requested_by_user_id=${input.userId}::uuid AND thread.owner_user_id=${input.userId}::uuid
        AND thread.is_archived=false AND coalesce(run.stop_reason,'completed') IN ('completed','completed_with_warnings')
        AND NOT EXISTS (SELECT 1 FROM public.object_ref blocked WHERE blocked.tenant_id=run.tenant_id
          AND ((blocked.object_type='chat_run' AND blocked.object_id=run.id)
            OR (blocked.object_type='chat_thread' AND blocked.object_id=thread.id))
          AND (blocked.no_ai_usage OR blocked.deleted_at IS NOT NULL OR blocked.visibility_scope IN ('restricted','audit_only')))
      FOR SHARE OF step, turn, thread
    `.execute(db)
}

export function readForegroundContactDecision(scope: TenantScope, input: { userId: string; agentId: string; turnId: string; threadId: string; runId: string; question: string; sessionId: string; sourceMessageId: string; leaseOwner: string; leaseGeneration: number }) {
  const db = scope.trx ?? resolveTenantConnection(scope.tenantId)

  return sql<{ decision: unknown }>`
    SELECT event.event_payload->'chat_feedback'->'decision' AS decision
    FROM public.chat_turn turn
    JOIN public.chat_threads thread ON thread.tenant_id=turn.tenant_id AND thread.id=turn.thread_id
    JOIN public.chat_messages message ON message.thread_id=turn.thread_id AND message.id=turn.user_message_id
    JOIN public.agent_session_run run ON run.tenant_id=turn.tenant_id AND run.id=turn.active_run_id
      AND run.chat_turn_id=turn.id AND run.session_id=turn.agent_session_id
    JOIN public.user_roles membership ON membership.tenant_id=turn.tenant_id AND membership.user_id=turn.requested_by_user_id
    JOIN public.agent_session_pending_event event ON event.tenant_id=turn.tenant_id AND event.session_id=turn.agent_session_id
      AND event.dedupe_key=${`chat:user_message:${input.threadId}:${input.sourceMessageId}`}
    WHERE turn.tenant_id=${scope.tenantId}::uuid AND turn.id=${input.turnId}::uuid
      AND turn.thread_id=${input.threadId}::uuid AND turn.agent_session_id=${input.sessionId}::uuid
      AND turn.user_message_id=${input.sourceMessageId}::uuid AND turn.requested_by_user_id=${input.userId}::uuid
      AND turn.agent_id=${input.agentId}::uuid
      AND turn.status='running' AND turn.cancel_requested_at IS NULL
      AND run.id=${input.runId}::uuid AND run.finished_at IS NULL
      AND run.lease_owner=${input.leaseOwner} AND run.lease_generation=${input.leaseGeneration}
      AND run.lease_expires_at>clock_timestamp()
      AND membership.role IN ('admin','user') AND NOT thread.is_archived
      AND (thread.visibility<>'private' OR thread.owner_user_id=${input.userId}::uuid)
      AND message.role='user' AND message.content=${input.question} AND message.ai_context_enabled
      AND message.deleted_at IS NULL AND message.superseded_by_message_id IS NULL
      AND NOT EXISTS (SELECT 1 FROM public.object_ref blocked WHERE blocked.tenant_id=turn.tenant_id
        AND ((blocked.object_type='chat_message' AND blocked.object_id=message.id)
          OR (blocked.object_type='chat_thread' AND blocked.object_id=thread.id)
          OR (blocked.object_type='chat_run' AND blocked.object_id=run.id))
        AND (blocked.no_ai_usage OR blocked.deleted_at IS NOT NULL OR blocked.visibility_scope IN ('restricted','audit_only')
          OR (blocked.owner_user_id IS NOT NULL AND blocked.owner_user_id<>${input.userId}::uuid)
          OR (blocked.object_type='chat_message' AND (
            (blocked.source_kind IS NOT NULL AND blocked.source_kind<>'user_created')
            OR (blocked.source_provider IS NOT NULL AND blocked.source_provider<>'sara-chat')
            OR blocked.privacy_flags->>'ai_context_enabled'='false'
            OR (blocked.privacy_flags->>'chat_visibility' IS NOT NULL
              AND blocked.privacy_flags->>'chat_visibility'<>thread.visibility)))))
    FOR SHARE OF turn,thread,message,run,membership,event
  `.execute(db)
}

export function readPublicResearchContactStep(scope: TenantScope, stepId: string, sessionId: string) {
  const db = scope.trx ?? resolveTenantConnection(scope.tenantId)

  return db
          .selectFrom('agent_session_step as step').where('step.tenant_id', '=', scope.tenantId)
          .innerJoin('agent_session_run as run', (join) =>
            join.onRef('run.tenant_id', '=', 'step.tenant_id').onRef('run.id', '=', 'step.run_id')
          )
          .innerJoin('agent_session as session', (join) =>
            join
              .onRef('session.tenant_id', '=', 'run.tenant_id')
              .onRef('session.id', '=', 'run.session_id')
          )
          .select(['step.run_id', 'step.tool_key', 'step.input_json', 'session.agent_id'])

          .where('step.id', '=', stepId)
          .where('step.result_status', '=', 'success')
          .where('run.session_id', '=', sessionId)
          .executeTakeFirst()
}

export function readContactCreationRun(scope: TenantScope, o: { runId: string; sessionId: string; agentId: string }) {
  const db = scope.trx ?? resolveTenantConnection(scope.tenantId)

  return db.selectFrom('agent_session_run as run').where('run.tenant_id', '=', scope.tenantId)
    .innerJoin('agent_session as session', join => join.onRef('session.id', '=', 'run.session_id').onRef('session.tenant_id', '=', 'run.tenant_id'))
    .select(['session.agent_id', 'run.chat_turn_id'])
    .where('run.id', '=', o.runId).where('run.session_id', '=', o.sessionId)
    .where('run.finished_at', 'is', null).where('session.agent_id', '=', o.agentId).executeTakeFirst()
}

export function readContactCorrectionReceipt(scope: TenantScope, principalId: string, correction: { source_run_id: string; source_step_id: string }) {
  const db = scope.trx ?? resolveTenantConnection(scope.tenantId)

  return db.selectFrom('agent_session_step as step').where('step.tenant_id', '=', scope.tenantId)
    .innerJoin('agent_session_run as run', join => join.onRef('run.id', '=', 'step.run_id').onRef('run.tenant_id', '=', 'step.tenant_id'))
    .innerJoin('agent_session as session', join => join.onRef('session.id', '=', 'run.session_id').onRef('session.tenant_id', '=', 'run.tenant_id'))
    .innerJoin('chat_turn as turn', join => join.onRef('turn.id', '=', 'run.chat_turn_id').onRef('turn.tenant_id', '=', 'run.tenant_id'))
    .innerJoin('chat_threads as thread', join => join.onRef('thread.id', '=', 'turn.thread_id').onRef('thread.tenant_id', '=', 'turn.tenant_id'))
    .select(['step.result_json', 'step.created_at', 'session.agent_id', 'turn.id as turn_id', 'thread.id as thread_id'])
    .where('step.id', '=', correction.source_step_id)
    .where('run.id', '=', correction.source_run_id).where('step.tool_key', '=', 'crm_contact_create')
    .where('step.result_status', '=', 'success').whereRef('turn.agent_session_id', '=', 'session.id')
    .whereRef('step.session_id', '=', 'run.session_id')
    .where('turn.requested_by_user_id', '=', principalId).where('thread.owner_user_id', '=', principalId)
    .where('thread.is_archived', '=', false)
    .where(sql<boolean>`EXISTS (SELECT 1 FROM public.chat_messages owner_message
      WHERE owner_message.id=turn.user_message_id AND owner_message.thread_id=turn.thread_id
        AND owner_message.role='user' AND owner_message.deleted_at IS NULL
        AND owner_message.ai_context_enabled AND owner_message.superseded_by_message_id IS NULL)`)
    .where(sql<boolean>`NOT EXISTS (SELECT 1 FROM public.object_ref blocked
      WHERE blocked.tenant_id=${scope.tenantId}::uuid
        AND ((blocked.object_type='chat_thread' AND blocked.object_id=thread.id)
          OR (blocked.object_type='chat_turn' AND blocked.object_id=turn.id)
          OR (blocked.object_type='chat_run' AND blocked.object_id=run.id)
          OR (blocked.object_type='chat_message' AND blocked.object_id=turn.user_message_id))
        AND (blocked.no_ai_usage OR blocked.deleted_at IS NOT NULL
          OR blocked.visibility_scope IN ('restricted','audit_only')))`)
    .executeTakeFirst()
}

export function readMemoryMaterializationHistoricalTurn(scope: TenantScope, input: { runId: string; sessionId: string; threadId: string; userId: string }) {
  const db = scope.trx ?? resolveTenantConnection(scope.tenantId)

  return db.selectFrom('agent_session_run as run').where('run.tenant_id','=',scope.tenantId).innerJoin('chat_turn as turn',join=>join
        .onRef('turn.id','=','run.chat_turn_id').onRef('turn.tenant_id','=','run.tenant_id'))
        .select(['turn.id','turn.user_message_id','turn.final_message_id'])
        .where('run.id','=',input.runId).where('run.session_id','=',input.sessionId)
        .where('turn.thread_id','=',input.threadId).where('turn.status','=','completed').where('turn.requested_by_user_id','=',input.userId).executeTakeFirst()
}

export function readExplicitMaterializationRun(scope: TenantScope, runId: string, turnId: string) {
  const db = scope.trx ?? resolveTenantConnection(scope.tenantId)

  return db
      .selectFrom('agent_session_run').where('tenant_id', '=', scope.tenantId)
      .select(['id', 'finished_at'])

      .where('id', '=', runId)
      .where('chat_turn_id', '=', turnId)
      .executeTakeFirst()
}

export function readWorkingNoteRunSource(scope: TenantScope, runId: string, memoryPass?: boolean) {
  const db = scope.trx ?? resolveTenantConnection(scope.tenantId)

  return db.selectFrom('agent_session_run as run').where('run.tenant_id', '=', scope.tenantId)
    .innerJoin('agent_session as session', join => join.onRef('session.id', '=', 'run.session_id')
      .onRef('session.tenant_id', '=', 'run.tenant_id'))
    .select(['session.session_type', 'session.source_entity_type', 'session.source_entity_id'])
    .where('run.id', '=', runId)
    .$if(!memoryPass, q => q.where('session.active_run_id', '=', runId)).executeTakeFirst()
}

export function readBackgroundHandledUrl(scope: TenantScope, sessionId: string, ref: string) {
  const db = scope.trx ?? resolveTenantConnection(scope.tenantId)

  return sql`/* background_handled_url */ SELECT id FROM agent_session_step
        WHERE tenant_id=${scope.tenantId}::uuid AND session_id=${sessionId}::uuid
          AND result_status='success' AND (normalized_input_json->>'url'=${ref} OR normalized_input_json->'payload'->>'url'=${ref})
        LIMIT 1`.execute(db)
}

export function readBackgroundActiveSession(scope: TenantScope, sessionId: string) {
  const db = scope.trx ?? resolveTenantConnection(scope.tenantId)

  return db.selectFrom('agent_session').where('tenant_id', '=', scope.tenantId).select(['active_run_id', 'next_recheck_at'])
          .where('id', '=', sessionId).executeTakeFirst()
}

export function readConnectorProposingRun(scope: TenantScope, runId: string | null, sessionId: string) {
  if (runId === null) return Promise.resolve(undefined)
  const db = scope.trx ?? resolveTenantConnection(scope.tenantId)

  return db.selectFrom('agent_session_run').where('tenant_id', '=', scope.tenantId)
      .select('chat_turn_id')
      .where('id', '=', runId).where('session_id', '=', sessionId)
      .executeTakeFirst()
}

export function readConnectorHumanRunAuthorization(scope: TenantScope, actorId: string, origin: { agent_session_run_id?: string | null; agent_session_id?: string | null; user_message_id?: string | null; thread_id?: string | null; active_hat_id?: string | null }, agentId: string) {
  const db = scope.trx ?? resolveTenantConnection(scope.tenantId)

  return sql<{ id: string }>`
      SELECT run.id::text AS id
      FROM public.agent_session_run run
      JOIN public.agent_session session ON session.tenant_id = run.tenant_id AND session.id = run.session_id
      JOIN public.chat_turn turn ON turn.tenant_id = run.tenant_id AND turn.id = run.chat_turn_id
        AND turn.agent_session_id = session.id
      JOIN public.chat_threads thread ON thread.tenant_id = turn.tenant_id AND thread.id = turn.thread_id
      WHERE run.tenant_id = ${scope.tenantId}::uuid AND run.id = ${origin.agent_session_run_id}::uuid
        AND session.id = ${origin.agent_session_id}::uuid
        AND session.source_entity_type = 'chat_thread' AND session.source_entity_id = thread.id
        AND session.agent_id = ${agentId}::uuid
        AND turn.agent_id = session.agent_id
        AND turn.user_message_id = ${origin.user_message_id}::uuid
        AND turn.thread_id = ${origin.thread_id}::uuid
        AND turn.requested_by_user_id = ${actorId}::uuid
        AND thread.hat_id = ${origin.active_hat_id}::uuid
        AND (thread.visibility <> 'private' OR thread.owner_user_id = ${actorId}::uuid)
      FOR SHARE OF session, turn, thread
    `.execute(db)
}

import type { DraftDecisionContext as RepositoryDraftDecisionContext } from '../../services/outbound/drafts/OutboundDraftDecisionContext'
const repositoryCanonicalUuidText = '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'

export function readBackgroundThreadSources(scope: TenantScope, userId: string, kind: 'chat_thread' | 'agent_session_run', ids: readonly string[]) {
  const db = scope.trx ?? resolveTenantConnection(scope.tenantId)

  return sql<{source_id:string;thread_id:string;title:string|null;status:string;session_id:string|null}>`
        SELECT ${kind==='agent_session_run'?sql`run.id`:sql`thread.id`} AS source_id,
          thread.id AS thread_id,thread.title,${kind==='agent_session_run'?sql`session.id::text`:sql`NULL::text`} AS session_id,'available'::text AS status
        FROM public.chat_threads thread
        ${kind==='agent_session_run'?sql`JOIN public.agent_session session ON session.tenant_id=thread.tenant_id
          AND session.source_entity_type='chat_thread' AND session.source_entity_id=thread.id
          JOIN public.agent_session_run run ON run.tenant_id=session.tenant_id AND run.session_id=session.id`:sql``}
        WHERE thread.tenant_id=${scope.tenantId}::uuid AND thread.owner_user_id=${userId}::uuid
          AND thread.visibility='private' AND NOT thread.is_archived AND ${kind==='agent_session_run'?sql`run.id=ANY(${ids}::uuid[])`:sql`thread.id=ANY(${ids}::uuid[])`}
          AND NOT EXISTS(SELECT 1 FROM public.object_ref p WHERE p.tenant_id=thread.tenant_id
            AND ((p.object_type='chat_thread' AND p.object_id=thread.id)
              ${kind==='agent_session_run'?sql`OR (p.object_type='agent_session_run' AND p.object_id=run.id)
                OR (p.object_type='agent_session' AND p.object_id=session.id)`:sql``})
            AND (p.no_ai_usage OR p.deleted_at IS NOT NULL))`.execute(db)
}

export function readBackgroundDailyRunUsage(scope: TenantScope, sessionId: string, now: Date) {
  const db = scope.trx ?? resolveTenantConnection(scope.tenantId)

  return sql<Record<string, unknown>>`
    WITH attempts AS (
      SELECT a.id, o.input_tokens, o.cached_input_tokens, o.output_tokens, o.total_tokens
      FROM ai_provider_attempt a JOIN agent_session_run run ON a.run_id=run.id::text AND a.tenant_id=run.tenant_id
      LEFT JOIN ai_provider_attempt_outcome o ON o.attempt_id=a.id AND o.tenant_id=a.tenant_id
      WHERE a.tenant_id=${scope.tenantId}::uuid AND run.session_id=${sessionId}::uuid
        AND a.started_at>=date_trunc('day',${now}::timestamptz AT TIME ZONE 'Europe/Vienna') AT TIME ZONE 'Europe/Vienna'
        AND a.started_at<(date_trunc('day',${now}::timestamptz AT TIME ZONE 'Europe/Vienna')+interval '1 day') AT TIME ZONE 'Europe/Vienna'
    ), costs AS (
      SELECT e.attempt_id, sum(e.amount_micros) FILTER (WHERE e.event_type<>'unknown' AND e.currency='USD') AS amount_micros,
        bool_or(e.event_type='unknown' OR e.currency<>'USD') AS unknown
      FROM ai_usage_cost_event e JOIN attempts a ON a.id=e.attempt_id WHERE e.tenant_id=${scope.tenantId}::uuid GROUP BY e.attempt_id
    )
    SELECT count(*) AS attempts, COALESCE(sum(costs.amount_micros),0) AS amount_micros,
      count(*) FILTER (WHERE costs.attempt_id IS NULL OR costs.unknown OR costs.amount_micros IS NULL) AS unknown_cost,
      CASE WHEN count(*)=count(input_tokens) THEN COALESCE(sum(input_tokens),0) END AS input_tokens,
      CASE WHEN count(*)=count(cached_input_tokens) THEN COALESCE(sum(cached_input_tokens),0) END AS cached_input_tokens,
      CASE WHEN count(*)=count(output_tokens) THEN COALESCE(sum(output_tokens),0) END AS output_tokens,
      CASE WHEN count(*)=count(total_tokens) THEN COALESCE(sum(total_tokens),0) END AS total_tokens,
      (SELECT count(*) FROM agent_session_pending_event wake WHERE wake.tenant_id=${scope.tenantId}::uuid
        AND wake.session_id=${sessionId}::uuid AND wake.event_type='proactive.wakeup'
        AND wake.created_at>=date_trunc('day',${now}::timestamptz AT TIME ZONE 'Europe/Vienna') AT TIME ZONE 'Europe/Vienna'
        AND wake.created_at<(date_trunc('day',${now}::timestamptz AT TIME ZONE 'Europe/Vienna')+interval '1 day') AT TIME ZONE 'Europe/Vienna') AS wakes
    FROM attempts LEFT JOIN costs ON costs.attempt_id=attempts.id
  `.execute(db)
}

export function readCanonicalTaskRuntimeSource(scope: TenantScope, input: { agentId: string; userId: string; runId: string; sessionId: string; leaseOwner: string; leaseGeneration: number }) {
  const db = scope.trx ?? resolveTenantConnection(scope.tenantId)

  return db
    .selectFrom('agent_session_run as run').where('run.tenant_id', '=', scope.tenantId)
    .innerJoin('agent_session as session', join => join.onRef('session.id', '=', 'run.session_id')
      .onRef('session.tenant_id', '=', 'run.tenant_id'))
    .leftJoin('task', join => join.onRef('task.id', '=', 'session.source_entity_id')
      .onRef('task.tenant_id', '=', 'session.tenant_id').on('session.source_entity_type', '=', 'task')
      .on('task.deleted_at', 'is', null))
    .leftJoin('automation_run', join => join.onRef('automation_run.id', '=', 'session.source_entity_id')
      .onRef('automation_run.tenant_id', '=', 'session.tenant_id').on('session.source_entity_type', '=', 'automation_run'))
    .leftJoin('email_message', join => join.onRef('email_message.id', '=', 'session.source_entity_id')
      .onRef('email_message.tenant_id', '=', 'session.tenant_id').on('session.source_entity_type', '=', 'email_message')
      .on('email_message.user_id', '=', input.userId).on('email_message.deleted_at', 'is', null))
    .select(['task.id as task_id', 'automation_run.id as automation_run_id', 'email_message.id as email_message_id'])

    .where('run.id', '=', input.runId)
    .where('run.session_id', '=', input.sessionId)
    .where('run.finished_at', 'is', null)
    .where('run.lease_owner', '=', input.leaseOwner)
    .where('run.lease_generation', '=', input.leaseGeneration)
    .where('run.lease_expires_at', '>', new Date())
    .where('session.active_run_id', '=', input.runId)
    .where('session.agent_id', '=', input.agentId)
    .where(eb => eb.or([
      eb.and([eb('session.session_type', '=', 'task'), eb('session.source_entity_type', '=', 'task')]),
      eb.and([eb('session.session_type', '=', 'routine'), eb('session.source_entity_type', '=', 'automation_run')]),
      eb.and([eb('session.session_type', '=', 'mail_routine'), eb('session.source_entity_type', '=', 'email_message')]),
    ]))
    .executeTakeFirst()
}

export function readResultReadyArtifactDetails(scope: TenantScope, userId: string, artifacts: readonly string[]) {
  const db = scope.trx ?? resolveTenantConnection(scope.tenantId)

  return sql<{id:string;title:string;summary:string|null;asset_id:string;instance_id:string;thread_id:string|null;status:string;source_refs:string[];test_marker_reason:string|null;causative_session_id:string|null;causative_run_id:string|null;reader_coverage:unknown;reader_lineage:unknown}>`
      /* result_ready_artifact_sources */
      WITH selected AS MATERIALIZED (
        SELECT r.id,r.tenant_id,r.artifact_id,r.causative_session_id,r.causative_run_id,r.source_manifest->'coverage' AS reader_coverage,
          r.source_manifest->'coverage'->'session_reader_sources' AS reader_lineage,a.title,a.summary FROM artifact_revision r
        JOIN artifact_instance a ON a.tenant_id=r.tenant_id AND a.id=r.artifact_id
        WHERE r.tenant_id=${scope.tenantId}::uuid AND r.id=ANY(${artifacts}::uuid[])
          AND a.owner_user_id=${userId}::uuid AND a.deleted_at IS NULL
      ), outputs AS MATERIALIZED (
        SELECT o.revision_id,o.state,o.role,o.asset_version_id,v.asset_id,
          v.deleted_at IS NULL AND a.deleted_at IS NULL AND a.status<>'deleted' AND NOT a.no_ai_usage
          AND a.tenant_id=${scope.tenantId}::uuid AND a.owner_id=${userId}::uuid
          AND a.current_version=v.version_number AS readable
        FROM selected r JOIN artifact_output o ON o.tenant_id=r.tenant_id AND o.revision_id=r.id
        LEFT JOIN asset_versions v ON v.id=o.asset_version_id
        LEFT JOIN assets a ON a.id=v.asset_id AND a.tenant_id=r.tenant_id
      ), output_summary AS (
        SELECT revision_id,
          (min(asset_id::text COLLATE "C") FILTER (WHERE role='primary' AND state='ready' AND readable))::uuid AS asset_id,
          bool_or(role='primary' AND state<>'ready') AS partial,
          bool_or(asset_version_id IS NOT NULL AND readable IS NOT TRUE) AS denied,
          array_agg(DISTINCT asset_id) FILTER (WHERE asset_id IS NOT NULL) AS asset_ids,
          array_agg(DISTINCT 'asset:'||asset_id) FILTER (WHERE asset_id IS NOT NULL) AS asset_refs
        FROM outputs
        GROUP BY revision_id
      )
      SELECT DISTINCT ON(r.id) r.id,r.title,r.summary,r.artifact_id AS instance_id,o.asset_id,r.causative_session_id,r.causative_run_id,r.reader_coverage,r.reader_lineage,
        thread.id AS thread_id,marker.reason AS test_marker_reason,
        CASE WHEN o.partial THEN 'partial' ELSE 'ready' END AS status,
        ARRAY['artifact_revision:'||r.id,'artifact_instance:'||r.artifact_id,'artifact:'||r.artifact_id]::text[] ||
          o.asset_refs ||
          CASE WHEN thread.id IS NULL THEN ARRAY[]::text[] ELSE ARRAY['chat_thread:'||thread.id]::text[] END AS source_refs
      FROM selected r JOIN output_summary o ON o.revision_id=r.id AND o.asset_id IS NOT NULL AND NOT o.denied
      LEFT JOIN test_object_marker marker ON marker.tenant_id=r.tenant_id AND marker.object_ref='artifact:'||r.artifact_id
      LEFT JOIN agent_session origin ON origin.tenant_id=r.tenant_id AND origin.id=r.causative_session_id AND origin.source_entity_type='chat_thread'
      LEFT JOIN chat_threads thread ON thread.tenant_id=r.tenant_id AND thread.id=origin.source_entity_id
        AND (thread.owner_user_id=${userId}::uuid OR thread.visibility='tenant')
      WHERE (origin.id IS NULL OR thread.id IS NOT NULL)
        AND NOT EXISTS(SELECT 1 FROM object_ref p WHERE p.tenant_id=${scope.tenantId}::uuid
          AND (p.no_ai_usage OR p.deleted_at IS NOT NULL)
          AND ((p.object_type IN('artifact','artifact_instance') AND p.object_id=r.artifact_id)
            OR (p.object_type='artifact_revision' AND p.object_id=r.id)
            OR (p.object_type='chat_thread' AND p.object_id=thread.id)
            OR (p.object_type='asset' AND p.object_id=ANY(o.asset_ids))))
      ORDER BY r.id,o.asset_id
    `.execute(db)
}

export function unavailableTodayRuns(tenantId: string, userId: string, runIds: readonly string[]): RawBuilder<unknown> {
  return sql`SELECT 'agent_session_run:' || wanted.id::text AS ref, 'background_run' AS reason FROM unnest(${runIds}::uuid[]) wanted(id)
      LEFT JOIN public.agent_session_run source ON source.tenant_id=${tenantId}::uuid AND source.id=wanted.id
      LEFT JOIN public.agent_session session ON session.tenant_id=source.tenant_id AND session.id=source.session_id
        AND session.source_entity_type='chat_thread'
      LEFT JOIN public.chat_threads thread ON thread.tenant_id=session.tenant_id AND thread.id=session.source_entity_id
        AND thread.owner_user_id=${userId}::uuid AND thread.visibility='private' AND NOT thread.is_archived WHERE thread.id IS NULL`
}

export async function listResearchContactFindingDetailsPage(scope: TenantScope, runId: string, findingKeys: readonly string[], page: AgentSessionPageInput = {}) {
 const db = scope.trx ?? resolveTenantConnection(scope.tenantId)
 const source = sql<{
    id: string; user_id: string | null; agent_id: string | null; metadata_json: Record<string, unknown>
  }>`(SELECT f.id, r.user_id, session.agent_id, f.metadata_json
    FROM public.evidence_research_finding f
    JOIN public.evidence_research_run r ON r.tenant_id=f.tenant_id AND r.id=f.run_id
    LEFT JOIN public.tool_broker_run broker ON broker.tenant_id=r.tenant_id AND broker.id=r.tool_broker_run_id
    LEFT JOIN public.agent_session_run owner_run ON owner_run.tenant_id=broker.tenant_id AND owner_run.id=broker.agent_session_run_id
    LEFT JOIN public.agent_session session ON session.tenant_id=owner_run.tenant_id AND session.id=owner_run.session_id
    WHERE f.tenant_id=${scope.tenantId}::uuid AND r.id=${runId}::uuid
      AND f.finding_key=ANY(${findingKeys}::text[])
      AND f.claim_status IN ('supported','partially_supported')
      AND r.status IN ('running','completed','completed_with_warnings') AND r.cancelled_at IS NULL
    ORDER BY f.id)`
 const ids = await keysetPage({query: db.selectFrom(source.as("finding")).select("id"), key: "id", ...page})
 const rows = ids.rows.length ? await db.selectFrom(source.as("finding")).select(["id", "user_id", "agent_id", "metadata_json"]).where("id", "in", ids.rows.map(row => row.id)).orderBy("id").execute() : []
 return { rows, next: ids.next }
}

export async function listContactCorrectionReadStepsPage(scope: TenantScope, runId: string, through: Date, page: AgentSessionPageInput = {}) {
 const query = tenantSelect(scope, 'agent_session_step').select(['id', 'created_at'])
   .where('run_id', '=', runId).where('result_status', '=', 'success').where('tool_key', 'in', withLegacyToolNames(['connected_system_read'])).where('created_at', '<=', through)
 const ids = await keysetPage({query, key: ['created_at', 'id'], ...page})
 const rows = ids.rows.length ? await tenantSelect(scope, 'agent_session_step').select(['id', 'input_json', 'result_json'])
   .where('id', 'in', ids.rows.map(row => row.id)).orderBy('created_at').orderBy('id').execute() : []
 return { rows, next: ids.next }
}

export function readDraftDecisionContextDetails(scope: TenantScope, userId: string, ids: readonly string[]) {
  const db = scope.trx ?? resolveTenantConnection(scope.tenantId)

  return sql<{ id: string; decision_context: RepositoryDraftDecisionContext }>`
    WITH creation_logs AS MATERIALIZED (
      SELECT id, tenant_id, actor_id, status, intent_json, result_json, created_at, source
      FROM public.action_log
      WHERE tenant_id=${scope.tenantId}::uuid AND actor_id=${userId}::uuid
        AND status='success' AND intent_json->>'intent'='email.draft.create'
    ), creation_steps AS MATERIALIZED (
      SELECT id, tenant_id, action_log_id, created_at, session_id, run_id
      FROM public.agent_session_step
      WHERE tenant_id=${scope.tenantId}::uuid
        AND action_log_id IN (SELECT id FROM creation_logs)
    )
    SELECT draft.id, json_build_object(
      'origin', CASE
        WHEN session.session_type = 'mail_routine' THEN 'mail_routine'
        WHEN background.user_id IS NOT NULL THEN 'background'
        WHEN journal.source = 'chat' THEN 'chat'
        WHEN draft.proposal_source_revision_id IS NOT NULL THEN 'proposal'
        ELSE 'unknown' END,
      'chat_href', CASE WHEN thread.id IS NOT NULL AND background.user_id IS NULL
        THEN '/chat?conversation=' || thread.id::text ELSE NULL END,
      'reply', CASE WHEN mail.id IS NULL THEN NULL ELSE json_build_object(
        'id', mail.id, 'from_name', coalesce(mail.from_name, mail.from_addr->>'name'),
        'from_email', coalesce(mail.from_email_norm, mail.from_addr->>'email'),
        'date', coalesce(mail.received_at, mail.sent_at), 'subject', mail.subject,
        'excerpt', coalesce(mail.body_text, mail.snippet)) END
    ) AS decision_context
    FROM public.outbound_draft draft
    LEFT JOIN LATERAL (
      SELECT message.* FROM public.email_message message
      WHERE message.tenant_id=draft.tenant_id AND message.user_id=draft.user_id
        AND message.deleted_at IS NULL AND (
          message.id=CASE WHEN draft.reply_message_id ~ ${repositoryCanonicalUuidText} THEN draft.reply_message_id::uuid END OR (
            draft.reply_message_id IS NULL AND message.thread_id=CASE WHEN draft.thread_id ~ ${repositoryCanonicalUuidText} THEN draft.thread_id::uuid END
            AND message.direction='inbound' AND coalesce(message.received_at,message.sent_at)<=draft.created_at
            AND 1=(SELECT count(*) FROM public.email_message candidate
              WHERE candidate.tenant_id=draft.tenant_id AND candidate.user_id=draft.user_id
                AND candidate.thread_id=CASE WHEN draft.thread_id ~ ${repositoryCanonicalUuidText} THEN draft.thread_id::uuid END AND candidate.deleted_at IS NULL
                AND candidate.direction='inbound'
                AND coalesce(candidate.received_at,candidate.sent_at)<=draft.created_at)))
      ORDER BY message.id LIMIT 1
    ) mail ON true
    LEFT JOIN LATERAL (
      SELECT log.id, log.source FROM creation_logs log
      WHERE log.tenant_id=draft.tenant_id AND log.actor_id=draft.user_id
        AND log.status='success' AND log.intent_json->>'intent'='email.draft.create'
        AND EXISTS (SELECT 1 FROM jsonb_array_elements(
          CASE WHEN jsonb_typeof(log.result_json->'data')='array'
            THEN log.result_json->'data' ELSE '[]'::jsonb END) receipt
          WHERE receipt->>'draft_id'=draft.id::text)
      ORDER BY log.created_at, log.id LIMIT 1
    ) journal ON true
    LEFT JOIN LATERAL (
      SELECT step.session_id, step.run_id FROM creation_steps step
      WHERE journal.id IS NOT NULL AND step.tenant_id=draft.tenant_id AND step.action_log_id=journal.id
      ORDER BY step.created_at,step.id LIMIT 1
    ) step ON true
    LEFT JOIN public.agent_session session ON session.id=step.session_id AND session.tenant_id=draft.tenant_id
    LEFT JOIN public.agent_session_run run ON run.id=step.run_id AND run.tenant_id=draft.tenant_id
    LEFT JOIN public.chat_turn turn ON turn.id=run.chat_turn_id AND turn.tenant_id=draft.tenant_id
    LEFT JOIN public.chat_threads thread ON thread.id=turn.thread_id
      AND thread.tenant_id=draft.tenant_id AND thread.owner_user_id=draft.user_id
    LEFT JOIN public.user_settings background ON background.tenant_id=draft.tenant_id
      AND background.user_id=draft.user_id AND background.key='sara.proactive'
      AND (background.value->>'session_id'=step.session_id::text
        OR background.value->>'thread_id'=thread.id::text
        OR background.value->>'agent_id'=session.agent_id::text)
    WHERE draft.tenant_id=${scope.tenantId}::uuid AND draft.user_id=${userId}::uuid
      AND draft.id IN (${sql.join(ids.map(id => sql`${id}::uuid`))})
  `.execute(db)
}

export function readDraftCreationProofDetails(scope: TenantScope, userId: string, draftId: string, requestId: string) {
  const db = scope.trx ?? resolveTenantConnection(scope.tenantId)

  return sql<{ action_id: string; result_json: unknown }>`
        WITH canonical_draft_steps AS MATERIALIZED (
          SELECT session_id, tenant_id, result_json FROM public.agent_session_step
          WHERE tenant_id=${scope.tenantId}::uuid AND tool_key='email_draft_create' AND result_status='success'
        )
        SELECT action.id::text AS action_id, step.result_json
        FROM public.outbound_draft_request request
        JOIN public.action_log action ON action.tenant_id=request.tenant_id
          AND action.actor_id=${userId} AND action.status='success'
          AND action.idempotency_key='email-draft:' || request.request_id::text
        JOIN canonical_draft_steps step ON step.tenant_id=request.tenant_id
          AND step.result_json->>'tool_result' LIKE '%' || action.id::text || '%'
        JOIN public.agent_session session ON session.tenant_id=step.tenant_id
          AND session.id=step.session_id AND session.agent_id IS NOT NULL
        WHERE request.tenant_id=${scope.tenantId}::uuid AND request.user_id=${userId}::uuid
          AND request.draft_id=${draftId}::uuid AND request.operation='create'
          AND request.request_id=${requestId}::uuid
      `.execute(db)
}

import { mailboxReadSourcePredicate as repositoryMailboxReadSourcePredicate } from '../../services/MailboxReadAccess'

export function upsertMailInquirySession(scope: TenantScope, sessionId: string, mailId: string, agentId: string) {
 const db=scope.trx ?? resolveTenantConnection(scope.tenantId)
 return sql<{id:string}>`INSERT INTO public.agent_session
      (id,tenant_id,session_type,source_entity_type,source_entity_id,agent_id,agent_loop_version,status,
       decision_state,next_recheck_at,lock_status)
      VALUES (${sessionId}::uuid,${scope.tenantId}::uuid,'mail_pipeline','email_message',
        ${mailId}::uuid,${agentId}::uuid,'canonical','completed','mail_inquiry',NULL,'idle')
      ON CONFLICT (tenant_id,session_type,source_entity_type,source_entity_id,agent_id,agent_loop_version)
      DO UPDATE SET updated_at=now() RETURNING id`.execute(db)
}

export function readMailInquiryPriorJournal(scope: TenantScope, sessionId: string, pipelineRunId: string, attempt: number) {
 const db=scope.trx ?? resolveTenantConnection(scope.tenantId)
 return db.selectFrom('agent_session_run as run').where('run.tenant_id','=',scope.tenantId).innerJoin('agent_session_step as step','step.run_id','run.id')
      .select(['run.id as run_id','step.id as step_id','step.status','step.result_json'])
      .where('step.tenant_id','=',scope.tenantId)
      .where('run.session_id','=',sessionId).where(sql<boolean>`run.tool_scope_snapshot_json @> ${JSON.stringify({
        purpose:'leads.from_mail_inquiries',pipeline_run_id:pipelineRunId,pipeline_attempt:attempt})}::jsonb`)
      .executeTakeFirst()
}

export async function insertMailInquiryJournal(scope: TenantScope, input: {
 sessionId: string; runId: string; stepId: string; toolCallId: string; trace: Record<string, unknown>;
 workerId: string; attempt: number; payload: { operation: 'data.change'; arguments: Record<string, unknown> }; inputHash: string
}) {
 const db=scope.trx ?? resolveTenantConnection(scope.tenantId)
    await sql`INSERT INTO public.agent_session_run
      (id,session_id,tenant_id,run_type,execution_mode,agent_loop_version,decision_state_before,
       tool_scope_snapshot_json,chat_turn_id,lease_owner,lease_generation)
      VALUES (${input.runId}::uuid,${input.sessionId}::uuid,${scope.tenantId}::uuid,'mail_inquiry','execution',
        'canonical','mail_inquiry',${JSON.stringify(input.trace)}::jsonb,NULL,${input.workerId},${input.attempt})`.execute(db)
    await sql`INSERT INTO public.agent_session_step
      (id,session_id,run_id,tenant_id,step_index,tool_call_id,tool_key,handler_kind,input_json,
       normalized_input_json,result_status,status,input_hash,started_at,checkpoint_json)
      VALUES (${input.stepId}::uuid,${input.sessionId}::uuid,${input.runId}::uuid,${scope.tenantId}::uuid,0,${input.toolCallId},
        'execute','coreengine',${JSON.stringify(input.payload)}::jsonb,${JSON.stringify(input.payload)}::jsonb,
        'running','running',${input.inputHash},now(),${JSON.stringify(input.trace)}::jsonb)`.execute(db)
}

export async function completeMailInquiryJournal(scope: TenantScope, input: { stepId: string; runId: string; failed: boolean; observationWarning: boolean; result: string; executedActionCount: number }) {
      await tenantUpdate(scope, 'agent_session_step').set({status:'completed',result_status:input.failed?'error':'success',
        result_json:{tool_result:input.result},completed_at:new Date()})
        .where('id','=',input.stepId).execute()
      await tenantUpdate(scope, 'agent_session_run').set({finished_at:new Date(),updated_at:new Date(),stop_reason:input.failed?'failed':input.observationWarning?'completed_with_warnings':'completed',
        decision_state_after:input.failed?'blocked':'completed',executed_action_count:input.executedActionCount})
        .where('id','=',input.runId).execute()
}

export function listMailInquiryDetailSourcesPage(scope: TenantScope, recordId: string, principalId: string, page: AgentSessionPageInput = {}) {
 const db=scope.trx ?? resolveTenantConnection(scope.tenantId)
 const source=sql<{ id: string; subject: string | null; confidence: unknown }>`(
    SELECT DISTINCT message.id,message.subject,pipeline.metadata->'inquiry_confidence' AS confidence
    FROM public.data_change_field_observation observation
    JOIN public.agent_session_run run ON run.tenant_id=observation.tenant_id AND run.id=observation.run_id
    JOIN public.pipeline_run pipeline ON pipeline.tenant_id=run.tenant_id AND pipeline.id=CASE
      WHEN run.tool_scope_snapshot_json->>'pipeline_run_id' ~* '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$'
      THEN (run.tool_scope_snapshot_json->>'pipeline_run_id')::uuid END
    JOIN public.email_message message ON message.tenant_id=pipeline.tenant_id AND message.id=pipeline.object_id
    JOIN public.integration_account account ON account.tenant_id=message.tenant_id
      AND account.user_id=message.user_id AND account.id=message.source_account_id AND account.deleted_at IS NULL
    WHERE observation.tenant_id=${scope.tenantId}::uuid
      AND observation.record_ref=${`custom_entity_record:${recordId}`}
      AND observation.entity='custom_entity_record' AND observation.field_path='title'
      AND observation.source_status='sourced'
      AND observation.source_ref='email_message:'||message.id::text
      AND observation.source_version=pipeline.metadata->>'source_hash'
      AND run.run_type='mail_inquiry' AND run.tool_scope_snapshot_json->>'purpose'='leads.from_mail_inquiries'
      AND run.tool_scope_snapshot_json->>'user_id'=${principalId}
      AND pipeline.lane='email.enrich' AND pipeline.step_name='lead_from_inquiry' AND pipeline.status='success'
      AND pipeline.object_type='email_message' AND pipeline.metadata->>'purpose'='leads.from_mail_inquiries'
      AND pipeline.metadata->>'user_id'=${principalId}
      AND message.user_id=${principalId}::uuid AND message.deleted_at IS NULL
      AND message.provider_state IS DISTINCT FROM 'deleted' AND message.superseded_by_message_id IS NULL
      AND (message.thread_id IS NULL OR EXISTS (SELECT 1 FROM public.email_thread thread
        WHERE thread.tenant_id=message.tenant_id AND thread.id=message.thread_id AND thread.deleted_at IS NULL))
      AND ${repositoryMailboxReadSourcePredicate({ tenantId: 'message.tenant_id', ownerUserId: 'message.user_id',
        sourceAccountId: 'message.source_account_id' }, principalId, false)}
    ORDER BY message.id,message.subject,confidence
  )`
 return keysetPage({query: db.selectFrom(source.as("source")).select(["id", "subject", "confidence"]), key: ["id", "subject", "confidence"], ...page})
}

export interface RepositoryStoredBackgroundAction {
  id: string
  at: string
  tool_key: string
  input_json: unknown
  normalized_input_json: unknown
  result_json: unknown
  result_status: string | null
  action_log_id: string | null
  action_status: string | null
  action_result: unknown
  trigger: string
}
import { proactiveWakeDetailSql as repositoryProactiveWakeDetailSql } from '../../services/ProactiveWakeDetail'
import { SYNCED_MAIL_PROVIDERS as repositoryMailProviders, emailMessageCorrespondencePredicate as repositoryMailCorrespondence } from '../../services/MailIdentityService'
import { mailboxReadAccountPredicate as repositoryMailboxAccountPredicate } from '../../services/MailboxReadAccess'
import type { ProcessedMail as RepositoryProcessedMail } from '../../services/read-adapters/BackgroundWorkReadAdapter'

/** The actions of the page below among these ids, by the same rows. */
export async function listBackgroundActionIds(scope: TenantScope, sessionId: string, readOnlyTools: readonly string[], ids: readonly string[]) {
  const { rows } = await sql<{ id: string }>`SELECT step.id FROM agent_session_step step
    JOIN agent_session_run run ON run.id=step.run_id AND run.tenant_id=step.tenant_id AND run.session_id=step.session_id
    WHERE step.tenant_id=${scope.tenantId}::uuid AND step.session_id=${sessionId}::uuid AND step.id=ANY(${ids}::uuid[])
      AND step.tool_key NOT IN (${sql.join(readOnlyTools)})`.execute(scope.trx ?? resolveTenantConnection(scope.tenantId))
  return rows.map(row => row.id)
}

export async function readBackgroundActionDetailsPage(scope: TenantScope, sessionId: string,
 input: { count: number; wakeReceiptDetails?: boolean; completedWork?: boolean; dateRange?: { from?: string; to?: string } },
 readOnlyTools: readonly string[], boundary: RawBuilder<unknown>, ascendingId: boolean) {
 const db = scope.trx ?? resolveTenantConnection(scope.tenantId)
 const idOrder = ascendingId ? sql`ASC` : sql`DESC`
 const candidates = sql<{id: string; created_at: Date}>`(      SELECT step.id, step.created_at
      FROM agent_session_step step
      JOIN agent_session_run run ON run.id=step.run_id AND run.tenant_id=step.tenant_id AND run.session_id=step.session_id
      WHERE step.tenant_id=${scope.tenantId}::uuid AND step.session_id=${sessionId}::uuid
        AND step.tool_key NOT IN (${sql.join(readOnlyTools)})
        ${input.wakeReceiptDetails ? sql`AND step.tool_key <> 'memory_commit'` : sql``}
        ${input.completedWork ? sql`AND step.tool_key NOT IN ('chat_message_create', 'memory_commit') AND (step.result_status IS NULL OR step.result_status = 'success')` : sql``}
        ${input.dateRange?.from ? sql`AND step.created_at >= ${input.dateRange.from}::timestamptz` : sql``}
        ${input.dateRange?.to ? sql`AND step.created_at < ${input.dateRange.to}::timestamptz` : sql``})`
 const ids = await keysetPage({query: db.selectFrom(candidates.as('actions')).select(['id', 'created_at']).where(boundary as RawBuilder<boolean>),
   key: [{column: 'created_at', direction: 'desc'}, {column: 'id', direction: ascendingId ? 'asc' : 'desc'}], size: input.count + 1})
 const result = await sql<{ entries: RepositoryStoredBackgroundAction[]; total_count: string | number }>`
    WITH actions AS MATERIALIZED (
      SELECT step.id, step.created_at
      FROM agent_session_step step
      JOIN agent_session_run run ON run.id=step.run_id AND run.tenant_id=step.tenant_id AND run.session_id=step.session_id
      WHERE step.tenant_id=${scope.tenantId}::uuid AND step.session_id=${sessionId}::uuid
        AND step.tool_key NOT IN (${sql.join(readOnlyTools)})
        ${input.wakeReceiptDetails ? sql`AND step.tool_key <> 'memory_commit'` : sql``}
        ${input.completedWork ? sql`AND step.tool_key NOT IN ('chat_message_create', 'memory_commit') AND (step.result_status IS NULL OR step.result_status = 'success')` : sql``}
        ${input.dateRange?.from ? sql`AND step.created_at >= ${input.dateRange.from}::timestamptz` : sql``}
        ${input.dateRange?.to ? sql`AND step.created_at < ${input.dateRange.to}::timestamptz` : sql``}
    ), selected AS MATERIALIZED (
      SELECT * FROM actions WHERE id = ANY(${ids.rows.map(row => row.id)}::uuid[])
    ), wake_triggers AS MATERIALIZED (
      SELECT DISTINCT ON (wake.event_payload->>'chat_turn_id')
        wake.event_payload->>'chat_turn_id' AS chat_turn_id, wake.event_payload->>'trigger' AS trigger
      FROM agent_session_pending_event wake
      WHERE wake.tenant_id=${scope.tenantId}::uuid AND wake.session_id=${sessionId}::uuid
        AND wake.event_type='proactive.wakeup'
      ORDER BY wake.event_payload->>'chat_turn_id', wake.created_at DESC, wake.id DESC
    )
    SELECT (SELECT count(*) FROM actions) AS total_count,
      (SELECT COALESCE(jsonb_agg(page ORDER BY page.created_at DESC, page.id ${idOrder}), '[]'::jsonb)
        FROM (
      SELECT step.id, to_char(step.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS at,
        step.created_at, step.tool_key, step.input_json, step.normalized_input_json,
        CASE WHEN jsonb_typeof(step.result_json)='object' THEN step.result_json - 'runtime_timings' - 'runtime_references' ELSE step.result_json END AS result_json, step.result_status, step.action_log_id,
        log.status AS action_status, jsonb_build_object('status',log.result_json->'status','outcome',log.result_json->'outcome','execution',log.result_json->'execution') AS action_result,
        COALESCE((SELECT wake.trigger FROM wake_triggers wake
          WHERE wake.chat_turn_id=run.chat_turn_id::text LIMIT 1), 'message') AS trigger
      FROM selected
      JOIN agent_session_step step ON step.id=selected.id AND step.tenant_id=${scope.tenantId}::uuid
      JOIN agent_session_run run ON run.id=step.run_id AND run.tenant_id=step.tenant_id AND run.session_id=step.session_id
      LEFT JOIN action_log log ON log.id=step.action_log_id AND log.tenant_id=step.tenant_id
        ) page) AS entries
  `.execute(db)
 return {...result, next: ids.next}
}

export function listBackgroundProcessedMailPage(scope: TenantScope, userId: string, sessionId: string, from: string, through: string, page: AgentSessionPageInput = {}) {
 const db = scope.trx ?? resolveTenantConnection(scope.tenantId)
 const source = sql<RepositoryProcessedMail>`(/* background_processed_mail */
    WITH readable AS MATERIALIZED (
      SELECT message.id,message.tenant_id,message.thread_id,message.ingested_at
      FROM email_message message JOIN integration_account account ON account.id=message.source_account_id
      WHERE message.tenant_id=${scope.tenantId}::uuid AND account.tenant_id=message.tenant_id
        AND account.user_id=message.user_id AND account.deleted_at IS NULL
        AND account.provider IN (${sql.join(repositoryMailProviders.map(provider => sql`${provider}`))})
        AND ${repositoryMailboxAccountPredicate('account', userId)}
        AND ${repositoryMailCorrespondence('message')}
        AND message.ingested_at>=${from}::timestamptz
        AND message.ingested_at<${through}::timestamptz
        AND NOT EXISTS(SELECT 1 FROM object_ref policy WHERE policy.tenant_id=message.tenant_id
          AND policy.object_type='email_message' AND policy.object_id=message.id
          AND (policy.no_ai_usage OR policy.deleted_at IS NOT NULL))
    ), completed_wake_payloads AS (
      SELECT ${repositoryProactiveWakeDetailSql(sql`${scope.tenantId}`, sql.ref('wake.id'), sql.ref('wake.event_payload'))} AS event_payload,
        wake.processed_at,wake.created_at
      FROM agent_session_pending_event wake WHERE wake.tenant_id=${scope.tenantId}::uuid
        AND wake.session_id=${sessionId}::uuid AND wake.event_type='proactive.wakeup'
        AND wake.event_payload->>'execution_principal'=${userId}
        AND wake.event_payload->>'outcome'='completed'
        AND COALESCE(wake.processed_at,wake.created_at)>=${from}::timestamptz
        AND COALESCE(wake.processed_at,wake.created_at)<${through}::timestamptz
    ), completed_wakes AS (
      SELECT event_payload,COALESCE(processed_at,created_at) AS at,
        COALESCE(NULLIF(event_payload->'source_pages'->'mail'->>'through','')::timestamptz,created_at) AS seen_through
      FROM completed_wake_payloads
    ), shown AS (
      SELECT item->>'source_ref' AS ref,wake.at,wake.seen_through,'wake'::text AS processed_by FROM completed_wakes wake
      CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(wake.event_payload->'information'->'mail')='array'
        THEN wake.event_payload->'information'->'mail' ELSE '[]'::jsonb END) item
      WHERE (NOT(item ? 'mail_tier') OR item->'mail_tier'->>'tier' IN ('1','2'))
        AND COALESCE(item->'mail_tier'->>'hard_rejected','false')<>'true'
      UNION ALL
      SELECT item->>'source_ref',wake.at,wake.seen_through,'idle'::text FROM completed_wakes wake
      CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(wake.event_payload->'information'->'idle_mail')='array'
        THEN wake.event_payload->'information'->'idle_mail' ELSE '[]'::jsonb END) item
      WHERE COALESCE(item->'mail_tier'->>'hard_rejected','false')<>'true'
    ), step_inputs AS (
      SELECT COALESCE(step.completed_at,step.created_at) AS at,step.created_at AS seen_through,
        CASE WHEN jsonb_typeof(step.normalized_input_json)='object' AND step.normalized_input_json<>'{}'::jsonb
          THEN step.normalized_input_json ELSE step.input_json END AS arguments
      FROM agent_session_step step JOIN agent_session_run run ON run.tenant_id=step.tenant_id
        AND run.id=step.run_id AND run.session_id=step.session_id
      WHERE step.tenant_id=${scope.tenantId}::uuid AND step.session_id=${sessionId}::uuid
        AND step.tool_key='workspace_read' AND step.result_status='success'
        AND COALESCE(step.completed_at,step.created_at)>=${from}::timestamptz
        AND COALESCE(step.completed_at,step.created_at)<${through}::timestamptz
    ), detail_inputs AS (
      SELECT at,seen_through,CASE WHEN jsonb_typeof(arguments->'payload')='object' THEN arguments->'payload' ELSE arguments END AS arguments
      FROM step_inputs
    ), receipts AS MATERIALIZED (
      SELECT * FROM shown
      UNION ALL
      SELECT arguments->>'record_ref',at,seen_through,'opened'::text FROM detail_inputs
        WHERE arguments->>'domain'='email' AND arguments->>'read_mode'='detail'
      UNION ALL
      SELECT 'email_message:'||state.source_id::text,state.updated_at,state.updated_at,'owner'::text
      FROM prepared_item_user_state state WHERE state.tenant_id=${scope.tenantId}::uuid AND state.user_id=${userId}::uuid
        AND state.source_type='email_message' AND state.updated_at<${through}::timestamptz
        AND (state.state IN ('done','ignored') OR (state.state='snoozed' AND state.snooze_until>${through}::timestamptz))
    ), latest AS (
      SELECT DISTINCT ON(message.id) message.id,message.thread_id,receipt.at,receipt.processed_by,
        max(receipt.seen_through) OVER(PARTITION BY message.id) AS seen_through
      FROM receipts receipt JOIN readable message ON receipt.ref='email_message:'||message.id::text
      ORDER BY message.id,receipt.at DESC,receipt.processed_by
    )
    SELECT 'email_message:'||latest.id::text AS ref,
      CASE WHEN latest.thread_id IS NOT NULL THEN 'email_thread:'||latest.thread_id::text ELSE NULL END AS thread_ref,
      to_char(latest.at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS processed_at,latest.processed_by,
      newer.at IS NOT NULL AS changed_since,
      to_char(newer.at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS changed_at
    FROM latest LEFT JOIN LATERAL (
      SELECT max(message.ingested_at) AS at FROM readable message WHERE message.thread_id=latest.thread_id
        AND message.id<>latest.id AND message.ingested_at>latest.seen_through
    ) newer ON true ORDER BY latest.at DESC,latest.id
  )`
 return keysetPage({query: db.selectFrom(source.as('processed')).select(['ref', 'thread_ref', 'processed_at', 'processed_by', 'changed_since', 'changed_at']),
   key: [{column:'processed_at',direction:'desc'}, 'ref'], ...page})
}

export async function listBackgroundObjectStepDetailsPage(scope: TenantScope, sessionId: string, threadId: string, from: string, through: string, page: AgentSessionPageInput = {}) {
 const db = scope.trx ?? resolveTenantConnection(scope.tenantId)
 const source = sql<RepositoryStoredBackgroundAction & { conclusion_id: string | null }>`(/* background_object_steps */
    SELECT step.id,to_char(COALESCE(step.completed_at,step.created_at) AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS at,
      step.tool_key,step.input_json,step.normalized_input_json,step.result_json,step.result_status,
      step.action_log_id,log.status AS action_status,log.result_json AS action_result,'heartbeat' AS trigger,
      (SELECT m.id FROM chat_messages m WHERE m.thread_id=${threadId}::uuid
        AND m.chat_turn_id=run.chat_turn_id AND m.role='assistant' AND m.semantic_type='plain'
        AND m.semantic_type IS DISTINCT FROM 'understanding'
        AND m.deleted_at IS NULL AND m.superseded_by_message_id IS NULL
        ORDER BY m.created_at DESC,m.id DESC LIMIT 1) AS conclusion_id
    FROM agent_session_step step JOIN agent_session_run run ON run.tenant_id=step.tenant_id AND run.id=step.run_id AND run.session_id=step.session_id
    LEFT JOIN action_log log ON log.tenant_id=step.tenant_id AND log.id=step.action_log_id
    WHERE step.tenant_id=${scope.tenantId}::uuid AND step.session_id=${sessionId}::uuid
      AND COALESCE(step.completed_at,step.created_at)>=${from}::timestamptz
      AND COALESCE(step.completed_at,step.created_at)<${through}::timestamptz AND step.result_status='success'
    ORDER BY COALESCE(step.completed_at,step.created_at) DESC,step.id DESC
  )`
 const ids = await keysetPage({query: db.selectFrom(source.as('step')).select(['id', 'at']), key: [{column:'at',direction:'desc'}, {column:'id',direction:'desc'}], ...page})
 const details = ids.rows.length ? await db.selectFrom(source.as('step')).select(['id','at','tool_key','input_json','normalized_input_json','result_json','result_status','action_log_id','action_status','action_result','trigger','conclusion_id']).where('id','in',ids.rows.map(row=>row.id)).execute() : []
 const byId = new Map(details.map(row=>[row.id,row]))
 return {rows: ids.rows.map(id => {const row=byId.get(id.id); if(!row) throw new Error('BACKGROUND_STEP_DETAIL_DISAPPEARED'); return row}), next:ids.next}
}

export function readWorkingNoteRunStartedAt(scope: TenantScope, runId: string) {
 return tenantSelect(scope, 'agent_session_run').select('started_at').where('id', '=', runId).executeTakeFirst()
}

export async function getBrokerRepeatedReadSummary(scope: TenantScope, input: {
  agentSessionRunId: string; requestedBy: string; capabilityId: string; capabilityVersion: string;
  capabilityGraphSnapshotId?: string | null; intent: unknown; idempotencyKey: string;
}) {
  const db = scope.trx ?? resolveTenantConnection(scope.tenantId)
  const result = await sql<{ repeated_count: number; deadline_exhausted: boolean }>`
    SELECT count(*)::int AS repeated_count,
      COALESCE(bool_or(prior.reason_code = 'document_deadline_retry_exhausted'), false) AS deadline_exhausted
    FROM (
        SELECT previous.id,
          previous.result_json #>> '{result,read_adapter_meta,answerability,reason_code}' AS reason_code
        FROM public.tool_broker_run previous
        JOIN public.agent_session_run previous_run ON previous_run.tenant_id = previous.tenant_id
          AND previous_run.id = previous.agent_session_run_id
        JOIN public.agent_session_run current_run ON current_run.tenant_id = previous.tenant_id
          AND current_run.id = ${input.agentSessionRunId}::uuid
        WHERE previous.tenant_id = ${scope.tenantId}::uuid
          AND previous.requested_by = ${input.requestedBy}::uuid
          AND previous_run.session_id = current_run.session_id
          AND (previous_run.id = current_run.id OR (current_run.chat_turn_id IS NOT NULL
            AND previous_run.chat_turn_id = current_run.chat_turn_id))
          AND previous.capability_id = ${input.capabilityId}
          AND previous.capability_version = ${input.capabilityVersion}
          AND previous.capability_graph_snapshot_id IS NOT DISTINCT FROM ${input.capabilityGraphSnapshotId ?? null}::uuid
          AND (previous.intent_json #- '{workspace,status_message}' #- '{status_message}') =
            (${JSON.stringify(input.intent ?? null)}::jsonb #- '{workspace,status_message}' #- '{status_message}')
          AND (previous.status = 'failed' OR (
            previous.status IN ('partial', 'completed', 'timed_out')
            AND (previous.metrics_json ->> 'provider_record_count' = '0'
              OR previous.result_json #>> '{result,read_adapter_meta,coverage,returned_count}' = '0')))
          AND NOT EXISTS (SELECT 1 FROM public.tool_broker_run cached
            WHERE cached.tenant_id = ${scope.tenantId}::uuid AND cached.idempotency_key = ${input.idempotencyKey})
        ORDER BY previous.created_at DESC, previous.id DESC
        LIMIT 2
      ) prior
  `.execute(db)
  return result.rows[0]!
}

export function getBrokerAgentRunLineage(scope: TenantScope, runId: string) {
  return tenantSelect(scope, 'agent_session_run').select('session_id').where('id', '=', runId).executeTakeFirst()
}
export function lockBrokerAgentSession(scope: TenantScope, sessionId: string) {
  return tenantSelect(scope, 'agent_session').select('id').where('id', '=', sessionId).forNoKeyUpdate().executeTakeFirst()
}
export function lockBrokerAgentRunProvenance(scope: TenantScope, runId: string, includeProvenance: boolean) {
  const query = tenantSelect(scope, 'agent_session_run').where('id', '=', runId)
  return includeProvenance
    ? query.select(['session_id', 'ingress_environment', 'ingress_release_sha', 'last_worker_environment', 'last_worker_release_sha']).forNoKeyUpdate().executeTakeFirst()
    : query.select('session_id').forNoKeyUpdate().executeTakeFirst()
}

export function getBrokerNewerSessionRun(scope: TenantScope, sessionId: string | null, excludedRunId: string, startedAt: Date) {
  if (sessionId === null) return Promise.resolve(undefined)
  return tenantSelect(scope, 'agent_session_run').select('id').where('session_id', '=', sessionId)
    .where('id', '!=', excludedRunId).where('started_at', '>=', startedAt).limit(1).executeTakeFirst()
}

export function getBrokerIngressSession(scope: TenantScope, sessionId: string) {
  return tenantSelect(scope, 'agent_session').select('session_type').where('id', '=', sessionId).executeTakeFirst()
}

export function getBrokerPromotionSession(scope: TenantScope, sessionId: string) {
  return tenantSelect(scope, 'agent_session').select(['status', 'decision_state', 'active_run_id']).where('id', '=', sessionId).executeTakeFirst()
}
export function getBrokerPromotionRun(scope: TenantScope, sessionId: string, runId: string) {
  return tenantSelect(scope, 'agent_session_run').select(['decision_state_after', 'stop_reason', 'error_json', 'finished_at'])
    .where('session_id', '=', sessionId).where('id', '=', runId).executeTakeFirst()
}

export function getBrokerRuntimeProvenance(scope: TenantScope, runId: string) {
  return tenantSelect(scope, 'agent_session_run').where('id', '=', runId).select([
    'id', 'model_id', 'policy_id', 'prompt_hash', 'tool_scope_hash', 'last_worker_environment', 'last_worker_release_sha',
    'agent_loop_version', 'execution_mode', 'ingress_environment', 'ingress_release_sha',
  ]).executeTakeFirst()
}

export function getBrokerRecoveryThreadBinding(scope: TenantScope, input: { user_id: string; agent_session_run_id: string; tenant_id: string }) {
  const db = scope.trx ?? resolveTenantConnection(scope.tenantId)
  return db
    .selectFrom('agent_session_run as run').where('run.tenant_id', '=', scope.tenantId)
    .innerJoin('agent_session as session', 'session.id', 'run.session_id')
    .innerJoin('chat_turn as turn', 'turn.id', 'run.chat_turn_id')
    .innerJoin('chat_messages as request', 'request.id', 'turn.user_message_id')
    .select(['session.source_entity_id as thread_id', 'turn.thread_id as turn_thread_id'])
    .where('run.id', '=', input.agent_session_run_id)
    .where('session.tenant_id', '=', scope.tenantId)
    .where('session.session_type', '=', 'chat')
    .where('session.source_entity_type', '=', 'chat_thread')
    .where('turn.tenant_id', '=', scope.tenantId)
    .where('turn.requested_by_user_id', '=', input.user_id)
    .where('request.ai_context_enabled', '=', true)
    .where(sql<boolean>`(request.role = 'user' OR ${lifecycleProactiveWakeSourcePredicate('turn', 'request')}
      OR ${admittedPlannerQuestionTurn(db, 'turn')})`)
    .where(sql<boolean>`request.deleted_at IS NULL`)
    .whereRef('request.thread_id', '=', 'turn.thread_id')
    .where('turn.agent_session_id', '=', (eb) => eb.ref('session.id'))
    .executeTakeFirst()
}

export function getBrokerRecoveryCurrentSession(scope: TenantScope, runId: string) {
  const db = scope.trx ?? resolveTenantConnection(scope.tenantId)
  return db.selectFrom('agent_session_run as run').where('run.tenant_id', '=', scope.tenantId)
    .innerJoin('agent_session as session', 'session.id', 'run.session_id')
    .select(['session.id as session_id', 'session.source_entity_id as thread_id', 'session.compaction_generation', 'session.status'])
    .where('run.id', '=', runId).where('session.tenant_id', '=', scope.tenantId)
    .where('session.session_type', '=', 'chat').where('session.source_entity_type', '=', 'chat_thread').executeTakeFirst()
}

const chatBoundRecoveryToolKeys = withLegacyToolNames([...new Set([
  'memory_commit', 'chat_message_create', ...compactedToolReceiptKeys,
  ...chatBoundToolResultKeys.map(normalizeLegacyToolName),
])])

function brokerRecoverableStepQuery(scope: TenantScope,
  input: CompactionStepSelector & { sessionId: string; threadId: string; userId: string }) {
  const db = scope.trx ?? resolveTenantConnection(scope.tenantId)
  // Decode each wake message ID once for this session, rather than once per recovery step.
  return db.with(cte => cte('broker_wake_candidates').materialized(), qb => qb
    .selectFrom('agent_session_pending_event')
    .selectAll()
    .select(sql<string | null>`event_payload->>'message_id'`.as('projected_message_id'))
    .where('tenant_id', '=', scope.tenantId)
    .where('session_id', '=', input.sessionId)
    .where('event_type', '=', 'proactive.wakeup'))
    .selectFrom('agent_session_step as step').where('step.tenant_id', '=', scope.tenantId)
            .innerJoin('agent_session_run as source_run', 'source_run.id', 'step.run_id')
            .innerJoin('agent_session as source_session', 'source_session.id', 'step.session_id')
            .where(compactionStepSelector(input))
            .where('step.session_id', '=', input.sessionId)
            .where(eb => eb.or([
              eb.and([eb('step.status', '=', 'completed'), eb('step.result_status', '=', 'success')]),
              eb.and([eb('step.status', '=', 'failed'), eb('step.result_status', '=', 'error')]),
            ]))
            .where(eb => eb.or([
              eb.and([
                eb('step.result_status', '=', 'success'),
                eb('step.tool_key', 'in', withLegacyToolNames(['workspace_read', 'connected_system_read'])),
              ]),
              eb.and([
                eb.or([
                  eb('step.result_status', '=', 'error'),
                  eb('step.tool_key', 'in', chatBoundRecoveryToolKeys),
                ]),
                // Chat-bound results require the owner's source turn and output to remain
                // enabled for Chat context.
                eb.exists(eb.selectFrom('chat_threads as receipt_thread')
                  .select('receipt_thread.id')
                  .whereRef('receipt_thread.tenant_id', '=', 'step.tenant_id')
                  .whereRef('receipt_thread.id', '=', 'source_session.source_entity_id')
                  .where('receipt_thread.owner_user_id', '=', input.userId)),
                eb.exists(eb.selectFrom('chat_turn as receipt_turn')
                  .innerJoin('chat_messages as receipt_request', join => join
                    .onRef('receipt_request.id', '=', 'receipt_turn.user_message_id')
                    .onRef('receipt_request.thread_id', '=', 'receipt_turn.thread_id'))
                  .select('receipt_turn.id')
                  .whereRef('receipt_turn.tenant_id', '=', 'step.tenant_id')
                  .whereRef('receipt_turn.id', '=', 'source_run.chat_turn_id')
                  .whereRef('receipt_turn.agent_session_id', '=', 'step.session_id')
                  .where('receipt_turn.thread_id', '=', input.threadId)
                  .where('receipt_turn.requested_by_user_id', '=', input.userId)
                  .where('receipt_request.ai_context_enabled', '=', true)
                  .where('receipt_request.deleted_at', 'is', null)
                  .where(inner => inner.or([
                    inner.and([
                      inner('step.result_status', '=', 'success'),
                      inner('step.tool_key', 'in', ['memory_commit', 'chat_message_create']),
                    ]),
                    inner.and([
                      inner('receipt_turn.status', '!=', 'cancelled'),
                      inner('receipt_turn.cancel_requested_at', 'is', null),
                      inner('receipt_request.superseded_by_message_id', 'is', null),
                      inner.not(inner.exists(inner.selectFrom('object_ref as policy').select('policy.id')
                        .whereRef('policy.tenant_id', '=', 'step.tenant_id')
                        .where(policy => policy.or([
                          policy.and([policy('policy.object_type', '=', 'chat_thread'), policy('policy.object_id', '=', input.threadId)]),
                          policy.and([policy('policy.object_type', '=', 'chat_message'), policy('policy.object_id', '=', policy.ref('receipt_request.id'))]),
                        ]))
                        .where(policy => policy.or([policy('policy.no_ai_usage', '=', true), policy('policy.deleted_at', 'is not', null)])))),
                    ]),
                  ]))
                  .where(sql<boolean>`(receipt_request.role = 'user' OR ${lifecycleProactiveWakeSourcePredicate('receipt_turn', 'receipt_request', true)}
                    OR ${admittedPlannerQuestionTurn(db, 'receipt_turn')})`)),
                eb.not(eb.exists(eb.selectFrom('chat_messages as receipt_output')
                  .select('receipt_output.id')
                  .whereRef('receipt_output.agent_session_run_id', '=', 'step.run_id')
                  .where('receipt_output.thread_id', '=', input.threadId)
                  .where('receipt_output.role', '=', 'assistant')
                  .where(sql<boolean>`receipt_output.semantic_type IS DISTINCT FROM 'understanding'`)
                  .where('receipt_output.ai_context_enabled', '=', false)
                  .where('receipt_output.deleted_at', 'is', null))),
              ]),
            ]))
            .where('source_run.tenant_id', '=', scope.tenantId).where('source_session.tenant_id', '=', scope.tenantId)
            .whereRef('source_run.session_id', '=', 'step.session_id')
            .where('source_session.session_type', '=', 'chat').where('source_session.source_entity_type', '=', 'chat_thread')
            .where('source_session.source_entity_id', '=', input.threadId)
}

/** The single explicit recovery and batched handle issuance share the same authorization. */
export function getBrokerRecoverableReadStep(scope: TenantScope, input: { step_id: string; tenant_id: string; sessionId: string; threadId: string; userId: string }) {
  return brokerRecoverableStepQuery(scope, { ...input, stepIds: [input.step_id] })
    .select(['step.id', 'step.session_id', 'step.run_id', 'step.tool_call_id', 'step.tool_key',
      'step.result_json', 'step.result_status', 'step.input_json', 'step.normalized_input_json', 'step.created_at']).executeTakeFirst()
}

/** Ids only: never refetch large write bodies while admitting their recovery handles. */
export function getBrokerRecoverableWriteStepIds(scope: TenantScope, input: { stepIds: string[]; sessionId: string; threadId: string; userId: string }) {
  if (!input.stepIds.length) return Promise.resolve([])
  return brokerRecoverableStepQuery(scope, input)
    .where('step.tool_key', 'in', ['memory_commit', 'chat_message_create'])
    .where('step.result_status', '=', 'success')
    .select('step.id').execute()
}

export function getBrokerTranscriptRunIds(scope: TenantScope, sessionId: string, ids: readonly string[]) {
  if (!ids.length) return Promise.resolve([])
  return tenantSelect(scope, 'agent_session_run').select('id').where('session_id', '=', sessionId).where('id', 'in', ids).execute()
}
export function getBrokerTranscriptStepIds(scope: TenantScope, sessionId: string, ids: readonly string[]) {
  if (!ids.length) return Promise.resolve([])
  return tenantSelect(scope, 'agent_session_step').select('id').where('session_id', '=', sessionId).where('id', 'in', ids).execute()
}
export async function getBrokerTranscriptWriterStepPage(scope: TenantScope, input: { sessionId: string; runId: string; toolCallId: string }) {
  const query = tenantSelect(scope, 'agent_session_step').where('session_id', '=', input.sessionId)
    .where('run_id', '=', input.runId).where('tool_call_id', '=', input.toolCallId)
    .where('tool_key', '=', 'chat_message_create').where('status', '=', 'completed').where('result_status', '=', 'success')
  const page = await keysetPage({ query: query.select('id'), key: [{ column: 'id' }], size: 1 })
  const rows = page.rows.length ? await query.select(['id', 'normalized_input_json', 'result_json'])
    .where('id', 'in', page.rows.map(row => row.id)).execute() : []
  return { rows, next: page.next }
}

export function getBrokerRecoveryDeliveryMetadata(scope: TenantScope, input: { block_id: string; tenant_id: string; agent_session_run_id: string }) {
  const db = scope.trx ?? resolveTenantConnection(scope.tenantId)
  return db.selectFrom('agent_session_context_block as block').where('block.tenant_id', '=', scope.tenantId)
            .innerJoin('agent_session_run as run', 'run.session_id', 'block.session_id')
            .where('block.id', '=', input.block_id)
            .where('block.block_type', 'in', ['transcript_summary', 'context_delivery_receipt'])
            .where('run.id', '=', input.agent_session_run_id).where('run.tenant_id', '=', scope.tenantId)
            .select('block.metadata').executeTakeFirst()
}

export function getBrokerDeferredSessionRow(scope: TenantScope, input: { sessionId: string; brokerRunId: string; agentSessionRunId: string }, lock = false) {
  const db = scope.trx ?? resolveTenantConnection(scope.tenantId)
  let query = db.selectFrom('tool_broker_session as session').where('session.tenant_id', '=', scope.tenantId)
    .innerJoin('tool_broker_run as broker', join => join.onRef('broker.tool_broker_session_id', '=', 'session.id')
      .onRef('broker.tenant_id', '=', 'session.tenant_id'))
    .innerJoin('agent_session_run as agent_run', join => join.onRef('agent_run.id', '=', 'broker.agent_session_run_id')
      .onRef('agent_run.tenant_id', '=', 'session.tenant_id')
      .onRef('agent_run.session_id', '=', 'session.agent_session_id'))
    .selectAll('session').select('agent_run.started_at as deferred_agent_run_started_at')
    .where('session.id', '=', input.sessionId)
    .where('broker.id', '=', input.brokerRunId).where('agent_run.id', '=', input.agentSessionRunId)
  // Match the old UPDATE's status-gate ordering against a concurrent close. A plain MVCC
  // SELECT could see the pre-close row while that writer already owns the session lock.
  query = lock ? query.forUpdate('session') : query.forShare('session')
  return query.executeTakeFirst()
}

export function getBrokerWorkPlannerOrigin(scope: TenantScope, input: { runId: string; sessionId: string; turnId: string | null; threadId: string | null; messageId: string | null }) {
  if (input.turnId === null || input.threadId === null || input.messageId === null) return Promise.resolve(undefined)
  const db = scope.trx ?? resolveTenantConnection(scope.tenantId)
  return db
              .selectFrom('agent_session_run as origin').where('origin.tenant_id', '=', scope.tenantId)
              .innerJoin('chat_turn as turn', (join) =>
                join
                  .onRef('turn.id', '=', 'origin.chat_turn_id')
                  .onRef('turn.tenant_id', '=', 'origin.tenant_id')
              )
              .select('origin.id')

              .where('origin.id', '=', input.runId)
              .where('origin.session_id', '=', input.sessionId)
              .where('turn.id', '=', input.turnId)
              .where('turn.thread_id', '=', input.threadId)
              .where('turn.user_message_id', '=', input.messageId)
              .where('turn.agent_session_id', '=', input.sessionId)
              .executeTakeFirst()
}

export function getBrokerBackgroundProgressCorrelation(scope: TenantScope, input: { runId: string }) {
  const db = scope.trx ?? resolveTenantConnection(scope.tenantId)
  return db
        .selectFrom('evidence_research_run as evidence').where('evidence.tenant_id', '=', scope.tenantId)
        .innerJoin('workplanner_run as planner', (join) =>
          join
            .onRef('planner.id', '=', 'evidence.workplanner_run_id')
            .onRef('planner.tenant_id', '=', 'evidence.tenant_id')
        )
        .innerJoin('tool_broker_run as broker', (join) =>
          join
            .onRef('broker.id', '=', 'planner.parent_broker_run_id')
            .onRef('broker.id', '=', 'evidence.tool_broker_run_id')
            .onRef('broker.tenant_id', '=', 'evidence.tenant_id')
        )
        .innerJoin('agent_session_run as agent_run', (join) =>
          join
            .onRef('agent_run.id', '=', 'broker.agent_session_run_id')
            .onRef('agent_run.session_id', '=', 'broker.agent_session_id')
            .onRef('agent_run.tenant_id', '=', 'evidence.tenant_id')
        )
        .innerJoin('chat_turn as turn', (join) =>
          join
            .onRef('turn.id', '=', 'agent_run.chat_turn_id')
            .onRef('turn.id', '=', 'evidence.chat_turn_id')
            .onRef('turn.agent_session_id', '=', 'broker.agent_session_id')
            .onRef('turn.active_run_id', '=', 'broker.agent_session_run_id')
            .onRef('turn.tenant_id', '=', 'evidence.tenant_id')
        )
        .select([
          'broker.agent_session_id as session_id',
          'broker.agent_session_run_id as origin_run_id',
          'turn.thread_id as thread_id',
        ])
                .where('evidence.id', '=', input.runId)
        .where('evidence.execution_strategy', '=', 'workplanner_v2')
        .where('evidence.status', 'in', ['queued', 'running', 'waiting_for_user'])
        .where('evidence.final_message_id', 'is', null)
        .whereRef('evidence.thread_id', '=', 'turn.thread_id')
        .whereRef('evidence.source_message_id', '=', 'turn.user_message_id')
        .where('broker.surface', '=', 'chat')
        .where('turn.status', '=', 'background')
        .where('turn.final_message_id', 'is', null)
        .executeTakeFirst()
}

export function activateBrokerWorkPlannerDependencies(scope: TenantScope, input: { queueName: string; cutoff?: string | null }) {
  const db = scope.trx ?? resolveTenantConnection(scope.tenantId)
  const sourceCutoff = input.cutoff ? sql`AND intent.created_at > ${new Date(input.cutoff)}` : sql``
  return sql`
      UPDATE workplanner_queue_intent AS intent
      SET status = 'pending', updated_at = transaction_timestamp()
      FROM workplanner_run AS planner
      WHERE intent.tenant_id = ${scope.tenantId}
        AND intent.queue_name = ${input.queueName}
        AND intent.status = 'pending_dependency'
        AND planner.tenant_id = intent.tenant_id
        AND planner.id = intent.run_id
        AND (
          EXISTS (
            SELECT 1
            FROM tool_broker_run AS broker
            INNER JOIN agent_session_run AS agent_run
              ON agent_run.tenant_id = broker.tenant_id
             AND agent_run.id = broker.agent_session_run_id
            INNER JOIN chat_turn AS turn
              ON turn.tenant_id = broker.tenant_id
             AND turn.id = agent_run.chat_turn_id
            WHERE broker.tenant_id = planner.tenant_id
              AND broker.id = planner.parent_broker_run_id
              AND turn.status = 'background'
          )
          -- A headless child has no chat_turn_id: activate only the exact committed dependency
          -- wait and its immutable source binding. Expired-but-exact deadlines still enter this
          -- normal queue so WorkPlanner's first check can time out before any node/provider work.
          OR EXISTS (
            SELECT 1
            FROM tool_broker_run AS child_broker
            INNER JOIN agent_session_run AS child_run
              ON child_run.tenant_id = child_broker.tenant_id
             AND child_run.id = child_broker.agent_session_run_id
             AND child_run.session_id = child_broker.agent_session_id
            INNER JOIN agent_session AS child_session
              ON child_session.tenant_id = child_run.tenant_id
             AND child_session.id = child_run.session_id
            INNER JOIN agent_subprocess_dispatch AS dispatch
              ON dispatch.tenant_id = child_session.tenant_id
             AND dispatch.id::text = child_broker.execution_snapshot_json
               #>> '{child_binding,dispatch_id}'
             AND dispatch.id = child_session.source_entity_id
            INNER JOIN agent_session_wait AS dependency_wait
              ON dependency_wait.tenant_id = child_run.tenant_id
             AND dependency_wait.session_id = child_session.id
             AND dependency_wait.run_id = child_run.id
            INNER JOIN evidence_research_run AS research
              ON research.tenant_id = planner.tenant_id
             AND research.tool_broker_run_id = child_broker.id
             AND research.workplanner_run_id = planner.id
            INNER JOIN agent_session_run AS parent_run
              ON parent_run.tenant_id = dispatch.tenant_id
             AND parent_run.session_id = dispatch.parent_session_id
             AND parent_run.id = dispatch.parent_run_id
            INNER JOIN agent_session AS parent_session
              ON parent_session.tenant_id = parent_run.tenant_id
             AND parent_session.id = parent_run.session_id
            INNER JOIN chat_turn AS source_turn
              ON source_turn.tenant_id = parent_run.tenant_id
             AND source_turn.id::text = child_broker.execution_snapshot_json
               #>> '{child_binding,source_chat_turn_id}'
             AND source_turn.id = parent_run.chat_turn_id
            WHERE child_broker.tenant_id = planner.tenant_id
              AND child_broker.id = planner.parent_broker_run_id
              AND child_broker.surface = 'chat'
              AND child_broker.capability_id = 'workspace.evidence-research'
              AND child_broker.capability_version = '2.0.0'
              AND child_broker.adapter_key = 'sara.workplanner.evidence-research'
              AND child_broker.agent_session_id = child_session.id
              AND child_broker.agent_session_run_id = child_run.id
              AND child_broker.execution_snapshot_json->'child_binding'->>'schema'
                = 'sara.evidence-research.child-binding.v1'
              AND child_broker.execution_snapshot_json->'child_binding'->>'tenant_id'
                = planner.tenant_id::text
              AND child_broker.execution_snapshot_json->'child_binding'->>'agent_id'
                = dispatch.owner_employee_id::text
              AND child_broker.execution_snapshot_json->'child_binding'->>'child_session_id'
                = child_session.id::text
              AND child_broker.execution_snapshot_json->'child_binding'->>'child_run_id'
                = child_run.id::text
              AND child_broker.execution_snapshot_json->'child_binding'->>'parent_session_id'
                = dispatch.parent_session_id::text
              AND child_broker.execution_snapshot_json->'child_binding'->>'parent_run_id'
                = dispatch.parent_run_id::text
              AND child_broker.execution_snapshot_json->'child_binding'->>'requested_by_user_id'
                = COALESCE(child_broker.requested_by::text, '')
              AND child_broker.execution_snapshot_json->'child_binding'->>'capability_graph_snapshot_id'
                = child_broker.capability_graph_snapshot_id::text
              AND child_broker.execution_snapshot_json->'child_binding'->>'capability_id'
                = child_broker.capability_id
              AND child_broker.execution_snapshot_json->'child_binding'->>'capability_version'
                = child_broker.capability_version
              AND child_broker.execution_snapshot_json->'child_binding'->'budget_reserved'
                = dispatch.budget_reserved_json
              AND child_broker.execution_snapshot_json->'child_binding'->'data_scopes'
                = dispatch.write_scope_json->'data_scopes'
              AND CASE
                WHEN child_broker.execution_snapshot_json->'child_binding'->>'deadline_at'
                  IS NOT NULL
                THEN to_char(dispatch.deadline_at AT TIME ZONE 'UTC',
                  'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') =
                  child_broker.execution_snapshot_json->'child_binding'->>'deadline_at'
                ELSE FALSE
              END
              AND dispatch.child_session_id = child_session.id
              AND dispatch.owner_employee_id = child_session.agent_id
              AND (dispatch.allowed_tools_json @> '["evidence_research_start"]'::jsonb
                OR dispatch.allowed_tools_json @> jsonb_build_array(${LEGACY_TOOL_NAMES_BY_CANONICAL.evidence_research_start}::text))
              AND NOT (dispatch.denied_tools_json @> '["evidence_research_start"]'::jsonb
                OR dispatch.denied_tools_json @> jsonb_build_array(${LEGACY_TOOL_NAMES_BY_CANONICAL.evidence_research_start}::text))
              AND dispatch.context_refs_json @> jsonb_build_array(jsonb_build_object(
                'ref_type', 'capability',
                'ref_id', 'workspace.evidence-research',
                'version_ref', '2.0.0'
              ))
              AND dispatch.context_refs_json @> jsonb_build_array(jsonb_build_object(
                'ref_type', 'source_chat_turn',
                'ref_id', source_turn.id::text
              ))
              AND dispatch.context_refs_json @> jsonb_build_array(jsonb_build_object(
                'ref_type', 'capability_graph_snapshot',
                'ref_id', child_broker.capability_graph_snapshot_id::text
              ))
              AND child_run.finished_at IS NOT NULL
              AND child_run.chat_turn_id IS NULL
              AND child_run.stop_reason = 'wait_for_dependency'
              AND child_run.decision_state_after = 'waiting_for_dependency'
              AND child_session.source_entity_type = 'agent_subprocess_dispatch'
              AND child_session.source_entity_id = dispatch.id
              AND child_session.active_run_id = child_run.id
              AND child_session.status = 'yielding'
              AND child_session.decision_state = 'waiting_for_dependency'
              AND child_session.awaiting_input IS TRUE
              AND child_session.lock_status = 'yielding'
              AND child_session.next_recheck_at IS NULL
              AND child_session.last_forced_yield_reason = 'workplanner_dependency'
              AND dependency_wait.kind = 'dependency'
              AND dependency_wait.status = 'open'
              AND dependency_wait.resolved_at IS NULL
              AND dependency_wait.resolution_json IS NULL
              AND dependency_wait.deadline_at IS NULL
              AND dependency_wait.expected_session_version = child_session.session_version
              AND dependency_wait.payload_json->>'reason' = 'workplanner_dependency'
              AND dependency_wait.payload_json->'workplanner_dependency'->>'schema'
                = 'sara.agent-session-wait.workplanner-dependency.v1'
              AND dependency_wait.payload_json->'workplanner_dependency'->>'workplanner_run_id'
                = planner.id::text
              AND dependency_wait.payload_json->'workplanner_dependency'->>'broker_run_id'
                = child_broker.id::text
              AND dependency_wait.payload_json->'workplanner_dependency'->>'evidence_research_run_id'
                = research.id::text
              AND dependency_wait.payload_json->'workplanner_dependency'->>'dispatch_id'
                = dispatch.id::text
              AND dependency_wait.payload_json->'workplanner_dependency'->>'child_session_id'
                = child_session.id::text
              AND dependency_wait.payload_json->'workplanner_dependency'->>'child_run_id'
                = child_run.id::text
              AND research.execution_strategy = 'workplanner_v2'
              AND research.chat_turn_id = source_turn.id
              AND research.thread_id = source_turn.thread_id
              AND research.source_message_id = source_turn.user_message_id
              AND research.user_id IS NOT DISTINCT FROM source_turn.requested_by_user_id
              AND planner.parent_broker_run_id = child_broker.id
              AND planner.requested_by IS NOT DISTINCT FROM child_broker.requested_by
              AND planner.capability_id = child_broker.capability_id
              AND planner.capability_version = child_broker.capability_version
              AND planner.status NOT IN ('cancel_requested', 'cancelled', 'partial', 'completed', 'failed', 'timed_out')
              AND planner.cancel_requested_at IS NULL
              AND child_broker.status NOT IN ('cancel_requested', 'cancelled', 'partial', 'completed', 'failed', 'timed_out')
              AND child_broker.cancel_requested_at IS NULL
              AND source_turn.status <> 'cancelled'
              AND source_turn.cancel_requested_at IS NULL
              AND source_turn.agent_session_id = parent_session.id
              AND source_turn.agent_id = dispatch.owner_employee_id
              AND source_turn.requested_by_user_id IS NOT DISTINCT FROM child_broker.requested_by
              AND parent_session.session_type = 'chat'
              AND parent_session.source_entity_type = 'chat_thread'
              AND parent_session.source_entity_id = source_turn.thread_id
              AND parent_session.agent_id = dispatch.owner_employee_id
              AND research.status <> 'cancelled'
              AND research.cancelled_at IS NULL
              AND intent.intent_key = 'initial'
              AND intent.trigger = 'start'
              AND intent.user_id IS NOT DISTINCT FROM planner.requested_by
              AND NOT EXISTS (
                SELECT 1
                FROM agent_subprocess_result AS terminal_result
                WHERE terminal_result.tenant_id = dispatch.tenant_id
                  AND terminal_result.subprocess_id = dispatch.id
              )
              AND EXISTS (
                SELECT 1
                FROM workplanner_node AS node
                WHERE node.tenant_id = planner.tenant_id
                  AND node.run_id = planner.id
              )
              AND NOT EXISTS (
                SELECT 1
                FROM workplanner_node AS node
                WHERE node.tenant_id = planner.tenant_id
                  AND node.run_id = planner.id
                  AND node.input_json->'child_binding' IS DISTINCT FROM
                    child_broker.execution_snapshot_json->'child_binding'
              )
              AND CASE
                WHEN jsonb_typeof(planner.plan_json->'nodes') = 'array'
                  THEN jsonb_array_length(planner.plan_json->'nodes') > 0
                ELSE FALSE
              END
              AND NOT EXISTS (
                SELECT 1
                FROM jsonb_array_elements(CASE
                  WHEN jsonb_typeof(planner.plan_json->'nodes') = 'array'
                    THEN planner.plan_json->'nodes'
                  ELSE '[]'::jsonb
                END) AS plan_node(value)
                WHERE plan_node.value #> '{input,child_binding}' IS DISTINCT FROM
                  child_broker.execution_snapshot_json->'child_binding'
              )
          )
        )
        ${sourceCutoff}
    `.execute(db)
}

interface BrokerStagedRecoveryInput {
  recoveryScope: 'dev' | 'demo' | 'production' | 'production_or_legacy'
  capabilityId: string
  adapterKey: string
  cutoff?: string | null
}

function brokerStagedRecoveryQuery(scope: TenantScope, input: BrokerStagedRecoveryInput) {
  const db = scope.trx ?? resolveTenantConnection(scope.tenantId)
  let recoveryQuery = db
      .selectFrom('tool_broker_run as broker').where('broker.tenant_id', '=', scope.tenantId)
      .innerJoin('agent_session_run as agent_run', (join) =>
        join
          .onRef('agent_run.tenant_id', '=', 'broker.tenant_id')
          .onRef('agent_run.id', '=', 'broker.agent_session_run_id')
      )
      .innerJoin('agent_session as child_session', (join) =>
        join
          .onRef('child_session.tenant_id', '=', 'agent_run.tenant_id')
          .onRef('child_session.id', '=', 'agent_run.session_id')
      )
      .leftJoin('agent_subprocess_dispatch as dispatch', (join) =>
        join.on(
          sql<boolean>`dispatch.tenant_id = child_session.tenant_id
            AND child_session.source_entity_type = 'agent_subprocess_dispatch'
            AND dispatch.id = child_session.source_entity_id`
        )
      )
      .crossJoinLateral((eb) =>
        eb.selectFrom('chat_turn as t')
          .select(['t.id', 't.thread_id', 't.user_message_id', 't.ingress_environment'])
          .whereRef('t.tenant_id', '=', 'broker.tenant_id')
          // Evaluate the computed key outside the RLS-protected turn scan so its
          // UUID equality can use the existing tenant/id index.
          .where('t.id', '=', sql<string>`(SELECT CASE
            WHEN COALESCE(
              broker.execution_snapshot_json #>> '{child_binding,source_chat_turn_id}',
              agent_run.chat_turn_id::text
            ) ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
            THEN COALESCE(
              broker.execution_snapshot_json #>> '{child_binding,source_chat_turn_id}',
              agent_run.chat_turn_id::text
            )::uuid END OFFSET 0)`)
          // The primary key yields at most one row; LIMIT keeps the lookup lateral.
          .limit(1)
          .as('turn')
      )
      .leftJoin('evidence_research_run as projection', (join) =>
        join
          .onRef('projection.tenant_id', '=', 'broker.tenant_id')
          .onRef('projection.tool_broker_run_id', '=', 'broker.id')
      )

            .where('broker.capability_id', '=', input.capabilityId)
      .where('broker.adapter_key', '=', input.adapterKey)
      .where('broker.id', 'not in', (eb) =>
        eb.selectFrom('evidence_research_run as done')
          .select('done.tool_broker_run_id')
          .where('done.tenant_id', '=', scope.tenantId)
          .where('done.tool_broker_run_id', 'is not', null)
          .where('done.workplanner_run_id', 'is not', null)
      )
      .where((expression) =>
        expression.or([
          expression('projection.id', 'is', null),
          expression('projection.workplanner_run_id', 'is', null),
        ])
      )
    recoveryQuery =
      input.recoveryScope === 'production_or_legacy'
        ? recoveryQuery.where((expression) =>
            expression.or([
              expression('turn.ingress_environment', '=', 'production'),
              expression('turn.ingress_environment', 'is', null),
            ])
          )
        : recoveryQuery.where('turn.ingress_environment', '=', input.recoveryScope)
    const cutoff = input.cutoff
    if (cutoff) {
      recoveryQuery = recoveryQuery.where('broker.created_at', '>', new Date(cutoff))
    }
  return recoveryQuery
}

export async function listBrokerStagedRecoveryPage(scope: TenantScope, input: BrokerStagedRecoveryInput, page: AgentSessionPageInput = {}) {
  const db = scope.trx ?? resolveTenantConnection(scope.tenantId)
  const query = brokerStagedRecoveryQuery(scope, input)
  const ids = await keysetPage({ query: db.selectFrom(query.select(['broker.id', 'broker.created_at']).as('recovery_ids')).select(['id', 'created_at']), key: ['created_at', 'id'], after: page.after, size: page.size })
  if (!ids.rows.length) return { rows: [], next: ids.next }
  const rows = await query
      .select([
        'broker.id as broker_id',
        'broker.requested_by',
        'broker.agent_session_id',
        'broker.agent_session_run_id',
        'broker.execution_snapshot_json',
        'broker.intent_json',
        'broker.plan_json',
        'broker.created_at',
        'agent_run.id as current_agent_run_id',
        'agent_run.session_id as current_agent_session_id',
        'child_session.agent_id as child_agent_id',
        'child_session.source_entity_type as child_source_entity_type',
        'child_session.source_entity_id as child_source_entity_id',
        'child_session.active_run_id as child_active_run_id',
        'dispatch.id as dispatch_id',
        'dispatch.tenant_id as dispatch_tenant_id',
        'dispatch.owner_employee_id as dispatch_owner_employee_id',
        'dispatch.parent_session_id as dispatch_parent_session_id',
        'dispatch.parent_run_id as dispatch_parent_run_id',
        'dispatch.child_session_id as dispatch_child_session_id',
        'dispatch.context_refs_json as dispatch_context_refs_json',
        'dispatch.allowed_tools_json as dispatch_allowed_tools_json',
        'dispatch.denied_tools_json as dispatch_denied_tools_json',
        'dispatch.write_scope_json as dispatch_write_scope_json',
        'dispatch.budget_reserved_json as dispatch_budget_reserved_json',
        'dispatch.deadline_at as dispatch_deadline_at',
        'turn.id as chat_turn_id',
        'turn.thread_id',
        'turn.user_message_id',
        'turn.ingress_environment',
        'projection.id as projection_id',
        'projection.workplanner_run_id',
      ])
    .where('broker.id', 'in', ids.rows.map(row => row.id)).orderBy('broker.created_at', 'asc').orderBy('broker.id', 'asc').execute()
  const hydratedIds = new Set(rows.map(row => row.broker_id))
  if (ids.rows.some(row => !hydratedIds.has(row.id))) throw new Error('A staged Broker recovery candidate disappeared during detail hydration')
  return { rows, next: ids.next }
}

export interface WorkspaceArtifactCreationRequest {
  recording_name: string | null
  recording_asset_ref: string | null
  origin_chat_title: string | null
  created_at: string
  shortened_before_split: boolean | null
  requested_content_slide_count: number | null
  focus: string | null
}

export interface WorkspaceArtifactBoundRevision {
  artifact_id: string; test_marker_reason: string | null; asset_version_id: string; revision_ref: string; revision_number: string; title: string
  type: import('../../artifacts/types').ArtifactType; format: string; source_manifest: unknown; source_sha256: string
  pdf_available: boolean; slide_count: number; source_slide_count: number | null; origin_chat_title: string | null
  origin_chat_ref: string | null; created_at: Date | string; creation_requests: WorkspaceArtifactCreationRequest[]
}

export function getWorkspaceArtifactVersionBindings(scope: TenantScope, input: { userId: string; versionIds: readonly string[]; sourceVersionIds: readonly string[] }) {
  const db = scope.trx ?? resolveTenantConnection(scope.tenantId)
  const bindingsQuery = sql<WorkspaceArtifactBoundRevision>`
      WITH selected_bindings AS MATERIALIZED (
        SELECT DISTINCT revision.id::text AS revision_ref, instance.public_id AS artifact_ref
        FROM public.artifact_output output
        JOIN public.asset_versions version ON version.id = output.asset_version_id AND version.deleted_at IS NULL
        JOIN public.assets asset ON asset.id = version.asset_id
        JOIN public.artifact_revision revision ON revision.id = output.revision_id AND revision.tenant_id = output.tenant_id
        JOIN public.artifact_instance instance ON instance.id = revision.artifact_id AND instance.tenant_id = revision.tenant_id
        WHERE output.tenant_id = ${scope.tenantId}::uuid
          AND output.asset_version_id = ANY(${input.versionIds}::uuid[])
          AND output.role = 'primary' AND output.state = 'ready'
          AND asset.tenant_id = ${scope.tenantId}::uuid AND asset.owner_id = ${input.userId}::uuid
          AND asset.deleted_at IS NULL AND asset.status <> 'deleted' AND asset.no_ai_usage = false
          AND version.version_number = asset.current_version
          AND instance.owner_user_id = ${input.userId}::uuid AND instance.deleted_at IS NULL
      ), owner_creation_jobs AS MATERIALIZED (
        -- Project the relevant state once per owner job. Large error/trace/transcript records
        -- never enter this carrier, and creation lookup is no longer repeated per output version.
        SELECT job.id, job.created_at, job.tenant_id,
          state.artifact->>'artifact_ref' AS artifact_ref,
          state.artifact->>'revision_ref' AS revision_ref,
          state.recording->>'name' AS recording_name,
          CASE WHEN job.entity_type = 'asset'
            AND COALESCE(state.input #>> '{source,kind}', 'audio') = 'audio'
            THEN 'asset:' || COALESCE(state.input #>> '{source,asset_id}', job.entity_id)
            ELSE NULL END AS recording_asset_ref,
          CASE WHEN state.origin->>'conversation_id' ~*
            '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
            THEN (state.origin->>'conversation_id')::uuid ELSE NULL END AS origin_chat_id,
          CASE WHEN jsonb_typeof(state.effective->'shorten_before_split') = 'boolean'
            THEN state.effective->'shorten_before_split' ELSE NULL END AS shortened_before_split,
          CASE WHEN jsonb_typeof(state.input->'requested_content_slide_count') = 'number'
            THEN state.input->'requested_content_slide_count' ELSE NULL END AS requested_content_slide_count,
          state.input->>'focus' AS focus
        FROM public.ai_knowledge_job job
        CROSS JOIN LATERAL jsonb_to_record(CASE WHEN jsonb_typeof(job.metadata_json) = 'object'
          THEN job.metadata_json ELSE '{}'::jsonb END)
          AS state(artifact jsonb, input jsonb, recording jsonb, effective jsonb, origin jsonb)
        WHERE job.tenant_id = ${scope.tenantId}::uuid AND job.user_id = ${input.userId}::uuid
          AND job.job_type = 'audio_presentation'
      ), creation_requests AS MATERIALIZED (
        SELECT job.artifact_ref, job.revision_ref,
          jsonb_agg(jsonb_build_object(
            'recording_name', job.recording_name,
            'recording_asset_ref', job.recording_asset_ref,
            'origin_chat_title', job_chat.title,
            'created_at', job.created_at,
            'shortened_before_split', job.shortened_before_split,
            'requested_content_slide_count', job.requested_content_slide_count,
            'focus', job.focus
          ) ORDER BY job.created_at, job.id) AS creation_requests
        FROM owner_creation_jobs job
        JOIN selected_bindings selected
          ON selected.artifact_ref = job.artifact_ref AND selected.revision_ref = job.revision_ref
        LEFT JOIN public.chat_threads job_chat ON job_chat.id = job.origin_chat_id
          AND job_chat.tenant_id = job.tenant_id
          AND (job_chat.owner_user_id = ${input.userId}::uuid OR job_chat.visibility = 'tenant')
        GROUP BY job.artifact_ref, job.revision_ref
      )
      SELECT instance.id AS artifact_id, marker.reason AS test_marker_reason, output.asset_version_id, revision.id AS revision_ref, revision.revision_number::text,
        instance.title, instance.artifact_type AS type, output.format,
        ${input.sourceVersionIds.length ? sql`CASE WHEN output.asset_version_id = ANY(${input.sourceVersionIds}::uuid[])
          THEN revision.source_manifest ELSE NULL::jsonb END` : sql`NULL::jsonb`} AS source_manifest,
        CASE WHEN instance.artifact_type = 'presentation' THEN
          CASE WHEN jsonb_typeof(revision.source_manifest #> '{spec,slides}') = 'array'
            THEN jsonb_array_length(revision.source_manifest #> '{spec,slides}')
            WHEN jsonb_typeof(revision.source_manifest->'slides') = 'array'
            THEN jsonb_array_length(revision.source_manifest->'slides') ELSE NULL END
          ELSE NULL END AS source_slide_count,
        revision.source_sha256, revision.created_at,
        origin_thread.title AS origin_chat_title, COALESCE(creation.creation_requests, '[]'::jsonb) AS creation_requests,
        CASE WHEN origin_thread.id IS NULL THEN NULL ELSE 'chat_thread:' || origin_thread.id::text END AS origin_chat_ref,
        EXISTS (SELECT 1 FROM public.artifact_output pdf
          JOIN public.asset_versions pdf_version ON pdf_version.id = pdf.asset_version_id AND pdf_version.deleted_at IS NULL
          JOIN public.assets pdf_asset ON pdf_asset.id = pdf_version.asset_id
          WHERE pdf.tenant_id = output.tenant_id AND pdf.revision_id = revision.id
            AND pdf.role = 'primary' AND pdf.format = 'pdf' AND pdf.state = 'ready'
            AND pdf_asset.tenant_id = output.tenant_id AND pdf_asset.owner_id = ${input.userId}::uuid
            AND pdf_asset.deleted_at IS NULL AND pdf_asset.status <> 'deleted' AND pdf_asset.no_ai_usage = false) AS pdf_available,
        (SELECT count(*)::int FROM public.artifact_output slide
          JOIN public.asset_versions slide_version ON slide_version.id = slide.asset_version_id AND slide_version.deleted_at IS NULL
          JOIN public.assets slide_asset ON slide_asset.id = slide_version.asset_id
          WHERE slide.tenant_id = output.tenant_id AND slide.revision_id = revision.id
            AND slide.role LIKE 'slide-page-%' AND slide.state = 'ready'
            AND slide_asset.tenant_id = output.tenant_id AND slide_asset.owner_id = ${input.userId}::uuid
            AND slide_asset.deleted_at IS NULL AND slide_asset.status <> 'deleted' AND slide_asset.no_ai_usage = false) AS slide_count
      FROM public.artifact_output output
      JOIN public.asset_versions version ON version.id = output.asset_version_id AND version.deleted_at IS NULL
      JOIN public.assets asset ON asset.id = version.asset_id
      JOIN public.artifact_revision revision ON revision.id = output.revision_id AND revision.tenant_id = output.tenant_id
      JOIN public.artifact_instance instance ON instance.id = revision.artifact_id AND instance.tenant_id = revision.tenant_id
      LEFT JOIN public.test_object_marker marker ON marker.tenant_id=instance.tenant_id
        AND marker.object_ref='artifact:' || instance.id::text
      LEFT JOIN public.agent_session session ON session.id = revision.causative_session_id
        AND session.tenant_id = revision.tenant_id AND session.source_entity_type = 'chat_thread'
      LEFT JOIN public.chat_threads origin_thread ON origin_thread.id = session.source_entity_id
        AND origin_thread.tenant_id = revision.tenant_id
        AND (origin_thread.owner_user_id = ${input.userId}::uuid OR origin_thread.visibility = 'tenant')
      LEFT JOIN creation_requests creation
        ON creation.artifact_ref = instance.public_id AND creation.revision_ref = revision.id::text
      WHERE output.tenant_id = ${scope.tenantId}::uuid
        AND output.asset_version_id = ANY(${input.versionIds}::uuid[])
        AND output.role = 'primary' AND output.state = 'ready'
        AND asset.tenant_id = ${scope.tenantId}::uuid AND asset.owner_id = ${input.userId}::uuid
        AND asset.deleted_at IS NULL AND asset.status <> 'deleted' AND asset.no_ai_usage = false
        AND version.version_number = asset.current_version
        AND instance.owner_user_id = ${input.userId}::uuid AND instance.deleted_at IS NULL
      ORDER BY revision.revision_number, output.format
    `
  return executeReadOnlyDatabaseQuery(db, bindingsQuery.compile(db))
}

export function insertAuthorizedArgumentRepairLog(scope: TenantScope, input: {
 id: string; runId: string; stepId?: string | null; toolCallId?: string | null; toolName: string; operation: string | null;
 stage: 'A'|'B'|'C'; fieldPaths: string[]; before: unknown; after: unknown; reason: string; confidence?: number | null;
 durationMs: number; outcome: 'pending'|'executed_ok'|'rejected'|'to_model'; errorCode?: string | null; correctiveAction: string | null
}) {
 const db = scope.trx ?? resolveTenantConnection(scope.tenantId)
 return sql<{ id: string }>`insert into public.tool_argument_repair_log
        (id, tenant_id, run_id, step_id, tool_call_id, model, tool, operation, stage, field_paths,
         before_json, after_json, reason, confidence, duration_ms, outcome, result_error_code, corrective_action)
        select ${input.id}::uuid, ${scope.tenantId}::uuid, r.id, ${input.stepId ?? null}::uuid,
          ${input.toolCallId ?? null}, r.model_id, ${input.toolName},
          ${input.operation},
          ${input.stage}, ${JSON.stringify(input.fieldPaths)}::jsonb,
          ${JSON.stringify(input.before)}::jsonb, ${JSON.stringify(input.after)}::jsonb, ${input.reason},
          ${input.confidence ?? null}, ${Math.max(0, Math.round(input.durationMs))}, ${input.outcome},
          ${input.errorCode ?? null}, ${input.correctiveAction == null ? null : input.correctiveAction}
        from public.agent_session_run r where r.tenant_id = ${scope.tenantId}::uuid and r.id = ${input.runId}::uuid returning id`.execute(db)
}

import { CHAT_ATOMIC_UNIT_MATERIALIZATION_PROFILE_ID, CHAT_ATOMIC_UNIT_PROCESSING_REVISION } from '../../services/chat/ChatAtomicUnitMaterializationContract'

export function getChatSourceRun(scope: TenantScope, runId: string, sessionId?: string, turnId?: string) {
  let query = tenantSelect(scope, 'agent_session_run').select(agentSessionRunColumns.detail).where('id', '=', runId)
  if (sessionId) query = query.where('session_id', '=', sessionId)
  if (turnId) query = query.where('chat_turn_id', '=', turnId)
  return query.executeTakeFirst()
}
export function lockMemoryPassJournalRun(scope: TenantScope, runId: string, mode: 'share' | 'update') {
  const query = tenantSelect(scope, 'agent_session_run').select(agentSessionRunColumns.detail).where('id', '=', runId)
  return (mode === 'share' ? query.forShare() : query.forNoKeyUpdate()).executeTakeFirstOrThrow()
}
export function updateCurrentChatSession(scope: TenantScope, sessionId: string, runId: string,
  patch: Updateable<Database['agent_session']>) {
  return tenantUpdate(scope, 'agent_session').set(patch).where('id', '=', sessionId)
    .where('active_run_id', '=', runId).returning('id').executeTakeFirst()
}
export function resetTerminalChatSession(scope: TenantScope, session: {id: string; status: string | null; active_run_id?: string | null},
  patch: Updateable<Database['agent_session']>) {
  return tenantUpdate(scope, 'agent_session').set(patch).where('id', '=', session.id)
    .where('status', session.status === null ? 'is' : '=', session.status)
    .where('active_run_id', session.active_run_id ? '=' : 'is', session.active_run_id ?? null)
    .returning(agentSessionColumns.detail).executeTakeFirst()
}
export function getMemoryWithdrawalStep(scope: TenantScope, runId: string) {
  return tenantSelect(scope, 'agent_session_step').select('id').where('run_id', '=', runId)
    .where('tool_key', '=', 'knowledge_retract').executeTakeFirst()
}
/** The only tools whose use leaves a run free of text somebody else wrote: they hand nothing to the model but their own
 * receipt. Everything else counts, a new tool too: a page, a mail or a connector can carry instructions. */
export const TOOLS_WITHOUT_FOREIGN_CONTENT: readonly string[] = ['knowledge_remember', 'knowledge_correct', 'knowledge_retract']

export function getMemoryForeignReadStep(scope: TenantScope, runId: string) {
  return tenantSelect(scope, 'agent_session_step').select('id').where('run_id', '=', runId)
    .where('tool_key', 'not in', [...TOOLS_WITHOUT_FOREIGN_CONTENT]).executeTakeFirst()
}


export async function listMemoryCommitStepsPage(scope: TenantScope, runId: string, page: AgentSessionPageInput = {}) {
  const query = tenantSelect(scope, 'agent_session_step').select(['id', 'step_index']).where('run_id', '=', runId).where('tool_key', '=', 'memory_commit')
  const admitted = await keysetPage({query, key: ['step_index', 'id'], after: page.after, size: page.size})
  if (!admitted.rows.length) return {rows: [], next: admitted.next}
  const rows = await tenantSelect(scope, 'agent_session_step').select(agentSessionStepColumns.detail)
    .where('id', 'in', admitted.rows.map(row => row.id)).execute()
  const byId = new Map(rows.map(row => [row.id, row]))
  return {rows: admitted.rows.map(row => {const detail = byId.get(row.id); if (!detail) throw new Error('AGENT_STEP_PAGE_DETAIL_MISSING'); return detail}), next: admitted.next}
}

export async function listStoppedChatStepsPage(scope: TenantScope, runId: string, page: AgentSessionPageInput = {}) {
  const query = tenantSelect(scope, 'agent_session_step').select(['id', 'step_index']).where('run_id', '=', runId)
  const admitted = await keysetPage({query, key: ['step_index', 'id'], after: page.after, size: page.size})
  if (!admitted.rows.length) return {rows: [], next: admitted.next}
  const rows = await tenantSelect(scope, 'agent_session_step').select(agentSessionStepColumns.detail)
    .where('id', 'in', admitted.rows.map(row => row.id)).execute()
  const byId = new Map(rows.map(row => [row.id, row]))
  return {rows: admitted.rows.map(row => {const detail = byId.get(row.id); if (!detail) throw new Error('AGENT_STEP_PAGE_DETAIL_MISSING'); return detail}), next: admitted.next}
}

export function recordRecoveredChatReplySourceOmissions(scope: TenantScope, input: {
  sessionId: string; runId: string; stepId: string; messageId: string
  omissions: ReadonlyArray<{ family: string; reason: string; receipt_key?: string }>
}) {
  return tenantUpdate(scope, 'agent_session_step')
    .set({ result_json: sql`COALESCE(result_json, '{}'::jsonb) ||
      jsonb_build_object('message_id', ${input.messageId}::text, 'source_omissions', ${JSON.stringify(input.omissions)}::jsonb)` })
    .where('session_id', '=', input.sessionId).where('run_id', '=', input.runId)
    .where('id', '=', input.stepId).where('tool_key', '=', 'chat_message_create')
    .where(sql<boolean>`((result_json ->> 'message_id') IS NULL OR result_json ->> 'message_id' = ${input.messageId})`)
    .executeTakeFirst()
}

export async function listPinnedFinalDraftStepsPage(scope: TenantScope, runId: string, page: AgentSessionPageInput = {}) {
  const query = tenantSelect(scope, 'agent_session_step').select(['id', 'step_index']).where('run_id', '=', runId).where('tool_key', '=', 'chat_message_create').where(sql<boolean>`checkpoint_json ? 'chat_final_draft'`)
  const admitted = await keysetPage({query, key: [{column:'step_index',direction:'desc'}, {column:'id',direction:'desc'}], after: page.after, size: page.size})
  if (!admitted.rows.length) return {rows: [], next: admitted.next}
  const rows = await tenantSelect(scope, 'agent_session_step').select(agentSessionStepColumns.detail)
    .where('id', 'in', admitted.rows.map(row => row.id)).execute()
  const byId = new Map(rows.map(row => [row.id, row]))
  return {rows: admitted.rows.map(row => {const detail = byId.get(row.id); if (!detail) throw new Error('AGENT_STEP_PAGE_DETAIL_MISSING'); return detail}), next: admitted.next}
}

export async function listCorrectionStepsPage(scope: TenantScope, runId: string, page: AgentSessionPageInput = {}) {
  const query = tenantSelect(scope, 'agent_session_step').select(['id', 'step_index']).where('run_id', '=', runId)
  const admitted = await keysetPage({query, key: ['step_index', 'id'], after: page.after, size: page.size})
  if (!admitted.rows.length) return {rows: [], next: admitted.next}
  const rows = await tenantSelect(scope, 'agent_session_step').select(agentSessionStepColumns.detail)
    .where('id', 'in', admitted.rows.map(row => row.id)).forUpdate().execute()
  const byId = new Map(rows.map(row => [row.id, row]))
  return {rows: admitted.rows.map(row => {const detail = byId.get(row.id); if (!detail) throw new Error('AGENT_STEP_PAGE_DETAIL_MISSING'); return detail}), next: admitted.next}
}

export function lockKnowledgeSourceRun(scope: TenantScope, input: {runId: string; sessionId: string}) {
  const db = scope.trx ?? resolveTenantConnection(scope.tenantId)
  return db.selectFrom('agent_session_run as run')
    .innerJoin('agent_session as session', join => join.onRef('session.id', '=', 'run.session_id')
      .onRef('session.tenant_id', '=', 'run.tenant_id'))
    .select(['run.id', 'run.finished_at', 'run.lease_owner', 'run.lease_generation', 'run.lease_expires_at',
      'run.chat_turn_id', 'session.agent_id', 'session.active_run_id', 'session.session_type',
      'session.source_entity_type', 'session.source_entity_id'])
    .where('run.tenant_id', '=', scope.tenantId).where('run.id', '=', input.runId)
    .where('run.session_id', '=', input.sessionId).forNoKeyUpdate('run').executeTakeFirst()
}


export function getKnowledgeWriterStep(scope: TenantScope, input: {sessionId: string; runId: string; stepId: string}) {
  const db = scope.trx ?? resolveTenantConnection(scope.tenantId)
  return db.selectFrom('agent_session_step').select('id')
    .where('tenant_id', '=', scope.tenantId).where('session_id', '=', input.sessionId)
    .where('run_id', '=', input.runId).where('id', '=', input.stepId).executeTakeFirst()
}


export function lockKnowledgeRunLease(scope: TenantScope, input: {runId: string; sessionId: string; leaseOwner: string; leaseGeneration: number}) {
  const db = scope.trx ?? resolveTenantConnection(scope.tenantId)
  return sql<{ id: string }>`SELECT run.id FROM agent_session_run run
    JOIN agent_session session ON session.id=run.session_id AND session.tenant_id=run.tenant_id
    WHERE run.tenant_id=${scope.tenantId}::uuid AND run.id=${input.runId}::uuid
      AND session.id=${input.sessionId}::uuid AND session.active_run_id=run.id
      AND run.finished_at IS NULL AND run.lease_owner=${input.leaseOwner}
      AND run.lease_generation=${input.leaseGeneration} AND run.lease_expires_at>clock_timestamp()
    FOR NO KEY UPDATE OF run`.execute(db)
}


export function getPresentationSourceBinding(scope: TenantScope, input: {runId: string; sessionId: string; threadId: string}) {
  const db = scope.trx ?? resolveTenantConnection(scope.tenantId)
  return db.selectFrom('agent_session_run as run')
    .innerJoin('agent_session as session', (join) => join
      .onRef('session.id', '=', 'run.session_id').onRef('session.tenant_id', '=', 'run.tenant_id'))
    .innerJoin('chat_turn as turn', (join) => join
      .onRef('turn.id', '=', 'run.chat_turn_id').onRef('turn.tenant_id', '=', 'run.tenant_id'))
    .innerJoin('chat_threads as thread', (join) => join
      .onRef('thread.id', '=', 'session.source_entity_id').onRef('thread.tenant_id', '=', 'session.tenant_id'))
    .select(['session.id', 'session.status', 'session.session_type', 'session.source_entity_type',
      'session.active_run_id', 'session.agent_id', 'turn.agent_id as turn_agent_id',
      'turn.requested_by_user_id', 'turn.agent_session_id', 'turn.thread_id',
      'turn.status as turn_status', 'turn.cancel_requested_at', 'thread.owner_user_id', 'thread.visibility'])
    .where('run.tenant_id', '=', scope.tenantId).where('run.id', '=', input.runId)
    .where('run.session_id', '=', input.sessionId).where('thread.id', '=', input.threadId)
    .executeTakeFirst()
}


export function getPresentationActiveRunActor(scope: TenantScope, runId: string, sessionId: string) {
  const db = scope.trx ?? resolveTenantConnection(scope.tenantId)
  return db.selectFrom('agent_session_run as active_run')
      .leftJoin('chat_turn as active_turn', (join) => join
        .onRef('active_turn.id', '=', 'active_run.chat_turn_id')
        .onRef('active_turn.tenant_id', '=', 'active_run.tenant_id'))
      .select(['active_run.finished_at', 'active_turn.requested_by_user_id'])
      .where('active_run.tenant_id', '=', scope.tenantId).where('active_run.id', '=', runId)
      .where('active_run.session_id', '=', sessionId).executeTakeFirst()
}


export function lockPresentationWakeSession(scope: TenantScope, sessionId: string) {
  const db = scope.trx ?? resolveTenantConnection(scope.tenantId)
  return db.selectFrom('agent_session')
      .select(['id', 'status', 'next_recheck_at', 'lock_status', 'active_run_id'])
      .where('tenant_id', '=', scope.tenantId).where('id', '=', sessionId)
      .forNoKeyUpdate().executeTakeFirst()
}


export function retainPresentationSessionWake(scope: TenantScope, sessionId: string, patch: Updateable<Database['agent_session']>) {
  return tenantUpdate(scope, 'agent_session').set(patch).where('id', '=', sessionId).execute()
}

export function listCompactionToolStepStatesPage(scope: TenantScope, sessionId: string, toolUseIds: string[], page: AgentSessionPageInput = {}) {
  const query = tenantSelect(scope, 'agent_session_step').select(['id', 'tool_call_id', 'run_id', 'created_at'])
    .where('session_id', '=', sessionId).where('tool_call_id', 'in', toolUseIds)
  return keysetPage({query, key:'id', after:page.after, size:page.size})
}
export function getCompactionRunStateDetails(scope: TenantScope, sessionId: string, runIds: string[]) {
  if (!runIds.length) return Promise.resolve([])
  return tenantSelect(scope, 'agent_session_run').select(['id', 'decision_state_after', 'stop_reason', 'error_json', 'finished_at'])
    .where('session_id', '=', sessionId).where('id', 'in', runIds).execute()
}


export function completeCorrectedMemoryPassRun(scope: TenantScope, runId: string, now: Date) {
 return tenantUpdate(scope,'agent_session_run').set({stop_reason:'memory_pass_completed',error_json:null,updated_at:now}).where('id','=',runId).execute()
}
export function completeCorrectedMemoryPassStep(scope: TenantScope, stepId: string, result: Record<string, unknown>) {
 return tenantUpdate(scope,'agent_session_step').set({status:'completed',result_status:'success',error_json:null,result_json:result}).where('id','=',stepId).execute()
}

export function upsertMemoryPassExecutionRun(scope: TenantScope, data: Insertable<Database['agent_session_run']>,
  patch: Updateable<Database['agent_session_run']>) {
  return (scope.trx ?? resolveTenantConnection(scope.tenantId)).insertInto('agent_session_run')
    .values({...data, tenant_id:scope.tenantId}).onConflict(oc => oc.column('id').doUpdateSet(patch)
      .where('agent_session_run.tenant_id','=',scope.tenantId)).execute()
}
export function insertMemoryPassExecutionStep(scope: TenantScope, data: Insertable<Database['agent_session_step']>) {
  return (scope.trx ?? resolveTenantConnection(scope.tenantId)).insertInto('agent_session_step')
    .values({...data, tenant_id:scope.tenantId}).onConflict(oc=>oc.column('id').doNothing()).execute()
}

export async function getMemoryPassBackgroundBinding(scope: TenantScope, source: import('../../services/chat/memory-pass/ChatMemoryPassTrigger').ChatMemoryPassSource) {
  const db=scope.trx ?? resolveTenantConnection(scope.tenantId)
  let query = db.selectFrom('chat_messages as checkpoint')
    .innerJoin('agent_session_run as answer', join => join.onRef('answer.id', '=', 'checkpoint.agent_session_run_id'))
    .innerJoin('chat_turn as turn', join => join.onRef('turn.id', '=', 'checkpoint.chat_turn_id')
      .onRef('turn.tenant_id', '=', 'answer.tenant_id').onRef('turn.id', '=', 'answer.chat_turn_id'))
    .innerJoin('chat_threads as thread', join => join.onRef('thread.id', '=', 'turn.thread_id')
      .onRef('thread.tenant_id', '=', 'turn.tenant_id').onRef('thread.id', '=', 'checkpoint.thread_id'))
    .innerJoin('chat_messages as owner', join => join.onRef('owner.id', '=', 'turn.user_message_id')
      .onRef('owner.thread_id', '=', 'turn.thread_id'))
    .select(['checkpoint.id', 'checkpoint.created_at'])
    .where('turn.tenant_id', '=', scope.tenantId)
    .where('checkpoint.agent_session_id', '=', source.sessionId)
    .where('checkpoint.message_key', '=', 'chat.runtime.backgroundHandoff')
    .where(sql<boolean>`checkpoint.message_params->>'runId'=${source.sourceRunId}`)
    .where('answer.id', '=', source.sourceRunId).where('answer.session_id', '=', source.sessionId)
    .where('answer.chat_turn_id', '=', source.turnId)
    .where('turn.id', '=', source.turnId).where('turn.thread_id', '=', source.threadId)
    .where('turn.agent_session_id', '=', source.sessionId).where('turn.requested_by_user_id', '=', source.requestedByUserId)
    .where('turn.user_message_id', '=', source.userMessageId).where('turn.cancel_requested_at', 'is', null)
    .where(eb => eb.or([
      eb.and([eb('turn.status', '=', 'background'), eb('turn.active_run_id', '=', source.sourceRunId),
        eb('turn.terminal_reason', '=', 'waiting_for_background_dependency')]),
      eb.and([eb('turn.status', '=', 'completed'), eb('turn.terminal_reason', '=', 'assistant_reply_persisted'),
        eb('turn.final_message_id', 'is not', null),
        sql<boolean>`EXISTS (SELECT 1 FROM public.chat_messages delivered
          WHERE delivered.id=turn.final_message_id AND delivered.thread_id=turn.thread_id
            AND delivered.chat_turn_id=turn.id AND delivered.agent_session_run_id=${source.sourceRunId}::uuid
            AND delivered.role='assistant' AND delivered.deleted_at IS NULL)`]),
    ]))
    .where('thread.owner_user_id', '=', source.requestedByUserId).where('thread.is_archived', '=', false)
    .where('checkpoint.id', '=', source.backgroundCheckpointId!).where('checkpoint.role', '=', 'system')
    .where('checkpoint.semantic_type', '=', 'background_handoff').where('checkpoint.deleted_at', 'is', null)
    .where('owner.role', '=', 'user').where('owner.semantic_type', '=', 'plain')
    .where('owner.deleted_at', 'is', null).where('owner.ai_context_enabled', '=', true)
    .where('owner.superseded_by_message_id', 'is', null)
    .where(chatSourceAdmissionSql('owner.message_params'))
    .where(sql<boolean>`NOT EXISTS (SELECT 1 FROM public.object_ref blocked
      WHERE blocked.tenant_id=${source.tenantId}::uuid
        AND ((blocked.object_type='chat_message' AND blocked.object_id=${source.userMessageId}::uuid)
          OR (blocked.object_type='chat_thread' AND blocked.object_id=${source.threadId}::uuid)
          OR (blocked.object_type='chat_run' AND blocked.object_id=${source.sourceRunId}::uuid))
        AND (blocked.no_ai_usage OR blocked.deleted_at IS NOT NULL
          OR blocked.visibility_scope IN ('restricted','audit_only')))`)

  if (db.isTransaction) query = query.forShare()
  return await query.executeTakeFirst() ?? null
}


export function getMemoryPassExecutionSource(
  scope: TenantScope, turnId: string, sourceRunId: string, background: boolean, ownerFeedbackNoReply = false,
) {
  const db = scope.trx ?? resolveTenantConnection(scope.tenantId)
  return db.selectFrom('chat_turn as turn')
      .innerJoin('chat_threads as thread', join => join.onRef('thread.id', '=', 'turn.thread_id')
        .onRef('thread.tenant_id', '=', 'turn.tenant_id'))
      .innerJoin('agent_session_run as answer', join => join.onRef('answer.tenant_id', '=', 'turn.tenant_id')
        .onRef('answer.session_id', '=', 'turn.agent_session_id'))
      .select(['turn.id', 'turn.agent_session_id', 'turn.thread_id', 'turn.requested_by_user_id',
        'turn.user_message_id', 'turn.final_message_id', 'thread.owner_user_id', 'answer.model_id',
        'answer.ingress_environment', 'answer.ingress_release_sha', 'answer.tool_scope_snapshot_json'])
      .where('turn.tenant_id', '=', scope.tenantId).where('turn.id', '=', turnId)
      .where(eb => background ? eb('turn.status', 'in', ['background', 'completed']) : eb.and([
        eb('turn.status', '=', 'completed'),
        ownerFeedbackNoReply ? eb.and([
          eb('turn.terminal_reason', '=', 'owner_feedback_no_reply'),
          eb('turn.final_message_id', 'is', null),
          eb('answer.stop_reason', '=', 'owner_feedback_no_reply'),
        ]) : eb('turn.terminal_reason', '=', 'assistant_reply_persisted')]))
      .where('answer.id', '=', sourceRunId).where('answer.chat_turn_id', '=', turnId)
      .executeTakeFirst()
}


export function lockPresentationRecoveryRun(scope: TenantScope, sessionId: string, runId?: string | null) {
 let query=tenantSelect(scope,'agent_session_run').select(['id','finished_at','run_type','chat_turn_id'])
   .where('session_id','=',sessionId).where('run_type','=','heartbeat').where('chat_turn_id','is',null)
 if(runId)query=query.where('id','=',runId)
 return query.orderBy('started_at','desc').forNoKeyUpdate().executeTakeFirst()
}
export function releasePresentationRecoverySession(scope: TenantScope, sessionId: string, patch: Pick<Updateable<Database['agent_session']>, 'status'|'lock_status'|'active_run_id'|'awaiting_input'|'next_recheck_at'|'updated_at'>) {
 return tenantUpdate(scope,'agent_session').set(patch).where('id','=',sessionId).execute()
}
export async function listPresentationFactStepsPage(scope: TenantScope, sessionId: string, jobId: string, page: AgentSessionPageInput = {}) {
 const query=tenantSelect(scope,'agent_session_step').select('id').where('session_id','=',sessionId).where('tool_key','=','chat_message_create')
   .where(sql<boolean>`EXISTS (SELECT 1 FROM jsonb_array_elements(CASE WHEN jsonb_typeof(normalized_input_json->'presentation_fact_mentions')='array' THEN normalized_input_json->'presentation_fact_mentions' ELSE '[]'::jsonb END) AS mention WHERE mention->>'job_id'=${jobId})`)
 const admitted=await keysetPage({query,key:'id',after:page.after,size:page.size})
 if(!admitted.rows.length)return {rows:[],next:admitted.next}
 const rows=await tenantSelect(scope,'agent_session_step').select(['id','run_id','result_status','result_json']).where('id','in',admitted.rows.map(row=>row.id)).execute()
 const byId=new Map(rows.map(row=>[row.id,row]))
 return {rows:admitted.rows.map(row=>{const detail=byId.get(row.id);if(!detail)throw new Error('AGENT_STEP_PAGE_DETAIL_MISSING');return detail}),next:admitted.next}
}
export function getPresentationEvidenceRuns(scope: TenantScope, sessionId: string, ids: string[]) {
 if(!ids.length)return Promise.resolve([])
 return tenantSelect(scope,'agent_session_run').select(['id','stop_reason']).where('session_id','=',sessionId)
   .where('run_type','=','heartbeat').where('chat_turn_id','is',null).where('id','in',ids).orderBy('started_at','asc').execute()
}
export function getPresentationVerifiedLegacyRuns(scope: TenantScope, sessionId: string, ids: readonly string[], causeAt: Date) {
 if(!ids.length)return Promise.resolve([])
 return tenantSelect(scope,'agent_session_run').select('id').where('session_id','=',sessionId)
   .where('run_type','=','heartbeat').where('chat_turn_id','is',null).where('finished_at','is not',null)
   .where('id','in',[...ids]).where('started_at','>=',causeAt).execute()
}


export async function listProactiveMailWriteRejectionsPage(scope: TenantScope, input: {userId: string; runId: string; sessionId: string; turnId?: string | null; stepId?: string}, page: AgentSessionPageInput = {}) {
 const db=scope.trx ?? resolveTenantConnection(scope.tenantId)
 const receipts=sql<{id:string; result_json: unknown}>`(/* b_mail_impersonation_rejection */
    SELECT step.id, step.result_json FROM agent_session_step step
    JOIN agent_session_run run ON run.tenant_id=step.tenant_id AND run.id=step.run_id AND run.session_id=step.session_id
    JOIN chat_turn turn ON turn.tenant_id=run.tenant_id AND turn.id=run.chat_turn_id
      AND turn.agent_session_id=run.session_id AND turn.requested_by_user_id=${input.userId}::uuid
    WHERE step.tenant_id=${scope.tenantId}::uuid AND step.run_id=${input.runId}::uuid
      AND step.session_id=${input.sessionId}::uuid AND run.chat_turn_id=${input.turnId ?? null}::uuid
      AND run.finished_at IS NOT NULL AND step.tool_key='knowledge_remember' AND step.result_status='error'
  )`
 const query=db.selectFrom(receipts.as('receipt')).select('receipt.id')
 const admitted=await keysetPage({query,key:'id',after:page.after,size:page.size})
 if(!admitted.rows.length)return {rows:[],next:admitted.next}
 const rows=await db.selectFrom(receipts.as('receipt')).selectAll('receipt').where('receipt.id','in',admitted.rows.map(row=>row.id)).execute()
 const byId=new Map(rows.map(row=>[row.id,row]))
 return {rows:admitted.rows.map(row=>{const detail=byId.get(row.id);if(!detail)throw new Error('AGENT_MAIL_RECEIPT_PAGE_DETAIL_MISSING');return detail}),next:admitted.next}
}


export async function listProactiveTerminalMailWakesPage(scope: TenantScope, input: {userId: string; runId: string; sessionId: string; turnId?: string | null; stepId?: string}, page: AgentSessionPageInput = {}) {
 const db=scope.trx ?? resolveTenantConnection(scope.tenantId)
 const receipts=sql<{id:string; event_payload: Record<string, any>}>`(/* b_mail_evidence_terminal_wake */
      SELECT wake.id, wake.event_payload FROM agent_session_pending_event wake
      JOIN agent_session_run run ON run.tenant_id=wake.tenant_id AND run.session_id=wake.session_id
        AND run.id=${input.runId}::uuid AND run.chat_turn_id=${input.turnId ?? null}::uuid AND run.finished_at IS NOT NULL
      JOIN chat_turn turn ON turn.tenant_id=run.tenant_id AND turn.id=run.chat_turn_id
        AND turn.requested_by_user_id=${input.userId}::uuid
      WHERE wake.tenant_id=${scope.tenantId}::uuid AND wake.session_id=${input.sessionId}::uuid
        AND wake.event_type='proactive.wakeup' AND wake.event_payload->>'chat_turn_id'=turn.id::text
    )`
 const query=db.selectFrom(receipts.as('receipt')).select('receipt.id')
 const admitted=await keysetPage({query,key:'id',after:page.after,size:page.size})
 if(!admitted.rows.length)return {rows:[],next:admitted.next}
 const rows=await db.selectFrom(receipts.as('receipt')).selectAll('receipt').where('receipt.id','in',admitted.rows.map(row=>row.id)).execute()
 const byId=new Map(rows.map(row=>[row.id,row]))
 return {rows:admitted.rows.map(row=>{const detail=byId.get(row.id);if(!detail)throw new Error('AGENT_MAIL_RECEIPT_PAGE_DETAIL_MISSING');return detail}),next:admitted.next}
}


export async function listProactiveMailReadReceiptsPage(scope: TenantScope, input: {userId: string; runId: string; sessionId: string; turnId?: string | null; stepId?: string}, page: AgentSessionPageInput = {}) {
 const db=scope.trx ?? resolveTenantConnection(scope.tenantId)
 const receipts=sql<{id:string; args: unknown; result: unknown}>`(/* b_mail_evidence_reads */
    SELECT step.id, coalesce(nullif(step.normalized_input_json,'{}'::jsonb),step.input_json) AS args,step.result_json AS result
    FROM agent_session_step step
    JOIN agent_session_run run ON run.tenant_id=step.tenant_id AND run.id=step.run_id AND run.session_id=step.session_id
    WHERE step.tenant_id=${scope.tenantId}::uuid AND step.run_id=${input.runId}::uuid AND step.session_id=${input.sessionId}::uuid
      AND step.result_status='success' AND step.tool_key = ANY(${withLegacyToolNames(['workspace_read', 'read_source', 'connected_system_read', 'connected_result_read',
        'email_message_lookup_one', 'email_message_lookup_many', 'email_thread_lookup_one', 'email_thread_lookup_many'])}::text[])
      AND (${input.stepId ?? null}::uuid IS NULL OR step.step_index < (SELECT writer.step_index FROM agent_session_step writer
        WHERE writer.tenant_id=step.tenant_id AND writer.run_id=step.run_id AND writer.id=${input.stepId ?? null}::uuid))
      AND step.created_at>=run.started_at
  )`
 const query=db.selectFrom(receipts.as('receipt')).select('receipt.id')
 const admitted=await keysetPage({query,key:'id',after:page.after,size:page.size})
 if(!admitted.rows.length)return {rows:[],next:admitted.next}
 const rows=await db.selectFrom(receipts.as('receipt')).selectAll('receipt').where('receipt.id','in',admitted.rows.map(row=>row.id)).execute()
 const byId=new Map(rows.map(row=>[row.id,row]))
 return {rows:admitted.rows.map(row=>{const detail=byId.get(row.id);if(!detail)throw new Error('AGENT_MAIL_RECEIPT_PAGE_DETAIL_MISSING');return detail}),next:admitted.next}
}


export async function listProactiveMailBrokerReceiptsPage(scope: TenantScope, input: {userId: string; runId: string; sessionId: string; turnId?: string | null; stepId?: string}, page: AgentSessionPageInput = {}) {
 const db=scope.trx ?? resolveTenantConnection(scope.tenantId)
 const receipts=sql<{id:string; result_json: unknown}>`(/* b_mail_evidence_brokers */
    SELECT broker.id, broker.result_json FROM tool_broker_run broker
    JOIN agent_session_run run ON run.tenant_id=broker.tenant_id AND run.id=broker.agent_session_run_id
    WHERE broker.tenant_id=${scope.tenantId}::uuid AND run.id=${input.runId}::uuid AND run.session_id=${input.sessionId}::uuid
      AND broker.requested_by=${input.userId}::uuid AND broker.status='completed'
      AND (${input.stepId ?? null}::uuid IS NULL OR broker.completed_at <= (SELECT writer.created_at FROM agent_session_step writer
        WHERE writer.tenant_id=broker.tenant_id AND writer.run_id=run.id AND writer.id=${input.stepId ?? null}::uuid))
  )`
 const query=db.selectFrom(receipts.as('receipt')).select('receipt.id')
 const admitted=await keysetPage({query,key:'id',after:page.after,size:page.size})
 if(!admitted.rows.length)return {rows:[],next:admitted.next}
 const rows=await db.selectFrom(receipts.as('receipt')).selectAll('receipt').where('receipt.id','in',admitted.rows.map(row=>row.id)).execute()
 const byId=new Map(rows.map(row=>[row.id,row]))
 return {rows:admitted.rows.map(row=>{const detail=byId.get(row.id);if(!detail)throw new Error('AGENT_MAIL_RECEIPT_PAGE_DETAIL_MISSING');return detail}),next:admitted.next}
}


export async function getMemoryPassMailSourceBinding(scope: TenantScope,
 current: import('../../services/chat/memory-pass/ChatMemoryPassTrigger').ChatMemoryPassSource,
 source: import('../../services/chat/memory-pass/ChatMemoryPassTrigger').ChatMemoryPassSource) {
 const db=scope.trx ?? resolveTenantConnection(scope.tenantId)
 return (await sql<{ id: string }>`/* memory_pass_mail_source_binding */
      SELECT answer.id FROM agent_session_run answer
      JOIN chat_turn turn ON turn.tenant_id=answer.tenant_id AND turn.id=answer.chat_turn_id
        AND turn.agent_session_id=answer.session_id
      JOIN chat_threads thread ON thread.tenant_id=turn.tenant_id AND thread.id=turn.thread_id
      JOIN chat_messages reply ON reply.id=turn.final_message_id AND reply.thread_id=turn.thread_id
        AND reply.agent_session_run_id=answer.id
      JOIN agent_session_run current_run ON current_run.tenant_id=answer.tenant_id
        AND current_run.id=${current.sourceRunId}::uuid AND current_run.session_id=answer.session_id
      WHERE answer.tenant_id=${scope.tenantId}::uuid AND answer.session_id=${current.sessionId}::uuid
        AND answer.id=${source.sourceRunId}::uuid AND answer.chat_turn_id=${source.turnId}::uuid
        AND turn.thread_id=${current.threadId}::uuid AND thread.owner_user_id=${current.requestedByUserId}::uuid
        AND turn.requested_by_user_id=${current.requestedByUserId}::uuid AND NOT thread.is_archived
        AND turn.user_message_id=${source.userMessageId}::uuid AND turn.final_message_id=${source.replyMessageId}::uuid
        AND turn.status='completed' AND turn.terminal_reason='assistant_reply_persisted'
        AND turn.cancel_requested_at IS NULL AND answer.finished_at IS NOT NULL
        AND reply.deleted_at IS NULL AND reply.superseded_by_message_id IS NULL AND reply.ai_context_enabled
        AND (answer.started_at,answer.id)<=(current_run.started_at,current_run.id)
        ${db.isTransaction ? sql`FOR SHARE OF answer,turn,thread,reply,current_run` : sql``}
  `.execute(db)).rows[0]
}


export function getExactMailContextTurn(scope: TenantScope, input: {userId:string;threadId:string;runId:string}) {
  const db = scope.trx ?? resolveTenantConnection(scope.tenantId)
  return db.selectFrom('chat_turn as turn').innerJoin('chat_threads as thread', 'thread.id', 'turn.thread_id')
    .innerJoin('agent_session_run as run', join => join.onRef('run.chat_turn_id', '=', 'turn.id')
      .onRef('run.tenant_id', '=', 'turn.tenant_id').onRef('run.session_id', '=', 'turn.agent_session_id'))
    .select(['turn.id', 'turn.agent_session_id', 'turn.user_message_id'])
    .where('turn.tenant_id', '=', scope.tenantId)
    .where('run.id', '=', input.runId).where('thread.tenant_id', '=', scope.tenantId)
    .where('turn.thread_id', '=', input.threadId).where('turn.requested_by_user_id', '=', input.userId)
    .where(sql<boolean>`(turn.active_run_id = ${input.runId}::uuid OR (turn.status = 'completed' AND EXISTS (
      SELECT 1 FROM chat_messages final WHERE final.id = turn.final_message_id
        AND final.agent_session_run_id = ${input.runId}::uuid AND final.deleted_at IS NULL)))`)
    .where('thread.last_agent_run_id', '=', input.runId)
    .where('turn.status', 'in', ['running', 'completed']).where('turn.cancel_requested_at', 'is', null)
    .where(sql<boolean>`turn.user_message_id = (SELECT id FROM chat_messages
      WHERE thread_id = ${input.threadId}::uuid AND role = 'user' AND deleted_at IS NULL
      ORDER BY created_at DESC, id DESC LIMIT 1)`)
    .executeTakeFirst()
}


export async function listExactMailContextStepsPage(scope: TenantScope, sessionId: string, runId: string, page: AgentSessionPageInput = {}) {
 const query=tenantSelect(scope,'agent_session_step').select(['id','step_index']).where('session_id','=',sessionId)
   .where('run_id','=',runId).where('tool_key','=','workspace_read').where('status','=','completed').where('result_status','=','success')
 const admitted=await keysetPage({query,key:['step_index','id'],after:page.after,size:page.size})
 if(!admitted.rows.length)return {rows:[],next:admitted.next}
 const rows=await tenantSelect(scope,'agent_session_step').select(['id','normalized_input_json','result_json']).where('id','in',admitted.rows.map(row=>row.id)).execute()
 const byId=new Map(rows.map(row=>[row.id,row]))
 return {rows:admitted.rows.map(row=>{const detail=byId.get(row.id);if(!detail)throw new Error('AGENT_STEP_PAGE_DETAIL_MISSING');return detail}),next:admitted.next}
}
export function getCanonicalRuntimeRunSessions(scope: TenantScope, runIds: string[]) {
 if(!runIds.length)return Promise.resolve([])
 return tenantSelect(scope,'agent_session_run').select(['id','session_id']).where('id','in',runIds).execute()
}


interface AgentChatDiscoveryRow {
  tenant_id: string
  thread_id: string
  turn_id: string
  run_id: string
  session_id: string
  user_message_id: string
  final_message_id: string
  requested_by_user_id: string
  completed_at: Date
  after_cutoff?: boolean
}

export async function listAtomicChatDiscoveryPage(scope: TenantScope, input: {sourceCutoffAt?: Date; pendingTurnIds?: string[]; refreshTurnIds?: string[]; threadId?: string; scanFloorAt: Date | null; cursorAt: Date | null; cursorSourceId: string | null; limit: number},
 page: AgentSessionPageInput = {}) {
 const db=scope.trx ?? resolveTenantConnection(scope.tenantId)
 const candidates=sql<AgentChatDiscoveryRow>`(
      SELECT
        turn.tenant_id::text,
        turn.thread_id::text,
        turn.id::text AS turn_id,
        run.id::text AS run_id,
        run.session_id::text,
        turn.user_message_id::text,
        turn.final_message_id::text,
        turn.requested_by_user_id::text,
        turn.completed_at
        ${input.sourceCutoffAt ? sql`, turn.completed_at > ${input.sourceCutoffAt}::timestamptz AS after_cutoff` : sql``}
      FROM public.chat_turn AS turn
      -- Under row security the cast may not be used as an index condition, so the job lookup read every job of
      -- the lane for every turn. As a value of its own it finds the job by its source.
      CROSS JOIN LATERAL (SELECT turn.id::text AS id OFFSET 0) AS turn_key
      INNER JOIN public.chat_threads AS thread
        ON thread.id = turn.thread_id
       AND thread.tenant_id = turn.tenant_id
      INNER JOIN public.chat_messages AS final_message
        ON final_message.id = turn.final_message_id
       AND final_message.thread_id = thread.id
       AND final_message.chat_turn_id = turn.id
       AND final_message.role = 'assistant'
       AND final_message.deleted_at IS NULL
      INNER JOIN public.chat_messages AS user_message
        ON user_message.id = turn.user_message_id
       AND user_message.thread_id = thread.id
       AND user_message.role = 'user'
       AND user_message.deleted_at IS NULL
       AND user_message.ai_context_enabled IS NOT FALSE
      INNER JOIN public.agent_session_run AS run
        ON run.tenant_id = turn.tenant_id
       -- Completion clears active_run_id. The persisted final message retains the run that
       -- actually delivered this turn, including when earlier runs yielded or were superseded.
       AND run.id = final_message.agent_session_run_id
       AND run.chat_turn_id::uuid = turn.id
      LEFT JOIN public.object_ref AS source
       ON source.tenant_id = turn.tenant_id
       AND source.object_type = 'chat_message'
       AND source.object_id = turn.user_message_id
      WHERE turn.tenant_id = ${scope.tenantId}::uuid
        ${input.threadId ? sql`AND turn.thread_id = ${input.threadId}::uuid` : sql``}
        ${input.pendingTurnIds ? sql`AND turn.id = ANY(${input.pendingTurnIds}::uuid[])
          AND (thread.visibility <> 'private' OR thread.owner_user_id = turn.requested_by_user_id)
          AND EXISTS (SELECT 1 FROM public.user_roles member
            WHERE member.tenant_id = turn.tenant_id AND member.user_id = turn.requested_by_user_id
              AND member.role IN ('admin', 'user'))
          AND (source.creator_user_id IS NULL OR source.creator_user_id = turn.requested_by_user_id)` : sql``}
        -- For durable work the lane and the admission trigger resolve the effective settings.
        -- A transient off/on change here must not look like permanent exclusion of the whole page.
        ${input.pendingTurnIds ? sql`` : sql`AND NOT EXISTS (
          SELECT 1 FROM public.tenant_settings AS memory_settings
          WHERE memory_settings.tenant_id = turn.tenant_id
            AND memory_settings.key = 'semantic_memory.sources.v1'
            AND (memory_settings.value->>'enabled' = 'false'
              OR memory_settings.value->'chat'->>'enabled' = 'false')
        )`}
        AND turn.status = 'completed'
        AND turn.terminal_reason = 'assistant_reply_persisted'
        AND turn.cancel_requested_at IS NULL
        AND turn.completed_at IS NOT NULL
        ${input.sourceCutoffAt ? sql`AND turn.completed_at > ${input.sourceCutoffAt}::timestamptz` : sql``}
        AND (
          ${input.scanFloorAt}::timestamptz IS NULL
          OR turn.completed_at >= ${input.scanFloorAt}
        )
        AND turn.requested_by_user_id IS NOT NULL
        AND turn.final_message_id IS NOT NULL
        AND (source.id IS NULL OR (source.deleted_at IS NULL AND source.no_ai_usage = FALSE))
        AND (
          ${input.cursorAt}::timestamptz IS NULL
          OR (turn.completed_at, turn.id) >
             (${input.cursorAt}::timestamptz, ${input.cursorSourceId}::uuid)
        )
        -- A live edit can precede its reference update. Re-register it under the original
        -- message locks before Prepared Work reuses the canonical source hash and version.
        AND (${input.refreshTurnIds?.length ? sql`turn.id = ANY(${input.refreshTurnIds}::uuid[]) OR` : sql``}
        NOT EXISTS (
          SELECT 1
          FROM public.prepared_job AS job
          WHERE job.tenant_id = turn.tenant_id
            AND job.source_job_table = 'chat_turn'
            AND job.source_job_id = turn_key.id
            AND job.lane = 'prepared.atomic_unit'
            AND job.job_version = ${CHAT_ATOMIC_UNIT_MATERIALIZATION_PROFILE_ID}
            AND job.processing_revision = ${CHAT_ATOMIC_UNIT_PROCESSING_REVISION}
            AND (
              source.id IS NULL
              OR (
                job.object_ref_id = source.id
                AND job.source_version = source.source_version
              )
            )
        ))
    )`
 const query=db.selectFrom(candidates.as('candidate')).selectAll('candidate')
 return keysetPage({query,key:['completed_at','turn_id'],after:page.after,size:Math.max(1,Math.min(input.limit,101))})
}



import { agentRuntimeAbandonAfterMinutes as repositoryAgentRuntimeAbandonAfterMinutes } from '../../config/agentRuntimeLiveness'
import type { CanonicalAgentOperationIdentity } from '../../services/DatabaseTenantContext'
import { DEFAULT_TIME_ZONE as repositoryTaskDefaultTimeZone } from '@sara/contracts'
export function readBResultDeliveryCounters(scope: TenantScope, userId: string) {
  const db = scope.trx ?? resolveTenantConnection(scope.tenantId)

  return sql<Omit<import('../../services/BResultService').ResultDeliveryCounters, 'targets'> & { today_targets: number; notification_targets: number; a_context_targets: number }>`/* b_result_delivery_counters_v3 */
    WITH scoped_results AS MATERIALIZED (
      SELECT result.id, result.producer_kind, result.created_at, result.displayed_at IS NOT NULL AS today,
        -- Only quiet B run reports qualify. Keep the exact lowercase UUID text match of run.id::text.
        CASE WHEN result.producer_kind = 'b' AND result.result_kind = 'report'
          AND result.state = 'neu' AND result.urgency = 'normal' AND result.needs_decision = false
          AND result.lineage->>'schema' = 'sara.stored-chat-report-sources.v1'
          AND (result.provenance->>'run_id') COLLATE "C" ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
          THEN (result.provenance->>'run_id')::uuid
        END AS retention_run_id
      FROM public.b_result result
      WHERE result.tenant_id = ${scope.tenantId}::uuid AND result.user_id = ${userId}::uuid
    ), successful_runs AS MATERIALIZED (
      SELECT run.id
      FROM (
        SELECT DISTINCT retention_run_id FROM scoped_results WHERE retention_run_id IS NOT NULL
      ) requested
      JOIN public.agent_session_run run ON run.id = requested.retention_run_id
      WHERE run.tenant_id = ${scope.tenantId}::uuid
        AND run.finished_at IS NOT NULL AND run.stop_reason = 'chat_message_create'
        AND (run.error_json IS NULL OR run.error_json = 'null'::jsonb OR run.error_json = '{}'::jsonb)
    ), handoffs AS (
      SELECT handoff.b_result_id, bool_or(handoff.status = 'consumed') AS consumed
      FROM public.structure_handoff handoff
      WHERE handoff.tenant_id = ${scope.tenantId}::uuid AND handoff.user_id = ${userId}::uuid
      GROUP BY handoff.b_result_id
    ), notices AS (
      SELECT DISTINCT notice.metadata->>'b_result_id' AS b_result_id
      FROM public.user_notification notice
      WHERE notice.tenant_id = ${scope.tenantId}::uuid AND notice.user_id = ${userId}::uuid
        AND notice.metadata->>'b_result_id' IS NOT NULL
    ), destinations AS (
      SELECT result.producer_kind, result.created_at, result.today,
        run.id IS NOT NULL AND handoffs.b_result_id IS NULL AS retained_without_target,
        notices.b_result_id IS NOT NULL AS notification,
        COALESCE(handoffs.consumed, false) AS a_context
      FROM scoped_results result
      LEFT JOIN successful_runs run ON run.id = result.retention_run_id
      LEFT JOIN handoffs ON handoffs.b_result_id = result.id
      LEFT JOIN notices ON notices.b_result_id = result.id::text
    ), balanced AS (
      SELECT *,CASE WHEN today THEN 'placed' WHEN notification THEN 'pushed'
        WHEN a_context THEN 'handed_over' WHEN retained_without_target THEN 'retained_no_delivery_planned'
        ELSE 'pending' END AS destination FROM destinations
    ) SELECT producer_kind,count(*)::int AS produced,
      count(*) FILTER (WHERE destination='placed')::int AS placed,
      count(*) FILTER (WHERE destination='pushed')::int AS pushed,
      count(*) FILTER (WHERE destination='handed_over')::int AS handed_over,
      count(*) FILTER (WHERE destination='retained_no_delivery_planned')::int AS retained_no_delivery_planned,
      count(*) FILTER (WHERE destination='pending')::int AS pending,
      count(*) FILTER (WHERE destination='pending' AND created_at<=now()-interval '15 minutes')::int AS overdue,
      min(created_at) FILTER (WHERE destination='pending') AS oldest_pending_at,
      count(*) FILTER (WHERE today)::int AS today_targets,
      count(*) FILTER (WHERE notification)::int AS notification_targets,
      count(*) FILTER (WHERE a_context)::int AS a_context_targets
      FROM balanced GROUP BY producer_kind`.execute(db)
}

export function readBResultProactiveRunSource(scope: TenantScope, input: { userId: string; runId: string }) {
  const db = scope.trx ?? resolveTenantConnection(scope.tenantId)

  return sql<{ session_id: string; thread_id: string; proactive: Record<string, unknown> | null; snapshot_matches: boolean }>`
      SELECT run.session_id,thread.id AS thread_id,run.tool_scope_snapshot_json->'proactive' AS proactive,
        EXISTS(SELECT 1 FROM public.agent_session_pending_event snapshot
          WHERE snapshot.tenant_id=run.tenant_id AND snapshot.session_id=run.session_id
            AND snapshot.event_type='proactive.run.snapshot'
            AND snapshot.dedupe_key='proactive:snapshot:'||(run.tool_scope_snapshot_json->'proactive'->>'source_turn_id')
            AND snapshot.event_payload=run.tool_scope_snapshot_json->'proactive') AS snapshot_matches
      FROM public.agent_session_run run
      JOIN public.agent_session session ON session.tenant_id=run.tenant_id AND session.id=run.session_id
      JOIN public.chat_threads thread ON thread.tenant_id=session.tenant_id AND thread.id=session.source_entity_id
        AND session.source_entity_type='chat_thread' AND thread.owner_user_id=${input.userId}::uuid
      WHERE run.tenant_id=${scope.tenantId}::uuid AND run.id=${input.runId}::uuid
    `.execute(db)
}

export function hasBResultOwnedChatArtifact(scope: TenantScope, input: { userId: string; runId: string; threadId: string }) {
  const db = scope.trx ?? resolveTenantConnection(scope.tenantId)

  return sql<{ present: boolean }>`SELECT EXISTS(SELECT 1 FROM public.artifact_revision revision
      JOIN public.artifact_instance instance ON instance.tenant_id=revision.tenant_id AND instance.id=revision.artifact_id
      JOIN public.agent_session session ON session.tenant_id=revision.tenant_id AND session.id=revision.causative_session_id
      WHERE revision.tenant_id=${scope.tenantId}::uuid AND revision.causative_run_id=${input.runId}::uuid
        AND instance.owner_user_id=${input.userId}::uuid AND session.source_entity_type='chat_thread'
        AND session.source_entity_id=${input.threadId}::uuid) AS present`.execute(db)
}

export function readCompanionSessionRecheck(scope: TenantScope, sessionId: string, threadId: string) {
  const db = scope.trx ?? resolveTenantConnection(scope.tenantId)

  return db.selectFrom('agent_session')
    .where('tenant_id', '=', scope.tenantId).select('next_recheck_at').where('id', '=', sessionId)
        .where('source_entity_id', '=', threadId).executeTakeFirst()
}

export function countCompanySetupReadPages(scope: TenantScope, taskId: string) {
  const db = scope.trx ?? resolveTenantConnection(scope.tenantId)

  return sql<{ pages: string | number }>`
      select count(distinct step.input_json ->> 'url') as pages
        from agent_session_step as step
        join agent_session as session
          on session.id = step.session_id and session.tenant_id = step.tenant_id
       where session.tenant_id = ${scope.tenantId}::uuid
         and session.source_entity_type = 'task'
         and session.source_entity_id = ${taskId}::uuid
         and step.result_status = 'success'
         and (
           step.tool_key = 'web_page_read'
           or (
             step.tool_key = 'web_browse'
             and step.result_json ->> 'tool_result' like '%"status": "ok"%'
           )
         )
    `.execute(db)
}

export function readCompanyStructuredFieldStep(scope: TenantScope, input: { stepId: string; runId: string; principalId: string }) {
  const db = scope.trx ?? resolveTenantConnection(scope.tenantId)

  return db.selectFrom('agent_session_step as step')
    .where('step.tenant_id', '=', scope.tenantId)
      .innerJoin('agent_session_run as run', join => join.onRef('run.id', '=', 'step.run_id').onRef('run.tenant_id', '=', 'step.tenant_id'))
      .innerJoin('chat_turn as turn', join => join.onRef('turn.id', '=', 'run.chat_turn_id').onRef('turn.tenant_id', '=', 'run.tenant_id'))
      .innerJoin('chat_threads as thread', join => join.onRef('thread.id', '=', 'turn.thread_id').onRef('thread.tenant_id', '=', 'turn.tenant_id'))
      .select(['step.input_json', 'step.result_json']).where('step.id', '=', input.stepId).where('run.id', '=', input.runId)
      .where('step.tool_key', 'in', withLegacyToolNames(['connected_system_read'])).where('step.result_status', '=', 'success')
      .where('turn.requested_by_user_id', '=', input.principalId).where('thread.owner_user_id', '=', input.principalId)
      .where('thread.is_archived', '=', false)
      .where(sql<boolean>`NOT EXISTS (SELECT 1 FROM public.object_ref blocked WHERE blocked.tenant_id=${scope.tenantId}::uuid
        AND ((blocked.object_type='chat_thread' AND blocked.object_id=thread.id)
          OR (blocked.object_type='chat_run' AND blocked.object_id=run.id)
          OR (blocked.object_type='chat_turn' AND blocked.object_id=turn.id))
        AND (blocked.no_ai_usage OR blocked.deleted_at IS NOT NULL OR blocked.visibility_scope IN ('restricted','audit_only')))`)
      .executeTakeFirst()
}

export function readEvidenceResearchRuntimeBinding(scope: TenantScope, runId: string) {
  const db = scope.trx ?? resolveTenantConnection(scope.tenantId)

  return db
      .selectFrom('evidence_research_run as evidence')
    .where('evidence.tenant_id', '=', scope.tenantId)
      .innerJoin('workplanner_run as planner', (join: any) =>
        join
          .onRef('planner.tenant_id', '=', 'evidence.tenant_id')
          .onRef('planner.id', '=', 'evidence.workplanner_run_id')
          .onRef('planner.parent_broker_run_id', '=', 'evidence.tool_broker_run_id')
      )
      .innerJoin('tool_broker_run as broker', (join: any) =>
        join
          .onRef('broker.tenant_id', '=', 'planner.tenant_id')
          .onRef('broker.id', '=', 'planner.parent_broker_run_id')
      )
      .innerJoin('agent_session_run as origin', (join: any) =>
        join
          .onRef('origin.tenant_id', '=', 'broker.tenant_id')
          .onRef('origin.id', '=', 'broker.agent_session_run_id')
          .onRef('origin.session_id', '=', 'broker.agent_session_id')
      )
      .innerJoin('chat_turn as turn', (join: any) =>
        join
          .onRef('turn.tenant_id', '=', 'origin.tenant_id')
          .onRef('turn.id', '=', 'origin.chat_turn_id')
          .onRef('turn.id', '=', 'evidence.chat_turn_id')
          .onRef('turn.thread_id', '=', 'evidence.thread_id')
          .onRef('turn.user_message_id', '=', 'evidence.source_message_id')
          .onRef('turn.agent_session_id', '=', 'broker.agent_session_id')
      )
      .innerJoin('agent_session as session', (join: any) =>
        join
          .onRef('session.tenant_id', '=', 'broker.tenant_id')
          .onRef('session.id', '=', 'broker.agent_session_id')
      )
      .select([
        'session.session_version as control_version',
        'session.id as session_id',
        'broker.id as broker_id',
        'broker.agent_session_run_id as agent_session_run_id',
      ])
      .where('evidence.id', '=', runId)
      .where('broker.surface', '=', 'chat')
      .where('session.source_entity_type', '=', 'chat_thread')
      .whereRef('session.source_entity_id', '=', 'evidence.thread_id')
      .executeTakeFirst()
}

export function readEvidenceResearchOperationOrigin(scope: TenantScope, input: { runId: string; sessionId: string; turnId: string | null; threadId: string | null; sourceMessageId: string | null }) {
  const db = scope.trx ?? resolveTenantConnection(scope.tenantId)

  return db
              .selectFrom('agent_session_run as origin')
    .where('origin.tenant_id', '=', scope.tenantId)
              .innerJoin('chat_turn as turn', (join: any) =>
                join
                  .onRef('turn.id', '=', 'origin.chat_turn_id')
                  .onRef('turn.tenant_id', '=', 'origin.tenant_id')
              )
              .select([
                'origin.id as origin_run_id',
                'origin.id',
                'origin.session_id as origin_session_id',
                'turn.id as turn_id',
                'turn.thread_id as thread_id',
                'turn.user_message_id as source_message_id',
                'turn.agent_session_id as turn_session_id',
              ])
              .where('origin.id', '=', input.runId)
              .where('origin.session_id', '=', input.sessionId)
              .where('turn.id', '=', input.turnId)
              .where('turn.thread_id', '=', input.threadId)
              .where('turn.user_message_id', '=', input.sourceMessageId)
              .where('turn.agent_session_id', '=', input.sessionId)
              .executeTakeFirst()
}

export function readNotificationSourceRunSnapshot(scope: TenantScope, runId: string) {
  const db = scope.trx ?? resolveTenantConnection(scope.tenantId)

  return db.selectFrom('agent_session_run')
    .where('tenant_id', '=', scope.tenantId).select('tool_scope_snapshot_json').where('id', '=', runId).executeTakeFirst()
}

export function readProactiveLatestRuntimeStep(scope: TenantScope, sessionId: string) {
  const db = scope.trx ?? resolveTenantConnection(scope.tenantId)

  return sql<{run_id: string; step_id: string; wake_id: string | null}>`
    SELECT run.id AS run_id,step.id AS step_id,
      (SELECT wake.id FROM agent_session_pending_event wake WHERE wake.tenant_id=run.tenant_id
        AND wake.session_id=run.session_id AND wake.event_type='proactive.wakeup'
        AND wake.event_payload->>'chat_turn_id'=run.chat_turn_id::text
        ORDER BY wake.created_at DESC,wake.id DESC LIMIT 1) AS wake_id
    FROM agent_session_run run JOIN agent_session_step step ON step.tenant_id=run.tenant_id
      AND step.run_id=run.id AND step.session_id=run.session_id
    WHERE run.tenant_id=${scope.tenantId}::uuid AND run.session_id=${sessionId}::uuid
    ORDER BY run.started_at DESC,run.id DESC,step.step_index DESC,step.id DESC LIMIT 1
  `.execute(db)
}

export function readProactiveFreshnessRunStartedAt(scope: TenantScope, input: { runId: string; sessionId: string }) {
  const db = scope.trx ?? resolveTenantConnection(scope.tenantId)

  return sql<{ started_at: string }>`SELECT ${proactiveFreshnessPgUtc('started_at')} AS started_at FROM agent_session_run
    WHERE tenant_id=${scope.tenantId}::uuid AND id=${input.runId}::uuid
      AND session_id=${input.sessionId}::uuid`.execute(db)
}

/** Read the marker through the same connection as the owner messages, including in an existing transaction. */
export function readProactiveOwnerCompactionCheckpoint(db: Kysely<Database>, input: {
  tenantId: string; sessionId: string; threadId: string; userId: string; through: Date
}) {
  return db.selectFrom('agent_session_context_block as checkpoint')
    .where('checkpoint.tenant_id', '=', input.tenantId)
      .innerJoin('agent_session as session', 'session.id', 'checkpoint.session_id')
      .innerJoin('chat_threads as thread', 'thread.id', 'session.source_entity_id')
      .select('checkpoint.created_at').where('session.tenant_id', '=', input.tenantId)
      .where('checkpoint.session_id', '=', input.sessionId)
      .where('session.source_entity_type', '=', 'chat_thread').where('session.session_type', '=', 'chat')
      .where('thread.tenant_id', '=', input.tenantId).where('thread.id', '=', input.threadId)
      .where('thread.owner_user_id', '=', input.userId).where('thread.visibility', '=', 'private')
      .where('checkpoint.block_type', '=', 'transcript_summary')
      .where('checkpoint.created_at', '<=', input.through)
      .where(sql<boolean>`checkpoint.metadata->>'schema' = 'sara.canonical-agent.chat-compaction-checkpoint.v1'`)
      // A MAIN compact keeps all owner messages. It never advances the proactive delta.
      .where(sql<boolean>`NOT (checkpoint.metadata ? 'compact_view')`)
      .orderBy('checkpoint.generation', 'desc').orderBy('checkpoint.created_at', 'desc').limit(1).executeTakeFirst()
}

function verifiedProactiveSessionBindingQuery(scope: TenantScope, input: { sessionId: string; agentId: string; threadId: string; userId: string }) {
  const db = scope.trx ?? resolveTenantConnection(scope.tenantId)

  return db
    .selectFrom('agent_session as session')
    .where('session.tenant_id', '=', scope.tenantId)
    .innerJoin('chat_threads as thread', 'thread.id', 'session.source_entity_id')
    .select(['session.id', 'session.agent_loop_version'])
    .where('thread.tenant_id', '=', scope.tenantId)
    .where('session.id', '=', input.sessionId)
    .where('session.agent_id', '=', input.agentId)
    .where('session.session_type', '=', 'chat')
    .where('session.source_entity_type', '=', 'chat_thread')
    .where('thread.id', '=', input.threadId)
    .where('thread.assigned_agent_id', '=', input.agentId)
    .where('thread.owner_user_id', '=', input.userId)
    .where('thread.visibility', '=', 'private')
    .where('thread.is_archived', '=', false)
}

export function readVerifiedProactiveSessionBinding(scope: TenantScope, input: { sessionId: string; agentId: string; threadId: string; userId: string }) {
  return verifiedProactiveSessionBindingQuery(scope, input).executeTakeFirst()
}

export function readVerifiedProactivePrincipal(scope: TenantScope, input: { agentId: string; identity: CanonicalAgentOperationIdentity; userId: string; terminalReplyIdentity: boolean }) {
  const db = scope.trx ?? resolveTenantConnection(scope.tenantId)

  // Bind the same UUID as turn.id directly so the snapshot scan filters by key
  // before the join compares the full JSON payload of every run in the session.
  return sql<{ id: string }>`
    SELECT run.id FROM agent_session_run run
    JOIN agent_session session ON session.id=run.session_id AND session.tenant_id=run.tenant_id
    JOIN chat_turn turn ON turn.id=run.chat_turn_id AND turn.tenant_id=run.tenant_id
    JOIN chat_messages message ON message.id=turn.user_message_id AND message.thread_id=turn.thread_id
    JOIN agent agent ON agent.id=session.agent_id AND agent.tenant_id=session.tenant_id
    WHERE run.tenant_id=${scope.tenantId}::uuid AND run.id=${input.identity.runId}::uuid
      AND run.session_id=${input.identity.sessionId}::uuid AND run.lease_owner=${input.identity.leaseOwner}
      AND run.lease_generation=${input.identity.leaseGeneration} AND run.lease_expires_at>clock_timestamp()
      AND agent.id=${input.agentId}::uuid AND agent.status='active'
      AND turn.id=${input.identity.turnId}::uuid AND turn.thread_id=${input.identity.threadId}::uuid
      AND turn.agent_session_id=session.id AND turn.agent_id=agent.id
      AND turn.requested_by_user_id=${input.userId}::uuid AND turn.cancel_requested_at IS NULL
      AND ((run.finished_at IS NULL AND session.active_run_id=run.id AND turn.active_run_id=run.id
        AND turn.status='running' AND turn.final_message_id IS NULL)
        OR (${input.terminalReplyIdentity} AND run.finished_at IS NOT NULL AND run.stop_reason='chat_message_create'
          AND run.decision_state_after='done_candidate' AND turn.status='completed'
          AND turn.terminal_reason='assistant_reply_persisted' AND EXISTS (
            SELECT 1 FROM chat_messages final WHERE final.id=turn.final_message_id AND final.thread_id=turn.thread_id
              AND final.chat_turn_id=turn.id AND final.agent_session_id=session.id
              AND final.agent_session_run_id=run.id AND final.role='assistant')))
      AND ${admittedProactiveTurnSource()}
      AND run.tool_scope_snapshot_json->'proactive'->>'schema'='sara.proactive.run.v1'
      AND run.tool_scope_snapshot_json->'proactive'->>'user_id'=${input.userId}
      AND run.tool_scope_snapshot_json->'proactive'->>'source_turn_id'=turn.id::text
      AND EXISTS (SELECT 1 FROM agent_session_pending_event snapshot WHERE snapshot.tenant_id=run.tenant_id
        AND snapshot.session_id=session.id AND snapshot.event_type='proactive.run.snapshot'
        AND snapshot.dedupe_key='proactive:snapshot:'||${input.identity.turnId}::uuid::text
        AND snapshot.event_payload=run.tool_scope_snapshot_json->'proactive')
  `.execute(db)
}

export function readProactiveRunPolicyBinding(scope: TenantScope, threadId: string) {
  const db = scope.trx ?? resolveTenantConnection(scope.tenantId)

  return db.selectFrom('user_settings')
    .where('tenant_id', '=', scope.tenantId).select(['user_id', 'value']).where('key', '=', 'sara.proactive')
    .where(sql<boolean>`value->>'thread_id' = ${threadId}`)
    .where(sql<boolean>`EXISTS (
      SELECT 1 FROM agent_session session
      JOIN chat_threads thread ON thread.id = session.source_entity_id AND thread.tenant_id = session.tenant_id
      WHERE session.tenant_id = user_settings.tenant_id
        AND session.id::text = user_settings.value->>'session_id'
        AND session.agent_id::text = user_settings.value->>'agent_id'
        AND session.session_type = 'chat' AND session.source_entity_type = 'chat_thread'
        AND thread.id::text = user_settings.value->>'thread_id'
        AND thread.assigned_agent_id = session.agent_id AND thread.owner_user_id = user_settings.user_id
        AND thread.visibility = 'private' AND NOT thread.is_archived
    )`).executeTakeFirst()
}

export function readProactiveArchivedOriginal(scope: TenantScope, input: { sessionId: string; messageId: string }) {
  const db = scope.trx ?? resolveTenantConnection(scope.tenantId)

  return db.selectFrom('chat_messages as message')
          .innerJoin('agent_session as session', 'session.id', 'message.agent_session_id')
          .innerJoin('chat_threads as thread', 'thread.id', 'message.thread_id')
          .where('session.tenant_id', '=', scope.tenantId)
          .select('message.content').where('thread.tenant_id', '=', scope.tenantId)
          .where('session.id', '=', input.sessionId)
          .whereRef('session.source_entity_id', '=', 'thread.id')
          .where('session.source_entity_type', '=', 'chat_thread')
          .where(sql<boolean>`message.id::text = ${input.messageId}`)
          .where('message.role', '=', 'system').where('message.deleted_at', 'is', null)
          .executeTakeFirst()
}

export function readAgentSessionRunInventory(scope: TenantScope) {
  const db = scope.trx ?? resolveTenantConnection(scope.tenantId)

  return sql<Record<string, unknown>>`
      /* agent_run_group_summary_v3 */
      with test_runs as materialized (
        -- Match the existing partial index without reading the JSON snapshot on ordinary runs.
        select id from agent_session_run
         where tenant_id = ${scope.tenantId}::uuid
           and tool_scope_snapshot_json->>'origin' in ('acceptance', 'lane_test')
      ), classified as (
        select run.run_type as group_key, run.started_at, run.finished_at,
               case when run.stop_reason = 'abandoned' and run.finished_at is not null then 'abandoned'
                    when run.stop_reason = 'cancelled_by_user' or run.decision_state_after = 'cancelled' then 'cancelled'
                    when run.finished_at is null then 'running'
                    when run.error_json is not null then 'failed'
                    else 'completed' end as source_status,
               case when test_runs.id is not null then 'test_origin' end as skip_reason
          from agent_session_run run
          left join test_runs on test_runs.id = run.id
         where run.tenant_id = ${scope.tenantId}::uuid
           and run.started_at > now() - interval '30 days'
      )
      select group_key, source_status, skip_reason,
             case when skip_reason is not null then 'skipped' else source_status end as status,
             count(*)::int as n,
             count(*) filter (where finished_at > now() - interval '24 hours')::int as n24,
             count(*) filter (where finished_at > now() - interval '7 days')::int as n7,
             max(finished_at) as last_done_at,
             min(started_at) as oldest_created_at,
             max(started_at) as newest_created_at
        from classified
       group by group_key, source_status, skip_reason
    `.execute(db)
}

export function updateTaskControlSessions(scope: TenantScope, input: { controlState: string; now: Date; taskIds: string[] }) {
  const db = scope.trx ?? resolveTenantConnection(scope.tenantId)

  return db
        .updateTable('agent_session')
        .set({
          status:
            input.controlState === 'active'
              ? 'active'
              : input.controlState === 'paused'
                ? 'paused'
                : 'cancelled',
          lock_status: 'idle',
          next_recheck_at: input.controlState === 'active' ? input.now : null,
          active_run_id: null,
          updated_at: input.now,
        } as any)
        .where('tenant_id', '=', scope.tenantId)
        .where('source_entity_type', '=', 'task')
        // Sessions of an external harness belong to its runner; resume must not make them due here.
        .where('session_type', '!=', 'external')
        .where('source_entity_id', 'in', input.taskIds)
        .execute()
}

export function readWorkCaptureTaskRuntimeRun(scope: TenantScope, taskId: string) {
  const db = scope.trx ?? resolveTenantConnection(scope.tenantId)

  return db
        .selectFrom('agent_session as session')
    .where('session.tenant_id', '=', scope.tenantId)
        .innerJoin('agent_session_run as run', 'run.session_id', 'session.id')
        .select('run.id')
        .where('run.tenant_id', '=', scope.tenantId)
        .where('session.source_entity_type', '=', 'task')
        .where('session.source_entity_id', '=', taskId)
        .executeTakeFirst()
}

export function agentRunHasLivenessSql(alias: string, minutes = repositoryAgentRuntimeAbandonAfterMinutes()) {
  const column = (name: string) => sql.ref(`${alias}.${name}`)
  const cutoff = sql`now()-make_interval(mins=>${minutes}::int)`
  return sql<boolean>`(
    GREATEST(${column('started_at')},${column('updated_at')},${column('lease_expires_at')}) >= ${cutoff}
    OR EXISTS (SELECT 1 FROM agent_session live_session
      WHERE live_session.tenant_id=${column('tenant_id')} AND live_session.id=${column('session_id')}
        AND live_session.active_run_id=${column('id')}
        AND GREATEST(live_session.updated_at,live_session.lock_expires_at,live_session.lock_acquired_at)>=${cutoff})
    OR EXISTS (SELECT 1 FROM agent_session_progress_event pulse
      WHERE pulse.tenant_id=${column('tenant_id')} AND pulse.session_id=${column('session_id')}
        AND pulse.event_payload->>'run_id'=${column('id')}::text AND pulse.created_at>=${cutoff})
    OR EXISTS (SELECT 1 FROM agent_session_step step
      WHERE step.tenant_id=${column('tenant_id')} AND step.run_id=${column('id')}
        AND GREATEST(step.created_at,step.started_at,step.completed_at)>=${cutoff})
    OR EXISTS (SELECT 1 FROM chat_turn turn WHERE turn.tenant_id=${column('tenant_id')}
      AND turn.id=${column('chat_turn_id')} AND turn.updated_at>=${cutoff})
  )`
}



export function abandonStaleAgentSessionRows(scope: TenantScope, minutes: number) {
  const db = scope.trx ?? resolveTenantConnection(scope.tenantId)
  const cutoff = sql`now()-make_interval(mins=>${minutes}::int)`
  return sql<{ runs: number; session_ids: string[] }>`
    WITH locked_sessions AS MATERIALIZED (
      SELECT s.id FROM agent_session s WHERE s.tenant_id=${scope.tenantId}::uuid
        AND ((s.status='active' AND GREATEST(s.updated_at,s.lock_expires_at,s.lock_acquired_at)<${cutoff})
          OR EXISTS (SELECT 1 FROM agent_session_run r WHERE r.tenant_id=s.tenant_id AND r.session_id=s.id
            AND ((r.finished_at IS NULL AND NOT ${agentRunHasLivenessSql('r',minutes)})
              OR (r.id=s.active_run_id AND r.stop_reason='abandoned' AND r.finished_at IS NOT NULL
                AND s.status IN ('active','yielding') AND GREATEST(s.updated_at,s.lock_expires_at,s.lock_acquired_at)<${cutoff}))))
      FOR UPDATE OF s SKIP LOCKED
    ), stale_runs AS MATERIALIZED (
      SELECT r.id FROM agent_session_run r JOIN locked_sessions s ON s.id=r.session_id
      WHERE r.tenant_id=${scope.tenantId}::uuid AND r.finished_at IS NULL
        AND NOT ${agentRunHasLivenessSql('r',minutes)}
      FOR UPDATE OF r SKIP LOCKED
    ), abandoned_runs AS (
      UPDATE agent_session_run r SET finished_at=now(),updated_at=now(),
        stop_reason=${'abandoned'},decision_state_after='abandoned'
      FROM stale_runs stale WHERE r.id=stale.id AND r.tenant_id=${scope.tenantId}::uuid
        AND r.finished_at IS NULL RETURNING r.id
    ), abandoned_sessions AS (
      UPDATE agent_session s SET status='abandoned',updated_at=now(),
        last_forced_yield_reason='abandoned_no_lease_or_heartbeat',
        lock_status='idle',active_run_id=NULL,lock_acquired_at=NULL,lock_expires_at=NULL
      WHERE s.tenant_id=${scope.tenantId}::uuid AND s.id IN (SELECT id FROM locked_sessions)
        AND s.status IN ('active','yielding')
        AND (s.next_recheck_at IS NULL OR s.next_recheck_at<=now())
        AND GREATEST(s.updated_at,s.lock_expires_at,s.lock_acquired_at)<${cutoff}
        AND (s.active_run_id IN (SELECT id FROM abandoned_runs)
          OR EXISTS (SELECT 1 FROM agent_session_run prior WHERE prior.tenant_id=s.tenant_id
            AND prior.id=s.active_run_id AND prior.stop_reason='abandoned' AND prior.finished_at IS NOT NULL)
          OR (s.status='active' AND (s.active_run_id IS NULL OR EXISTS (
            SELECT 1 FROM agent_session_run terminal WHERE terminal.tenant_id=s.tenant_id
              AND terminal.id=s.active_run_id AND terminal.finished_at IS NOT NULL))))
        AND NOT EXISTS (SELECT 1 FROM agent_session_run current_run
          WHERE current_run.tenant_id=s.tenant_id AND current_run.session_id=s.id
            AND current_run.finished_at IS NULL AND current_run.id NOT IN (SELECT id FROM abandoned_runs))
        AND NOT EXISTS (SELECT 1 FROM agent_session_progress_event pulse
          WHERE pulse.tenant_id=s.tenant_id AND pulse.session_id=s.id AND pulse.created_at>=${cutoff})
      RETURNING s.id
    ) SELECT (SELECT count(*)::int FROM abandoned_runs) AS runs,
      ARRAY(SELECT id FROM abandoned_sessions ORDER BY id) AS session_ids
  `.execute(db)
}

export function agentSessionVisibilityPredicate(
  sessionAlias: string,
  userId: string | null | undefined
) {
  return sql<boolean>`NOT EXISTS (SELECT 1 FROM user_settings private_binding
    WHERE private_binding.tenant_id=${sql.ref(`${sessionAlias}.tenant_id`)} AND private_binding.key='sara.proactive'
      AND private_binding.user_id IS DISTINCT FROM ${userId ?? null}::uuid
      AND (private_binding.value->>'session_id'=${sql.ref(`${sessionAlias}.id`)}::text
        OR private_binding.value->>'agent_id'=${sql.ref(`${sessionAlias}.agent_id`)}::text OR EXISTS (
        SELECT 1 FROM agent_subprocess_dispatch delegated WHERE delegated.tenant_id=private_binding.tenant_id
          AND delegated.child_session_id=${sql.ref(`${sessionAlias}.id`)}
          AND EXISTS (SELECT 1 FROM agent_session private_root WHERE private_root.tenant_id=private_binding.tenant_id
            AND private_root.id=delegated.root_session_id
            AND private_root.agent_id::text=private_binding.value->>'agent_id'))))`
}


export function readPrivateProactiveRuntimeForNonOwner(scope: TenantScope, input: { sessionId: string | null; runId: string | null; userId: string }) {
  let query = tenantSelect(scope, 'agent_session').select('id')
  if (input.sessionId) query = query.where('id', '=', input.sessionId)
  if (input.runId) query = query.where(sql<boolean>`EXISTS (SELECT 1 FROM agent_session_run run WHERE run.tenant_id=agent_session.tenant_id AND run.session_id=agent_session.id AND run.id=${input.runId}::uuid)`)
  return query.where(sql<boolean>`NOT (${agentSessionVisibilityPredicate('agent_session', input.userId)})`).executeTakeFirst()
}
const proactiveFreshnessPgUtc = (column: string) => sql<string>`to_char(${sql.ref(column)} AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`


export async function listChatWebCaptureStepsPage(scope: TenantScope, runIds: string[], toolKey: string, page: AgentSessionPageInput = {}) {
  const query = tenantSelect(scope, 'agent_session_step').where('run_id', 'in', runIds).where('tool_key', '=', toolKey).where('result_status', '=', 'success')
  const ids = await keysetPage({ query: query.select(['id', 'step_index']), key: ['step_index', 'id'], ...page })
  if (!ids.rows.length) return { rows: [], next: ids.next }
  const details = await query.select(['id', 'run_id', 'result_json']).where('id', 'in', ids.rows.map(row => row.id)).execute()
  const byId = new Map(details.map(row => [row.id, row]))
  return { rows: ids.rows.map(row => { const value = byId.get(row.id); if (!value) throw new Error('AGENT_SESSION_PAGE_DETAIL_UNAVAILABLE'); return value }), next: ids.next }
}


const chatTraceStepResultProjection = sql<unknown>`(
  SELECT CASE
    WHEN x.u IS NULL OR jsonb_typeof(x.u) <> 'object' OR jsonb_exists(x.u, 'tool_result') THEN x.o
    ELSE jsonb_build_object('tool_result', jsonb_build_object(
      'capability', jsonb_build_object('id', x.u #> '{capability,id}', 'version', x.u #> '{capability,version}'),
      'result', jsonb_build_object(
        'provenance', jsonb_build_object(
          'provider', x.u #> '{result,provenance,provider}',
          'connection_ref', x.u #> '{result,provenance,connection_ref}')),
      'suggested_sources', CASE WHEN jsonb_typeof(x.u -> 'suggested_sources') = 'array' THEN COALESCE((
        SELECT jsonb_agg(jsonb_build_object('kind', e.value -> 'kind', 'entity_id', e.value -> 'entity_id') ORDER BY e.ord)
        FROM jsonb_array_elements(x.u -> 'suggested_sources') WITH ORDINALITY AS e(value, ord)
        WHERE jsonb_typeof(e.value) = 'object' AND e.value ->> 'kind' = 'uconnector_connection'), '[]'::jsonb) END,
      'detected', jsonb_build_object('tool_broker_error', jsonb_build_object(
        'provider', x.u #> '{detected,tool_broker_error,provider}')),
      'error_code', x.u -> 'error_code'))
  END
  FROM (
    SELECT y.o AS o, CASE
      WHEN jsonb_typeof(y.o) <> 'object' THEN NULL
      WHEN NOT jsonb_exists(y.o, 'tool_result') THEN y.o
      WHEN jsonb_typeof(y.o -> 'tool_result') = 'object' THEN y.o -> 'tool_result'
      WHEN jsonb_typeof(y.o -> 'tool_result') = 'string' THEN (
        CASE
          WHEN NOT (strpos(y.tt, '"tool_result"') > 0
            OR strpos(y.tt, '"capability"') > 0
            OR strpos(y.tt, '"provenance"') > 0
            OR strpos(y.tt, '"suggested_sources"') > 0
            OR strpos(y.tt, '"tool_broker_error"') > 0
            OR strpos(y.tt, '"error_code"') > 0) THEN '{}'::jsonb
          WHEN pg_input_is_valid(y.tt, 'jsonb') THEN y.tt::jsonb
        END)
    END AS u
    FROM (SELECT agent_session_step.result_json AS o, CASE WHEN jsonb_typeof(agent_session_step.result_json -> 'tool_result') = 'string' THEN agent_session_step.result_json ->> 'tool_result' END AS tt OFFSET 0) y
    OFFSET 0
  ) x
)`



export async function listChatTraceStepDetailsPage(scope: TenantScope, runIds: string[], page: AgentSessionPageInput = {}) {
  const query = tenantSelect(scope, 'agent_session_step').where('run_id', 'in', runIds)
  const ids = await keysetPage({ query: query.select(['id', 'step_index']), key: ['step_index', 'id'], ...page })
  if (!ids.rows.length) return { rows: [], next: ids.next }
  const detail = query.select(['id', 'session_id', 'run_id', 'step_index', 'tool_key', 'result_status', 'input_json', 'normalized_input_json', 'error_json', 'created_at', 'completed_at']).where('id', 'in', ids.rows.map(row => row.id))
  let details
  try { details = await detail.select(chatTraceStepResultProjection.as('result_json')).execute() }
  catch (error) {
    console.warn('[chat] trace step projection failed; reading complete step results', error)
    details = await detail.select(sql<unknown>`agent_session_step.result_json`.as('result_json')).execute()
  }
  const byId = new Map(details.map(row => [row.id, row]))
  return { rows: ids.rows.map(row => { const value = byId.get(row.id); if (!value) throw new Error('AGENT_SESSION_PAGE_DETAIL_UNAVAILABLE'); return value }), next: ids.next }
}


export function listTaskStatusSessionsPage(scope: TenantScope, taskIds: string[], page: AgentSessionPageInput = {}) {
  const query = tenantSelect(scope, 'agent_session').select(['id', 'source_entity_id as task_id', 'status', 'updated_at']).where('source_entity_type', '=', 'task').where('source_entity_id', 'in', taskIds)
  return keysetPage({ query, key: [{ column: 'updated_at', direction: 'desc' }, 'id'], ...page })
}


export function listProactiveTaskLivenessSessionsPage(scope: TenantScope, taskId: string, userId: string, page: AgentSessionPageInput = {}) {
const db = scope.trx ?? resolveTenantConnection(scope.tenantId)
const query = db.selectFrom('agent_session').where('tenant_id', '=', scope.tenantId).select(['id', 'status', 'active_run_id', 'decision_state', 'created_at']).select(sql<boolean>`TRUE`.as('is_running'))
      .where('source_entity_type', '=', 'task').where('source_entity_id', '=', taskId)
      .where(agentSessionVisibilityPredicate('agent_session', userId))
      .where(sql<boolean>`EXISTS (SELECT 1 FROM agent_session_run live_run
        WHERE live_run.tenant_id=agent_session.tenant_id AND live_run.session_id=agent_session.id
          AND live_run.id=agent_session.active_run_id AND live_run.finished_at IS NULL
          AND ${agentRunHasLivenessSql('live_run')})`)
      .orderBy('created_at').orderBy('id')
return keysetPage({query, key:['created_at','id'], ...page}).then(result=>({rows:result.rows.map(({created_at,...row})=>row),next:result.next}))
}

export async function listProactiveFreshnessHistoryPage(scope: TenantScope, input: { runId: string; sessionId: string; approvalId?: string }, page: AgentSessionPageInput = {}) {
  const query = tenantSelect(scope, 'agent_session_step').where('run_id', '=', input.runId).where('session_id', '=', input.sessionId).where('completed_at', 'is not', null)
    .where(sql<boolean>`(${input.approvalId ?? null}::uuid IS NULL OR completed_at <= (SELECT created_at FROM action_log WHERE tenant_id=${scope.tenantId}::uuid AND id=${input.approvalId ?? null}::uuid))`)
  const ids = await keysetPage({ query: query.select(['id', 'completed_at']), key: ['completed_at', 'id'], ...page })
  if (!ids.rows.length) return { rows: [], next: ids.next }
  const details = await query.select(['id', 'tool_key', 'result_status', 'result_json']).select([
    proactiveFreshnessPgUtc('created_at').as('created_at'), proactiveFreshnessPgUtc('started_at').as('started_at'), proactiveFreshnessPgUtc('completed_at').as('completed_at')
  ]).where('id', 'in', ids.rows.map(row => row.id)).execute()
  const byId = new Map(details.map(row => [row.id, row]))
  return { rows: ids.rows.map(row => { const value = byId.get(row.id); if (!value) throw new Error('AGENT_SESSION_PAGE_DETAIL_UNAVAILABLE'); return value }), next: ids.next }
}


export async function listChatPositiveReadStepsPage(scope: TenantScope, input: { turnId: string; sessionId: string; runId: string }, page: AgentSessionPageInput = {}) {
  const db = scope.trx ?? resolveTenantConnection(scope.tenantId)
  const query = db.selectFrom('agent_session_step as step').where('step.tenant_id', '=', scope.tenantId)
    .innerJoin('agent_session_run as run', 'run.id', 'step.run_id').where('run.tenant_id', '=', scope.tenantId)
    .where('run.chat_turn_id', '=', input.turnId).where('step.session_id', '=', input.sessionId).where('step.run_id', '=', input.runId)
    .where('step.tool_key', '=', 'workspace_read').where('step.status', '=', 'completed')
  const ids = await keysetPage({ query: db.selectFrom(query.select('step.id as id').as('candidate')).selectAll(), key: 'id', ...page })
  if (!ids.rows.length) return { rows: [], next: ids.next }
  const detailQuery = query.select(['step.id', 'step.result_json']).where('step.id', 'in', ids.rows.map(row => row.id))
  const { rows } = await executeReadOnlyDatabaseQuery(db, detailQuery.compile(db))
  const byId = new Map(rows.map(row => [row.id, row]))
  return { rows: ids.rows.map(row => { const value = byId.get(row.id); if (!value) throw new Error('AGENT_SESSION_PAGE_DETAIL_UNAVAILABLE'); return value }), next: ids.next }
}


export function readActiveWorkDiscoveryPage(scope: TenantScope, input: { userId: string; wideAccess: boolean; after: RawBuilder<unknown>; limit: number }) {
 const db=scope.trx ?? resolveTenantConnection(scope.tenantId)
 const source=sql<import('../../services/ActiveWorkProjectionService').ActiveWorkProjectionRow>`(
          -- Ordinary work discovery excludes private Proactive work even for its owner.
          -- The dedicated Proactive and runtime-detail surfaces retain their owner access.
          WITH active AS (
            SELECT t.id::text AS id, 'chat_turn'::text AS source,
              CASE WHEN t.status IN ('queued','dispatching') THEN 'queued' ELSE 'running' END::text AS status,
              COALESCE(NULLIF(chat_agent.display_name, ''), NULLIF(chat_agent.name, ''), 'AI employee')::text AS who_label,
              COALESCE(NULLIF(th.title, ''), 'Chat turn')::text AS what_label,
              ('/chat?conversation=' || t.thread_id::text)::text AS href,
              CASE WHEN t.status IN ('queued','dispatching') THEN t.created_at ELSE COALESCE(chat_run.started_at,t.updated_at) END AS since_at, t.active_run_id::text AS run_id,
              CASE WHEN th.owner_user_id = ${input.userId} OR ${input.wideAccess} THEN ('/api/chat/threads/' || t.thread_id::text || '/cancel-active')::text ELSE NULL::text END AS stop_path,
              NULL::text AS reason,
              COALESCE(NULLIF(chat_owner.display_name,''), NULLIF(chat_owner.full_name,''), 'Workspace member')::text AS member_label,
              (th.owner_user_id = ${input.userId} OR t.requested_by_user_id = ${input.userId}) AS is_owner
            FROM chat_turn t JOIN chat_threads th ON th.tenant_id = t.tenant_id AND th.id = t.thread_id
              LEFT JOIN agent chat_agent ON chat_agent.tenant_id=t.tenant_id AND chat_agent.id=t.agent_id
              LEFT JOIN agent_session_run chat_run ON chat_run.tenant_id=t.tenant_id AND chat_run.id=t.active_run_id
              LEFT JOIN user_profiles chat_owner ON chat_owner.tenant_id=th.tenant_id AND chat_owner.user_id=COALESCE(t.requested_by_user_id,th.owner_user_id)
            WHERE t.tenant_id = ${scope.tenantId} AND ${repositoryOrdinaryChatThreadVisibility('th')} AND t.status IN ('queued','dispatching','running','background')
              AND (th.owner_user_id = ${input.userId} OR th.visibility = 'tenant' OR ${input.wideAccess})
            UNION ALL
            SELECT s.id::text, 'agent_session'::text,
              CASE WHEN s.decision_state='blocked' OR s.awaiting_input OR s.lock_status = 'yielding' OR s.next_recheck_at IS NOT NULL THEN 'waiting' ELSE 'running' END::text,
              COALESCE(NULLIF(session_agent.display_name,''), NULLIF(session_agent.name,''), 'AI employee')::text,
              COALESCE(NULLIF(s.focus_subtask_title,''), NULLIF(owned_task.title,''), NULLIF(session_thread.title,''), 'Agent session')::text,
              CASE WHEN s.source_entity_type='task' THEN ('/tasks?task=' || s.source_entity_id) WHEN s.source_entity_type='chat_thread' THEN ('/chat?conversation=' || s.source_entity_id) ELSE '/tasks' END::text,
              CASE WHEN s.decision_state='blocked' OR s.awaiting_input OR s.lock_status='yielding' THEN s.updated_at ELSE COALESCE(session_run.started_at,s.updated_at) END, s.active_run_id::text,
              CASE WHEN s.source_entity_type='agent_subprocess_dispatch' THEN ('/api/system/agent-runtime/subprocesses/' || s.source_entity_id || '/cancel')::text
                WHEN s.source_entity_type='task' THEN ('/api/tasks/' || s.source_entity_id || '/stop')
                WHEN s.source_entity_type='chat_thread' THEN CASE WHEN session_thread.id IS NOT NULL AND (session_thread.owner_user_id=${input.userId} OR ${input.wideAccess}) THEN ('/api/chat/threads/' || s.source_entity_id || '/cancel-active') ELSE NULL::text END
                ELSE ('/api/system/agent-runtime/sessions/' || s.id::text || '/cancel') END::text,
              CASE WHEN s.last_forced_yield_reason='principal_mail_output_blocked' THEN 'Principal mail output is blocked; waiting for owner action.' WHEN s.decision_state='blocked' OR s.awaiting_input OR s.lock_status = 'yielding' THEN 'Waiting for owner input.' WHEN s.next_recheck_at IS NOT NULL THEN 'Waiting for scheduled recheck.' ELSE NULL END::text,
              COALESCE(NULLIF(session_task_owner.display_name,''), NULLIF(session_task_owner.full_name,''), NULLIF(session_run_owner.display_name,''), NULLIF(session_run_owner.full_name,''), NULLIF(session_thread_owner.display_name,''), NULLIF(session_thread_owner.full_name,''), 'Workspace member')::text,
              COALESCE(CASE WHEN s.source_entity_type='task' THEN EXISTS (SELECT 1 FROM user_profiles task_owner WHERE task_owner.tenant_id=owned_task.tenant_id AND task_owner.id IN (owned_task.created_by_user_profile_id,owned_task.assignee_user_profile_id) AND task_owner.user_id=${input.userId})
                WHEN s.source_entity_type='chat_thread' THEN session_thread.owner_user_id=${input.userId} OR session_chat_turn.requested_by_user_id=${input.userId}
                ELSE COALESCE(session_task_owner.user_id,session_thread.owner_user_id,session_run_owner.user_id)=${input.userId} END, false)::boolean
            FROM agent_session s LEFT JOIN task owned_task ON owned_task.tenant_id=s.tenant_id AND owned_task.id=s.source_entity_id AND s.source_entity_type='task'
              LEFT JOIN agent session_agent ON session_agent.tenant_id=s.tenant_id AND session_agent.id=s.agent_id
              LEFT JOIN chat_threads session_thread ON session_thread.tenant_id=s.tenant_id AND session_thread.id=s.source_entity_id AND s.source_entity_type='chat_thread'
              LEFT JOIN agent_session_run session_run ON session_run.tenant_id=s.tenant_id AND session_run.id=s.active_run_id
              LEFT JOIN user_profiles session_task_owner ON session_task_owner.tenant_id=owned_task.tenant_id AND session_task_owner.id=COALESCE(owned_task.assignee_user_profile_id,owned_task.created_by_user_profile_id)
              LEFT JOIN user_profiles session_thread_owner ON session_thread_owner.tenant_id=session_thread.tenant_id AND session_thread_owner.user_id=session_thread.owner_user_id
              LEFT JOIN chat_turn session_chat_turn ON session_chat_turn.tenant_id=session_run.tenant_id AND session_chat_turn.id=session_run.chat_turn_id
              LEFT JOIN chat_threads session_run_thread ON session_run_thread.tenant_id=session_chat_turn.tenant_id AND session_run_thread.id=session_chat_turn.thread_id
              LEFT JOIN user_profiles session_run_owner ON session_run_owner.tenant_id=session_chat_turn.tenant_id AND session_run_owner.user_id=COALESCE(session_chat_turn.requested_by_user_id,session_run_thread.owner_user_id)
            WHERE s.tenant_id=${scope.tenantId} AND ${agentSessionVisibilityPredicate('s', null)}
              AND ((s.status='active' AND (s.lock_status IN ('processing','yielding') OR s.awaiting_input OR s.next_recheck_at IS NOT NULL)) OR (s.status IN ('failed','blocked') AND s.decision_state='blocked' AND s.awaiting_input))
              AND ((s.source_entity_type='chat_thread' AND (session_thread.owner_user_id=${input.userId} OR session_thread.visibility='tenant' OR ${input.wideAccess})) OR (s.source_entity_type<>'chat_thread' AND (${input.wideAccess} OR EXISTS (SELECT 1 FROM task owned_task2 JOIN user_profiles up ON up.tenant_id=owned_task2.tenant_id AND up.id IN (owned_task2.created_by_user_profile_id,owned_task2.assignee_user_profile_id) WHERE owned_task2.tenant_id=s.tenant_id AND owned_task2.id=s.source_entity_id AND up.user_id=${input.userId}) OR EXISTS (SELECT 1 FROM agent_session_run sr JOIN chat_turn ct ON ct.tenant_id=sr.tenant_id AND ct.id=sr.chat_turn_id JOIN chat_threads cht ON cht.tenant_id=ct.tenant_id AND cht.id=ct.thread_id WHERE sr.tenant_id=s.tenant_id AND sr.session_id=s.id AND (ct.requested_by_user_id=${input.userId} OR cht.owner_user_id=${input.userId}) AND (cht.owner_user_id=${input.userId} OR cht.visibility='tenant')))))
            UNION ALL
            SELECT t.id::text, 'task'::text,
              CASE WHEN task_session.decision_state='blocked' OR task_session.awaiting_input OR task_session.lock_status='yielding' OR task_session.next_recheck_at IS NOT NULL OR t.control_state IN ('paused','waiting','blocked') OR t.waiting_since IS NOT NULL THEN 'waiting' WHEN t.status='backlog' OR t.status='todo' THEN 'queued' ELSE 'running' END::text,
              COALESCE(NULLIF(task_agent.display_name,''), NULLIF(task_agent.name,''), 'AI employee')::text,
              t.title::text, ('/tasks?task=' || t.id::text)::text,
              CASE WHEN task_session.decision_state='blocked' OR task_session.awaiting_input OR task_session.lock_status='yielding' OR task_session.next_recheck_at IS NOT NULL OR t.control_state IN ('paused','waiting','blocked') OR t.waiting_since IS NOT NULL THEN COALESCE(t.waiting_since,t.paused_at,task_session.session_updated_at,t.updated_at) ELSE COALESCE(task_session.run_started_at,task_trigger.last_dispatched_at,t.updated_at,t.created_at) END,
              task_session.active_run_id::text,
              ('/api/tasks/' || t.id::text || '/stop')::text,
              CASE WHEN task_session.last_forced_yield_reason='principal_mail_output_blocked' THEN 'Principal mail output is blocked; waiting for owner action.' WHEN task_session.decision_state='blocked' OR task_session.awaiting_input OR task_session.lock_status='yielding' OR task_session.next_recheck_at IS NOT NULL OR t.control_state IN ('paused','waiting','blocked') OR t.waiting_since IS NOT NULL THEN 'Waiting on a task dependency or owner action.' ELSE NULL END::text,
              COALESCE(NULLIF(task_owner.display_name,''), NULLIF(task_owner.full_name,''), 'Workspace member')::text,
              COALESCE(task_creator.user_id=${input.userId} OR task_assignee.user_id=${input.userId}, false) AS is_owner
            FROM task t LEFT JOIN agent task_agent ON task_agent.tenant_id=t.tenant_id AND task_agent.id=t.assigned_agent_id
              LEFT JOIN user_profiles task_creator ON task_creator.tenant_id=t.tenant_id AND task_creator.id=t.created_by_user_profile_id
              LEFT JOIN user_profiles task_assignee ON task_assignee.tenant_id=t.tenant_id AND task_assignee.id=t.assignee_user_profile_id
              LEFT JOIN user_profiles task_owner ON task_owner.tenant_id=t.tenant_id AND task_owner.id=COALESCE(t.assignee_user_profile_id,t.created_by_user_profile_id)
              LEFT JOIN LATERAL (
                SELECT s.active_run_id, s.awaiting_input, s.decision_state, s.lock_status, s.next_recheck_at, s.last_forced_yield_reason, s.updated_at AS session_updated_at, session_run.started_at AS run_started_at
                FROM agent_session s LEFT JOIN agent_session_run session_run ON session_run.tenant_id=s.tenant_id AND session_run.id=s.active_run_id
                WHERE s.tenant_id=t.tenant_id AND s.source_entity_type='task' AND s.source_entity_id=t.id AND (s.status='active' OR (s.status IN ('failed','blocked') AND s.decision_state='blocked' AND s.awaiting_input))
                ORDER BY s.updated_at DESC LIMIT 1
              ) task_session ON TRUE
              LEFT JOIN LATERAL (
                SELECT dispatch_record.last_dispatched_at FROM ai_employee_task_trigger dispatch_record
                WHERE dispatch_record.tenant_id=t.tenant_id AND dispatch_record.task_id=t.id AND dispatch_record.agent_id=t.assigned_agent_id
                ORDER BY dispatch_record.updated_at DESC LIMIT 1
              ) task_trigger ON TRUE
            WHERE t.tenant_id=${scope.tenantId} AND t.deleted_at IS NULL AND t.stopped_at IS NULL
              AND t.assigned_agent_id IS NOT NULL AND t.status IN ('backlog','todo','in_progress')
              AND (${input.wideAccess} OR EXISTS (SELECT 1 FROM user_profiles up WHERE up.tenant_id=t.tenant_id AND up.id IN (t.created_by_user_profile_id,t.assignee_user_profile_id) AND up.user_id=${input.userId}))
            UNION ALL
            SELECT r.id::text, 'evidence_research_run'::text,
              CASE WHEN r.status='queued' THEN 'queued' WHEN r.status='waiting_for_user' THEN 'waiting' ELSE 'running' END::text,
              CASE WHEN r.user_id=${input.userId} THEN 'You' ELSE 'Workspace' END::text,
              COALESCE(NULLIF(r.progress_label,''), NULLIF(r.question,''), 'Research run')::text,
              CASE WHEN r.thread_id IS NULL THEN '/research' ELSE ('/chat?conversation=' || r.thread_id::text) END::text,
              CASE WHEN r.status='queued' THEN r.created_at WHEN r.status='waiting_for_user' THEN r.updated_at ELSE COALESCE(r.started_at,r.updated_at) END, COALESCE(r.workplanner_run_id,r.tool_broker_run_id)::text,
              ('/api/evidence-research/runs/' || r.id::text || '/cancel')::text,
              CASE WHEN r.status='waiting_for_user' THEN 'Waiting for your input.' ELSE NULL END::text,
              COALESCE(NULLIF(research_owner.display_name,''), NULLIF(research_owner.full_name,''), 'Workspace member')::text,
              COALESCE(r.user_id=${input.userId}, false) AS is_owner
            FROM evidence_research_run r LEFT JOIN chat_threads research_thread ON research_thread.tenant_id=r.tenant_id AND research_thread.id=r.thread_id
              LEFT JOIN user_profiles research_owner ON research_owner.tenant_id=r.tenant_id AND research_owner.user_id=r.user_id
            WHERE r.tenant_id=${scope.tenantId} AND r.status IN ('queued','running','waiting_for_user')
              AND (r.thread_id IS NULL OR ${repositoryOrdinaryChatThreadVisibility('research_thread')})
              AND (${input.wideAccess} OR r.user_id=${input.userId})
            UNION ALL
            SELECT j.id::text, 'communication_rebuild_job'::text,
              CASE WHEN j.status='pending' THEN 'queued' ELSE 'running' END::text,
              CASE WHEN j.user_id=${input.userId} THEN 'You' ELSE 'Workspace' END::text,
              'Communication rebuild'::text, '/settings/communication'::text,
              CASE WHEN j.status='pending' THEN j.created_at ELSE COALESCE(j.started_at,j.updated_at) END, NULL::text,
              CASE WHEN j.user_id=${input.userId} OR ${input.wideAccess} THEN ('/api/communication/rebuild/jobs/' || j.id::text || '/cancel')::text ELSE NULL::text END, NULL::text,
              COALESCE(NULLIF(rebuild_owner.display_name,''), NULLIF(rebuild_owner.full_name,''), 'Workspace member')::text,
              (j.user_id=${input.userId}) AS is_owner
            FROM communication_rebuild_job j LEFT JOIN user_profiles rebuild_owner ON rebuild_owner.tenant_id=j.tenant_id AND rebuild_owner.user_id=j.user_id
            WHERE j.tenant_id=${scope.tenantId} AND j.status IN ('pending','running') AND (${input.wideAccess} OR j.user_id=${input.userId})
            UNION ALL
            SELECT j.id::text, 'asset_processing_jobs'::text,
              CASE WHEN j.status='pending' THEN 'queued' ELSE 'running' END::text,
              CASE WHEN a.owner_id=${input.userId} THEN 'You' ELSE 'Workspace' END::text,
              COALESCE(NULLIF(a.title,''), a.original_filename, 'Asset processing')::text,
              ('/assets?asset=' || a.id::text)::text,
              CASE WHEN j.status='pending' THEN j.created_at ELSE COALESCE(j.started_at,j.updated_at) END, NULL::text,
              CASE WHEN a.owner_id=${input.userId} OR ${input.wideAccess} THEN ('/api/assets/processing-jobs/' || j.id::text || '/cancel')::text ELSE NULL::text END, NULL::text,
              COALESCE(NULLIF(asset_owner.display_name,''), NULLIF(asset_owner.full_name,''), 'Workspace member')::text,
              COALESCE(a.owner_id=${input.userId}, false) AS is_owner
            FROM asset_processing_jobs j JOIN assets a ON a.tenant_id=j.tenant_id AND a.id=j.asset_id
              LEFT JOIN user_profiles asset_owner ON asset_owner.tenant_id=a.tenant_id AND asset_owner.user_id=a.owner_id
            WHERE j.tenant_id=${scope.tenantId} AND j.job_type IN ('text_extract','ocr') AND j.status IN ('pending','running') AND (${input.wideAccess} OR a.owner_id=${input.userId})
            UNION ALL
            SELECT o.id::text, 'artifact_render_operation'::text,
              CASE WHEN o.state='queued' THEN 'queued' ELSE 'running' END::text,
              CASE WHEN o.created_by_user_id=${input.userId} THEN 'You' ELSE 'Workspace' END::text,
              'Artifact render'::text, ('/artifacts/' || o.artifact_id::text)::text,
              CASE WHEN o.state='queued' THEN o.created_at ELSE COALESCE(o.started_at,o.updated_at) END, o.causative_run_id::text,
              ('/api/artifact-operations/' || o.id::text || '/cancel')::text, NULL::text,
              COALESCE(NULLIF(artifact_owner.display_name,''), NULLIF(artifact_owner.full_name,''), 'Workspace member')::text,
              COALESCE(o.created_by_user_id=${input.userId}, false) AS is_owner
            FROM artifact_render_operation o LEFT JOIN user_profiles artifact_owner ON artifact_owner.tenant_id=o.tenant_id AND artifact_owner.user_id=o.created_by_user_id
            WHERE o.tenant_id=${scope.tenantId} AND o.state IN ('queued','running') AND (${input.wideAccess} OR o.created_by_user_id=${input.userId})
          )
          SELECT active.* FROM active WHERE ${input.after}
          ORDER BY active.since_at DESC, active.source ASC, active.id ASC)`
 const query=db.selectFrom(source.as('discovery')).selectAll()
 return keysetPage({ query, key: [{column:'since_at',direction:'desc'}, 'source','id'], size: input.limit + 1 })
}

export function readCompletedWorkDiscoveryPage(scope: TenantScope, input: {
  userId: string; wideAccess: boolean; after: RawBuilder<unknown>; limit: number; source?: 'automation_run'; routineRunId?: string
}) {
 const db=scope.trx ?? resolveTenantConnection(scope.tenantId)
 type CompletedRow = import('../../services/ActiveWorkProjectionService').CompletedWorkItem & { closed_at: Date | string; closed_at_token?: string }
 const routineOnly = input.source === 'automation_run'
 const exactRun = routineOnly ? input.routineRunId : undefined
 const source=sql<CompletedRow>`(
        WITH ${routineOnly ? sql`` : sql`presentation_status AS MATERIALIZED (
          SELECT DISTINCT ON (job.metadata_json #>> '{artifact,revision_ref}')
            job.metadata_json #>> '{artifact,revision_ref}' AS revision_ref, job.status
          FROM ai_knowledge_job job
          WHERE job.tenant_id=${scope.tenantId}::uuid AND job.user_id=${input.userId}::uuid
            AND job.job_type='audio_presentation' AND job.status IN('done','partial')
          ORDER BY job.metadata_json #>> '{artifact,revision_ref}', job.created_at DESC, job.id DESC
        ),`} direct (id,source,title,result,company_label,kind,who_label,closed_at,href,entity_keys,held,partial) AS (
          ${routineOnly ? sql`` : sql`
          SELECT COALESCE(r.id,t.id)::text AS id, CASE WHEN r.id IS NULL THEN 'task' ELSE 'task_result' END::text AS source, t.title,
            COALESCE(NULLIF(r.content,''), NULLIF(r.title,'')) AS result,
            c.name AS company_label, 'task'::text AS kind,
            COALESCE(NULLIF(a.display_name,''),NULLIF(a.name,''),NULLIF(u.display_name,''),NULLIF(u.full_name,'')) AS who_label,
            COALESCE(t.completed_at,r.created_at,t.updated_at) AS closed_at,
            ('/tasks?task=' || t.id::text) AS href,
            ARRAY['task_result:' || r.id::text,'task:' || t.id::text]::text[] AS entity_keys,
            COALESCE(t.status='review' OR r.status='draft',false) AS held, false AS partial
          FROM task t
          LEFT JOIN LATERAL (SELECT tr.* FROM task_result tr WHERE tr.tenant_id=t.tenant_id AND tr.task_id=t.id AND tr.deleted_at IS NULL
            ORDER BY tr.created_at DESC,tr.id DESC LIMIT 1) r ON true
          LEFT JOIN company c ON c.tenant_id=t.tenant_id AND c.id=t.company_id
          LEFT JOIN agent a ON a.tenant_id=r.tenant_id AND a.id=r.created_by_agent_id
          LEFT JOIN user_profiles u ON u.tenant_id=r.tenant_id AND u.id=r.created_by_user_profile_id
          WHERE t.tenant_id=${scope.tenantId} AND t.deleted_at IS NULL
            AND (t.status IN('done','review') OR r.status='draft')
            AND (${input.wideAccess} OR EXISTS(SELECT 1 FROM user_profiles owner WHERE owner.tenant_id=t.tenant_id
              AND owner.id IN(t.created_by_user_profile_id,t.assignee_user_profile_id) AND owner.user_id=${input.userId}))
          UNION ALL
          SELECT rev.id::text, 'artifact_revision', a.title, COALESCE(NULLIF(a.summary,''),NULLIF(owner_task.content,'')), owner_task.company_label,
            a.artifact_type, COALESCE(NULLIF(creator.display_name,''),NULLIF(creator.name,'')),
            CASE WHEN ready.is_completed THEN ready.closed_at ELSE delivered.completed_at END, COALESCE(owner_task.href,origin.href), ARRAY['artifact_revision:' || rev.id::text,'artifact_instance:' || a.id::text]::text[], COALESCE(owner_task.held,false),
            CASE WHEN presentation.status='partial' THEN true
              WHEN ready.is_completed THEN ready.partial ELSE NULL::boolean END
          FROM artifact_instance a JOIN artifact_revision rev ON rev.tenant_id=a.tenant_id AND rev.id=a.current_revision_id
          LEFT JOIN LATERAL (SELECT operation.id,operation.requested_formats_json FROM artifact_render_operation operation
            WHERE operation.tenant_id=a.tenant_id AND operation.revision_id=rev.id
            ORDER BY operation.created_at DESC,operation.id DESC LIMIT 1) operation ON true
          JOIN LATERAL (SELECT MAX(o.updated_at) FILTER (WHERE o.state IN('ready','failed')) AS closed_at,
            COALESCE(BOOL_OR(o.state<>'ready'),false) AS partial,
            COALESCE(BOOL_OR(o.state='ready') AND BOOL_AND(o.state IN('ready','failed')) AND operation.id IS NOT NULL
              AND NOT EXISTS(SELECT 1 FROM jsonb_array_elements_text(operation.requested_formats_json) requested(format)
                WHERE NOT EXISTS(SELECT 1 FROM artifact_output requested_output WHERE requested_output.tenant_id=a.tenant_id
                  AND requested_output.revision_id=rev.id AND requested_output.role='primary' AND requested_output.format=requested.format)),false) AS is_completed
            FROM artifact_output o WHERE o.tenant_id=a.tenant_id AND o.revision_id=rev.id AND o.role='primary') ready ON true
          JOIN LATERAL (SELECT MAX(notification.created_at) AS completed_at FROM user_notification notification
            WHERE notification.tenant_id=a.tenant_id AND notification.user_id=${input.userId}
              AND notification.type IN('result.ready','audio_presentation.finished')
              AND notification.entity_type='artifact_revision' AND notification.entity_id=rev.id) delivered ON true
          LEFT JOIN agent creator ON creator.tenant_id=a.tenant_id AND creator.id=a.created_by_agent_id
          LEFT JOIN presentation_status presentation ON presentation.revision_ref=rev.id::text
          LEFT JOIN LATERAL (SELECT '/chat?conversation=' || th.id::text AS href
            FROM agent_session session JOIN chat_threads th ON th.tenant_id=session.tenant_id AND th.id=session.source_entity_id
            WHERE session.tenant_id=a.tenant_id AND session.id=rev.causative_session_id AND session.source_entity_type='chat_thread'
              AND (th.owner_user_id=${input.userId} OR th.visibility='tenant' OR ${input.wideAccess})) origin ON true
          LEFT JOIN LATERAL (SELECT tr.id AS result_id,linked.id AS task_id,tr.content,c.name AS company_label,
            '/tasks?task=' || linked.id::text AS href, (linked.status='review' OR tr.status='draft') AS held
            FROM artifact_relation rel JOIN task_result tr ON tr.tenant_id=rel.tenant_id
              AND ((rel.from_kind='task_result' AND tr.id=rel.from_id AND rel.to_kind='artifact_revision' AND rel.to_id=rev.id)
                OR (rel.to_kind='task_result' AND tr.id=rel.to_id AND rel.from_kind='artifact_revision' AND rel.from_id=rev.id))
            JOIN task linked ON linked.tenant_id=tr.tenant_id AND linked.id=tr.task_id
            LEFT JOIN company c ON c.tenant_id=linked.tenant_id AND c.id=linked.company_id
            WHERE rel.tenant_id=a.tenant_id AND tr.deleted_at IS NULL AND linked.deleted_at IS NULL
              AND (linked.status IN('done','review') OR tr.status='draft')
              AND tr.id=(SELECT latest.id FROM task_result latest WHERE latest.tenant_id=linked.tenant_id AND latest.task_id=linked.id
                AND latest.deleted_at IS NULL ORDER BY latest.created_at DESC,latest.id DESC LIMIT 1)
              AND (${input.wideAccess} OR EXISTS(SELECT 1 FROM user_profiles owner WHERE owner.tenant_id=linked.tenant_id
                AND owner.id IN(linked.created_by_user_profile_id,linked.assignee_user_profile_id) AND owner.user_id=${input.userId}))
            ORDER BY tr.created_at DESC,tr.id DESC LIMIT 1) owner_task ON true
          WHERE a.tenant_id=${scope.tenantId} AND a.owner_user_id=${input.userId} AND a.deleted_at IS NULL
            AND (ready.is_completed OR delivered.completed_at IS NOT NULL)
          UNION ALL
          SELECT r.id::text,'evidence_research_run',r.question,NULLIF(r.report_markdown,''),NULL::text,'research',
            NULL::text,COALESCE(r.completed_at,r.updated_at),
            CASE WHEN r.report_note_id IS NOT NULL THEN '/notes?note=' || r.report_note_id::text
              WHEN r.thread_id IS NOT NULL THEN '/chat?conversation=' || r.thread_id::text ELSE NULL END,
            ARRAY['evidence_research_run:' || r.id::text]::text[],false,(r.status='completed_with_warnings')
          FROM evidence_research_run r WHERE r.tenant_id=${scope.tenantId} AND r.user_id=${input.userId}
            AND r.status IN('completed','completed_with_warnings')
          UNION ALL`}
          SELECT r.id::text,'automation_run'::text,a.name,NULLIF(result.summary_text,''),NULL::text,'routine'::text,
            COALESCE(NULLIF(holder.display_name,''),NULLIF(holder.name,'')),r.finished_at,
            CASE WHEN routine.is_routine THEN '/work?routine=' || a.id::text ELSE '/automations/' || a.id::text || '/builder' END,ARRAY['automation_run:' || r.id::text]::text[],false,(r.status='partial')
          FROM automation_run r JOIN automation a ON a.tenant_id=r.tenant_id AND a.id=r.automation_id
          LEFT JOIN agent holder ON holder.tenant_id=a.tenant_id AND holder.id=a.holder_agent_id
          CROSS JOIN LATERAL (SELECT EXISTS(SELECT 1 FROM automation_trigger t WHERE t.automation_id=a.id AND t.cadence IS NOT NULL) AS is_routine) routine
          LEFT JOIN LATERAL (SELECT f.id,f.summary_text FROM workflow_result_artifact f
            WHERE f.tenant_id=r.tenant_id AND f.automation_run_id=r.id ORDER BY f.created_at DESC,f.id DESC LIMIT 1) result ON true
          WHERE r.tenant_id=${scope.tenantId} AND r.status IN('success','partial') AND r.finished_at IS NOT NULL
            ${exactRun ? sql`AND r.id=${exactRun}::uuid AND a.signoff_user_id=${input.userId}::uuid
              AND NOT EXISTS (SELECT 1 FROM automation_graph g WHERE g.automation_id=a.id
                AND g.graph_json #>> '{metadata,routine_deleted_at}' IS NOT NULL)
              AND NOT EXISTS (SELECT 1 FROM object_ref policy WHERE policy.tenant_id=r.tenant_id
                AND (policy.no_ai_usage OR policy.deleted_at IS NOT NULL
                  OR (policy.visibility_scope <> 'tenant' AND policy.owner_user_id IS DISTINCT FROM ${input.userId}::uuid))
                AND ((policy.object_type IN ('routine','automation') AND policy.object_id=a.id)
                  OR (policy.object_type='automation_run' AND policy.object_id=r.id)
                  OR (policy.object_type='workflow_result_artifact' AND policy.object_id=result.id)))`
              : sql`AND r.user_id=${input.userId} AND (r.run_kind='main' OR NOT routine.is_routine)`}
        ), notification_records AS (
          SELECT n.* FROM user_notification n WHERE n.tenant_id=${scope.tenantId} AND n.user_id=${input.userId}
            AND n.type IN('result.ready','audio_presentation.finished')
            ${exactRun ? sql`AND n.entity_type='automation_run' AND n.entity_id=${exactRun}::uuid
              AND NOT EXISTS (SELECT 1 FROM object_ref policy WHERE policy.tenant_id=n.tenant_id
                AND policy.object_type IN ('notification','user_notification') AND policy.object_id=n.id
                AND (policy.no_ai_usage OR policy.deleted_at IS NOT NULL))` : sql``}
        ), notifications AS (
          SELECT DISTINCT ON (entity_type,COALESCE(entity_id::text,id::text)) * FROM notification_records
          ${routineOnly ? sql`WHERE entity_type='automation_run'` : sql``}
          ORDER BY entity_type,COALESCE(entity_id::text,id::text),created_at DESC,id DESC
        ), completed AS (
          SELECT d.id,d.source,d.title,
            ${exactRun ? sql`COALESCE(d.result,NULLIF(n.body,''))` : sql`CASE
              WHEN d.source='artifact_revision' AND d.partial IS NOT NULL THEN d.result
              ELSE COALESCE(NULLIF(n.body,''),d.result) END`} AS result,d.company_label,d.kind,d.who_label,
            d.closed_at,COALESCE(NULLIF(n.href,'/work'),d.href) AS href,
            COALESCE((SELECT array_agg(match.id::text) FROM notification_records match WHERE (match.entity_type || ':' || match.entity_id::text)=ANY(d.entity_keys)),ARRAY[]::text[]) AS notification_ids,d.held,
            CASE WHEN d.source='artifact_revision' THEN COALESCE(d.partial,(n.metadata->>'outcome'='partial') IS TRUE)
              ELSE d.partial OR (n.metadata->>'outcome'='partial') IS TRUE END AS partial
          FROM direct d LEFT JOIN LATERAL (SELECT n.body,n.href,n.metadata FROM notifications n
            WHERE (n.entity_type || ':' || n.entity_id::text)=ANY(d.entity_keys) ORDER BY n.created_at DESC,n.id DESC LIMIT 1) n ON true
          ${exactRun ? sql`` : sql`UNION ALL
          SELECT COALESCE(n.entity_id::text,n.id::text),COALESCE(n.entity_type,'result'),n.title,n.body,NULL::text,
            'result',NULL::text,n.created_at,NULLIF(n.href,'/work'),ARRAY(SELECT record.id::text FROM notification_records record WHERE
              (record.entity_type IS NOT DISTINCT FROM n.entity_type) AND COALESCE(record.entity_id::text,record.id::text)=COALESCE(n.entity_id::text,n.id::text)),
            false,(n.metadata->>'outcome'='partial') IS TRUE FROM notifications n
          WHERE NOT EXISTS(SELECT 1 FROM direct d WHERE (n.entity_type || ':' || n.entity_id::text)=ANY(d.entity_keys))`}
        ) SELECT completed.*, to_char(completed.closed_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS closed_at_token, EXISTS(SELECT 1 FROM notification_records test_notification
          WHERE test_notification.id::text=ANY(completed.notification_ids)
            AND test_notification.metadata->>'origin' IN('acceptance','lane_test')) AS is_test
        FROM completed WHERE ${input.after}
        ORDER BY completed.closed_at DESC,completed.source ASC,completed.id ASC)`
 const size = input.limit + 1
 if (routineOnly) {
   // Keep the Work cursor's lookahead and put the measurement marker before the outer SELECT.
   if (!Number.isInteger(size) || size < 1 || size > MAX_PAGE_SIZE) {
     throw new Error(`Page size must be an integer between 1 and ${MAX_PAGE_SIZE}`)
   }
   const page = sql<CompletedRow>`/* proactive_completed_routine_projection_v2 */
     SELECT discovery.* FROM ${source} AS discovery
     ORDER BY closed_at DESC NULLS LAST,source ASC NULLS LAST,id ASC NULLS LAST
     LIMIT ${size + 1}`
   return executeReadOnlyDatabaseQuery(db, page.compile(db)).then(({ rows }) => ({ rows: rows.slice(0, size) }))
 }
 const query=db.selectFrom(source.as('discovery')).selectAll()
 return keysetPage({ query, key: [{column:'closed_at',direction:'desc'}, 'source','id'], size })
}

export function readTaskListWithRuntimePage(
  scope: TenantScope,
  input: {
    where: RawBuilder<unknown>
    companyScopeJoin: RawBuilder<unknown>
    sortColumn: RawBuilder<unknown>
    direction: RawBuilder<unknown>
    pageSize: number
    offset: number
    fileVisibility: RawBuilder<boolean>
  },
  page: AgentSessionPageInput = {}
) {
 const db=scope.trx ?? resolveTenantConnection(scope.tenantId)
 const source=sql<import('../../services/TaskReadModelService').TaskReadModelRow & { __page_order: string }>`(
      with task_page as (
      select row_number() over (ORDER BY ${input.sortColumn} ${input.direction} NULLS LAST, task.id ASC) as __page_order,
        task.id,
        task.tenant_id,
        task.parent_task_id,
        task.title,
        handover_capture.raw_text as capture_raw_text,
        task.description,
        task.status,
        task.status_id,
        ${taskStatusGroupSql} as status_group,
        ${taskStatusLabelSql} as status_label,
        task.waiting_reason,
        task.closed_reason,
        case when task.review_state = 'not_reviewed' then
          jsonb_build_object('origin_kind', task.origin_kind, 'origin_ref', task.origin_ref)
        end as not_reviewed,
        (
          select jsonb_build_object(
            'total', count(*),
            'met', count(*) filter (where criterion.met),
            'with_evidence', count(criterion.evidence_text)
          )
          from task_acceptance_criterion as criterion
          where criterion.tenant_id = task.tenant_id and criterion.task_id = task.id
        ) as acceptance,
        task.blocked_reason as blocked,
        task.priority,
        task.control_state,
        COALESCE((to_jsonb(task)->>'runs_per_day_limit')::bigint,10) AS runs_per_day_limit,
        -- Storage and the canonical pre-start guard must be published together.
        (to_jsonb(task) ? 'runs_per_day_limit') AS runs_per_day_limit_active,
        (SELECT count(*)::int FROM agent_session_run daily_run JOIN agent_session daily_session
          ON daily_session.tenant_id=daily_run.tenant_id AND daily_session.id=daily_run.session_id
          WHERE daily_session.tenant_id=task.tenant_id AND daily_session.source_entity_type='task'
            AND daily_session.source_entity_id=task.id
            AND daily_run.started_at >= (date_trunc('day',statement_timestamp() AT TIME ZONE run_clock.timezone) AT TIME ZONE run_clock.timezone)
            AND daily_run.started_at < ((date_trunc('day',statement_timestamp() AT TIME ZONE run_clock.timezone)+interval '1 day') AT TIME ZONE run_clock.timezone)
        ) AS runs_today_count,
        task.start_date,
        task.effort_minutes,
        task.due_date,
        task.waiting_for_person_name,
        task.completed_at,
        task.created_at,
        task.updated_at,
        task.assignee_user_profile_id,
        task_user.display_name as user_display_name,
        task_user.full_name as user_full_name,
        task_user.email as user_email,
        task_user.avatar_url as user_avatar_url,
        task.assigned_agent_id,
        task_agent.display_name as agent_display_name,
        task_agent.name as agent_name,
        task_agent.role_name as agent_role_name,
        task_agent.role as agent_role,
        task_agent.avatar_url as agent_avatar_url,
        task.project_id,
        project.name as project_name,
        task.company_id,
        company.name as company_name,
        person.id as person_id,
        nullif(btrim(concat_ws(' ', person.first_name, person.last_name)), '') as person_name,
        task.board_id,
        task.area_id,
        task.category_id,
        task.milestone_id,
        board.name as board_name,
        task.initiative_id,
        initiative.name as initiative_name,
        hat.id as hat_id,
        hat.name as hat_name,
        hat.is_system as hat_is_system,
        (
          select count(*)::bigint
          from task_subtask
          where task_subtask.task_id = task.id
            and task_subtask.tenant_id = task.tenant_id
        ) as subtask_total,
        (
          select count(*)::bigint
          from task_subtask
          where task_subtask.task_id = task.id
            and task_subtask.tenant_id = task.tenant_id
            and (task_subtask.completed = true or task_subtask.status = 'completed')
        ) as completed_subtask_count
      from task
      ${input.companyScopeJoin}
      ${taskStatusJoin}
      left join work_capture as handover_capture
        on handover_capture.tenant_id = task.tenant_id
       and handover_capture.id = (task.work_capture_handover->>'capture_id')::uuid
      left join user_profiles as task_creator
        on task_creator.tenant_id=task.tenant_id AND task_creator.id=task.created_by_user_profile_id
      cross join lateral (SELECT COALESCE((SELECT name FROM pg_timezone_names
        WHERE name=task_creator.timezone LIMIT 1),${repositoryTaskDefaultTimeZone}) AS timezone) run_clock
      left join user_profiles as task_user
        on task_user.id = task.assignee_user_profile_id
       and task_user.tenant_id = task.tenant_id
      left join agent as task_agent
        on task_agent.id = task.assigned_agent_id
       and task_agent.tenant_id = task.tenant_id
       and task_agent.status <> 'archived'
      left join project
        on project.id = task.project_id
       and project.tenant_id = task.tenant_id
      left join company
        on company.id = task.company_id
       and company.tenant_id = task.tenant_id
      left join person
        on person.id = task.person_id
       and person.tenant_id = task.tenant_id
       and person.deleted_at is null
      left join task_board as board
        on board.id = task.board_id
       and board.tenant_id = task.tenant_id
       and board.archived_at is null
      left join hats as hat
        on hat.id = task.hat_id
       and hat.tenant_id = task.tenant_id
      left join initiative
        on initiative.id = task.initiative_id
       and initiative.tenant_id = task.tenant_id
       and initiative.archived_at is null
      where task.tenant_id=${scope.tenantId}::uuid AND ${input.where}
      order by ${input.sortColumn} ${input.direction} nulls last, task.id asc
      limit ${input.pageSize}
      offset ${input.offset}
      )
      select task_page.*,
        case when area.id is not null then
          jsonb_build_object('id', area.id, 'name', area.name, 'phase_id', area.phase_id)
        end as area,
        case when category.id is not null then
          jsonb_build_object('id', category.id, 'name', category.name, 'color', category.color)
        end as category,
        case when milestone.id is not null then
          jsonb_build_object('id', milestone.id, 'title', milestone.title, 'due_date', milestone.due_date)
        end as milestone,
        coalesce((
          select jsonb_agg(jsonb_build_object('id', tag.id, 'name', tag.name, 'color', tag.color)
                           order by tag.name, tag.id)
          from task_tag
          join tag on tag.tenant_id = task_tag.tenant_id and tag.id = task_tag.tag_id
          where task_tag.tenant_id = task_page.tenant_id and task_tag.task_id = task_page.id
        ), '[]'::jsonb) as tags,
        (
          select count(*)
          from task_comment as comment
          where comment.task_id = task_page.id
            and comment.tenant_id = task_page.tenant_id
            and comment.deleted_at is null
        ) as comment_count,
        (
          select count(*)
          from asset_entity_links as link
          join assets as file on file.id = link.asset_id and file.tenant_id = task_page.tenant_id
          where link.entity_type = 'task'
            and link.entity_id = task_page.id
            and file.deleted_at is null
            and file.status <> 'deleted'
            and ${input.fileVisibility}
        ) as file_count
      from task_page
      left join task_board_area as area
        on area.tenant_id = task_page.tenant_id and area.board_id = task_page.board_id
       and area.id = task_page.area_id
      left join task_board_category as category
        on category.tenant_id = task_page.tenant_id and category.board_id = task_page.board_id
       and category.id = task_page.category_id
      left join initiative_deliverable as milestone
        on milestone.tenant_id = task_page.tenant_id and milestone.id = task_page.milestone_id
    )`
 const query=db.selectFrom(source.as('task_projection')).selectAll()
 return keysetPage({query,key:'__page_order',size:500,...page})
}

export function readTaskFlowWithRuntimePage(scope: TenantScope, input: { taskIds: string[]; timezone: string; viewerProfileId: string | null }, page: AgentSessionPageInput = {}) {
 const db=scope.trx ?? resolveTenantConnection(scope.tenantId)
 const source=sql<import('../../services/TaskReadModelService').TaskFlowProjectionRow>`(
      with page_task as (
        select task.id, task.tenant_id, task.created_at,
          task.assignee_user_profile_id, task.assigned_agent_id, task.waiting_since,
          ${taskInactivityDaysSql(sql`board.inactivity_days`)} as inactivity_days
        from task
        left join task_board as board on board.tenant_id = task.tenant_id and board.id = task.board_id
        where task.tenant_id = ${scope.tenantId}::uuid
          and task.deleted_at is null
          and task.id = any(${sql`${input.taskIds}::uuid[]`})
      ),
      bounds as (
        select statement_timestamp() as as_of,
          date_trunc('day', statement_timestamp() at time zone ${input.timezone})
            at time zone ${input.timezone} as today_start,
          statement_timestamp() - interval '30 days' as one_month_start,
          statement_timestamp() - interval '60 days' as two_month_start
      ),
      task_events as (
        select page_task.id as task_id, revision.created_at as event_at
        from page_task
        inner join audit_revisions as revision
          on revision.tenant_id = page_task.tenant_id
         and revision.table_name = 'task'
         and revision.record_pk = page_task.id::text
        where revision.op = 'U'
          and revision.changed_fields && ${taskMovementAuditFields}::text[]
      ),
      event_metrics as (
        select events.task_id,
          count(*) filter (
            where events.event_at >= bounds.today_start and events.event_at < bounds.as_of
          ) as today_recorded_count,
          count(*) filter (
            where events.event_at >= bounds.one_month_start and events.event_at < bounds.as_of
          ) as one_month_recorded_count,
          count(*) filter (
            where events.event_at >= bounds.two_month_start and events.event_at < bounds.as_of
          ) as two_month_recorded_count,
          max(events.event_at) filter (where events.event_at < bounds.as_of) as last_recorded_at
        from task_events as events
        cross join bounds
        group by events.task_id
      ),
      child_metrics as (
        select page_task.id as task_id,
          (
            select jsonb_build_object(
              'id', child.id,
              'title', child.title,
              'due_date', child.due_date
            )
            from task_subtask as child
            where child.task_id = page_task.id
              and child.tenant_id = page_task.tenant_id
              and child.completed = false
              and child.status <> 'completed'
              and child.due_date is not null
            order by child.due_date asc, child.sort_order asc, child.id asc
            limit 1
          ) as next_todo,
          count(child.id) filter (
            where child.due_date is null
              and child.completed = false
              and child.status <> 'completed'
          ) as undated_open_subtask_count
        from page_task
        left join task_subtask as child
          on child.task_id = page_task.id
         and child.tenant_id = page_task.tenant_id
        group by page_task.id, page_task.tenant_id
      ),
      open_wait as (
        select page_task.id as task_id,
          (page_task.waiting_since is not null or exists (
            select 1
            from agent_session as agent_session_row
            inner join agent_session_wait as session_wait
              on session_wait.tenant_id = agent_session_row.tenant_id
             and session_wait.session_id = agent_session_row.id
            where agent_session_row.tenant_id = page_task.tenant_id
              and agent_session_row.source_entity_type = 'task'
              and agent_session_row.source_entity_id = page_task.id
              and session_wait.status = 'open'
          )) as has_open_wait
        from page_task
      )
      select page_task.id as task_id,
        coalesce(metrics.today_recorded_count, 0) as today_recorded_count,
        coalesce(metrics.one_month_recorded_count, 0) as one_month_recorded_count,
        coalesce(metrics.two_month_recorded_count, 0) as two_month_recorded_count,
        metrics.last_recorded_at,
        case when metrics.last_recorded_at is null then null
          else floor(extract(epoch from (bounds.as_of - metrics.last_recorded_at)) / 86400)
        end as recorded_days_since_last,
        page_task.inactivity_days as inactivity_threshold_days,
        ${taskNotMovingSql({
          createdAt: sql`page_task.created_at`,
          asOf: sql`bounds.as_of`,
          inactivityDays: sql`page_task.inactivity_days`,
          lastMovementAt: sql`metrics.last_recorded_at`,
        })} as not_moving,
        children.next_todo,
        children.undated_open_subtask_count,
        case
          when ${input.viewerProfileId}::uuid is null then 'unknown'
          when page_task.assignee_user_profile_id = ${input.viewerProfileId}::uuid then 'on_you'
          when waits.has_open_wait then 'unknown'
          when page_task.assignee_user_profile_id is not null
            or page_task.assigned_agent_id is not null then 'on_others'
          else 'unassigned'
        end as ownership_bucket,
        coalesce(
          ${input.viewerProfileId}::uuid is not null
            and page_task.assignee_user_profile_id = ${input.viewerProfileId}::uuid,
          false
        ) as viewer_is_assignee,
        case when waits.has_open_wait then 'unknown_recipient' else 'not_waiting' end
          as addressed_wait
      from page_task
      cross join bounds
      left join event_metrics as metrics on metrics.task_id = page_task.id
      inner join child_metrics as children on children.task_id = page_task.id
      inner join open_wait as waits on waits.task_id = page_task.id
      order by page_task.id
    )`
 const query=db.selectFrom(source.as('task_projection')).selectAll()
 return keysetPage({query,key:'task_id',size:500,...page})
}

export function listOpenTaskHumanQuestionRowsPage(
  scope: TenantScope,
  input: OpenTaskHumanQuestionFilters,
  page: AgentSessionPageInput = {}
) {
  const db = scope.trx ?? resolveTenantConnection(scope.tenantId)
  const query = selectOpenTaskHumanQuestionRows(db, scope.tenantId, input)
  return keysetPage({ query, key: ['created_at', 'ask_id', '__wait_id'], ...page })
    .then(({ rows, next }) => ({ rows: rows.map(({ __wait_id, ...row }) => row), next }))
}

export function listTaskQuestionRecipientRowsPage(scope: TenantScope, input: { taskIds: readonly string[]; openQuestionsOnly: boolean }, page: AgentSessionPageInput = {}) {
const db=scope.trx ?? resolveTenantConnection(scope.tenantId)
const source=sql<import('../../services/TaskWaitRecipient').RecipientRow & { __ask_id: string | null; __wait_id: string | null }>`(
    select task.id as task_id,
      ${input.openQuestionsOnly ? sql`ask.id::text` : sql`NULL::text`} as __ask_id,
      ${input.openQuestionsOnly ? sql`wait.request_id::text` : sql`NULL::text`} as __wait_id,
      recipient.id as recipient_profile_id,
      recipient.user_id as recipient_user_id,
      recipient.display_name as recipient_display_name,
      recipient.full_name as recipient_full_name
    from task
    left join task as parent_task
      on parent_task.id = task.parent_task_id
     and parent_task.tenant_id = task.tenant_id
     and parent_task.deleted_at is null
    ${
      input.openQuestionsOnly
        ? sql`
          inner join agent_session as session
            on session.tenant_id = task.tenant_id
           and session.source_entity_type = 'task'
           and session.source_entity_id = task.id
          inner join agent_session_wait as wait
            on wait.tenant_id = session.tenant_id
           and wait.session_id = session.id
           and wait.kind = 'human_question'
           and wait.status = 'open'
          inner join agent_session_ask as ask
            on ask.tenant_id = wait.tenant_id
           and ask.session_id = session.id
           and ask.id::text = wait.payload_json->>'ask_id'
           and ask.status = 'open'
        `
        : sql``
    }
    left join user_profiles as recipient
      on recipient.tenant_id = task.tenant_id
     and recipient.id::text = coalesce(
       ${
         input.openQuestionsOnly
           ? sql`nullif(ask.resume_payload->>'recipient_user_profile_id', ''),`
           : sql``
       }
       task.created_by_user_profile_id::text,
       parent_task.created_by_user_profile_id::text,
       task.assignee_user_profile_id::text
     )
    where task.tenant_id = ${scope.tenantId}::uuid
      and task.deleted_at is null
      and task.id = any(${sql`${input.taskIds}::uuid[]`})
    order by task.id
  )`
const query=db.selectFrom(source.as('question')).selectAll()
return keysetPage({query,key:['task_id','__ask_id','__wait_id'],...page})
}

export function listProactiveWakeRunIdsPage(scope: TenantScope, input: { threadId: string; messageIds: string[] }, page: AgentSessionPageInput = {}) {
const db=scope.trx ?? resolveTenantConnection(scope.tenantId)
const source=sql<{ message_id: string; run_id: string }>`(
    SELECT DISTINCT ON (turn.user_message_id) turn.user_message_id::text AS message_id, run.id::text AS run_id
    FROM chat_turn turn JOIN agent_session_run run ON run.tenant_id=turn.tenant_id AND run.chat_turn_id=turn.id
    WHERE turn.tenant_id=${scope.tenantId}::uuid AND turn.thread_id=${input.threadId}::uuid
      AND turn.user_message_id IN (${sql.join(input.messageIds.map((id) => sql`${id}::uuid`))})
    ORDER BY turn.user_message_id, run.started_at DESC, run.id DESC
  )`
return keysetPage({query:db.selectFrom(source.as('wake_run')).selectAll(),key:'message_id',...page})
}

export function listEndedSessionsWithOpenQuestionsPage(scope: TenantScope, input: { sessionId?: string; taskId?: string }, page: AgentSessionPageInput = {}) {
const db=scope.trx ?? resolveTenantConnection(scope.tenantId)
const source=sql<{ id: string; status: string; task_deleted: boolean }>`(
    select session.id, session.status, (task.deleted_at is not null) as task_deleted
    from agent_session as session
    left join task on session.source_entity_type = 'task'
      and task.id = session.source_entity_id and task.tenant_id = session.tenant_id
    where session.tenant_id = ${scope.tenantId}::uuid
      ${input.sessionId ? sql`and session.id = ${input.sessionId}::uuid` : sql``}
      ${input.taskId ? sql`and session.source_entity_type = 'task'
        and session.source_entity_id = ${input.taskId}::uuid` : sql``}
      and (session.status in ('cancelled', 'failed', 'completed', 'abandoned')
        or task.deleted_at is not null)
      and (exists (select 1 from agent_session_ask as ask
        where ask.tenant_id = session.tenant_id and ask.session_id = session.id
          and ask.status = 'open')
        or exists (select 1 from agent_session_wait as wait
          where wait.tenant_id = session.tenant_id and wait.session_id = session.id
            and wait.kind = 'human_question' and wait.status = 'open'))

    order by session.id
    for no key update of session
  )`
const query=db.selectFrom(source.as('ended')).selectAll()
return keysetPage({query,key:'id',...page})
}

export async function listCompanionBackgroundStepsPage(scope: TenantScope, input: { sessionId: string; userId: string; sideEffectTools: string[]; since: Date; until: Date; viaC: boolean }, page: AgentSessionPageInput = {}) {
  const db=scope.trx ?? resolveTenantConnection(scope.tenantId)
  const query=tenantSelect(scope,'agent_session_step').where('session_id','=',input.sessionId).where('tool_key','in',input.sideEffectTools)
    .where('created_at','>',input.since).where('created_at','<=',input.until)
    .$if(input.viaC, query=>query.where(sql<boolean>`NOT EXISTS(SELECT 1 FROM public.b_result result
      WHERE result.tenant_id=agent_session_step.tenant_id AND result.user_id=${input.userId}::uuid
        AND result.producer_kind='b' AND result.provenance->>'step_id'=agent_session_step.id::text
        AND ((result.result_kind='work_product' AND agent_session_step.tool_key='artifact_create')
          OR (result.result_kind='report' AND agent_session_step.tool_key='chat_message_create')))`))
  const candidates=query.select(['id','created_at']).select(sql<number>`count(*) over ()`.as('total_count'))
  const ids=await keysetPage({query:db.selectFrom(candidates.as('candidate')).selectAll(),key:[{column:'created_at',direction:'desc'},{column:'id',direction:'desc'}],size:10,...page})
  if(!ids.rows.length) return {rows:[],next:ids.next}
  const details=await query.select(['id','created_at','tool_key','result_status','result_json']).where('id','in',ids.rows.map(row=>row.id)).execute()
  const byId=new Map(details.map(row=>[row.id,row]))
  return {rows:ids.rows.map(row=>{ const value=byId.get(row.id); if(!value) throw new Error('AGENT_SESSION_PAGE_DETAIL_UNAVAILABLE'); return {...value,total_count:row.total_count} }),next:ids.next}
}


export function listProactiveDisclosureWakeIdsPage(scope: TenantScope, input: { sessionId: string; threadId: string; userId: string; revalidatedWakeCarriers: number }, page: AgentSessionPageInput = {}) {
const db=scope.trx ?? resolveTenantConnection(scope.tenantId)
const candidates=db.selectFrom('agent_session_pending_event as wake').where('wake.tenant_id', '=', scope.tenantId).select('wake.id')
          .where('wake.session_id', '=', input.sessionId)
          .where('wake.event_type', '=', 'proactive.wakeup')
          .where(sql<boolean>`(wake.id IN (
            SELECT recent.id FROM agent_session_pending_event recent
            WHERE recent.tenant_id=${scope.tenantId}::uuid AND recent.session_id=${input.sessionId}::uuid
              AND recent.event_type='proactive.wakeup' AND recent.event_payload->>'message_id' IS NOT NULL
            ORDER BY recent.created_at DESC, recent.id DESC LIMIT ${input.revalidatedWakeCarriers}
          ) OR EXISTS (
            SELECT 1 FROM chat_turn turn JOIN agent_session session
              ON session.tenant_id=turn.tenant_id AND session.id=turn.agent_session_id
            WHERE turn.tenant_id=${scope.tenantId}::uuid AND turn.thread_id=${input.threadId}::uuid
              AND turn.requested_by_user_id=${input.userId}::uuid AND turn.agent_session_id=${input.sessionId}::uuid
              AND turn.id::text=wake.event_payload->>'chat_turn_id' AND turn.status='running'
              AND turn.active_run_id=session.active_run_id AND turn.active_run_id IS NOT NULL
          ))`)
return keysetPage({query:db.selectFrom(candidates.as('candidate')).selectAll(),key:'id',...page})
}

export function listProactiveRuntimeAncestryPage(scope: TenantScope, input: { sessionId: string; runId: string }, page: AgentSessionPageInput = {}) {
const db=scope.trx ?? resolveTenantConnection(scope.tenantId)
const source=sql<{
    session_id: string
    run_id: string
    thread_id: string | null
    turn_id: string | null
    cycle: boolean
    depth: number
  }>`(
    WITH RECURSIVE ancestry AS (
      SELECT session.id AS session_id, run.id AS run_id, COALESCE(run.chat_turn_id, CASE WHEN run.tool_scope_snapshot_json->'proactive'->>'source_turn_id' ~ '^[0-9a-f-]{36}$' THEN (run.tool_scope_snapshot_json->'proactive'->>'source_turn_id')::uuid END) AS turn_id,
        CASE WHEN session.source_entity_type='chat_thread' THEN session.source_entity_id END AS thread_id, ARRAY[session.id] AS path, false AS cycle, 0 AS depth
      FROM agent_session session JOIN agent_session_run run ON run.tenant_id=session.tenant_id AND run.session_id=session.id
      WHERE session.tenant_id=${scope.tenantId}::uuid AND session.id=${input.sessionId}::uuid AND run.id=${input.runId}::uuid
      UNION ALL
      SELECT parent.id, parent_run.id, COALESCE(parent_run.chat_turn_id, CASE WHEN parent_run.tool_scope_snapshot_json->'proactive'->>'source_turn_id' ~ '^[0-9a-f-]{36}$' THEN (parent_run.tool_scope_snapshot_json->'proactive'->>'source_turn_id')::uuid END),
        CASE WHEN parent.source_entity_type='chat_thread' THEN parent.source_entity_id END, child.path || parent.id, parent.id = ANY(child.path), child.depth+1
      FROM ancestry child JOIN agent_subprocess_dispatch dispatch ON dispatch.tenant_id=${scope.tenantId}::uuid AND dispatch.child_session_id=child.session_id
      JOIN agent_session parent ON parent.tenant_id=dispatch.tenant_id AND parent.id=dispatch.parent_session_id
      JOIN agent_session_run parent_run ON parent_run.tenant_id=dispatch.tenant_id AND parent_run.id=dispatch.parent_run_id
      WHERE NOT child.cycle
    ) SELECT session_id,run_id,thread_id,turn_id,cycle,depth FROM ancestry
  )`
return keysetPage({query:db.selectFrom(source.as('ancestry_page')).selectAll(),key:['depth','session_id','run_id'],...page})
}

function ownedPromptRunsQuery(scope: TenantScope,userId:string) {
 const db=scope.trx ?? resolveTenantConnection(scope.tenantId)
 return db.selectFrom('agent_session_run as run').where('run.tenant_id', '=', scope.tenantId)
      .innerJoin('agent_session as session', join => join.onRef('session.id', '=', 'run.session_id').onRef('session.tenant_id', '=', 'run.tenant_id'))
      .innerJoin('chat_threads as thread', join => join.onRef('thread.id', '=', 'session.source_entity_id').onRef('thread.tenant_id', '=', 'run.tenant_id'))
      .innerJoin('chat_turn as turn', join => join.onRef('turn.id', '=', 'run.chat_turn_id')
        .onRef('turn.tenant_id', '=', 'run.tenant_id').onRef('turn.thread_id', '=', 'thread.id')
        .onRef('turn.agent_session_id', '=', 'session.id'))
      .innerJoin('chat_messages as answer', join => join.onRef('answer.id', '=', 'turn.final_message_id')
        .onRef('answer.thread_id', '=', 'thread.id').onRef('answer.chat_turn_id', '=', 'turn.id'))
      .where('thread.owner_user_id', '=', userId)
      .where('session.source_entity_type', '=', 'chat_thread').where('turn.requested_by_user_id', '=', userId)
      .whereRef('answer.agent_session_run_id', '=', 'run.id').where('answer.role', '=', 'assistant')
      .where('answer.semantic_type', '=', 'plain').where('run.finished_at', 'is not', null)
      .where(eb => eb.or([eb('run.stop_reason', 'is', null), eb('run.stop_reason', 'not in',
        ['failed', 'worker_failed', 'stale_progress_timeout', 'max_iterations'])]))
      .where('answer.deleted_at', 'is', null).where('answer.superseded_by_message_id', 'is', null)
}
export function readOwnedPromptRunCursor(scope: TenantScope,userId:string,runId:string) {
 return ownedPromptRunsQuery(scope,userId).select(['run.started_at','run.id']).where('run.id','=',runId).executeTakeFirst()
}
export function listOwnedPromptRunsPage(scope: TenantScope,userId:string,before?:{startedAt:Date;id:string},page:AgentSessionPageInput={}) {
 const db=scope.trx ?? resolveTenantConnection(scope.tenantId)
 let query=ownedPromptRunsQuery(scope,userId).select(['run.id','run.started_at','thread.title'])
 if(before) query=query.where(eb=>eb.or([eb('run.started_at','<',before.startedAt),eb.and([eb('run.started_at','=',before.startedAt),eb('run.id','<',before.id)])]))
 return keysetPage({query:db.selectFrom(query.as('owned')).selectAll(),key:[{column:'started_at',direction:'desc'},{column:'id',direction:'desc'}],size:25,...page})
}
export function readOwnedPromptRunDetail(scope: TenantScope,userId:string,runId:string) {
 return ownedPromptRunsQuery(scope,userId).select(['run.id','run.session_id','run.chat_turn_id','run.started_at','run.finished_at','run.tool_scope_snapshot_json','thread.id as thread_id','thread.title as thread_title','answer.message_params']).where('run.id','=',runId).executeTakeFirst()
}


const repositoryRetiredAgentLoopVersionIds = ['legacy_A', 'v2_B', 'v2_C', 'v2_D'] as const
const repositoryTerminalAgentSessionStatuses = ['completed', 'done', 'failed', 'cancelled', 'escalated'] as const

function cutoverRowCount(row: { count: string | number | bigint } | undefined): number {
  return Number(row?.count ?? 0)
}

function cutoverTenantPredicate(alias: string, tenantId: string) {
  return sql`and ${sql.ref(`${alias}.tenant_id`)} = ${tenantId}`
}

function cutoverZeroCountResult() {
  return Promise.resolve({ rows: [{ count: 0 }] })
}

function cutoverActiveSessionExclusion(
  tables: Set<string>,
  sourceEntityType: 'task' | 'chat_thread' | 'ai_chore',
  sourceAlias: string
) {
  if (!tables.has('agent_session') || !tables.has('agent_session_run')) {
    return sql``
  }
  return sql`
    and not exists (
      select 1
      from public.agent_session session
      where session.tenant_id = ${sql.ref(`${sourceAlias}.tenant_id`)}
        and session.source_entity_type = ${sourceEntityType}
        and session.source_entity_id = ${sql.ref(`${sourceAlias}.id`)}
        and session.agent_loop_version in (${sql.join(repositoryRetiredAgentLoopVersionIds)})
        and session.status not in (${sql.join(repositoryTerminalAgentSessionStatuses)})
        and (
          session.active_run_id is not null
          or session.lock_status <> 'idle'
          or exists (
            select 1
            from public.agent_session_run run
            where run.tenant_id = session.tenant_id and run.session_id = session.id
              and run.finished_at is null
          )
        )
    )
  `
}

export async function readAgentLoopVersionCutoverInventory(scope: TenantScope, tables: Set<string>): Promise<import('../../services/AgentLoopVersionCutoverService').AgentLoopVersionCutoverInventory> {
const db=scope.trx ?? resolveTenantConnection(scope.tenantId)
const tenantId=scope.tenantId
  const sessionTenant = cutoverTenantPredicate('session', tenantId)
  const taskTenant = cutoverTenantPredicate('task', tenantId)
  const chatTenant = cutoverTenantPredicate('thread', tenantId)
  const choreTenant = cutoverTenantPredicate('chore', tenantId)
  const hasSessionLedger = tables.has('agent_session') && tables.has('agent_session_run')

  const [idleSessions, activeSessions, terminalSessions, tasks, chats, chores] = await Promise.all([
    hasSessionLedger
      ? sql<{ count: string | number | bigint }>`
            select count(*)::bigint as count
            from public.agent_session session
            where session.tenant_id = ${scope.tenantId}::uuid and session.agent_loop_version in (${sql.join(repositoryRetiredAgentLoopVersionIds)})
              and session.status not in (${sql.join(repositoryTerminalAgentSessionStatuses)})
              and session.active_run_id is null
              and session.lock_status = 'idle'
              and not exists (
                select 1
                from public.agent_session_run run
                where run.tenant_id = session.tenant_id and run.session_id = session.id
                  and run.finished_at is null
              )
              ${sessionTenant}
          `.execute(db)
      : cutoverZeroCountResult(),
    hasSessionLedger
      ? sql<{ count: string | number | bigint }>`
            select count(*)::bigint as count
            from public.agent_session session
            where session.tenant_id = ${scope.tenantId}::uuid and session.agent_loop_version in (${sql.join(repositoryRetiredAgentLoopVersionIds)})
              and session.status not in (${sql.join(repositoryTerminalAgentSessionStatuses)})
              and (
                session.active_run_id is not null
                or session.lock_status <> 'idle'
                or exists (
                  select 1
                  from public.agent_session_run run
                  where run.tenant_id = session.tenant_id and run.session_id = session.id
                    and run.finished_at is null
                )
              )
              ${sessionTenant}
          `.execute(db)
      : cutoverZeroCountResult(),
    tables.has('agent_session')
      ? sql<{ count: string | number | bigint }>`
            select count(*)::bigint as count
            from public.agent_session session
            where session.tenant_id = ${scope.tenantId}::uuid and session.agent_loop_version in (${sql.join(repositoryRetiredAgentLoopVersionIds)})
              and session.status in (${sql.join(repositoryTerminalAgentSessionStatuses)})
              ${sessionTenant}
          `.execute(db)
      : cutoverZeroCountResult(),
    tables.has('task')
      ? sql<{ count: string | number | bigint }>`
            select count(*)::bigint as count
            from public.task task
            where task.tenant_id = ${scope.tenantId}::uuid and task.agent_loop_version in (${sql.join(repositoryRetiredAgentLoopVersionIds)})
              and task.deleted_at is null
              and task.status not in ('done', 'cancelled')
              ${cutoverActiveSessionExclusion(tables, 'task', 'task')}
              ${taskTenant}
          `.execute(db)
      : cutoverZeroCountResult(),
    tables.has('chat_threads')
      ? sql<{ count: string | number | bigint }>`
            select count(*)::bigint as count
            from public.chat_threads thread
            where thread.tenant_id = ${scope.tenantId}::uuid and (thread.agent_loop_version is null
              or thread.agent_loop_version in (${sql.join(repositoryRetiredAgentLoopVersionIds)}))
              and thread.is_archived = false
              ${cutoverActiveSessionExclusion(tables, 'chat_thread', 'thread')}
              ${chatTenant}
          `.execute(db)
      : cutoverZeroCountResult(),
    tables.has('ai_chore')
      ? sql<{ count: string | number | bigint }>`
            select count(*)::bigint as count
            from public.ai_chore chore
            where chore.tenant_id = ${scope.tenantId}::uuid and chore.agent_loop_version in (${sql.join(repositoryRetiredAgentLoopVersionIds)})
              and chore.status = 'pending'
              ${cutoverActiveSessionExclusion(tables, 'ai_chore', 'chore')}
              ${choreTenant}
          `.execute(db)
      : cutoverZeroCountResult(),
  ])

  return {
    idle_nonterminal_sessions: cutoverRowCount(idleSessions.rows[0]),
    active_sessions: cutoverRowCount(activeSessions.rows[0]),
    terminal_sessions_preserved: cutoverRowCount(terminalSessions.rows[0]),
    eligible_tasks: cutoverRowCount(tasks.rows[0]),
    eligible_chats: cutoverRowCount(chats.rows[0]),
    eligible_chores: cutoverRowCount(chores.rows[0]),
  }
}

export async function applyAgentLoopVersionCutover(scope: TenantScope, tables: Set<string>): Promise<import('../../services/AgentLoopVersionCutoverService').AgentLoopVersionCutoverReport['applied']> {
const trx=scope.trx ?? resolveTenantConnection(scope.tenantId)
const tenantId=scope.tenantId
  const sessionTenant = cutoverTenantPredicate('session', tenantId)
  const taskTenant = cutoverTenantPredicate('task', tenantId)
  const chatTenant = cutoverTenantPredicate('thread', tenantId)
  const choreTenant = cutoverTenantPredicate('chore', tenantId)

  const retiredSessions =
    tables.has('agent_session') &&
    tables.has('agent_session_run') &&
    tables.has('agent_session_event')
      ? await sql<{ id: string }>`
          with retired as (
            update public.agent_session session
            set status = 'cancelled',
                decision_state = 'runtime_version_retired',
                awaiting_input = false,
                next_recheck_at = null,
                active_run_id = null,
                lock_status = 'idle',
                lock_acquired_at = null,
                lock_expires_at = null,
                updated_at = now()
            where session.tenant_id = ${scope.tenantId}::uuid and session.agent_loop_version in (${sql.join(repositoryRetiredAgentLoopVersionIds)})
              and session.status not in (${sql.join(repositoryTerminalAgentSessionStatuses)})
              and session.active_run_id is null
              and session.lock_status = 'idle'
              and not exists (
                select 1
                from public.agent_session_run run
                where run.tenant_id = session.tenant_id and run.session_id = session.id
                  and run.finished_at is null
              )
              ${sessionTenant}
            returning session.id, session.tenant_id, session.agent_loop_version
          ),
          recorded as (
            insert into public.agent_session_event (
              id, session_id, tenant_id, run_id, event_type, event_payload, created_at
            )
            select gen_random_uuid(),
                   retired.id,
                   retired.tenant_id,
                   null,
                   'runtime.version_retired',
                   jsonb_build_object(
                     'schema', 'sara.agent-runtime-version-retired.v1',
                     'retired_version', retired.agent_loop_version,
                     'current_version', 'canonical',
                     'reason', 'canonical_runtime_cutover'
                   ),
                   now()
            from retired
            returning session_id
          )
          select session_id as id from recorded
        `.execute(trx)
      : { rows: [] }

  const migratedTasks = tables.has('task')
    ? await sql<{ id: string }>`
        update public.task task
        set agent_loop_version = 'canonical', updated_at = now()
        where task.tenant_id = ${scope.tenantId}::uuid and task.agent_loop_version in (${sql.join(repositoryRetiredAgentLoopVersionIds)})
          and task.deleted_at is null
          and task.status not in ('done', 'cancelled')
          ${cutoverActiveSessionExclusion(tables, 'task', 'task')}
          ${taskTenant}
        returning task.id
      `.execute(trx)
    : { rows: [] }

  const migratedChats = tables.has('chat_threads')
    ? await sql<{ id: string }>`
        update public.chat_threads thread
        set agent_loop_version = 'canonical', updated_at = now()
        where thread.tenant_id = ${scope.tenantId}::uuid and (thread.agent_loop_version is null
          or thread.agent_loop_version in (${sql.join(repositoryRetiredAgentLoopVersionIds)}))
          and thread.is_archived = false
          ${cutoverActiveSessionExclusion(tables, 'chat_thread', 'thread')}
          ${chatTenant}
        returning thread.id
      `.execute(trx)
    : { rows: [] }

  const migratedChores = tables.has('ai_chore')
    ? await sql<{ id: string }>`
        update public.ai_chore chore
        set agent_loop_version = 'canonical', updated_at = now()
        where chore.tenant_id = ${scope.tenantId}::uuid and chore.agent_loop_version in (${sql.join(repositoryRetiredAgentLoopVersionIds)})
          and chore.status = 'pending'
          ${cutoverActiveSessionExclusion(tables, 'ai_chore', 'chore')}
          ${choreTenant}
        returning chore.id
      `.execute(trx)
    : { rows: [] }

  const migratedTriggers =
    tables.has('ai_employee_task_trigger') && tables.has('task')
      ? await sql<{ id: string }>`
          update public.ai_employee_task_trigger trigger
          set agent_loop_version = 'canonical',
              stable_heartbeat_count = 0,
              last_dispatched_at = null,
              last_dispatch_reason = 'runtime_version_migrated:canonical',
              updated_at = now()
          from public.task task
          where trigger.tenant_id = ${scope.tenantId}::uuid and task.id = trigger.task_id
            and task.tenant_id = trigger.tenant_id
            and task.agent_loop_version = 'canonical'
            and trigger.agent_loop_version in (${sql.join(repositoryRetiredAgentLoopVersionIds)})
            ${tenantId ? sql`and trigger.tenant_id = ${tenantId}` : sql``}
          returning trigger.id
        `.execute(trx)
      : { rows: [] }

  return {
    sessions_retired: retiredSessions.rows.length,
    tasks_migrated: migratedTasks.rows.length,
    chats_migrated: migratedChats.rows.length,
    chores_migrated: migratedChores.rows.length,
    triggers_migrated: migratedTriggers.rows.length,
  }
}



export function listAgentLoopVersionCutoverTablesPage(page: AgentSessionPageInput = {}) {
const db=resolvePlatformConnection()
const source=sql<{table_name:string}>`(
    select table_name
    from information_schema.tables
    where table_schema = 'public'
      and table_name in (
        'task',
        'agent_session',
        'agent_session_run',
        'agent_session_event',
        'ai_employee_task_trigger',
        'ai_chore',
        'chat_threads'
      )
  )`

return keysetPage({query:db.selectFrom(source.as('available')).selectAll(),key:'table_name',...page})
}


const repositorySetupStallGraceMinutes = 10
export const companySetupSessionStatusSql = sql<string | null>`(
  select case
           when session.status = 'yielding'
            and session.next_recheck_at is null
            and session.updated_at < now() - make_interval(mins => ${sql.lit(repositorySetupStallGraceMinutes)})
            and session.lock_status <> 'processing'
            and session.awaiting_input = false
            and left(coalesce(session.last_forced_yield_reason, ''), 10) = 'work_gate_'
            and not exists (
              select 1
              from agent_session_pending_event as pending
              where pending.tenant_id = session.tenant_id
                and pending.session_id = session.id
                and pending.processed_at is null
            )
           then ${sql.lit('stalled')}
           else session.status
         end
  from agent_session as session
  where session.tenant_id = task.tenant_id
    and session.source_entity_type = 'task'
    and session.source_entity_id = task.id
  order by session.updated_at desc, session.id desc
  limit 1
)`
