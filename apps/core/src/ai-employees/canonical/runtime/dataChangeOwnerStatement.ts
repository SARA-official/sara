import { createHash } from 'node:crypto'
import { getReferenceStore } from '../tools/executor/references'
import type { CanonicalAgentExecutorInput, Db } from '../tools/executor/shared'
import { DataChangeRefusal } from './dataChange'

const ALIAS = 'current_owner_statement'
const object = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value)
function refuse(message: string): never { throw new DataChangeRefusal('DATA_CHANGE_SOURCE_NOT_READ', message) }

/** Bind only an exact quotation from the authenticated, active turn's current owner message.
 * The private registry retains identity and a capture hash, never the message body. */
export async function bindDataChangeOwnerStatement(value: unknown, input: CanonicalAgentExecutorInput, db: Db): Promise<void> {
  let raw = value
  if (typeof raw === 'string') { try { raw = JSON.parse(raw) } catch { return } }
  if (!object(raw) || !object(raw.field_provenance)) return
  // Match the existing reference resolver's whitespace handling, so padding cannot reuse a
  // previous alias binding without rechecking the current quotation.
  const evidence = Object.values(raw.field_provenance).filter(item => object(item) &&
    typeof item.source_ref === 'string' && item.source_ref.trim() === ALIAS)
  if (!evidence.length) return

  const store = getReferenceStore(input)
  // A prior binding, including one from another run, must never survive a failed fresh read.
  store.recordChangeReferences?.delete(ALIAS)
  if (!['contact', 'contact_company'].includes(String(raw.entity)))
    refuse('Current owner statements can supply provenance only for contact changes.')
  const { runtime, userId } = input
  const source = await readCurrentOwnerStatement(input, db)
  if (!source || !userId || !runtime?.runId || !runtime.chatTurnId)
    refuse('The current authenticated owner message is unavailable. Use an admitted source read instead.')
  for (const item of evidence) {
    const quote = (item as Record<string, unknown>).quote_or_reason
    if (typeof quote !== 'string' || !quote.trim() || !source.content.includes(quote))
      refuse('For current_owner_statement, quote_or_reason must quote literal text from the current owner message. ' +
        'Copy words of the message the user has just sent; for words of an earlier message cite a source you read instead.')
  }
  const handle = `record_owner_statement_${store.recordChangeReferenceSequence = (store.recordChangeReferenceSequence ?? 0) + 1}`
  store.recordChangeReferences ??= new Map()
  store.recordChangeReferences.set(ALIAS, {
    id: source.id, canonical_ref: `chat_message:${source.id}`, handle, kind: 'owner_statement', read: true,
    source_version: `observed_capture:${createHash('sha256').update(source.content).digest('hex')}`,
    tenantId: input.tenantId, actorId: userId, runId: runtime.runId, turnId: runtime.chatTurnId,
    source_tool: 'current_owner_statement',
  })
}

/** The present message of the signed-in person, if these words of it ask for something. The words are literal, SARA judges
 * their meaning. A background run has no such message, and a mail or a document is none. */
export async function currentOwnerRequest(input: CanonicalAgentExecutorInput, db: Db, words: unknown) {
  const { readProactiveOperationBindings } = await import('../../../services/ProactivePolicy')
  const flat = (value: string) => value.replace(/\s+/gu, ' ').trim()
  if (typeof words !== 'string' || !flat(words)) return null
  const source = await readCurrentOwnerStatement(input, db, 'direct_owner')
  if (!source || (await readProactiveOperationBindings(db, input)).length) return null
  return flat(source.content).includes(flat(words)) ? source : null
}

/** Mechanical source proof only. Callers own the meaning of the complete message. */
export async function readCurrentOwnerStatement(
  input: CanonicalAgentExecutorInput, db: Db, mode?: 'direct_owner' | 'lock_direct_owner',
) {
  const { runtime, userId } = input
  if (!userId || !runtime?.chatTurnId || !runtime.chatThreadId || !runtime.sourceMessageId || !runtime.sessionId || !runtime.runId)
    return null
  let query = db.selectFrom('chat_turn as turn')
    .innerJoin('chat_messages as message', 'message.id', 'turn.user_message_id')
    .innerJoin('chat_threads as thread', 'thread.id', 'turn.thread_id')
    .select(['message.id', 'message.content', 'message.message_params'])
    .where('turn.id', '=', runtime.chatTurnId)
    .where('turn.tenant_id', '=', input.tenantId)
    .where('thread.tenant_id', '=', input.tenantId)
    .where(eb => eb.or([
      eb('thread.visibility', '=', 'tenant'), eb('thread.owner_user_id', '=', userId),
    ]))
    .where('thread.is_archived', '=', false)
    .where('turn.thread_id', '=', runtime.chatThreadId)
    .where('message.thread_id', '=', runtime.chatThreadId)
    .where('turn.user_message_id', '=', runtime.sourceMessageId)
    .where('turn.requested_by_user_id', '=', userId)
    .where('turn.agent_session_id', '=', runtime.sessionId)
    .where('turn.active_run_id', '=', runtime.runId)
    .where('turn.status', '=', 'running')
    .where('turn.cancel_requested_at', 'is', null)
    .where('message.role', '=', 'user')
    .where('message.ai_context_enabled', '=', true)
    .where('message.superseded_by_message_id', 'is', null)
    .where('message.deleted_at', 'is', null)
  if (mode) {
    query = query
      .where('thread.owner_user_id', '=', userId)
      .where('turn.agent_id', '=', input.agentId)
      .where('turn.final_message_id', 'is', null)
  }
  if (mode === 'lock_direct_owner') query = query.forNoKeyUpdate(['turn', 'message', 'thread'])
  const source = await query.executeTakeFirst()
  return source && typeof source.content === 'string' ? { ...source, content: source.content } : null
}
