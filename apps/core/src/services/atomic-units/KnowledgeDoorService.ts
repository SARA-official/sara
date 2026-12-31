import { setImmediate as yieldToWorker } from 'node:timers/promises'
import { isDeepStrictEqual } from 'node:util'
import { readKnowledge } from '../../db/repositories/knowledgeRead'
import { developmentRelationTargets } from '../../db/repositories/atomicUnitObjectLinks'
import { createHash, randomUUID } from 'node:crypto'
import { sql, type Kysely } from 'kysely'
import { z } from 'zod'
import { withStepTimings } from '../../ai-employees/canonical/runtime/stepTimings'
import { getDatabase, type Database } from '../../config/database'
import { pageDevelopmentCandidates } from '../../db/repositories/atomicUnitKnowledge'
import { TOOL_BROKER_RUN_RESULT_MAX_BYTES } from '../../toolbroker/ToolBrokerPersistenceBudget'
import { getDatabaseTenantContext } from '../DatabaseTenantContext'
import { requireKnowledgeDoorMembership } from '../../db/repositories/atomicUnitPrepared'
import { PreparedWorkLedgerService } from '../prepared-work/PreparedWorkLedgerService'
import { getProviderBudgetSourceMessageId } from '../../ai-runtime/usage/budget/ProviderBudgetSourceContext'
import { KnowledgeAtomicReadGateway, withPointVisibility } from '../read-adapters/KnowledgeAtomicReadGateway'
import { DevelopmentKnowledgeAccessDeniedError, developmentKnowledgeBeforeActionSchema, readDevelopmentKnowledgeBeforeAction } from '../read-adapters/DevelopmentKnowledgeBeforeAction'
import { classifyDevelopmentQuestion } from '../read-adapters/developmentQueryRoute'
import { openReadCursor, readCursorBinding, ReadAdapterRequestError, ReadCursorStaleError, sealReadCursor } from '../read-adapters/ReadAdapter'
import { toWorkspaceReadAdapterInput } from '../read-adapters/workspaceReadRequest'
import { redactSensitiveForPersistence } from '../logging/SensitiveLogRedaction'
import { getAtomicLabelDefinition } from './AtomicLabelRegistry'
import { AtomicUnitCandidateRecordFactory, type ResolvedAtomicUnitSourceContext } from './AtomicUnitCandidateRecordFactory'
import { validateAtomicUnitCandidate } from './AtomicUnitCandidateValidator'
import { AtomicUnitObjectLinkStore } from './AtomicUnitObjectLinkStore'
import { applyExplicitKnowledgeReplacement, AtomicUnitReconciler, commitValidationFromCandidateValidation } from './AtomicUnitReconciler'
import { createAtomicUnitFingerprintRuntime } from './AtomicUnitRuntimeFactory'
import { AtomicUnitFenceError, AtomicUnitStore, KyselyAtomicUnitPersistenceAdapter, stableOperationId, TENANT_WORKSPACE_KEY, type AtomicObjectRef, type AtomicUnitHeadKey, type AtomicUnitRecord } from './AtomicUnitStore'
import { AtomicInstantSchema, DevStatementQualifierSetSchema, evidenceRefAddress, isDevelopmentSubjectType, type AtomicEvidenceRefV1, type AtomicUnitCandidateV1, type DevelopmentSubjectType, type ObjectRef } from './AtomicUnitTypes'
import { readMemoryNeighborPairsPage } from '../../db/repositories/atomicUnitMemoryReceipts'
import { discoverRuleProperties, reviewPredecessors } from '../chat/memory-pass/ChatMemoryPassNeighborJudgment'
import { selectRulePredecessors } from './RulePredecessors'
import { configuredPredecessorJudge, decideKnowledgeReplacement } from './KnowledgeReplacementVerdict'

// Further categories arrive when SARA's own writers move to the door.
export const KNOWLEDGE_DOOR_WRITE_CATEGORIES = ['dev'] as const
export const KNOWLEDGE_DOOR_UUID_NAMESPACE = 'd3c0d285-fa73-53d5-b8d5-a792cfd04ad5'
const searchPath = '/internal/knowledge/v1/search'

export function knowledgeDoorObjectId(type: string, key: string): string {
  const namespace = Buffer.from(KNOWLEDGE_DOOR_UUID_NAMESPACE.replaceAll('-', ''), 'hex')
  const bytes = createHash('sha1').update(namespace).update(`${type}:${key}`, 'utf8').digest().subarray(0, 16)
  bytes[6] = (bytes[6]! & 0x0f) | 0x50
  bytes[8] = (bytes[8]! & 0x3f) | 0x80
  const hex = bytes.toString('hex')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
}

// File keys are the normalized repository paths supplied by the projection.
const objectInput = z.object({ object_type: z.string(), key: z.string().min(1) }).strict()
  .refine(ref => ref.object_type === 'dev_file' || ref.key.length <= 200, { path: ['key'] })
const eventId = z.string().regex(/^evt_[0-9a-f]{20,32}$/)
const targetInput = z.union([
  z.object({ source_event: eventId }).strict(),
  z.object({ unit_id: z.string().uuid() }).strict(),
])
const validityInstant = AtomicInstantSchema.refine(value => Number.isFinite(Date.parse(value)))
const idempotencyKey = z.string().min(1).max(512)
const retractBody = z.object({
  schema: z.literal('sara.knowledge-door.retract.v1'),
  category: z.literal('dev'),
  target: targetInput,
  occurred_at: validityInstant,
  idempotency_key: idempotencyKey,
}).strict()
// Compare the ISO fraction when distinct instants share JavaScript's millisecond timestamp.
const fractionalSecond = (value: string) => value.match(/\.(\d+)/)?.[1]?.replace(/0+$/, '') ?? ''
const baseBody = z.object({
  schema: z.string(), category: z.string(), label: z.string(), unit_type: z.string(),
  subject: objectInput, links: z.array(objectInput)
    .refine(links => links.filter(link => link.object_type !== 'dev_file').length <= 16), value: z.string(),
  qualifiers: DevStatementQualifierSetSchema.shape.fields,
  source: objectInput, observed_at: validityInstant.refine(value => Date.parse(value) <= Date.now()),
  valid_from: validityInstant.optional(),
  valid_until: validityInstant.optional(),
  idempotency_key: idempotencyKey,
  supersedes: z.array(targetInput).min(1).max(16).optional(),
  supersede_reason: z.string().min(1).max(2048).optional(),
}).strict().refine(({ valid_from, valid_until }) => {
  if (!valid_from || !valid_until) return true
  const difference = Date.parse(valid_from) - Date.parse(valid_until)
  return difference < 0 || (difference === 0 && fractionalSecond(valid_from) <= fractionalSecond(valid_until))
})
type Body = z.infer<typeof baseBody>
type DevStatement = z.infer<typeof DevStatementQualifierSetSchema>
type Target = z.infer<typeof targetInput>
type DoorObjectType = DevelopmentSubjectType | 'dev_ledger_event'

export class KnowledgeDoorError extends Error {
  constructor(readonly code: string, readonly statusCode = 400) { super(code); this.name = 'KnowledgeDoorError' }
}
function fail(code: string, statusCode = 400): never { throw new KnowledgeDoorError(code, statusCode) }

const batchQuery = developmentKnowledgeBeforeActionSchema.pick({ objects: true, question: true, source_state: true })
  .extend({ cursor: z.string().min(1).optional() }).strict()
const batchInput = z.object({
  schema: z.literal('sara.knowledge-door.batch.v1'), category: z.literal('dev'),
  role: developmentKnowledgeBeforeActionSchema.shape.role, queries: z.array(batchQuery).min(1),
  known_checksums: z.array(z.string()).optional(),
}).strict()
type BatchQuery = z.infer<typeof batchQuery>
type ActionPage = Awaited<ReturnType<typeof readDevelopmentKnowledgeBeforeAction>>
type ActionLine = ActionPage['records'][number]
const checksum = (text: string) => createHash('sha256').update(text).digest('hex')
function transportLine({ wording, ...line }: ActionLine, known: Set<string>) {
  const digest = wording === null ? null : checksum(wording)
  return { ...line, version: line.version ?? line.ref, checksum: digest,
    ...(digest && known.has(digest) ? {} : { wording }) }
}
type PendingPage = {
  readId: string
  sourceState: BatchQuery['source_state']
  ready: Promise<Omit<ActionPage, 'records' | 'contextRefs'> & {
    records: ReturnType<typeof transportLine>[]
  }>
  remaining: Set<string>
}

/** The one object behind a development key (`dev_card` 24.8 ...); created when it is named for the first time. */
export async function ensureDevelopmentObject(db: Kysely<Database>, tenantId: string, userId: string, ref: { object_type: string; key: string }): Promise<AtomicObjectRef> {
  const objectId = knowledgeDoorObjectId(ref.object_type, ref.key)
  const sourceHash = createHash('sha256').update(`${ref.object_type}:${ref.key}`).digest('hex')
  await db.insertInto('object_ref').values({ tenant_id: tenantId, object_type: ref.object_type, object_id: objectId,
    source_kind: 'system_created', source_provider: 'knowledge-door', source_external_id: ref.key,
    source_hash: sourceHash, source_version: 1, owner_user_id: userId, creator_user_id: userId,
    visibility_scope: 'tenant', privacy_flags: {}, no_ai_usage: false,
  }).onConflict(conflict => conflict.columns(['tenant_id', 'object_type', 'object_id']).doNothing())
    .modifyEnd(sql`/* named_plan:atomic_insert_ref_v1 */`).execute()
  const row = await db.selectFrom('object_ref').selectAll().where('tenant_id', '=', tenantId)
    .where('object_type', '=', ref.object_type).where('object_id', '=', objectId).forShare().executeTakeFirstOrThrow()
  if (row.deleted_at || row.no_ai_usage || row.visibility_scope !== 'tenant' || row.source_kind !== 'system_created' ||
      row.source_provider !== 'knowledge-door' || row.source_external_id !== ref.key || row.source_hash !== sourceHash || row.source_version !== 1)
    return fail('KNOWLEDGE_DOOR_OBJECT_UNAVAILABLE', 409)
  return { objectRefId: row.id, objectType: ref.object_type as DoorObjectType, objectId }
}

/** The caller establishes the service actor through the server's tenant context. */
export class KnowledgeDoorService {
  constructor(private readonly db: Kysely<Database> = getDatabase()) {}

  // Only interrupted pages survive the HTTP response. Keep references and checksums, never
  // a second text store or an admission decision. No transaction spans a wait for a caller.
  private readonly pendingReads = new Map<string, Map<string, PendingPage>>()

  async searchBatch(input: unknown, readId: string, recipientId: string, onSent: (finish: () => void) => void) {
    const parsed = batchInput.safeParse(input)
    if (!parsed.success) return fail('SCHEMA_INVALID')
    const { role, queries, known_checksums } = parsed.data
    const actor = getDatabaseTenantContext()
    if (!actor?.tenantId || !actor.userId) return fail('KNOWLEDGE_DOOR_ACTOR_UNAVAILABLE', 503)
    const scope = { tenantId: actor.tenantId, actorId: actor.userId }
    const receiver = JSON.stringify([scope, actor.tenantRole, recipientId, role])
    const pending = this.pendingReads.get(receiver) ?? new Map<string, PendingPage>()
    this.pendingReads.set(receiver, pending)
    const prior = new Map(pending)
    const known = new Set(known_checksums)
    // Share checksums only within this delivery. A replay hashes the freshly
    // admitted wording again, even when the recipient already knows it.
    const wire = new Map<ActionLine, ReturnType<typeof transportLine>>()
    const encode = (row: ActionLine) => {
      const existing = wire.get(row)
      if (existing) return existing
      const encoded = transportLine(row, known)
      wire.set(row, encoded)
      return encoded
    }
    const resumed: Array<{ read_id: string; refs: string[]; records: ReturnType<typeof transportLine>[] }> = []
    const discarded: Array<{ read_id: string; reason: string; count: number }> = []
    const delivered = new Map<PendingPage, Set<string>>()
    const release = (key: string, entry: PendingPage) => {
      if (pending.get(key) === entry) pending.delete(key)
      if (!pending.size && this.pendingReads.get(receiver) === pending) this.pendingReads.delete(receiver)
    }
    const claimsFor = ({ cursor: _cursor, ...args }: BatchQuery) => ({
      scope, adapter: 'knowledge' as const, shape: 'knowledge.before_action', binding: readCursorBinding([receiver, args]),
    })
    const read = async (query: BatchQuery, replayRefs?: string[]) => {
      const { cursor, ...args } = query
      const position = cursor ? z.object({ after: z.string().optional(), revision: z.string() }).parse(
        openReadCursor({ ...claimsFor(query), token: cursor, field: 'cursor' })) : undefined
      const timings: Record<string, number> = {}
      const page = await withStepTimings(timings, () => readDevelopmentKnowledgeBeforeAction(this.db,
        { ...args, role, batch: true, after_ref: position?.after }, undefined,
        replayRefs ? { replayRefs } : undefined, timings,
        [...prior.values()].filter(entry => entry.sourceState === args.source_state).flatMap(entry => [...entry.remaining])))
      if (position && position.revision !== page.revision) return fail('STALE_CURSOR', 409)
      for (const row of page.records) {
        await yieldToWorker()
        encode(row)
      }
      return page
    }
    const queryKey = (query: BatchQuery) => checksum(JSON.stringify(query))
    const unique = new Map(queries.map(query => [queryKey(query), query]))
    const loads = new Map<string, Promise<ActionPage>>()
    for (const [key, query] of unique) {
      if (prior.has(key)) continue
      const work = read(query)
      const remaining = new Set<string>()
      const ready = work.then(({ records, contextRefs: _order, ...rest }) => {
        for (const row of records) remaining.add(row.ref)
        return { ...rest, records: records.map(row => {
          const { wording: _text, ...metadata } = encode(row)
          return metadata
        }) }
      })
      const entry = { readId, sourceState: query.source_state, ready, remaining }
      pending.set(key, entry)
      void ready.catch(() => release(key, entry))
      loads.set(key, work)
    }
    try {
      // A retry joins its original read. Other pages can contribute only references
      // selected by the new gateway read, never a cached admission decision.
      const pagesByKey = new Map(await Promise.all([...loads].map(async ([key, work]) => {
        const page = await work
        const entry = pending.get(key)
        if (entry) delivered.set(entry, new Set(page.records.map(row => row.ref)))
        return [key, page] as const
      })))
      const loadedPages = [...pagesByKey.values()]
      const shown = new Set([...pagesByKey.values()].flatMap(page => page.records.map(row => row.ref)))
      for (const sourceState of new Set(queries.map(q => q.source_state))) {
        const order = new Set([...pagesByKey.values()].filter(page => page.source_state === (sourceState ?? 'active'))
          .flatMap(page => page.contextRefs ?? []))
        // remaining is populated only when the page is ready. Never wait for an
        // unrelated in-flight query, or consume its references on a topic change.
        const entries = [...prior].filter(([key, entry]) => entry.sourceState === sourceState &&
          (unique.has(key) || [...entry.remaining].some(ref => order.has(ref))))
        if (!entries.length) continue
        const saved = await Promise.all(entries.map(([, entry]) => entry.ready))
        const ids = [...new Set(entries.flatMap(([key, entry], index) => unique.has(key)
          ? saved[index]!.records.map(row => row.ref) : [...entry.remaining].filter(ref => order.has(ref))))]
        // S30: a reference this request's own gateway read just admitted is
        // current; only the rest needs the replay check (a second bundle read).
        const wanted = new Set(ids)
        const fresh = new Map<string, ActionLine>()
        for (const page of loadedPages) {
          if (page.source_state !== (sourceState ?? 'active')) continue
          for (const row of page.records) if (wanted.has(row.ref)) fresh.set(row.ref, row)
        }
        const unchecked = ids.filter(ref => !fresh.has(ref))
        if (unchecked.length) {
          const check = await read({ question: '', source_state: sourceState,
            objects: unchecked.map(key => ({ type: 'object', key })) }, unchecked)
          for (const row of check.records) fresh.set(row.ref, row)
        }
        for (const [index, [key, entry]] of entries.entries()) {
          const page = saved[index]!
          const same = unique.has(key)
          const records: ActionLine[] = []
          let revoked = 0
          for (const row of page.records) {
            if (!same && (!order.has(row.ref) || !entry.remaining.has(row.ref))) continue
            const current = fresh.get(row.ref)
            if (!current || (current.version ?? current.ref) !== row.version ||
                encode(current).checksum !== row.checksum) {
              entry.remaining.delete(row.ref)
              revoked++
            } else if (same) {
              records.push({ ...current, reason: row.reason, scope: row.scope, stage: row.stage, pin_in_scope: row.pin_in_scope })
            }
          }
          if (revoked) {
            discarded.push({ read_id: entry.readId, reason: 'revoked_or_superseded', count: revoked })
            if (same) {
              release(key, entry)
              return fail('DEVELOPMENT_KNOWLEDGE_REVOKED_OR_SUPERSEDED', 409)
            }
          }
          if (same) {
            // The replay rechecks only the saved references, not the original full population.
            pagesByKey.set(key, { ...page, records, embedding_coverage: { status: 'unknown',
              eligible: null, indexed: null, missing: null, reason: 'INTERRUPTED_PAGE_REPLAY' } })
            for (const row of records) shown.add(row.ref)
          }
          if (!entry.remaining.size) {
            if (same && !page.records.length) resumed.push({ read_id: entry.readId, refs: [], records: [] })
            release(key, entry)
            continue
          }
          const refs = same ? [...entry.remaining] : [...order].filter(ref => entry.remaining.has(ref))
          if (!refs.length) continue
          const extra = refs.filter(ref => !shown.has(ref)).map(ref => encode(fresh.get(ref)!))
          for (const ref of refs) shown.add(ref)
          resumed.push({ read_id: entry.readId, refs, records: extra })
          delivered.set(entry, new Set(refs))
        }
      }
      const pages = queries.map(query => {
        const { contextRefs: _order, total, records, continuation, ...metadata } = pagesByKey.get(queryKey(query))!
        const claims = claimsFor(query)
        const after = continuation?.page?.request.after_ref
        const cursor = after ? sealReadCursor({ ...claims, position: { after, revision: metadata.revision } }) : null
        const replay_cursor = query.cursor ?? sealReadCursor({ ...claims, position: { revision: metadata.revision } })
        return { ...metadata, total_count: total, cursor, replay_cursor, records: records.map(encode),
          continuation: continuation && { ...continuation, ...(continuation.page ? {
            page: { count: continuation.page.count, mechanical_count: continuation.page.mechanical_count, cursor },
          } : {}) } }
      })
      onSent(() => {
        for (const [key, entry] of pending) {
          const refs = delivered.get(entry)
          if (!refs) continue
          for (const ref of refs) entry.remaining.delete(ref)
          if (!entry.remaining.size) release(key, entry)
        }
      })
      return { read_id: readId, pages, resumed, discarded }
    } catch (error) {
      if (error instanceof DevelopmentKnowledgeAccessDeniedError) {
        this.pendingReads.delete(receiver)
        return fail('DEVELOPMENT_KNOWLEDGE_ACCESS_DENIED', 403)
      }
      if (error instanceof ReadCursorStaleError) return fail('STALE_CURSOR', 409)
      throw error
    }
  }

  async propose(input: unknown, signal?: AbortSignal) {
    const review = z.object({ schema: z.literal('sara.knowledge-door.review-rule.v1'),
      category: z.literal('dev'), event_id: eventId, rule_key: z.string().min(1).max(200) }).strict().safeParse(input)
    if (!review.success) return this.write(input, false)
    signal?.throwIfAborted()
    const actor = getDatabaseTenantContext()
    if (!actor?.tenantId || !actor.userId) return fail('KNOWLEDGE_DOOR_ACTOR_UNAVAILABLE', 503)
    const { tenantId, userId } = actor
    const { rule_key, event_id } = review.data
    const judge = configuredPredecessorJudge()
    if (!judge) return fail('PREDECESSOR_JUDGE_UNAVAILABLE', 503)
    const role = rule_key.split('/')[0]!
    // Only the committed source identifies the incoming assertion. Include unindexed heads.
    const active = async (db: Kysely<Database>, ids?: string[], lock = db.isTransaction) => {
      await this.requireWriteMembership(db, tenantId, userId)
      return (await sql<{ id: string; key: string; event: string; subject: string; text: string; authority: string;
        observed_at: Date; valid_from: Date | null; valid_until: Date | null; truncated: boolean; head_version: string; assessment_id: string }>`
        select u.id, u.dev_rule_key key, u.qualifiers_json #>> '{fields,event_id}' event,
          u.subject_object_ref_id subject, (u.value_json->>'value') || coalesce(parts.tail,'') text,
          case when a.resolved_authority_class='source_explicit' and evidence.author='owner' then 'user_explicit'
               when a.resolved_authority_class='source_explicit' and evidence.author='agent' then 'user_attributed'
               else a.resolved_authority_class end authority,
          h.head_version::text head_version, a.id assessment_id,
          evidence.observed_at, u.valid_from, u.valid_until, coalesce((u.qualifiers_json #>> '{fields,truncated}')='true',false) or
            coalesce((u.qualifiers_json #>> '{fields,part_count}')::int,1) <> 1 + parts.total truncated
        ${readKnowledge('unit', 'local').from} u
        ${readKnowledge('head', 'local').join} h on h.tenant_id=u.tenant_id and h.workspace_key=u.workspace_key
          and h.current_unit_id=u.id and h.label_key=u.label_key and h.cardinality_key=u.dev_rule_key
        ${readKnowledge('assessment', 'local').join} a on a.tenant_id=h.tenant_id and a.workspace_key=h.workspace_key
          and a.unit_id=u.id and a.id=h.current_assessment_id
        join object_ref s on s.tenant_id=u.tenant_id and s.id=u.subject_object_ref_id
        join lateral (
          select e.observed_at, e.policy_snapshot_json #>> '{provenance,source}' author
          ${readKnowledge('evidence', 'local').from} e
          join object_ref origin on origin.tenant_id=e.tenant_id and origin.id=e.evidence_object_ref_id
            and origin.object_type='dev_ledger_event' and origin.source_external_id=u.qualifiers_json #>> '{fields,event_id}'
            and origin.deleted_at is null and not origin.no_ai_usage
          where e.tenant_id=u.tenant_id and e.workspace_key=u.workspace_key and e.unit_id=u.id
            and e.evidence_role='supporting'
          order by e.observed_at,e.id limit 1
        ) evidence on true
        cross join lateral (
          select count(*) total, string_agg(p.value_json->>'value','' order by (p.qualifiers_json #>> '{fields,part_number}')::int) tail
          ${readKnowledge('unit', 'local').from} p ${readKnowledge('head', 'local').join} ph on ph.tenant_id=p.tenant_id and ph.workspace_key=p.workspace_key
            and ph.current_unit_id=p.id and ph.exposure_state='active'
          where u.qualifiers_json #>> '{fields,part_number}'='1' and p.tenant_id=u.tenant_id and p.workspace_key=u.workspace_key
            and p.dev_rule_key=u.dev_rule_key and p.subject_object_ref_id=u.subject_object_ref_id and p.label_key=u.label_key
            and p.qualifiers_json #>> '{fields,event_id}'=u.qualifiers_json #>> '{fields,event_id}'
            and (p.qualifiers_json #>> '{fields,part_number}')::int>1
            and public.atomic_unit_visible_v1(p.tenant_id,p.workspace_key,p.id)
        ) parts
        where u.tenant_id=${tenantId}::uuid and u.workspace_key=${TENANT_WORKSPACE_KEY}::uuid
          and u.label_key='dev.rule' and h.exposure_state='active' and split_part(u.dev_rule_key,'/',1)=${role}
          and s.deleted_at is null and not s.no_ai_usage and s.visibility_scope in ('tenant','scope')
          and (u.qualifiers_json #>> '{fields,withdrawn}') is distinct from 'true'
          and (u.valid_from is null or u.valid_from<=now()) and (u.valid_until is null or u.valid_until>now())
          and public.atomic_unit_visible_v1(u.tenant_id,u.workspace_key,u.id)
          ${ids ? sql`and u.id=any(${ids}::uuid[])` : sql``}
        order by h.head_key_hash ${lock ? sql`for update of h` : sql``}`.execute(db)).rows
    }
    const rows = await active(this.db)
    const admitted = rows.map(row => ({
      unitId: row.id, renderedSentence: row.text.replace(/^note [^\n]+\n\n/, '').replace(/^(?:WORK_PACKAGE|ARBEITSPAKET):[^\n]*\n/, '').trim(),
      sourceId: row.event, headVersion: row.head_version,
      scopeId: role, keys: [row.key.split('/').slice(1).join('/')],
      observedAt: row.observed_at.toISOString(), validFrom: row.valid_from?.toISOString(),
      validUntil: row.valid_until?.toISOString(), authority: row.authority, row,
    }))
    const current = admitted.find(item => item.row.key === rule_key && item.row.event === event_id)
    if (!current) return fail('RULE_HEAD_NOT_CURRENT', 409)
    const vectors = new Map<string, number>()
    let after: string | null = null
    do {
      const page = await readMemoryNeighborPairsPage(this.db, tenantId, [current.unitId], admitted.map(item => item.unitId), after, true)
      for (const pair of page.rows) if (!vectors.has(pair.other_id)) vectors.set(pair.other_id, pair.cosine)
      after = page.next
    } while (after)
    const source = { tenantId, requestedByUserId: userId, threadId: current.row.subject,
      runId: randomUUID(), turnId: current.unitId, userMessageId: knowledgeDoorObjectId('dev_ledger_event', event_id) }
    const { selected, direct, screened, unresolved } = await selectRulePredecessors({
      current, admitted, vectors, discover: input => discoverRuleProperties(source, input, signal),
    })
    // Incomplete evidence cannot establish a relationship or authorize an effect.
    const judgments = []
    const superseded: string[] = [], pending = unresolved.map(item => item.row.key)
    for (const item of unresolved) judgments.push({
      unit_id: current.unitId, other_id: item.unitId, rule_key: item.row.key, relation: 'uncertain',
      action: 'contest', reason: 'KNOWLEDGE_INCOMPLETE_SOURCE', open_conflict: true,
      ask_before_action: true, judgment_source: 'source_validation',
    })
    const unchanged = (row: typeof rows[number], expected: typeof rows[number]) =>
      row.id === expected.id && row.event === expected.event && row.key === expected.key &&
      row.head_version === expected.head_version && row.assessment_id === expected.assessment_id &&
      row.authority === expected.authority && row.observed_at.getTime() === expected.observed_at.getTime() &&
      row.text === expected.text && row.truncated === expected.truncated
    for await (const { other, verdict, receipt, split } of reviewPredecessors({
      judge, source, original: current.renderedSentence, current, admitted: selected, vectors,
      nominated: new Set(selected.map(item => item.unitId)), ruleScope: role, signal,
      beforeJudge: async other => {
        const live = await this.pointTransaction(db => active(db, [current.unitId, other.unitId], Boolean(this.db.isTransaction)))
        if (live.length !== 2 || !live.every(r => unchanged(r, (r.id === current.unitId ? current : other).row)))
          fail('RULE_HEAD_CHANGED', 409)
      },
    })) {
      signal?.throwIfAborted()
      if (receipt.open_conflict) pending.push(other.row.key)
      else if (verdict.action === 'supersede') {
        await this.db.transaction().execute(async db => {
          const pair = await withPointVisibility(db, () => active(db, [current.unitId, other.unitId]))
          if (pair.length !== 2 || !pair.every(r => !r.truncated &&
              unchanged(r, (r.id === current.unitId ? current : other).row)))
            return fail('RULE_HEAD_CHANGED', 409)
          const store = new AtomicUnitStore(new KyselyAtomicUnitPersistenceAdapter(db as never, {
            readSourcePolicy: async () => undefined, readOriginFence: async () => ({}),
          }))
          const successor = await store.transaction(tx => tx.getUnit(current.unitId))
          const qualifiers = (successor?.qualifiers as DevStatement | undefined)?.fields
          if (!successor || !qualifiers || successor.subject.objectRefId !== current.row.subject) return fail('RULE_HEAD_CHANGED', 409)
          if (split) {
            const { retainAgreementParts } = await import('../../db/repositories/atomicUnitGovernance')
            receipt.retained_unit_ids = await retainAgreementParts(db, {
              tenantId, targetId: other.unitId, reasonCode: verdict.reasonCode,
            }, stableOperationId('knowledge-retain-v1', [other.unitId, current.unitId]),
            split.retained, split.replaced, { original: other.renderedSentence, sourceText: other.row.text })
          }
          await this.linkExistingSuccessor(db, store, tenantId, userId, successor, successor.subject,
            { label: 'dev.rule', qualifiers, observed_at: current.observedAt }, [{ id: other.unitId }], JSON.stringify(receipt), verdict)
          signal?.throwIfAborted()
        })
        superseded.push(other.row.key)
      }
      judgments.push({ ...receipt, rule_key: other.row.key })
    }
    return { found: judgments.length, superseded, pending, neighbor_judgments: judgments,
      discovery: { admitted: admitted.length - 1, direct, screened, selected: selected.length, unresolved: unresolved.length } }
  }
  async supersede(input: unknown) {
    if ((input as {schema?:unknown} | null)?.schema !== 'sara.knowledge-door.booking-correction.v1')
      return this.write(input, true)
    const parsed = z.object({
      schema:z.literal('sara.knowledge-door.booking-correction.v1'), category:z.literal('dev'),
      unit_id:z.string().uuid(), corrected_sequence:z.number().int().positive(), expected_sequence:z.number().int().positive(),
      source_event:eventId, reason_text:z.string().trim().min(1), original_event:eventId,
      action:z.enum(['superseded','expired','supersession_note']),
      successor_id:z.string().uuid().optional(), continuing_unit_id:z.string().uuid().optional(),
    }).strict().safeParse(input)
    if (!parsed.success) return fail('SCHEMA_INVALID')
    const b = parsed.data
    const note = b.action === 'supersession_note', expiry = b.action === 'expired'
    if (expiry === Boolean(b.successor_id) || (b.continuing_unit_id && b.action !== 'superseded'))
      return fail('INVALID_CORRECTION_TARGET')
    const actor = getDatabaseTenantContext()
    if (!actor?.tenantId || !actor.userId) return fail('KNOWLEDGE_DOOR_ACTOR_UNAVAILABLE',503)
    const {tenantId,userId} = actor
    const execute = async (db: Kysely<Database>) => {
      await this.requireWriteMembership(db,tenantId,userId)
      const workspace = TENANT_WORKSPACE_KEY
      const ids = [b.unit_id,...(b.successor_id?[b.successor_id]:[]),...(b.continuing_unit_id?[b.continuing_unit_id]:[])]
      const units = await readKnowledge('unit').selectAs(db, 'u').select(['id','dev_rule_key','observed_at',
        sql<string>`u.qualifiers_json #>> '{fields,event_id}'`.as('event'),
        sql<Date|null>`((substring(u.value_json->>'value' from '(?:^|\\n)(?:GILT BIS|VALID_UNTIL):[ ]*([0-9]{4}-[0-9]{2}-[0-9]{2})')::date + 1)::timestamp at time zone 'Europe/Vienna')`.as('expires')])
        .where('u.tenant_id','=',tenantId).where('u.workspace_key','=',workspace).where('u.id','in',ids)
        .where('u.label_key','=','dev.rule').where(sql<boolean>`public.atomic_unit_visible_v1(u.tenant_id,u.workspace_key,u.id)`)
        .orderBy('u.id').execute()
      const unit = units.find(u=>u.id===b.unit_id), source = units.find(u=>u.id===(b.successor_id ?? b.unit_id))
      if (!unit || !source || !unit.dev_rule_key || units.length!==ids.length || unit.event!==b.original_event ||
        source.event!==b.source_event || units.some(u=>u.dev_rule_key?.split('/')[0]!==unit.dev_rule_key!.split('/')[0]))
        return fail('CORRECTION_SOURCE_CONFLICT',409)
      const store = new AtomicUnitStore(new KyselyAtomicUnitPersistenceAdapter(db as never,{
        readSourcePolicy:async()=>undefined,readOriginFence:async()=>({}),
      }))
      return store.transaction(async tx=>{
        const next = await tx.nextTransitionSequence(unit.id)
        const actorRef = await this.ensureTransitionActor(db,tenantId,userId)
        const transitions = readKnowledge('transition').select(db).where('tenant_id','=',tenantId)
          .where('workspace_key','=',workspace).where('unit_id','=',unit.id)
        const original = await transitions.selectAll().where('unit_sequence','=',String(b.corrected_sequence)).executeTakeFirst()
        if (!original || original.affected_head_key !== null || original.next_state !== (note ? 'superseded' : 'invalidated') ||
          (!note && original.transition_type !== 'user_retract') || (note && !original.superseding_unit_id))
          return fail('CORRECTION_SEQUENCE_CONFLICT',409)
        // Older withdrawals recorded the active state on the paired head transition.
        if (original.previous_state !== 'active') {
          if (note || original.previous_state !== 'inactive') return fail('CORRECTION_SEQUENCE_CONFLICT',409)
          const withdrawal = await transitions
            .select('id')
            .where('unit_sequence', '=', String(b.corrected_sequence + 1))
            .where('transition_type', '=', 'user_retract')
            .where('previous_state', '=', 'active')
            .where('next_state', '=', 'inactive')
            .where('affected_head_key', 'is not', null)
            .where('prior_head_unit_id', '=', unit.id)
            .where(sql<boolean>`transaction_at = (select transaction_at ${readKnowledge('transition', 'local').from}
              where tenant_id = ${tenantId} and workspace_key = ${workspace} and id = ${original.id})`)
            .executeTakeFirst()
          if (!withdrawal) return fail('CORRECTION_SEQUENCE_CONFLICT',409)
        }
        const operation = stableOperationId('knowledge-door-booking-correction',{tenantId,...b,actor:userId})
        const effective = expiry ? unit.expires : source.observed_at
        if (!effective || effective>await this.transactionTime(db) || effective<=unit.observed_at)
          return fail('CORRECTION_EFFECTIVE_TIME_INVALID',409)
        const replay = note ? (await sql`select 1 ${readKnowledge('supersession', 'local').from}
          where tenant_id=${tenantId} and unit_id=${unit.id} and corrected_sequence=${b.corrected_sequence}
          and decision_unit_id=${source.id} and source_event=${source.event} and reason_text=${b.reason_text}
          and actor_object_ref_id=${actorRef.objectRefId}`.execute(db)).rows.length :
          await transitions.select('id').where('transition_operation_id','=',operation).executeTakeFirst()
        if (replay) return {unit_id:unit.id,outcome:'exists'}
        if (next!==b.expected_sequence+1 || (await tx.listHeadsForUnit(unit.id)).some(h=>h.exposureState==='active'))
          return fail('CORRECTION_VERSION_CONFLICT',409)
        const last = await transitions.select(['unit_sequence','next_state']).where('affected_head_key','is',null)
          .orderBy('unit_sequence','desc').executeTakeFirst()
        if (Number(last?.unit_sequence)!==b.corrected_sequence) return fail('CORRECTION_STALE',409)
        for (const id of ids.filter(id=>id!==unit.id)) {
          const head = await readKnowledge('head').select(db).select('id').where('tenant_id','=',tenantId)
            .where('current_unit_id','=',id).where('exposure_state','=','active').forUpdate().executeTakeFirst()
          if (!head) return fail('CORRECTION_TARGET_INACTIVE',409)
        }
        if (note) {
          await sql`insert into atomic_unit_supersession_note (tenant_id,workspace_key,unit_id,corrected_sequence,
            decision_unit_id,source_event,reason_text,actor_type,actor_object_ref_id,effective_at)
            values (${tenantId},${workspace},${unit.id},${b.corrected_sequence},${source.id},${source.event},
            ${b.reason_text},'user',${actorRef.objectRefId},${effective})`.execute(db)
        } else {
          const correction = {corrected_sequence:b.corrected_sequence,source_event:b.source_event,
            original_event:b.original_event,continuing_unit_id:b.continuing_unit_id}
          await sql`insert into atomic_unit_transition (tenant_id,workspace_key,unit_id,unit_sequence,
            previous_state,next_state,transition_type,reason_code,reason_text,actor_type,actor_object_ref_id,
            superseding_unit_id,transition_operation_id,effective_at,correction_json)
            values (${tenantId},${workspace},${unit.id},${next},'invalidated',${b.action},'booking_correction',
            'WRONG_RETRACTION',${b.reason_text},'user',${actorRef.objectRefId},${b.successor_id??null},
            ${operation},${effective},${JSON.stringify(correction)}::jsonb)`.execute(db)
        }
        return {unit_id:unit.id,outcome:b.action}
      })
    }
    return this.db.isTransaction ? execute(this.db) : this.db.transaction().execute(execute)
  }


  async retract(input: unknown) {
    const parsed = retractBody.safeParse(input)
    if (!parsed.success) return fail('SCHEMA_INVALID')
    const actor = getDatabaseTenantContext()
    if (!actor?.tenantId || !actor.userId) return fail('KNOWLEDGE_DOOR_ACTOR_UNAVAILABLE', 503)
    const { tenantId, userId } = actor
    const { target, occurred_at: occurredAt, idempotency_key: key } = parsed.data
    // The verified ledger ingress expresses an explicit withdrawal of development knowledge.
    // The body supplies neither actor nor authority.
    const verdict = decideKnowledgeReplacement({ relation: 'forget', incomingAuthority: 'user_explicit' })
    if (verdict.action !== 'retract' || !verdict.transition) return fail(verdict.reasonCode, 409)
    const transitionType = verdict.transition
    const workspaceKey = TENANT_WORKSPACE_KEY
    const operationId = stableOperationId('knowledge-door-retract-v1', { tenantId, key })

    const execute = async (db: Kysely<Database>) => {
      const membership = await db.selectFrom('user_roles').select('role').where('tenant_id', '=', tenantId)
        .where('user_id', '=', userId).where('role', 'in', ['admin', 'user']).executeTakeFirst()
      if (!membership) return fail('KNOWLEDGE_DOOR_ACTOR_UNAVAILABLE', 503)
      const targets = await developmentRelationTargets(db, tenantId, workspaceKey, target)
        .$if('source_event' in target, query => query.where('u.creation_origin_kind', '!=', 'retained_rule')).execute()
      if (!targets.length) return fail('RETRACT_TARGET_NOT_FOUND')
      if (targets.length !== 1) return fail('RETRACT_TARGET_AMBIGUOUS', 409)
      const unitId = targets[0]!.id
      const fields = (targets[0]!.qualifiers_json as DevStatement | null)?.fields
      if (fields?.part_number === 1) {
        for (const id of await this.statementParts(db,tenantId,unitId))
          await new KnowledgeDoorService(db).retract({ ...parsed.data, target:{unit_id:id},
            idempotency_key: stableOperationId('knowledge-part-retract', {key,id}) })
      }
      await sql`SELECT pg_advisory_xact_lock(hashtextextended(${operationId}, 0))`.execute(db)
      await sql`SELECT pg_advisory_xact_lock(hashtextextended(${JSON.stringify(['knowledge-door-target', tenantId, unitId])}, 0))`.execute(db)
      const transitions = readKnowledge('transition').select(db)
        .where('tenant_id', '=', tenantId).where('workspace_key', '=', workspaceKey)
        .where('affected_head_key', 'is', null)
      const result = (outcome: 'retracted' | 'exists') => ({
        schema: 'sara.knowledge-door.result.v1' as const, outcome, status: 'retracted' as const,
        unit_id: unitId, reason_codes: [verdict.reasonCode],
      })
      const replay = await transitions.select(['unit_id',
        sql<boolean>`effective_at = ${occurredAt}::timestamptz`.as('same_time')])
        .where('transition_operation_id', '=', operationId).where('transition_type', '=', transitionType).executeTakeFirst()
      if (replay) {
        if (replay.unit_id !== unitId || !replay.same_time) return fail('IDEMPOTENCY_CONFLICT', 409)
        return result('exists')
      }

      const store = new AtomicUnitStore(new KyselyAtomicUnitPersistenceAdapter(db as never, {
        readSourcePolicy: async () => undefined, readOriginFence: async () => ({}),
      }))
      return store.transaction(async tx => {
        // Take the store's unit sequence lock before reading lifecycle or head fences.
        let sequence = await tx.nextTransitionSequence(unitId)
        const latest = await transitions.select('next_state').where('unit_id', '=', unitId)
          .orderBy('unit_sequence', 'desc').executeTakeFirst()
        if (latest?.next_state !== 'active' && latest?.next_state !== 'inactive' && latest?.next_state !== 'contradicted')
          return fail('RETRACT_TARGET_NOT_CURRENT', 409)
        const heads = await tx.listHeadsForUnit(unitId)
        const now = await this.transactionTime(db)
        const transition = { tenantId, workspaceKey, unitId, transitionType, reasonCode: verdict.reasonCode,
          actorType: 'deterministic_runtime', effectiveAt: occurredAt, createdAt: now }

        // As with an owned chat note, the root retirement is invalidated and each head is inactive.
        await tx.appendTransition({ ...transition, id: stableOperationId('atomic-unit-transition-row-v1', operationId),
          operationId, sequence: sequence++, previousState: latest.next_state, nextState: 'invalidated' })
        for (const head of heads) {
          const headOperationId = stableOperationId('knowledge-door-retract-head-v1', { operationId, head: head.key.headKeyHash })
          await tx.appendTransition({ ...transition, id: stableOperationId('atomic-unit-transition-row-v1', headOperationId),
            operationId: headOperationId, sequence: sequence++, previousState: 'active', nextState: 'inactive',
            headKey: head.key, priorHeadUnitId: unitId, priorAssessmentId: head.currentAssessmentId,
            priorContradictionGroupId: head.contradictionGroupId, priorHeadExposureState: head.exposureState,
            nextHeadExposureState: 'inactive', expectedHeadVersion: head.headVersion, resultingHeadVersion: head.headVersion + 1 })
          const cleared = await tx.compareAndSetHead({ key: head.key, expectedVersion: head.headVersion,
            next: { exposureState: 'inactive', winningOperationId: headOperationId, updatedAt: now } })
          if (!cleared) return fail('RETRACT_HEAD_CONFLICT', 409)
        }
        return result('retracted')
      })
    }

    return this.db.isTransaction ? execute(this.db) : this.db.transaction().execute(execute)
  }

  private async expireRule(db: Kysely<Database>, tenantId: string, unitId: string) {
    const store = new AtomicUnitStore(new KyselyAtomicUnitPersistenceAdapter(db as never, {
      readSourcePolicy: async () => undefined, readOriginFence: async () => ({}),
    }))
    await store.transaction(async tx => {
      let sequence = await tx.nextTransitionSequence(unitId)
      const unit = await tx.getUnit(unitId)
      const now = await this.transactionTime(db)
      if (!unit || unit.tenantId !== tenantId || unit.labelKey !== 'dev.rule' || !unit.validUntil ||
          unit.validUntil > now || (await tx.getLatestTransition(unitId))?.nextState !== 'active') return
      const common = {tenantId, workspaceKey:TENANT_WORKSPACE_KEY, unitId, transitionType:'expired',
        reasonCode:'VALIDITY_ENDED', actorType:'deterministic_runtime', effectiveAt:unit.validUntil, createdAt:now}
      for (const head of await tx.listHeadsForUnit(unitId)) {
        if (head.exposureState !== 'active' || head.currentUnitId !== unitId) continue
        const operationId = stableOperationId('rule-expired-head',{unitId,key:head.key.headKeyHash})
        await tx.appendTransition({...common,id:randomUUID(),operationId,sequence:sequence++,nextState:'inactive',
          headKey:head.key,priorHeadUnitId:unitId,priorAssessmentId:head.currentAssessmentId,
          priorHeadExposureState:'active',nextHeadExposureState:'inactive',expectedHeadVersion:head.headVersion,
          resultingHeadVersion:head.headVersion+1})
        if (!await tx.compareAndSetHead({key:head.key,expectedVersion:head.headVersion,
          next:{exposureState:'inactive',winningOperationId:operationId,updatedAt:now}})) return fail('EXPIRE_HEAD_CONFLICT',409)
      }
      await tx.appendTransition({...common,id:randomUUID(),operationId:stableOperationId('rule-expired',{unitId}),
        sequence,previousState:'active',nextState:'expired'})
    })
  }

  async object(input: unknown) {
    const rules = z.object({ schema:z.literal('sara.knowledge-door.rules.v1'),category:z.literal('dev'),
      keys:z.array(z.string().min(1).max(200)).min(1) }).strict().safeParse(input)
    if (rules.success) {
      const actor = getDatabaseTenantContext()
      if (!actor?.tenantId || !actor.userId) return fail('KNOWLEDGE_DOOR_ACTOR_UNAVAILABLE',503)
      const {tenantId,userId} = actor
      const read = async (db: Kysely<Database>) => {
        await this.requireWriteMembership(db,tenantId,userId)
        const records = (await sql<{unit_id:string;state:string;valid_until:Date|null;effective_at:Date;transaction_at:Date}>`
          /* named_plan:knowledge_rule_status_v1 */
          select u.id unit_id,u.dev_rule_key rule_key,u.qualifiers_json #>> '{fields,event_id}' event_id,
            coalesce(u.valid_until,case when t.next_state='expired' then t.effective_at end) valid_until,
            t.next_state state,t.superseding_unit_id,t.reason_text,t.effective_at,t.transaction_at,t.correction_json,
            t.correction_json->>'continuing_unit_id' continuing_unit_id, continuing.dev_rule_key continuing_key,
            (select to_jsonb(n) || jsonb_build_object('decision_key',d.dev_rule_key) ${readKnowledge('supersession', 'local').from} n
              ${readKnowledge('unit', 'local').join} d on d.tenant_id=n.tenant_id and d.id=n.decision_unit_id
              where n.tenant_id=u.tenant_id and n.unit_id=u.id and n.corrected_sequence=t.unit_sequence) supersession_note,
            successor.dev_rule_key successor_key
          ${readKnowledge('unit').from} u
          join lateral (select tr.*, (tr.correction_json->>'continuing_unit_id')::uuid as continuing_id
            ${readKnowledge('transition', 'local').from} tr where tr.tenant_id=u.tenant_id
            and tr.workspace_key=u.workspace_key and tr.unit_id=u.id
            and (tr.next_state <> 'inactive' or tr.affected_head_key is null)
            order by tr.unit_sequence desc limit 1) t on true
          left ${readKnowledge('unit', 'local').join} successor on successor.tenant_id=u.tenant_id and successor.id=t.superseding_unit_id
            and CASE WHEN (SELECT current_user='sara_app' AND row_security_active('public.atomic_unit'::regclass))
              THEN true ELSE public.atomic_unit_visible_v1(successor.tenant_id,successor.workspace_key,successor.id) END
          left ${readKnowledge('unit', 'local').join} continuing on continuing.tenant_id=u.tenant_id and continuing.workspace_key=u.workspace_key
            and continuing.id=t.continuing_id and continuing.label_key='dev.rule'
            and CASE WHEN (SELECT current_user='sara_app' AND row_security_active('public.atomic_unit'::regclass))
              THEN true ELSE public.atomic_unit_visible_v1(continuing.tenant_id,continuing.workspace_key,continuing.id) END
          where u.tenant_id=${tenantId}::uuid and u.workspace_key=${TENANT_WORKSPACE_KEY}::uuid
            and coalesce(u.qualifiers_json #>> '{fields,part_number}','1')='1'
            and u.label_key='dev.rule' and u.dev_rule_key=any(${rules.data.keys}::text[])
            and CASE WHEN (SELECT current_user='sara_app' AND row_security_active('public.atomic_unit'::regclass))
              THEN true ELSE public.atomic_unit_visible_v1(u.tenant_id,u.workspace_key,u.id) END
          order by u.observed_at desc,u.created_at desc,u.id`.execute(db)).rows
        const due = records.filter(r=>r.state==='active' && r.valid_until && r.valid_until <= new Date())
        for (const r of due) {
          await this.expireRule(db,tenantId,r.unit_id)
          const latest = await readKnowledge('transition').select(db).select(['next_state','effective_at','transaction_at'])
            .where('tenant_id','=',tenantId).where('unit_id','=',r.unit_id).orderBy('unit_sequence','desc').executeTakeFirstOrThrow()
          r.state = latest.next_state
          r.effective_at = latest.effective_at
          r.transaction_at = latest.transaction_at
        }
        return { records: records.map(record => record.state === 'superseded' || record.state === 'expired'
          ? { ...record, retired_at: record.effective_at, retired_recorded_at: record.transaction_at }
          : record) }
      }
      return this.pointTransaction(read)
    }
    const parsed = z.object({
      schema: z.enum(['sara.knowledge-door.object.v1', 'sara.knowledge-door.ensure-file-object.v1']),
      category: z.literal('dev'),
      object: objectInput,
    }).strict().safeParse(input)
    if (!parsed.success) return fail('SCHEMA_INVALID')
    const { schema, object } = parsed.data
    if (!isDevelopmentSubjectType(object.object_type)) return fail('SCHEMA_INVALID')
    const actor = getDatabaseTenantContext()
    if (!actor?.tenantId || !actor.userId) return fail('KNOWLEDGE_DOOR_ACTOR_UNAVAILABLE', 503)
    if (schema === 'sara.knowledge-door.ensure-file-object.v1') {
      if (object.object_type !== 'dev_file') return fail('OBJECT_TYPE_NOT_IN_CATEGORY')
      return this.ensureFileObject(actor.tenantId, actor.userId, object.key)
    }
    const result = await new KnowledgeAtomicReadGateway(this.db).read({ tenantId: actor.tenantId,
      userId: actor.userId, objectType: object.object_type, objectId: object.key, category: 'dev', sourceState: 'auto' })
    return { object_ref: `${object.object_type}:${object.key}`, found: result !== null,
      records: result?.records ?? [], examined_count: result?.examinedCount ?? 0,
      omitted_count: result?.omittedCount ?? 0, complete: (result?.omittedCount ?? 0) === 0,
      ...(result?.embeddingCoverage ? { embedding_coverage: result.embeddingCoverage } : {}),
      source_state: result?.sourceState ?? null, revision: result?.revision ?? null }
  }

  async search(input: unknown) {
    if (z.object({ schema: developmentKnowledgeBeforeActionSchema.shape.schema }).safeParse(input).success) {
      const request = developmentKnowledgeBeforeActionSchema.safeParse(input)
      if (!request.success) return fail('SCHEMA_INVALID')
      try {
        const runtimeTimings: Record<string, number> = {}
        return await withStepTimings(runtimeTimings, () =>
          readDevelopmentKnowledgeBeforeAction(this.db, request.data, undefined, undefined, runtimeTimings))
      } catch (error) {
        if (error instanceof DevelopmentKnowledgeAccessDeniedError) return fail('DEVELOPMENT_KNOWLEDGE_ACCESS_DENIED', 403)
        if (error instanceof ReadCursorStaleError) return fail('DEVELOPMENT_KNOWLEDGE_STALE_AFTER_REF', 409)
        throw error
      }
    }
    const parsed = z.object({ schema: z.literal('sara.knowledge-door.search.v1'), category: z.literal('dev'),
      question: z.string().min(1).max(500), source_state: z.literal('inactive').optional(),
      similar: z.literal(true).optional(), after_ref: z.string().min(1).optional() }).strict().safeParse(input)
    if (!parsed.success || !parsed.data.question.trim() || (parsed.data.after_ref && !parsed.data.similar))
      return fail('SCHEMA_INVALID')
    const actor = getDatabaseTenantContext()
    if (!actor?.tenantId || !actor.userId) return fail('KNOWLEDGE_DOOR_ACTOR_UNAVAILABLE', 503)
    const { question, source_state: sourceState, similar, after_ref: after, ...schema } = parsed.data
    const gateway = new KnowledgeAtomicReadGateway(this.db)
    const scope = { tenantId: actor.tenantId,
      userId: actor.userId, question, category: 'dev', sourceState: sourceState ?? 'auto',
      developmentSimilarCountOnMiss: true as const,
      ...(sourceState === 'inactive' ? { developmentRelevance: 'planner' as const } : {}) } as const
    const similarRequest = { ...schema, question, ...(sourceState ? { source_state: sourceState } : {}), similar: true as const }
    const timings: Record<string, number> = {}
    const result = await withStepTimings(timings, () =>
      gateway.read(similar ? { ...scope, developmentSimilar: true } : scope))
    const vocabularySpan = 'knowledge.atomic.vocabulary_match_ms'
    const route = result?.queryRoute ?? classifyDevelopmentQuestion(question).route
    const allRecords = result?.records ?? []
    let records = allRecords
    let remaining = 0
    let continuation
    if (similar) {
      const claims = { scope: { tenantId: actor.tenantId, actorId: actor.userId }, adapter: 'knowledge' as const,
        shape: 'knowledge.development_similar', binding: readCursorBinding(similarRequest), revision: result?.revision }
      let afterRef: string | undefined
      if (after) {
        try {
          const position = openReadCursor({ ...claims, token: after, field: 'after_ref' })
          if (typeof position !== 'string') return fail('STALE_CURSOR', 409)
          afterRef = position
        } catch (error) {
          if (error instanceof ReadCursorStaleError) return fail('STALE_CURSOR', 409)
          throw error
        }
      }
      const page = pageDevelopmentCandidates(allRecords, { afterRef, characters: TOOL_BROKER_RUN_RESULT_MAX_BYTES,
        lineCharacters: record => Buffer.byteLength(JSON.stringify(record), 'utf8') })
      if (!page) return fail('STALE_CURSOR', 409)
      records = page.records
      remaining = page.remaining
      if (page.nextRef) continuation = { page: { count: remaining, path: searchPath,
        request: { ...similarRequest, after_ref: sealReadCursor({ ...claims, position: page.nextRef }) } } }
    }
    let noExactHits
    if ((!similar && !records.length) || (similar && result?.developmentSimilarCount == null)) {
      // Identifier search keeps its existing ranking. Only a miss asks for the available meaning matches.
      const count = result?.developmentSimilarCount ?? null
      const commandQuestion = question.replace(/["\\$`]/gu, '\\$&')
      noExactHits = { line: count === null ? 'keine exakten Treffer: Bedeutungssuche nicht verfügbar'
        : `keine exakten Treffer: ${count} ähnliche Einträge nach Bedeutung, lesen mit sara-hm search --similar "${commandQuestion}"`,
        similar_count: count, read: { path: searchPath, request: similarRequest } }
    }
    const omitted = (result?.omittedCount ?? 0) + remaining
    return { found: result !== null, records, examined_count: result?.examinedCount ?? 0,
      omitted_count: omitted, complete: omitted === 0, query_route: route,
      runtime_timings: { [vocabularySpan]: timings[vocabularySpan] ?? null },
      ...(noExactHits ? { no_exact_hits: noExactHits } : {}),
      ...(continuation ? { continuation } : {}),
      ...(!similar && route === 'sentence' && result?.embeddingCoverage?.missing !== 0
        ? { unassessed_text_read: { path: searchPath, request: similarRequest } } : {}),
      embedding_coverage: result?.embeddingCoverage ?? { status: 'unknown', indexed: null, eligible: null,
        missing: null, reason: 'ADMITTED_POPULATION_UNAVAILABLE' },
      source_state: result?.sourceState ?? null, revision: result?.revision ?? null }
  }

  /** The route establishes the verified owner delegate's tenant context before calling this reader. */
  async searchOwner({ question, cursor }: { question: string; cursor?: string }) {
    const actor = getDatabaseTenantContext()
    if (!actor?.tenantId || !actor.userId) return fail('KNOWLEDGE_DOOR_ACTOR_UNAVAILABLE', 503)
    const { createDefaultReadAdapterRegistry, readWorkspaceDomain } = await import('../read-adapters/ReadAdapterRegistry')
    try {
      return await readWorkspaceDomain(createDefaultReadAdapterRegistry(this.db), toWorkspaceReadAdapterInput({
        tenantId: actor.tenantId,
        userId: actor.userId,
        workspace: {
          domain: 'knowledge', read_mode: 'search', answer_contract: 'verify',
          question, knowledge_cursor: cursor,
        },
      }))
    } catch (error) {
      if (!(error instanceof ReadAdapterRequestError)) throw error
      if (error.code === 'stale_cursor') return fail('STALE_CURSOR', 409)
      if (error.code === 'invalid_request') return fail('SCHEMA_INVALID')
      return fail('KNOWLEDGE_DOOR_SEARCH_UNAVAILABLE', 404)
    }
  }

  private parse(input: unknown, replacing: boolean): Body {
    const parsed = baseBody.safeParse(input)
    if (!parsed.success) return fail('SCHEMA_INVALID')
    const body = parsed.data
    if (body.schema !== `sara.knowledge-door.${replacing ? 'supersede' : 'propose'}.v1`) return fail('SCHEMA_INVALID')
    if (!(KNOWLEDGE_DOOR_WRITE_CATEGORIES as readonly string[]).includes(body.category)) return fail('CATEGORY_NOT_WRITABLE')
    if (!body.label.startsWith(`${body.category}.`)) return fail('LABEL_NOT_IN_CATEGORY')
    const definition = getAtomicLabelDefinition(body.label, 1)
    if (!definition) return fail('UNKNOWN_LABEL')
    if (!definition.allowed_unit_types.includes(body.unit_type as never)) return fail('UNIT_TYPE_NOT_ALLOWED')
    if (![body.subject, ...body.links].every(ref => isDevelopmentSubjectType(ref.object_type)) || body.source.object_type !== 'dev_ledger_event') return fail('OBJECT_TYPE_NOT_IN_CATEGORY')
    if (body.value.length < 1 || body.value.length > 8192) return fail('VALUE_TOO_LONG')
    if (!replacing && (body.supersedes !== undefined || body.supersede_reason !== undefined || body.qualifiers.supersedes_unit_ids !== undefined || body.qualifiers.supersede_reason !== undefined)) return fail('USE_SUPERSEDE_ROUTE')
    if (replacing && !body.supersedes) return fail('SCHEMA_INVALID')
    return body
  }

  private async write(input: unknown, replacing: boolean) {
    const body = this.parse(input, replacing)
    const actor = getDatabaseTenantContext()
    if (!actor?.tenantId || !actor.userId) return fail('KNOWLEDGE_DOOR_ACTOR_UNAVAILABLE', 503)
    const tenantId = actor.tenantId, userId = actor.userId
    const { part_number: part = 1, part_count: count = 1, event_id: event } = body.qualifiers
    if (part > count || (body.qualifiers.part_number === undefined) !== (body.qualifiers.part_count === undefined) || (count > 1 && (body.source.key !== event ||
        body.idempotency_key !== (part === 1 ? event : event + '#' + part) || (part > 1 && replacing))))
      return fail('INVALID_STATEMENT_PART')
    const execute = async (db: Kysely<Database>) => {
      await this.requireWriteMembership(db, tenantId, userId)
      const ruleKey = body.label === 'dev.rule' ? body.qualifiers.rule_key : undefined
      const withdrawal = ruleKey !== undefined && body.qualifiers.withdrawn === true
      const issueKey = body.label === 'dev.issue' && (body.qualifiers.kind === 'issue' || body.qualifiers.kind === 'fix')
        ? body.qualifiers.issue_id : undefined
      if (issueKey) {
        // An issue and its fix can be filed under different subjects.
        await sql`SELECT pg_advisory_xact_lock(hashtextextended(${JSON.stringify(['knowledge-door-issue', tenantId, issueKey])}, 0))`.execute(db)
      }
      const lock = ruleKey
        ? ['knowledge-door-dev-rule', tenantId, ruleKey]
        : ['knowledge-door', tenantId, body.label, body.subject.object_type, body.subject.key]
      await sql`SELECT pg_advisory_xact_lock(hashtextextended(${JSON.stringify(lock)}, 0))`.execute(db)
      const source = await this.ensureObject(db, tenantId, userId, body.source)
      const subject = await this.ensureObject(db, tenantId, userId, body.subject)
      const linkObjects = (unitId: string, objects: readonly AtomicObjectRef[], operationId?: string) => {
        const subjects = [subject, ...objects.filter(o => o.objectRefId !== subject.objectRefId)]
        return new AtomicUnitObjectLinkStore(db).link(subjects.map(link => ({
          tenantId, workspaceKey: TENANT_WORKSPACE_KEY, unitId, objectRefId: link.objectRefId, role: 'about',
        })), { origin: 'materialization', operationId })
      }
      const priorSources = await readKnowledge('source').selectAs(db, 'ds')
        .innerJoin(readKnowledge('unit').as('u'), 'u.id', 'ds.unit_id')
        .select(['u.id', 'u.qualifiers_json']).distinct()
        .where('ds.tenant_id', '=', tenantId).where('ds.workspace_key', '=', TENANT_WORKSPACE_KEY)
        .where('ds.source_object_ref_id', '=', source.objectRefId)
        .where('u.creation_origin_kind', '!=', 'retained_rule')
        .where('u.label_key', '=', body.label).where('u.subject_object_ref_id', '=', subject.objectRefId)
        .where(sql<boolean>`coalesce((u.qualifiers_json #>> '{fields,part_number}')::int,1)=${part}`)
        .execute()
      if (priorSources.length > 1) return fail('IDEMPOTENCY_CONFLICT', 409)
      const priorSource = priorSources[0]
      const priorFields = (priorSource?.qualifiers_json as DevStatement | null)?.fields
      if (!replacing && body.label === 'dev.issue' && priorFields?.issue_id && body.qualifiers.issue_id && priorFields.issue_id !== body.qualifiers.issue_id)
        return fail('IDEMPOTENCY_CONFLICT', 409)
      const runtime = createAtomicUnitFingerprintRuntime(db, undefined, 'single-write')
      await runtime.ensureTenantKey(tenantId)
      const subjectLogical: ObjectRef = { tenant_id: tenantId, object_type: body.subject.object_type as DoorObjectType, object_id: subject.objectId }
      const sourceLogical: ObjectRef = { tenant_id: tenantId, object_type: 'dev_ledger_event', object_id: source.objectId }
      const primary = { class: 'object' as const, ref: subjectLogical }
      const definition = getAtomicLabelDefinition(body.label, 1)!
      const cardinality = definition.cardinality
      const rootKey = cardinality.kind === 'single_current' ? cardinality.key : cardinality.kind === 'multi_current'
        ? body.label === 'dev.rule' ? body.qualifiers.rule_key : body.qualifiers.issue_id : undefined
      const cardinalityKey = rootKey && part > 1 ? rootKey + '#' + part : rootKey
      const adapter = new KyselyAtomicUnitPersistenceAdapter(db as never, {
        readSourcePolicy: async ({ tenantId: checkedTenant, source: checked }) => {
          const row = await db.selectFrom('object_ref').select(['source_version', 'source_hash', 'deleted_at', 'no_ai_usage', 'visibility_scope'])
            .where('tenant_id', '=', checkedTenant).where('id', '=', checked.object.objectRefId).executeTakeFirst()
          return row ? { exists: true, visible: row.visibility_scope === 'tenant', deleted: Boolean(row.deleted_at), noAiUsage: row.no_ai_usage,
            sourceVersion: String(row.source_version), sourceHash: row.source_hash, policyVersion: 1 } : undefined
        }, readOriginFence: async () => ({}),
      })
      const store = new AtomicUnitStore(adapter)
      const incomingIssue = !replacing && issueKey === event && body.source.key === event && body.qualifiers.kind === 'issue'
      // Keep the fix on its own head. Backdated issues only contribute history.
      const fixRow = incomingIssue ? await readKnowledge('head').selectAs(db, 'h')
        .innerJoin(readKnowledge('unit').as('u'), join => join.onRef('u.tenant_id', '=', 'h.tenant_id')
          .onRef('u.workspace_key', '=', 'h.workspace_key').onRef('u.id', '=', 'h.current_unit_id'))
        .select('u.id').where('h.tenant_id', '=', tenantId).where('h.workspace_key', '=', TENANT_WORKSPACE_KEY)
        .where('h.label_key', '=', 'dev.issue').where('h.cardinality_key', '=', event).where('h.exposure_state', '=', 'active')
        .where('u.label_key', '=', 'dev.issue')
        .where(sql<boolean>`u.qualifiers_json #>> '{fields,kind}' = 'fix' and u.qualifiers_json #>> '{fields,issue_id}' = ${event}
          and public.atomic_unit_visible_v1(u.tenant_id, u.workspace_key, u.id)`)
        .orderBy('u.observed_at', 'desc').orderBy('u.id').executeTakeFirst() : undefined
      const existingFix = fixRow ? await store.transaction(tx => tx.getUnit(fixRow.id)) : undefined
      if (part > 1) {
        const activeFirstPart = sql<{ id: string }>`select u.id ${readKnowledge('source', 'local').from} d
          ${readKnowledge('unit', 'local').join} u on u.tenant_id=d.tenant_id and u.workspace_key=d.workspace_key and u.id=d.unit_id
          join lateral (select next_state, superseding_unit_id ${readKnowledge('transition', 'local').from} t where t.tenant_id=u.tenant_id
            and t.workspace_key=u.workspace_key and t.unit_id=u.id order by t.unit_sequence desc limit 1) state on true
          where d.tenant_id=${tenantId}::uuid and d.workspace_key=${TENANT_WORKSPACE_KEY}::uuid
            and d.source_object_ref_id=${source.objectRefId}::uuid and u.subject_object_ref_id=${subject.objectRefId}::uuid
            and u.label_key=${body.label} and u.qualifiers_json #>> '{fields,part_number}'='1'
            and u.qualifiers_json #>> '{fields,part_count}'=${String(count)}
            and u.qualifiers_json #>> '{fields,event_id}'=${event}
            and u.qualifiers_json #>> '{fields,rule_key}' is not distinct from ${ruleKey ?? null}::text
            and u.qualifiers_json #>> '{fields,issue_id}' is not distinct from ${body.qualifiers.issue_id ?? null}::text
            and (state.next_state='active' or (state.next_state='superseded'
              and state.superseding_unit_id=${existingFix?.id ?? null}::uuid and u.qualifiers_json #>> '{fields,kind}'='issue'))
            and public.atomic_unit_visible_v1(u.tenant_id,u.workspace_key,u.id)`
        const first = (await activeFirstPart.execute(db)).rows
        if (first.length !== 1) return fail('STATEMENT_SOURCE_NOT_ACTIVE', 409)
        // Atomic units are append-only. Serialize with lifecycle writers and recheck
        // admission in a fresh statement after any wait for their transaction.
        const firstId = first[0]!.id
        await store.transaction(tx => tx.nextTransitionSequence(firstId))
        const locked = (await activeFirstPart.execute(db)).rows
        if (locked.length !== 1 || locked[0]!.id !== firstId) return fail('STATEMENT_SOURCE_NOT_ACTIVE', 409)
      }
      if (cardinality.kind !== 'historical_event' && !cardinalityKey) return fail('CARDINALITY_KEY_REQUIRED')
      const headHash = await runtime.fingerprints.headKey({ tenantId, workspaceKey: TENANT_WORKSPACE_KEY,
        subject: subjectLogical, primaryScope: primary, labelKey: body.label, labelSemanticMajorVersion: 1,
        cardinalityKey: cardinalityKey ?? `historical:${body.idempotency_key}` })
      const headKey: AtomicUnitHeadKey = { tenantId, workspaceKey: TENANT_WORKSPACE_KEY, subject, primaryScope: subject,
        labelKey: body.label, labelMajorVersion: 1, cardinalityKey: cardinalityKey ?? '', headKeyHash: headHash.value }
      const sourceHash = createHash('sha256').update(`${body.source.object_type}:${body.source.key}`).digest('hex')
      const sourceContext: ResolvedAtomicUnitSourceContext = { sourceVersion: '1', sourceHash, observedAt: new Date(body.observed_at),
        sourceRole: 'origin', policyVersion: 1, policySnapshot: {}, exists: true, visible: true, deleted: false,
        noAiUsage: false, sensitivity: 'internal', trustTier: 'tenant_internal', visibilityScope: 'tenant',
        allowedUse: ['candidate_generation', 'context', 'retrieval', 'memory'] }
      const priorUnit = priorSource ? await store.transaction(tx => tx.getUnit(priorSource.id)) : undefined
      const currentHead = cardinalityKey ? await store.transaction(tx => tx.getHead(headKey)) : undefined
      const currentUnit = currentHead?.currentUnitId ? await store.transaction(tx => tx.getUnit(currentHead.currentUnitId!)) : undefined
      const currentAssessment = currentHead?.currentAssessmentId ? await readKnowledge('assessment').select(db).select('resolved_authority_class')
        .modifyFront(sql`/* named_plan:atomic_assessment_authority_v1 */`)
        .where('tenant_id', '=', tenantId).where('id', '=', currentHead.currentAssessmentId).executeTakeFirst() : undefined
      const value = redactSensitiveForPersistence(body.value) as string
      const ruleUpdateReason = ruleKey ? redactSensitiveForPersistence(body.supersede_reason ??
        `${body.qualifiers.is_test || /^TEST\b/.test(value) ? 'TEST: ' : ''}Neue Fassung derselben Quelle durch ${body.qualifiers.author}`) as string
        : undefined
      if (priorUnit && (priorUnit.value as { value?: string }).value !== value) return fail('IDEMPOTENCY_CONFLICT', 409)
      const sameRule = ruleKey && part === 1 ? await this.readRuleVersions(db, tenantId, ruleKey, body.observed_at) : []
      const outdated = sameRule.some(rule => (rule.exposure_state === 'active' || rule.withdrawn) &&
        (rule.newer || !withdrawal && rule.concurrent && (rule.subject_ref !== subject.objectRefId || rule.withdrawn))
        && (withdrawal || rule.subject_ref !== subject.objectRefId || rule.withdrawn))
      if (outdated) {
        return { schema: 'sara.knowledge-door.result.v1' as const, outcome: priorUnit ? 'exists' as const : 'held' as const,
          unit_id: priorUnit?.id ?? null, head_version: null, reason_codes: ['POSSIBLY_OUTDATED'], superseded: [], not_superseded: [] }
      }
      const predecessors = sameRule.filter(rule => rule.exposure_state === 'active' && rule.id !== priorUnit?.id &&
        (withdrawal || rule.subject_ref !== subject.objectRefId))
      const supersedeRuleSubjects = async (successorId: string) => {
        if (withdrawal || !predecessors.length) return []
        const successor = await store.transaction(tx => tx.getUnit(successorId))
        if (!successor) return fail('SUPERSEDE_SUCCESSOR_IMMUTABLE', 409)
        const superseded = []
        for (const predecessor of predecessors) {
          const verdict = decideKnowledgeReplacement({ relation: 'updates', incomingAuthority: 'source_explicit',
            targetAuthority: predecessor.resolved_authority_class ?? undefined,
            incomingSourceAt: body.observed_at, targetSourceAt: predecessor.observed_at })
          if (verdict.action !== 'supersede') continue
          await sql`SELECT pg_advisory_xact_lock(hashtextextended(${JSON.stringify(['knowledge-door-target', tenantId, predecessor.id])}, 0))`.execute(db)
          const removed = await store.transaction(async tx => {
            await tx.nextTransitionSequence(predecessor.id)
            if ((await tx.getLatestTransition(predecessor.id))?.nextState !== 'active') return false
            const target = await tx.getUnit(predecessor.id)
            if (!target) return false
            await applyExplicitKnowledgeReplacement({ transaction: tx, target, successor, verdict,
              effectiveAt: body.observed_at, now: await this.transactionTime(db), reasonText: ruleUpdateReason })
            if ((target.qualifiers as DevStatement | null)?.fields.part_count)
              await this.replaceStatementParts(db,{transaction:tx,target,successor,verdict,
                effectiveAt: body.observed_at, now: await this.transactionTime(db), reasonText: ruleUpdateReason})
            return true
          })
          if (removed) superseded.push({ unit_id: predecessor.id, transition_type: 'source_update', reason_code: verdict.reasonCode })
        }
        return superseded
      }
      const targets = replacing ? await this.resolveTargets(db, tenantId, body.supersedes!) : []
      const otherTargets = targets.filter(target => !sameRule.some(rule =>
        rule.id === target.id && rule.subject_ref !== subject.objectRefId))
      const retractRuleUnit = (unitId: string) => new KnowledgeDoorService(db).retract({
        schema: 'sara.knowledge-door.retract.v1', category: 'dev',
        target: { unit_id: unitId }, occurred_at: body.observed_at,
        idempotency_key: stableOperationId('knowledge-door-dev-rule-withdrawal-v1', { event: body.idempotency_key, unitId }),
      })
      const ledgerIssueFix = part === 1 && body.label === 'dev.issue' && body.qualifiers.kind === 'fix'
      // A replayed /propose can be the first time both sides exist (including Ledger regression issues).
      if (ledgerIssueFix && !replacing && issueKey && eventId.safeParse(issueKey).success) {
        const issues = await developmentRelationTargets(db, tenantId, TENANT_WORKSPACE_KEY, { source_event: issueKey })
          .where(sql<boolean>`u.qualifiers_json #>> '{fields,event_id}' = ${issueKey}
            and ((u.label_key='dev.issue' and u.qualifiers_json #>> '{fields,kind}'='issue'
              and u.qualifiers_json #>> '{fields,issue_id}'=${issueKey})
              or (u.label_key='dev.finding' and u.qualifiers_json #>> '{fields,kind}'='regression'))
            and (select t.next_state ${readKnowledge('transition', 'local').from} t where t.tenant_id=u.tenant_id
              and t.workspace_key=u.workspace_key and t.unit_id=u.id order by t.unit_sequence desc limit 1)='active'`)
          .execute()
        for (const issue of issues) if (issue.id !== currentUnit?.id) targets.push({ id: issue.id })
      }
      const explicitIssueFix = (replacing && Boolean(ruleKey)) || (ledgerIssueFix && targets.length > 0)
      const explicitReason = replacing
        ? redactSensitiveForPersistence(body.supersede_reason ?? `Kein Grund angegeben (Ledger-Eintrag ${body.qualifiers.event_id})`) as string
        : explicitIssueFix ? 'Resolved by the linked Ledger fix' : undefined
      const resolvesPriorIssue = ledgerIssueFix && priorFields?.kind === 'issue' && priorFields.issue_id === cardinalityKey
      if (replacing && priorUnit && cardinality.kind === 'historical_event' && priorFields?.supersedes_unit_ids) {
        if (priorUnit.tenantId !== tenantId || priorUnit.workspaceKey !== TENANT_WORKSPACE_KEY ||
            priorUnit.labelKey !== body.label || priorUnit.subject.objectRefId !== subject.objectRefId)
          return fail('SUPERSEDE_SUCCESSOR_IMMUTABLE', 409)
        return this.confirmHistoricalReplacement(db, tenantId, priorUnit, priorFields, body, targets, explicitReason!)
      }
      const links = await Promise.all(body.links.map(link => this.ensureObject(db, tenantId, userId, link)))
      if (replacing && priorUnit && !withdrawal && !resolvesPriorIssue) {
        const explicit = await this.linkExistingSuccessor(db, store, tenantId, userId, priorUnit, subject, body, otherTargets, explicitReason!)
        await linkObjects(priorUnit.id, links.filter(link => link.objectType === 'dev_file'))
        return { ...explicit, superseded: [...explicit.superseded, ...await supersedeRuleSubjects(priorUnit.id)] }
      }
      const recordedFix = async (unitId: string, operationId?: string) => {
        await linkObjects(unitId, links, operationId)
        return { schema: 'sara.knowledge-door.result.v1' as const, outcome: 'exists' as const,
          unit_id: unitId, head_version: currentHead?.currentUnitId === unitId ? currentHead.headVersion : null,
          reason_codes: ['KNOWLEDGE_SAME_MEANING'], superseded: [], not_superseded: [] }
      }
      // Reuse a fix proven by its derivation source, even if a later candidate replay was rejected.
      if (ledgerIssueFix && priorUnit && priorFields?.kind === 'fix' && priorFields.issue_id === cardinalityKey) {
        const receipt = await recordedFix(priorUnit.id)
        if (!targets.length) return receipt
        const visible = await developmentRelationTargets(db, tenantId, TENANT_WORKSPACE_KEY, { unit_id: priorUnit.id }).executeTakeFirst()
        if (!visible) return fail('SUPERSEDE_SUCCESSOR_IMMUTABLE', 409)
        return this.linkExistingSuccessor(db, store, tenantId, userId, priorUnit, subject,
          { ...body, observed_at: priorUnit.observedAt.toISOString() }, targets, explicitReason!)
      }
      const closeIssue = async (unitId: string, fix: AtomicUnitRecord, intake: 'historical' | 'replay') => {
        const qualifiers = (fix.qualifiers as DevStatement).fields
        const receipt = await this.linkExistingSuccessor(db, store, tenantId, userId, fix, fix.subject,
          { label: 'dev.issue', qualifiers, observed_at: fix.observedAt.toISOString() },
          [{ id: unitId, intake }], qualifiers.supersede_reason ?? 'Resolved by the linked Ledger fix')
        return { ...receipt, outcome: 'superseded' as const, unit_id: unitId, superseding_unit_id: fix.id }
      }
      if (existingFix && priorUnit && priorFields?.kind === 'issue' && priorFields.event_id === event) {
        const visible = await developmentRelationTargets(db, tenantId, TENANT_WORKSPACE_KEY, { unit_id: priorUnit.id }).executeTakeFirst()
        if (!visible) return fail('SUPERSEDE_TARGET_NOT_FOUND')
        await linkObjects(priorUnit.id, links)
        return closeIssue(priorUnit.id, existingFix, 'replay')
      }
      const equalValueIssueFix = ledgerIssueFix && (currentUnit?.value as { value?: string } | undefined)?.value === value
      const currentFields = (currentUnit?.qualifiers as DevStatement | undefined)?.fields
      const newParts = (count > 1 || (currentFields?.part_count ?? 1) > 1) && currentFields?.event_id !== event
      const confirmsResolvedIssue = !newParts && !replacing && equalValueIssueFix && currentFields?.kind === 'fix' && currentFields.issue_id === cardinalityKey
      const resolvesSameValue = equalValueIssueFix && !confirmsResolvedIssue
      let automaticReason: string | undefined
      if (!withdrawal && currentUnit && (currentUnit.value as { value?: string }).value !== value) {
        const verdict = decideKnowledgeReplacement({ relation: 'updates', incomingAuthority: 'source_explicit',
          targetAuthority: currentAssessment?.resolved_authority_class, incomingSourceAt: body.observed_at, targetSourceAt: currentUnit.observedAt })
        if (verdict.action === 'supersede') {
          const key = body.label === 'dev.card_state' ? `Karte ${body.subject.key}` : body.label === 'dev.rule' ? `Regel ${cardinalityKey}` : `Issue ${cardinalityKey}`
          automaticReason = ruleUpdateReason ?? `Neuere Aussage für ${body.label} ${key}`
        }
      }
      automaticReason = priorFields?.supersede_reason ?? automaticReason
      const qualifierFields = { ...body.qualifiers, ...(targets.length ? { supersedes_unit_ids: targets.map(t => t.id), supersede_reason: explicitReason } : automaticReason ? { supersede_reason: automaticReason } : {}) }
      const ownerAuthored = body.qualifiers.author_kind === 'owner'
      const provenance: AtomicEvidenceRefV1['provenance'] = {
        form: 'literal', origin: 'background_run', source: 'tool',
      }
      if (ownerAuthored && body.qualifiers.author_form === 'quoted') {
        provenance.source = 'agent'
        provenance.sender = { class: 'agent', role: 'planner' }
      } else if (ownerAuthored) {
        provenance.source = 'owner'
        provenance.origin = 'user_action'
      }
      const evidence: AtomicEvidenceRefV1 = { object: sourceLogical, locator: { type: 'event_record', event_ref: sourceLogical }, quote: value,
        source_version: '1', source_hash: sourceHash, role: 'supporting', observed_at: body.observed_at,
        visibility_scope: 'tenant', sensitivity: 'normal', trust_tier: 'tenant_internal',
        allowed_use: ['candidate_generation', 'context', 'retrieval', 'memory'],
        provenance }
      // Equal text can still resolve an issue. Keep the fix's own qualifiers, time and evidence.
      const sameMeaning = confirmsResolvedIssue ? currentUnit
        : existingFix || resolvesSameValue || resolvesPriorIssue ? undefined : priorUnit ??
        (!newParts && !withdrawal && currentUnit && (currentUnit.value as { value?: string }).value === value ? currentUnit : undefined)
      // Canonical UTC values keep the meaning schema's interval ordering independent of offsets.
      const from = sameMeaning ? sameMeaning.validFrom?.toISOString()
        : body.valid_from ? new Date(body.valid_from).toISOString() : undefined
      const until = sameMeaning ? sameMeaning.validUntil?.toISOString()
        : body.valid_until ? new Date(body.valid_until).toISOString() : undefined
      // Dated meaning must use the same observed-at representation when reloaded from storage.
      // Undated Ledger meanings originally retain the event's full timestamp precision.
      const observedAt = (confirmsResolvedIssue && !from && !until ? currentFields.occurred_at : undefined)
        ?? sameMeaning?.observedAt.toISOString()
        ?? (from || until ? sourceContext.observedAt.toISOString() : body.observed_at)
      const meaning: AtomicUnitCandidateV1['meaning'] = { subject: subjectLogical, label: { key: body.label, version: 1 },
        unit_type: body.unit_type as AtomicUnitCandidateV1['meaning']['unit_type'], value: { type: 'string', value },
        qualifiers: sameMeaning ? sameMeaning.qualifiers as AtomicUnitCandidateV1['meaning']['qualifiers']
          : { schema_id: 'dev_statement.v1', schema_version: 1, fields: qualifierFields },
        observed_at: observedAt,
        ...(from || until ? { valid_time: { from, until } } : {}) }
      const semantic = await runtime.fingerprints.semanticFingerprint({ tenantId, workspaceKey: TENANT_WORKSPACE_KEY, primaryScope: primary, meaning })
      // Historical intake has a distinct producer version. An earlier activation may already
      // have a terminal POSSIBLY_OUTDATED receipt for the same immutable Ledger event.
      const candidate: AtomicUnitCandidateV1 = { id: randomUUID(), tenant_id: tenantId, state: 'pending', meaning,
        scopes: { primary, additional: [] }, source_refs: [evidence], evidence_refs: [evidence], contradiction_refs: [],
        proposed_support: 'supported', confidence: { kind: 'deterministic' }, persistence_intent: 'object_scoped',
        origin: { kind: 'deterministic', key: 'dev-ledger-adapter', version: existingFix ? '2' : '1' }, semantic_fingerprint: semantic.value,
        idempotency_key: body.idempotency_key, reason_code: 'explicit_source_statement', limitations: [] }
      const validationContext = { mode: 'activation' as const, expected_tenant_id: tenantId, subject_resolution: 'resolved' as const,
        scope_resolution: 'resolved' as const, coverage: 'complete' as const, confirmation: 'system_confirmed' as const,
        actor_competent: true, evidence: { [evidenceRefAddress(evidence)]: { source_class: 'source_explicit' as const,
          freshness: 'current' as const, source_lineage: sourceHash, no_ai_usage: false, locator_valid: true } } }
      const validation = validateAtomicUnitCandidate(candidate, validationContext)
      if (!validation.ok) return fail(validation.reasons[0] ?? 'CANDIDATE_INVALID')
      // Candidate sealing is bounded by transaction_timestamp(), so creation must use the same database clock.
      const now = await this.transactionTime(db)
      const record = await new AtomicUnitCandidateRecordFactory(runtime.fingerprints).create({ candidate, tenantId,
        workspaceKey: TENANT_WORKSPACE_KEY, createdAt: now, expiresAt: new Date(now.getTime() + 30 * 86400000), inheritedPolicy: {}, originFence: {},
        resolveObjectRef: async ref => ref.object_type === subject.objectType && ref.object_id === subject.objectId ? subject
          : ref.object_type === source.objectType && ref.object_id === source.objectId ? source : undefined,
        resolveSourceContext: async ref => ref.object.object_id === source.objectId ? sourceContext : undefined })
      if (confirmsResolvedIssue && currentUnit) {
        const unitId = currentUnit.id
        const operationId = stableOperationId('knowledge-door-dev-issue-fix-source-v1', { unitId, source: source.objectRefId })
        const confirmed = await store.transaction(async tx => {
          await tx.nextTransitionSequence(unitId)
          const eligible = await tx.findEligibleUnitByFingerprint({ tenantId, workspaceKey: TENANT_WORKSPACE_KEY,
            semanticFingerprint: record.semanticFingerprint, incomingSourceRefIds: [source.objectRefId] })
          if (eligible?.id !== unitId || eligible.canonicalMeaningHash !== record.canonicalMeaningHash) return false
          // ensureObject already verified and locked the source. Store only its corroborating lineage.
          const lineage = { tenantId, workspaceKey: TENANT_WORKSPACE_KEY, unitId, operationId, createdAt: now }
          await tx.appendDerivation({ ...lineage, source: record.sources[0]! })
          await tx.appendEvidence({ ...lineage, evidence: record.evidence[0]! })
          return true
        })
        if (confirmed) return recordedFix(unitId, operationId)
      }
      if (withdrawal) {
        for (const predecessor of predecessors) await retractRuleUnit(predecessor.id)
      }
      const priorCandidate = await store.transaction(tx => tx.getCandidateByProducerKey(tenantId, TENANT_WORKSPACE_KEY, record.producerIdempotencyKey))
      const existed = Boolean(priorCandidate)
      const reconciler = new AtomicUnitReconciler(store, { resolve: () => ({ labelMajorVersion: 1, cardinality: cardinality.kind,
        cardinalityKey, targetHeadKeyHash: headHash.value, projectionDependencyKeyHashes: [], authorityPolicyVersion: 'source-observation-v1',
        labelPolicyVersion: '1', retentionClass: 'tenant_memory', sensitivity: 'normal' }) },
      { revalidateForCommit: async () => commitValidationFromCandidateValidation(validateAtomicUnitCandidate(candidate, validationContext)) },
      { resolve: async ({ currentUnit: current, duplicate }) => {
        const base = { activation: 'activate' as const, headAction: 'select' as const, strictWinner: true,
          reasonCodes: ['KNOWLEDGE_SOURCE_RECORDED'], authorityClass: 'source_explicit' as const, supportState: 'supported' as const,
          confirmationState: 'system_confirmed' as const, confidenceKind: 'deterministic' as const, limitations: [] }
        if (existingFix || cardinality.kind === 'historical_event') return { ...base, headAction: 'historical_only' as const }
        if (!current) return base
        const relation = !newParts && !resolvesSameValue && (current.value as { value?: string }).value === value ? 'same_as' : 'updates'
        const verdict = decideKnowledgeReplacement({ relation, incomingAuthority: 'source_explicit', targetAuthority: currentAssessment?.resolved_authority_class,
          incomingSourceAt: body.observed_at, targetSourceAt: current.observedAt })
        if (verdict.action === 'supersede') {
          // A fix on the same head records the transition that the explicit link will verify.
          const closesTarget = ledgerIssueFix && targets.some(target => target.id === current.id)
          return { ...base, headAction: 'supersede' as const, reasonCodes: [verdict.reasonCode],
            supersessionTransition: 'source_update' as const,
            supersessionReasonText: closesTarget || resolvesSameValue ? explicitReason ?? value : automaticReason,
            supersessionEffectiveAt: closesTarget ? body.observed_at : sourceContext.observedAt }
        }
        if (verdict.action === 'confirm' && duplicate?.id === current.id) return { ...base, reasonCodes: [verdict.reasonCode] }
        return { ...base, activation: 'abstain' as const, headAction: 'none' as const, strictWinner: false, reasonCodes: [verdict.reasonCode] }
      } }, { fingerprints: runtime.fingerprints, maxTransactionAttempts: 1 })
      const result = priorCandidate
        ? await reconciler.reconcile(priorCandidate.id)
        : await reconciler.intakeAndReconcile(record)
      if (!result.unitId) {
        // Keep the source marker and its prior retirements atomic.
        if (withdrawal && predecessors.length) return fail(result.reasonCode, 409)
        return { schema: 'sara.knowledge-door.result.v1' as const, outcome: 'held' as const, unit_id: null, head_version: null,
          reason_codes: [result.reasonCode], superseded: [], not_superseded: [] }
      }
      if (!existed) {
        const ledger = new PreparedWorkLedgerService(db)
        const lineage = [...record.sources, ...record.evidence]
        for (const objectRefId of result.outbox.sourceObjectRefIds) {
          const address = lineage.find(item => item.object.objectRefId === objectRefId)
          if (!address) return fail('KNOWLEDGE_DOOR_SOURCE_MISMATCH', 409)
          await ledger.recordDoorDelivery({
            tenantId, workspaceKey: result.workspaceKey, operationId: result.operationId,
            objectRefId, sourceHash: address.sourceHash, sourceVersion: Number(address.sourceVersion),
            actorId: userId, budgetSource: getProviderBudgetSourceMessageId(tenantId) ?? undefined,
          })
        }
      }
      if (withdrawal) return retractRuleUnit(result.unitId)
      if (ruleKey && until && new Date(until) <= now) {
        if (replacing) return fail('SUPERSEDE_SUCCESSOR_EXPIRED',409)
        await this.expireRule(db,tenantId,result.unitId)
        return {schema:'sara.knowledge-door.result.v1',outcome:'expired',unit_id:result.unitId,
          head_version:null,reason_codes:['VALIDITY_ENDED'],superseded:[],not_superseded:[]}
      }
      if (!existed && result.outcome === 'historical_only') {
        await store.transaction(async tx => tx.appendTransition({ id: randomUUID(), tenantId, workspaceKey: TENANT_WORKSPACE_KEY,
          unitId: result.unitId!, sequence: await tx.nextTransitionSequence(result.unitId!), previousState: 'inactive', nextState: 'active',
          transitionType: 'head_activated', reasonCode: 'KNOWLEDGE_SOURCE_RECORDED', actorType: 'deterministic_runtime',
          operationId: randomUUID(), effectiveAt: existingFix ? sourceContext.observedAt : now, createdAt: now }))
      }
      await linkObjects(result.unitId, links, result.operationId)
      if (existingFix) return closeIssue(result.unitId, existingFix, 'historical')
      const issueFix = explicitIssueFix ? await store.transaction(tx => tx.getUnit(result.unitId!)) : undefined
      if (explicitIssueFix && !issueFix) return fail('SUPERSEDE_SUCCESSOR_IMMUTABLE', 409)
      const explicit = issueFix
        ? await this.linkExistingSuccessor(db, store, tenantId, userId, issueFix, subject, body, targets, qualifierFields.supersede_reason!)
        : replacing ? await this.supersedeTargets(db, store, tenantId, userId, result.unitId, body.observed_at, otherTargets)
          : { superseded: [], not_superseded: [] }
      const automatic = !existed && currentUnit && result.reasonCode === 'KNOWLEDGE_NEWER_SOURCE_UPDATE'
        ? [{ unit_id: currentUnit.id, transition_type: 'source_update', reason_code: result.reasonCode }] : []
      if (automatic.length && currentUnit && currentFields?.part_number === 1) {
        await store.transaction(async tx => {
          const successor = await tx.getUnit(result.unitId!)
          if (!successor) return fail('SUPERSEDE_SUCCESSOR_IMMUTABLE',409)
          const verdict = decideKnowledgeReplacement({ relation:'updates',incomingAuthority:'source_explicit',
            targetAuthority:currentAssessment?.resolved_authority_class,incomingSourceAt:body.observed_at,targetSourceAt:currentUnit.observedAt })
          await this.replaceStatementParts(db,{transaction:tx,target:currentUnit,successor,verdict,effectiveAt:body.observed_at,now})
        })
      }
      return { schema: 'sara.knowledge-door.result.v1' as const, outcome: existed ? 'exists' as const : 'activated' as const, unit_id: result.unitId,
        head_version: result.head?.headVersion ?? null, reason_codes: [result.reasonCode],
        superseded: [...automatic, ...await supersedeRuleSubjects(result.unitId), ...explicit.superseded], not_superseded: explicit.not_superseded }
    }
    return this.pointTransaction(execute)
  }

  private pointTransaction<T>(execute: (db: Kysely<Database>) => Promise<T>) {
    return this.db.isTransaction
      ? withPointVisibility(this.db, () => execute(this.db))
      : this.db.transaction().execute(db => withPointVisibility(db, () => execute(db)))
  }

  private async statementParts(db: Kysely<Database>, tenant: string, id: string) {
    const rows = await sql<{id:string}>`select distinct u.id ${readKnowledge('source', 'local').from} d
      ${readKnowledge('source', 'local').join} p on p.tenant_id=d.tenant_id and p.workspace_key=d.workspace_key
        and p.source_object_ref_id=d.source_object_ref_id
      ${readKnowledge('unit', 'local').join} first_unit on first_unit.tenant_id=d.tenant_id and first_unit.id=d.unit_id
      ${readKnowledge('unit', 'local').join} u on u.tenant_id=p.tenant_id and u.workspace_key=p.workspace_key and u.id=p.unit_id
        and u.label_key=first_unit.label_key and u.subject_object_ref_id=first_unit.subject_object_ref_id
      where d.tenant_id=${tenant}::uuid and d.workspace_key=${TENANT_WORKSPACE_KEY}::uuid and d.unit_id=${id}::uuid
        and (u.qualifiers_json #>> '{fields,part_number}')::int>1
        and u.qualifiers_json #>> '{fields,event_id}'=first_unit.qualifiers_json #>> '{fields,event_id}'
        and public.atomic_unit_visible_v1(u.tenant_id,u.workspace_key,u.id) order by u.id`.execute(db)
    return rows.rows.map(row => row.id)
  }

  private async replaceStatementParts(db: Kysely<Database>, input: Parameters<typeof applyExplicitKnowledgeReplacement>[0]) {
    const fields = (input.target.qualifiers as DevStatement | null)?.fields
    if (fields?.part_number !== 1) return
    for (const id of await this.statementParts(db,input.target.tenantId,input.target.id)) {
      const target = await input.transaction.getUnit(id)
      if (!target || (await input.transaction.getLatestTransition(id))?.nextState !== 'active') continue
      await applyExplicitKnowledgeReplacement({ ...input, target, expectedHead: undefined })
    }
  }

  private async transactionTime(db: Kysely<Database>) {
    return (await sql<{ now: Date }>`SELECT transaction_timestamp() AS now`.execute(db)).rows[0]!.now
  }

  /** The subject still owns the head key. The verified Ledger rule key follows a rule across subjects. */
  private async readRuleVersions(db: Kysely<Database>, tenantId: string, ruleKey: string, observedAt: string) {
    return readKnowledge('unit').selectAs(db, 'u')
      .innerJoin('object_ref as subject', join => join.onRef('subject.id', '=', 'u.subject_object_ref_id')
        .onRef('subject.tenant_id', '=', 'u.tenant_id'))
      .leftJoin(readKnowledge('head').as('h'), join => join.onRef('h.current_unit_id', '=', 'u.id')
        .onRef('h.tenant_id', '=', 'u.tenant_id').onRef('h.workspace_key', '=', 'u.workspace_key')
        .on('h.label_key', '=', 'dev.rule').on('h.cardinality_key', '=', ruleKey))
      .leftJoin(readKnowledge('assessment').as('a'), join => join.onRef('a.id', '=', 'h.current_assessment_id')
        .onRef('a.tenant_id', '=', 'h.tenant_id').onRef('a.workspace_key', '=', 'h.workspace_key'))
      .where('u.tenant_id', '=', tenantId).where('u.workspace_key', '=', TENANT_WORKSPACE_KEY)
      .where('u.label_key', '=', 'dev.rule').where('u.dev_rule_key', '=', ruleKey)
      .where(sql<boolean>`coalesce(u.qualifiers_json #>> '{fields,part_number}','1')='1'`)
      .where('subject.deleted_at', 'is', null).where('subject.no_ai_usage', '=', false)
      .where('subject.visibility_scope', 'in', ['tenant', 'scope'])
      .where(sql<boolean>`public.atomic_unit_visible_v1(u.tenant_id, u.workspace_key, u.id)`)
      .select(['u.id', 'u.subject_object_ref_id as subject_ref', 'u.observed_at', 'h.exposure_state', 'a.resolved_authority_class',
        sql<boolean>`u.observed_at > ${observedAt}::timestamptz`.as('newer'),
        sql<boolean>`u.observed_at = ${observedAt}::timestamptz`.as('concurrent'),
        sql<boolean>`u.qualifiers_json #>> '{fields,withdrawn}' = 'true'`.as('withdrawn')])
      .orderBy('u.id').execute()
  }

  // A historical note can replace a finding. Confirm the original links without creating any on retry.
  private async confirmHistoricalReplacement(db: Kysely<Database>, tenantId: string, successor: AtomicUnitRecord,
    fields: DevStatement['fields'], body: Body, targets: Array<{ id: string }>, reason: string) {
    const { supersedes_unit_ids: recorded, supersede_reason: originalReason, ...original } = fields
    if (!isDeepStrictEqual(original, body.qualifiers) || body.observed_at !== original.occurred_at ||
        successor.unitType !== body.unit_type || successor.primaryScope.objectRefId !== successor.subject.objectRefId)
      return fail('SUPERSEDE_SUCCESSOR_IMMUTABLE', 409)
    if (!recorded?.length || recorded.length !== targets.length || originalReason !== reason ||
        targets.some(target => !recorded.includes(target.id)))
      return fail('SUPERSEDE_TARGET_CONFLICT', 409)

    // Select the latest transition before comparing the successor. An older match is insufficient.
    const latest = await readKnowledge('transition').selectAs(db, 't')
      .innerJoin(readKnowledge('unit').as('u'), join => join.onRef('u.tenant_id', '=', 't.tenant_id')
        .onRef('u.workspace_key', '=', 't.workspace_key').onRef('u.id', '=', 't.unit_id'))
      .distinctOn('t.unit_id').select(['t.next_state', 't.superseding_unit_id', 't.reason_text', 'u.label_key',
        'u.subject_object_ref_id', 'u.primary_scope_object_ref_id'])
      .where('t.tenant_id', '=', tenantId).where('t.workspace_key', '=', TENANT_WORKSPACE_KEY)
      .where('t.unit_id', 'in', recorded).orderBy('t.unit_id').orderBy('t.unit_sequence', 'desc').execute()
    if (latest.length !== recorded.length || latest.some(row => row.next_state !== 'superseded' ||
        row.superseding_unit_id !== successor.id || (row.reason_text ?? originalReason) !== reason ||
        row.subject_object_ref_id !== successor.subject.objectRefId || row.primary_scope_object_ref_id !== row.subject_object_ref_id ||
        getAtomicLabelDefinition(row.label_key, 1)?.cardinality.kind !== 'historical_event'))
      return fail('SUPERSEDE_TARGET_CONFLICT', 409)
    return { schema: 'sara.knowledge-door.result.v1' as const, outcome: 'exists' as const, unit_id: successor.id,
      head_version: null, reason_codes: ['KNOWLEDGE_SAME_MEANING'], superseded: [], not_superseded: [] }
  }

  private async linkExistingSuccessor(db: Kysely<Database>, store: AtomicUnitStore, tenantId: string,
    userId: string, successor: AtomicUnitRecord, subject: AtomicObjectRef, body: Pick<Body, 'label' | 'qualifiers'> & { observed_at?: string },
    targets: Array<{ id: string; intake?: 'historical' | 'replay' }>, reason: string,
    reviewed?: ReturnType<typeof decideKnowledgeReplacement>) {
    const successorFields = (successor.qualifiers as DevStatement | null)?.fields
    if (successor.tenantId !== tenantId || successor.workspaceKey !== TENANT_WORKSPACE_KEY ||
        successor.labelKey !== body.label || successor.subject.objectRefId !== subject.objectRefId)
      return fail('SUPERSEDE_SUCCESSOR_IMMUTABLE', 409)
    const issueId = successorFields?.issue_id
    const rule = successor.labelKey === 'dev.rule'
    const issueFix = successor.labelKey === 'dev.issue' && body.qualifiers.kind === 'fix'
    if (successor.labelKey === 'dev.issue' && successorFields?.kind !== body.qualifiers.kind)
      return fail('SUPERSEDE_SUCCESSOR_IMMUTABLE', 409)
    if (issueFix && (!issueId || body.qualifiers.issue_id !== issueId || successorFields?.kind !== 'fix' ||
        successorFields.event_id !== body.qualifiers.event_id || successorFields.occurred_at !== body.qualifiers.occurred_at))
      return fail('SUPERSEDE_SUCCESSOR_IMMUTABLE', 409)

    // Lock both sides in a stable order before inspecting lifecycle or changing either head.
    if (issueFix || rule) {
      await readKnowledge('head').select(db).select('id')
        .where('tenant_id', '=', tenantId).where('workspace_key', '=', TENANT_WORKSPACE_KEY)
        .where('current_unit_id', 'in', [successor.id, ...targets.map(target => target.id)])
        .orderBy('head_key_hash').forUpdate().execute()
    }
    const proposed: Array<{ unit_id: string; transition_type: string; reason_code: string }> = []
    const transitions = readKnowledge('transition').select(db)
      .where('tenant_id', '=', tenantId).where('workspace_key', '=', TENANT_WORKSPACE_KEY)
    return store.transaction(async tx => {
      for (const target of [...targets].sort((a, b) => a.id.localeCompare(b.id))) {
        await sql`SELECT pg_advisory_xact_lock(hashtextextended(${JSON.stringify(['knowledge-door-target', tenantId, target.id])}, 0))`.execute(db)
        const unit = await tx.getUnit(target.id)
        if (!unit || unit.id === successor.id || unit.tenantId !== tenantId ||
            unit.workspaceKey !== successor.workspaceKey)
          return fail('SUPERSEDE_TARGET_CONFLICT', 409)
        const predecessorFields = (unit.qualifiers as DevStatement | null)?.fields
        const regression = issueFix && unit.labelKey === 'dev.finding' && predecessorFields?.kind === 'regression' &&
          predecessorFields.event_id === issueId && Boolean(await developmentRelationTargets(db, tenantId, TENANT_WORKSPACE_KEY,
            { source_event: issueId! }).where('u.id', '=', unit.id).executeTakeFirst())
        if (!regression && unit.labelKey !== successor.labelKey) return fail('SUPERSEDE_TARGET_CONFLICT', 409)
        if (rule) {
          const oldKey = predecessorFields?.rule_key, newKey = successorFields?.rule_key
          if (!oldKey || !newKey || !oldKey.includes('/') || oldKey.split('/')[0] !== newKey.split('/')[0] ||
              newKey !== body.qualifiers.rule_key || successorFields?.event_id !== body.qualifiers.event_id ||
              predecessorFields?.withdrawn || successorFields?.withdrawn)
            return fail('SUPERSEDE_TARGET_CONFLICT', 409)
        } else if (issueFix) {
          if ((!regression && (predecessorFields?.kind !== 'issue' || predecessorFields.issue_id !== issueId)) ||
              unit.primaryScope.objectRefId !== unit.subject.objectRefId ||
              successor.primaryScope.objectRefId !== successor.subject.objectRefId)
            return fail('SUPERSEDE_TARGET_CONFLICT', 409)
        } else if (unit.subject.objectRefId !== successor.subject.objectRefId) {
          return fail('SUPERSEDE_TARGET_CONFLICT', 409)
        }
        await tx.nextTransitionSequence(unit.id)
        const replay = await transitions.select('reason_text')
          .where('unit_id', '=', unit.id).where('next_state', '=', 'superseded')
          .where('superseding_unit_id', '=', successor.id).orderBy('unit_sequence', 'desc').executeTakeFirst()
        // The inferred receipt may follow an explicit close with its own immutable reason.
        if (replay && (target.intake === 'replay' || (replay.reason_text ?? successorFields?.supersede_reason) === reason)) {
          // Rule clients need proof of every link. Issue receipts count only new transitions.
          if (!issueFix) proposed.push({ unit_id: unit.id, transition_type: 'source_update', reason_code: 'KNOWLEDGE_NEWER_SOURCE_UPDATE' })
          continue
        }
        if (rule && unit.validUntil && unit.validUntil <= await this.transactionTime(db)) return fail('SUPERSEDE_TARGET_EXPIRED',409)
        if ((await tx.getLatestTransition(unit.id))?.nextState !== 'active')
          return fail('SUPERSEDE_TARGET_CONFLICT', 409)

        const activeHeads = (await tx.listHeadsForUnit(unit.id)).filter(head => head.exposureState === 'active')
        const issueHead = activeHeads.find(head => head.key.labelKey === (rule ? 'dev.rule' : 'dev.issue') &&
          head.key.cardinalityKey === (rule ? predecessorFields?.rule_key : issueId) && head.key.subject.objectRefId === unit.subject.objectRefId &&
          head.key.primaryScope.objectRefId === unit.primaryScope.objectRefId)
        if (activeHeads.length && (!(issueFix || rule) || !issueHead)) return fail('SUPERSEDE_HEAD_CONFLICT', 409)
        const headlessHistory = issueFix && (target.intake === 'historical' || regression) && !activeHeads.length
        if ((issueFix || rule) && ((!issueHead && !headlessHistory) || !(await tx.listHeadsForUnit(successor.id)).some(head =>
          head.exposureState === 'active' && head.key.labelKey === successor.labelKey && head.key.cardinalityKey === (rule ? successorFields?.rule_key : issueId) &&
          head.key.subject.objectRefId === successor.subject.objectRefId &&
          head.key.primaryScope.objectRefId === successor.primaryScope.objectRefId)))
          return fail('SUPERSEDE_HEAD_CONFLICT', 409)

        const assessment = issueHead?.currentAssessmentId
          ? await readKnowledge('assessment').select(db).select('resolved_authority_class')
            .where('tenant_id', '=', tenantId).where('workspace_key', '=', TENANT_WORKSPACE_KEY)
            .where('unit_id', '=', unit.id).where('id', '=', issueHead.currentAssessmentId).executeTakeFirst()
          : undefined
        const targetAuthority = issueHead ? assessment?.resolved_authority_class : (await tx.getLatestAssessment(unit.id))?.authorityClass
        // An automatic review already checked the original evidence under both head locks.
        // Explicit references continue to use their existing source-update contract.
        const verdict = reviewed ?? decideKnowledgeReplacement({ relation: 'updates', incomingAuthority: 'source_explicit',
          targetAuthority, incomingSourceAt: successor.observedAt, targetSourceAt: unit.observedAt })
        if (verdict.action !== 'supersede' || !verdict.strictWinner ||
            (!reviewed && verdict.reasonCode !== 'KNOWLEDGE_NEWER_SOURCE_UPDATE'))
          return fail('SUPERSEDE_TARGET_CONFLICT', 409)
        const actorObjectRef = await this.ensureTransitionActor(db, tenantId, userId)
        const now = await this.transactionTime(db)
        const effectiveAt = body.observed_at ?? (issueFix || rule ? successorFields!.occurred_at : now)
        try {
          await applyExplicitKnowledgeReplacement({ transaction: tx, target: unit, successor, verdict,
            expectedHead: issueHead, actorObjectRef, reasonText: reason,
            effectiveAt, now })
          await this.replaceStatementParts(db,{transaction:tx,target:unit,successor,verdict,actorObjectRef,
            reasonText: reason, effectiveAt, now})
        } catch (error) {
          if (error instanceof AtomicUnitFenceError) return fail('SUPERSEDE_HEAD_CONFLICT', 409)
          throw error
        }
        proposed.push({ unit_id: target.id, transition_type: verdict.transition!, reason_code: verdict.reasonCode })
      }
      return { schema: 'sara.knowledge-door.result.v1' as const, outcome: 'exists' as const, unit_id: successor.id,
        head_version: null, reason_codes: [reviewed?.reasonCode ?? 'KNOWLEDGE_NEWER_SOURCE_UPDATE'], superseded: proposed, not_superseded: [] }
    })
  }

  private async ensureTransitionActor(db: Kysely<Database>, tenantId: string, userId: string): Promise<AtomicObjectRef> {
    await db.insertInto('object_ref').values({ tenant_id: tenantId, object_type: 'user', object_id: userId,
      owner_user_id: userId, creator_user_id: userId, source_kind: 'user_created',
      source_hash: createHash('sha256').update(userId).digest('hex'), visibility_scope: 'scope'
    }).onConflict(conflict => conflict.columns(['tenant_id', 'object_type', 'object_id']).doNothing()).execute()
    const actor = await db.selectFrom('object_ref').select(['id', 'object_id']).where('tenant_id', '=', tenantId)
      .where('object_type', '=', 'user').where('object_id', '=', userId).where('deleted_at', 'is', null).executeTakeFirst()
    if (!actor) return fail('KNOWLEDGE_DOOR_ACTOR_UNAVAILABLE', 503)
    return { objectRefId: actor.id, objectType: 'user', objectId: actor.object_id }
  }

  private async requireWriteMembership(db: Kysely<Database>, tenantId: string, userId: string) {
    try {
      await requireKnowledgeDoorMembership(db, tenantId, userId)
    } catch (error) {
      if (error instanceof Error && error.message === 'KNOWLEDGE_DOOR_ACTOR_UNAVAILABLE') return fail(error.message, 503)
      throw error
    }
  }

  private async ensureFileObject(tenantId: string, userId: string, key: string) {
    const execute = async (db: Kysely<Database>) => {
      await this.requireWriteMembership(db, tenantId, userId)
      const file = await this.ensureObject(db, tenantId, userId, { object_type: 'dev_file', key })
      return { object_ref: `dev_file:${key}`, object_ref_id: file.objectRefId, object_id: file.objectId }
    }
    return this.db.isTransaction ? execute(this.db) : this.db.transaction().execute(execute)
  }

  private ensureObject(db: Kysely<Database>, tenantId: string, userId: string, ref: { object_type: string; key: string }) {
    return ensureDevelopmentObject(db, tenantId, userId, ref)
  }

  private async resolveTargets(db: Kysely<Database>, tenantId: string, targets: Target[]) {
    const result: Array<{ id: string }> = []
    for (const target of targets) {
      const rows = await developmentRelationTargets(db, tenantId, TENANT_WORKSPACE_KEY, target)
        .$if('source_event' in target, query => query.where('u.creation_origin_kind', '!=', 'retained_rule'))
        .where(sql<boolean>`coalesce(u.qualifiers_json #>> '{fields,part_number}','1')='1'`).execute()
      if (!rows.length) return fail('SUPERSEDE_TARGET_NOT_FOUND')
      if (rows.length !== 1) return fail('SUPERSEDE_TARGET_AMBIGUOUS', 409)
      const row = rows[0]!
      if (!result.some(item => item.id === row.id)) result.push(row)
    }
    return result
  }

  private async supersedeTargets(db: Kysely<Database>, store: AtomicUnitStore, tenantId: string, userId: string,
    successorId: string, observedAt: string, targets: Array<{ id: string }>) {
    const superseded: Array<{ unit_id: string; transition_type: string; reason_code: string }> = []
    const not_superseded: Array<{ target: string; reason_code: string }> = []
    for (const target of targets) {
      await sql`SELECT pg_advisory_xact_lock(hashtextextended(${JSON.stringify(['knowledge-door-target', tenantId, target.id])}, 0))`.execute(db)
      const unit = await store.transaction(tx => tx.getUnit(target.id))
      if (!unit || !['dev.owner_statement', 'dev.decision', 'dev.finding'].includes(unit.labelKey)) {
        not_superseded.push({ target: target.id, reason_code: 'TARGET_NOT_HISTORICAL' }); continue
      }
      const transition = await readKnowledge('transition').select(db).select(['next_state', 'superseding_unit_id'])
        .where('tenant_id', '=', tenantId).where('unit_id', '=', target.id).orderBy('unit_sequence', 'desc').executeTakeFirst()
      if (transition?.next_state === 'superseded' && transition.superseding_unit_id === successorId) continue
      if (transition?.next_state !== 'active' || target.id === successorId) {
        not_superseded.push({ target: target.id, reason_code: 'TARGET_NOT_ACTIVE' }); continue
      }
      const assessment = await readKnowledge('assessment').select(db).select('resolved_authority_class')
        .where('tenant_id', '=', tenantId).where('unit_id', '=', target.id).orderBy('created_at', 'desc').executeTakeFirst()
      const verdict = decideKnowledgeReplacement({ relation: 'updates', incomingAuthority: 'source_explicit',
        targetAuthority: assessment?.resolved_authority_class, incomingSourceAt: observedAt, targetSourceAt: unit.observedAt })
      if (verdict.action !== 'supersede') { not_superseded.push({ target: target.id, reason_code: verdict.reasonCode }); continue }
      const successor = await store.transaction(tx => tx.getUnit(successorId))
      if (!successor) return fail('SUPERSEDE_SUCCESSOR_IMMUTABLE', 409)
      const actorObjectRef = await this.ensureTransitionActor(db, tenantId, userId)
      const now = new Date()
      await store.transaction(async tx => {
        const replacement = {transaction:tx,target:unit,successor,verdict,actorObjectRef,effectiveAt:new Date(observedAt),now}
        await applyExplicitKnowledgeReplacement(replacement)
        await this.replaceStatementParts(db,replacement)
      })
      superseded.push({ unit_id: target.id, transition_type: 'source_update', reason_code: verdict.reasonCode })
    }
    return { superseded, not_superseded }
  }
}
