import { agentSessionScope, listCoreFinalizerProofStepsPage, lockCoreChatFinalizerRun, lockCoreChatFinalizerSession } from '../db/repositories/agentSession'
import type { PreparedCanonicalChatJournalMeta, ResolvedCoreContext } from './types'
import { readUnassignedHatId } from '../services/hat-context'
import { markStepTiming, timeStepAwait } from '../ai-employees/canonical/runtime/stepTimings'
import { resolveCoreContext } from './context/resolveContext'
import { getDatabase } from '../config/database'
import { createDbStatementCounterScope } from '../config/db-statement-counter'
import { parseIntent } from './intents/parseIntent'
import type { IntentParseResult } from './intents/parseIntent'
import { coreCommandEnvelopeSchema } from './commandEnvelope'
import { resolvePolicyDecision } from './policy/policyEngine'
import { buildPlanFromIntent } from './planner/buildPlan'
import { executePlan } from './executor/executePlan'
import {
  createActionLogEntry,
  completeCanonicalChatFinalizerJournalTail,
  CANONICAL_CHAT_FINALIZER_SEED_KEY,
  CANONICAL_CHAT_FINALIZER_SEED_SCHEMA,
  updateActionLogEntry,
  type CanonicalChatFinalizerSeed,
  type ActionLogStatus,
} from './journal/writeActionLog'
import { writeCoreTimelineEvent } from './journal/writeTimeline'
import { writeCoreAuditEvent } from './journal/writeAudit'
import { writeCoreCommandEvents } from './journal/writeCommandEvents'
import {
  buildInProgressIdempotencyResult,
  getIdempotencyLookup,
  isIdempotencyRequired,
  reserveIdempotentRun,
  keptIdempotencyKey,
} from './idempotency/idempotencyStore'
import { buildCoreEngineResponse } from './presenter/buildResponse'
import type {
  CoreAnchors,
  CoreEngineCommand,
  CoreEngineRequestContext,
  CoreEngineResult,
  CoreGate,
  CanonicalChatRunCommitAuthority,
  CoreSystemAction,
  ResolvedCoreContext,
} from './types'
import { OperationError } from '../utils/errors'
import { env } from '../config/env'
import { isCoreEngineCanaryEnabled } from '../config/rollout'
import { agentRuntimeService } from '../services/AgentRuntimeService'
import { classifyIntentRisk } from './policy/intentRisk'
import {
  isConfirmedDirectHumanInitiativeArchive,
  shouldApplyManualAutonomyBlock,
} from './policy/destructiveBoundary'
import { CORE_ENGINE_SCHEMA_HASH, CORE_ENGINE_SCHEMA_VERSION } from './schemaMetadata'
import { incrementCoreRuntimeMetric } from './metrics/runtimeMetrics'
import { hatContextHubService } from '../services/HatContextHubService'
import { normalizeCoreEngineResult } from './resultContract'
import { activityEventService } from '../services/ActivityEventService'
import { entitySchemaService } from '../services/EntitySchemaService'
import { TenantAccessError, tenantAccessService } from '../services/TenantAccessService'
import { boardManifestApplyService } from '../services/BoardManifestApplyService'
import type { BoardViewPrincipalContext } from '../services/BoardViewConfigService'
import {
  boardManifestApplyExecutionAllowed,
  boardSchemaPayloadHash,
  boardSchemaAuthoringExecutionAllowed,
  boardSchemaTypeAdminAllowed,
  boardSchemaChatAgentAttribution,
  createBoardSchemaApprovalBinding,
  isBoardSchemaApprovalIntent,
  isBoardSchemaConfirmExecutableIntent,
  type BoardSchemaApprovalBinding,
  type BoardSchemaExecutionIdentity,
} from './policy/boardSchemaApproval'
import { validateBoardManifestApplyIntent } from './intents/schemas'
import type { CoreIntent } from './intents/schemas'
import { isAgentRuntimeDurabilityReady } from '../ai-employees/canonical/runtime/schemaReadiness'
import { whereRunLeaseHeld } from '../ai-employees/canonical/runtime/runTerminalGuards'

const CORE_SOURCE_SET = new Set<CoreEngineCommand['source']>(['chat', 'agent', 'automation', 'ui'])
const CORE_LANE_SET = new Set<CoreEngineCommand['lane']>(['chat', 'execution', 'advisor'])
const BOARD_MANIFEST_APPLY_INTENT = 'boards.import_manifest'

type BoardManifestApplyIntent = Extract<CoreIntent, { intent: typeof BOARD_MANIFEST_APPLY_INTENT }>

type CachedBoardManifestApply =
  | { kind: 'other' }
  | { kind: 'unknown' }
  | { kind: 'malformed' }
  | { kind: 'apply'; payload: BoardManifestApplyIntent['payload'] }

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function rawIntentName(rawIntent: unknown): string | null {
  let candidate = rawIntent
  if (typeof candidate === 'string') {
    try {
      candidate = JSON.parse(candidate)
    } catch {
      return null
    }
  }
  if (!isObjectRecord(candidate) || typeof candidate.intent !== 'string') return null
  return candidate.intent
}

function replyMessageIdFromResult(result: CoreEngineResult): string | null {
  if (!Array.isArray(result.data)) return null
  for (const item of result.data) {
    if (!isObjectRecord(item) || item.type !== 'chat.message.create.result') continue
    if (!isObjectRecord(item.message) || typeof item.message.id !== 'string') return null
    return item.message.id
  }
  return null
}

function canonicalChatFinalizerSeed(input: {
  source: CoreEngineCommand['source']
  tenantId: string
  agentId: string | null
  idempotencyKey: string | null
  intent: string
  actions: unknown[]
  gate: CoreGate
  policyReason: string
  requestContext?: CoreEngineRequestContext
}): CanonicalChatFinalizerSeed | null {
  const authority = input.requestContext?.canonicalChatRunCommitAuthority
  const action = input.actions.length === 1 ? input.actions[0] : null
  const actionRecord = isObjectRecord(action) ? action : null
  const payload = actionRecord && isObjectRecord(actionRecord.payload) ? actionRecord.payload : null
  if (
    input.source !== 'chat' ||
    input.intent !== 'chat.message.create' ||
    input.requestContext?.authenticatedTenantId !== input.tenantId ||
    !input.agentId ||
    !authority ||
    authority.tenantId !== input.tenantId ||
    authority.turnId !== input.requestContext.authenticatedChatTurnId ||
    !authority.turnId.trim() ||
    !authority.sessionId.trim() ||
    !authority.runId.trim() ||
    !authority.toolCallId.trim() ||
    !authority.leaseOwner.trim() ||
    !Number.isSafeInteger(authority.leaseGeneration) ||
    authority.leaseGeneration < 0 ||
    !input.idempotencyKey ||
    !actionRecord ||
    actionRecord.type !== 'chat.message.create' ||
    !payload ||
    payload.role !== 'assistant' ||
    payload.agent_session_id !== authority.sessionId ||
    payload.agent_session_run_id !== authority.runId ||
    payload.chat_turn_id !== authority.turnId ||
    typeof payload.thread_id !== 'string' ||
    typeof payload.content !== 'string'
  ) {
    return null
  }

  return {
    schema: CANONICAL_CHAT_FINALIZER_SEED_SCHEMA,
    tenant_id: input.tenantId,
    turn_id: authority.turnId,
    session_id: authority.sessionId,
    run_id: authority.runId,
    tool_call_id: authority.toolCallId,
    agent_id: input.agentId,
    idempotency_key: input.idempotencyKey,
    gate: input.gate,
    schema_version: CORE_ENGINE_SCHEMA_VERSION,
    schema_hash: CORE_ENGINE_SCHEMA_HASH,
    intent: 'chat.message.create',
    actions: input.actions,
    policy_reason: input.policyReason,
  }
}

async function tryCompleteQueuedCanonicalChatFinalizerTail(input: {
  source: CoreEngineCommand['source']
  tenantId: string
  agentId: string | null
  idempotencyKey: string | null
  rawIntent: unknown
  requestContext?: CoreEngineRequestContext
  stepId?: string | null
  actionLogId: string
}): Promise<CoreEngineResult | null> {
  const authority = input.requestContext?.canonicalChatRunCommitAuthority
  if (
    input.source !== 'chat' ||
    rawIntentName(input.rawIntent) !== 'chat.message.create' ||
    input.requestContext?.authenticatedTenantId !== input.tenantId ||
    !input.agentId ||
    !authority ||
    authority.tenantId !== input.tenantId ||
    authority.turnId !== input.requestContext.authenticatedChatTurnId ||
    !authority.turnId.trim() ||
    !authority.sessionId.trim() ||
    !authority.runId.trim() ||
    !authority.toolCallId.trim() ||
    !authority.leaseOwner.trim() ||
    !Number.isSafeInteger(authority.leaseGeneration) ||
    authority.leaseGeneration < 0 ||
    !input.idempotencyKey
  ) {
    return null
  }

  try {
    return await completeCanonicalChatFinalizerJournalTail({
      db: getDatabase(),
      actionLogId: input.actionLogId,
      idempotencyKey: input.idempotencyKey,
      binding: {
        tenantId: input.tenantId,
        turnId: authority.turnId,
        sessionId: authority.sessionId,
        runId: authority.runId,
        toolCallId: authority.toolCallId,
        agentId: input.agentId,
        stepId: input.stepId ?? authority.stepId,
      },
      lease: {
        mode: 'current',
        owner: authority.leaseOwner,
        generation: authority.leaseGeneration,
      },
    })
  } catch (error) {
    console.warn('[CoreEngine] Canonical Chat finalizer journal tail remains queued', {
      actionLogId: input.actionLogId,
      traceId: input.requestContext?.traceId ?? null,
      failure_class: error instanceof Error ? error.name : 'UnknownError',
      failure_code:
        error && typeof error === 'object' && 'code' in error
          ? String((error as { code?: unknown }).code)
          : null,
    })
    return null
  }
}

/**
 * Fence only trusted canonical Chat replays. Ordinary CoreEngine idempotency callers keep the
 * existing stored-result behavior; this check is for the in-process owner Chat runtime only.
 */
async function canonicalChatReplayRefusalReason(input: {
  source: CoreEngineCommand['source']
  tenantId: string
  idempotencyKey: string
  requestContext?: CoreEngineRequestContext
  result: CoreEngineResult
}): Promise<string | null> {
  const authority = input.requestContext?.canonicalChatRunCommitAuthority
  if (!authority) return null

  if (
    input.source !== 'chat' ||
    input.requestContext?.authenticatedTenantId !== input.tenantId ||
    input.requestContext.authenticatedChatTurnId !== authority.turnId ||
    authority.tenantId !== input.tenantId ||
    !authority.turnId.trim() ||
    !authority.sessionId.trim() ||
    !authority.runId.trim() ||
    !authority.toolCallId.trim() ||
    !authority.leaseOwner.trim() ||
    !Number.isSafeInteger(authority.leaseGeneration) ||
    authority.leaseGeneration < 0
  ) {
    return 'trusted_context_mismatch'
  }

  const actionLogId = input.result.action_log_id
  const messageId = replyMessageIdFromResult(input.result)
  const resultAuthority = input.result.runtime_authority
  if (!actionLogId || !messageId || resultAuthority?.step_settled !== true) {
    return 'stored_result_missing_commit_binding'
  }

  const db = getDatabase()
  if (!(await isAgentRuntimeDurabilityReady({ db }))) return 'durable_lease_unavailable'

  return db.transaction().execute(async (trx) => {
    const turn = await trx
      .selectFrom('chat_turn')
      .select([
        'id',
        'thread_id',
        'agent_session_id',
        'status',
        'terminal_reason',
        'final_message_id',
      ])
      .where('tenant_id', '=', authority.tenantId)
      .where('id', '=', authority.turnId)
      .forNoKeyUpdate()
      .executeTakeFirst()
    if (
      !turn ||
      turn.agent_session_id !== authority.sessionId ||
      turn.status !== 'completed' ||
      turn.terminal_reason !== 'assistant_reply_persisted' ||
      turn.final_message_id !== messageId
    ) {
      return 'turn_binding_mismatch'
    }

    const session = await lockCoreChatFinalizerSession(agentSessionScope(authority.tenantId, trx), { sessionId: authority.sessionId })
    if (!session) return 'session_binding_mismatch'

    // Do not compare against the lease that originally committed the reply: recovery may have
    // legitimately advanced the generation. Lock and verify the current live lease through all
    // remaining read checks so a takeover cannot race the validation window.
    const run = await lockCoreChatFinalizerRun(agentSessionScope(authority.tenantId, trx), { sessionId: authority.sessionId, runId: authority.runId, leaseOwner: authority.leaseOwner, leaseGeneration: authority.leaseGeneration })
    if (
      !run?.finished_at ||
      run.stop_reason !== 'chat_message_create' ||
      run.decision_state_after !== 'done_candidate'
    ) {
      return 'current_lease_or_terminal_run_mismatch'
    }

    const steps = await (async () => {
    const rows: Awaited<ReturnType<typeof listCoreFinalizerProofStepsPage>>['rows'] = []
    let after: string | null = null
    do {
      const page = await listCoreFinalizerProofStepsPage(agentSessionScope(authority.tenantId, trx), { sessionId: authority.sessionId, runId: authority.runId, toolCallId: authority.toolCallId, idempotencyKey: input.idempotencyKey, actionLogId: actionLogId, stepId: authority.stepId }, { after })
      rows.push(...page.rows)
      after = page.next
    } while (after)
    return rows
  })()
    if (steps.length !== 1) return 'step_binding_mismatch'
    const step = steps[0]
    const stepResult = isObjectRecord(step.result_json) ? step.result_json : null
    const stepAuthority =
      stepResult && isObjectRecord(stepResult.runtime_authority)
        ? stepResult.runtime_authority
        : null
    if (
      stepAuthority?.step_settled !== true ||
      stepAuthority.step_id !== step.id ||
      step.id !== resultAuthority.step_id ||
      stepResult?.message_id !== messageId
    ) {
      return 'step_result_binding_mismatch'
    }

    const action = await trx
      .selectFrom('action_log')
      .select(['id', 'status', 'result_json'])
      .where('tenant_id', '=', input.tenantId)
      .where('id', '=', actionLogId)
      .where('source', '=', 'chat')
      .where('idempotency_key', '=', input.idempotencyKey)
      .forUpdate()
      .executeTakeFirst()
    if (!action || action.status !== 'success') return 'action_log_binding_mismatch'

    const storedResult = isObjectRecord(action.result_json) ? action.result_json : null
    const storedAuthority =
      storedResult && isObjectRecord(storedResult.runtime_authority)
        ? storedResult.runtime_authority
        : null
    const storedMessageId = storedResult
      ? replyMessageIdFromResult(storedResult as unknown as CoreEngineResult)
      : null
    if (
      storedAuthority?.step_settled !== true ||
      storedAuthority.step_id !== resultAuthority.step_id ||
      storedMessageId !== messageId
    ) {
      return 'action_result_binding_mismatch'
    }

    const message = await trx
      .selectFrom('chat_messages')
      .select([
        'id',
        'thread_id',
        'role',
        'agent_session_id',
        'agent_session_run_id',
        'chat_turn_id',
      ])
      .where('id', '=', messageId)
      .forUpdate()
      .executeTakeFirst()
    if (
      !message ||
      message.role !== 'assistant' ||
      message.thread_id !== turn.thread_id ||
      message.agent_session_id !== authority.sessionId ||
      message.agent_session_run_id !== authority.runId ||
      message.chat_turn_id !== authority.turnId
    ) {
      return 'message_binding_mismatch'
    }

    return null
  })
}

function canonicalChatReplayRefused(result: CoreEngineResult, reason: string): CoreEngineResult {
  console.warn('[CoreEngine] CHAT_RUN_COMMIT_REPLAY_REFUSED', {
    reason,
    actionLogId: result.action_log_id,
  })
  return normalizeCoreEngineResult(
    {
      ...result,
      status: 'failed',
      result_json: null,
      error_json: null,
      assistant_text:
        'The committed Chat reply cannot be replayed under the current run authority.',
      execution: { ...result.execution, status: 'error', mutation_count: 0 },
      data: [],
      errors: [
        {
          code: 'CHAT_RUN_COMMIT_REPLAY_REFUSED',
          message: 'The committed Chat reply does not match the current lease and durable step.',
          details: { reason },
        },
      ],
      runtime_authority: undefined,
    },
    result.action_log_id
  )
}

function cachedBoardManifestApply(result: CoreEngineResult): CachedBoardManifestApply {
  const hasApplyResult = Boolean(
    result.data?.some(
      (entry) => isObjectRecord(entry) && entry.type === `${BOARD_MANIFEST_APPLY_INTENT}.result`
    )
  )
  if (!isObjectRecord(result.plan)) {
    return hasApplyResult ? { kind: 'malformed' } : { kind: 'unknown' }
  }
  const plan = result.plan
  const actions = Array.isArray(plan.actions) ? plan.actions : null
  const hasApplyAction = Boolean(
    actions?.some((action) => isObjectRecord(action) && action.type === BOARD_MANIFEST_APPLY_INTENT)
  )
  if (plan.intent !== BOARD_MANIFEST_APPLY_INTENT && !hasApplyAction) {
    if (hasApplyResult) return { kind: 'malformed' }
    return typeof plan.intent === 'string' && actions ? { kind: 'other' } : { kind: 'unknown' }
  }
  if (
    plan.intent !== BOARD_MANIFEST_APPLY_INTENT ||
    !actions ||
    actions.length !== 1 ||
    !isObjectRecord(actions[0]) ||
    actions[0].type !== BOARD_MANIFEST_APPLY_INTENT
  ) {
    return { kind: 'malformed' }
  }
  const validated = validateBoardManifestApplyIntent({
    intent: BOARD_MANIFEST_APPLY_INTENT,
    payload: actions[0].payload,
  })
  if (!validated) {
    return { kind: 'malformed' }
  }
  return { kind: 'apply', payload: validated.payload }
}

function boardManifestIdempotencyConflict(): OperationError {
  return new OperationError(
    'The idempotency key is already bound to a different or invalid Board manifest Apply request.',
    'IDEMPOTENCY_KEY_REUSED',
    409
  )
}

function defaultTraceId(context?: CoreEngineRequestContext): string {
  return context?.traceId ?? context?.actorContext?.traceId ?? crypto.randomUUID()
}

async function emitApprovalRequestedEventBestEffort(input: {
  context: ResolvedCoreContext
  source: CoreEngineCommand['source']
  actionLogId: string
  intentKey: string
}) {
  try {
    await activityEventService.emitPermissionEvent({
      eventType: 'sara.permission.requested',
      tenantId: input.context.tenant_id,
      workspaceId: input.context.tenant_id,
      userId: input.context.actor.type === 'user' ? input.context.actor.id : null,
      hatId: input.context.hat_id,
      actorType:
        input.context.actor.type === 'user'
          ? 'human_user'
          : input.context.actor.type === 'agent'
            ? 'sara_ai'
            : 'system',
      objectId: input.actionLogId,
      objectTitle: 'Action approval',
      destinationHref: `/approvals?approval=${encodeURIComponent(input.actionLogId)}`,
      parentObjectType: 'action_log',
      parentObjectId: input.actionLogId,
      action: 'requested',
      result: 'unknown',
      metadata: {
        action_log_id: input.actionLogId,
        approval_id: input.actionLogId,
        approval_state: 'pending',
        source: input.source,
        intent_key: input.intentKey,
      },
    })
  } catch (error) {
    console.error('[CoreEngine] Failed to emit approval requested activity event', {
      actionLogId: input.actionLogId,
      error,
    })
  }
}

function normalizeCoreCommand(command: CoreEngineCommand): CoreEngineCommand {
  const source = command.source
  const lane = command.lane
  const tenantId = typeof command.tenant_id === 'string' ? command.tenant_id.trim() : ''
  if (!tenantId) {
    throw new OperationError('tenant_id is required', 'VALIDATION_ERROR', 400)
  }
  if (!CORE_SOURCE_SET.has(source)) {
    throw new OperationError(`Invalid source "${String(source)}"`, 'VALIDATION_ERROR', 400)
  }
  if (!CORE_LANE_SET.has(lane)) {
    throw new OperationError(`Invalid lane "${String(lane)}"`, 'VALIDATION_ERROR', 400)
  }

  const principalType =
    command.principal_type ?? (command.actor?.type === 'user' ? 'human' : command.actor?.type)
  const principalId = command.principal_id ?? command.actor?.id
  if (!principalType || !principalId) {
    throw new OperationError(
      'principal_type and principal_id are required (or provide legacy actor).',
      'VALIDATION_ERROR',
      400
    )
  }

  return {
    ...command,
    tenant_id: tenantId,
    principal_type: principalType,
    principal_id: principalId,
  }
}

function clarificationResult(
  traceId: string,
  message: string,
  details?: unknown
): CoreEngineResult {
  return normalizeCoreEngineResult({
    status: 'needs_input',
    action_log_id: null,
    result_json: null,
    error_json: null,
    assistant_text: message,
    gate: 'confirm',
    execution: {
      status: 'noop',
      mutation_count: 0,
    },
    anchors: {
      last_email_thread_id: null,
      last_task_id: null,
      last_run_id: null,
      last_entity_refs: [],
    },
    schema_version: CORE_ENGINE_SCHEMA_VERSION,
    schema_hash: CORE_ENGINE_SCHEMA_HASH,
    system_actions: [],
    links: [],
    errors: details
      ? [
          {
            code: 'INTENT_PARSE',
            message,
            details,
          },
        ]
      : [],
    trace_id: traceId,
  })
}

function idempotencyRequiredResult(traceId: string): CoreEngineResult {
  return normalizeCoreEngineResult({
    status: 'needs_input',
    action_log_id: null,
    result_json: null,
    error_json: null,
    assistant_text: 'idempotency_key is required for chat, automation, and agent commands.',
    gate: 'confirm',
    execution: {
      status: 'noop',
      mutation_count: 0,
    },
    anchors: {
      last_email_thread_id: null,
      last_task_id: null,
      last_run_id: null,
      last_entity_refs: [],
    },
    schema_version: CORE_ENGINE_SCHEMA_VERSION,
    schema_hash: CORE_ENGINE_SCHEMA_HASH,
    system_actions: [],
    links: [],
    errors: [
      {
        code: 'MISSING_IDEMPOTENCY_KEY',
        message: 'idempotency_key is required for chat, automation, and agent sources.',
      },
    ],
    trace_id: traceId,
  })
}

function lanePolicyBlockedResult(input: {
  traceId: string
  lane: CoreEngineCommand['lane']
  intent: string
  reason: string
}): CoreEngineResult {
  return normalizeCoreEngineResult({
    status: 'denied',
    action_log_id: null,
    result_json: null,
    error_json: null,
    assistant_text: `Intent "${input.intent}" is blocked in ${input.lane} lane.`,
    gate: 'confirm',
    execution: {
      status: 'noop',
      mutation_count: 0,
    },
    anchors: {
      last_email_thread_id: null,
      last_task_id: null,
      last_run_id: null,
      last_entity_refs: [],
    },
    schema_version: CORE_ENGINE_SCHEMA_VERSION,
    schema_hash: CORE_ENGINE_SCHEMA_HASH,
    system_actions: [],
    links: [],
    errors: [
      {
        code: 'LANE_POLICY_BLOCKED',
        message: input.reason,
        details: {
          lane: input.lane,
          intent: input.intent,
        },
      },
    ],
    trace_id: input.traceId,
  })
}

function buildChatNoopResponse(traceId: string): CoreEngineResult {
  return normalizeCoreEngineResult({
    status: 'success',
    action_log_id: null,
    result_json: null,
    error_json: null,
    assistant_text:
      'Tell me the concrete request you want handled, and I will continue from there.',
    gate: 'instant',
    execution: {
      status: 'noop',
      mutation_count: 0,
    },
    anchors: {
      last_email_thread_id: null,
      last_task_id: null,
      last_run_id: null,
      last_entity_refs: [],
    },
    schema_version: CORE_ENGINE_SCHEMA_VERSION,
    schema_hash: CORE_ENGINE_SCHEMA_HASH,
    system_actions: [],
    links: [],
    errors: [],
    trace_id: traceId,
  })
}

function isParseError(
  result: IntentParseResult
): result is Extract<IntentParseResult, { ok: false }> {
  return result.ok === false
}

function toActionLogStatus(result: CoreEngineResult): ActionLogStatus {
  if (result.execution.status === 'error') {
    return 'error'
  }
  if (result.execution.status === 'queued') {
    return 'queued'
  }
  return 'success'
}

function collectAnchors(input: {
  data: unknown[] | undefined
  systemActions: CoreSystemAction[]
}): CoreAnchors {
  const anchorRefs = new Map<string, { entity_type: string; entity_id: string }>()
  let lastTaskId: string | null = null
  let lastEmailThreadId: string | null = null
  let lastRunId: string | null = null

  for (const action of input.systemActions) {
    if (!action.entity_id) continue
    const entityType = action.entity_type || 'entity'
    anchorRefs.set(`${entityType}:${action.entity_id}`, {
      entity_type: entityType,
      entity_id: action.entity_id,
    })
    if (entityType === 'task') {
      lastTaskId = action.entity_id
    }
    if (entityType === 'email_thread') {
      lastEmailThreadId = action.entity_id
    }
    if (entityType === 'agent_run' || entityType === 'automation_run') {
      lastRunId = action.entity_id
    }
  }

  if (Array.isArray(input.data)) {
    for (const item of input.data) {
      if (!item || typeof item !== 'object') continue
      const record = item as Record<string, unknown>
      const type = typeof record.type === 'string' ? record.type : ''
      if (
        type === 'email.thread_quick_info.result' ||
        type === 'email.thread_body_excerpt.result'
      ) {
        const thread = record.thread
        if (
          thread &&
          typeof thread === 'object' &&
          typeof (thread as Record<string, unknown>).id === 'string'
        ) {
          lastEmailThreadId = (thread as Record<string, unknown>).id as string
          anchorRefs.set(`email_thread:${lastEmailThreadId}`, {
            entity_type: 'email_thread',
            entity_id: lastEmailThreadId,
          })
        }
      }
      const runId =
        typeof record.run_id === 'string'
          ? record.run_id
          : typeof record.automation_run_id === 'string'
            ? record.automation_run_id
            : null
      if (runId) {
        lastRunId = runId
        anchorRefs.set(`agent_run:${runId}`, {
          entity_type: 'agent_run',
          entity_id: runId,
        })
      }
    }
  }

  return {
    last_email_thread_id: lastEmailThreadId,
    last_task_id: lastTaskId,
    last_run_id: lastRunId,
    last_entity_refs: [...anchorRefs.values()].slice(-25),
  }
}

function isStructuredCommandRequired(command: CoreEngineCommand): boolean {
  return command.source === 'chat'
}

function answerOnlyResult(traceId: string, answer: string): CoreEngineResult {
  return normalizeCoreEngineResult({
    status: 'success',
    action_log_id: null,
    result_json: null,
    error_json: null,
    assistant_text: answer,
    gate: 'instant',
    execution: {
      status: 'noop',
      mutation_count: 0,
    },
    anchors: {
      last_email_thread_id: null,
      last_task_id: null,
      last_run_id: null,
      last_entity_refs: [],
    },
    schema_version: CORE_ENGINE_SCHEMA_VERSION,
    schema_hash: CORE_ENGINE_SCHEMA_HASH,
    system_actions: [],
    links: [],
    errors: [],
    trace_id: traceId,
  })
}

interface AgentJournalMeta {
  agent_id: string | null
  hat_id: string | null
  injection_hash: string | null
}

export async function resolveAgentJournalMeta(
  context: Pick<ResolvedCoreContext, 'tenant_id' | 'principal' | 'hat_id'>,
  requestContext?: CoreEngineRequestContext,
  options: { initializeMissingPrompt?: boolean } = {}
): Promise<AgentJournalMeta> {
  if (context.principal.type !== 'agent') {
    return {
      agent_id: null,
      hat_id: context.hat_id ?? null,
      injection_hash: null,
    }
  }

  const authority = requestContext?.canonicalChatRunCommitAuthority
  if (authority && requestContext?.preparedAgentJournalMeta) {
    const prepared = await requestContext.preparedAgentJournalMeta.catch(() => null)
    if (prepared && prepared.tenantId === context.tenant_id && prepared.agentId === context.principal.id &&
        prepared.hatId === context.hat_id && prepared.tenantId === authority.tenantId &&
        prepared.turnId === authority.turnId && prepared.sessionId === authority.sessionId &&
        prepared.runId === authority.runId) {
      return { agent_id: context.principal.id, hat_id: context.hat_id, injection_hash: prepared.injectionHash }
    }
  }
  try {
    const previewArgs = [context.tenant_id, context.principal.id, context.hat_id ?? null] as const
    const preview = options.initializeMissingPrompt === false
      ? await agentRuntimeService.getResolvedPromptPreview(...previewArgs, { initializeMissingPrompt: false })
      : await agentRuntimeService.getResolvedPromptPreview(...previewArgs)
    return {
      agent_id: context.principal.id,
      hat_id: context.hat_id ?? null,
      injection_hash: preview.injection_hash || null,
    }
  } catch {
    return {
      agent_id: context.principal.id,
      hat_id: context.hat_id ?? null,
      injection_hash: null,
    }
  }
}

/** Same audit preview as Core's late path, overlapped with the Lean provider wait. */
export async function prepareCanonicalChatJournalMeta(input: {
  tenantId: string; agentId: string; turnId: string; sessionId: string; runId: string
}): Promise<PreparedCanonicalChatJournalMeta | null> {
  try {
    // chatTools deliberately passes no top-level thread/active_hat. Keep that exact
    // unassigned-Hat resolution; a thread Hat would change the policy context.
    const hatId = await readUnassignedHatId(getDatabase(), input.tenantId)
    if (!hatId) return null
    const metadata = await resolveAgentJournalMeta({ tenant_id: input.tenantId,
      principal: { type: 'agent', id: input.agentId }, hat_id: hatId }, undefined, { initializeMissingPrompt: false })
    if (!metadata.injection_hash) return null
    return { ...input, hatId, injectionHash: metadata.injection_hash }
  } catch { return null }
}

export class CoreEngine {
  async execute(
    command: CoreEngineCommand,
    requestContext?: CoreEngineRequestContext
  ): Promise<CoreEngineResult> {
    const approval = (await import('../services/ActionApprovalService')).approvedProactiveCoreExecution(command, requestContext)
    command = normalizeCoreCommand(approval.command)
    requestContext = approval.requestContext

    if (!env.CORE_ENGINE_ENABLED) {
      throw new OperationError(
        'CoreEngine execution is disabled by feature flag',
        'FEATURE_DISABLED',
        503
      )
    }

    if (
      !isCoreEngineCanaryEnabled({
        tenantId: command.tenant_id,
        source: command.source,
      })
    ) {
      throw new OperationError(
        'CoreEngine is canary-restricted for this tenant/source',
        'FEATURE_DISABLED',
        503
      )
    }

    const traceId = defaultTraceId(requestContext)

    if (
      requestContext?.authenticatedTenantId &&
      requestContext.authenticatedTenantId !== command.tenant_id
    ) {
      throw new OperationError('tenant_id mismatch with authenticated context', 'FORBIDDEN', 403)
    }

    const recordTaskPhases = command.source === 'ui' &&
      (command.raw_intent?.intent === 'tasks.create' || command.raw_intent?.intent === 'tasks.move_status')
    const taskPhase = <T>(phase: string, work: () => Promise<T>): Promise<T> => {
      if (!recordTaskPhases) return work()
      const scope = createDbStatementCounterScope()
      const started = performance.now()
      return scope.run(async () => {
        try {
          return await work()
        } finally {
          // Telemetry must never replace a command's return value or original error.
          try {
            console.info('[TaskLatency] phase', {
              event: 'tasks.phase', phase, trace_id: traceId,
              operation: command.raw_intent?.intent,
              elapsed_ms: Number((performance.now() - started).toFixed(3)),
              wire_queries: scope.wireQueries(),
              count_scope: 'shared_pg_client_calls_including_tenant_context',
            })
          } catch { /* Preserve the command outcome if logging is unavailable. */ }
        }
      })
    }

    // Record only the canonical reply's existing step timing snapshot. All awaited owners and
    // their order stay unchanged; post-finalizer timings would miss the atomic step snapshot.
    const recordReplyTiming = command.source === 'chat' &&
      command.raw_intent?.intent === 'chat.message.create' &&
      Boolean(requestContext?.canonicalChatRunCommitAuthority)
    const replyMark = (name: string) => {
      if (recordReplyTiming) markStepTiming(`writer.core.${name}_offset_ms`)
    }
    const replyAwait = <T>(name: string, work: () => Promise<T>): Promise<T> =>
      recordReplyTiming ? timeStepAwait(`writer.core.${name}_ms`, work) : work()
    replyMark('entered')
    const resolvedContext = await taskPhase('core_context', () =>
      replyAwait('resolve_context', () =>
        resolveCoreContext(command, requestContext?.preloadedChatThread, requestContext)))
    let agentJournalMeta = await replyAwait('agent_journal', () => resolveAgentJournalMeta(resolvedContext, requestContext))
    const idempotencyKey = command.idempotency_key?.trim() || null
    let reservedActionLogId: string | null = null
    let effectiveRawIntent = command.raw_intent
    let effectiveToolSchemaHash = command.tool_schema_hash?.trim() || null

    if (command.command_envelope) {
      const parsedEnvelope = coreCommandEnvelopeSchema.safeParse(command.command_envelope)
      if (!parsedEnvelope.success) {
        const result = clarificationResult(
          traceId,
          'command_envelope failed schema validation.',
          parsedEnvelope.error.issues
        )
        const actionLogId = await createActionLogEntry({
          context: resolvedContext,
          source: command.source,
          trace_id: traceId,
          agent_id: agentJournalMeta.agent_id,
          hat_id: agentJournalMeta.hat_id,
          injection_hash: agentJournalMeta.injection_hash,
          idempotency_key: idempotencyKey,
          intent_json: {
            command_envelope: command.command_envelope,
          },
          plan_json: null,
          result_json: result,
          status: 'error',
          error: parsedEnvelope.error.issues,
          tool_schema_hash: effectiveToolSchemaHash,
        })
        return normalizeCoreEngineResult(result, actionLogId)
      }

      if (parsedEnvelope.data.type === 'answer_only') {
        const result = answerOnlyResult(traceId, parsedEnvelope.data.answer)
        const actionLogId = await createActionLogEntry({
          context: resolvedContext,
          source: command.source,
          trace_id: traceId,
          agent_id: agentJournalMeta.agent_id,
          hat_id: agentJournalMeta.hat_id,
          injection_hash: agentJournalMeta.injection_hash,
          idempotency_key: idempotencyKey,
          intent_json: {
            command_envelope: parsedEnvelope.data,
          },
          plan_json: null,
          result_json: result,
          status: 'success',
          tool_schema_hash: effectiveToolSchemaHash,
        })
        return normalizeCoreEngineResult(result, actionLogId)
      }

      if (parsedEnvelope.data.type === 'clarify') {
        const result = clarificationResult(traceId, parsedEnvelope.data.question, {
          options: parsedEnvelope.data.options ?? [],
        })
        const actionLogId = await createActionLogEntry({
          context: resolvedContext,
          source: command.source,
          trace_id: traceId,
          agent_id: agentJournalMeta.agent_id,
          hat_id: agentJournalMeta.hat_id,
          injection_hash: agentJournalMeta.injection_hash,
          idempotency_key: idempotencyKey,
          intent_json: {
            command_envelope: parsedEnvelope.data,
          },
          plan_json: null,
          result_json: result,
          status: 'success',
          tool_schema_hash: effectiveToolSchemaHash,
        })
        return normalizeCoreEngineResult(result, actionLogId)
      }

      effectiveRawIntent = parsedEnvelope.data.intent
      effectiveToolSchemaHash = parsedEnvelope.data.tool_schema_hash ?? effectiveToolSchemaHash
    } else if (
      isStructuredCommandRequired(command) &&
      env.STRICT_COMMAND_SCHEMA &&
      typeof command.raw_intent !== 'undefined'
    ) {
      const parsedImplicit = coreCommandEnvelopeSchema.safeParse({
        type: 'tool_call',
        intent: command.raw_intent,
      })
      if (parsedImplicit.success && parsedImplicit.data.type === 'tool_call') {
        effectiveRawIntent = parsedImplicit.data.intent
      }
    }

    let boardManifestPrincipalContext: BoardViewPrincipalContext | undefined
    let boardManifestApplyIntent: BoardManifestApplyIntent | null = null
    if (rawIntentName(effectiveRawIntent) === BOARD_MANIFEST_APPLY_INTENT) {
      const validatedManifestApply = validateBoardManifestApplyIntent(effectiveRawIntent)
      if (!validatedManifestApply) {
        throw new OperationError(
          'Board manifest Apply request failed schema validation.',
          'VALIDATION_ERROR',
          400
        )
      }
      boardManifestApplyIntent = validatedManifestApply

      if (command.execution_mode === 'dry_run' || command.dry_run_approval_requested === true) {
        throw new OperationError(
          'Board manifest Apply requires a direct live confirmation.',
          'POLICY_VIOLATION',
          403
        )
      }
      if (
        requestContext?.authenticatedTenantId !== resolvedContext.tenant_id ||
        requestContext?.authenticatedUserId !== resolvedContext.principal.id ||
        !boardManifestApplyExecutionAllowed({
          source: command.source,
          lane: command.lane,
          intent: BOARD_MANIFEST_APPLY_INTENT,
          tenantId: resolvedContext.tenant_id,
          principalType: resolvedContext.principal.type,
          principalId: resolvedContext.principal.id,
          actorType: resolvedContext.actor.type,
          actorId: resolvedContext.actor.id,
          requestContext,
        })
      ) {
        throw new OperationError(
          'Board manifest Apply requires an authenticated direct human UI execution.',
          'POLICY_VIOLATION',
          403
        )
      }

      let tenantContext
      try {
        tenantContext = await tenantAccessService.resolveTenantContext({
          userId: resolvedContext.principal.id,
          requestedTenantId: resolvedContext.tenant_id,
        })
      } catch (error) {
        if (error instanceof TenantAccessError) {
          throw new OperationError(error.message, 'FORBIDDEN', error.statusCode)
        }
        throw error
      }
      if (tenantContext.tenantId !== resolvedContext.tenant_id || !tenantContext.tenantRole) {
        throw new OperationError(
          'Board manifest Apply requires current access to the authenticated tenant.',
          'FORBIDDEN',
          403
        )
      }
      boardManifestPrincipalContext = {
        id: resolvedContext.principal.id,
        tenantRole: tenantContext.tenantRole,
        isPlatformAdmin: tenantContext.isPlatformAdmin,
      }
      await boardManifestApplyService.assertTargetAuthority({
        tenantId: resolvedContext.tenant_id,
        principal: boardManifestPrincipalContext,
        target: boardManifestApplyIntent.payload.target,
        manifest: boardManifestApplyIntent.payload.manifest,
      })
    }

    if (idempotencyKey) {
      const existing = await replyAwait('idempotency_lookup', () => getIdempotencyLookup(
        resolvedContext.tenant_id,
        command.source,
        idempotencyKey
      ))
      if (existing.kind === 'replay') {
        const cachedApply = cachedBoardManifestApply(existing.result)
        if (cachedApply.kind === 'malformed') {
          throw boardManifestIdempotencyConflict()
        }
        if (cachedApply.kind === 'apply') {
          if (
            !boardManifestApplyIntent ||
            boardSchemaPayloadHash(cachedApply.payload) !==
              boardSchemaPayloadHash(boardManifestApplyIntent.payload)
          ) {
            throw boardManifestIdempotencyConflict()
          }
        } else if (boardManifestApplyIntent) {
          // A key already bound to another or unparseable result must never satisfy Apply.
          throw boardManifestIdempotencyConflict()
        }
        const replayRefusal = await canonicalChatReplayRefusalReason({
          source: command.source,
          tenantId: resolvedContext.tenant_id,
          idempotencyKey,
          requestContext,
          result: existing.result,
        })
        if (replayRefusal) return canonicalChatReplayRefused(existing.result, replayRefusal)
        return normalizeCoreEngineResult(existing.result, existing.result.action_log_id)
      }
      if (existing.kind === 'in_progress') {
        const repaired = await tryCompleteQueuedCanonicalChatFinalizerTail({
          source: command.source,
          tenantId: resolvedContext.tenant_id,
          agentId: agentJournalMeta.agent_id,
          idempotencyKey,
          rawIntent: effectiveRawIntent,
          requestContext,
          actionLogId: existing.actionLogId,
        })
        if (repaired) return normalizeCoreEngineResult(repaired, existing.actionLogId)
        return normalizeCoreEngineResult(
          buildInProgressIdempotencyResult(existing.traceId, 'confirm'),
          existing.actionLogId
        )
      }
    } else if (isIdempotencyRequired(command.source)) {
      const result = idempotencyRequiredResult(traceId)
      const actionLogId = await createActionLogEntry({
        context: resolvedContext,
        source: command.source,
        trace_id: traceId,
        agent_id: agentJournalMeta.agent_id,
        hat_id: agentJournalMeta.hat_id,
        injection_hash: agentJournalMeta.injection_hash,
        idempotency_key: null,
        intent_json: {
          raw_intent: effectiveRawIntent ?? null,
          message_text: command.message_text ?? null,
          command_envelope: command.command_envelope ?? null,
        },
        plan_json: null,
        result_json: result,
        status: 'error',
        error: result.errors,
        tool_schema_hash: effectiveToolSchemaHash,
      })
      return normalizeCoreEngineResult(result, actionLogId)
    }

    const allowMessageInference =
      command.source === 'chat' || command.lane === 'chat' ? true : !env.STRICT_COMMAND_SCHEMA

    replyMark('parse_started')
    const intentResult = parseIntent({
      raw_intent: effectiveRawIntent,
      message_text: command.message_text ?? null,
      allow_message_inference: allowMessageInference,
    })

    replyMark('parse_completed')
    if (isParseError(intentResult)) {
      if (
        intentResult.code === 'MISSING_INTENT' &&
        (command.source === 'chat' || command.lane === 'chat')
      ) {
        const result = buildChatNoopResponse(traceId)
        const actionLogId = await createActionLogEntry({
          context: resolvedContext,
          source: command.source,
          trace_id: traceId,
          agent_id: agentJournalMeta.agent_id,
          hat_id: agentJournalMeta.hat_id,
          injection_hash: agentJournalMeta.injection_hash,
          idempotency_key: idempotencyKey,
          intent_json: {
            raw_intent: effectiveRawIntent ?? null,
            message_text: command.message_text ?? null,
            command_envelope: command.command_envelope ?? null,
            resolution: 'chat_noop_fallback',
          },
          plan_json: null,
          result_json: result,
          status: 'success',
          error: null,
          tool_schema_hash: effectiveToolSchemaHash,
        })
        return normalizeCoreEngineResult(result, actionLogId)
      }

      if (intentResult.code === 'VALIDATION_ERROR') {
        await incrementCoreRuntimeMetric({
          tenantId: resolvedContext.tenant_id,
          key: 'schema_reject_rate',
          value: 1,
        }).catch(() => undefined)
      }
      const result = clarificationResult(traceId, intentResult.message, intentResult.issues)
      const actionLogId = await createActionLogEntry({
        context: resolvedContext,
        source: command.source,
        trace_id: traceId,
        agent_id: agentJournalMeta.agent_id,
        hat_id: agentJournalMeta.hat_id,
        injection_hash: agentJournalMeta.injection_hash,
        idempotency_key: idempotencyKey,
        intent_json: {
          raw_intent: effectiveRawIntent ?? null,
          message_text: command.message_text ?? null,
          command_envelope: command.command_envelope ?? null,
        },
        plan_json: null,
        result_json: result,
        status: 'error',
        error: intentResult.issues ?? intentResult.message,
        tool_schema_hash: effectiveToolSchemaHash,
      })
      return normalizeCoreEngineResult(result, actionLogId)
    }

    let boardSchemaApprovalBinding: BoardSchemaApprovalBinding | null = null
    let authorizedChatRequester = false
    const parsedIntentKey = intentResult.intent.intent
    if (isBoardSchemaApprovalIntent(parsedIntentKey)) {
      const payload = intentResult.intent.payload as Record<string, unknown>
      const authoringIdentity: BoardSchemaExecutionIdentity = {
        source: command.source,
        lane: command.lane,
        intent: parsedIntentKey,
        tenantId: resolvedContext.tenant_id,
        principalType: resolvedContext.principal.type,
        principalId: resolvedContext.principal.id,
        actorType: resolvedContext.actor.type,
        actorId: resolvedContext.actor.id,
        expectedSchemaVersion: payload.expected_schema_version,
        executionMode: command.execution_mode,
        approvalRequested: command.dry_run_approval_requested,
        requestContext,
      }
      const boardSchemaChatAgentId = boardSchemaChatAgentAttribution(authoringIdentity)
      if (boardSchemaChatAgentId) {
        agentJournalMeta = { ...agentJournalMeta, agent_id: boardSchemaChatAgentId }
      }
      let authoringAllowed = boardSchemaAuthoringExecutionAllowed(authoringIdentity)
      if (authoringAllowed && parsedIntentKey.startsWith('boards.entity_types.')) {
        const access = await tenantAccessService.resolveTenantContextFresh({
          userId: resolvedContext.principal.id,
          requestedTenantId: resolvedContext.tenant_id,
        })
        authoringAllowed = boardSchemaTypeAdminAllowed(resolvedContext.tenant_id, access)
      }
      authorizedChatRequester = command.source === 'chat' && authoringAllowed
      if (!authoringAllowed) {
        const result = lanePolicyBlockedResult({
          traceId,
          lane: command.lane,
          intent: parsedIntentKey,
          reason:
            'Board schema writes require an authenticated human; type proposals require a current workspace administrator and explicit approval.',
        })
        const actionLogId = await createActionLogEntry({
          context: resolvedContext,
          source: command.source,
          trace_id: traceId,
          agent_id: agentJournalMeta.agent_id,
          hat_id: agentJournalMeta.hat_id,
          injection_hash: agentJournalMeta.injection_hash,
          idempotency_key: idempotencyKey,
          intent_json: intentResult.intent,
          plan_json: null,
          result_json: result,
          status: 'error',
          error: result.errors,
          tool_schema_hash: effectiveToolSchemaHash,
        })
        return normalizeCoreEngineResult(result, actionLogId)
      }

      if (
        (command.source === 'ui' || authorizedChatRequester) &&
        command.dry_run_approval_requested &&
        command.execution_mode === 'dry_run'
      ) {
        const expectedSchemaVersion = payload.expected_schema_version
        if (
          !isBoardSchemaConfirmExecutableIntent(parsedIntentKey) ||
          !Number.isInteger(expectedSchemaVersion) ||
          Number(expectedSchemaVersion) < 0
        ) {
          const result = lanePolicyBlockedResult({
            traceId,
            lane: command.lane,
            intent: parsedIntentKey,
            reason:
              'Board schema approval requires a supported confirmed action and schema version.',
          })
          const actionLogId = await createActionLogEntry({
            context: resolvedContext,
            source: command.source,
            trace_id: traceId,
            agent_id: agentJournalMeta.agent_id,
            hat_id: agentJournalMeta.hat_id,
            injection_hash: agentJournalMeta.injection_hash,
            idempotency_key: idempotencyKey,
            intent_json: intentResult.intent,
            plan_json: null,
            result_json: result,
            status: 'error',
            error: result.errors,
            tool_schema_hash: effectiveToolSchemaHash,
          })
          return normalizeCoreEngineResult(result, actionLogId)
        }

        try {
          const observedSchemaVersion = await entitySchemaService.observeApprovalSchemaVersion(
            resolvedContext.tenant_id,
            parsedIntentKey,
            payload
          )
          if (observedSchemaVersion !== Number(expectedSchemaVersion)) {
            throw new OperationError(
              'The Board schema version changed before approval was requested',
              'CONFLICT',
              409
            )
          }
          boardSchemaApprovalBinding = createBoardSchemaApprovalBinding({
            source: command.source as 'ui' | 'chat',
            tenantId: resolvedContext.tenant_id,
            principalId: resolvedContext.principal.id,
            intent: parsedIntentKey,
            payload,
            observedSchemaVersion,
          })
        } catch (error) {
          const result = lanePolicyBlockedResult({
            traceId,
            lane: command.lane,
            intent: parsedIntentKey,
            reason:
              error instanceof Error
                ? error.message
                : 'Board schema target could not be bound to a current schema version.',
          })
          const actionLogId = await createActionLogEntry({
            context: resolvedContext,
            source: command.source,
            trace_id: traceId,
            agent_id: agentJournalMeta.agent_id,
            hat_id: agentJournalMeta.hat_id,
            injection_hash: agentJournalMeta.injection_hash,
            idempotency_key: idempotencyKey,
            intent_json: intentResult.intent,
            plan_json: null,
            result_json: result,
            status: 'error',
            error: result.errors,
            tool_schema_hash: effectiveToolSchemaHash,
          })
          return normalizeCoreEngineResult(result, actionLogId)
        }
      }
    }

    const policy = await taskPhase('core_policy', () =>
      replyAwait('policy_decision', () =>
        resolvePolicyDecision(resolvedContext.tenant_id, intentResult.intent)))
    const intentRisk = classifyIntentRisk(intentResult.intent.intent)
    const initiativeArchiveConfirmed =
      intentResult.intent.intent === 'initiative.archive' &&
      intentResult.intent.payload.confirmed === true
    if (command.lane === 'chat' && intentRisk !== 'read') {
      const result = lanePolicyBlockedResult({
        traceId,
        lane: command.lane,
        intent: intentResult.intent.intent,
        reason:
          'Chat lane is read-only for CoreEngine intents. Use Agentic run execution for mutations.',
      })
      const actionLogId = await createActionLogEntry({
        context: resolvedContext,
        source: command.source,
        trace_id: traceId,
        agent_id: agentJournalMeta.agent_id,
        hat_id: agentJournalMeta.hat_id,
        injection_hash: agentJournalMeta.injection_hash,
        idempotency_key: idempotencyKey,
        intent_json: intentResult.intent,
        plan_json: null,
        result_json: result,
        status: 'error',
        error: result.errors,
        tool_schema_hash: effectiveToolSchemaHash,
      })
      return normalizeCoreEngineResult(result, actionLogId)
    }
    if (command.lane === 'advisor' && intentRisk !== 'read') {
      const result = lanePolicyBlockedResult({
        traceId,
        lane: command.lane,
        intent: intentResult.intent.intent,
        reason: 'Advisor lane is read-only and cannot execute mutation or destructive intents.',
      })
      const actionLogId = await createActionLogEntry({
        context: resolvedContext,
        source: command.source,
        trace_id: traceId,
        agent_id: agentJournalMeta.agent_id,
        hat_id: agentJournalMeta.hat_id,
        injection_hash: agentJournalMeta.injection_hash,
        idempotency_key: idempotencyKey,
        intent_json: intentResult.intent,
        plan_json: null,
        result_json: result,
        status: 'error',
        error: result.errors,
        tool_schema_hash: effectiveToolSchemaHash,
      })
      return normalizeCoreEngineResult(result, actionLogId)
    }
    if (
      intentResult.intent.intent === 'initiative.archive' &&
      !isConfirmedDirectHumanInitiativeArchive({
        command,
        principalType: resolvedContext.principal.type,
        principalId: resolvedContext.principal.id,
        actorType: resolvedContext.actor.type,
        actorId: resolvedContext.actor.id,
        requestContext,
        intent: intentResult.intent.intent,
        confirmed: initiativeArchiveConfirmed,
      })
    ) {
      const result = lanePolicyBlockedResult({
        traceId,
        lane: command.lane,
        intent: intentResult.intent.intent,
        reason:
          'Archiving a project requires the explicit confirmation of the person, in the app or in the current chat message.',
      })
      const actionLogId = await createActionLogEntry({
        context: resolvedContext,
        source: command.source,
        trace_id: traceId,
        agent_id: agentJournalMeta.agent_id,
        hat_id: agentJournalMeta.hat_id,
        injection_hash: agentJournalMeta.injection_hash,
        idempotency_key: idempotencyKey,
        intent_json: intentResult.intent,
        plan_json: null,
        result_json: result,
        status: 'error',
        error: result.errors,
        tool_schema_hash: effectiveToolSchemaHash,
      })
      return normalizeCoreEngineResult(result, actionLogId)
    }
    if (
      shouldApplyManualAutonomyBlock({
        command,
        principalType: resolvedContext.principal.type,
        principalId: resolvedContext.principal.id,
        actorType: resolvedContext.actor.type,
        actorId: resolvedContext.actor.id,
        requestContext,
        intentRisk,
        intent: intentResult.intent.intent,
        hatId: resolvedContext.hat_id,
        confirmed: initiativeArchiveConfirmed,
      })
    ) {
      try {
        const mandate = await replyAwait('mandate_profile', () => hatContextHubService.getMandateProfile(
          resolvedContext.tenant_id,
          resolvedContext.hat_id
        ))
        if (mandate.autonomy_level === 'manual') {
          const result = lanePolicyBlockedResult({
            traceId,
            lane: command.lane,
            intent: intentResult.intent.intent,
            reason:
              'Destructive execution is blocked while hat autonomy level is Manual Only. Complete mandate profile first.',
          })
          const actionLogId = await createActionLogEntry({
            context: resolvedContext,
            source: command.source,
            trace_id: traceId,
            agent_id: agentJournalMeta.agent_id,
            hat_id: agentJournalMeta.hat_id,
            injection_hash: agentJournalMeta.injection_hash,
            idempotency_key: idempotencyKey,
            intent_json: intentResult.intent,
            plan_json: null,
            result_json: result,
            status: 'error',
            error: result.errors,
            tool_schema_hash: effectiveToolSchemaHash,
          })
          return normalizeCoreEngineResult(result, actionLogId)
        }
      } catch {
        // If mandate lookup fails, do not hard-fail execution path.
      }
    }
    const gate = policy.gate
    replyMark('plan_started')
    const plan = buildPlanFromIntent(intentResult.intent)
    replyMark('plan_completed')
    const canonicalFinalizerSeed = canonicalChatFinalizerSeed({
      source: command.source,
      tenantId: resolvedContext.tenant_id,
      agentId: agentJournalMeta.agent_id,
      idempotencyKey,
      intent: intentResult.intent.intent,
      actions: plan.actions,
      gate,
      policyReason: policy.reason,
      requestContext,
    })

    if (idempotencyKey) {
      const reservation = await replyAwait('reserve_action_log', () => reserveIdempotentRun({
        context: resolvedContext,
        source: command.source,
        trace_id: traceId,
        idempotency_key: idempotencyKey,
        agent_id: agentJournalMeta.agent_id,
        hat_id: agentJournalMeta.hat_id,
        injection_hash: agentJournalMeta.injection_hash,
        intent_json: intentResult.intent,
        plan_json: {
          actions: plan.actions,
          policy_reason: policy.reason,
          ...(canonicalFinalizerSeed
            ? { [CANONICAL_CHAT_FINALIZER_SEED_KEY]: canonicalFinalizerSeed }
            : {}),
        },
        tool_schema_hash: effectiveToolSchemaHash,
      }))

      if (reservation.kind === 'replay') {
        const replayRefusal = await canonicalChatReplayRefusalReason({
          source: command.source,
          tenantId: resolvedContext.tenant_id,
          idempotencyKey,
          requestContext,
          result: reservation.result,
        })
        if (replayRefusal) return canonicalChatReplayRefused(reservation.result, replayRefusal)
        return normalizeCoreEngineResult(reservation.result, reservation.result.action_log_id)
      }
      if (reservation.kind === 'in_progress') {
        const repaired = await tryCompleteQueuedCanonicalChatFinalizerTail({
          source: command.source,
          tenantId: resolvedContext.tenant_id,
          agentId: agentJournalMeta.agent_id,
          idempotencyKey,
          rawIntent: effectiveRawIntent,
          requestContext,
          actionLogId: reservation.actionLogId,
        })
        if (repaired) return normalizeCoreEngineResult(repaired, reservation.actionLogId)
        return normalizeCoreEngineResult(
          buildInProgressIdempotencyResult(reservation.traceId, gate),
          reservation.actionLogId
        )
      }
      reservedActionLogId = reservation.actionLogId
    }

    if (command.execution_mode === 'dry_run') {
      const result = buildCoreEngineResponse({
        trace_id: traceId,
        gate: 'confirm',
        intent: intentResult.intent.intent,
        assistant_text_override: `Dry-run preview created for ${intentResult.intent.intent}. No mutation executed.`,
        policy_reason: policy.reason,
        actions: plan.actions,
        data: [],
        execution: {
          status: 'noop',
          mutation_count: 0,
        },
        links: [],
        system_actions: [],
        anchors: {
          last_email_thread_id: null,
          last_task_id: null,
          last_run_id: null,
          last_entity_refs: [],
        },
      })
      const actionLogId = reservedActionLogId
        ? (await updateActionLogEntry(reservedActionLogId, {
            agent_id: agentJournalMeta.agent_id,
            hat_id: agentJournalMeta.hat_id,
            injection_hash: agentJournalMeta.injection_hash,
            idempotency_key: idempotencyKey,
            intent_json: intentResult.intent,
            plan_json: boardSchemaApprovalBinding
              ? {
                  ...(result.plan as Record<string, unknown>),
                  board_schema_approval: boardSchemaApprovalBinding,
                }
              : result.plan,
            result_json: result,
            status: 'success',
            error: null,
            tool_schema_hash: effectiveToolSchemaHash,
            approval_state: command.dry_run_approval_requested ? 'pending' : 'none',
          }),
          reservedActionLogId)
        : await createActionLogEntry({
            context: resolvedContext,
            source: command.source,
            trace_id: traceId,
            agent_id: agentJournalMeta.agent_id,
            hat_id: agentJournalMeta.hat_id,
            injection_hash: agentJournalMeta.injection_hash,
            idempotency_key: idempotencyKey,
            intent_json: intentResult.intent,
            plan_json: boardSchemaApprovalBinding
              ? {
                  ...(result.plan as Record<string, unknown>),
                  board_schema_approval: boardSchemaApprovalBinding,
                }
              : result.plan,
            result_json: result,
            status: 'success',
            error: null,
            tool_schema_hash: effectiveToolSchemaHash,
            approval_state: command.dry_run_approval_requested ? 'pending' : 'none',
          })

      if (command.dry_run_approval_requested) {
        await emitApprovalRequestedEventBestEffort({
          context: resolvedContext,
          source: command.source,
          actionLogId,
          intentKey: intentResult.intent.intent,
        })
      }

      await writeCoreTimelineEvent({
        context: resolvedContext,
        source: command.source,
        trace_id: traceId,
        action_log_id: actionLogId,
        intent: intentResult.intent.intent,
        gate: 'confirm',
        execution_status: 'noop',
        mutation_count: 0,
      })

      await writeCoreAuditEvent({
        context: resolvedContext,
        source: command.source,
        trace_id: traceId,
        action_log_id: actionLogId,
        status: 'success',
      })

      return normalizeCoreEngineResult(result, actionLogId)
    }

    try {
      replyMark('execute_plan_entered')
      const executionResult = await executePlan({
        context: resolvedContext,
        plan,
        gate,
        traceId,
        source: command.source,
        lane: command.lane,
        boardSchemaChatRequestContext: authorizedChatRequester ? requestContext : undefined,
        boardManifestRequestContext: requestContext,
        approvedCalendarDecision:
          requestContext?.authenticatedTenantId === resolvedContext.tenant_id &&
          requestContext.authenticatedUserId === resolvedContext.principal.id
            ? requestContext.approvedCalendarDecision
            : undefined,
        approvedCalendarCleanup:
          requestContext?.authenticatedTenantId === resolvedContext.tenant_id &&
          requestContext.authenticatedUserId === resolvedContext.principal.id
            ? requestContext.approvedCalendarCleanup
            : undefined,
        boardManifestPrincipalContext,
        companyMasterPlanPrincipalUserId:
          requestContext?.authenticatedTenantId === resolvedContext.tenant_id
            ? requestContext.authenticatedUserId
            : undefined,
        companySetupTaskContext:
          requestContext?.authenticatedTenantId === resolvedContext.tenant_id &&
          requestContext.companySetupTaskContext?.actorContext.tenantId ===
            resolvedContext.tenant_id
            ? requestContext.companySetupTaskContext
            : undefined,
        idempotencyKey: idempotencyKey ?? undefined,
        actionLogId: reservedActionLogId,
        authenticatedChatTurnId: requestContext?.authenticatedChatTurnId,
        canonicalChatRunCommitAuthority: requestContext?.canonicalChatRunCommitAuthority,
        preloadedChatThread: requestContext?.preloadedChatThread ?? null,
        onCommittedChatUserMessage: requestContext?.onCommittedChatUserMessage,
        chatRunOrigin: requestContext?.chatRunOrigin,
        chatUserSenderClass: requestContext?.chatUserSenderClass ??
          (intentResult.intent.intent === 'chat.message.create' && intentResult.intent.payload.role === 'user'
            ? await requestContext?.resolveRawChatSender?.()
            : undefined),
        chatAiSettings: requestContext?.chatAiSettings,
        chatAnswerRetrySource: requestContext?.chatAnswerRetrySource,
        chatOwnerFeedback: requestContext?.chatOwnerFeedback,
        selectedAnswerId: requestContext?.selectedAnswerId,
        companionContext: requestContext?.companionContext,
      })

      const result = buildCoreEngineResponse({
        trace_id: traceId,
        gate,
        intent: intentResult.intent.intent,
        assistant_text_override: executionResult.assistant_text,
        policy_reason: policy.reason,
        actions: plan.actions,
        data: executionResult.data,
        execution: executionResult.execution,
        links: executionResult.links,
        system_actions: executionResult.system_actions,
        anchors: collectAnchors({
          data: executionResult.data,
          systemActions: executionResult.system_actions,
        }),
      })
      if (executionResult.runtime_authority) {
        result.runtime_authority = executionResult.runtime_authority
      }

      if (
        Array.isArray(result.data) &&
        result.data.some(
          (item) =>
            item && typeof item === 'object' && (item as Record<string, unknown>).not_found === true
        )
      ) {
        await incrementCoreRuntimeMetric({
          tenantId: resolvedContext.tenant_id,
          key: 'not_found_rate',
          value: 1,
        }).catch(() => undefined)
      }

      const status = toActionLogStatus(result)

      const hasCanonicalChatFinalizerReceipt = Boolean(
        command.source === 'chat' &&
        intentResult.intent.intent === 'chat.message.create' &&
        result.execution.status === 'executed' &&
        result.execution.mutation_count === 1 &&
        result.runtime_authority?.step_settled === true &&
        replyMessageIdFromResult(result)
      )
      if (hasCanonicalChatFinalizerReceipt) {
        if (!reservedActionLogId || !idempotencyKey || !canonicalFinalizerSeed) {
          console.warn('[CoreEngine] Canonical Chat finalizer journal tail remains queued', {
            traceId,
            actionLogId: reservedActionLogId,
            failure_class: 'MissingCanonicalFinalizerSeed',
          })
          return normalizeCoreEngineResult(result, reservedActionLogId)
        }
        const repaired = await tryCompleteQueuedCanonicalChatFinalizerTail({
          source: command.source,
          tenantId: resolvedContext.tenant_id,
          agentId: agentJournalMeta.agent_id,
          idempotencyKey,
          rawIntent: effectiveRawIntent,
          requestContext,
          stepId: result.runtime_authority?.step_id,
          actionLogId: reservedActionLogId,
        })
        if (repaired) return normalizeCoreEngineResult(repaired, reservedActionLogId)
        console.warn('[CoreEngine] Canonical Chat finalizer journal tail remains queued', {
          traceId,
          actionLogId: reservedActionLogId,
          failure_class: 'FinalizerReceiptNotRepairable',
        })
        // The user-visible reply and terminal turn already committed in the finalizer transaction.
        // Keep returning that success even if the journal transaction rolled back; the existing
        // step reconciler can repair its queued reservation once the run lease expires.
        return normalizeCoreEngineResult(result, reservedActionLogId)
      }

      // The durable ActionLog id is established before its two correlated
      // events. Their shared writer keeps the tail awaited and preserves the
      // independent writers as an idempotent fallback if the combined write fails.
      const writeJournalTail = async (actionLogId: string) => {
        await writeCoreCommandEvents({
          timeline: {
            context: resolvedContext,
            source: command.source,
            trace_id: traceId,
            action_log_id: actionLogId,
            intent: intentResult.intent.intent,
            gate,
            execution_status: result.execution.status,
            mutation_count: result.execution.mutation_count,
          },
          audit: {
            context: resolvedContext,
            source: command.source,
            trace_id: traceId,
            action_log_id: actionLogId,
            status,
          },
        })
      }

      const actionLogId = await taskPhase('core_journal', async () => {
        let actionLogId: string
        if (reservedActionLogId) {
          actionLogId = reservedActionLogId
          await Promise.all([
            updateActionLogEntry(reservedActionLogId, {
              agent_id: agentJournalMeta.agent_id,
              hat_id: agentJournalMeta.hat_id,
              injection_hash: agentJournalMeta.injection_hash,
              idempotency_key: idempotencyKey,
              intent_json: intentResult.intent,
              plan_json: result.plan,
              result_json: result,
              status,
              error: null,
              tool_schema_hash: effectiveToolSchemaHash,
            }),
            writeJournalTail(actionLogId),
          ])
        } else {
          actionLogId = await createActionLogEntry({
            context: resolvedContext,
            source: command.source,
            trace_id: traceId,
            agent_id: agentJournalMeta.agent_id,
            hat_id: agentJournalMeta.hat_id,
            injection_hash: agentJournalMeta.injection_hash,
            idempotency_key: idempotencyKey,
            intent_json: intentResult.intent,
            plan_json: result.plan,
            result_json: result,
            status,
            tool_schema_hash: effectiveToolSchemaHash,
          })
          await writeJournalTail(actionLogId)
        }
        return actionLogId
      })

      return normalizeCoreEngineResult(result, actionLogId)
    } catch (error) {
      const message = error instanceof Error ? error.message : 'CoreEngine execution failed.'
      const result: CoreEngineResult = {
        status: 'failed',
        action_log_id: null,
        result_json: null,
        error_json: null,
        assistant_text: message,
        gate,
        plan: {
          intent: intentResult.intent.intent,
          actions: plan.actions,
          policy_reason: policy.reason,
        },
        data: [],
        anchors: {
          last_email_thread_id: null,
          last_task_id: null,
          last_run_id: null,
          last_entity_refs: [],
        },
        schema_version: CORE_ENGINE_SCHEMA_VERSION,
        schema_hash: CORE_ENGINE_SCHEMA_HASH,
        execution: {
          status: 'error',
          mutation_count: 0,
        },
        system_actions: [],
        links: [],
        errors: [
          {
            code: 'EXECUTION_ERROR',
            message,
            details: error,
          },
        ],
        trace_id: traceId,
      }

      const status: ActionLogStatus = 'error'
      const actionLogId = reservedActionLogId
        ? (await updateActionLogEntry(reservedActionLogId, {
            agent_id: agentJournalMeta.agent_id,
            hat_id: agentJournalMeta.hat_id,
            injection_hash: agentJournalMeta.injection_hash,
            idempotency_key: keptIdempotencyKey(error, idempotencyKey),
            intent_json: intentResult.intent,
            plan_json: result.plan,
            result_json: result,
            status,
            error,
            tool_schema_hash: effectiveToolSchemaHash,
          }),
          reservedActionLogId)
        : await createActionLogEntry({
            context: resolvedContext,
            source: command.source,
            trace_id: traceId,
            agent_id: agentJournalMeta.agent_id,
            hat_id: agentJournalMeta.hat_id,
            injection_hash: agentJournalMeta.injection_hash,
            idempotency_key: keptIdempotencyKey(error, idempotencyKey),
            intent_json: intentResult.intent,
            plan_json: result.plan,
            result_json: result,
            status,
            error,
            tool_schema_hash: effectiveToolSchemaHash,
          })

      await writeCoreTimelineEvent({
        context: resolvedContext,
        source: command.source,
        trace_id: traceId,
        action_log_id: actionLogId,
        intent: intentResult.intent.intent,
        gate,
        execution_status: 'error',
        mutation_count: 0,
      })

      await writeCoreAuditEvent({
        context: resolvedContext,
        source: command.source,
        trace_id: traceId,
        action_log_id: actionLogId,
        status: 'error',
      })

      return normalizeCoreEngineResult(result, actionLogId)
    }
  }
}

export const coreEngine = new CoreEngine()
