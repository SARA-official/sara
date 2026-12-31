import { agentSessionScope, getHarnessRunIdentity, getMemoryPassHarnessRunIdentity, lockHarnessRunIdentity } from '../../../db/repositories/agentSession'
import { sql, type Kysely, type Transaction } from 'kysely'

import type { Database } from '../../../config/database'
import { persistRuntimeEventInTransaction, runtimeEventDedupId } from './emitRuntimeEvent'
import type { HarnessInterventionPayload, RuntimeEventDraft } from './runtimeEvents'
import { memoryPassFailureCode } from '../../../services/chat/memory-pass/ChatMemoryPassFailure'

export interface CompactionIntervention {
  runId: string
  reason: Extract<HarnessInterventionPayload, { kind: 'compaction' }>['reason']
  sizeBefore: number
  sizeAfter: number
}

/** Build the metadata-only outcome for the pass executor's existing transaction writer. */
export async function createMemoryPassOutcomeIntervention(
  db: Kysely<Database>,
  input: {
    tenantId: string; sessionId: string; runId: string; preparedJobId: string
    status: 'skipped' | 'failed'; reason: 'thread_not_owned' | 'execution_failed'; occurredAt: Date
    causeCode?: string | null
  }
): Promise<RuntimeEventDraft<'harness.intervention'>> {
  if (input.status === 'skipped' ? input.reason !== 'thread_not_owned' : input.reason !== 'execution_failed') {
    throw new Error('HARNESS_MEMORY_PASS_OUTCOME_INVALID')
  }
  const run = await getMemoryPassHarnessRunIdentity(agentSessionScope(input.tenantId, db), { sessionId: input.sessionId, runId: input.runId })
  if (!run || run.source_entity_type !== 'chat_thread' || !run.chat_turn_id) {
    throw new Error('HARNESS_INTERVENTION_RUN_SCOPE_MISMATCH')
  }
  const eventId = runtimeEventDedupId('harness.intervention', input.runId, `memory-pass:${input.preparedJobId}:${input.status}`)
  const identity = { thread_id: run.source_entity_id, turn_id: run.chat_turn_id,
    prepared_job_id: input.preparedJobId, occurrence_id: eventId }
  const payload: HarnessInterventionPayload = input.status === 'skipped'
    ? { ...identity, kind: 'memory_pass_skipped', reason: 'thread_not_owned' }
    : { ...identity, kind: 'memory_pass_failed', reason: 'execution_failed',
        cause_code: memoryPassFailureCode({ code: input.causeCode }) }
  return { event_id: eventId, tenant_id: input.tenantId, session_id: input.sessionId, run_id: input.runId,
    type: 'harness.intervention', occurred_at: input.occurredAt.toISOString(), payload_json: payload }
}

/** One metadata row per source/prefix occurrence, across exact replays and later tool rounds. */
export async function persistEnvelopeNeutralizationInterventions(
  trx: Transaction<Database>,
  input: {
    tenantId: string; sessionId: string; runId: string
    audits: Array<{ sourceFingerprint: string; ordinal: number;
      prefix: Extract<HarnessInterventionPayload, { kind: 'envelope_neutralized' }>['prefix'];
      provenance: Extract<HarnessInterventionPayload, { kind: 'envelope_neutralized' }>['provenance'] }>
  }
): Promise<void> {
  const run = await lockHarnessRunIdentity(agentSessionScope(input.tenantId, trx), { sessionId: input.sessionId, runId: input.runId })
  if (!run) throw new Error('HARNESS_INTERVENTION_RUN_SCOPE_MISMATCH')
  // Reuse the canonical session-first event sequence lock before checking the idempotency IDs.
  await sql`SELECT pg_advisory_xact_lock(hashtextextended(${`sara.runtime-event.sequence:${input.sessionId}`}, 0))`.execute(trx)
  const unique = new Map(input.audits.map(audit => {
    if (!/^[a-f0-9]{64}$/.test(audit.sourceFingerprint) || !Number.isSafeInteger(audit.ordinal) || audit.ordinal < 0) {
      throw new Error('HARNESS_ENVELOPE_AUDIT_INVALID')
    }
    return [runtimeEventDedupId('harness.intervention', input.sessionId,
      `envelope:${audit.sourceFingerprint}:${audit.ordinal}:${audit.prefix}`), audit] as const
  }))
  const existing = unique.size ? await trx.selectFrom('agent_session_event').select('id')
    .where('tenant_id', '=', input.tenantId).where('session_id', '=', input.sessionId)
    .where('id', 'in', [...unique.keys()]).execute() : []
  const retained = new Set(existing.map(row => row.id))
  const now = new Date()
  for (const [eventId, audit] of unique) {
    if (retained.has(eventId)) continue
    await persistRuntimeEventInTransaction(trx, {
      event_id: eventId, tenant_id: input.tenantId, session_id: input.sessionId, run_id: input.runId,
      type: 'harness.intervention', occurred_at: now.toISOString(),
      payload_json: {
        kind: 'envelope_neutralized', reason: 'reserved_server_envelope',
        thread_id: run.source_entity_type === 'chat_thread' ? run.source_entity_id : null,
        turn_id: run.chat_turn_id, source_fingerprint: audit.sourceFingerprint,
        provenance: audit.provenance, ordinal: audit.ordinal, prefix: audit.prefix, count: 1,
      },
    }, { now: () => now, newId: () => eventId })
  }
}

/** Both valid frames survive; the audit carries identities only, never their source text. */
export async function persistWorkingIdentityIntervention(
  trx: Transaction<Database>,
  input: {
    tenantId: string; sessionId: string; runId: string
    existingEventId: string; incomingEventId: string; keyHash: string; occurredAt: Date
  }
): Promise<void> {
  const run = await getHarnessRunIdentity(agentSessionScope(input.tenantId, trx), { sessionId: input.sessionId, runId: input.runId })
  if (!run) throw new Error('HARNESS_INTERVENTION_RUN_SCOPE_MISMATCH')
  const eventId = runtimeEventDedupId('harness.intervention', input.runId,
    `working:${input.existingEventId}:${input.incomingEventId}`)
  // Working replay owns this transaction; its audit must not re-enter the outbox drain.
  await persistRuntimeEventInTransaction(trx, {
    event_id: eventId, tenant_id: input.tenantId, session_id: input.sessionId, run_id: input.runId,
    type: 'harness.intervention', occurred_at: input.occurredAt.toISOString(),
    payload_json: {
      kind: 'working_state_identity_conflict', reason: 'working_bookkeeping_identity_conflict',
      thread_id: run.source_entity_type === 'chat_thread' ? run.source_entity_id : null,
      turn_id: run.chat_turn_id, existing_event_id: input.existingEventId,
      incoming_event_id: input.incomingEventId, key_fingerprint: input.keyHash,
    },
  }, { now: () => input.occurredAt, newId: () => eventId, bookkeepingDrained: true })
}

/** Persist alongside the actual intervention; the caller owns commit/rollback, never fanout. */
export async function persistHarnessIntervention(
  trx: Transaction<Database>,
  input: CompactionIntervention & {
    tenantId: string
    sessionId: string
    checkpointId: string
    occurredAt: Date
  }
): Promise<void> {
  const run = await getHarnessRunIdentity(agentSessionScope(input.tenantId, trx), { sessionId: input.sessionId, runId: input.runId })
  if (!run) throw new Error('HARNESS_INTERVENTION_RUN_SCOPE_MISMATCH')

  const eventId = runtimeEventDedupId('harness.intervention', input.runId, input.checkpointId)
  // Project each field explicitly. Callers cannot smuggle source text through an object spread.
  await persistRuntimeEventInTransaction(trx, {
    event_id: eventId,
    tenant_id: input.tenantId,
    session_id: input.sessionId,
    run_id: input.runId,
    type: 'harness.intervention',
    occurred_at: input.occurredAt.toISOString(),
    payload_json: {
      kind: 'compaction',
      reason: input.reason,
      thread_id: run.source_entity_type === 'chat_thread' ? run.source_entity_id : null,
      turn_id: run.chat_turn_id,
      checkpoint_id: input.checkpointId,
      size_before: input.sizeBefore,
      size_after: input.sizeAfter,
      size_unit: 'estimated_tokens',
    },
  }, { now: () => input.occurredAt, newId: () => eventId })
}

export type RuntimeBoundaryIntervention = {
  kind: 'format_restriction'
  reason: Extract<HarnessInterventionPayload, { kind: 'format_restriction' }>['reason']
} | {
  kind: 'refusal'
  reason: Extract<HarnessInterventionPayload, { kind: 'refusal' }>['reason']
} | {
  kind: 'truncation'
  reason: 'tool_result_budget'
  sizeBefore: number
  sizeAfter: number
}

/** Build for the existing lifecycle writer/buffer; never reserve another writer during a read wave. */
export async function createRuntimeBoundaryIntervention(
  db: Kysely<Database>,
  input: RuntimeBoundaryIntervention & {
    tenantId: string; sessionId: string; runId: string; occurrenceKey: string; occurredAt: Date
  }
): Promise<RuntimeEventDraft<'harness.intervention'>> {
  const run = await getHarnessRunIdentity(agentSessionScope(input.tenantId, db), { sessionId: input.sessionId, runId: input.runId })
  if (!run) throw new Error('HARNESS_INTERVENTION_RUN_SCOPE_MISMATCH')
  const eventId = runtimeEventDedupId('harness.intervention', input.runId, input.kind, input.occurrenceKey)
  let turnId = run.chat_turn_id
  if (!turnId && run.source_entity_type === 'chat_thread') {
    // Continuation runs deliberately have no chat_turn_id. Retain the historical origin even
    // after the pending event is processed; the exact stored continuation link is the authority.
    const origins = await db.selectFrom('agent_session_pending_event as pending')
      .innerJoin('chat_turn as origin', join => join
        .onRef('origin.tenant_id', '=', 'pending.tenant_id')
        .onRef('origin.agent_session_id', '=', 'pending.session_id')
        .on(sql<boolean>`origin.id::text = pending.event_payload ->> 'chat_turn_id'`))
      .select('origin.id')
      .where('pending.tenant_id', '=', input.tenantId).where('pending.session_id', '=', input.sessionId)
      .where('pending.event_type', '=', 'chat.knowledge.pending')
      .where(sql<boolean>`pending.event_payload ->> 'continuation_run_id' = ${input.runId}`)
      .where('origin.thread_id', '=', run.source_entity_id).execute()
    const ids = [...new Set(origins.map(origin => origin.id))]
    if (ids.length === 1) turnId = ids[0]!
    else throw new Error('HARNESS_INTERVENTION_ORIGIN_TURN_REQUIRED')
  }
  const identity = {
    thread_id: run.source_entity_type === 'chat_thread' ? run.source_entity_id : null,
    turn_id: turnId,
    occurrence_id: eventId,
  }
  const payload: HarnessInterventionPayload = input.kind === 'truncation'
    ? { ...identity, kind: 'truncation', reason: input.reason,
        size_before: input.sizeBefore, size_after: input.sizeAfter, size_unit: 'bytes' }
    : input.kind === 'refusal'
      ? { ...identity, kind: 'refusal', reason: input.reason }
      : { ...identity, kind: 'format_restriction', reason: input.reason }
  return {
    event_id: eventId, tenant_id: input.tenantId, session_id: input.sessionId, run_id: input.runId,
    type: 'harness.intervention', occurred_at: input.occurredAt.toISOString(), payload_json: payload,
  }
}
