import { createHash } from 'node:crypto'
import type { ChatMessage } from '../../../ai-runtime/messages/chatTurnTypes'
import { canonicalJson } from '../../../toolbroker/capabilities/CapabilityGraphContracts'
import { parseExactJson, projectChatToolReceiptForModel } from './chatToolReceiptModelView'
import { projectSavedMailDraftModelView } from './mailDraftModelView'

export const CHAT_WIRE_CUT_REVISION = '10.57-cuts-1-5-s30-s41-s42-10.93-s23-5.73-s2' as const

const LEGACY_CHAT_HEADER_PREFIXES = [
  '[SARA REPLY · ',
  '[HISTORICAL MESSAGE METADATA · sent_at: ',
  '[HISTORICAL MESSAGE METADATA: sent_at: ',
  '[HISTORICAL MESSAGE METADATA: ',
]
const LEGACY_CHAT_HEADER_DATE_LINE = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}(?::\d{2})? GMT(?:[+−-]\d{2}:\d{2})? [^\]\r\n]+\](?:\r?\n|$)/u

// null means the first line can still turn into a legacy header as more bytes arrive.
export function leadingLegacySaraReplyHeaderLength(text: string, complete = true): number | null {
  const prefix = LEGACY_CHAT_HEADER_PREFIXES.find(candidate => text.startsWith(candidate))
  if (!prefix) {
    return !complete && LEGACY_CHAT_HEADER_PREFIXES.some(candidate => candidate.startsWith(text)) ? null : 0
  }
  const dateLine = text.slice(prefix.length)
  const match = LEGACY_CHAT_HEADER_DATE_LINE.exec(dateLine)
  if (match) {
    if (!complete && !match[0].endsWith('\n')) return null
    return prefix.length + match[0].length
  }
  if (!complete && !dateLine.includes('\n')) {
    const closing = dateLine.indexOf(']')
    if (closing < 0 || (closing === dateLine.length - 2 && dateLine.endsWith('\r') &&
        LEGACY_CHAT_HEADER_DATE_LINE.test(dateLine.slice(0, -1)))) return null
  }
  return 0
}

export function stripLeadingLegacySaraReplyHeader(text: string): string {
  return text.slice(leadingLegacySaraReplyHeaderLength(text) ?? 0)
}

// The one historical metadata line reuses the same prefixes and date form as the leading head.
const HISTORICAL_METADATA_PREFIXES = LEGACY_CHAT_HEADER_PREFIXES
  .filter(candidate => candidate.startsWith('[HISTORICAL MESSAGE METADATA'))

function insideCodeOrQuote(text: string, lineStart: number): boolean {
  const before = text.slice(0, lineStart)
  if ((before.match(/```/gu) ?? []).length % 2 === 1) return true
  return (before.match(/`/gu) ?? []).length % 2 === 1
}

// A whole last line in the exact historical metadata form, including its closing bracket.
function historicalMetadataLineLength(line: string): number {
  const prefix = HISTORICAL_METADATA_PREFIXES.find(candidate => line.startsWith(candidate))
  if (!prefix) return 0
  const tail = line.slice(prefix.length)
  const match = LEGACY_CHAT_HEADER_DATE_LINE.exec(tail)
  return match && match[0].length === tail.length ? line.length : 0
}

// The last line can still finish into the metadata line while no closing bracket arrived.
function metadataLineStillPossible(line: string): boolean {
  const prefix = HISTORICAL_METADATA_PREFIXES.find(candidate => line.startsWith(candidate))
  if (!prefix) return HISTORICAL_METADATA_PREFIXES.some(candidate => candidate.startsWith(line))
  const tail = line.slice(prefix.length)
  return !tail.includes(']') && !tail.includes('\r')
}

/** Length of the trailing last line that is, or can still become, the one historical metadata
 * line and therefore must not be released yet. Quotes, backticks and every other line stay. */
export function trailingHistoricalMetadataHoldLength(text: string, complete = true): number {
  if (!text) return 0
  const lineStart = text.lastIndexOf('\n') + 1
  if (lineStart === text.length) return 0
  const line = text.slice(lineStart)
  if (line.trimStart().startsWith('>') || insideCodeOrQuote(text, lineStart)) return 0
  if (historicalMetadataLineLength(line) > 0) return text.length - lineStart
  if (complete || !metadataLineStillPossible(line)) return 0
  return text.length - lineStart
}

/** Removes only a last line in the exact historical metadata form, together with the whitespace
 * before it. A quoted, backticked or fenced line and everything else remain unchanged. */
export function stripTrailingHistoricalMetadataLine(text: string): string {
  const trimmed = text.replace(/\s+$/u, '')
  const length = trailingHistoricalMetadataHoldLength(trimmed, true)
  return length > 0 ? trimmed.slice(0, trimmed.length - length).replace(/\s+$/u, '') : text
}

interface WireMetadata {
  provenance?: string
  source_identity?: string | null
  source_origin?: string | null
  source_run_ref?: string | null
}
type RecordValue = Record<string, unknown>
type MetadataFor = (message: ChatMessage) => WireMetadata | undefined

function record(value: unknown): RecordValue | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as RecordValue : null
}
function parse(value: unknown): RecordValue | null {
  if (typeof value !== 'string') return record(value)
  try { return record(JSON.parse(value)) } catch { return null }
}
function leaves(envelope: RecordValue | null, kind: 'call' | 'result'): RecordValue[] {
  if (envelope?.type === `tool_${kind}`) return [envelope]
  const values = envelope?.type === `tool_${kind}s` ? envelope[`tool_${kind}s`] : null
  return Array.isArray(values) && values.every(value => record(value)) ? values as RecordValue[] : []
}
function exact(left: unknown, right: unknown): boolean {
  return left !== undefined && right !== undefined && JSON.stringify(left) === JSON.stringify(right)
}
function trusted(message: ChatMessage, metadata: WireMetadata | undefined, kind: 'call' | 'result'): boolean {
  return message.role === (kind === 'call' ? 'assistant' : 'user') &&
    metadata?.provenance === `structured_tool_${kind}` && Boolean(metadata.source_identity ||
      metadata.source_origin === 'runtime_transcript' &&
      typeof metadata.source_run_ref === 'string' && metadata.source_run_ref.startsWith('agent_session_run:') &&
      metadata.source_run_ref.length > 'agent_session_run:'.length)
}
function pointer(metadata: WireMetadata, field: string, value: unknown): RecordValue {
  return { type: 'wire_field_reference', source_ref: metadata.source_identity, field,
    content_hash: createHash('sha256').update(JSON.stringify(value)).digest('hex'),
    full_text_retained: true }
}

/** Exact mechanical deduplication of the provider view only. Canonical messages and receipts
 * remain unchanged. Every replacement identifies its retained source/field, never an invented fact.
 * Original evidence can establish pairs already collapsed by an earlier provider projection; it
 * is never itself transformed. Saved-message pointers do not depend on mutable call arguments. */
export function projectChatWireCuts(messages: readonly ChatMessage[], metadataFor: MetadataFor,
  evidence: readonly ChatMessage[] = messages): ChatMessage[] {
  const calls = new Map<string, { leaf: RecordValue; metadata: WireMetadata } | null>()
  const resultCounts = new Map<string, number>()
  for (const message of evidence) {
    const metadata = metadataFor(message)
    const envelope = parse(message.content)
    if (trusted(message, metadata, 'call')) for (const leaf of leaves(envelope, 'call')) {
      if (typeof leaf.tool_use_id !== 'string' || typeof leaf.tool !== 'string' || !record(leaf.payload)) continue
      calls.set(leaf.tool_use_id, calls.has(leaf.tool_use_id) ? null : { leaf, metadata: metadata! })
    }
    if (trusted(message, metadata, 'result')) for (const leaf of leaves(envelope, 'result')) {
      if (typeof leaf.tool_use_id === 'string') resultCounts.set(leaf.tool_use_id, (resultCounts.get(leaf.tool_use_id) ?? 0) + 1)
    }
  }
  const pairedCall = (leaf: RecordValue, metadata: WireMetadata) => {
    if (typeof leaf.tool_use_id !== 'string' || typeof leaf.status !== 'string' ||
        !Object.hasOwn(leaf, 'result') || resultCounts.get(leaf.tool_use_id) !== 1) return null
    const call = calls.get(leaf.tool_use_id)
    return call && call.leaf.tool === leaf.tool && call.metadata.source_run_ref === metadata.source_run_ref ? call : null
  }
  const details = new Map<string, { value: string; ref: RecordValue } | null>()
  for (const message of evidence) {
    const metadata = metadataFor(message)
    if (!trusted(message, metadata, 'result') || !metadata?.source_identity) continue
    for (const leaf of leaves(parse(message.content), 'result')) {
      if (leaf.tool !== 'chat_message_create' || leaf.status !== 'success') continue
      const call = pairedCall(leaf, metadata!)
      const receipt = parse(leaf.result)
      if (!receipt || receipt.status === 'error' || typeof receipt.error_code === 'string') continue
      const saved = record(receipt.message)
      const id = saved?.id ?? receipt?.message_id
      const payload = record(call?.leaf.payload)
      const params = record(saved?.message_params)
      const value = payload?.details ?? params?.details
      if (!call?.metadata.source_identity || typeof id !== 'string' || !id || typeof value !== 'string' || !value.trim()) continue
      if (params?.details !== undefined && params.details !== value) continue
      const key = `chat_message:${id}`
      details.set(key, details.has(key) ? null : {
        value, ref: pointer({ source_identity: key }, 'message_params.details', value),
      })
    }
  }
  const seen = new Map<string, RecordValue>()
  function deduplicate(kind: string, value: unknown, metadata: WireMetadata, field: string): unknown {
    const serialized = JSON.stringify(value)
    if (serialized === undefined) return value
    const key = `${kind}:${serialized}`
    const prior = seen.get(key)
    if (prior) return { ...prior }
    seen.set(key, pointer(metadata, field, value))
    return value
  }
  return messages.map(message => {
    const metadata = metadataFor(message)
    if (!metadata) return { ...message }
    const original = parse(message.content)
    if (trusted(message, metadata, 'result') && original) {
      const envelope = structuredClone(original)
      for (const [index, leaf] of leaves(envelope, 'result').entries()) {
        const call = pairedCall(leaf, metadata)
        if (call && exact(leaf.payload, call.leaf.payload)) {
          delete leaf.payload
          leaf.payload_delivery = 'identical_to_preceding_tool_call.payload'
        }
        if (metadata.source_identity && Object.hasOwn(leaf, 'read_coverage')) {
          leaf.read_coverage = deduplicate('read_coverage', leaf.read_coverage, metadata,
            envelope.type === 'tool_result' ? 'read_coverage' : `tool_results.${index}.read_coverage`)
        }
      }
      return { ...message, content: JSON.stringify(envelope) }
    }
    if (!metadata.source_identity) return { ...message }
    const runtime = ['runtime_context', 'runtime_diagnostic'].includes(metadata.provenance ?? '')
    if (runtime && original?.type === 'previous_reply_metadata' && original.source_role === 'assistant' &&
        metadata.source_origin === 'persisted_chat_message') {
      const existing = details.get(metadata.source_identity)
      if (existing && original.details === existing.value) return { ...message,
        content: JSON.stringify({ ...original, details: existing.ref }) }
    }
    if (!runtime) return { ...message }
    // Runtime configuration can follow the server's static diagnostic guide. Only complete
    // JSON lines in a trusted runtime carrier qualify; user/business text is never inspected.
    const lines = message.content.split('\n')
    let changed = false
    const projected = lines.map((line, index) => {
      const value = parse(line)
      if (!value || !['runtime_configuration', 'read_coverage'].includes(String(value.type))) return line
      const projectedValue = deduplicate(String(value.type), value, metadata, `line.${index}`)
      if (projectedValue === value) return line
      changed = true
      return JSON.stringify(projectedValue)
    })
    return changed ? { ...message, content: projected.join('\n') } : { ...message }
  })
}

type ResultLocation = { tool_use_id: string; read_id?: string; tool?: string; path: string }

/** Write receipts must stay readable in the next turn: they carry the status, the topic or task
 * and the outcome, and a `same_as` pointer would replace exactly that answer. */
export const WRITE_RESULT_TOOLS: readonly string[] = [
  'my_topics',
  'memory_commit',
  'note_create',
  'note_append',
  'task_create',
  'task_delegate_employee',
  'task_update',
  'task_delete',
  'task_subtask_create',
  'task_subtask_update',
  'task_subtask_complete',
  'task_comment_create',
  'task_result_create',
  'task_result_update',
  'task_result_finalize',
]
type ResultVisit = { value: unknown; complete: boolean }
type ResultViewMessage = ChatMessage & {
  __sara_server_envelope_view?: { provenance: string; view_hash: string }
}
type EditResult = (original: unknown, location: ResultLocation, stringLayers: number, visible: unknown) => unknown
type RestoreResultValue = (reference: RecordValue) => unknown

function decodeResultValue(value: unknown): unknown {
  if (typeof value !== 'string' || !/^\s*[\[{]/u.test(value)) return value
  try { return JSON.parse(value) } catch { return value }
}

function resultValueSize(serialized: string, stringLayers: number): number {
  for (let layer = 0; layer < stringLayers; layer++) serialized = JSON.stringify(serialized)
  return Buffer.byteLength(serialized, 'utf8')
}

function resultPath(path: string, key: string): string {
  return /^[A-Za-z_$][\w$]*$/u.test(key) ? `${path}.${key}` : `${path}[${JSON.stringify(key)}]`
}

function acceptedToolResult(message: ResultViewMessage): boolean {
  return message.role === 'user' && message.__sara_server_envelope_view?.provenance === 'structured_tool_result'
}

const RESULT_RECEIPT_FIELDS = /adapter_id|adapter_key|original_result_sha256|execution_provenance|step_settled/u

function projectResultReceipt(value: unknown): unknown {
  const encoded = typeof value === 'string'
  if (encoded && !RESULT_RECEIPT_FIELDS.test(value)) return value
  const receipt = record(encoded ? parseExactJson(value)?.value : value)
  if (!receipt) return value
  const projected = projectChatToolReceiptForModel(receipt)
  return projected === receipt ? value : encoded ? JSON.stringify(projected) : projected
}

function mapResultValues(message: ResultViewMessage, edit: EditResult): ChatMessage {
  const marker = /^(?:\[SYSTEM DIAGNOSTIC\]:[^]*?)?Result payload:\s*/u.exec(message.content)?.[0] ?? ''
  const envelope = parse(message.content) ?? (marker ? parse(message.content.slice(marker.length)) : null)
  if (!envelope) return message
  // A repeated value may refer only to fields that remain visible in the model's copy.
  // This includes the existing mail draft view and the final Broker receipt view.
  const egress = projectSavedMailDraftModelView(message.content)
  const visibleLeaves = leaves(egress === message.content ? envelope : parse(egress), 'result')
  let changed = false
  for (const [index, leaf] of leaves(envelope, 'result').entries()) {
    const toolUseId = leaf.tool_use_id
    if (typeof toolUseId !== 'string' || !toolUseId) continue
    const tool = typeof leaf.tool === 'string' ? leaf.tool : undefined
    const visibleResult = visibleLeaves[index]?.result
    const group = record(decodeResultValue(leaf.result))
    const reads = Array.isArray(group?.reads) ? group.reads.flatMap((value, readIndex) => {
      const read = record(value)
      const readId = read?.read_id
      return read && typeof readId === 'string' && readId && Object.hasOwn(read, 'result')
        ? [{ read, readId, readIndex }] : []
    }) : []
    if (!reads.length) {
      const value = edit(leaf.result, { tool_use_id: toolUseId, tool, path: '$' }, 0, projectResultReceipt(visibleResult))
      if (value !== leaf.result) {
        leaf.result = value
        changed = true
      }
      continue
    }
    const visibleReads = visibleResult === leaf.result ? group?.reads : record(decodeResultValue(visibleResult))?.reads
    const encoded = typeof leaf.result === 'string'
    let groupChanged = false
    for (const { read, readId, readIndex } of reads) {
      const visibleRead = Array.isArray(visibleReads) ? record(visibleReads[readIndex]) : null
      const value = edit(read.result, { tool_use_id: toolUseId, read_id: readId, tool, path: '$' }, Number(encoded),
        projectResultReceipt(visibleRead?.result))
      if (value !== read.result) {
        read.result = value
        groupChanged = true
      }
    }
    if (groupChanged) {
      leaf.result = encoded ? JSON.stringify(group) : group
      changed = true
    }
  }
  if (!changed) return message
  const content = marker + JSON.stringify(envelope)
  const receipt = message.__sara_server_envelope_view
  return { ...message, content, ...(receipt ? { __sara_server_envelope_view: {
    ...receipt, view_hash: createHash('sha256').update(content).digest('hex'),
  } } : {}) } as ResultViewMessage
}

/** Keep addresses on the provider wire and digests in the tape used for reconciliation. */
function projectResultAddressesForModel(value: unknown): unknown {
  if (typeof value === 'string') {
    if (!value.includes('wire_field_reference') || !/^\s*[\[{]/u.test(value)) return value
    const exact = parseExactJson(value)
    if (!exact) return value
    const projected = projectResultAddressesForModel(exact.value)
    return projected === exact.value ? value : JSON.stringify(projected)
  }
  if (Array.isArray(value)) {
    const entries = value.map(projectResultAddressesForModel)
    return entries.every((entry, index) => entry === value[index]) ? value : entries
  }
  const pointer = record(value)
  if (!pointer) return value
  const target = record(pointer.same_as)
  if (pointer.type === 'wire_field_reference' && pointer.full_text_retained === true &&
      Object.keys(pointer).length === 4 && typeof target?.tool_use_id === 'string' &&
      typeof target.path === 'string' && typeof pointer.content_hash === 'string' &&
      /^[a-f0-9]{64}$/u.test(pointer.content_hash)) {
    const { content_hash: _digest, ...address } = pointer
    return address
  }
  const entries = Object.entries(pointer)
  const projected = entries.map(([key, child]) => [key, projectResultAddressesForModel(child)] as const)
  return projected.every(([, child], index) => child === entries[index]![1]) ? value : Object.fromEntries(projected)
}

/** The accepted tape retains the proof-bearing carrier. Only the provider receives its display
 * view, before the existing broker issues selectable aliases from the remaining references. */
export function projectChatToolResultsForProvider(message: ChatMessage): ChatMessage {
  if (!acceptedToolResult(message)) return message
  const hasReferences = message.content.includes('wire_field_reference')
  if (!hasReferences && !RESULT_RECEIPT_FIELDS.test(message.content)) return message
  return mapResultValues(message, original => {
    const display = projectResultReceipt(original)
    return hasReferences ? projectResultAddressesForModel(display) : display
  })
}

/** Project only values in trusted tool results. The accepted seed is already server-rendered
 * and only its visible, complete values may serve as targets. Paths start at the result body
 * of the named call or read, after decoding any JSON string carriers along the path. */
export function projectRepeatedToolResultValues(
  messages: readonly ChatMessage[], seed: readonly ChatMessage[], metadataFor: MetadataFor
): ChatMessage[] {
  return projectResultValues(messages, seed, (message, frozen) => {
    const metadata = metadataFor(message)
    // Frozen messages already passed source matching. The server-only provenance survives
    // cloning/persistence of accepted messages whose original metadata was keyed by identity.
    return trusted(message, metadata, 'result') || (frozen && !metadata && acceptedToolResult(message))
  })
}

function projectResultValues(
  messages: readonly ChatMessage[], seed: readonly ChatMessage[],
  isTrustedResult: (message: ChatMessage, frozen: boolean) => boolean, restore?: RestoreResultValue
): ChatMessage[] {
  const first = new Map<string, ResultLocation>()
  const visit = (original: unknown, location: ResultLocation, frozen: boolean, stringLayers: number,
    visible: unknown, restoreReference = true): ResultVisit => {
    if (visible === undefined) return { value: original, complete: false }
    const value = decodeResultValue(original)
    const encoded = value !== original
    const layers = stringLayers + Number(encoded)
    const object = record(value)
    if (restore && restoreReference && original === visible && object?.type === 'wire_field_reference' && record(object.same_as)) {
      const restored = restore(object)
      if (restored !== undefined) {
        const materialized = encoded && typeof restored !== 'string' ? JSON.stringify(restored) : restored
        const projected = visit(materialized, location, frozen, stringLayers, materialized, false)
        const unchanged = encoded ? projected.value === original : JSON.stringify(projected.value) === JSON.stringify(original)
        return { value: unchanged ? original : projected.value, complete: projected.complete }
      }
    }
    if (object?.type === 'wire_field_reference' || object?.type === 'capacity_step_reference' ||
        object?.type === 'tool_transcript_reference') return { value: original, complete: false }
    if (!object && !Array.isArray(value) && typeof value !== 'string') return { value: original, complete: true }

    const key = canonicalJson(value)
    const visibleValue = original === visible ? value : decodeResultValue(visible)
    const visibleInFull = visibleValue === value || canonicalJson(visibleValue) === key
    const prior = visibleInFull ? first.get(key) : undefined
    const writeReceipt = (location.tool !== undefined && WRITE_RESULT_TOOLS.includes(location.tool)) ||
      !!object?.delegation_handover || location.path.includes('.delegation_handover')
    if (!frozen && prior && !writeReceipt) {
      const pointer = { type: 'wire_field_reference', same_as: prior,
        content_hash: createHash('sha256').update(key).digest('hex'), full_text_retained: true }
      const serialized = JSON.stringify(pointer)
      const stringCarrier = encoded || (location.path === '$' && typeof original === 'string')
      const pointerLayers = stringLayers + Number(stringCarrier)
      const current = stringCarrier ? (original as string) : JSON.stringify(value)
      if (resultValueSize(serialized, pointerLayers) < resultValueSize(current, pointerLayers))
        return { value: stringCarrier ? serialized : pointer, complete: false }
    }

    let changed = false
    let complete = visibleInFull
    const child = (entry: unknown, path: string, visibleEntry: unknown) => {
      const visited = visit(entry, { ...location, path }, frozen, layers, visibleEntry, restoreReference)
      changed ||= visited.value !== entry
      complete &&= visited.complete
      return visited.value
    }
    const visibleObject = record(visibleValue)
    const projected = Array.isArray(value)
      ? value.map((entry, index) => child(entry, `${location.path}[${index}]`,
        Array.isArray(visibleValue) ? visibleValue[index] : undefined))
      : object && Object.fromEntries(Object.entries(object).map(([field, entry]) =>
        [field, child(entry, resultPath(location.path, field),
          visibleObject && Object.hasOwn(visibleObject, field) ? visibleObject[field] : undefined)]))
    // A parent whose child now contains a reference is no longer a complete target.
    if (complete && !prior) {
      const { tool: _tool, ...address } = location
      first.set(key, address)
    }
    return { value: changed ? (encoded ? JSON.stringify(projected) : projected) : original, complete }
  }
  const projectMessage = (message: ChatMessage, frozen: boolean) => isTrustedResult(message, frozen)
    ? mapResultValues(message, (value, location, layers, visible) => visit(value, location, frozen, layers, visible).value)
    : message
  for (const message of seed) projectMessage(message, true)
  return messages.map(message => projectMessage(message, false))
}

function resultValueAtPath(body: unknown, path: string): unknown {
  if (!path.startsWith('$')) return undefined
  const component = /\.([A-Za-z_$][\w$]*)|\[("(?:\\.|[^"\\])*"|[0-9]+)\]/gy
  let index = 1
  let value = decodeResultValue(body)
  while (index < path.length) {
    component.lastIndex = index
    const match = component.exec(path)
    if (!match || !value || typeof value !== 'object') return undefined
    const token = match[1] ?? match[2]!
    let key = token
    if (token.startsWith('"')) {
      try { key = JSON.parse(token) } catch { return undefined }
    }
    if (!Object.hasOwn(value, key)) return undefined
    value = decodeResultValue((value as RecordValue)[key])
    index = component.lastIndex
  }
  return value
}

/** Rebase S41 references only when the capacity projection removes part of the wire.
 * The first surviving copy then owns the value and later copies can still point to it. */
export function reconcileRepeatedToolResultValues(
  before: readonly ChatMessage[], after: ChatMessage[]
): ChatMessage[] {
  if (before.every((message, index) => message === after[index])) return after
  const results = new Map<string, unknown>()
  const resultKey = (toolUseId: string, readId?: string) => JSON.stringify([toolUseId, readId])
  for (const message of before) {
    if (!acceptedToolResult(message)) continue
    mapResultValues(message, (value, location, _layers, visible) => {
      const key = resultKey(location.tool_use_id, location.read_id)
      if (!results.has(key)) results.set(key, visible)
      return value
    })
  }
  return projectResultValues(after, [], acceptedToolResult, reference => {
    const target = record(reference.same_as)
    if (typeof target?.tool_use_id !== 'string' || typeof target.path !== 'string' ||
        (target.read_id !== undefined && typeof target.read_id !== 'string') ||
        reference.full_text_retained !== true) return undefined
    const value = resultValueAtPath(results.get(resultKey(target.tool_use_id, target.read_id)), target.path)
    if (value === undefined || record(value)?.type === 'wire_field_reference') return undefined
    const hash = createHash('sha256').update(canonicalJson(value)).digest('hex')
    return hash === reference.content_hash ? value : undefined
  })
}
