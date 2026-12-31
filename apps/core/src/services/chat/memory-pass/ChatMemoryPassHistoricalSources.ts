import { readKnowledge } from '../../../db/repositories/knowledgeRead'
import type { Kysely } from 'kysely'
import type { AtomicUnitSensitivity, Database } from '../../../config/database'
import { KnowledgeRetractionService } from '../../atomic-units/KnowledgeRetractionService'
import { ObjectRefSchema, type ObjectRef } from '../../atomic-units/AtomicUnitTypes'
import { TENANT_WORKSPACE_KEY } from '../../atomic-units/AtomicUnitStore'
import type { MemoryCommitSource } from '../../atomic-units/MemoryCommitService'
import { ChatReadGatewayService } from '../../retrieval/ChatReadGatewayService'
import { EmailRetrievalGatewayService } from '../../retrieval/EmailRetrievalGatewayService'
import { WorkspaceDocumentReadGateway } from '../../read-adapters/WorkspaceDocumentReadGateway'
import { readMemoryPassExternalSource } from './ChatMemoryPassExternalSource'
import { readProactiveMailEvidence } from '../ProactiveMailEvidence'
import type { ChatMemoryPassSource } from './ChatMemoryPassTrigger'

export type HistoricalQuoteOrigin = 'original_source' | 'earlier_note'
export interface HistoricalChatNoteSources {
  value: string
  observedAt: string
  sensitivity: AtomicUnitSensitivity
  sources: MemoryCommitSource[]
  inheritedSources: ObjectRef[]
  quoteOrigin: HistoricalQuoteOrigin
}

const recordText = (value: unknown): string => {
  if (typeof value === 'string') return value
  if (Array.isArray(value)) return value.map(recordText).join('\n')
  if (value && typeof value === 'object') return Object.values(value).map(recordText).join('\n')
  return ''
}

/** Full source pages, with current gateway authorization and explicit continuation failures. */
async function readFullNativeText(db: Kysely<Database>, source: ChatMemoryPassSource,
  selected: MemoryCommitSource): Promise<string[] | null> {
  let cursor: string | undefined, text = '', subject = ''
  const seen = new Set<string>()
  do {
    if (selected.type === 'email_message') {
      const page = await new EmailRetrievalGatewayService(db).messageDetail({ tenantId: source.tenantId,
        userId: source.requestedByUserId, messageRef: `email_message:${selected.id}`, continuationToken: cursor })
      if (!page.message) return null
      if (!cursor) subject = page.message.subject
      text += page.message.body_preview ?? ''
      cursor = page.continuation_token ?? undefined
      if (page.message.body_truncated && !cursor) throw new Error('CHAT_NOTE_SPLIT_SOURCE_INCOMPLETE')
    } else {
      const page = await new WorkspaceDocumentReadGateway(db).detail({ tenantId: source.tenantId,
        userId: source.requestedByUserId, domain: 'document', answerContract: 'explain', count: 1,
        readMode: 'detail', recordRef: `asset:${selected.id}`, cursor })
      if (!page.records.length) return null
      text += (text ? '\n' : '') + recordText(page.records)
      cursor = page.continuation.token ?? undefined
    }
    if (cursor && seen.has(cursor)) throw new Error('CHAT_NOTE_SPLIT_SOURCE_CONTINUATION_INVALID')
    if (cursor) seen.add(cursor)
  } while (cursor)
  return [subject, text].filter(Boolean)
}

/** Old-note bodies come only from AU4; lineage supplies candidates, never a new read grant. */
export async function readHistoricalChatNoteSources(db: Kysely<Database>, source: ChatMemoryPassSource,
  unitId: string, sourceReadDb: Kysely<Database> = db): Promise<HistoricalChatNoteSources> {
  if (source.tenantId !== '00000000-0000-4000-8000-000000000001' || !source.threadId.startsWith('d661344e-') ||
      !source.splitHistorical || source.compactionId || source.backgroundCheckpointId || source.recoveryAttempt)
    throw new Error('CHAT_NOTE_SPLIT_SCOPE_INVALID')
  const origin = await db.selectFrom('agent_session_run as run')
    .innerJoin('chat_turn as turn', join => join.onRef('turn.tenant_id', '=', 'run.tenant_id')
      .onRef('turn.id', '=', 'run.chat_turn_id').onRef('turn.agent_session_id', '=', 'run.session_id'))
    .innerJoin('chat_threads as thread', join => join.onRef('thread.tenant_id', '=', 'turn.tenant_id')
      .onRef('thread.id', '=', 'turn.thread_id'))
    .innerJoin('chat_messages as reply', join => join.onRef('reply.thread_id', '=', 'thread.id')
      .onRef('reply.id', '=', 'turn.final_message_id'))
    .select('reply.created_at').where('run.tenant_id', '=', source.tenantId)
    .where('run.id', '=', source.sourceRunId).where('run.session_id', '=', source.sessionId)
    .where('run.finished_at', 'is not', null).where('turn.id', '=', source.turnId)
    .where('turn.thread_id', '=', source.threadId).where('turn.requested_by_user_id', '=', source.requestedByUserId)
    .where('turn.user_message_id', '=', source.userMessageId).where('turn.final_message_id', '=', source.replyMessageId)
    .where('turn.status', '=', 'completed').where('turn.terminal_reason', '=', 'assistant_reply_persisted')
    .where('turn.cancel_requested_at', 'is', null).where('thread.owner_user_id', '=', source.requestedByUserId)
    .where('thread.visibility', '=', 'private').where('thread.is_archived', '=', false)
    .where('reply.deleted_at', 'is', null).where('reply.ai_context_enabled', 'is not', false)
    .where('reply.superseded_by_message_id', 'is', null).executeTakeFirst()
  if (!origin) throw new Error('CHAT_NOTE_SPLIT_SOURCE_UNAVAILABLE')
  const receipt = await new KnowledgeRetractionService(db).readReceiptUnit({ tenantId: source.tenantId,
    userId: source.requestedByUserId, objectType: 'chat_thread', objectId: source.threadId, unitId })
  const value = receipt?.value as { type?: string; value?: string } | undefined
  if (!receipt?.activated || receipt.exposure_state !== 'active' || receipt.label_key !== 'sara.chat_note' ||
      value?.type !== 'string' || typeof value.value !== 'string' ||
      !receipt.lineage.sources.some(ref => ref.object_type === 'chat_run' && ref.object_id === source.sourceRunId) ||
      !receipt.lineage.sources.some(ref => ref.object_type === 'chat_turn' && ref.object_id === source.turnId))
    throw new Error('CHAT_NOTE_SPLIT_ORIGINAL_CHANGED')
  const metadata = await readKnowledge('unit').select(db).select('sensitivity').where('tenant_id', '=', source.tenantId)
    .where('workspace_key', '=', TENANT_WORKSPACE_KEY).where('id', '=', unitId).executeTakeFirstOrThrow()
  const inheritedSources: ObjectRef[] = []
  const candidates: MemoryCommitSource[] = []
  for (const ref of receipt.lineage.sources) {
    if (ref.object_type === 'agent_session_step') {
      const selected: MemoryCommitSource = { ref: '', id: ref.object_id, type: 'agent_session_step', role: 'tool', text: '' }
      const artifact = await readMemoryPassExternalSource(sourceReadDb, source, selected)
      if (!artifact) throw new Error('CHAT_NOTE_SPLIT_SOURCE_UNAVAILABLE')
      candidates.push({ ...selected, text: artifact.text })
      inheritedSources.push({tenant_id: source.tenantId, object_type: artifact.objectType, object_id: artifact.objectId})
    } else inheritedSources.push(ObjectRefSchema.parse({
      tenant_id: source.tenantId, object_type: ref.object_type, object_id: ref.object_id }))
  }
  for (const ref of inheritedSources) {
    if (!['chat_message', 'email_message', 'document', 'asset'].includes(ref.object_type)) continue
    const policy = await db.selectFrom('object_ref').select(['no_ai_usage', 'deleted_at', 'visibility_scope'])
      .where('tenant_id', '=', source.tenantId).where('object_type', '=', ref.object_type)
      .where('object_id', '=', ref.object_id).executeTakeFirst()
    if (!policy || policy.no_ai_usage || policy.deleted_at || !['scope', 'tenant'].includes(policy.visibility_scope)) continue
    if (ref.object_type === 'chat_message') {
      const titles = await new ChatReadGatewayService(sourceReadDb).readSourceTitleMetadata({
        tenantId: source.tenantId, userId: source.requestedByUserId, recordRefs: [`chat_message:${ref.object_id}`] })
      if (!titles.length) continue
      const message = await db.selectFrom('chat_messages').select(['content', 'role']).where('id', '=', ref.object_id)
        .where('thread_id', '=', source.threadId).where('semantic_type', '=', 'plain')
        .where('deleted_at', 'is', null).where('superseded_by_message_id', 'is', null)
        .where('ai_context_enabled', 'is not', false).where('role', 'in', ['user', 'assistant'])
        .where('created_at', '<=', origin.created_at).executeTakeFirst()
      if (message?.content && ['user', 'assistant'].includes(message.role)) candidates.push({ ref: '',
        id: ref.object_id, type: 'chat_message', role: message.role as 'user' | 'assistant', text: message.content })
      continue
    }
    const selected: MemoryCommitSource = { ref: '', id: ref.object_id,
      type: ref.object_type === 'email_message' ? 'email_message' : 'document',
      role: ref.object_type === 'email_message' ? 'mail' : 'document', text: '' }
    if (selected.type === 'email_message') {
      const mail = await readProactiveMailEvidence(db, { tenantId: source.tenantId,
        userId: source.requestedByUserId, runId: source.sourceRunId, sessionId: source.sessionId,
        turnId: source.turnId, selectedRefs: [`email_message:${selected.id}`], observedOnly: true }, sourceReadDb)
      if (mail.status === 'rejected') {
        if (mail.reason === 'MAIL_SOURCE_NOT_READABLE_OR_NOT_OBSERVED') continue
        throw new Error(mail.reason)
      }
      if (!mail.sources.length) continue
    } else if (!await readMemoryPassExternalSource(sourceReadDb, source, selected)) continue
    const texts = await readFullNativeText(sourceReadDb, source, selected)
    for (const text of texts ?? []) candidates.push({ ...selected, text })
  }
  // Tool results are represented by chat_run evidence with an exact persisted step locator.
  const toolEvidence = await readKnowledge('evidence').select(db).select(['locator_type', 'locator_json', 'locator_ciphertext'])
    .where('tenant_id', '=', source.tenantId).where('workspace_key', '=', TENANT_WORKSPACE_KEY)
    .where('unit_id', '=', unitId).where('locator_type', '=', 'tool_artifact').execute()
  for (const evidence of toolEvidence) {
    if (evidence.locator_ciphertext) throw new Error('CHAT_NOTE_SPLIT_TOOL_LOCATOR_UNAVAILABLE')
    const path = evidence.locator_json?.result_path
    const step = Array.isArray(path) && path[0] === 'steps' && typeof path[1] === 'string' &&
      /^step-[0-9a-f-]{36}$/i.test(path[1]) && path[2] === 'tool_result' ? path[1].slice(5) : undefined
    if (!step) throw new Error('CHAT_NOTE_SPLIT_TOOL_LOCATOR_UNAVAILABLE')
    const selected: MemoryCommitSource = { ref: '', id: step, type: 'agent_session_step', role: 'tool', text: '' }
    const artifact = await readMemoryPassExternalSource(sourceReadDb, source, selected)
    if (artifact?.text) candidates.push({ ...selected, text: artifact.text })
  }
  const distinct = [...new Map(candidates.map(candidate => [JSON.stringify([candidate.type, candidate.id, candidate.text]), candidate])).values()]
    .sort((a, b) => a.type.localeCompare(b.type) || a.id.localeCompare(b.id) || a.text.localeCompare(b.text))
  return { value: value.value, observedAt: receipt.observed_at, sensitivity: metadata.sensitivity,
    inheritedSources: [...new Map(inheritedSources.map(ref => [`${ref.object_type}:${ref.object_id}`, ref])).values()]
      .sort((a,b) => a.object_type.localeCompare(b.object_type) || a.object_id.localeCompare(b.object_id)), quoteOrigin: distinct.length ? 'original_source' : 'earlier_note',
    sources: distinct.length ? distinct.map((candidate, index) => ({ ...candidate, ref: `s${index + 1}` })) :
      [{ ref: 's1', id: unitId, type: 'atomic_unit', role: 'assistant', text: value.value }] }
}
