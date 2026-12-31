import type { ChatMessage } from '../../../ai-runtime/messages/chatTurnTypes'
import { fromCanonicalAgentMessages } from '../../../ai-runtime/messages'
import type { CanonicalAgentVerifiedFact, CanonicalAgentVerifiedFactInput } from '../../../toolbroker/harness/CanonicalAgentContextBuilder'
import { isServerOwnedChatCompactionRuntimeSummary } from '../sources/chat/compaction'

/**
 * One extractor for the verified-facts bundle, used by both the chat context loader and the
 * runtime compaction path. It existed twice, byte-identical, in
 * `sources/chat/context.ts` and `runtime/loopPromptCompaction.ts`; a second copy of a parser
 * that decides what evidence the model sees is a defect on its own.
 *
 * Every tool result in the transcript already carries `tool_use_id`
 * (`buildTranscriptToolResultMessage`), which is `agent_session_step.tool_call_id` and is the
 * durable handle of the stored observation. It used to be discarded one line before the value
 * entered the bundle, which is why truncated and omitted items could not be named in the
 * prompt. It is kept here as `evidence:<tool_call_id>`.
 */
const EVIDENCE_REF_PREFIX = 'evidence:'
const MAX_REF_CHARS = 300

export interface VerifiedFactTranscriptMessage {
  role?: 'user' | 'assistant' | 'system'
  content?: string | null
  provenance?: string | null
  source_identity?: string | null
  source_origin?: string | null
  source_run_ref?: string | null
}

const CHAT_TRANSCRIPT_PAGE_SCHEMA = 'sara.chat.transcript-page.v1'
const CHAT_TRANSCRIPT_PAGE_REF = /^chat_transcript_page:[a-f0-9]{64}$/u
const CHAT_TRANSCRIPT_REVISION = /^(?:0|[1-9][0-9]{0,19})$/u

type PersistedToolResult = {
  tool_use_id?: unknown
  tool?: unknown
  payload?: unknown
  result?: unknown
  status?: unknown
}

function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

function parseTranscriptToolWrapper(content: string): Record<string, unknown> | null {
  let candidate = content
  if (!candidate.startsWith('{')) {
    const marker = 'Result payload:'
    const markerIndex = candidate.indexOf(marker)
    if (markerIndex < 0) return null
    candidate = candidate.slice(markerIndex + marker.length).trim()
  }
  try {
    return record(JSON.parse(candidate))
  } catch {
    return null
  }
}

function chatTranscriptPageRefForToolResult(result: PersistedToolResult): string | null {
  if (result.tool !== 'workspace_read') return null
  if (result.status !== 'success') return null
  const payload = record(result.payload)
  if (
    payload?.domain !== 'chat' ||
    payload.read_mode !== 'transcript' ||
    typeof payload.record_ref !== 'string' ||
    !/^chat_thread:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu.test(
      payload.record_ref
    )
  ) {
    return null
  }

  let brokerOutputValue: unknown = result.result
  if (typeof brokerOutputValue === 'string') {
    try {
      brokerOutputValue = JSON.parse(brokerOutputValue)
    } catch {
      return null
    }
  }
  const brokerOutput = record(brokerOutputValue)
  const capability = record(brokerOutput?.capability)
  if (
    capability?.id !== 'workspace.read' ||
    capability.version !== '2.0.0' ||
    capability.adapter_id !== 'sara.workspace-read' ||
    capability.adapter_version !== '2.0.0'
  ) {
    return null
  }

  const envelope = record(brokerOutput?.result)
  if (envelope?.status !== 'success' && envelope?.status !== 'partial') return null
  const intent = record(envelope.intent)
  const provenance = record(envelope.provenance)
  const provenanceAdapter = record(provenance?.adapter)
  const meta = record(envelope.read_adapter_meta)
  const authority = record(meta?.authority)
  const records = envelope?.records
  const requestedRef = payload.record_ref.toLowerCase()
  const hasRequestedRef = (value: unknown): boolean =>
    Array.isArray(value) &&
    value.some((ref) => typeof ref === 'string' && ref.toLowerCase() === requestedRef)
  if (
    intent?.operation !== 'read' ||
    intent.entity !== 'workspace' ||
    intent.mode !== 'read' ||
    provenance?.resource !== 'sara.workspace-read' ||
    provenanceAdapter?.id !== 'sara.workspace-read' ||
    provenanceAdapter.version !== '2.0.0' ||
    meta?.query_shape !== 'chat.transcript' ||
    authority?.entity !== 'chat_thread' ||
    authority.source_of_truth !== 'canonical-chat-read-gateway' ||
    authority.tenant_scoped !== true ||
    !hasRequestedRef(meta.source_refs) ||
    !hasRequestedRef(provenance?.source_refs) ||
    !Array.isArray(records) ||
    records.length !== 1
  ) {
    return null
  }

  const transcript = record(records[0])
  const page = record(transcript?.source_page)
  const returnedRef = typeof transcript?.ref === 'string' ? transcript.ref.toLowerCase() : null
  if (
    returnedRef !== requestedRef ||
    page?.schema !== CHAT_TRANSCRIPT_PAGE_SCHEMA ||
    typeof page.ref !== 'string' ||
    !CHAT_TRANSCRIPT_PAGE_REF.test(page.ref) ||
    typeof page.source_revision !== 'string' ||
    !CHAT_TRANSCRIPT_REVISION.test(page.source_revision)
  ) {
    return null
  }
  return page.ref
}

/**
 * Returns source-page refs only from server-owned tool results whose request and canonical
 * response both identify the current chat-transcript read shape. These refs describe identity,
 * never authority; current source authorization remains the reader's responsibility.
 */
export function verifiedChatTranscriptPageRefs(message: VerifiedFactTranscriptMessage): string[] {
  if (
    message.role !== 'user' ||
    message.provenance !== 'structured_tool_result' ||
    !hasServerRuntimeSource(message, 'persisted_tool_result', ':tool_result')
  ) {
    return []
  }
  const content = message.content?.trim()
  if (!content) return []
  const wrapper = parseTranscriptToolWrapper(content)
  if (!wrapper) return []

  const toolResults: PersistedToolResult[] =
    wrapper.type === 'tool_result'
      ? [wrapper as PersistedToolResult]
      : wrapper.type === 'tool_results' && Array.isArray(wrapper.tool_results)
        ? wrapper.tool_results.flatMap((item) => {
            const parsed = record(item)
            return parsed ? [parsed as PersistedToolResult] : []
          })
        : []

  return toolResults.flatMap((toolResult) => {
    if (!evidenceRef(toolResult.tool_use_id)) return []
    const ref = chatTranscriptPageRefForToolResult(toolResult)
    return ref ? [ref] : []
  })
}

function hasServerRuntimeSource(
  message: VerifiedFactTranscriptMessage,
  persistedOrigin: 'persisted_compaction_summary' | 'persisted_tool_result',
  persistedIdentitySuffix?: string
): boolean {
  if (message.source_origin === persistedOrigin) {
    const identity = message.source_identity?.trim() ?? ''
    if (persistedOrigin === 'persisted_compaction_summary') {
      return identity.startsWith('context_block:')
    }
    return (
      identity.startsWith('agent_session_step:') &&
      (!persistedIdentitySuffix || identity.endsWith(persistedIdentitySuffix))
    )
  }
  return (
    message.source_origin === 'runtime_transcript' &&
    (message.source_run_ref?.trim().startsWith('agent_session_run:') ?? false)
  )
}

export function evidenceRef(toolUseId: unknown): string | null {
  if (typeof toolUseId !== 'string') return null
  const trimmed = toolUseId.trim()
  if (!trimmed) return null
  return `${EVIDENCE_REF_PREFIX}${trimmed.slice(0, MAX_REF_CHARS)}`
}

export function extractVerifiedFactsFromTranscript(
  messages: readonly VerifiedFactTranscriptMessage[]
): CanonicalAgentVerifiedFact[] {
  const facts: CanonicalAgentVerifiedFact[] = []

  for (const message of messages) {
    const content = message.content?.trim()
    if (!content) continue

    if (
      message.provenance === 'runtime_summary' &&
      isServerOwnedChatCompactionRuntimeSummary({ role: message.role ?? 'user', content }, message)
    ) {
      facts.push({ content, ref: null, trust: 'system_derived' })
      continue
    }

    if (
      message.role !== 'user' ||
      message.provenance !== 'structured_tool_result' ||
      !hasServerRuntimeSource(message, 'persisted_tool_result', ':tool_result')
    ) {
      continue
    }

    const parsed = parseTranscriptToolWrapper(content)
    if (!parsed) continue
    try {
      if (parsed.type === 'tool_result') {
        const value =
          typeof parsed.result === 'string' ? parsed.result : JSON.stringify(parsed.result, null, 2)
        const pageRef = chatTranscriptPageRefForToolResult(parsed as PersistedToolResult)
        facts.push({
          content: value,
          ref: evidenceRef(parsed.tool_use_id),
          trust: 'external_observation',
          ...(pageRef ? { delivery: { id: pageRef } } : {}),
        })
      } else if (parsed.type === 'tool_results' && Array.isArray(parsed.tool_results)) {
        for (const item of parsed.tool_results) {
          const toolResult = record(item) as PersistedToolResult | null
          if (!toolResult) continue
          const value =
            typeof toolResult.result === 'string'
              ? toolResult.result
              : JSON.stringify(toolResult.result ?? null, null, 2)
          const pageRef = chatTranscriptPageRefForToolResult(toolResult)
          facts.push({
            content: value,
            ref: evidenceRef(toolResult.tool_use_id),
            trust: 'external_observation',
            ...(pageRef ? { delivery: { id: pageRef } } : {}),
          })
        }
      }
    } catch {
      // Ignore non-tool transcript messages.
    }
  }

  return facts
}

export function verifiedFactContent(entry: string | CanonicalAgentVerifiedFact): string {
  return typeof entry === 'string' ? entry : entry.content
}

/** Request-local evidence that this fact already has a validated native result carrier. */
type NativePairedVerifiedFact = CanonicalAgentVerifiedFact & {
  paired_native_tool_use_id?: string
}

/** Projection only: retain durable facts unchanged; mark native mirrors for the context builder. */
export function projectVerifiedFactMirrors(
  facts: readonly CanonicalAgentVerifiedFactInput[], messages: readonly ChatMessage[]
): CanonicalAgentVerifiedFactInput[] {
  // Use the same validation as AIService. Invalid/missing native pairing falls back to text,
  // so it cannot authorize omission from the facts bundle. Result body shape is not identity.
  const converted = fromCanonicalAgentMessages([...messages], { toolReplayMode: 'strict_text_fallback' }).value
  const calls = new Map(converted.flatMap(message => message.role === 'assistant'
    ? (message.tool_calls ?? []).map(call => [call.provider_call_id || call.id, call.name] as const)
    : []))
  const delivered = converted.filter(message => message.role === 'tool' &&
    calls.get(message.tool_call_id) === message.tool_name)
  const pairs = new Map<string, string>()
  const factCounts = new Map<string, number>()
  for (const fact of facts) {
    if (typeof fact !== 'string' && fact.ref) factCounts.set(fact.ref, (factCounts.get(fact.ref) ?? 0) + 1)
  }
  const exactRef = (id: unknown): string | null =>
    typeof id === 'string' && id.length > 0 && id.length <= MAX_REF_CHARS && id === id.trim()
      ? evidenceRef(id) : null
  for (const native of delivered) {
    const ref = exactRef(native.tool_call_id)
    if (ref) pairs.set(ref, native.tool_call_id)
  }
  for (const message of messages) {
    if (message.role !== 'user') continue
    const wrapper = parseTranscriptToolWrapper(message.content)
    const wrappers = wrapper?.type === 'tool_result' ? [wrapper]
      : wrapper?.type === 'tool_results' && Array.isArray(wrapper.tool_results) ? wrapper.tool_results : []
    for (const candidate of wrappers) {
      const tool = record(candidate)
      if (tool?.tool !== 'workspace_read') continue
      const id = tool.tool_use_id ?? tool.tool_call_id
      const native = delivered.find(result => result.tool_call_id === id && result.tool_name === 'workspace_read')
      if (!native) continue
      let value: unknown = tool.result
      if (typeof value === 'string') {
        try { value = JSON.parse(value) } catch { continue }
      }
      const reads = record(value)?.reads
      if (!Array.isArray(reads)) continue
      // Only the server-owned workspace batch boundary carries child IDs. Never inspect
      // arbitrary source records or infer a match from source content or JSON equality.
      for (const [index, entry] of reads.entries()) {
        const childId = record(entry)?.read_id
        if (childId !== `${id}/read/${index}`) continue
        const ref = exactRef(childId)
        if (ref && !pairs.has(ref)) pairs.set(ref, native.tool_call_id)
      }
    }
  }
  return facts.map(fact => {
    if (typeof fact === 'string') return fact
    // Markers are request-local. Reprojection after compaction must not retain stale proof.
    const { paired_native_tool_use_id: priorPairing, ...unpaired } = fact as NativePairedVerifiedFact
    const original = priorPairing === undefined ? fact : unpaired
    if (fact.trust !== 'external_observation' || !fact.ref || factCounts.get(fact.ref) !== 1) return original
    const paired = pairs.get(fact.ref)
    return paired ? { ...original, paired_native_tool_use_id: paired } : original
  })
}
