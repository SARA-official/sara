import { DEFAULT_TIME_ZONE, isValidTimeZone } from '@sara/contracts'
import { currentStartForTurn } from '../start/liveInput'
import { randomUUID } from 'node:crypto'
import type { NativeToolTurnInput } from '../../../ai-runtime/gateway/chatTurnGateway'
import type { ToolBrokerRunConstants } from '../../../toolbroker/ToolBrokerRunConstants'
import type { bindChatModel } from '../round/model'
import { CANONICAL_AGENT_CHAT_COMPACTION_CHECKPOINT_SCHEMA } from '../sources/chat/compaction'
import { WHOLE_CONVERSATION } from '../start/firstInput'
import { compactedTurnReader, type CompactScope } from './compactedTurns'
import { authorizedTail, newCompact, openStartRefs, projectConversation, type CompactCut, type CompactTurn, type Conversation } from './compactConversation'
import { savedCompact, withCompactInput, type CompactInputCount } from './compactInput'
import { noteWouldTimeOut, writeCompactNote, type CompactNote, type NoteTimeout } from './compactNote'
import { compactToolText } from './compactProjection'
import { persistCompactionBlock } from './loopPromptCompaction'
import { restoreIssuedReferences } from '../../../toolbroker/ModelReferenceBroker'
import { estimateCompactionTokens } from './contextBudget'
import { dispatchNeutralizedServerEnvelopes } from './serverEnvelopeNeutralization'

type Dispatch = Parameters<typeof dispatchNeutralizedServerEnvelopes>
type BoundModel = Awaited<ReturnType<typeof bindChatModel>>

const size = (messages: NativeToolTurnInput['messages']) =>
  estimateCompactionTokens(JSON.stringify(messages.map(message => message.content)))
const pictured = (messages: NativeToolTurnInput['messages']) => messages.filter(message => message.imageInput).length
/** One receipt per run says that its compaction was not sent, also over many rounds. */
const notSent = new WeakSet<object>()

/** With the trigger off only an earlier compact matters. A turn cannot get a new one, so it asks once, also in many rounds. */
const existing = new WeakMap<object, ReturnType<typeof savedCompact>>()
function existingCompact(db: Dispatch[2], scope: CompactScope, session: Dispatch[1]['session'], request: NativeToolTurnInput, modelId: string) {
  const known = existing.get(session) ?? savedCompact(db, scope, session.compaction_generation, { ...request, runtimeContext: undefined }, modelId)
  existing.set(session, known)
  known.catch(() => existing.delete(session))
  return known
}

/** One boundary for a selected conversation. Its host supplies authorized, ordered originals.
 * Before the first crossing no checkpoint, transcript or reader is loaded. */
export async function dispatchMainRequest(model: BoundModel, constants: ToolBrokerRunConstants, state: Dispatch[1],
  db: Dispatch[2], request: NativeToolTurnInput, host?: CompactTurn) {
  const { session, run } = state
  const send = (input: NativeToolTurnInput) => dispatchNeutralizedServerEnvelopes(model.ai, state, db, input)
  if (!host || !model.compactPolicy && !session.compaction_generation) return send(request)
  const zone = currentStartForTurn()?.prepared.source?.timeZone
  const scope: CompactScope = {
    timeZone: isValidTimeZone(zone) ? zone : DEFAULT_TIME_ZONE,
    tenantId: run.tenant_id, userId: request.runtimeContext!.user_id!, sessionId: session.id,
    conversationId: session.source_entity_id, sourceEntityType: session.source_entity_type === 'task' ? 'task' : 'chat_thread',
    branch: session.id,
  }
  const expectedGeneration = session.compaction_generation
  const saved = model.compactPolicy?.enabled ? await savedCompact(db, scope, expectedGeneration, request, model.modelId)
    : await existingCompact(db, scope, session, request, model.modelId)
  const prior = saved?.cut
  let source: Conversation | undefined
  let unavailable = false
  const load = async () => {
    await request.beforeSend?.()
    try {
      source ??= await host.load(scope, request.messages)
    } catch (error) {
      // Only a failure to load optional history can be skipped. Never swallow a changed grant or cancellation.
      if (error instanceof Error && (error.name === 'AbortError' ||
          ['COMPACT_SOURCE_CHANGED', 'CHAT_REQUEST_OUTDATED', 'CHAT_START_PREVIOUS_EXCHANGE_CHANGED'].includes(error.message))) throw error
      unavailable = true
    }
    if (source && host.mechanical) await source.verify(true)
    if (source && 'verbatim' in state) state.verbatim = [...state.verbatim ?? [], ...source.all.flatMap(row =>
      !row.closed && (row.kind === 'user' || row.kind === 'assistant') ? [row.content] : [])]
    return source
  }
  const checked = (chat: Conversation) => async () => {
    await request.beforeSend?.()
    await chat.verify()
  }
  const apply = (chat: Conversation, cut: CompactCut, generation: number) => {
    const { originals, present, history, messages } = projectConversation(chat, host.mechanical ? { ...cut, note: null } : cut)
    if (host.mechanical) history[0]!.content += '\n\nSources changed twice. Continuing without a working note. ' +
      originals.filter(row => row.closed && (row.kind === 'tool_result' || row.kind === 'file')).length + ' earlier results withheld pending current access.'
    host.projected(history)
    constants.compactReader = compactedTurnReader(db, scope, { scope, present,
      generations: [{ generation, through: originals.length, originals }] }, constants.compactReader)
    return { ...request, messages, beforeSend: checked(chat),
      systemPrompt: request.systemPrompt.replace(WHOLE_CONVERSATION,
        'Earlier steps follow the working note and conversation.') }
  }
  const withoutCut = () => ({ ...request, systemPrompt: request.systemPrompt +
    '\nThe earlier results could not be loaded for compaction. Continue with the unchanged conversation. ' +
    'Tell the person that compaction was skipped. Recheck missing details with workspace_read.' })
  const restored = prior && await load()
  // The start block of the turn that wrote the note is gone. Ask once for the records it had named.
  if (restored && prior.note && prior.seen?.refs.length && (await openStartRefs(db, scope, prior.seen.refs)).length < prior.seen.refs.length)
    prior.seen = { ...prior.seen, withdrawn: true }
  if (unavailable) return send(withoutCut())
  const actual = restored ? apply(restored, prior!, expectedGeneration) : request
  const generation = expectedGeneration + 1
  let pending: { before: CompactInputCount; cut: CompactCut; reason: CompactNote['reason'] | 'sources_changed'; reads: number
    noteTimeout?: NoteTimeout } | undefined
  return withCompactInput(model, db, actual, send, async (before, inspectNote) => {
    const chat = source ?? await load()
    if (!chat) return unavailable ? withoutCut() : undefined
    const policy = model.compactPolicy!
    const cut = newCompact(scope, chat, prior, policy.effectivePromptTriggerTokens -
      estimateCompactionTokens(request.systemPrompt + JSON.stringify(request.tools)))
    const { originals, recent } = projectConversation(chat, cut)
    const shorter = originals.filter(row => !recent.has(row.position) && (row.kind === 'tool_result' || row.kind === 'file'))
    // Crossing the threshold with only the same irreducible words and recent batch cannot free another result.
    if (!shorter.length) return
    if (prior) {
      const covered = new Set(prior.keys.filter((_, i) => !prior.recent.includes(i + 1)))
      if (shorter.every(row => covered.has(cut.keys[row.position - 1]!))) return
    }
    /** A compaction that is not smaller than the request it would replace is not sent. The request stays as it was
     * and the run keeps a receipt: no new generation, no cut. */
    const grows = async () => {
      const next = projectConversation(chat, host.mechanical ? { ...cut, note: null } : cut).messages, all = pictured(actual.messages)
      // The compacted history is words only: a picture that leaves with it counts at the average of the pictures counted.
      const dropped = all ? Math.round((before.imageTokens ?? 0) * (all - pictured(next)) / all) : 0
      const replaced = size(actual.messages), compacted = size(next) - dropped
      if (compacted < replaced) return false
      if (!notSent.has(run)) {
        await request.beforeSend?.()
        const after = before.inputTokens + compacted - replaced
        await persistCompactionBlock({ db, blockId: randomUUID(), sessionId: scope.sessionId, tenantId: scope.tenantId,
          generation: 0, expectedGeneration, receiptOnly: true, content: 'A compaction that would not have been smaller was not sent.',
          intervention: { runId: run.id, reason: 'transcript_budget', sizeBefore: before.inputTokens, sizeAfter: after },
          metadata: { schema: CANONICAL_AGENT_CHAT_COMPACTION_CHECKPOINT_SCHEMA, origin_run_id: run.id,
            token_count_before_compaction: { source: 'estimate', inputTokens: before.inputTokens },
            context_budget_report: { outcome: 'not_sent', count_method: before.source,
              configured_threshold_tokens: policy.compressionTriggerTokens, effective_threshold_tokens: policy.effectivePromptTriggerTokens,
              model_window_too_small: before.inputTokens > policy.contextWindowTokens },
          } })
        notSent.add(run)
      }
      return true
    }
    cut.note = null
    // Without a note first: a note is not asked for a compaction that could not be sent.
    if (await grows()) return
    let note: CompactNote | undefined, noteTimeout = saved?.noteTimeout
    if (!host.mechanical) {
      const messages = !prior && chat.all.some(row => row.runId === chat.runId && (row.closed || row.disclosure))
        ? [...request.messages.slice(0, request.messages.length - chat.tail.length), ...authorizedTail(chat)] : actual.messages
      const asked = size(messages)
      if (noteWouldTimeOut(noteTimeout, model.modelId, asked)) note = { note: null, reason: 'not_asked' }
      else {
        host.progress?.(true)
        // The note is not streamed: without its own signal nothing would notice a stop before the model has answered.
        const watch = host.watchStop?.()
        try {
          note = await writeCompactNote({ chatCompletionWithTools: send }, { ...actual, messages, beforeSend: checked(chat) }, inspectNote,
            watch?.signal)
        } finally {
          watch?.release()
          host.progress?.(false)
        }
        // A written note shows that the model answers again. Another failure says nothing about its time.
        noteTimeout = note.note ? undefined : note.timedOut ? { model: model.modelId, size: asked } : noteTimeout
      }
    }
    // A broker_ sign holds for this turn only. The stored note names what it stood for, and every later request gives that
    // its own sign, which opens.
    cut.note = note?.note ? compactToolText(restoreIssuedReferences(note.note, state.referenceStore, {
      tenantId: scope.tenantId, actorId: scope.userId, sessionId: scope.sessionId })) : null
    // The previous note was carried into this one. What it had seen stays bound, too.
    if (cut.note && cut.seen) cut.seen.refs = await openStartRefs(db, scope, [...new Set([...cut.seen.refs, ...prior?.note ? prior.seen?.refs ?? [] : []])])
    if (cut.note && await grows()) return
    pending = { before, cut, reason: note ? note.reason : 'sources_changed', reads: shorter.length, noteTimeout }
    return apply(chat, cut, generation)
  }, async after => {
    if (!pending) return
    const { before, cut, reason, reads, noteTimeout } = pending
    await request.beforeSend?.()
    await source!.verify()
    const policy = model.compactPolicy!
    await persistCompactionBlock({ db, blockId: randomUUID(), sessionId: scope.sessionId, tenantId: scope.tenantId,
      generation, expectedGeneration, content: 'Earlier tools are indexed in this conversation. Recheck originals before use.',
      intervention: { runId: run.id, reason: 'transcript_budget', sizeBefore: before.inputTokens, sizeAfter: after.inputTokens },
      metadata: {
        schema: CANONICAL_AGENT_CHAT_COMPACTION_CHECKPOINT_SCHEMA, compact_view: cut, origin_run_id: run.id,
        ...(noteTimeout && { note_timeout: noteTimeout }),
        read_summary_kind: cut.note ? 'model_written' : 'read_reference', original_bodies_retained: true,
        compacted_read_count: reads, compacted_source_count: reads, compacted_message_count: cut.keys.length,
        token_count_before_compaction: { source: 'estimate', inputTokens: before.inputTokens },
        context_budget_report: { outcome: 'full_compaction', note_status: reason ?? 'written', count_method: before.source,
          configured_threshold_tokens: policy.compressionTriggerTokens, effective_threshold_tokens: policy.effectivePromptTriggerTokens,
          model_window_too_small: after.inputTokens > policy.contextWindowTokens },
      } })
    session.compaction_generation = generation
    pending = undefined
  }, saved)
}
