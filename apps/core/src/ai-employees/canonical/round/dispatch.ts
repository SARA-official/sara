// Dispatch the exact current user message. The envelope projector owns short
// references and provider egress. Only verified answer fields can reach SSE.
import type { ChatMessage } from '../../../ai-runtime/messages/chatTurnTypes'
import type { ChatStart } from '../start/prepareChatStart'
import type { ActiveChat, ChatBroker } from './broker'
import type { bindChatModel } from './model'
import type { AttachedFiles } from '../start/attachedFiles'
import { publishChatPhaseRealtimeEvent } from '../../../services/chat/ChatPhaseRealtimeService'
import { captureChatMemory } from '../session/memory'
import { loadCanonicalPromptPreferences } from '../promptContext'
import { createKnowledgeQuotes } from '../runtime/knowledgeQuotes'
import { createThinkingStream } from './thinking'
import { chatOriginals } from '../runtime/compactConversation'
import { historyLoss, rebuildRounds } from '../runtime/withdrawnHistory'
import { dispatchMainRequest } from '../runtime/compactBoundary'
import { CanonicalAgentRuntimeDeadlineError, CanonicalAgentUserCancelledError } from '../runtime/loopLifecycle'
import { RunLeaseLostError } from '../runtime/RunLeaseService'
import { RunRecordMissingError } from '../runtime/runTerminalGuards'

export function createDispatch(start: ChatStart, active: ActiveChat, broker: ChatBroker,
  model: Awaited<ReturnType<typeof bindChatModel>>, files?: AttachedFiles) {
  const { agentId, tenantId, threadId, turnId, sessionId, actorId } = start.key
  const { runId, run, session, db } = active
  const { referenceStore } = broker
  // The chat so far stands first and only grows. The current message with everything of its moment follows.
  let history = start.history, shown = start.liveHistory
  const messages: ChatMessage[] = [...history, { role: 'user', content: start.userText }, ...files?.shown ?? []]
  const current = () => messages[history.length]!
  // A check can build the same conversation again. Only other words make a request that was written outdated.
  const sameTurns = (now: readonly ChatMessage[]) => now === history || now.length === history.length && now.every((turn, index) => {
    const was = history[index]!
    return turn === was || turn.role === was.role && turn.content === was.content && turn.image_ref?.asset_version_id === was.image_ref?.asset_version_id
  })
  const stale = () => current().content !== start.userText || !sameTurns(start.history)
  const quotes = createKnowledgeQuotes({ tenantId, actorId, runId, turnId })
  const memory = captureChatMemory(start, active, messages, () => history.length)
  const envelope = { session, run, messages, sent: memory.sent, referenceStore, sourceType: 'chat' as const,
    context: { chat_turn_id: turnId, proactive_snapshot: start.proactive_snapshot },
    messageCompactionMetadata: new WeakMap() }
  const runtimeContext = {
    tenant_id: tenantId, user_id: actorId, agent_id: agentId, thread_id: threadId,
    runtime_key: model.runtimeKey, lane: 'chat' as const, trace_id: runId, run_id: runId,
    metadata: {
      canonical_loop_source: 'chat', session_id: sessionId, source_entity_type: 'chat_thread',
      source_entity_id: threadId, chat_turn_id: turnId, coordinator: 'sdk_chat',
      semantic_intent_authority: 'primary_model', semantic_read_boundary: 'tool_broker',
    },
  }
  // Proactive runs are private. Everyone else decides under Settings/SARA; the default is on.
  const thinking = start.proactive_snapshot ? null : createThinkingStream({
    db, tenantId, threadId, turnId, sessionId, runId, userMessageId: start.key.messageId,
  }, {
    enabled: loadCanonicalPromptPreferences(db, tenantId, actorId).then(value => value.chat_live_thinking !== 'false', () => false),
    signal: active.signal, assertActive: active.assertActive,
  })
  let round = 0
  // The last thinking lines of a round are written while the turn goes on. Never rejects.
  let lines: Promise<void> | undefined
  // A true status without a word of the answer: the model has begun to write the reply.
  function announceReply() {
    publishChatPhaseRealtimeEvent({ tenantId, threadId, sessionId, chatTurnId: turnId, sourceMessageId: start.key.messageId,
      eventId: `chat.reply.writing:${runId}:${round}`, toolName: 'chat_message_create', phase: 'started', status: 'running' })
  }
  async function ask(verifySources: () => Promise<void>, beforeSend: () => Promise<void>) {
    // Keep provider streaming and cancellation. A tool's content can precede
    // its source fields or another call. Only the committed message is
    // public. The SSE route picks it up after lease and evidence verification.
    round += 1
    let announced = false
    let outdated = false
    let changed = 0
    const progress = (running: boolean) => publishChatPhaseRealtimeEvent({
      tenantId, threadId, sessionId, chatTurnId: turnId, sourceMessageId: start.key.messageId,
      eventId: 'chat.compact.' + runId + '.' + round + '.' + changed + '.' + running,
      toolName: 'chat_compact_note',
      phase: running ? 'started' : 'completed', status: running ? 'running' : 'complete',
    })
    // A stop is stored at once and the lease notices it only with its next renewal. A call that answers in one piece
    // asks every second, and ends.
    const watchStop = () => {
      const stop = new AbortController()
      // Only what ends the run ends the call. A check that could not read says nothing about it.
      const ends = (error: unknown) => [CanonicalAgentUserCancelledError, CanonicalAgentRuntimeDeadlineError, RunLeaseLostError,
        RunRecordMissingError].some(kind => error instanceof kind)
      const timer = setInterval(() => { active.assertActive().catch(error => { if (ends(error)) stop.abort(error) }) }, 1000)
      return { signal: AbortSignal.any([active.signal, stop.signal]), release: () => clearInterval(timer) }
    }
    // The stored conversation names an image. Only the request carries it.
    const send = () => dispatchMainRequest(model, broker.constants, { ...envelope, verifyTurnSources: verifySources, verbatim: start.verbatim }, db, {
      messages: files?.pictures.attach(quotes.project(messages)) ?? quotes.project(messages), chatWire: memory.chatWire, tools: start.wireTools, systemPrompt: start.system, runtimeContext,
      beforeSend: async () => {
        await beforeSend()
        // The check ran beside the writing of this request and found a changed rule. Nothing has left yet: write it again.
        outdated = stale()
        if (outdated) throw new Error('CHAT_REQUEST_OUTDATED')
      },
      onStreamDelta: delta => {
        active.signal.throwIfAborted()
        if (delta.type === 'reasoning') thinking?.consume(delta.text)
        if (!announced && (delta.type === 'content' && delta.text.trim() ||
            delta.type === 'tool_call' && delta.name === 'chat_message_create')) {
          announced = true
          announceReply()
        }
        return false
      },
    }, { mechanical: changed >= 2, progress, watchStop, load: (scope, input) => chatOriginals(db, scope, runId, start, input), projected: memory.projected })
    let response: Awaited<ReturnType<typeof send>> | undefined
    while (!response) {
      if (stale()) {
        const loss = historyLoss(shown, start.liveHistory)
        if (loss) rebuildRounds(messages, history.length + 1, loss, [...start.history.map(turn => turn.content), start.userText])
        shown = start.liveHistory
        messages.splice(0, history.length + 1, ...start.history, { role: 'user', content: start.userText })
        history = start.history
      }
      if (files) memory.chatWire.images = files.pictures.carriers(messages)
      outdated = false
      response = await send().catch(error => {
        if (!active.signal.aborted && error instanceof Error && error.message === 'COMPACT_SOURCE_CHANGED') {
          changed++
          return undefined
        }
        if (outdated && !active.signal.aborted) return undefined
        thinking?.stop()
        throw error
      })
    }
    lines = thinking?.endRound()
    if (response.outputLimitReached || response.stopReason === 'length') {
      await lines
      throw new Error('CHAT_INCOMPLETE_MODEL_OUTPUT')
    }
    return response
  }
  return { messages, ask, quotes,
    /** Where the rounds of this turn begin in `messages`. */
    shownBefore: () => history.length + 1,
    saveMemory: memory.save, keepRequest: memory.keep, dropRequest: memory.drop, requestsWritten: memory.written, thinkingText: async () => await thinking?.text() ?? null,
    /** Every thinking line so far is stored. To await before the run writes anything that must follow them, or ends. */
    linesStored: async () => { await lines } }
}
