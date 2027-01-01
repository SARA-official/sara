import { getDatabase } from '../../config/database'
import { createActionLogEntry } from '../journal/writeActionLog'
import type { CoreEngineResult, CoreEngineSource, CoreGate, ResolvedCoreContext } from '../types'
import { CORE_ENGINE_SCHEMA_HASH, CORE_ENGINE_SCHEMA_VERSION } from '../schemaMetadata'
import { normalizeCoreEngineResult } from '../resultContract'

const rolledBack = new WeakSet<object>()

/**
 * For the writer of a command's only write: its transaction was rolled back, so nothing happened.
 * Such an attempt stays in the journal but gives up its key; the same key then runs the command again
 * instead of answering with the old failure for good.
 */
export function markNothingWritten(error: unknown): void {
  if (error && typeof error === 'object') rolledBack.add(error)
}

/** True only for the error of a write known to be rolled back. A lost or replayed answer is not. */
export function wroteNothing(error: unknown): boolean {
  return Boolean(error && typeof error === 'object' && rolledBack.has(error))
}

export function keptIdempotencyKey(error: unknown, idempotencyKey: string | null): string | null {
  return wroteNothing(error) ? null : idempotencyKey
}

interface ActionLogState {
  id: string
  trace_id: string
  result_json: unknown | null
  created_at: Date | string
}

/**
 * A reservation (action_log row with no result) is written before the command runs and finished by
 * CoreEngine's catch. A Core crash or restart in between leaves it unfinished forever, and the same
 * key then answered IDEMPOTENCY_IN_PROGRESS for good. No Core request lives this long (HTTP request
 * timeout is far shorter), so an older unfinished reservation is dead and may be taken over with
 * the same key. `chat` keeps its own recovery (tryCompleteQueuedCanonicalChatFinalizerTail), which
 * repairs a committed reply instead of re-running it, so chat rows are never taken over here.
 */
export const IDEMPOTENCY_RESERVATION_MAX_AGE_MS = 30 * 60 * 1000

function isStaleReservation(
  state: ActionLogState,
  source: CoreEngineSource,
  now = Date.now()
): boolean {
  return (
    source !== 'chat' &&
    !isCoreEngineResult(state.result_json) &&
    now - new Date(state.created_at).getTime() > IDEMPOTENCY_RESERVATION_MAX_AGE_MS
  )
}

export type IdempotencyLookup =
  | { kind: 'none' }
  | { kind: 'replay'; result: CoreEngineResult }
  | { kind: 'in_progress'; actionLogId: string; traceId: string }

export type IdempotencyReserveResult =
  | { kind: 'reserved'; actionLogId: string }
  | { kind: 'replay'; result: CoreEngineResult }
  | { kind: 'in_progress'; actionLogId: string; traceId: string }

function isCoreEngineResult(value: unknown): value is CoreEngineResult {
  if (!value || typeof value !== 'object') {
    return false
  }
  const candidate = value as Record<string, unknown>
  return typeof candidate.trace_id === 'string' && typeof candidate.assistant_text === 'string'
}

async function getActionLogState(
  tenantId: string,
  source: CoreEngineSource,
  idempotencyKey: string
): Promise<ActionLogState | null> {
  const row = await getDatabase()
    .selectFrom('action_log')
    .select(['id', 'trace_id', 'result_json', 'created_at'])
    .where('tenant_id', '=', tenantId)
    .where('source', '=', source)
    .where('idempotency_key', '=', idempotencyKey)
    .executeTakeFirst()

  return row ?? null
}

function mapStateToLookup(
  state: ActionLogState | null,
  source: CoreEngineSource
): IdempotencyLookup {
  if (!state) {
    return { kind: 'none' }
  }

  // A dead reservation counts as absent here; reserveIdempotentRun takes it over.
  if (isStaleReservation(state, source)) {
    return { kind: 'none' }
  }

  if (isCoreEngineResult(state.result_json)) {
    return {
      kind: 'replay',
      result: normalizeCoreEngineResult(state.result_json, state.id),
    }
  }

  return {
    kind: 'in_progress',
    actionLogId: state.id,
    traceId: state.trace_id,
  }
}

export function isIdempotencyRequired(source: CoreEngineSource): boolean {
  return source === 'chat' || source === 'automation' || source === 'agent'
}

export async function getIdempotencyLookup(
  tenantId: string,
  source: CoreEngineSource,
  idempotencyKey: string | null | undefined
): Promise<IdempotencyLookup> {
  if (!idempotencyKey?.trim()) {
    return { kind: 'none' }
  }

  const state = await getActionLogState(tenantId, source, idempotencyKey.trim())
  return mapStateToLookup(state, source)
}

function isUniqueViolation(error: unknown): boolean {
  return !!error && typeof error === 'object' && (error as { code?: string }).code === '23505'
}

export async function reserveIdempotentRun(input: {
  context: ResolvedCoreContext
  source: CoreEngineSource
  trace_id: string
  idempotency_key: string
  agent_id?: string | null
  hat_id?: string | null
  injection_hash?: string | null
  tool_schema_hash?: string | null
  intent_json: unknown
  plan_json: unknown
}): Promise<IdempotencyReserveResult> {
  try {
    const actionLogId = await createActionLogEntry({
      context: input.context,
      source: input.source,
      trace_id: input.trace_id,
      agent_id: input.agent_id,
      hat_id: input.hat_id,
      injection_hash: input.injection_hash,
      tool_schema_hash: input.tool_schema_hash,
      idempotency_key: input.idempotency_key,
      intent_json: input.intent_json,
      plan_json: input.plan_json,
      status: 'queued',
      result_json: null,
    })

    return {
      kind: 'reserved',
      actionLogId,
    }
  } catch (error) {
    if (!isUniqueViolation(error)) {
      throw error
    }
  }

  const existing = await getActionLogState(
    input.context.tenant_id,
    input.source,
    input.idempotency_key
  )

  if (existing && isStaleReservation(existing, input.source)) {
    // Compare-and-swap on the unfinished row: only one racing caller takes it over.
    const taken = await getDatabase()
      .updateTable('action_log')
      .set({
        trace_id: input.trace_id,
        agent_id: input.agent_id ?? null,
        hat_id: input.hat_id ?? input.context.hat_id,
        injection_hash: input.injection_hash ?? null,
        intent_json: input.intent_json,
        plan_json: input.plan_json ?? null,
        status: 'queued',
        error: null,
        created_at: new Date(),
        updated_at: new Date(),
      } as any)
      .where('id', '=', existing.id)
      .where('result_json', 'is', null)
      .where('created_at', '<', new Date(Date.now() - IDEMPOTENCY_RESERVATION_MAX_AGE_MS))
      .returning('id')
      .executeTakeFirst()
    if (taken) {
      return { kind: 'reserved', actionLogId: taken.id }
    }
    const current = await getActionLogState(
      input.context.tenant_id,
      input.source,
      input.idempotency_key
    )
    const lookup = mapStateToLookup(current, input.source)
    if (lookup.kind === 'none') {
      throw new Error('idempotency reservation conflicted but no existing row was found')
    }
    return lookup
  }

  const lookup = mapStateToLookup(existing, input.source)

  if (lookup.kind === 'none') {
    throw new Error('idempotency reservation conflicted but no existing row was found')
  }

  if (lookup.kind === 'replay') {
    return lookup
  }

  return lookup
}

export function buildInProgressIdempotencyResult(
  traceId: string,
  gate: CoreGate
): CoreEngineResult {
  return normalizeCoreEngineResult({
    status: 'queued',
    action_log_id: null,
    result_json: null,
    error_json: null,
    assistant_text: 'Command is already in progress for this idempotency key.',
    gate,
    execution: {
      status: 'queued',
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
        code: 'IDEMPOTENCY_IN_PROGRESS',
        message: 'A previous command with the same idempotency key is still in progress.',
      },
    ],
    trace_id: traceId,
  })
}
