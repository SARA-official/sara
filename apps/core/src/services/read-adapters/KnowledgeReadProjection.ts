import { setImmediate as yieldToReader } from 'node:timers/promises'
import { createHmac, randomUUID } from 'node:crypto'
import { sql, type Kysely, type Transaction } from 'kysely'
import type { Database } from '../../config/database'
import { executeReadOnlyDatabaseTransaction } from '../../config/database-query-access'
import { bindKnowledgeScope, knowledgeRefreshClosure, readKnowledgeRevision, refreshKnowledgeBoundary,
  readReadyKnowledgeEpoch as readReady, readKnowledgeDeltaBase, writeKnowledgeBlock, writeKnowledgeDelta,
  type IndexActor, type KnowledgeRevision,
} from '../../db/repositories/knowledgeReadIndex'
import { readAtomicRepresentationCoverage, readAtomicRepresentationVectors, type AtomicRepresentationVectorRow } from '../../db/repositories/atomicUnitRetrieval'
import { AuthenticatedJsonPayloadCipher } from '../../security/AuthenticatedJsonPayloadCipher'
import { getGeneralEncryptionKeyRing } from '../../security/VersionedKeyRing'
import { TENANT_WORKSPACE_KEY } from '../atomic-units/AtomicUnitStoreDomain'
import { developmentKnowledgeClassifier, developmentKnowledgeFields, developmentMechanical } from './developmentKnowledgeRelevance'
import { words, rankTerms, displayValue } from '../chat/ChatQuestionContextPackage'
import { namesDevelopmentScope } from './developmentQueryRoute'
import { isDevelopmentOwner, KnowledgeAtomicReadGateway, unitValueText, type KnowledgeAtomicReadInput,
  type KnowledgeProjectionRow } from './KnowledgeAtomicReadGateway'

type Trx = Transaction<Database>
export type KnowledgeReadScope = IndexActor & {
  model: { provider: string; model: string; dimensions: number }
  sourceState: 'active' | 'inactive' | 'auto'
  signal?: AbortSignal
} & (
  | { mode: 'chat'; threadId: string; receiver: 'owner' | 'test' | 'planner'; question: string; referenceScope?: string }
  | { mode: 'hook'; role: string }
  | { mode: 'search'; category?: 'dev'; openWorkChatThreadId?: string }
)

function admissionInput(scope: KnowledgeReadScope): KnowledgeAtomicReadInput {
  const { tenantId, userId, signal, sourceState } = scope
  const common = { tenantId, userId, signal, sourceState }
  if (scope.mode === 'hook') return { ...common, category: 'dev', developmentRelevance: { role: scope.role, objects: [] } }
  if (scope.mode === 'chat') return { ...common, rankQuestion: true, includeVectorRanks: true,
    memoryThreadId: scope.threadId, memoryReceiver: scope.receiver, question: scope.question, referenceScope: scope.referenceScope }
  return { ...common, rankQuestion: true, category: scope.category, openWorkChatThreadId: scope.openWorkChatThreadId }
}

function developmentView(scope: KnowledgeReadScope) {
  return scope.mode === 'chat' && scope.receiver !== 'planner' && isDevelopmentOwner(admissionInput(scope))
    && (namesDevelopmentScope(scope.question) || namesDevelopmentScope(scope.referenceScope ?? ''))
}

// The thread enters the view only where it changes the admitted population:
// a planner view is scoped to its own thread, and the development package
// admits `dev.*` only in a private thread of the actor (atomicUnitKnowledge.ts
// `developmentThread`). Every other owner/test chat view is the same for all
// threads of the actor, so one ready epoch serves a new thread at once.
async function viewThread(trx: Trx, scope: KnowledgeReadScope) {
  if (scope.mode !== 'chat') return null
  if (scope.receiver === 'planner') return scope.threadId
  if (!developmentView(scope)) return null
  const { rows } = await sql<{ private: boolean }>`
    SELECT EXISTS (SELECT 1 FROM chat_threads thread WHERE thread.tenant_id=${scope.tenantId}::uuid
      AND thread.id=${scope.threadId}::uuid AND thread.owner_user_id=${scope.userId}::uuid
      AND thread.visibility='private') AS private`.execute(trx)
  return rows[0]?.private ? 'private_thread' : 'shared_thread'
}

export function viewDigest(scope: KnowledgeReadScope, revision: Pick<KnowledgeRevision, 'tenant_role' | 'format_version'>,
  thread: string | null) {
  const input = admissionInput(scope)
  if (input.category === 'dev' && !isDevelopmentOwner(input)) throw new Error('DEVELOPMENT_OWNER_REQUIRED')
  // The hook ranks word, prefix and route digests like the F-L12 winner
  // instead of lexemes and positions, so its view names a new format.
  const format = scope.mode === 'hook' ? 'knowledge_read_v1.z3' : 'knowledge_read_v1.z2'
  return createHmac('sha256', getGeneralEncryptionKeyRing().activeKey()).update(JSON.stringify([
    format, scope.tenantId, TENANT_WORKSPACE_KEY, scope.userId, revision.tenant_role,
    scope.mode, input.category, input.memoryReceiver, thread, input.openWorkChatThreadId,
    scope.mode === 'hook' ? scope.role : null, developmentView(scope), scope.sourceState,
    scope.model.provider, scope.model.model, scope.model.dimensions, revision.format_version,
  ])).digest('hex')
}

async function scopeDigest(trx: Trx, scope: KnowledgeReadScope, revision: KnowledgeRevision) {
  return viewDigest(scope, revision, await viewThread(trx, scope))
}

export async function readReadyKnowledgeEpoch(trx: Trx, scope: KnowledgeReadScope) {
  const revision = await readKnowledgeRevision(trx, scope)
  if (!revision) return
  const digest = await scopeDigest(trx, scope, revision)
  const ready = await readReady(trx, digest)
  return ready && { ...ready, digest }
}

// Keep the dictionary keyed independently from the HMAC visible in the scope setting.
export function knowledgePostingDigest(digest: string, channel: string, token: string) {
  return createHmac('sha256', getGeneralEncryptionKeyRing().activeKey())
    .update(JSON.stringify(['knowledge_posting_v1', digest, channel, token])).digest('hex')
}

function symbolContext(tenantId: string, digest: string, kind: string, symbolId: string) {
  return { tenantId, workspaceKey: TENANT_WORKSPACE_KEY, recordType: 'knowledge_read_symbol', recordId: symbolId,
    field: kind, payloadSchemaVersion: 'v1:' + digest, purpose: 'knowledge_read' }
}

export function readKnowledgeSymbol(tenantId: string, digest: string, kind: string, symbolId: string, body: Buffer) {
  const [keyVersion, nonce, tag, ciphertext] = JSON.parse(body.toString()) as [string, string, string, string]
  const bytes = Buffer.from(ciphertext, 'base64')
  return new AuthenticatedJsonPayloadCipher().decrypt({ keyVersion, nonce: Buffer.from(nonce, 'base64'),
    tag: Buffer.from(tag, 'base64'), ciphertext: bytes }, symbolContext(tenantId, digest, kind, symbolId), bytes.length)
}

const blockSize = 512
export const knowledgeFlags = { vector: 1, required: 2, notice: 4, confirmed: 8, mechanical: 16, contested: 32, inactive: 64 }
type Term = { channel: string; term_digest: string; shard: number; ds: string[]; tf: number[]; lengths: number[] }
type SymbolRow = { kind: string; tag_digest: string; symbol_id: string; token_ciphertext: string }
type Route = { symbol_id: string; stage: number; shard: number; ds: string[] }

function versionBinding({ record, candidate, sources, status }: KnowledgeProjectionRow) {
  return record.question_version ??
    [candidate.head_id, candidate.head_version, candidate.valid_from, candidate.valid_until, sources, status]
}

// One grouping per snapshot vector list; every block reads its members from it.
// One grouping per snapshot vector list; every block reads its members from it.
// A unit admitted in two versions carries its rows in both members; the append
// operation ignores the repeated (epoch, unit_id, embedding_id).
const vectorsByUnit = new WeakMap<AtomicRepresentationVectorRow[], Map<string, AtomicRepresentationVectorRow[]>>()
function groupVectors(vectors: AtomicRepresentationVectorRow[]) {
  let grouped = vectorsByUnit.get(vectors)
  if (!grouped) {
    grouped = new Map()
    for (const row of vectors) {
      const list = grouped.get(row.unit_id)
      if (list) list.push(row)
      else grouped.set(row.unit_id, [row])
    }
    vectorsByUnit.set(vectors, grouped)
  }
  return grouped
}

async function projectionBlock(scope: KnowledgeReadScope, digest: string, rows: KnowledgeProjectionRow[],
  shard: number, vectors: AtomicRepresentationVectorRow[], cipher: AuthenticatedJsonPayloadCipher) {
  const byUnit = groupVectors(vectors)
  // S39: a block carries only the vector rows of its own members (the whole
  // snapshot list in every block re-inserted rows and failed with 23505).
  const blockVectors: AtomicRepresentationVectorRow[] = []
  const terms = new Map<string, Term>()
  const symbols = new Map<string, SymbolRow>()
  const routes = new Map<string, Route>()
  const members = []
  for (const [index, { candidate: c, record: r, status, sources }] of rows.entries()) {
    // Encrypting a whole shard synchronously can starve concurrent Door reads.
    if (scope.mode === 'hook') {
      await yieldToReader()
      scope.signal?.throwIfAborted()
    }
    const d = String(shard * blockSize + index)
    const post = (channel: string, token: string, length: number, count = 1) => {
      const key = channel + ':' + token
      let term = terms.get(key)
      if (!term) {
        term = { channel, term_digest: knowledgePostingDigest(digest, channel, token), shard, ds: [], tf: [], lengths: [] }
        terms.set(key, term)
      }
      if (term.ds.at(-1) === d) term.tf[term.tf.length - 1]! += count
      else { term.ds.push(d); term.tf.push(count); term.lengths.push(length) }
    }
    const route = (kind: string, value: unknown, stage: number, lookup?: string) => {
      if (typeof value !== 'string' || !value) return
      const token = lookup === undefined ? value.normalize('NFC').replace(/^\.\//u, '') : value
      if (!token) return
      const key = JSON.stringify([kind, lookup, token])
      let symbol = symbols.get(key)
      if (!symbol) {
        const id = knowledgePostingDigest(digest, 'symbol:' + kind, key).slice(0, 32)
          .replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/u, '$1-$2-$3-$4-$5')
        const tag = lookup ?? Array.from(token.toLowerCase()).slice(0, 3).join('')
        const { keyVersion, nonce, tag: auth, ciphertext } = cipher.encrypt(token,
          symbolContext(scope.tenantId, digest, kind, id), Buffer.byteLength(JSON.stringify(token)))
        symbol = { kind, tag_digest: knowledgePostingDigest(digest, 'tag:' + kind, tag), symbol_id: id,
          token_ciphertext: Buffer.from(JSON.stringify([keyVersion, nonce, auth, ciphertext]
            .map(part => typeof part === 'string' ? part : part.toString('base64')))).toString('base64') }
        symbols.set(key, symbol)
      }
      const routeKey = stage + ':' + key
      let entry = routes.get(routeKey)
      if (!entry) {
        entry = { symbol_id: symbol.symbol_id, stage, shard, ds: [] }
        routes.set(routeKey, entry)
      }
      if (entry.ds.at(-1) !== d) entry.ds.push(d)
    }
    const version = versionBinding(rows[index]!)
    const member = { d, unit_id: c.id, version_digest: knowledgePostingDigest(digest, 'version', JSON.stringify(version)),
      head_id: c.head_id, head_version: c.head_version, observed_at: r.observed_at, flags: 0, tie: d, status,
      source_digest: knowledgePostingDigest(digest, 'source', JSON.stringify(sources)) }
    members.push(member)
    if (r.lifecycle_notice && scope.mode !== 'hook') { member.flags = knowledgeFlags.notice; continue }
    const fields = developmentKnowledgeFields(r.qualifiers ?? c.qualifiers_json)
    const confirmed = r.confirmation_state === 'user_confirmed'
    const label = String(r.label_key)
    const text = [displayValue(r.value), displayValue(r.qualifiers)].filter(Boolean).join('\n')
    const match = c.development_subject_key && scope.mode === 'hook'
      ? developmentKnowledgeClassifier('', scope.role)({ ref: r.ref, label, subjectType: c.development_subject_type!,
          subjectKey: c.development_subject_key, subjectObjectId: c.development_subject_object_id!,
          subjectRefId: c.subject_object_ref_id, qualifiers: r.qualifiers ?? c.qualifiers_json, value: r.value, score: 0, observedAt: r.observed_at })
      : undefined
    const required = typeof r.action_rank === 'number' || match?.stage === 'baseline' || match?.stage === 'binding'
    const memberVectors = byUnit.get(c.id) ?? []
    blockVectors.push(...memberVectors)
    member.flags = (memberVectors.length ? knowledgeFlags.vector : 0) | (required ? knowledgeFlags.required : 0)
      | (confirmed ? knowledgeFlags.confirmed : 0) | (r.contested ? knowledgeFlags.contested : 0)
      | (r.lifecycle_notice ? knowledgeFlags.notice : 0)
      | (rows[index]!.inactive || status === 'inactive' ? knowledgeFlags.inactive : 0)
      | (label.startsWith('dev.') && developmentMechanical(fields, scope.mode === 'hook' ? unitValueText(r.value) : text) ? knowledgeFlags.mechanical : 0)
    const stage = required || (fields.author_kind === 'owner' && label === 'dev.decision') ? 0 : 1
    const type = c.development_subject_type
    const key = c.development_subject_key
    if (scope.mode === 'hook') {
      for (const item of [c.id, r.ref, c.subject_object_ref_id, c.development_subject_object_id,
        fields.rule_key, type === 'dev_topic' && key, fields.topics,
        key && type !== 'dev_card' && type + ':' + key].flat()) route('subject', item, stage)
      for (const item of [fields.card, fields.cards, type === 'dev_card' && key,
        type === 'dev_card' && 'dev_card:' + key].flat()) route('card', item, stage)
      for (const item of [fields.paths, type === 'dev_file' && key].flat()) route('path', item, stage)
      for (const item of [c.development_subject_object_id && type + ':' + c.development_subject_object_id,
        type === 'dev_card' && 'dev_card:' + key].flat()) route('object', item, stage)
      for (const item of [fields.topics, type === 'dev_topic' && key].flat()) route('topic', item, stage)
      const authority = fields.author_kind === 'owner' ? 0 : fields.author === 'planner' ? 1 : 2
      member.flags |= authority << 7
    } else {
      for (const id of [c.id, fields.event_id, fields.issue_id]) if (typeof id === 'string') post('exact', id, 0)
      if (confirmed && (label === 'chat.confirmed_decision' || r.unit_type === 'rule')) route('confirmed', r.subject_ref, 0)
      if (typeof r.action_rank === 'number') post('action', '', r.action_rank)
    }
    const tokens = words(label + ' ' + text)
    post('corpus', '', tokens.length)
    // F-L12 winner: EXACTF and prefix BM25 read the same word digests in every
    // mode. Only the chat and search order keeps its full-text rank channel.
    const seen = new Set<string>()
    for (const [ordinal, token] of tokens.entries()) {
      post('word', token, tokens.length)
      post('prefix', token.slice(0, 5), tokens.length)
      if (seen.has(token)) continue
      seen.add(token)
      route('word', token, ordinal, token.length + ':first:' + token[0])
      route('suffix', token, ordinal, token.length + ':last:' + token.slice(-2))
    }
    if (scope.mode !== 'hook') for (const token of rankTerms(text)) post('rank', token, tokens.length)
  }
  return { members, terms: [...terms.values()], symbols: [...symbols.values()], routes: [...routes.values()], vectors: blockVectors }
}

type Change = { previous: string; keys: readonly string[] }
type Projection = {
  scope: KnowledgeReadScope
  digest: string
  revision: KnowledgeRevision
  change?: Change
  admitted: KnowledgeProjectionRow[]
  vectors: AtomicRepresentationVectorRow[]
  examined: number
  omitted: number
}

/** Background worker only. No ranking, model call or chat-worker warm state. */
export async function buildKnowledgeReadEpoch(db: Kysely<Database>, scope: KnowledgeReadScope, change?: Change) {
  await db.transaction().execute(trx => refreshKnowledgeBoundary(trx, scope))
  return executeReadOnlyDatabaseTransaction(db, async (trx): Promise<Projection> => {
    const revision = await readKnowledgeRevision(trx, scope)
    if (!revision) throw new Error('KNOWLEDGE_READ_REVISION_UNAVAILABLE')
    const digest = await scopeDigest(trx, scope, revision)
    const keys = change && await knowledgeRefreshClosure(trx, scope.tenantId, change.keys, scope.mode === 'hook')
    const { admitted: rows, examined, omitted } = await new KnowledgeAtomicReadGateway(trx)
      .projectEpoch(trx, admissionInput(scope), keys)
    const bindings = new Set<string>()
    const admitted = rows.filter(row => {
      if (scope.mode === 'chat' && (row.status !== 'active' || row.record.lifecycle_notice ||
        (row.record.label_key === 'chat.user_asked' && !(Date.parse(String(row.record.valid_until)) > Date.now())))) return false
      const key = JSON.stringify([row.candidate.id, versionBinding(row)])
      if (bindings.has(key)) return false
      bindings.add(key)
      return true
    })
    // Within an observed-time tie, d carries the classifier's locale order.
    // Refresh all peers of a changed timestamp so that this remains true across shards.
    if (scope.mode === 'hook') {
      const subject = (row: KnowledgeProjectionRow) =>
        row.candidate.development_subject_type + ':' + row.candidate.development_subject_key
      admitted.sort((a, b) => subject(a).localeCompare(subject(b)) || String(a.record.ref).localeCompare(String(b.record.ref)))
    }
    const readable = admitted.filter(({ record }) => !record.lifecycle_notice)
    const vectors = await readAtomicRepresentationVectors(trx, scope.tenantId,
      readable.map(row => row.candidate.id), scope.model)
    return { scope, digest, revision, admitted, vectors, examined, omitted,
      ...(change && keys ? { change: { previous: change.previous, keys } } : {}) }
  }, 'repeatable read')
}

const lostPublication = new Error('KNOWLEDGE_EPOCH_CHANGED')

/** Test seams for the race cases. Never used on a live path:
 * `afterHead` places a committed write between the digest read and the start,
 * `afterStart` between the start and the blocks, `afterTake` between taking the
 * keys of a pass and its snapshot. */
type PublishSeams = { afterHead?: () => Promise<void>; afterStart?: () => Promise<void>; afterTake?: () => Promise<void> }

type PublishProgress = { blocks: number }
type DraftState = {
  tracked_revision: string | null
  changed_ids: string[] | null
  source_revision: string
  policy_revision: string
  next_boundary: string | null
}

// The catch-up steps share the writer signature but are not part of the block
// helper's operation union (start, append, finish stay where they were).
async function epochOperation(trx: Trx, epoch: string, revision: KnowledgeRevision, operation: string, batch: unknown) {
  const { rows } = await sql<{ result: string | null }>`
    SELECT public.publish_knowledge_read_epoch(${epoch}::uuid,${revision.source_revision}::bigint,
      ${revision.policy_revision}::bigint,${revision.format_version}::integer,${revision.next_boundary}::timestamptz,
      ${operation},${JSON.stringify(batch)}::jsonb)::text AS result`.execute(trx)
  return rows[0]?.result ?? null
}

async function draftState(db: Kysely<Database>, epoch: string, digest: string) {
  return db.transaction().execute(async trx => {
    await bindKnowledgeScope(trx, digest)
    return (await sql<{ state: DraftState | null }>`
      SELECT public.knowledge_read_epoch_pending(${epoch}::uuid) AS state`.execute(trx)).rows[0]?.state ?? null
  })
}

async function currentRevision(db: Kysely<Database>, scope: KnowledgeReadScope) {
  try {
    return await executeReadOnlyDatabaseTransaction(db, trx => readKnowledgeRevision(trx, scope), 'repeatable read')
  } catch {
    return undefined
  }
}

function logEpochLost(stage: string, scope: KnowledgeReadScope, expected: KnowledgeRevision | null,
  current: KnowledgeRevision | undefined, durationMs: number, blocks: number, reason: string) {
  console.warn('knowledge_epoch_lost', { stage, mode: scope.mode, reason,
    expected_source_revision: expected?.source_revision ?? null,
    expected_policy_revision: expected?.policy_revision ?? null,
    source_revision: current?.source_revision ?? null, policy_revision: current?.policy_revision ?? null,
    build_ms: durationMs, blocks })
}

async function abandonDraft(db: Kysely<Database>, epoch: string, revision: KnowledgeRevision, digest: string) {
  try {
    // Two transactions: the first detaches the draft from the tracking chain,
    // the second deletes it with its blocks. A cascade under the revision row
    // lock held every tracked writer (6.3 s offline at 1.5 M rows).
    for (;;) {
      const result = await db.transaction().execute(async trx => {
        await bindKnowledgeScope(trx, digest)
        return epochOperation(trx, epoch, revision, 'abandon', {})
      })
      if (result !== '1') break
    }
  } catch {
    // An abandoned draft is never visible to a reader; a failed cleanup leaves
    // only an unready row behind and the next build starts at a newer revision.
  }
}

function isProjection(source: KnowledgeReadScope | Projection): source is Projection {
  return 'admitted' in source
}

/** The tracked revision is published by `start` itself, read under the revision
 * row lock, and the snapshot follows the committed start. A source write during
 * the build therefore no longer discards the epoch; the trigger carries its keys
 * on the open draft and the finish rewrites exactly those keys through their
 * closure. Blocks, `take` and the catch-up passes run in their own transactions
 * on the same tenant/actor/role/scope binding; `finish` locks the revision row
 * before it reads the draft and lands ready and the published revision together.
 * A supplied projection is a snapshot taken before the start (isolated
 * fixtures); nothing rebuilds it afterwards, so a moved revision still refuses it. */
export async function publishKnowledgeReadEpoch(db: Kysely<Database>, source: KnowledgeReadScope | Projection,
  progress?: PublishProgress, seams?: PublishSeams, change?: Change): Promise<string | null> {
  const startedAt = Date.now()
  const supplied = isProjection(source) ? source : undefined
  const scope = isProjection(source) ? source.scope : source
  const pending = supplied?.change ?? change
  const epoch = randomUUID()
  let revision: KnowledgeRevision | undefined
  let digest = ''
  let started = false
  let loss: string | undefined
  let blocks = 0
  try {
    if (supplied) {
      revision = supplied.revision
      digest = supplied.digest
    } else {
      // The validity boundary can expire between two builds; advance it before
      // the digest read, so start and snapshot see the same revision.
      await db.transaction().execute(trx => refreshKnowledgeBoundary(trx, scope))
      // Only the digest needs a revision read: start writes the tracked
      // revision, so this value decides nothing but the view scope.
      const read = await executeReadOnlyDatabaseTransaction(db, async trx => {
        const current = await readKnowledgeRevision(trx, scope)
        return current && { head: current, digest: await scopeDigest(trx, scope, current) }
      }, 'repeatable read')
      if (!read) throw new Error('KNOWLEDGE_READ_REVISION_UNAVAILABLE')
      revision = read.head
      digest = read.digest
      if (seams?.afterHead) await seams.afterHead()
    }
    const head = revision
    const start = await db.transaction().execute(async trx => {
      if (supplied) {
        const current = await readKnowledgeRevision(trx, scope)
        if (!current || await scopeDigest(trx, scope, current) !== digest
          || current.source_revision !== supplied.revision.source_revision
          || current.policy_revision !== supplied.revision.policy_revision) {
          loss = 'start_revision_changed'
          throw lostPublication
        }
      }
      await bindKnowledgeScope(trx, digest)
      started = true
      const result = await writeKnowledgeBlock(trx, epoch, head, 'start', pending ?? {})
      if (result === null) {
        loss = 'start_refused'
        throw lostPublication
      }
      return Number(result)
    })
    if (seams?.afterStart) await seams.afterStart()
    const snapshot = supplied ?? await buildKnowledgeReadEpoch(db, scope, pending)
    const cipher = new AuthenticatedJsonPayloadCipher()
    for (let i = 0; i < snapshot.admitted.length; i += blockSize) {
      scope.signal?.throwIfAborted()
      const rows = snapshot.admitted.slice(i, i + blockSize)
      await db.transaction().execute(async trx => {
        await bindKnowledgeScope(trx, digest)
        const block = await projectionBlock(scope, digest, rows, (start + i) / blockSize, snapshot.vectors, cipher)
        if (await writeKnowledgeBlock(trx, epoch, snapshot.revision, 'append', block) !== String(rows.length)) {
          loss = 'append_refused'
          throw lostPublication
        }
      })
      blocks++
      if (progress) progress.blocks++
    }
    // One pass per recorded change set: take the keys in a committed
    // transaction, then build and rewrite exactly those keys at the newer
    // revision. No cap and no deadline: the loop ends when the tracking has
    // reached the current revision.
    let expected = snapshot.revision
    for (;;) {
      scope.signal?.throwIfAborted()
      const finish = await db.transaction().execute(async trx => {
        await bindKnowledgeScope(trx, digest)
        return writeKnowledgeBlock(trx, epoch, expected, 'finish', {})
      })
      if (finish === '1') return epoch
      if (finish === null) {
        loss = 'finish_lost'
        break
      }
      const state = await draftState(db, epoch, digest)
      const keys = state?.changed_ids ?? []
      if (!keys.length) {
        loss = 'finish_without_keys'
        break
      }
      const taken = await db.transaction().execute(async trx => {
        await bindKnowledgeScope(trx, digest)
        return epochOperation(trx, epoch, expected, 'take', { keys })
      })
      if (taken === null) {
        loss = 'take_refused'
        break
      }
      if (seams?.afterTake) await seams.afterTake()
      const delta = await buildKnowledgeReadEpoch(db, scope, { previous: epoch, keys })
      if (!delta.change) {
        loss = 'delta_without_keys'
        break
      }
      expected = delta.revision
      await db.transaction().execute(async trx => {
        await bindKnowledgeScope(trx, digest)
        const baseText = await epochOperation(trx, epoch, delta.revision, 'refresh', { keys: delta.change!.keys })
        if (baseText === null) throw lostPublication
        const baseD = Number(baseText)
        for (let i = 0; i < delta.admitted.length; i += blockSize) {
          const rows = delta.admitted.slice(i, i + blockSize)
          const block = await projectionBlock(scope, digest, rows, (baseD + i) / blockSize, delta.vectors, cipher)
          if (await epochOperation(trx, epoch, delta.revision, 'append', block) !== String(rows.length)) {
            loss = 'catchup_append_refused'
            throw lostPublication
          }
          blocks++
          if (progress) progress.blocks++
        }
      })
    }
  } catch (error) {
    if (started && revision) {
      await abandonDraft(db, epoch, revision, digest)
      logEpochLost('publish', scope, revision, await currentRevision(db, scope), Date.now() - startedAt,
        blocks, loss ?? 'unexpected_error')
    }
    if (error !== lostPublication) throw error
    return null
  }
  if (revision) {
    await abandonDraft(db, epoch, revision, digest)
    logEpochLost('publish', scope, revision, await currentRevision(db, scope), Date.now() - startedAt,
      blocks, loss ?? 'unknown')
  }
  return null
}

const deltaLost = new Error('KNOWLEDGE_DELTA_LOST')

/** Test seam for the delta lock fence. Never used on a live path: `afterStart`
 * holds the still-open delta transaction after start so a test can interleave a
 * tracked writer and a concurrent revision advance before finish. */
export type KnowledgeReadDeltaSeams = { afterStart?: () => Promise<void> }

/** Publish the pending fresh keys into the existing ready epoch in place.
 * Only the changed keys' old shards and the new blocks above max(d) are
 * rewritten in one transaction; unchanged slices are never copied. Heavy work
 * runs without the revision or epoch row locked; finish takes them only for a
 * short fence and metadata update. content_revision invalidates derived order
 * requests. Keys stay in changed_ids until the same commit clears them, so
 * readers always see either the old live overlay or the committed new slice,
 * never a partial epoch.
 *
 * Result contract: `published` means the revision fence matched and keys were
 * cleared; `retryable` means data committed but changed_ids was retained
 * because the revision moved (or the boundary moved/expired) while the delta
 * ran, so the next refresh must publish the keys again and readers stay on the
 * live overlay. null means refused/lost and rolled back. */
export type KnowledgeReadDeltaResult = { epoch: string; outcome: 'published' | 'retryable' }
export async function publishKnowledgeReadDelta(db: Kysely<Database>, scope: KnowledgeReadScope,
  progress?: PublishProgress, seams?: KnowledgeReadDeltaSeams): Promise<KnowledgeReadDeltaResult | null> {
  const startedAt = Date.now()
  const readHead = () => executeReadOnlyDatabaseTransaction(db, async trx => {
    const revision = await readKnowledgeRevision(trx, scope)
    if (!revision) return undefined
    const digest = await scopeDigest(trx, scope, revision)
    const ready = await readReady(trx, digest)
    return ready && { revision, digest, ready }
  }, 'repeatable read')
  // Advance an expired validity boundary first so the epoch stays readable and
  // the units whose validity changed are pending keys.
  await db.transaction().execute(trx => refreshKnowledgeBoundary(trx, scope))
  const head = await readHead()
  if (!head) return null
  const epoch = head.ready.epoch
  const pending = head.ready.changed_ids ?? []
  if (!pending.length) return { epoch, outcome: 'published' }
  try {
    const delta = await buildKnowledgeReadEpoch(db, scope, { previous: epoch, keys: pending })
    if (!delta.change) throw deltaLost
    const keys = delta.change.keys
    const base = await executeReadOnlyDatabaseTransaction(db, async trx => {
      await bindKnowledgeScope(trx, delta.digest)
      return readKnowledgeDeltaBase(trx, epoch, keys)
    }, 'repeatable read')
    const cipher = new AuthenticatedJsonPayloadCipher()
    const blocks: Array<{ shard: number; block: Awaited<ReturnType<typeof projectionBlock>> }> = []
    for (let i = 0; i < delta.admitted.length; i += blockSize) {
      scope.signal?.throwIfAborted()
      const rows = delta.admitted.slice(i, i + blockSize)
      const shard = (base.base_d + i) / blockSize
      blocks.push({ shard, block: await projectionBlock(scope, delta.digest, rows, shard, delta.vectors, cipher) })
    }
    const newShards = blocks.map(entry => entry.shard)
    const touched = [...new Set([...base.shards, ...newShards])]
    let outcome: KnowledgeReadDeltaResult['outcome'] = 'published'
    await db.transaction().execute(async trx => {
      await bindKnowledgeScope(trx, delta.digest)
      const started = await writeKnowledgeDelta(trx, epoch, delta.revision, 'start',
        { keys, base_d: base.base_d })
      if (started === null) throw deltaLost
      if (Number(started) !== base.base_d) throw deltaLost
      if (seams?.afterStart) await seams.afterStart()
      for (const { block } of blocks) {
        const result = await writeKnowledgeDelta(trx, epoch, delta.revision, 'append', block)
        if (result === null || Number(result) !== block.members.length) throw deltaLost
        if (progress) progress.blocks++
      }
      const finished = await writeKnowledgeDelta(trx, epoch, delta.revision, 'finish',
        { keys, base_d: base.base_d, shards: touched, new_shards: newShards })
      if (finished === '2') outcome = 'retryable'
      else if (finished !== '1') throw deltaLost
    })
    return { epoch, outcome }
  } catch (error) {
    if (error !== deltaLost) throw error
    logEpochLost('delta', scope, null, await currentRevision(db, scope), Date.now() - startedAt,
      progress?.blocks ?? 0, 'delta_lost')
    return null
  }
}

/** Unknown reach or an interrupted chain requires a new complete admission.
 * A concurrently committed winner is read only through the current S25 policy.
 * A ready epoch is updated in place for its pending fresh keys, never rebuilt
 * on an arbitrary change count or cut. A refused delta leaves the keys in
 * changed_ids where the reader serves them live, so no reader is removed. */
export async function refreshKnowledgeReadKeys(db: Kysely<Database>, scope: KnowledgeReadScope, change?: Change,
  progress?: PublishProgress) {
  const startedAt = Date.now()
  await db.transaction().execute(trx => refreshKnowledgeBoundary(trx, scope))
  const ready = () => executeReadOnlyDatabaseTransaction(db, trx => readReadyKnowledgeEpoch(trx, scope), 'repeatable read')
  const existing = await ready()
  if (existing && !change && (existing.changed_ids?.length ?? 0) === 0) return existing.epoch
  // One build/delta per tenant at a time. A second caller answers with the
  // readable epoch instead of doubling DB time. A delta no longer locks the
  // revision or epoch row for its heavy work; a process exit closes the
  // connection and this lock is gone.
  const lockKey = `knowledge_read_build:${scope.tenantId}`
  return db.connection().execute(async connection => {
    const lock = await sql<{ locked: boolean }>`
      SELECT pg_try_advisory_lock(hashtextextended(${lockKey},0)) AS locked`.execute(connection)
    if (!lock.rows[0]?.locked) {
      const running = await ready()
      logEpochLost('refresh', scope, null, undefined, Date.now() - startedAt, progress?.blocks ?? 0, 'build_running')
      return running?.epoch ?? null
    }
    try {
      if (!change) {
        const current = await ready()
        if (current) {
          if ((current.changed_ids?.length ?? 0) === 0) return current.epoch
          const delta = await publishKnowledgeReadDelta(db, scope, progress)
          if (delta?.outcome === 'published') return delta.epoch
          if (delta?.outcome === 'retryable') {
            // Data committed but the revision moved/expired while the delta
            // ran: changed_ids was retained, so readers stay on the live
            // overlay. Do not auto-loop the heavy delta under continuous
            // writes; the next refresh publishes the remaining keys.
            const winner = await ready()
            console.warn('knowledge_read_delta_retryable', { mode: scope.mode,
              reason: 'revision_moved_keys_retained',
              source_revision: (await currentRevision(db, scope))?.source_revision ?? null,
              retained_keys: winner?.changed_ids?.length ?? null,
              build_ms: Date.now() - startedAt, blocks: progress?.blocks ?? 0 })
            return winner?.epoch ?? delta.epoch
          }
          const winner = await ready()
          if (winner) return winner.epoch
        }
      }
      if (change) {
        const epoch = await publishKnowledgeReadEpoch(db, scope, progress, undefined, change)
        if (epoch) return epoch
        const winner = await ready()
        if (winner) return winner.epoch
      }
      const epoch = await publishKnowledgeReadEpoch(db, scope, progress)
      if (!epoch) {
        const winner = await ready()
        if (winner) {
          // The old epoch keeps its chain and fresh set; only the cut is late.
          logEpochLost('refresh', scope, null, await currentRevision(db, scope), Date.now() - startedAt,
            progress?.blocks ?? 0, 'fresh_cut_refused')
          return winner.epoch
        }
        logEpochLost('refresh', scope, null, await currentRevision(db, scope), Date.now() - startedAt,
          progress?.blocks ?? 0, 'refresh_unfinished')
      }
      return epoch
    } finally {
      await sql`SELECT pg_advisory_unlock(hashtextextended(${lockKey},0))`.execute(connection)
    }
  })
}
