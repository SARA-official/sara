import { agentSessionScope, listJournalFinalizerProofStepsPage, lockJournalFinalizerLeaseRun, lockJournalFinalizerSession } from '../../db/repositories/agentSession'
import { getDatabase } from '../../config/database'
import type { Database } from '../../config/database'
import { sql, type Kysely } from 'kysely'
import type { CoreEngineResult, CoreEngineSource, CoreGate, ResolvedCoreContext } from '../types'
import { CORE_ENGINE_SCHEMA_HASH, CORE_ENGINE_SCHEMA_VERSION } from '../schemaMetadata'
import { buildCoreEngineResponse } from '../presenter/buildResponse'
import { normalizeCoreEngineResult } from '../resultContract'
import { ensureCanonicalChatAuditEvent } from './writeAudit'
import { ensureCanonicalChatTimelineEvent } from './writeTimeline'

export const CANONICAL_CHAT_FINALIZER_SEED_KEY = 'canonical_chat_finalizer_seed' as const
export const CANONICAL_CHAT_FINALIZER_SEED_SCHEMA =
  'sara.coreengine.chat-finalizer-journal-seed.v1' as const

export interface CanonicalChatFinalizerSeed {
  schema: typeof CANONICAL_CHAT_FINALIZER_SEED_SCHEMA
  tenant_id: string
  turn_id: string
  session_id: string
  run_id: string
  tool_call_id: string
  agent_id: string
  idempotency_key: string
  gate: CoreGate
  schema_version: string
  schema_hash: string
  intent: 'chat.message.create'
  actions: unknown[]
  policy_reason: string
}

export interface CanonicalChatFinalizerBinding {
  tenantId: string
  turnId: string
  sessionId: string
  runId: string
  toolCallId: string
  agentId: string
  stepId?: string | null
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

function nonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0
}

/** Read only the versioned seed written by the trusted CoreEngine reservation path. */
export function readCanonicalChatFinalizerSeed(
  planJson: unknown
): CanonicalChatFinalizerSeed | null {
  const plan = asRecord(planJson)
  const seed = asRecord(plan?.[CANONICAL_CHAT_FINALIZER_SEED_KEY])
  if (!seed || seed.schema !== CANONICAL_CHAT_FINALIZER_SEED_SCHEMA) return null

  if (
    ![
      seed.tenant_id,
      seed.turn_id,
      seed.session_id,
      seed.run_id,
      seed.tool_call_id,
      seed.agent_id,
      seed.idempotency_key,
    ].every(nonEmptyString) ||
    !['instant', 'confirm', 'proposal_required'].includes(String(seed.gate)) ||
    seed.schema_version !== CORE_ENGINE_SCHEMA_VERSION ||
    seed.schema_hash !== CORE_ENGINE_SCHEMA_HASH ||
    seed.intent !== 'chat.message.create' ||
    !Array.isArray(seed.actions) ||
    seed.actions.length !== 1 ||
    !nonEmptyString(seed.policy_reason)
  ) {
    return null
  }

  const action = asRecord(seed.actions[0])
  const payload = asRecord(action?.payload)
  if (
    action?.type !== 'chat.message.create' ||
    !payload ||
    payload.role !== 'assistant' ||
    payload.agent_session_id !== seed.session_id ||
    payload.agent_session_run_id !== seed.run_id ||
    payload.chat_turn_id !== seed.turn_id ||
    !nonEmptyString(payload.thread_id) ||
    typeof payload.content !== 'string'
  ) {
    return null
  }

  return seed as unknown as CanonicalChatFinalizerSeed
}

function canonicalIntentMatchesSeed(
  intentJson: unknown,
  seed: CanonicalChatFinalizerSeed
): boolean {
  const intent = asRecord(intentJson)
  const payload = asRecord(intent?.payload)
  const action = asRecord(seed.actions[0])
  const actionPayload = asRecord(action?.payload)
  return Boolean(
    intent?.intent === seed.intent &&
    payload &&
    actionPayload &&
    payload.thread_id === actionPayload.thread_id &&
    payload.role === 'assistant' &&
    payload.content === actionPayload.content &&
    payload.agent_session_id === seed.session_id &&
    payload.agent_session_run_id === seed.run_id &&
    payload.chat_turn_id === seed.turn_id
  )
}

function buildRecoveredCanonicalChatResult(input: {
  actionLogId: string
  traceId: string
  seed: CanonicalChatFinalizerSeed
  stepId: string
  message: Record<string, unknown>
}): CoreEngineResult | null {
  const action = asRecord(input.seed.actions[0])
  const payload = asRecord(action?.payload)
  const messageId = input.message.id
  const threadId = input.message.thread_id
  const content = input.message.content
  if (
    !payload ||
    typeof messageId !== 'string' ||
    typeof threadId !== 'string' ||
    typeof content !== 'string' ||
    threadId !== payload.thread_id ||
    content !== payload.content ||
    input.message.role !== 'assistant' ||
    input.message.agent_session_id !== input.seed.session_id ||
    input.message.agent_session_run_id !== input.seed.run_id ||
    input.message.chat_turn_id !== input.seed.turn_id
  ) {
    return null
  }

  const result = buildCoreEngineResponse({
    trace_id: input.traceId,
    gate: input.seed.gate,
    intent: input.seed.intent,
    assistant_text_override: content,
    policy_reason: input.seed.policy_reason,
    actions: input.seed.actions,
    data: [
      {
        type: 'chat.message.create.result',
        message: { ...input.message, reasoning_content: null },
        runtime_wait: {
          stepSettled: true,
          stepId: input.stepId,
          actionLogId: input.actionLogId,
        },
      },
    ],
    execution: { status: 'executed', mutation_count: 1 },
    links: [{ type: 'chat_thread', id: threadId, url: `/chat?thread_id=${threadId}` }],
    system_actions: [
      {
        type: 'chat.message_created',
        entity_type: 'chat_message',
        entity_id: messageId,
        summary: 'Created assistant chat message',
        details: { thread_id: threadId, role: 'assistant' },
      },
    ],
    anchors: {
      last_email_thread_id: null,
      last_task_id: null,
      last_run_id: null,
      last_entity_refs: [{ entity_type: 'chat_message', entity_id: messageId }],
    },
  })
  result.runtime_authority = { step_id: input.stepId, step_settled: true }
  return normalizeCoreEngineResult(result, input.actionLogId)
}

export type ActionLogStatus = 'success' | 'error' | 'queued'

export interface WriteActionLogInput {
  context: ResolvedCoreContext
  source: CoreEngineSource
  trace_id: string
  agent_id?: string | null
  hat_id?: string | null
  injection_hash?: string | null
  tool_schema_hash?: string | null
  idempotency_key?: string | null
  intent_json: unknown
  plan_json?: unknown
  result_json?: CoreEngineResult | null
  status: ActionLogStatus
  approval_state?: 'none' | 'pending' | 'approved' | 'rejected'
  error?: unknown
}

function isMissingActionLogToolSchemaHashColumn(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false
  const code = (error as { code?: string }).code
  const message = String((error as { message?: string }).message || '')
  if (code !== '42703') return false
  return (
    message.toLowerCase().includes('tool_schema_hash') &&
    message.toLowerCase().includes('action_log')
  )
}

function normalizeError(error: unknown): Record<string, unknown> | null {
  if (!error) {
    return null
  }

  if (Array.isArray(error)) {
    return {
      items: error,
    }
  }

  if (error instanceof Error) {
    return {
      name: error.name,
      message: error.message,
      stack: error.stack,
    }
  }

  if (typeof error === 'object') {
    return error as Record<string, unknown>
  }

  return {
    message: String(error),
  }
}

export function normalizeActionLogAgentSource(input: {
  source: CoreEngineSource
  principalType: ResolvedCoreContext['principal']['type']
  principalId: string
  explicitAgentId?: string | null
}): { source: CoreEngineSource; agentId: string | null } {
  const agentId =
    input.explicitAgentId !== undefined
      ? input.explicitAgentId
      : input.principalType === 'agent'
        ? input.principalId
        : null

  if (input.source === 'agent' && !agentId) {
    return {
      source: 'ui',
      agentId: null,
    }
  }

  return {
    source: input.source,
    agentId,
  }
}

export async function createActionLogEntry(input: WriteActionLogInput): Promise<string> {
  const now = new Date()
  const agentJournal = normalizeActionLogAgentSource({
    source: input.source,
    principalType: input.context.principal.type,
    principalId: input.context.principal.id,
    explicitAgentId: input.agent_id,
  })
  const baseValues = {
    id: crypto.randomUUID(),
    tenant_id: input.context.tenant_id,
    hat_id: input.hat_id ?? input.context.hat_id,
    agent_id: agentJournal.agentId,
    trace_id: input.trace_id,
    source: agentJournal.source,
    actor_type: input.context.actor.type,
    actor_id: input.context.actor.id,
    injection_hash: input.injection_hash ?? null,
    tool_schema_hash: input.tool_schema_hash ?? null,
    idempotency_key: input.idempotency_key ?? null,
    intent_json: input.intent_json,
    plan_json: input.plan_json ?? null,
    result_json: input.result_json ?? null,
    status: input.status,
    approval_state: input.approval_state ?? 'none',
    error: normalizeError(input.error),
    created_at: now,
    updated_at: now,
  }

  const inserted = await (async () => {
    try {
      return await getDatabase()
        .insertInto('action_log')
        .values(baseValues as any)
        .returning(['id'])
        .executeTakeFirstOrThrow()
    } catch (error) {
      if (!isMissingActionLogToolSchemaHashColumn(error)) {
        throw error
      }
      const legacyValues = { ...baseValues }
      delete (legacyValues as Record<string, unknown>).tool_schema_hash
      return await getDatabase()
        .insertInto('action_log')
        .values(legacyValues as any)
        .returning(['id'])
        .executeTakeFirstOrThrow()
    }
  })()

  return inserted.id
}

export async function updateActionLogEntry(
  actionLogId: string,
  input: Omit<WriteActionLogInput, 'context' | 'source' | 'trace_id'>
): Promise<void> {
  const patch: Record<string, unknown> = {
    idempotency_key: input.idempotency_key ?? null,
    intent_json: input.intent_json,
    plan_json: input.plan_json ?? null,
    result_json: input.result_json ?? null,
    status: input.status,
    error: normalizeError(input.error),
    updated_at: new Date(),
  }

  if (input.agent_id !== undefined) {
    patch.agent_id = input.agent_id
  }
  if (input.hat_id !== undefined) {
    patch.hat_id = input.hat_id
  }
  if (input.injection_hash !== undefined) {
    patch.injection_hash = input.injection_hash
  }
  if (input.tool_schema_hash !== undefined) {
    patch.tool_schema_hash = input.tool_schema_hash
  }
  if (input.approval_state !== undefined) {
    patch.approval_state = input.approval_state
  }

  try {
    await getDatabase()
      .updateTable('action_log')
      .set(patch as any)
      .where('id', '=', actionLogId)
      .execute()
  } catch (error) {
    if (!isMissingActionLogToolSchemaHashColumn(error)) {
      throw error
    }
    if ('tool_schema_hash' in patch) {
      delete patch.tool_schema_hash
    }
    await getDatabase()
      .updateTable('action_log')
      .set(patch as any)
      .where('id', '=', actionLogId)
      .execute()
  }
}

/**
 * Finish only the journal tail for an already committed canonical assistant reply. The caller is
 * either the current fenced CoreEngine replay/foreground call or the existing expired-run step
 * reconciler. Missing or mismatched proof returns null and leaves the reservation untouched.
 */
export async function completeCanonicalChatFinalizerJournalTail(input: {
  db: Kysely<Database>
  actionLogId: string
  idempotencyKey: string
  binding: CanonicalChatFinalizerBinding
  lease:
    | { mode: 'current'; owner: string; generation: number }
    | { mode: 'expired_recovery'; owner: string; generation: number; expiresAtToken: string }
}): Promise<CoreEngineResult | null> {
  const { binding } = input

  return input.db.transaction().execute(async (trx) => {
    // Keep the same lock order as canonical replay validation: turn, session, run, step,
    // reservation, then attributed message. The reservation FOR UPDATE is the one-shot tail claim.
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
      .where('tenant_id', '=', binding.tenantId)
      .where('id', '=', binding.turnId)
      .forNoKeyUpdate()
      .executeTakeFirst()
    if (
      !turn ||
      turn.agent_session_id !== binding.sessionId ||
      turn.status !== 'completed' ||
      turn.terminal_reason !== 'assistant_reply_persisted' ||
      !turn.final_message_id
    ) {
      return null
    }

    const session = await lockJournalFinalizerSession(agentSessionScope(binding.tenantId, trx), { sessionId: binding.sessionId })
    if (
      !session ||
      session.agent_id !== binding.agentId ||
      session.active_run_id === binding.runId ||
      session.source_entity_type !== 'chat_thread' ||
      session.source_entity_id !== turn.thread_id
    ) {
      return null
    }

    const run = await lockJournalFinalizerLeaseRun(agentSessionScope(binding.tenantId, trx), { sessionId: binding.sessionId, runId: binding.runId, turnId: binding.turnId, lease: input.lease })
    if (!run) return null

    const steps = await (async () => {
    const rows: Awaited<ReturnType<typeof listJournalFinalizerProofStepsPage>>['rows'] = []
    let after: string | null = null
    do {
      const page = await listJournalFinalizerProofStepsPage(agentSessionScope(binding.tenantId, trx), { sessionId: binding.sessionId, runId: binding.runId, toolCallId: binding.toolCallId, idempotencyKey: input.idempotencyKey, actionLogId: input.actionLogId, stepId: binding.stepId }, { after })
      rows.push(...page.rows)
      after = page.next
    } while (after)
    return rows
  })()
    if (steps.length !== 1) return null
    const step = steps[0]!
    const stepResult = asRecord(step.result_json)
    const stepAuthority = asRecord(stepResult?.runtime_authority)
    const messageId = stepResult?.message_id
    if (
      !step.action_log_id ||
      step.core_engine_idempotency_key !== input.idempotencyKey ||
      stepAuthority?.step_settled !== true ||
      stepAuthority.step_id !== step.id ||
      typeof messageId !== 'string' ||
      messageId !== turn.final_message_id
    ) {
      return null
    }

    const action = await trx
      .selectFrom('action_log')
      .selectAll()
      .where('tenant_id', '=', binding.tenantId)
      .where('id', '=', input.actionLogId)
      .where('source', '=', 'chat')
      .where('idempotency_key', '=', input.idempotencyKey)
      .where('agent_id', '=', binding.agentId)
      .forUpdate()
      .executeTakeFirst()
    if (!action) return null

    // A competing identical repair that committed the whole transaction already is a successful
    // no-op. This branch does not rewrite or retimestamp the terminal action row.
    if (action.status === 'success' && asRecord(action.result_json)) {
      const savedResult = action.result_json as CoreEngineResult
      const savedAuthority = savedResult.runtime_authority
      const savedMessage = Array.isArray(savedResult.data)
        ? savedResult.data.find((item) => asRecord(item)?.type === 'chat.message.create.result')
        : null
      const savedMessageId = asRecord(asRecord(savedMessage)?.message)?.id
      if (
        savedAuthority?.step_settled === true &&
        savedAuthority.step_id === step.id &&
        savedMessageId === messageId
      ) {
        return normalizeCoreEngineResult(savedResult, action.id)
      }
      return null
    }
    if (action.status !== 'queued' || action.result_json !== null) return null

    const seed = readCanonicalChatFinalizerSeed(action.plan_json)
    if (
      !seed ||
      seed.tenant_id !== binding.tenantId ||
      seed.turn_id !== binding.turnId ||
      seed.session_id !== binding.sessionId ||
      seed.run_id !== binding.runId ||
      seed.tool_call_id !== binding.toolCallId ||
      seed.agent_id !== binding.agentId ||
      seed.idempotency_key !== input.idempotencyKey ||
      !canonicalIntentMatchesSeed(action.intent_json, seed)
    ) {
      return null
    }
    const plan = asRecord(action.plan_json)
    const actions = Array.isArray(plan?.actions) ? plan.actions : null
    const seededAction = asRecord(seed.actions[0])
    const storedAction = asRecord(actions?.[0])
    const seededPayload = asRecord(seededAction?.payload)
    const storedPayload = asRecord(storedAction?.payload)
    if (
      actions?.length !== 1 ||
      storedAction?.type !== 'chat.message.create' ||
      !seededPayload ||
      !storedPayload ||
      seededPayload.content !== storedPayload.content ||
      seededPayload.thread_id !== storedPayload.thread_id ||
      seededPayload.role !== storedPayload.role
    ) {
      return null
    }

    const message = await trx
      .selectFrom('chat_messages')
      .selectAll()
      .where('id', '=', messageId)
      .forUpdate()
      .executeTakeFirst()
    if (
      !message ||
      message.role !== 'assistant' ||
      message.thread_id !== turn.thread_id ||
      message.agent_session_id !== binding.sessionId ||
      message.agent_session_run_id !== binding.runId ||
      message.chat_turn_id !== binding.turnId
    ) {
      return null
    }

    const result = buildRecoveredCanonicalChatResult({
      actionLogId: action.id,
      traceId: action.trace_id,
      seed,
      stepId: step.id,
      message: message as unknown as Record<string, unknown>,
    })
    if (!result) return null

    const updated = await trx
      .updateTable('action_log')
      .set({
        plan_json: {
          ...(result.plan as Record<string, unknown>),
          [CANONICAL_CHAT_FINALIZER_SEED_KEY]: seed,
        },
        result_json: result,
        status: 'success',
        error: null,
        updated_at: new Date(),
      })
      .where('tenant_id', '=', binding.tenantId)
      .where('id', '=', action.id)
      .where('status', '=', 'queued')
      .where('result_json', 'is', null)
      .returning('id')
      .executeTakeFirst()
    if (!updated) return null

    await ensureCanonicalChatTimelineEvent({
      trx,
      tenantId: binding.tenantId,
      hatId: action.hat_id,
      traceId: action.trace_id,
      actionLogId: action.id,
      actionCreatedAt: action.created_at,
      intent: seed.intent,
      gate: seed.gate,
      mutationCount: 1,
    })
    await ensureCanonicalChatAuditEvent({
      trx,
      tenantId: binding.tenantId,
      traceId: action.trace_id,
      actorType: action.actor_type,
      actorId: action.actor_id,
      actionLogId: action.id,
    })
    return result
  })
}
