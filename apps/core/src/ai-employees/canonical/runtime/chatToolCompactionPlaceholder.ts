import type { ChatMessage } from '../../../ai-runtime/messages/chatTurnTypes'
import type { ChatCompactionMessageProvenance } from '../sources/chat/compaction'

export interface ChatToolCompactionSourceMetadata {
  provenance: ChatCompactionMessageProvenance
  source_identity: string
  source_run_ref?: string | null
  source_turn_ref?: string | null
}

type JsonRecord = Record<string, unknown>
type ToolEnvelopeType = 'tool_call' | 'tool_calls' | 'tool_result' | 'tool_results'

const REF_KEYS = ['record_ref', 'object_ref', 'entity_id', 'id'] as const

function isRecord(value: unknown): value is JsonRecord {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** Require a JSON object whose token sequence is canonical apart from insignificant whitespace. */
function parseCanonicalEnvelope(content: string): JsonRecord | null {
  let parsed: unknown
  try { parsed = JSON.parse(content) } catch { return null }
  if (!isRecord(parsed) || typeof parsed.type !== 'string' ||
      !['tool_call', 'tool_calls', 'tool_result', 'tool_results'].includes(parsed.type)) return null
  const compact = content.replace(/("(?:\\.|[^"\\])*")|\s+/gu, (_whole, quoted: string | undefined) => quoted ?? '')
  return JSON.stringify(parsed) === compact ? parsed : null
}

/** Only explicit shallow identity fields qualify. Search result arrays are never inspected. */
function explicitObjectRef(value: unknown): string | null {
  if (!isRecord(value)) return null
  const refs = REF_KEYS.flatMap((key) => typeof value[key] === 'string' && value[key].length > 0
    ? [value[key] as string] : [])
  return refs.length === 1 ? refs[0]! : null
}

function identityPointers(metadata: ChatToolCompactionSourceMetadata) {
  const sourceIdentity = metadata.source_identity
  const match = /^agent_session_step:([^:]+):tool_(call|result)$/u.exec(sourceIdentity)
  const expectedDirection = metadata.provenance === 'structured_tool_call' ? 'call'
    : metadata.provenance === 'structured_tool_result' ? 'result' : null
  const stepRef = match && match[2] === expectedDirection ? `agent_session_step:${match[1]}` : null
  return {
    source_ref: sourceIdentity,
    step_ref: stepRef,
    run_ref: typeof metadata.source_run_ref === 'string' && metadata.source_run_ref.length ? metadata.source_run_ref : null,
    turn_ref: typeof metadata.source_turn_ref === 'string' && metadata.source_turn_ref.length ? metadata.source_turn_ref : null,
  }
}

function referenceForLeaf(leaf: JsonRecord, isCall: boolean): string | null {
  return isCall ? explicitObjectRef(leaf.payload) : explicitObjectRef(leaf.result)
}

type QueueEntry = { title: string; kind: string | null; is_task_or_decision: boolean; is_test: boolean }

/**
 * A compacted current_state queue result keeps one catalog line per entry: title, kind,
 * is_task_or_decision and test. The full result stays in canonical storage, so this only
 * replaces the pointer body of the compacted view. Older stored results carry the former
 * field name question; the same fact is read from it.
 */
function queueEntries(result: unknown): QueueEntry[] | null {
  if (!isRecord(result)) return null
  // The open_and_new reading keeps its parts in the first record; a nested result object is
  // tolerated because older stored envelopes wrapped the reader output once more.
  const frames = [result, isRecord(result.result) ? result.result : null,
    ...(Array.isArray(result.records) ? result.records.filter(isRecord) : [])]
  const part = frames.map(frame => frame && isRecord(frame.waiting_on_you) ? frame.waiting_on_you : null)
    .find((candidate): candidate is JsonRecord => candidate !== null && Array.isArray(candidate.records))
  if (!part) return null
  const entries: QueueEntry[] = []
  for (const record of part.records as unknown[]) {
    if (!isRecord(record) || typeof record.title !== 'string') return null
    entries.push({
      title: record.title,
      kind: typeof record.kind === 'string' ? record.kind : null,
      is_task_or_decision: typeof record.is_task_or_decision === 'boolean'
        ? record.is_task_or_decision : record.question === true,
      is_test: record.is_test === true,
    })
  }
  return entries.length ? entries : null
}

/**
 * Project a trusted, old structured tool transcript to pointer-only model input.
 * The caller must retain the original ChatMessage unchanged in canonical storage.
 */
export function chatToolCompactionPlaceholder(
  message: ChatMessage,
  metadata: ChatToolCompactionSourceMetadata,
): { line: string; message: ChatMessage } | null {
  if (metadata.provenance !== 'structured_tool_call' && metadata.provenance !== 'structured_tool_result') return null
  const envelope = parseCanonicalEnvelope(message.content)
  if (!envelope) return null

  const type = envelope.type as ToolEnvelopeType
  const isCall = type === 'tool_call' || type === 'tool_calls'
  if (isCall !== (metadata.provenance === 'structured_tool_call')) return null
  const isBatch = type === 'tool_calls' || type === 'tool_results'
  const key = isCall ? 'tool_calls' : 'tool_results'
  const rawLeaves = isBatch ? envelope[key] : [envelope]
  if (!Array.isArray(rawLeaves) || rawLeaves.length === 0 || rawLeaves.some((leaf) => !isRecord(leaf))) return null
  const leaves = rawLeaves as JsonRecord[]
  for (const leaf of leaves) {
    if (typeof leaf.tool_use_id !== 'string' || !leaf.tool_use_id || typeof leaf.tool !== 'string' || !leaf.tool) return null
    if (isCall ? !isRecord(leaf.payload) : !Object.hasOwn(leaf, 'result') || typeof leaf.status !== 'string') return null
  }
  const pointers = identityPointers(metadata)
  const wires = leaves.map((leaf) => {
    const queue = isCall ? null : queueEntries(leaf.result)
    return {
      tool: leaf.tool,
      tool_use_id: leaf.tool_use_id,
      ...(typeof leaf.status === 'string' ? { status: leaf.status } : {}),
      ...(referenceForLeaf(leaf, isCall) ? { object_ref: referenceForLeaf(leaf, isCall) } : {}),
      ...(queue ? { entries: queue } : {}),
      ...pointers,
    }
  })
  const line = JSON.stringify({ type: 'tool_transcript_reference', tools: wires,
    instruction_authority: false, full_text_retained: true })
  const referenceBody = (wire: typeof wires[number]) => ({
    type: 'tool_transcript_reference',
    tool: wire.tool,
    tool_use_id: wire.tool_use_id,
    ...(wire.status !== undefined ? { status: wire.status } : {}),
    ...(wire.object_ref ? { object_ref: wire.object_ref } : {}),
    ...(wire.entries ? { entries: wire.entries } : {}),
    ...pointers,
    instruction_authority: false,
    full_text_retained: true,
  })
  const projectedEnvelope: JsonRecord = { ...envelope }
  if (isBatch) {
    projectedEnvelope[key] = leaves.map((leaf, index) => ({
      ...leaf,
      ...(isCall ? { payload: referenceBody(wires[index]!) } : { result: referenceBody(wires[index]!) }),
    }))
  } else {
    projectedEnvelope[isCall ? 'payload' : 'result'] = referenceBody(wires[0]!)
  }
  return { line, message: { ...message, content: JSON.stringify(projectedEnvelope) } }
}
