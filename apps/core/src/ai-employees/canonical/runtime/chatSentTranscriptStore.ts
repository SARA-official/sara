import { markStepTiming, recordStepTiming } from './stepTimings'
import { createHash, type Hash } from 'node:crypto'
import { setImmediate } from 'node:timers/promises'
import { sql, type Kysely } from 'kysely'
import type { Database } from '../../../config/database'
import { CHAT_TRANSCRIPT_DELTA_SCHEMA, decodeTranscript, encodeTranscript, freezeMaterializedTranscript,
  transcriptFieldBytes, transcriptHash } from './chatSentTranscriptCodec'

type Db = Kysely<Database>
type Scope = { tenantId: string; sessionId: string }
type VersionScope = Scope & { threadId: string; actorUserId: string | null }
type Transcript = Record<string, any>
type Checkpoint = { id: string; metadata: unknown }
type Descriptor = { id: string; generation: number; content_proof: string | null }
export type ChatSentTranscriptWriteAnchor = Descriptor & { metadata: Transcript;
  fieldBytes?: ReturnType<typeof transcriptFieldBytes>; messagesPrefixHash?: Hash }
const MAX_TRANSCRIPT_CHAIN_ROWS = 32
const CACHE_ENTRIES = 64
const CACHE_BYTES = 64 * 1024 * 1024
const materializations = new Map<string, { anchor: ChatSentTranscriptWriteAnchor; bytes: number }>()
let materializedBytes = 0
type ChainRow = Checkpoint & { previous_block_id: string | null; generation: number }
const record = (value: unknown): value is Transcript => value !== null && typeof value === 'object' && !Array.isArray(value)
function failure(reason: string): never { throw new Error(`CHAT_TRANSCRIPT_${reason}`) }

function cacheKey(scope: VersionScope, descriptor: Descriptor): string | undefined {
  if (!descriptor.content_proof || !/^[a-f0-9]{64}$/.test(descriptor.content_proof)) return undefined
  return JSON.stringify([scope.tenantId, scope.sessionId, scope.threadId, scope.actorUserId,
    descriptor.id, descriptor.generation, descriptor.content_proof])
}

function isBound(scope: VersionScope, metadata: Transcript): boolean {
  return metadata.thread_id === scope.threadId && metadata.actor_user_id === scope.actorUserId
}

function rememberMaterialization(scope: VersionScope, anchor: ChatSentTranscriptWriteAnchor): ChatSentTranscriptWriteAnchor {
  const key = cacheKey(scope, anchor)
  if (!key || !isBound(scope, anchor.metadata)) return anchor
  const fieldBytes = anchor.fieldBytes ?? transcriptFieldBytes(anchor.metadata)
  // Charge the logical JSON and its retained canonical serialization to the same cache.
  const bytes = 4 * [...fieldBytes.values()].reduce((total, value) => total + value.text.length, 0)
  if (bytes > CACHE_BYTES) return anchor
  const existing = materializations.get(key)
  if (existing) {
    materializations.delete(key)
    materializedBytes -= existing.bytes
  }
  while (materializations.size >= CACHE_ENTRIES || materializedBytes + bytes > CACHE_BYTES) {
    const oldest = materializations.keys().next().value!
    materializedBytes -= materializations.get(oldest)!.bytes
    materializations.delete(oldest)
  }
  const messages = Array.isArray(anchor.metadata.messages) ? fieldBytes.get('messages') : undefined
  const messagesPrefixHash = anchor.messagesPrefixHash ??
    (messages && createHash('sha256').update(messages.text.slice(0, -1)))
  const cached = { ...anchor, fieldBytes, messagesPrefixHash }
  materializations.set(key, { anchor: cached, bytes })
  materializedBytes += bytes
  return cached
}

/** Callers select the descriptor with live RLS and revalidate the current sources and
 * identity before using these immutable bytes. The cache conveys no admission decision. */
export async function loadChatSentTranscriptVersion(db: Db, scope: VersionScope,
  descriptor: Descriptor): Promise<ChatSentTranscriptWriteAnchor | undefined> {
  const key = cacheKey(scope, descriptor)
  const cached = key ? materializations.get(key) : undefined
  recordStepTiming('turn.transcript.checkpoint_cache_hit', Number(Boolean(cached)))
  recordStepTiming('turn.transcript.checkpoint_content_rows_read', 0)
  recordStepTiming('turn.transcript.checkpoint_content_bytes_read', 0)
  recordStepTiming('turn.transcript.checkpoint_part_rows_read', 0)
  recordStepTiming('turn.transcript.checkpoint_part_bytes_read', 0)
  if (key && cached) {
    materializations.delete(key)
    materializations.set(key, cached)
    return cached.anchor
  }
  const selected = await db.selectFrom('agent_session_context_block').select(['id', 'generation', 'metadata', 'previous_block_id'])
    .where('id', '=', descriptor.id).where('tenant_id', '=', scope.tenantId)
    .where('session_id', '=', scope.sessionId).where('block_type', '=', 'chat_sent_transcript')
    .where('generation', '=', descriptor.generation).executeTakeFirst()
  if (!selected || (record(selected.metadata) ? selected.metadata.transcript_storage?.metadata_sha256 ?? null : null)
      !== descriptor.content_proof) failure('DESCRIPTOR_CHANGED')
  const metadata = freezeMaterializedTranscript(await materializeChatSentTranscript(db, scope, selected, selected))
  const storedParts = record(selected.metadata) ? selected.metadata.transcript_storage?.shared_parts : undefined
  return rememberMaterialization(scope, { ...descriptor, metadata, fieldBytes: transcriptFieldBytes(metadata, storedParts) })
}

export async function readChatTranscriptParts(db: Db, tenantId: string, hashes: readonly string[], measure = false): Promise<Map<string, unknown>> {
  if (!hashes.length) return new Map()
  const rows = await db.selectFrom('chat_transcript_part').select(['sha256', 'body_text'])
    .where('tenant_id', '=', tenantId).where('sha256', 'in', [...new Set(hashes)]).execute()
  if (measure) {
    recordStepTiming('turn.transcript.checkpoint_part_rows_read', rows.length)
    recordStepTiming('turn.transcript.checkpoint_part_bytes_read',
      rows.reduce((total, row) => total + Buffer.byteLength(row.body_text), 0))
  }
  const parts = new Map<string, unknown>()
  for (const row of rows) {
    if (createHash('sha256').update(row.body_text).digest('hex') !== row.sha256) failure('PART_HASH_MISMATCH')
    parts.set(row.sha256, JSON.parse(row.body_text))
  }
  if (hashes.some(hash => !parts.has(hash))) failure('PART_UNAVAILABLE')
  return parts
}

/** Narrow projection of the SAME shared-part representation for the legacy owner-pin reader.
 * Its existing source-turn/earliest-pin checks remain with that caller; no messages are expanded. */
export async function materializeChatTranscriptOwners(db: Db, tenantId: string, metadata: readonly unknown[]): Promise<unknown[]> {
  const hashes = metadata.flatMap(value => {
    if (!record(value) || !value.transcript_storage) return []
    const storage = value.transcript_storage
    if (storage.schema !== CHAT_TRANSCRIPT_DELTA_SCHEMA || !record(storage.shared_parts) ||
        typeof storage.shared_parts.owner_prefix !== 'string') failure('OWNER_PART_UNAVAILABLE')
    return [storage.shared_parts.owner_prefix as string]
  })
  const parts = await readChatTranscriptParts(db, tenantId, hashes)
  return metadata.map(value => {
    if (!record(value) || !value.transcript_storage) return value
    const owner = parts.get(value.transcript_storage.shared_parts.owner_prefix)
    if (typeof owner !== 'string') failure('OWNER_PART_INVALID')
    return { ...value, owner_prefix: owner }
  })
}

/** One full logical reader for checkpoint, replay, memory pass and recovery. Old full rows
 * pass through unchanged. Every predecessor is tenant/session/type scoped under the app role.
 * Callers keep all live checks. The already selected row avoids loading its content twice. */
export async function materializeChatSentTranscript(db: Db, scope: Scope, checkpoint: Checkpoint, selected?: ChainRow): Promise<Transcript> {
  if (!record(checkpoint.metadata)) return failure('METADATA_INVALID')
  if (!checkpoint.metadata.transcript_storage) {
    if (selected) {
      recordStepTiming('turn.transcript.checkpoint_content_rows_read', 1)
      recordStepTiming('turn.transcript.checkpoint_content_bytes_read', Buffer.byteLength(JSON.stringify(checkpoint.metadata)))
    }
    return checkpoint.metadata
  }
  const headId = selected ? selected.previous_block_id : checkpoint.id
  const result = headId ? await sql<ChainRow>`
    WITH RECURSIVE chain AS (
      SELECT b.id, b.previous_block_id, b.generation, b.metadata, ARRAY[b.id] AS path
      FROM (
        SELECT id, previous_block_id, generation, metadata
        FROM agent_session_context_block b
        WHERE b.id = ${headId}::uuid AND b.tenant_id = ${scope.tenantId}::uuid
          AND b.session_id = ${scope.sessionId}::uuid AND b.block_type = 'chat_sent_transcript'
        UNION ALL
        SELECT id, previous_block_id, generation, metadata
        FROM agent_session_context_block_archive b
        WHERE b.id = ${headId}::uuid AND b.tenant_id = ${scope.tenantId}::uuid
          AND b.session_id = ${scope.sessionId}::uuid AND b.block_type = 'chat_sent_transcript'
      ) b
      UNION ALL
      SELECT b.id, b.previous_block_id, b.generation, b.metadata, chain.path || b.id
      FROM agent_session_context_block b INNER JOIN chain ON b.id = chain.previous_block_id
      WHERE b.tenant_id = ${scope.tenantId}::uuid AND b.session_id = ${scope.sessionId}::uuid
        AND b.block_type = 'chat_sent_transcript' AND NOT b.id = ANY(chain.path)
    ) SELECT id, previous_block_id, generation, metadata FROM chain
  `.execute(db) : undefined
  const byId = new Map(result?.rows.map(row => [row.id, row]))
  if (selected) byId.set(selected.id, selected)
  const ordered: ChainRow[] = [], seen = new Set<string>(), hashes: string[] = []
  let id: string | null = checkpoint.id
  while (id) {
    if (seen.has(id)) failure('PREDECESSOR_CYCLE')
    seen.add(id)
    const row = byId.get(id)
    if (!row || !record(row.metadata)) failure('PREDECESSOR_UNAVAILABLE')
    ordered.push(row)
    const storage = row.metadata.transcript_storage
    if (!storage) {
      if (row.previous_block_id) failure('LEGACY_PREDECESSOR_INVALID')
      break
    }
    if (storage.schema !== CHAT_TRANSCRIPT_DELTA_SCHEMA ||
        storage.previous_block_id !== row.previous_block_id || !record(storage.shared_parts)) failure('PREDECESSOR_INVALID')
    for (const hash of Object.values(storage.shared_parts)) {
      if (typeof hash !== 'string' || !/^[a-f0-9]{64}$/.test(hash)) failure('PART_REFERENCE_INVALID')
      hashes.push(hash)
    }
    id = row.previous_block_id
  }
  recordStepTiming('turn.transcript.materialized_chain_rows', ordered.length)
  if (selected) {
    recordStepTiming('turn.transcript.checkpoint_content_rows_read', ordered.length)
    recordStepTiming('turn.transcript.checkpoint_content_bytes_read',
      ordered.reduce((total, row) => total + Buffer.byteLength(JSON.stringify(row.metadata)), 0))
  }
  const parts = await readChatTranscriptParts(db, scope.tenantId, hashes, Boolean(selected))
  let logical: Transcript | undefined
  let previousHash: string | undefined
  const chronological = ordered.reverse()
  for (const [index, row] of chronological.entries()) {
    const stored = row.metadata as Transcript, storage = stored.transcript_storage
    if (storage?.previous_block_id && storage.previous_sha256 !== previousHash) failure('PREDECESSOR_HASH_MISMATCH')
    // Intermediate deltas are folded structurally. Each edge is hash-linked, and the final
    // decode verifies the complete logical object/messages. Rehashing/copying a full transcript
    // at EVERY hop would recreate quadratic replay CPU despite compact on-disk storage.
    logical = decodeTranscript(stored, logical, parts, { intermediate: index < chronological.length - 1 })
    previousHash = storage ? storage.metadata_sha256 : transcriptHash(logical)
  }
  return logical ?? failure('CHECKPOINT_UNAVAILABLE')
}

type Write = { id: string; tenant_id: string; session_id: string; block_type: 'chat_sent_transcript';
  generation: number; content: string; metadata: Transcript; created_at: Date; immutableSnapshot?: true; allowAppend?: boolean }

/** Only a durably confirmed, matching version can become the next delta baseline. */
export function createChatSentTranscriptWriter(db: Db, scope: Scope | VersionScope,
  initialAnchor?: ChatSentTranscriptWriteAnchor | null) {
  let anchor: ChatSentTranscriptWriteAnchor | undefined
  let checkedGeneration: number | undefined
  let depth = 0
  let pending: Promise<unknown> = Promise.resolve()
  const writeCheckpoint = (row: Write): Promise<string> => {
    const write = pending.then(async () => {
      // Let MAIN enter the dispatch path before doing synchronous encoding work.
      await setImmediate()
      if (row.tenant_id !== scope.tenantId || row.session_id !== scope.sessionId) failure('WRITE_SCOPE_INVALID')
      if ('threadId' in scope && !isBound(scope, row.metadata)) failure('WRITE_IDENTITY_INVALID')
      if (checkedGeneration !== row.generation) {
        const prior = await db.selectFrom('agent_session_context_block')
          .select(['id', sql<string | null>`metadata->'transcript_storage'->>'depth'`.as('depth'),
            sql<string | null>`metadata->'transcript_storage'->>'metadata_sha256'`.as('content_proof')])
          .where('tenant_id', '=', scope.tenantId).where('session_id', '=', scope.sessionId)
          .where('block_type', '=', 'chat_sent_transcript').where('generation', '=', row.generation)
          .orderBy('created_at', 'desc').orderBy('id', 'desc').limit(1).executeTakeFirst()
        const priorDepth = prior?.depth ? Number(prior.depth) : 0
        depth = Number.isSafeInteger(priorDepth) && priorDepth >= 1 && priorDepth <= MAX_TRANSCRIPT_CHAIN_ROWS ? priorDepth : 0
        anchor = prior && initialAnchor?.id === prior.id && initialAnchor.generation === row.generation &&
          initialAnchor.content_proof === prior.content_proof ? initialAnchor : undefined
        checkedGeneration = row.generation
      }
      const base = anchor && { ...anchor, contentProof: anchor.content_proof ?? transcriptHash(anchor.metadata),
        fieldBytes: anchor.fieldBytes ?? transcriptFieldBytes(anchor.metadata) }
      const retainsPrefix = (key: string) => {
        const previous = base?.metadata[key], current = row.metadata[key]
        return Array.isArray(previous) && Array.isArray(current) && previous.length <= current.length &&
          previous.every((item, index) => item === current[index])
      }
      const parent = row.immutableSnapshot && row.allowAppend && depth > 0 && depth < MAX_TRANSCRIPT_CHAIN_ROWS &&
        retainsPrefix('messages') && retainsPrefix('message_metadata') ? base : undefined
      const nextDepth = parent ? depth + 1 : 1
      recordStepTiming('turn.transcript.writer_anchor_reused', Number(Boolean(parent)))
      const encoded = encodeTranscript(row.metadata, parent, {
        immutable: row.immutableSnapshot, reuse: base,
      })
      const hash = encoded.metadata.transcript_storage.metadata_sha256 as string
      if (base?.contentProof === hash) {
        recordStepTiming('turn.transcript.checkpoint_identical_reused', 1)
        recordStepTiming('turn.transcript.checkpoint_rows_written', 0)
        recordStepTiming('turn.transcript.checkpoint_json_bytes_written', 0)
        markStepTiming('turn.transcript.checkpoint_write_settled_offset_ms')
        return base.id
      }
      encoded.metadata.transcript_storage.depth = nextDepth
      const { immutableSnapshot: _immutableSnapshot, allowAppend: _allowAppend, ...insert } = row
      const persist = async (trx: Db) => {
        if (encoded.parts.length) await trx.insertInto('chat_transcript_part').values(encoded.parts.map(part => ({
          tenant_id: scope.tenantId, sha256: part.sha256, body_text: part.bodyText,
        }))).onConflict(conflict => conflict.columns(['tenant_id', 'sha256']).doNothing()).execute()
        await trx.insertInto('agent_session_context_block').values({ ...insert,
          previous_block_id: parent?.id ?? null, metadata: encoded.metadata }).execute()
      }
      if (db.isTransaction) await persist(db)
      else await db.transaction().execute(persist)
      anchor = { id: row.id, generation: row.generation, content_proof: hash,
        metadata: row.metadata, fieldBytes: encoded.fieldBytes, messagesPrefixHash: encoded.messagesPrefixHash }
      if (!db.isTransaction && row.immutableSnapshot && 'threadId' in scope) rememberMaterialization(scope, anchor)
      depth = nextDepth
      recordStepTiming('turn.transcript.written_chain_rows', nextDepth)
      recordStepTiming('turn.transcript.checkpoint_rows_written', 1)
      recordStepTiming('turn.transcript.checkpoint_part_rows_submitted', encoded.parts.length)
      recordStepTiming('turn.transcript.checkpoint_old_messages_reencoded', parent ? 0 : (base?.metadata.messages?.length ?? 0))
      recordStepTiming('turn.transcript.checkpoint_new_message_rows', (row.metadata.messages?.length ?? 0) -
        (parent?.metadata.messages?.length ?? 0))
      recordStepTiming('turn.transcript.checkpoint_json_bytes_written', Buffer.byteLength(JSON.stringify(encoded.metadata)) +
        encoded.parts.reduce((bytes, part) => bytes + Buffer.byteLength(part.bodyText), 0))
      markStepTiming('turn.transcript.checkpoint_write_settled_offset_ms')
      return row.id
    })
    pending = write.catch(() => undefined)
    return write
  }
  return writeCheckpoint
}
