import type { ChatSigns } from './knowledgeCitations'
// The detached memory pass consumes the last actual provider input and its
// server-bound logical carriers. Never attribute policy or retrieval text to the user.
import { randomUUID } from 'node:crypto'
import { setImmediate } from 'node:timers/promises'
import { withIndependentDatabaseConnectionScope } from '../../../config/database-connection-scope'
import type { ChatMessage } from '../../../ai-runtime/messages/chatTurnTypes'
import type { FrozenChatWirePrefix } from '../../../ai-runtime/gateway/types'
import { readChatMemoryPassFlags } from '../../../services/chat/memory-pass/ChatMemoryPassTrigger'
import { persistChatMemoryPassWire } from '../runtime/chatMemoryPassWire'
import { keepConversation } from '../start/sentConversation'
import { createChatSentTranscriptWriter } from '../runtime/chatSentTranscriptStore'
import { dropSentPieces, writeSentPiece } from './sentPieces'
import type { ChatStart } from '../start/prepareChatStart'
import type { ChatOwner } from './admission'

// The detached reader needs the preceding exchange. A native result group
// can expand to several provider messages. Its last result is not a question.
function memoryExchange(wire: NonNullable<FrozenChatWirePrefix['messagesJson']>, history: readonly ChatMessage[]) {
  const prior = history.filter(message => message.role === 'user' && !message.image_ref &&
    !message.content.startsWith('{') && !message.content.startsWith('[Server remark')).length
  if (prior <= 1) return wire
  let questions = 0, system = 0
  for (const [at, entry] of wire.entries()) {
    const native = JSON.parse(entry.segments.join(''))
    if (native.role === 'system' || native.role === 'developer') { system++; continue }
    if (native.role !== 'user' || entry.images.length || Array.isArray(native.content) &&
      native.content.some((part: { type: string }) => part.type === 'tool_result')) continue
    if (++questions === prior) return [...wire.slice(0, system), ...wire.slice(at)]
  }
  return wire
}

/** `history` counts the turns of the chat before the current message. They are stored as messages already. */
export function captureChatMemory(start: ChatStart, owner: ChatOwner, messages: ChatMessage[], history: () => number = () => 0) {
  const { db, sessionId, threadId, runId: sourceRunId, tenantId, userId: requestedByUserId, turnId, userMessageId } = owner
  let projectedHistory: ChatMessage[] | undefined
  const source = { tenantId, threadId, sessionId, turnId, userMessageId, requestedByUserId, sourceRunId }
  let tools: string | undefined
  let snapshot: Record<string, unknown> | undefined
  let projected: [number, string][] = []
  function sent(wire: readonly ChatMessage[]) {
    projected = []
    const offset = projectedHistory?.length ?? history()
    // A compact may have removed live pairs. Never attach a projection
    // by ordinal to a different source carrier.
    if (wire.length - offset !== messages.length - history()) return
    for (let i = 1; i < wire.length - offset; i++) {
      const shown = wire[offset + i]!, original = messages[history() + i]
      if (!original || original.role !== shown.role || shown.imageInput || shown.content === original.content) continue
      // Only a changed native carrier needs additional bytes. Keep the resolved
      // server inputs for admission, recovery and the detached memory pass.
      if (original.content.startsWith('{') && shown.content.startsWith('{')) projected.push([i, shown.content])
    }
  }
  const chatWire: FrozenChatWirePrefix = {
    async freezeTools(candidate) { tools = candidate; return candidate },
    async persistPrefix(prefix) {
      snapshot = {
        tools_json: tools, catalog: start.wireTools.map(({ name }) => ({ name })),
        messages_json: memoryExchange(prefix.messagesJson, projectedHistory ?? messages.slice(0, history())),
        ...(prefix.systemJson !== undefined ? { system_json: prefix.systemJson } : {}),
        model: prefix.model, protocol: prefix.protocol,
      }
    },
  }

  // Authoritative current text stays distinct from the generated first-input context. Only server-issued tools can
  // contribute further source carriers. `asked` are her calls whose results are not in `messages`.
  function current(asked: readonly ChatMessage[] = []) {
    const logical: ChatMessage[] = [{ role: 'user', content: start.input.userText }, ...messages.slice(history() + 1), ...asked]
    const binding = { source_run_ref: 'agent_session_run:' + sourceRunId, source_turn_ref: 'chat_turn:' + turnId }
    const metadata = logical.map((item, index) => index === 0
      ? { ...binding, provenance: start.source?.sender === 'owner' && !start.source.feedback && !start.proactive_snapshot
          ? 'user_authored' : 'user_input', source_identity: 'chat_message:' + userMessageId,
          source_origin: 'persisted_chat_message' }
      : item.image_ref ? { ...binding, provenance: 'runtime_context', source_origin: 'runtime_transcript',
          source_identity: 'image_reference:' + item.image_ref.asset_version_id }
      : { ...binding, provenance: item.role === 'assistant' ? 'structured_tool_call' : 'structured_tool_result',
          source_origin: 'runtime_transcript' })
    return { logical, metadata }
  }

  // How much of the turn a stop would find. `asked` counts what has left or was said, `stored` what the database has.
  let asked = 0, stored = 0
  let next: ReturnType<typeof soFar> | undefined
  let written: Promise<void> = Promise.resolve()
  function soFar(signs?: ChatSigns, calls?: readonly ChatMessage[]) {
    return { ...current(calls), signs, sentTurn: start.sentTurn, generation: owner.session.compaction_generation, shown: [...projected] }
  }
  function failed(error: unknown) {
    console.error('[sdk-chat] Sent request not stored', { runId: sourceRunId, error: error instanceof Error ? error.name : 'unknown' })
  }
  /** Stores what is new, beside whatever the turn does: no request and no call waits for it. One write after the other,
   * so an older one never lands on a newer one, and what gathers while one runs goes as one. */
  function keep(signs?: ChatSigns, calls?: readonly ChatMessage[]) {
    const waiting = next
    next = soFar(signs, calls)
    asked = next.logical.length
    if (!waiting) written = written.then(writeNext)
  }
  async function writeNext() {
    // The request and the calls go on first.
    await setImmediate()
    const turn = next
    next = undefined
    if (!turn || turn.logical.length <= stored) return
    const from = stored
    try {
      // A connection of its own: the writes of the turn do not queue behind this one.
      await withIndependentDatabaseConnectionScope(() => writeSentPiece(db, { tenantId, sessionId }, turn.generation, {
        thread_id: threadId, actor_user_id: requestedByUserId, source_message_id: userMessageId, run_ids: [sourceRunId], from,
        messages: turn.logical.slice(from), message_metadata: turn.metadata.slice(from), chat_signs: turn.signs,
        sent_turn: turn.sentTurn && { ...from ? {} : turn.sentTurn, projected: turn.shown.filter(([index]) => index >= from) },
      }))
      stored = turn.logical.length
    } catch (error) {
      // The next write has it again, and the checkpoint at the end does not depend on it.
      failed(error)
    }
  }

  /** The run ends with nothing to keep: a refused source, or nothing had left. */
  async function drop() {
    next = undefined
    await written
    await dropSentPieces(db, { tenantId, sessionId }, sourceRunId)
  }

  /** The whole turn, in place of its pieces. `sentOnly`: no more than what the pieces were given, so that a turn without
   * an answer reads the same whether the next message found the pieces or this checkpoint. */
  async function save(signs?: ChatSigns, sentOnly?: boolean) {
    // A write of a piece still on its way is not waited for: the answer waits for this checkpoint only.
    const sentTurn = start.sentTurn
    // Preserve the model's actual paired tool view independently of the detached memory job.
    const generation = owner.session.compaction_generation
    const all = current(), length = sentOnly && asked ? asked : all.logical.length
    const logical = all.logical.slice(0, length), metadata = all.metadata.slice(0, length)
    await db.transaction().execute(async trx => {
      const write = createChatSentTranscriptWriter(trx, { tenantId, threadId, sessionId, actorUserId: requestedByUserId })
      await write({
        id: randomUUID(), tenant_id: tenantId, session_id: sessionId, generation, created_at: new Date(),
        block_type: 'chat_sent_transcript', content: '[Original chat turn and tool evidence]',
        metadata: { schema: 'sara.chat-sent-transcript.v1', transcript_kind: 'logical_source_checkpoint',
          source_message_id: userMessageId, actor_user_id: requestedByUserId, thread_id: threadId,
          messages: logical, message_metadata: metadata, sent_turn: sentTurn && { ...sentTurn, projected }, chat_signs: signs, run_ids: [sourceRunId], compaction_generation: generation },
      })
      const conversation = start.conversation?.()
      if (conversation) await keepConversation(trx, { tenantId, sessionId }, conversation)
    })
    // The checkpoint stands now. The pieces go beside what follows, after a write of one that is still on its way;
    // should the turn go on, its next piece holds all again.
    written = written.then(async () => {
      if (!stored) return
      stored = 0
      await withIndependentDatabaseConnectionScope(() => dropSentPieces(db, { tenantId, sessionId }, sourceRunId))
    }).catch(failed)
    if ((await readChatMemoryPassFlags(db, tenantId)).enabled) {
      if (!snapshot || !tools) throw new Error('MEMORY_PASS_WIRE_UNAVAILABLE')
      await persistChatMemoryPassWire(db, { source, generation, wire: snapshot })
    }
  }
  return { chatWire, save, keep, drop, written: () => written, sent, projected(history: ChatMessage[]) { projectedHistory = history } }
}
