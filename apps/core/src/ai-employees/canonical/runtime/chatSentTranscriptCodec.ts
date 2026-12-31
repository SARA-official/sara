import { createHash, type Hash } from 'node:crypto'
import { Buffer } from 'node:buffer'
import { recordStepTiming } from './stepTimings'

type Transcript = Record<string, any>
type ArraySegment = { from: number; length: number } | { items: unknown[] }
type ArrayPatch = { base_length: number; length: number; segments: ArraySegment[] }
export interface TranscriptPart { sha256: string; bodyText: string }
type FieldBytes = { text: string; bytes: number; sha256?: string }
type TranscriptFieldBytes = ReadonlyMap<string, FieldBytes>
type EncodingParent = { id: string; metadata: Transcript; contentProof?: string;
  fieldBytes?: TranscriptFieldBytes; messagesPrefixHash?: Hash }

export const CHAT_TRANSCRIPT_DELTA_SCHEMA = 'sara.chat-transcript-delta.v1'
const ROOT_FIELDS = new Set(['schema', 'thread_id', 'actor_user_id', 'source_message_id', 'turn_id', 'run_ids'])
const SHARED_FIELDS = new Set(['tools', 'system_prompt', 'owner_prefix'])
const HASH = /^[0-9a-f]{64}$/
const UUID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i
const own = (value: object, key: string) => Object.prototype.hasOwnProperty.call(value, key)
const record = (value: unknown): value is Record<string, any> =>
  value !== null && typeof value === 'object' && !Array.isArray(value)
const fail = (reason: string): never => { throw new Error(`CHAT_TRANSCRIPT_DELTA_${reason}`) }

/** Follow JSON's existing persistence semantics before comparing or encoding values. */
function jsonClone<T>(value: T): T {
  const text = JSON.stringify(value)
  if (text === undefined) return fail('NON_JSON_VALUE')
  return JSON.parse(text) as T
}

function freezeJSON<T>(value: T): T {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    for (const child of Object.values(value)) freezeJSON(child)
    Object.freeze(value)
  }
  return value
}

/** Snapshot an owned JSON value in the shape PostgreSQL will return. */
export function snapshotTranscriptValue<T>(value: T): T {
  return freezeJSON(postgresJsonbOrder(jsonClone(value)))
}

/** Materialized values already have the persisted shape and are owned by the reader. */
export function freezeMaterializedTranscript(value: Transcript): Transcript {
  return freezeJSON(value)
}

function ordered(value: any): any {
  if (Array.isArray(value)) return value.map(ordered)
  if (record(value)) return Object.fromEntries(Object.keys(value).sort().map(key => [key, ordered(value[key])]))
  return value
}

/** PostgreSQL JSONB serializes object keys by UTF-8 byte length, then byte order.
 * Reproduce the parsed legacy full-row shape after resolving shared parts: canonical checksum
 * ordering alone would otherwise change tools/full-metadata JSON.stringify bytes. Arrays and
 * strings are unchanged. Legacy decode below deliberately returns its original object untouched. */
export function postgresJsonbOrder<T>(value: T): T {
  if (Array.isArray(value)) return value.map(item => postgresJsonbOrder(item)) as T
  if (record(value)) {
    const keys = Object.keys(value).map(key => ({ key, bytes: Buffer.from(key, 'utf8') }))
      .sort((left, right) => left.bytes.length - right.bytes.length || Buffer.compare(left.bytes, right.bytes))
    return Object.fromEntries(keys.map(({ key }) => [key, postgresJsonbOrder(value[key])])) as T
  }
  return value
}

/** Object-key order is immaterial to JSONB; array order and all string bytes remain exact. */
export function stableTranscriptJSON(value: unknown): string {
  return JSON.stringify(ordered(jsonClone(value)))
}

export function transcriptHash(value: unknown): string {
  return createHash('sha256').update(stableTranscriptJSON(value)).digest('hex')
}

/** Search index only; a reader must still validate the selected materialized checkpoint. */
function lateFeedbackProofs(metadata: Transcript): Array<{ source_identity: string; source_run_ref: string }> {
  if (!Array.isArray(metadata.message_metadata)) return []
  return metadata.message_metadata.flatMap(value => record(value) &&
    typeof value.source_identity === 'string' && value.source_identity.startsWith('chat_feedback_late:') &&
    typeof value.source_run_ref === 'string'
    ? [{ source_identity: value.source_identity, source_run_ref: value.source_run_ref }] : [])
}

/** Reuse unchanged sequences even when earlier messages were inserted, moved or removed.
 * The position map is local to this encoding; no history is capped or cached. */
function sequencePatch(base: unknown[], current: unknown[]): ArrayPatch {
  const baseKeys = base.map(stableTranscriptJSON)
  const currentKeys = current.map(stableTranscriptJSON)
  const positions = new Map<string, number[]>()
  for (let index = 0; index < baseKeys.length; index++) {
    const key = baseKeys[index]!
    const found = positions.get(key)
    if (found) found.push(index)
    else positions.set(key, [index])
  }
  const segments: ArraySegment[] = []
  let index = 0
  while (index < current.length) {
    let from = -1, length = 0
    for (const candidate of positions.get(currentKeys[index]!) ?? []) {
      let matched = 1
      while (candidate + matched < base.length && index + matched < current.length &&
          baseKeys[candidate + matched] === currentKeys[index + matched]) matched++
      if (matched > length) { from = candidate; length = matched }
      if (length === current.length - index) break
    }
    const last = segments[segments.length - 1]
    if (length) {
      if (last && 'from' in last && last.from + last.length === from) last.length += length
      else segments.push({ from, length })
      index += length
    } else {
      if (last && 'items' in last) last.items.push(current[index])
      else segments.push({ items: [current[index]] })
      index++
    }
  }
  return { base_length: base.length, length: current.length, segments }
}

function isRetainedPrefix(base: readonly unknown[], current: readonly unknown[]): boolean {
  return base.length <= current.length && base.every((value, index) => value === current[index])
}

/** Keep the v1 byte proofs. Only newly appended JSON needs to be serialized, although
 * the previous reader still requires the checksum of the entire canonical object. */
function fieldJSON(key: string, value: unknown, previous?: EncodingParent): {
  field: FieldBytes; retained: number; suffix?: string
} {
  const priorBytes = previous?.fieldBytes?.get(key)
  const base = previous?.metadata[key]
  if (priorBytes && base === value) return { field: priorBytes, retained: priorBytes.bytes, suffix: '' }
  if (priorBytes && Array.isArray(base) && Array.isArray(value) && isRetainedPrefix(base, value)) {
    if (base.length === value.length) return { field: priorBytes, retained: priorBytes.bytes, suffix: '' }
    const tail = stableTranscriptJSON(value.slice(base.length)).slice(1, -1)
    const suffix = (base.length ? ',' : '') + tail
    return { field: { text: priorBytes.text.slice(0, -1) + suffix + ']',
      bytes: priorBytes.bytes + Buffer.byteLength(suffix) }, retained: priorBytes.bytes, suffix }
  }
  const text = stableTranscriptJSON(value)
  if (priorBytes?.text === text) return { field: priorBytes, retained: priorBytes.bytes, suffix: '' }
  return { field: { text, bytes: Buffer.byteLength(text) }, retained: 0 }
}

export function transcriptFieldBytes(metadata: Transcript, sharedProofs?: Record<string, string>): TranscriptFieldBytes {
  return new Map(Object.entries(metadata).map(([key, value]) => {
    const text = stableTranscriptJSON(value)
    return [key, { text, bytes: Buffer.byteLength(text), sha256: sharedProofs?.[key] }]
  }))
}

function hashFields(fields: TranscriptFieldBytes, retainedBytes: number): string {
  const started = performance.now()
  const hash = createHash('sha256').update('{')
  let bytes = 2
  // Preserve JSON.stringify's ordering for integer property names as well as normal keys.
  const keys = Object.keys(Object.fromEntries([...fields.keys()].sort().map(key => [key, true])))
  for (const [index, key] of keys.entries()) {
    if (index) hash.update(',')
    const label = JSON.stringify(key)
    const field = fields.get(key)!
    hash.update(label).update(':').update(field.text)
    bytes += Number(index > 0) + Buffer.byteLength(label) + 1 + field.bytes
  }
  const proof = hash.update('}').digest('hex')
  recordStepTiming('turn.transcript.v1_full_digest_ms', performance.now() - started)
  recordStepTiming('turn.transcript.v1_full_digest_old_bytes', retainedBytes)
  recordStepTiming('turn.transcript.v1_full_digest_new_bytes', bytes - retainedBytes)
  return proof
}

/** Lossless logical metadata encoding. No array, field, source or message is capped. */
export function encodeTranscript(metadata: Transcript,
  previous?: EncodingParent, options: { immutable?: boolean; reuse?: EncodingParent } = {}): {
    metadata: Transcript; parts: TranscriptPart[]; fieldBytes: TranscriptFieldBytes; messagesPrefixHash?: Hash
  } {
  if (!record(metadata) || own(metadata, 'transcript_storage')) return fail('METADATA_INVALID')
  if (previous && (!UUID.test(previous.id) || !record(previous.metadata) || own(previous.metadata, 'transcript_storage')))
    return fail('PARENT_INVALID')
  const current = options.immutable ? metadata : jsonClone(metadata)
  const prior = previous?.metadata
  const reuse = options.reuse ?? previous
  const fieldBytes = new Map<string, FieldBytes>()
  let retainedBytes = 0
  let messagesPrefixHash: Hash | undefined
  const roots: Transcript = Object.create(null)
  const values: Transcript = Object.create(null)
  const arrays: Record<string, ArrayPatch> = Object.create(null)
  const shared: Record<string, string> = Object.create(null)
  const parts = new Map<string, TranscriptPart>()
  for (const [key, value] of Object.entries(current)) {
    const { field, retained, suffix } = fieldJSON(key, value, reuse)
    retainedBytes += retained
    fieldBytes.set(key, field)
    if (key === 'messages' && Array.isArray(value)) {
      messagesPrefixHash = suffix !== undefined && reuse?.messagesPrefixHash
        ? reuse.messagesPrefixHash.copy().update(suffix)
        : createHash('sha256').update(field.text.slice(0, -1))
    }
    if (ROOT_FIELDS.has(key)) roots[key] = value
    else if (SHARED_FIELDS.has(key)) {
      const bodyText = field.text
      const sha256 = field.sha256 ?? createHash('sha256').update(bodyText).digest('hex')
      if (!field.sha256) fieldBytes.set(key, { ...field, sha256 })
      shared[key] = sha256
      if (previous?.fieldBytes?.get(key)?.text !== bodyText) parts.set(sha256, { sha256, bodyText })
    } else if (Array.isArray(value)) {
      const base = Array.isArray(prior?.[key]) ? prior[key] as unknown[] : []
      if (options.immutable && isRetainedPrefix(base, value)) {
        const segments: ArraySegment[] = []
        if (base.length) segments.push({ from: 0, length: base.length })
        if (value.length > base.length) segments.push({ items: value.slice(base.length) })
        arrays[key] = { base_length: base.length, length: value.length, segments }
      } else arrays[key] = sequencePatch(base, value)
    } else values[key] = value
  }
  const identical = reuse?.fieldBytes?.size === fieldBytes.size &&
    [...fieldBytes].every(([key, field]) => reuse?.fieldBytes?.get(key)?.text === field.text)
  const messages = fieldBytes.get('messages')
  if (identical && reuse?.contentProof) {
    recordStepTiming('turn.transcript.v1_full_digest_ms', 0)
    recordStepTiming('turn.transcript.v1_full_digest_old_bytes', 0)
    recordStepTiming('turn.transcript.v1_full_digest_new_bytes', 0)
  }
  return { metadata: { ...roots, transcript_storage: {
    schema: CHAT_TRANSCRIPT_DELTA_SCHEMA,
    previous_block_id: previous?.id ?? null,
    previous_sha256: prior ? previous?.contentProof ?? transcriptHash(prior) : null,
    metadata_sha256: identical && reuse?.contentProof ? reuse.contentProof : hashFields(fieldBytes, retainedBytes),
    messages_sha256: messagesPrefixHash ? messagesPrefixHash.copy().update(']').digest('hex')
      : messages === undefined ? null : createHash('sha256').update(messages.text).digest('hex'),
    metadata_keys: Object.keys(current), values, arrays, shared_parts: shared,
    late_feedback_proofs: lateFeedbackProofs(current),
  } }, parts: [...parts.values()], fieldBytes, messagesPrefixHash }
}

/** The storage layer resolves the declared predecessor id in the same tenant/session before
 * calling this function. The content hash then proves it supplied that exact logical base.
 * intermediate is only for the storage layer's single materialization fold: it verifies each
 * declared parent-hash edge separately, verifies shared-part bytes once, and MUST decode the
 * final target with default options. Standalone callers retain all integrity checks by default. */
export function decodeTranscript(stored: Transcript, previousMetadata: Transcript | undefined,
  parts: Map<string, unknown>, options: { intermediate?: boolean } = {}): Transcript {
  if (!record(stored)) return fail('METADATA_INVALID')
  if (!own(stored, 'transcript_storage')) return stored
  const intermediate = options.intermediate === true
  const cloneValue = (value: unknown) => intermediate ? value : jsonClone(value)
  const storage = stored.transcript_storage
  const envelopeKeys = ['schema', 'previous_block_id', 'previous_sha256', 'metadata_sha256',
    'messages_sha256', 'metadata_keys', 'values', 'arrays', 'shared_parts', 'late_feedback_proofs']
  if (!record(storage) || storage.schema !== CHAT_TRANSCRIPT_DELTA_SCHEMA ||
      Object.keys(storage).some(key => key !== 'depth' && !envelopeKeys.includes(key)) ||
      own(storage, 'depth') && (!Number.isSafeInteger(storage.depth) || storage.depth < 1 || storage.depth > 32) ||
      envelopeKeys.some(key => !own(storage, key)) || typeof storage.metadata_sha256 !== 'string' || !HASH.test(storage.metadata_sha256) ||
      storage.messages_sha256 !== null && (typeof storage.messages_sha256 !== 'string' || !HASH.test(storage.messages_sha256)) ||
      !Array.isArray(storage.metadata_keys) || storage.metadata_keys.some(key => typeof key !== 'string' || key === 'transcript_storage') ||
      new Set(storage.metadata_keys).size !== storage.metadata_keys.length ||
      !record(storage.values) || !record(storage.arrays) || !record(storage.shared_parts) ||
      !Array.isArray(storage.late_feedback_proofs) || storage.late_feedback_proofs.some(value =>
        !record(value) || Object.keys(value).length !== 2 ||
        typeof value.source_identity !== 'string' || !value.source_identity.startsWith('chat_feedback_late:') ||
        typeof value.source_run_ref !== 'string')) return fail('ENVELOPE_INVALID')
  if (Object.keys(stored).some(key => key !== 'transcript_storage' && !ROOT_FIELDS.has(key))) return fail('ROOT_INVALID')
  const parentId = storage.previous_block_id
  if (parentId === null) {
    if (storage.previous_sha256 !== null || previousMetadata !== undefined) return fail('PARENT_UNEXPECTED')
  } else {
    if (typeof parentId !== 'string' || !UUID.test(parentId) || typeof storage.previous_sha256 !== 'string' || !HASH.test(storage.previous_sha256) ||
        !record(previousMetadata) || own(previousMetadata, 'transcript_storage')) return fail('PARENT_UNAVAILABLE')
    if (!intermediate && transcriptHash(previousMetadata) !== storage.previous_sha256) return fail('PARENT_HASH_MISMATCH')
  }
  const values = new Map<string, unknown>()
  const add = (key: string, value: unknown) => {
    if (values.has(key) || !storage.metadata_keys.includes(key)) return fail('FIELD_INVALID')
    values.set(key, value)
  }
  for (const key of Object.keys(stored)) {
    if (key !== 'transcript_storage') add(key, cloneValue(stored[key]))
  }
  for (const [key, value] of Object.entries(storage.values)) {
    if (ROOT_FIELDS.has(key) || SHARED_FIELDS.has(key) || Array.isArray(value)) return fail('VALUE_INVALID')
    add(key, cloneValue(value))
  }
  for (const [key, sha256] of Object.entries(storage.shared_parts)) {
    if (!SHARED_FIELDS.has(key) || typeof sha256 !== 'string' || !HASH.test(sha256) || !parts.has(sha256))
      return fail('PART_UNAVAILABLE')
    const value = parts.get(sha256)
    if (!intermediate && transcriptHash(value) !== sha256) return fail('PART_HASH_MISMATCH')
    add(key, cloneValue(value))
  }
  for (const [key, patch] of Object.entries(storage.arrays)) {
    if (ROOT_FIELDS.has(key) || SHARED_FIELDS.has(key) || !record(patch) ||
        Object.keys(patch).some(field => !['base_length', 'length', 'segments'].includes(field)) ||
        !Number.isSafeInteger(patch.base_length) || patch.base_length < 0 ||
        !Number.isSafeInteger(patch.length) || patch.length < 0 || !Array.isArray(patch.segments)) return fail('PATCH_INVALID')
    const base = Array.isArray(previousMetadata?.[key]) ? previousMetadata[key] as unknown[] : []
    if (patch.base_length !== base.length) return fail('PATCH_BASE_LENGTH_MISMATCH')
    const result: unknown[] = []
    for (const segment of patch.segments) {
      if (!record(segment)) return fail('PATCH_SEGMENT_INVALID')
      if (own(segment, 'from')) {
        if (Object.keys(segment).length !== 2 || !own(segment, 'length') ||
            !Number.isSafeInteger(segment.from) || segment.from < 0 ||
            !Number.isSafeInteger(segment.length) || segment.length <= 0 ||
            segment.from > base.length || segment.length > base.length - segment.from ||
            segment.length > patch.length - result.length) return fail('PATCH_RANGE_INVALID')
        // Never mutate a predecessor. The final decode recursively copies/reorders the result;
        // intermediate folds can safely retain these immutable references rather than reclone it.
        for (let index = segment.from; index < segment.from + segment.length; index++) result.push(base[index])
      } else {
        if (Object.keys(segment).length !== 1 || !own(segment, 'items') ||
            !Array.isArray(segment.items) || !segment.items.length ||
            segment.items.length > patch.length - result.length) return fail('PATCH_ITEMS_INVALID')
        for (const item of segment.items) result.push(cloneValue(item))
      }
    }
    if (result.length !== patch.length) return fail('PATCH_LENGTH_MISMATCH')
    add(key, result)
  }
  if (values.size !== storage.metadata_keys.length || storage.metadata_keys.some(key => !values.has(key))) return fail('FIELD_MISSING')
  const resolved = Object.fromEntries(storage.metadata_keys.map((key: string) => [key, values.get(key)]))
  const materialized = intermediate ? resolved : postgresJsonbOrder(resolved)
  if (stableTranscriptJSON(lateFeedbackProofs(materialized)) !== stableTranscriptJSON(storage.late_feedback_proofs))
    return fail('LATE_FEEDBACK_PROOF_MISMATCH')
  if (!intermediate && transcriptHash(materialized) !== storage.metadata_sha256) return fail('METADATA_HASH_MISMATCH')
  if (!intermediate && (own(materialized, 'messages') ? transcriptHash(materialized.messages) : null) !== storage.messages_sha256)
    return fail('MESSAGES_HASH_MISMATCH')
  return materialized
}
