import type { ChatMessage } from '../../../ai-runtime/messages/chatTurnTypes'
import { chatToolCompactionPlaceholder, type ChatToolCompactionSourceMetadata } from './chatToolCompactionPlaceholder'

interface WireMetadata {
  provenance?: string
  source_identity?: string | null
  source_run_ref?: string | null
  source_turn_ref?: string | null
}
type RecordValue = Record<string, unknown>
type MetadataFor = (message: ChatMessage) => WireMetadata | undefined
interface Leaf {
  message: ChatMessage
  index: number
  value: RecordValue
  metadata: ChatToolCompactionSourceMetadata
  step: string
}

function record(value: unknown): RecordValue | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as RecordValue : null
}
function parse(value: unknown): RecordValue | null {
  if (typeof value !== 'string') return record(value)
  try { return record(JSON.parse(value)) } catch { return null }
}
function canonicalEnvelope(content: string): RecordValue | null {
  const parsed = parse(content)
  const compact = content.replace(/("(?:\\.|[^"\\])*")|\s+/gu, (_whole, quoted: string | undefined) => quoted ?? '')
  return parsed && JSON.stringify(parsed) === compact ? parsed : null
}
function toolLeaves(envelope: RecordValue | null, kind: 'call' | 'result'): RecordValue[] {
  if (envelope?.type === `tool_${kind}`) return [envelope]
  const values = envelope?.type === `tool_${kind}s` ? envelope[`tool_${kind}s`] : null
  return Array.isArray(values) && values.length > 0 && values.every(value => record(value)) ? values as RecordValue[] : []
}
function trustedStep(message: ChatMessage, metadata: WireMetadata | undefined, kind: 'call' | 'result'): string | null {
  if (message.role !== (kind === 'call' ? 'assistant' : 'user') ||
      metadata?.provenance !== `structured_tool_${kind}` || !metadata.source_run_ref?.startsWith('agent_session_run:')) return null
  const match = /^agent_session_step:([^:]+):tool_(call|result)$/u.exec(metadata.source_identity ?? '')
  return match?.[2] === kind ? `agent_session_step:${match[1]}` : null
}
function errorCode(result: RecordValue): string | null {
  const receipt = parse(result.result)
  if (typeof receipt?.error_code === 'string' && receipt.error_code.length) return receipt.error_code
  const error = record(receipt?.error)
  return typeof error?.code === 'string' && error.code.length ? error.code : null
}
function successful(result: RecordValue): boolean {
  const receipt = parse(result.result)
  return result.status === 'success' && !errorCode(result) && receipt?.status !== 'error' && receipt?.ok !== false
}
function createdReference(tool: unknown, result: RecordValue): RecordValue | null {
  const receipt = parse(result.result)
  if (!successful(result) || !receipt) return null
  if (tool === 'chat_message_create') {
    const saved = record(receipt.message)
    const id = saved?.id ?? receipt.message_id
    if (typeof id !== 'string' || !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/iu.test(id) ||
        saved?.id !== undefined && receipt.message_id !== undefined && saved.id !== receipt.message_id) return null
    return { object_ref: `chat_message:${id}` }
  }
  if (tool === 'artifact_create' && receipt.schema === 'sara.artifact-receipt.v1') {
    const saved = record(receipt.receipt)
    const part = record(receipt.message_part)
    const ref = saved?.artifact_ref
    if (typeof ref !== 'string' || !/^art_[a-z0-9]+$/u.test(ref) ||
        part?.artifact_ref !== undefined && part.artifact_ref !== ref) return null
    return { object_ref: ref,
      ...(typeof saved?.revision_ref === 'string' ? { revision_ref: saved.revision_ref } : {}) }
  }
  return null
}
function pointer(leaf: Leaf, extra: RecordValue = {}): RecordValue {
  return { type: 'tool_transcript_reference', tool: leaf.value.tool, tool_use_id: leaf.value.tool_use_id,
    source_ref: leaf.metadata.source_identity, step_ref: leaf.step, run_ref: leaf.metadata.source_run_ref,
    ...(leaf.metadata.source_turn_ref ? { turn_ref: leaf.metadata.source_turn_ref } : {}),
    ...extra, instruction_authority: false, full_text_retained: true }
}

/** Cut only the provider view. Paired originals remain available through their persisted step.
 * A later trusted call proves the model consumed the old result; the last step stays verbatim. */
export function projectChatWireHistoryCuts(messages: readonly ChatMessage[], metadataFor: MetadataFor,
  originalMessages: readonly ChatMessage[] = messages): ChatMessage[] {
  const calls = new Map<string, Leaf | null>(), results = new Map<string, Leaf | null>()
  let latestCallIndex = -1
  for (let index = 0; index < originalMessages.length; index++) {
    const message = originalMessages[index]!, metadata = metadataFor(message), envelope = canonicalEnvelope(message.content)
    for (const kind of ['call', 'result'] as const) {
      const step = trustedStep(message, metadata, kind)
      if (!step || !envelope) continue
      for (const value of toolLeaves(envelope, kind)) {
        if (typeof value.tool_use_id !== 'string' || !value.tool_use_id || typeof value.tool !== 'string' || !value.tool ||
            (kind === 'call' ? !record(value.payload) : !Object.hasOwn(value, 'result') || typeof value.status !== 'string')) continue
        const map = kind === 'call' ? calls : results
        map.set(value.tool_use_id, map.has(value.tool_use_id) ? null : { message, index, value,
          metadata: metadata as ChatToolCompactionSourceMetadata, step })
        if (kind === 'call') latestCallIndex = index
      }
    }
  }
  const replacements = new Map<RecordValue, RecordValue>()
  for (const [id, call] of calls) {
    const result = results.get(id)
    if (!call || !result || call.index >= result.index || call.index >= latestCallIndex || result.index >= latestCallIndex ||
        call.step !== result.step || call.metadata.source_run_ref !== result.metadata.source_run_ref || call.value.tool !== result.value.tool) continue
    const write = call.value.tool === 'chat_message_create' || call.value.tool === 'artifact_create'
    const code = errorCode(result.value)
    if (write && code && !successful(result.value)) {
      replacements.set(call.value, { payload: pointer(call, { error_code: code, superseded: true }) })
      replacements.set(result.value, { result: pointer(result, { error_code: code, superseded: true }) })
      continue
    }
    if (!successful(result.value)) continue
    const created = write ? createdReference(call.value.tool, result.value) : null
    if (created) replacements.set(call.value, { payload: pointer(call, created) })
    // Reuse the established Lean-Wire result shape, retaining every native id/name/status.
    const source: ChatMessage = { ...result.message, content: JSON.stringify({ ...result.value, type: 'tool_result' }) }
    const projected = chatToolCompactionPlaceholder(source, result.metadata)
    if (!projected) continue
    const view = parse(projected.message.content)
    if (!view) continue
    const body = record(view.result)
    replacements.set(result.value, { result: { ...body, ...(created ?? {}) } })
  }
  return messages.map(message => {
    const metadata = metadataFor(message), envelope = canonicalEnvelope(message.content)
    if (!envelope) return { ...message }
    if (envelope.type === 'prior_write_receipt' && envelope.tool === 'chat_message_create' &&
        trustedStep(message, metadata, 'result') && typeof envelope.delivered_message_id === 'string') {
      const matching = [...calls.values()].filter((call): call is Leaf => Boolean(call &&
        replacements.get(call.value)?.payload && call.value.tool === envelope.tool &&
        call.metadata.source_run_ref === metadata?.source_run_ref && call.step === trustedStep(message, metadata, 'result') &&
        record(replacements.get(call.value)?.payload)?.object_ref === `chat_message:${envelope.delivered_message_id}`))
      if (matching.length === 1) return { ...message, content: JSON.stringify({ ...envelope,
        payload: replacements.get(matching[0]!.value)!.payload }) }
    }
    let changed = false
    const projected = { ...envelope }
    for (const kind of ['call', 'result'] as const) {
      if (!trustedStep(message, metadata, kind)) continue
      const values = toolLeaves(envelope, kind)
      const next = values.map(value => {
        // Earlier provider cuts may have cloned the wrapper; its persisted step/id still owns it.
        const original = (kind === 'call' ? calls : results).get(value.tool_use_id as string)
        const replacement = original && original.value.tool === value.tool && original.step === trustedStep(message, metadata, kind) &&
          original.metadata.source_run_ref === metadata?.source_run_ref ? replacements.get(original.value) : undefined
        if (replacement) changed = true
        return replacement ? { ...value, ...replacement } : value
      })
      if (envelope.type === `tool_${kind}` && next[0]) Object.assign(projected, next[0])
      else if (envelope.type === `tool_${kind}s`) projected[`tool_${kind}s`] = next
    }
    return { ...message, content: changed ? JSON.stringify(projected) : message.content }
  })
}
