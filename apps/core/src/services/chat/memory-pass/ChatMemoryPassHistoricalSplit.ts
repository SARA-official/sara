import { readKnowledge } from '../../../db/repositories/knowledgeRead'
import { sql, type Kysely } from 'kysely'
import type { AtomicUnitSensitivity, Database } from '../../../config/database'
import { TenantAccessService } from '../../TenantAccessService'
import { ChatNoteService } from '../../atomic-units/ChatNoteService'
import { TENANT_WORKSPACE_KEY } from '../../atomic-units/AtomicUnitStore'
import type { ChatMemoryPassSource } from './ChatMemoryPassTrigger'
import { runtimeEventDedupId } from '../../../ai-employees/canonical/runtime/emitRuntimeEvent'
import { runChatMemoryPassModel } from './ChatMemoryPassModel'
import type { MemoryCommitSource } from '../../atomic-units/MemoryCommitService'
import type { ObjectRef } from '../../atomic-units/AtomicUnitTypes'
import type { HistoricalQuoteOrigin } from './ChatMemoryPassHistoricalSources'

export interface HistoricalSplitOriginal { ref: string; unitId: string; value: string;
  observedAt: string; sensitivity: AtomicUnitSensitivity;
  sources: MemoryCommitSource[]; inheritedSources: ObjectRef[]; quoteOrigin: HistoricalQuoteOrigin }
export interface HistoricalSplitRun { source: ChatMemoryPassSource; originals: HistoricalSplitOriginal[] }
export const HISTORICAL_SPLIT_QUOTES_READY: boolean = true
const OWNER_TENANT = '00000000-0000-4000-8000-000000000001'

/** The authorized one-time inventory: complete current B notebook, never another tenant/chat. */
export async function readHistoricalSplitRuns(db: Kysely<Database>, input: {
  tenantId: string; userId: string; threadId?: string
}): Promise<HistoricalSplitRun[]> {
  if (input.tenantId !== OWNER_TENANT) throw new Error('CHAT_NOTE_SPLIT_SCOPE_INVALID')
  const access = await new TenantAccessService({ db }).resolveTenantContextFresh({
    requestedTenantId: input.tenantId, userId: input.userId })
  if (access.tenantId !== input.tenantId || !access.memberships.some(member =>
    member.tenant_id === input.tenantId && ['admin', 'user'].includes(member.role))) throw new Error('MEMORY_PASS_ACCESS_DENIED')
  const threads = await db.selectFrom('chat_threads').select('id')
    .where('tenant_id', '=', input.tenantId).where('owner_user_id', '=', input.userId)
    .where(sql<boolean>`id::text LIKE 'd661344e-%'`).where('is_archived', '=', false).execute()
  if (threads.length !== 1) throw new Error('CHAT_NOTE_SPLIT_THREAD_AMBIGUOUS')
  const thread = threads[0]!
  if (input.threadId !== undefined && input.threadId !== thread.id) throw new Error('CHAT_NOTE_SPLIT_SCOPE_INVALID')
  const notebook = await new ChatNoteService(db).readCurrent({ ...input, threadId: thread.id })
  if (!notebook.complete || notebook.omitted_count) throw new Error('CHAT_NOTE_SPLIT_INVENTORY_INCOMPLETE')
  const rows = await readKnowledge('unit').selectAs(db, 'unit')
    .innerJoin(readKnowledge('evidence').as('evidence'), join => join.onRef('evidence.tenant_id', '=', 'unit.tenant_id')
      .onRef('evidence.workspace_key', '=', 'unit.workspace_key').onRef('evidence.unit_id', '=', 'unit.id'))
    .innerJoin('object_ref as origin', join => join.onRef('origin.tenant_id', '=', 'unit.tenant_id')
      .onRef('origin.id', '=', 'evidence.evidence_object_ref_id'))
    .innerJoin('agent_session_run as run', join => join.onRef('run.tenant_id', '=', 'unit.tenant_id')
      .onRef('run.id', '=', 'origin.object_id'))
    .innerJoin('chat_turn as turn', join => join.onRef('turn.tenant_id', '=', 'unit.tenant_id')
      .onRef('turn.id', '=', 'run.chat_turn_id').onRef('turn.agent_session_id', '=', 'run.session_id'))
    .select(['unit.id', 'unit.created_at', 'run.id as run_id', 'run.session_id', 'turn.id as turn_id',
      'turn.user_message_id', 'turn.final_message_id', 'turn.requested_by_user_id'])
    .where('unit.tenant_id', '=', input.tenantId).where('unit.workspace_key', '=', TENANT_WORKSPACE_KEY)
    .where('unit.label_key', '=', 'sara.chat_note').where('origin.object_type', '=', 'chat_run')
    .where('evidence.evidence_role', '=', 'supporting')
    .where('origin.deleted_at', 'is', null).where('origin.no_ai_usage', '=', false)
    .where('origin.visibility_scope', 'not in', ['restricted', 'audit_only'])
    .where('turn.thread_id', '=', thread.id).where('turn.requested_by_user_id', '=', input.userId)
    .where('turn.status', '=', 'completed').where('turn.terminal_reason', '=', 'assistant_reply_persisted')
    .where('turn.cancel_requested_at', 'is', null).where('turn.final_message_id', 'is not', null)
    .where('unit.created_at', '>=', new Date('2026-11-04T00:00:00Z'))
    .where('unit.created_at', '<', new Date('2026-11-17T00:00:00Z'))
    .orderBy('run.id').orderBy('unit.created_at').orderBy('unit.id').execute()
  const current = new Map(notebook.notes.map(note => [note.unit_id, note]))
  const groups = new Map<string, HistoricalSplitRun>()
  const seen = new Set<string>()
  for (const row of rows) {
    const note = current.get(row.id)
    if (!note) continue
    if (seen.has(row.id)) throw new Error('CHAT_NOTE_SPLIT_ORIGIN_AMBIGUOUS')
    seen.add(row.id)
    let group = groups.get(row.run_id)
    if (!group) {
      group = { source: { tenantId: input.tenantId, requestedByUserId: input.userId, threadId: thread.id,
        sessionId: row.session_id, sourceRunId: row.run_id, turnId: row.turn_id,
        userMessageId: row.user_message_id, replyMessageId: row.final_message_id!, splitHistorical: true }, originals: [] }
      groups.set(row.run_id, group)
    }
    const ref = `n${group.originals.length + 1}`
    const { readHistoricalChatNoteSources } = await import('./ChatMemoryPassHistoricalSources')
    const quoted = await readHistoricalChatNoteSources(db, group.source, row.id)
    if (quoted.value !== note.text) throw new Error('CHAT_NOTE_SPLIT_ORIGINAL_CHANGED')
    const sources = quoted.sources.map(source => ({ ...source, ref: `${ref}${source.ref}` }))
    if (sources.some(source => source.ref.length > 8)) throw new Error('CHAT_NOTE_SPLIT_SOURCE_REF_TOO_LONG')
    group.originals.push({ ref, unitId: row.id, ...quoted, sources })
  }
  // A current historical note without admitted run/turn lineage must stay visible as a failure.
  const expected = await readKnowledge('unit').select(db).select('id')
    .where('tenant_id', '=', input.tenantId).where('workspace_key', '=', TENANT_WORKSPACE_KEY)
    .where('label_key', '=', 'sara.chat_note').where('created_at', '>=', new Date('2026-11-04T00:00:00Z'))
    .where('created_at', '<', new Date('2026-11-17T00:00:00Z')).execute()
  if (expected.some(unit => current.has(unit.id) && !seen.has(unit.id))) throw new Error('CHAT_NOTE_SPLIT_SOURCE_UNAVAILABLE')
  return [...groups.values()]
}

export async function readHistoricalSplitRun(db: Kysely<Database>, source: ChatMemoryPassSource): Promise<HistoricalSplitRun> {
  if (source.splitHistorical !== true || source.compactionId || source.recoveryAttempt || source.backgroundCheckpointId)
    throw new Error('CHAT_NOTE_SPLIT_SCOPE_INVALID')
  const found = (await readHistoricalSplitRuns(db, { tenantId: source.tenantId, userId: source.requestedByUserId,
    threadId: source.threadId })).find(group => group.source.sourceRunId === source.sourceRunId)
  if (!found || Object.entries(found.source).some(([key, value]) => source[key as keyof ChatMemoryPassSource] !== value))
    throw new Error('CHAT_NOTE_SPLIT_SOURCE_UNAVAILABLE')
  return found
}

/** Same governed model/gateway and schema as the ordinary pass; no notebook/head writes. */
export async function previewHistoricalSplitRun(db: Kysely<Database>, input: HistoricalSplitRun) {
  const fresh = await readHistoricalSplitRun(db, input.source)
  if (JSON.stringify(fresh.originals) !== JSON.stringify(input.originals)) throw new Error('CHAT_NOTE_SPLIT_SOURCE_CHANGED')
  const reply = await db.selectFrom('chat_messages').select(['id', 'thread_id', 'role', 'semantic_type', 'content', 'message_params'])
    .where('thread_id', '=', fresh.source.threadId).where('id', '=', fresh.source.replyMessageId)
    .where('deleted_at', 'is', null).where('ai_context_enabled', 'is not', false)
    .where('superseded_by_message_id', 'is', null).executeTakeFirstOrThrow()
  if (typeof reply.content !== 'string') throw new Error('CHAT_NOTE_SPLIT_SOURCE_UNAVAILABLE')
  return runChatMemoryPassModel(db, { source: fresh.source, authorizedSource: fresh.source,
    // Preview transport must not look like an uncertain apply attempt to the existing checkpoint.
    runId: runtimeEventDedupId('chat-memory-pass-split-preview-run', fresh.source.tenantId, fresh.source.sourceRunId),
    snapshot: null, historicalSplit: { originals: fresh.originals },
    reply: { ...reply, tenant_id: fresh.source.tenantId, content: reply.content } })
}
