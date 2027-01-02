import { trustedAnswerMarks } from '../start/previousMarks'
import { markStepTiming, timeStepAwait } from './stepTimings'
import { projectSavedMailDraftModelView } from './mailDraftModelView'
import { projectChatToolResultsForProvider } from './chatWireCuts'
import { createHash } from 'node:crypto'
import type { Kysely } from 'kysely'
import type { Database } from '../../../config/database'
import type { ChatTurnGateway, NativeToolTurnInput } from '../../../ai-runtime/gateway/chatTurnGateway'
import type { ChatMessage, NativeToolCall, NativeToolTurnResult } from '../../../ai-runtime/messages/chatTurnTypes'
import type { ChatCompactionMessageProvenance } from '../sources/chat/compaction'
import type { LoopState } from './loopPromptCompaction'
import { persistEnvelopeNeutralizationInterventions } from './harnessInterventions'
import { carriedMemoryHandles } from '../sources/chat/chatMemoryModelView'
import { aroundPassages, createModelReferenceEgress } from '../../../toolbroker/ModelReferenceBroker'
import { noteReplayMasking, rememberWrittenCall, showWrittenCalls } from './replayMaskingNote'
import { isPlannerQuestionProjection } from '../../../services/chat/PlannerQuestionCarrier'

// The existing wire-policy boundary rebuilds pre-broker tapes once, then freezes
// the new representation normally. No old raw prefix may bypass handle issuance.
export const SERVER_ENVELOPE_POLICY_REVISION = 3

export type ReservedServerEnvelopePrefix =
  | 'server_turn_context'
  | 'server_current_turn_context'
  | 'agent_message'
  | 'source_deleted'

export interface ServerEnvelopeNeutralization {
  /** Original UTF-16 offsets; never include source text in the audit. */
  start: number
  end: number
  prefix: ReservedServerEnvelopePrefix
}

// One comparable form per character; the text decides nothing else, so it is computed once.
const comparableCharacters = new Map<string, string>()
const MAX_COMPARABLE_CHARACTERS = 4000

function comparable(character: string): string {
  let form = comparableCharacters.get(character)
  if (form === undefined) {
    // Includes the zero-width format characters and compatibility forms used in source text.
    form = character.normalize('NFKC').replace(/\p{Default_Ignorable_Code_Point}/gu, '').toLowerCase().replaceAll('\u00df', 'ss')
    // A run of backslashes can be as long as the text. Only real characters are worth remembering.
    if (character.length > 4) return form
    if (comparableCharacters.size >= MAX_COMPARABLE_CHARACTERS) comparableCharacters.clear()
    comparableCharacters.set(character, form)
  }
  return form
}

/** Detection uses a normalized view; replacements always splice the original source bytes. */
export function neutralizeServerEnvelopes(
  text: string,
  options: {
    trustedFirstLine?: boolean
    trustedAgentMessageFirstLine?: boolean
    /** Tool results and typed text never carry the server's mark of a deleted source. */
    foreign?: boolean
    answerMarks?: ReadonlySet<number>
    audit?: { tenantId: string; turnId: string; workload: string }
  } = {}
): { text: string; neutralizations: ServerEnvelopeNeutralization[] } {
  // Each part covers the source range [start, end). A plain part maps its characters one to one.
  const view: string[] = []
  const parts: Array<{ at: number; start: number; end: number; plain: boolean }> = []
  let length = 0
  const append = (form: string, start: number, end: number, plain: boolean) => {
    if (!form) return
    view.push(form)
    parts.push({ at: length, start, end, plain })
    length += form.length
  }
  const partAt = (index: number) => {
    let low = 0, high = parts.length - 1
    while (low < high) {
      const middle = (low + high + 1) >> 1
      if (parts[middle]!.at <= index) low = middle
      else high = middle - 1
    }
    return parts[low]!
  }
  const startAt = (index: number) => { const part = partAt(index); return part.plain ? part.start + index - part.at : part.start }
  const endAt = (index: number) => { const part = partAt(index); return part.plain ? part.start + index - part.at + 1 : part.end }
  // ASCII without a backslash is its own compatibility form: lowercase it as one run.
  const plainRun = /[\x00-\x5b\x5d-\x7f]+/y
  const escapeAt = (position: number): { character: string; end: number; codeUnit?: number } | null => {
    let end = position
    while (text[end] === '\\') end++
    if (end === position) return null
    const hex = text.slice(end + 1, end + 5)
    if (text[end]?.toLowerCase() === 'u' && /^[0-9a-f]{4}$/i.test(hex)) {
      const codeUnit = Number.parseInt(hex, 16)
      return { character: String.fromCharCode(codeUnit), end: end + 5, codeUnit }
    }
    return { character: text.slice(position, end), end }
  }
  for (let offset = 0; offset < text.length;) {
    const start = offset
    plainRun.lastIndex = offset
    const run = plainRun.exec(text)?.[0]
    if (run) {
      offset += run.length
      append(run.toLowerCase(), start, offset, true)
      continue
    }
    const escaped = escapeAt(offset)
    let character: string
    if (escaped) {
      character = escaped.character
      offset = escaped.end
      if (escaped.codeUnit !== undefined && escaped.codeUnit >= 0xd800 && escaped.codeUnit <= 0xdbff) {
        const second = escapeAt(offset)
        if (second?.codeUnit !== undefined && second.codeUnit >= 0xdc00 && second.codeUnit <= 0xdfff) {
          character += second.character; offset = second.end
        }
      }
    } else {
      character = String.fromCodePoint(text.codePointAt(offset)!)
      offset += character.length
    }
    append(comparable(character), start, offset, false)
  }
  const normalized = view.join('')
  const reserved = /\[\s*(server\s+(?:current\s+)?turn\s+context|agent\s+message)(?=[;\]\s:]|$)/g
  const firstLineEnd = text.indexOf('\n') < 0 ? text.length : text.indexOf('\n')
  const neutralizations: ServerEnvelopeNeutralization[] = []
  for (const match of normalized.matchAll(reserved)) {
    const start = startAt(match.index!)
    const end = endAt(match.index! + match[0].length - 1)
    const words = match[1]!.replace(/\s+/g, ' ')
    // Trust is supplied by the caller's verified provenance for this kind of envelope.
    const trusted = words === 'agent message' ? options.trustedAgentMessageFirstLine : options.trustedFirstLine
    if (trusted && start === 0 && end <= firstLineEnd) continue
    neutralizations.push({ start, end, prefix: words === 'agent message' ? 'agent_message'
      : words === 'server current turn context' ? 'server_current_turn_context' : 'server_turn_context' })
  }
  if (options.foreign) for (const match of normalized.matchAll(/<(?=\s*\/?\s*source_deleted)/g)) {
    const start = startAt(match.index!)
    if (!options.answerMarks?.has(start)) neutralizations.push({ start, end: endAt(match.index!), prefix: 'source_deleted' })
  }
  neutralizations.sort((left, right) => left.start - right.start)
  if (!neutralizations.length) return { text, neutralizations }
  // Auxiliary requests may precede a run; never invent a runtime-event owner or log source text.
  if (options.audit) console.info('[Server envelope]', { event: 'envelope_neutralized',
    tenant_id: options.audit.tenantId, turn_id: options.audit.turnId,
    workload: options.audit.workload, count: neutralizations.length })
  let cursor = 0
  const output: string[] = []
  for (const replacement of neutralizations) {
    output.push(text.slice(cursor, replacement.start), '[QUOTED TEXT:')
    cursor = replacement.end
  }
  output.push(text.slice(cursor))
  return { text: output.join(''), neutralizations }
}

interface EnvelopeProjectionReceipt {
  revision: number
  view_hash: string
  source_fingerprint: string
  provenance: ChatCompactionMessageProvenance | 'unknown'
  replacements: Array<{ ordinal: number; prefix: ReservedServerEnvelopePrefix }>
}
type ProjectedMessage = ChatMessage & { __sara_answer_marks?: unknown; __sara_server_envelope_view?: EnvelopeProjectionReceipt }
const fingerprint = (value: string) => createHash('sha256').update(value).digest('hex')
const sourceFingerprints = new WeakMap<ChatMessage, string>()
const anonymousSourceCounts = new WeakMap<LoopState['messageCompactionMetadata'], Map<string, number>>()

function currentProjectionReceipt(message: ChatMessage): EnvelopeProjectionReceipt | null {
  const receipt = (message as ProjectedMessage).__sara_server_envelope_view
  return receipt?.revision === SERVER_ENVELOPE_POLICY_REVISION && receipt.view_hash === fingerprint(message.content) &&
    /^[a-f0-9]{64}$/.test(receipt.source_fingerprint) &&
    ['user_authored', 'assistant_output', 'structured_tool_call', 'structured_tool_result', 'runtime_instruction',
      'runtime_diagnostic', 'runtime_summary', 'runtime_context', 'unknown'].includes(receipt.provenance) &&
    Array.isArray(receipt.replacements) && receipt.replacements.every(item => item && Number.isSafeInteger(item.ordinal) && item.ordinal >= 0 &&
      ['server_turn_context', 'server_current_turn_context', 'agent_message', 'source_deleted'].includes(item.prefix)) ? receipt : null
}

/** Old header-free tape is harmless; header-bearing tape needs this policy's server receipt. */
export function isCurrentServerEnvelopeProjection(messages: unknown): boolean {
  return Array.isArray(messages) && messages.every(value => value && typeof value.content === 'string' &&
    (currentProjectionReceipt(value) !== null || neutralizeServerEnvelopes(value.content).neutralizations.length === 0))
}

/** A server-only receipt survives accepted-wire cloning; dispatch strips it before the gateway. */
export function finalizeServerEnvelopeProjection(
  state: Pick<LoopState, 'messageCompactionMetadata'>,
  source: ChatMessage,
  projected: ChatMessage,
  anonymousOrdinal?: number
): ChatMessage {
  const metadata = state.messageCompactionMetadata.get(source)
  // Do not use compaction's legacy metadata fallback: absent provenance grants no authority.
  const serverBuilt = metadata && ['runtime_context', 'runtime_diagnostic', 'runtime_instruction'].includes(metadata.provenance) &&
    (metadata.source_origin === 'persisted_runtime_context' && Boolean(metadata.source_identity) ||
      metadata.source_origin === 'runtime_transcript' && metadata.source_run_ref?.startsWith('agent_session_run:'))
  const unchanged = source.content === projected.content
  const result = neutralizeServerEnvelopes(projected.content, {
    answerMarks: metadata?.provenance === 'user_authored' ? undefined : trustedAnswerMarks(source, projected.content),
    foreign: source.role === 'tool' || metadata?.provenance === 'user_authored' || metadata?.provenance === 'structured_tool_result' ||
      (source.role === 'user' && /^\s*\{\s*"type"\s*:\s*"tool_results"/.test(source.content)),
    trustedFirstLine: Boolean(serverBuilt && unchanged),
    trustedAgentMessageFirstLine: unchanged && isPlannerQuestionProjection(source, metadata),
  })
  let sourceFingerprint = sourceFingerprints.get(source)
  if (!sourceFingerprint) {
    const base = fingerprint(JSON.stringify(metadata?.source_identity
      ? [metadata.source_identity, metadata.source_origin, metadata.provenance]
      : [metadata?.source_origin ?? null, metadata?.source_run_ref ?? null,
          metadata?.provenance ?? 'unknown', source.role, source.content]))
    if (metadata?.source_identity) sourceFingerprint = base
    else {
      let counts = anonymousSourceCounts.get(state.messageCompactionMetadata)
      if (!counts) { counts = new Map(); anonymousSourceCounts.set(state.messageCompactionMetadata, counts) }
      const ordinal = anonymousOrdinal ?? counts.get(base) ?? 0
      if (anonymousOrdinal === undefined) counts.set(base, ordinal + 1)
      sourceFingerprint = fingerprint(`${base}:${ordinal}`)
    }
    sourceFingerprints.set(source, sourceFingerprint)
  }
  return { ...projected, content: result.text, __sara_server_envelope_view: {
    revision: SERVER_ENVELOPE_POLICY_REVISION,
    view_hash: fingerprint(result.text), source_fingerprint: sourceFingerprint,
    provenance: metadata?.provenance ?? 'unknown',
    replacements: result.neutralizations.map((replacement, ordinal) => ({ ordinal, prefix: replacement.prefix })),
  } } as ProjectedMessage
}

/** One dispatch owner for all three MAIN paths; original transcript objects are never changed. */
export async function dispatchNeutralizedServerEnvelopes(
  ai: ChatTurnGateway,
  state: LoopState | (Pick<LoopState, 'session' | 'run' | 'messages' | 'context' |
    'messageCompactionMetadata' | 'referenceStore' | 'sourceType'> & { verifyTurnSources: () => Promise<void>
      /** What the user wrote and what stands in the attached files. It reaches the model as it is. */
      verbatim?: readonly string[]
      sent?: (messages: readonly ChatMessage[]) => void }),
  db: Kysely<Database>,
  request: NativeToolTurnInput
): Promise<NativeToolTurnResult> {
  markStepTiming('turn.main.envelope.entered_offset_ms')
  const audits: Array<{ sourceFingerprint: string; provenance: EnvelopeProjectionReceipt['provenance'];
    ordinal: number; prefix: ReservedServerEnvelopePrefix }> = []
  const originals = new Set(state.messages)
  const anonymousWireOccurrences = new Map<string, number>()
  const messages = request.messages.map(message => {
    let projected = message as ProjectedMessage
    const receipt = originals.has(message) ? null : currentProjectionReceipt(message)
    // Raw source carriers cannot supply receipts. Accepted projections are server-written,
    // policy-versioned metadata; their content hash also fences later derived modifications.
    if (!receipt) {
      const key = fingerprint(JSON.stringify([message.role, message.content]))
      const ordinal = anonymousWireOccurrences.get(key) ?? 0
      anonymousWireOccurrences.set(key, ordinal + 1)
      projected = finalizeServerEnvelopeProjection(state, message, message, originals.has(message) ? undefined : ordinal) as ProjectedMessage
    }
    const verified = projected.__sara_server_envelope_view!
    for (const replacement of verified.replacements) audits.push({ sourceFingerprint: verified.source_fingerprint,
      provenance: verified.provenance, ordinal: replacement.ordinal, prefix: replacement.prefix })
    const display = state.sourceType === 'chat' ? projectChatToolResultsForProvider(projected) : projected
    const { __sara_server_envelope_view: _privateReceipt, __sara_answer_marks: _marks, ...providerMessage } = display as ProjectedMessage
    return providerMessage
  })
  markStepTiming('turn.main.envelope.projection_finished_offset_ms')
  if (audits.length) await timeStepAwait('turn.main.envelope.audit_persist_ms', () => db.transaction().execute(trx => persistEnvelopeNeutralizationInterventions(trx, {
    tenantId: state.run.tenant_id, sessionId: state.session.id, runId: state.run.id, audits,
  })))
  const scope = { tenantId: state.run.tenant_id,
    actorId: request.runtimeContext?.user_id ?? request.runtimeContext?.agent_id ?? '',
    sessionId: state.session.id, runId: state.run.id,
    turnId: state.context?.chat_turn_id ?? state.run.id }
  const enabled = ai.modelReferenceBrokerEnabled?.() === true
  const memoryHandles = state.sourceType === 'chat'
    ? carriedMemoryHandles(state.messages.map(message => ({ content: message.content, ...state.messageCompactionMetadata.get(message) })),
        { tenant_id: scope.tenantId, actor_user_id: request.runtimeContext?.user_id, thread_id: request.runtimeContext?.thread_id }).values
    : undefined
  const restoreModelCall = enabled || memoryHandles
    ? (await timeStepAwait('turn.main.envelope.dispatch_module_ms', () => import('./tool-execution/canonicalToolDispatch'))).restoreCanonicalAgentModelCall : null
  markStepTiming('turn.main.envelope.broker_started_offset_ms')
  const broker = enabled ? createModelReferenceEgress(state.referenceStore, scope) : {
    text: (value: string) => value,
    tools: <T>(value: T): T => value,
  }
  // Allocate prefix identities first: different histories in two new chats must
  // not give the same owner/system prefix different alias numbers.
  const systemPrompt = broker.text(request.systemPrompt)
  // Project only model-visible text. Immutable image selectors/bytes and signed
  // provider protocol state remain host/provider-owned, outside the data rail.
  const imageMessage = (message: NonNullable<typeof request.imageInputs>[number]) => ({ ...message,
    content: message.content.map(block => block.type === 'text'
      ? { ...block, text: broker.text(block.text) }
      : block.type === 'tool_result' ? { ...block, content: broker.text(projectSavedMailDraftModelView(block.content)) } : block) })
  const verbatim = 'verbatim' in state && state.verbatim || []
  const modelMessage = (message: ChatMessage): ChatMessage => ({ ...message,
    content: aroundPassages(projectSavedMailDraftModelView(message.content), message.role === 'user' ? verbatim : [], broker.text),
    ...(message.protocolState ? { protocolState: { ...message.protocolState,
      ...(message.protocolState.deepseek_reasoning_content !== undefined
        ? { deepseek_reasoning_content: broker.text(message.protocolState.deepseek_reasoning_content) } : {}),
      ...(message.protocolState.qwen_reasoning_content !== undefined
        ? { qwen_reasoning_content: broker.text(message.protocolState.qwen_reasoning_content) } : {}),
    } } : {}),
    ...(message.imageInput ? { imageInput: imageMessage(message.imageInput) } : {}) })
  const modelCall = (call: NativeToolCall): NativeToolCall => {
    if (!restoreModelCall) return call
    const resolved = restoreModelCall(call, enabled ? state.referenceStore : null, scope, memoryHandles)
    if (enabled) rememberWrittenCall(state.referenceStore, call, resolved)
    return resolved
  }
  markStepTiming('turn.main.envelope.request_projection_started_offset_ms')
  const maskedMessages = messages.map(modelMessage)
  const replay = () => {
    const sources = messages.map(message => projectSavedMailDraftModelView(message.content))
    return noteReplayMasking(systemPrompt, sources, showWrittenCalls(state.referenceStore, sources, maskedMessages, request.messages))
  }
  const noteSent = () => { if ('sent' in state) state.sent?.(projectedRequest.messages.map((message, index) =>
    message.role === 'user' ? request.messages[index]! : message)) }
  const projectedRequest: NativeToolTurnInput = { ...request,
    // What the model is shown is known before it leaves: a turn that is stopped while it runs keeps it too.
    ...(request.beforeSend ? { beforeSend: async () => { noteSent(); await request.beforeSend!() } } : {}),
    // A frozen wire prefix must keep its exact bytes, so it gets neither written calls nor a replay note.
    messages: enabled && state.sourceType === 'chat' && !request.chatWire?.messagesJson
      ? replay() : maskedMessages,
    systemPrompt,
    tools: broker.tools(request.tools),
    // The same projection applies to serialized prefixes too (including a lean
    // bootstrap's prior segment). Image bytes/selectors and prefix callbacks stay
    // untouched; the dispatcher still checks complete prefix equality normally.
    ...(request.chatWire ? { chatWire: { ...request.chatWire,
      ...(request.chatWire.toolsJson ? { toolsJson: JSON.stringify(broker.tools(JSON.parse(request.chatWire.toolsJson))) } : {}),
      ...(request.chatWire.systemJson ? { systemJson: broker.text(request.chatWire.systemJson) } : {}),
      ...(request.chatWire.messagesJson ? { messagesJson: request.chatWire.messagesJson.map(message => ({ ...message,
        segments: message.segments.map(segment => broker.text(segment)) })) } : {}),
    } } : {}),
    ...(request.imageInputs ? { imageInputs: request.imageInputs.map(imageMessage) } : {}),
    ...(request.visibleReplyRecovery ? { visibleReplyRecovery: { ...request.visibleReplyRecovery,
      prepare: async () => { const prepared = await request.visibleReplyRecovery!.prepare()
        return { ...prepared, message: modelMessage(prepared.message) } },
      validate: (calls, outputLimit) => request.visibleReplyRecovery!.validate(calls.map(modelCall), outputLimit),
    } } : {}),
    ...(state.sourceType === 'chat' && state.context?.proactive_snapshot ? { recoverOutputLimit: true, beforeOutputLimitRetry: async () => {
      const { throwIfRunStopped } = await import('./loopLifecycle')
      const stop = () => throwIfRunStopped({ tenantId: state.run.tenant_id, db, sessionId: state.session.id, runId: state.run.id,
        leaseOwner: state.run.lease_owner, leaseGeneration: state.run.lease_generation })
      await stop()
      const before = fingerprint(JSON.stringify(state.messages))
      // A retry must use the live coordinator's source checks. Its compact
      // envelope does not own the legacy transcript or compaction machinery.
      if ('verifyTurnSources' in state) await state.verifyTurnSources()
      else await (await import('./loopPromptCompaction')).revalidateTranscriptSources(state, db)
      if (fingerprint(JSON.stringify(state.messages)) !== before) throw new Error('CHAT_REPLY_RECOVERY_SOURCE_CHANGED')
      await request.beforeOutputLimitRetry?.()
      await stop()
    } } : {}),
  }
  markStepTiming('turn.main.envelope.request_projection_finished_offset_ms')
  const turn = await ai.chatCompletionWithTools(projectedRequest)
  // beforeSend may have rejected an earlier serialization of this round. Only the
  // request that actually returned a response supplies its model-side tool text.
  noteSent()
  // The write rail enters here, before carrier admission, schema normalization,
  // host enrichment and every native ACL/OCC gate. Old record_* aliases remain
  // unchanged so their attested read versions still govern writes.
  return { ...turn, toolCalls: turn.toolCalls.map(modelCall) }
}
