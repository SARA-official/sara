import { agentSessionScope, listDeferredWorkingStepsPage, lockDeferredChatWorkingSession } from '../../../db/repositories/agentSession'
import { createHash, randomUUID } from 'node:crypto'
import { sql, type Kysely, type Transaction } from 'kysely'
import { persistWorkingIdentityIntervention } from './harnessInterventions'
import type { ChatRuntimePresentationScope } from '@sara/contracts'
import type { Database } from '../../../config/database'
import { CHAT_MESSAGE_WAKE_CHANNEL } from '../../../services/chat/ChatMessageWakeListener'
import { publishChatPhaseRealtimeEvent } from '../../../services/chat/ChatPhaseRealtimeService'
import type { ChatPreparationStageFrame, ChatPreparationStageWriter } from './chatPreparationStatus'
import { chatToolProgressKey, chatToolSourceParams, describeChatToolActivity,
  type ChatToolSourceProvenance } from '../../../services/ChatRuntimeToolDisplay'

export interface ChatWorkingStateEventInput {
  tenantId: string
  sessionId: string
  runId: string
  threadId: string | null | undefined
  chatTurnId?: string
  sourceMessageId?: string
  stepIndex: number
  toolName: string
  presentationScope: ChatRuntimePresentationScope
  phase: 'started' | 'completed' | 'errored'
  status: 'running' | 'complete' | 'error'
  label?: string | null
  detail?: string | null
  error?: string | null
  progressKey?: string | null
  source?: ChatToolSourceProvenance | null
}

/** The existing durable UI row, captured now instead of regenerated during replay. */
export interface DeferredChatWorkingState {
  id: string
  tenantId: string
  sessionId: string
  runId: string
  threadId: string
  dedupeKey: string
  payload: Record<string, unknown>
  createdAt: string
}

export function prepareChatWorkingStateEvent(input: ChatWorkingStateEventInput): DeferredChatWorkingState | null {
  if (!input.threadId || !input.runId) return null
  const display = describeChatToolActivity(input.toolName)
  const revision = input.progressKey && input.detail
    ? `:${createHash('sha256').update(input.detail).digest('hex').slice(0, 12)}` : ''
  return JSON.parse(JSON.stringify({
    id: randomUUID(), tenantId: input.tenantId, sessionId: input.sessionId,
    runId: input.runId, threadId: input.threadId,
    dedupeKey: `chat.progress:${input.runId}:${input.stepIndex}:${input.toolName}:${input.phase}:${input.progressKey ?? 'main'}${revision}`,
    createdAt: new Date().toISOString(),
    payload: { thread_id: input.threadId, session_id: input.sessionId, run_id: input.runId,
      ...(input.chatTurnId ? { chat_turn_id: input.chatTurnId } : {}),
      ...(input.sourceMessageId ? { user_message_id: input.sourceMessageId } : {}),
      step_index: input.stepIndex, tool_name: input.toolName, presentation_scope: input.presentationScope,
      label: input.label?.trim() || display.label, phase: input.phase, status: input.status,
      detail: input.detail ?? null, error: input.error ?? null,
      progress_key: chatToolProgressKey(input.toolName, input.progressKey), params: chatToolSourceParams(input.source) },
  })) as DeferredChatWorkingState
}

export async function emitChatWorkingStateEvents(input: {
  db: Kysely<Database> | Transaction<Database>
  events: readonly ChatWorkingStateEventInput[]
}): Promise<void> {
  const events = input.events.map(prepareChatWorkingStateEvent)
    .filter((event): event is DeferredChatWorkingState => event !== null)
  const first = events[0]
  if (!first) return
  await writeChatWorkingStateEvents(input.db, { tenantId: first.tenantId,
    sessionId: first.sessionId, runId: first.runId, events })
}

type WorkingStateWriteInput = {
  tenantId: string; sessionId: string; runId: string; events: readonly DeferredChatWorkingState[]
}
type LockedWorkingSession = NonNullable<Awaited<ReturnType<typeof lockDeferredChatWorkingSession>>>

/** Replaying a group sequence keeps its identity locks in this transaction only. */
export function createTransactionWorkingStateWriter(trx: Transaction<Database>) {
  const lockedSessions = new Map<string, LockedWorkingSession>()
  return (input: WorkingStateWriteInput) => writeWorkingStateEvents(trx, input, lockedSessions)
}

/** One canonical multirow writer for both early visible Working and outbox replay. */
export function writeChatWorkingStateEvents(
  db: Kysely<Database> | Transaction<Database>, input: WorkingStateWriteInput
): Promise<void> {
  return writeWorkingStateEvents(db, input)
}

async function writeWorkingStateEvents(
  db: Kysely<Database> | Transaction<Database>, input: WorkingStateWriteInput,
  lockedSessions?: Map<string, LockedWorkingSession>,
): Promise<void> {
  if (!input.events.length) return
  // An id that was never assigned reaches the driver as uuid "" and fails with an opaque 22P02.
  // Name the field before the transaction opens, so the log says which scope was empty.
  const emptyScopeIds = (['tenantId', 'sessionId', 'runId'] as const)
    .filter(key => typeof input[key] !== 'string' || input[key].trim() === '')
  if (emptyScopeIds.length) {
    throw new Error(`WORKING_BOOKKEEPING_SCOPE_ID_EMPTY: ${emptyScopeIds.join(', ')}`)
  }
  for (const event of input.events) {
    if (typeof event.id !== 'string' || event.id.trim() === '') {
      throw new Error('WORKING_BOOKKEEPING_EVENT_ID_EMPTY')
    }
    if (event.tenantId !== input.tenantId || event.sessionId !== input.sessionId || event.runId !== input.runId ||
        event.payload.run_id !== input.runId || event.payload.session_id !== input.sessionId ||
        event.payload.thread_id !== event.threadId || !Number.isFinite(Date.parse(event.createdAt))) {
      throw new Error('WORKING_BOOKKEEPING_SCOPE_MISMATCH')
    }
  }
  const write = async (trx: Transaction<Database>) => {
    const identityKey = JSON.stringify([input.tenantId, input.sessionId, input.runId])
    const run = lockedSessions?.get(identityKey) ?? await lockDeferredChatWorkingSession(
      agentSessionScope(input.tenantId, trx), { sessionId: input.sessionId, runId: input.runId })
    if (!run || input.events.some(event => event.threadId !== run.source_entity_id)) {
      throw new Error('WORKING_BOOKKEEPING_RUN_SCOPE_MISMATCH')
    }
    lockedSessions?.set(identityKey, run)
    const baseKeys = [...new Set(input.events.map(event => event.dedupeKey))]
    const historyTrx = trx.withTables<{
      agent_session_progress_event_archive: Database['agent_session_progress_event']
    }>()
    const readStored = (table: 'agent_session_progress_event' | 'agent_session_progress_event_archive') =>
      historyTrx.selectFrom(table)
        .select(['id', 'dedupe_key', 'event_payload', 'created_at'])
        .select(sql<boolean>`false`.as('legacy'))
        .where('tenant_id', '=', input.tenantId).where('session_id', '=', input.sessionId)
        .where('event_type', '=', 'chat.progress')
        .where(eb => eb.or(baseKeys.flatMap(key => [eb('dedupe_key', '=', key),
          sql<boolean>`starts_with(dedupe_key, ${key + ':variant:'})`])))
    // All identity evidence is read under the same session sequence lock. One statement includes
    // pending legacy keys and both progress stores; legacy payloads are not needed for this check.
    const legacy = trx.selectFrom('agent_session_pending_event')
      .select(['id', 'dedupe_key'])
      .select(sql<Record<string, unknown>>`'{}'::jsonb`.as('event_payload'))
      .select('created_at').select(sql<boolean>`true`.as('legacy'))
      .where('tenant_id', '=', input.tenantId).where('session_id', '=', input.sessionId)
      .where('dedupe_key', 'in', baseKeys).where('processed_at', 'is', null)
    const identity = await readStored('agent_session_progress_event')
      .unionAll(readStored('agent_session_progress_event_archive')).unionAll(legacy)
      .orderBy('created_at', 'asc').orderBy('id', 'asc').execute()
    const legacyKeys = new Set(identity.filter(row => row.legacy).map(row => row.dedupe_key))
    const events = input.events.filter(event => !legacyKeys.has(event.dedupeKey))
    if (!events.length) return
    const stored = identity.filter(row => !row.legacy)
    const steps: Awaited<ReturnType<typeof listDeferredWorkingStepsPage>>['rows'] = []
    let stepAfter: string | null = null
    do {
      const page = await listDeferredWorkingStepsPage(agentSessionScope(input.tenantId, trx), { sessionId: input.sessionId, runId: input.runId, stepIndexes: [...new Set(events.map(event => Number(event.payload.step_index)))], after: stepAfter })
      steps.push(...page.rows)
      stepAfter = page.next
    } while (stepAfter)

    const nativeStepId = (payload: Record<string, unknown>, capturedAt: string) => steps.find(step =>
      step.step_index === payload.step_index && step.tool_key === payload.tool_name &&
      step.created_at.getTime() <= Date.parse(capturedAt))?.id ?? null
    const payloadHash = (payload: Record<string, unknown>) => createHash('sha256').update(JSON.stringify(payload,
      (_key, value) => value && typeof value === 'object' && !Array.isArray(value)
        ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)) : value)).digest('hex')
    const visible = stored.map(row => ({ id: row.id, key: row.dedupe_key!,
      payload: row.event_payload as Record<string, unknown>, at: row.created_at.toISOString() }))
    if (visible.some(row => row.payload.run_id !== input.runId || row.payload.session_id !== input.sessionId ||
        row.payload.thread_id !== run.source_entity_id)) throw new Error('WORKING_BOOKKEEPING_SCOPE_MISMATCH')
    const pending: DeferredChatWorkingState[] = []
    const conflicts: Array<{ existingId: string; incomingId: string; keyHash: string; at: string }> = []
    for (const event of events) {
      const nativeId = nativeStepId(event.payload, event.createdAt)
      const hash = payloadHash(event.payload)
      const peers = visible.filter(row => row.key === event.dedupeKey || row.key.startsWith(`${event.dedupeKey}:variant:`))
      // Captured time binds an old frame to its original call even after a later ordinal reuse.
      if (peers.some(row => nativeStepId(row.payload, row.at) === nativeId && payloadHash(row.payload) === hash)) continue
      const key = `${event.dedupeKey}:variant:${nativeId ?? 'frame'}:${hash}`
      pending.push({ ...event, dedupeKey: key })
      if (peers[0]) conflicts.push({ existingId: peers[0].id, incomingId: event.id,
        keyHash: createHash('sha256').update(event.dedupeKey).digest('hex'), at: event.createdAt })
      visible.push({ id: event.id, key, payload: event.payload, at: event.createdAt })
    }
    if (!pending.length) return
    await trx.insertInto('agent_session_progress_event').values(pending.map(event => ({
      id: event.id, tenant_id: input.tenantId, session_id: input.sessionId,
      event_type: 'chat.progress', dedupe_key: event.dedupeKey, merge_key: 'chat.progress',
      event_payload: event.payload, created_at: new Date(event.createdAt), processed_at: null,
    }))).onConflict(conflict => conflict.columns(['tenant_id', 'session_id', 'dedupe_key']).doNothing())
      .returning(sql`pg_notify(${CHAT_MESSAGE_WAKE_CHANNEL}, json_build_object(
        'event_type','chat.progress','tenant_id',tenant_id,'thread_id',event_payload->>'thread_id',
        'session_id',session_id,'run_id',event_payload->>'run_id',
        'chat_turn_id',event_payload->>'chat_turn_id','message_id',event_payload->>'user_message_id')::text)`.as('wake')).execute()
    const confirmed = await sql<{ count: number }>`SELECT count(*)::int AS count
      FROM jsonb_to_recordset(${JSON.stringify(pending.map(event => ({ key: event.dedupeKey, payload: event.payload })))}::jsonb)
        AS expected(key text, payload jsonb)
      JOIN public.agent_session_progress_event AS actual ON actual.tenant_id=${input.tenantId}::uuid
        AND actual.session_id=${input.sessionId}::uuid AND actual.dedupe_key=expected.key
        AND actual.event_type='chat.progress' AND actual.event_payload=expected.payload`.execute(trx)
    if (confirmed.rows[0]?.count !== pending.length) throw new Error('WORKING_BOOKKEEPING_IDENTITY_CONFLICT')
    for (const conflict of conflicts) await persistWorkingIdentityIntervention(trx, {
      tenantId: input.tenantId, sessionId: input.sessionId, runId: input.runId,
      existingEventId: conflict.existingId, incomingEventId: conflict.incomingId,
      keyHash: conflict.keyHash, occurredAt: new Date(conflict.at),
    })
  }
  if (db.isTransaction) await write(db as Transaction<Database>)
  else await db.transaction().execute(write)
}

/**
 * Turn-bound preparation stage (/ Loop v2): the phase can start before the run row
 * exists, so the hint carries the exact turn, thread, session and source message instead of a
 * run id. Loop v2 sends it as an ephemeral SSE phase (PostgreSQL NOTIFY) and writes no
 * `agent_session_progress_event` row per status; the stream relay binds it to the exact turn.
 */
export function chatTurnStageWriter(
  _db: Kysely<Database>,
  publish: (event: {
    tenantId: string; threadId: string; sessionId: string; chatTurnId: string;
    sourceMessageId: string; eventId: string; toolName: string;
    progressKey: string | null; createdAt: string;
  }) => boolean = publishChatPhaseRealtimeEvent,
): ChatPreparationStageWriter {
  return async (frame: ChatPreparationStageFrame) => {
    publish({
      tenantId: frame.tenantId,
      threadId: frame.threadId,
      sessionId: frame.sessionId,
      chatTurnId: frame.chatTurnId,
      sourceMessageId: frame.sourceMessageId,
      eventId: frame.id,
      toolName: frame.stage,
      progressKey: chatToolProgressKey(frame.stage),
      createdAt: frame.createdAt,
    })
  }
}
