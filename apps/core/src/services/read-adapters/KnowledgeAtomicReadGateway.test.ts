import { randomUUID } from 'node:crypto'
import { describe, expect, it, vi } from 'vitest'
import { DummyDriver, Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler, type CompiledQuery } from 'kysely'
import type { Database } from '../../config/database'
vi.hoisted(() => { process.env.DATABASE_URL ??= 'postgresql://unit:tests@127.0.0.1:1/unused' })
const { participation } = vi.hoisted(() => ({ participation: {
  refs: ['50000000-0000-4000-8000-000000000001'], excluded: [
    { reason: 'participant_thread_without_units', ids: ['50000000-0000-4000-8000-000000000002'] },
    { reason: 'participant_thread_unresolved', ids: ['60000000-0000-4000-8000-000000000003'] },
  ],
} }))
const admissionReads = vi.hoisted(() => vi.fn())
const queryState = vi.hoisted(() => ({ authorized: true, admitted: true, states: new Map<string, 'available' | 'no_longer_available' | 'blocked'>(), sourceVersion: '1', sourceHash: 'aa', semanticRanks: [] as Array<[string, number]>, similarities: new Map<string, { rank: number; similarity: number }>(), rankedUnits: [] as unknown[], embeddingCalls: 0, embeddingWait: null as Promise<void> | null, onHeads: null as (() => void) | null }))
vi.mock('../TenantAccessService', () => ({ TenantAccessService: class {
  resolveTenantContextFresh = async (input: {requestedTenantId:string}) => ({
    tenantId: input.requestedTenantId, tenantRole: queryState.authorized ? 'user' : null,
    memberships: queryState.authorized ? [{tenant_id: input.requestedTenantId}] : [],
  })
  resolveTenantContextForRead = this.resolveTenantContextFresh
} }))
vi.mock('../retrieval/RetrievalGatewayService', () => ({ PreparedRetrievalBranchProvider: class {
  prepareAtomicQuestionRanking = async () => { queryState.embeddingCalls++; await queryState.embeddingWait; return ({
    semanticAvailable: queryState.semanticRanks.length > 0 || queryState.similarities.size > 0, limitations: [], rankingIdentity: 'offline', embeddingProfile: { provider: 'offline', model: 'test', dimensions: 3 },
    rank: async (_trx: unknown, admitted: Array<{ unitId: string }>) => {
      queryState.rankedUnits = admitted
      const ids = new Set(admitted.map(unit => unit.unitId))
      return new Map(queryState.semanticRanks.filter(([id]) => ids.has(id)))
    },
    rankWithSimilarity: async (_trx: unknown, admitted: string[]) =>
      new Map(admitted.flatMap(id => queryState.similarities.has(id) ? [[id, queryState.similarities.get(id)!] as const] : [])),
  }) }
} }))
vi.mock('../semantic-memory/admission/KyselySemanticSourceAdmissionReadRepository', () => ({
  createKyselySemanticSourceAdmissionReadRepository: () => ({ readCurrentRules: async () => [] }),
}))
vi.mock('../semantic-memory/admission/SemanticSourceAdmissionService', () => {
  class SemanticSourceAdmissionService {
    read = async ({ objectRefId }: { objectRefId: string }) => {
      admissionReads(objectRefId)
      return {
        admitted: queryState.admitted,
        sourceState: queryState.states.get(objectRefId) ?? (queryState.admitted ? 'available' : 'blocked'),
        object: { sourceVersion: queryState.sourceVersion, sourceHash: queryState.sourceHash, sourceProvider: 'sara' },
        origin: { occurredAt: new Date('2026-10-20T10:00:00Z'), sender: null },
      }
    }
  }
  return { SemanticSourceAdmissionService,
    objectReferenceDecisions: (rows: { id: string }[]) => new Map(rows.map(({ id }) => [id, {
      admitted: queryState.admitted,
      sourceState: queryState.states.get(id) ?? (queryState.admitted ? 'available' : 'blocked'),
      object: { sourceVersion: queryState.sourceVersion, sourceHash: queryState.sourceHash, sourceProvider: 'sara' },
      origin: { occurredAt: new Date('2026-10-20T10:00:00Z'), sender: null },
    }])) }
})
// These fixtures exercise the knowledge repositories directly through their dummy SQL driver.
// Keep unrelated consumers on the domain exports without loading the runtime persistence facade.
vi.mock('../atomic-units/AtomicUnitStore', () => import('../atomic-units/AtomicUnitStoreDomain'))
vi.mock('../atomic-units/ObjectWikiProjectionRuntime', () => ({
  KyselyObjectWikiSubjectResolver: class { resolve = async ({ objectId }: { objectId: string }) => objectId === 'unavailable' ? null : ({
    object_type: 'company', object_id: '40000000-0000-4000-8000-000000000001',
    object_ref_id: '40000000-0000-4000-8000-000000000002', display_name: 'A company',
  }) },
  KyselyObjectWikiParticipantThreadResolver: class {
    resolveThreadRefs = async () => participation
    resolveSubjectAddresses = async () => []
  },
}))
import * as rankedKnowledge from '../../db/repositories/knowledgeCandidateRead'
import * as epochProjection from './KnowledgeReadProjection'
import { HISTORICAL_EVENT_LABELS, readKnowledgeCandidates } from '../../db/repositories/atomicUnitKnowledge'
import { listAtomicLabelDefinitions } from '../atomic-units/AtomicLabelRegistry'
import { AtomicUnitPayloadRowCodec } from '../atomic-units/AtomicUnitPayloadRowCodec'
import { AtomicUnitPayloadCipherAdapter } from '../atomic-units/AtomicUnitPayloadCipherAdapter'
import * as keyRings from '../../security/VersionedKeyRing'
import { TENANT_WORKSPACE_KEY } from '../atomic-units/AtomicUnitStoreDomain'
import { KnowledgeAtomicReadGateway, withPointVisibility, type KnowledgeAtomicReadResult, type SystemCKnowledgeSubject } from './KnowledgeAtomicReadGateway'
import { runWithDatabaseTenantContext } from '../DatabaseTenantContext'
import { TEST_MATERIAL_NOTE } from '../retrieval/ChatReadGatewayService'
import { KnowledgeReadAdapter } from './KnowledgeReadAdapter'
import { buildReadAdapterResult, runReadAdapterWithDeadline } from './ReadAdapter'
import { canonicalAgentToolSchemas, workspaceReadSingleSchema } from '../../ai-employees/canonical/tools/schemas'
import { withStepTimings } from '../../ai-employees/canonical/runtime/stepTimings'
import { buildChatReadBundle, dispatchChatReadBundle } from '../../toolbroker/ChatReadBundle'
import { toWorkspaceReadAdapterInput } from './workspaceReadRequest'
const input = { tenantId: '00000000-0000-4000-8000-000000000001',
  userId: '10000000-0000-4000-8000-000000000001', objectType: 'company' as const,
  objectId: '40000000-0000-4000-8000-000000000001' }
function isCandidateContentQuery(query: CompiledQuery) {
  return query.sql.includes('u.qualifiers_tag, u.qualifiers_key_version')
    && query.sql.includes('FROM atomic_unit u\n') && query.sql.includes('AND u.id = ANY(')
}
function fixture() {
  let candidateRows = [
    { id: '60000000-0000-4000-8000-000000000001', subject: 'Synthetic account access', thread_revision: 't1', thread_policy_revision: 'p1', mail_revision: 'm1' },
    { id: '60000000-0000-4000-8000-000000000003', subject: null, thread_revision: 't3', thread_policy_revision: 'p3', mail_revision: 'm3' },
  ]
  const queries: CompiledQuery[] = [], driver = new DummyDriver()
  driver.acquireConnection = async () => ({ executeQuery: async (query: CompiledQuery) => {
    queries.push(query)
    if (query.sql.includes('/* knowledge_candidate_threads_v3 */')) return { rows: candidateRows }
    if (query.sql.startsWith('select "id" from "object_ref"')) return { rows: [{ id: 'subject' }] }
    return { rows: [] }
  } }) as never
  const db = new Kysely<Database>({ dialect: { createAdapter: () => new PostgresAdapter(),
    createDriver: () => driver, createIntrospector: instance => new PostgresIntrospector(instance),
    createQueryCompiler: () => new PostgresQueryCompiler() } })
  return { db, queries, gateway: new KnowledgeAtomicReadGateway(db),
    setRows: (rows: typeof candidateRows) => { candidateRows = rows } }
}
describe('knowledge candidate content batching', () => {
  it.each([false, true])('preserves candidate order and rejects missing content (missing: %s)', async missing => {
    const candidates = Array.from({ length: 250 }, (_, i) => ({
      id: `70000000-0000-4000-8000-${String(i).padStart(12, '0')}`,
      head_id: `head-${i}`, __head_sort: `head-${i}`,
    }))
    const content = candidates.map(({ id }) => ({ id, value_json: { id } })).reverse()
    if (missing) content.pop()
    const queries: CompiledQuery[] = []
    const driver = new DummyDriver()
    driver.acquireConnection = async () => ({ executeQuery: async (query: CompiledQuery) => {
      queries.push(query)
      if (query.sql.includes("current_setting('enable_indexscan')")) return { rows: [{ index_scan: 'on', random_page_cost: '1.1' }] }
      return { rows: isCandidateContentQuery(query) ? content : candidates }
    } }) as never
    const db = new Kysely<Database>({ dialect: { createAdapter: () => new PostgresAdapter(),
      createDriver: () => driver, createIntrospector: instance => new PostgresIntrospector(instance),
      createQueryCompiler: () => new PostgresQueryCompiler() } })
    try {
      const result = readKnowledgeCandidates(db as any, { input: { ...input, section: 'current' }, aboutMe: false, querySearch: true,
        mailPerson: false, subject: null, subjectRefs: [], linkedUnitIds: [], query: 'test', changePosition: null })
      if (missing) {
        await expect(result).rejects.toThrow('KNOWLEDGE_CANDIDATE_CONTENT_MISSING')
      } else {
        expect((await result).rows).toEqual(candidates.map(({ __head_sort, ...row }) => ({
          ...row, value_json: { id: row.id },
        })))
      }
      const statements = queries.filter(isCandidateContentQuery)
      expect(statements).toHaveLength(1)
      expect(statements[0]!.parameters).toContainEqual(candidates.map(row => row.id))
    } finally { await db.destroy() }
  })
})

describe('historical event registry selection', () => {
  it('includes every historical label across authority policies and excludes other cardinalities', () => {
    const definitions = listAtomicLabelDefinitions()
    const historical = definitions.filter(definition => definition.cardinality.kind === 'historical_event')
    expect(HISTORICAL_EVENT_LABELS).toEqual(historical)
    expect(new Set(HISTORICAL_EVENT_LABELS.map(label => label.authority_policy_id))).toEqual(
      new Set(historical.map(label => label.authority_policy_id)),
    )
    expect(HISTORICAL_EVENT_LABELS.some(label => label.authority_policy_id === 'thread-semantic-v1')).toBe(true)
    expect(definitions.some(label => label.cardinality.kind !== 'historical_event')).toBe(true)
  })
})

describe('current participant original-source candidates', () => {
  it.each(['company', 'contact'] as const)('maps %s participant identities through current tenant/mailbox/no-AI/deletion predicates without a cap', async objectType => {
    const { gateway, db, queries } = fixture()
    const result = await gateway.read({ ...input, objectType })
    expect(result?.records).toEqual([])
    expect(result?.originalSourceCandidates?.map(candidate => candidate.thread_ref)).toEqual([
      'email_thread:60000000-0000-4000-8000-000000000001',
      'email_thread:60000000-0000-4000-8000-000000000003',
    ])
    expect(result?.originalSourceCandidates?.map(candidate => candidate.subject)).toEqual(['Synthetic account access', null])
    const query = queries.find(query => query.sql.includes('/* knowledge_candidate_threads_v3 */'))!
    expect(query.parameters).toContainEqual([...participation.refs, participation.excluded[0]!.ids[0]])
    expect(query.parameters).toContainEqual(participation.excluded[1]!.ids)
    expect(query.parameters).toContain(input.tenantId)
    expect(query.parameters).toContain(input.userId)
    expect(query.sql).not.toContain('visible_units AS MATERIALIZED')
    expect(query.sql).not.toContain('read_candidates AS MATERIALIZED')
    const candidates = queries.find(query => query.sql.includes('WITH heads AS MATERIALIZED'))!
    expect(candidates.sql).toContain("u.search_tsv @@ plainto_tsquery('simple',")
    expect(candidates.sql).toContain('COALESCE(ts_rank_cd(u.search_tsv, terms.query), 0)::float8 AS lexical_score')
    expect(query.sql).toContain("ref.object_type = 'email_thread'")
    for (const entity of ['thread', 'message']) {
      expect(query.sql).toContain(`${entity}.deleted_at IS NULL`)
      expect(query.sql).toContain(`mailbox.tenant_id = ${entity}.tenant_id`)
      expect(query.sql).toContain(`mailbox.user_id = ${entity}.user_id AND mailbox.id = ${entity}.source_account_id`)
      expect(query.sql).toContain(`policy.object_id = ${entity}.id`)
      expect(query.sql).toContain(`${entity}.deleted_at IS NULL AND policy.no_ai_usage IS NOT TRUE AND policy.deleted_at IS NULL`)
    }
    expect(query.sql).toContain('WITH readable_mailboxes AS MATERIALIZED')
    expect(query.sql).toContain('mailbox_read_setting')
    expect(query.sql).toContain("IN ('active')")
    expect(query.sql).toContain('JOIN public.email_message message ON message.tenant_id = thread.tenant_id AND message.thread_id = thread.id')
    expect(query.sql).toContain('GROUP BY thread.tenant_id, thread.id, thread.thread_revision, thread.thread_policy_revision')
    expect(query.sql).toContain('array_agg(message.subject ORDER BY message.sent_at NULLS LAST, message.id)')
    expect(query.sql).toContain('message.body_hash, message.subject')
    expect(query.sql).not.toContain('SELECT thread.id, thread.subject')
    expect(query.sql).not.toMatch(/\bLIMIT\b/i)
    expect(query.sql).not.toMatch(/body_clean_text|body_text|snippet/)
    await db.destroy()
  })
  it('binds empty-assertion revision to native versions and removes denied candidates without their count', async () => {
    const { gateway, db, setRows } = fixture()
    const before = await gateway.read(input)
    setRows([{ id: '60000000-0000-4000-8000-000000000001', subject: 'Synthetic account access', thread_revision: 'changed', thread_policy_revision: 'p1', mail_revision: 'm1' }])
    const changed = await gateway.read(input)
    expect(changed?.revision).not.toBe(before?.revision)
    setRows([])
    const denied = await gateway.read(input)
    expect(denied?.revision).not.toBe(changed?.revision)
    expect(denied?.originalSourceCandidates).toEqual([])
    expect(Object.keys(denied!)).not.toContain('denied_source_count')
    await db.destroy()
  })
})


describe('canonical current free-query read', () => {
  const globalRead = { tenantId: input.tenantId, userId: input.userId, question: 'Brevo' }
  const censusTiming = 'knowledge.atomic.inactive_census'
  const noticeEvidenceSelect = 'select "id", "unit_id", "unit_sequence", "superseding_unit_id",'
  const emptyDeadlineResult = buildReadAdapterResult({
    records: [], sourceRefs: [], examinedCount: 0, hasMore: false,
    predicateExhausted: false, negativeClaimsAllowed: false,
    authority: { entity: 'knowledge', source_of_truth: 'read-adapter-registry',
      tenant_scoped: true, read_path: 'canonical_domain_service' },
    queryShape: 'knowledge.deadline_unserved', answerContract: 'list',
  })

  // Cloning a unit also copies its source. Give separate findings their own
  // content so they exercise ordering rather than same-source alias grouping.
  const factValue = (fact: string) => ({ type: 'structured', schema_id: 'fact.v1', fields: { fact } })

  function currentFixture({ hasActiveMailbox = false } = {}) {
    queryState.authorized=true; queryState.admitted=true; queryState.states.clear(); queryState.sourceVersion='1'; queryState.sourceHash='aa'; queryState.semanticRanks=[]; queryState.similarities.clear(); queryState.rankedUnits=[]; queryState.embeddingCalls=0; queryState.embeddingWait=null; queryState.onHeads=null
    const subject='20000000-0000-4000-8000-000000000001'
    const source='30000000-0000-4000-8000-000000000001'
    const unit={id:'70000000-0000-4000-8000-000000000001',subject_object_ref_id:subject,
      primary_scope_object_ref_id:subject,label_key:'chat.source_fact',unit_type:'fact',value_type:'structured',
      schema_version:1,qualifier_schema_version:1,sensitivity:'normal',value_json:factValue('Synthetic person uses Brevo.'),
      qualifiers_json:{},lexical_match:true,lexical_score:0,assessment:{support_state:'supported',confirmation_state:'user_confirmed'},observed_at:'2026-10-20T10:00:00Z',exposure_state:'active',lifecycle_state:'active',
      change_cursor_at:'2026-11-02T10:00:00.000001Z',created_at:'2026-11-02T10:00:00Z'}
    let units: Array<Omit<typeof unit, 'assessment'> & { assessment: typeof unit.assessment | null; all_words_match?: boolean }> = [unit]
    let proactive=false, linkedOnly=false, observedTypes: string[] | undefined
    let quote: string | null = null
    let chatSources: Array<{ id: string; title: string; sender: 'owner' | 'owner_delegate' }> = []
    let chatRunBindings: Array<{ run_id: string; message_id: string }> = []
    const sourcesByUnit = new Map<string, string[]>()
    let evidenceEdges: Array<{unit_id:string;evidence_unit_id:string}> = []
    let correctionEvidenceEdges: Array<{replacement_id:string;predecessor_id:string;evidence_id:string}> = []
    let searchUnitIds: string[] | undefined
    let decryptedMatchRows: Array<{ id: string; lexical_match: boolean; lexical_word_match: boolean;
      lexical_exact_match: boolean; lexical_score: number }> = []
    let censusOnlyUnitIds = new Set<string>()
    let notebookRefs: string[] = []
    let developmentSubjects: Array<{ id: string; object_type: string; source_external_id: string }> = []
    let topicBindingRevision: string | undefined = randomUUID()
    let devLiteralSeedEnabled = false
    let topicMatches: typeof decryptedMatchRows = []
    let counts: { earlyNonmatches: number; discardedNotices: string[] } = {
      earlyNonmatches: 0, discardedNotices: [],
    }
    let resolutions: Array<{ start_id: string; unit_id: string; outcome: string; hops: number; contested_unit_ids?: string[]; path?: string[] }> = []
    let directPredecessors: Array<{ unit_id: string; predecessor_id: string }> = []
    let links: Array<{ id: string; unit_id: string; object_ref_id: string; role: string; origin: string; created_at: Date }> = []
    let references=[{id:subject,object_type:'chat_thread',object_id:subject,chat_thread_id:subject,chat_title:'Synthetic earlier chat'},
      {id:source,object_type:'chat_message',object_id:source,chat_thread_id:subject,chat_title:'Synthetic earlier chat',chat_message_created_at:'2026-10-20T10:00:00Z'}]
    const queries:CompiledQuery[]=[];const driver=new DummyDriver()
    driver.acquireConnection=async()=>({executeQuery:async(query:CompiledQuery)=>{
      queries.push(query)
      if (query.sql.includes('SELECT run.id AS run_id, message.id AS message_id')) return {
        rows: chatRunBindings.filter(binding => query.parameters.some(parameter =>
          Array.isArray(parameter) && parameter.includes(binding.run_id))),
      }
      if (query.sql.includes('inner join "chat_messages" as "message"')) {
        return { rows: chatSources.filter(source => query.parameters.includes(source.id)).map(source => ({
          id: source.id, title: source.title, tenant_id: input.tenantId, owner_user_id: input.userId,
          role: 'user', semantic_type: 'plain', message_params: { sender: { class: source.sender } },
        })) }
      }
      if (query.sql.includes('AS applied_scope')) return { rows: [{ mode: 'scalar', ids: '{}', edges: 'non_dev' }] }
      if (query.sql.includes("current_setting('enable_indexscan')")) return { rows: [{ index_scan: 'on', random_page_cost: '1.1' }] }
      if (hasActiveMailbox && query.sql.includes('SELECT ia.id')) return { rows: [{ id: 'mailbox' }] }
      if (query.sql.includes('WITH heads AS MATERIALIZED')) queryState.onHeads?.()
      if (query.sql.startsWith('select "id", "source_external_id" from "object_ref"')) return {
        rows: developmentSubjects.filter(ref => query.parameters.includes(ref.object_type) && query.parameters.includes(ref.source_external_id)),
      }
      if (query.sql.startsWith('select "id", regexp_replace(source_external_id')) return {
        rows: developmentSubjects.filter(ref => query.parameters.includes(ref.object_type))
          .map(ref => ({ ...ref, basename: ref.source_external_id.split('/').at(-1)! }))
          .filter(ref => query.parameters.includes(ref.basename)),
      }
      if (query.sql.startsWith('select "object_type", "source_external_id" from "object_ref"')) return {
        rows: developmentSubjects.filter(ref => query.parameters.includes(ref.object_type) && query.parameters.includes(ref.source_external_id)),
      }
      if(query.sql.startsWith('select "id" from "object_ref"')) return {rows:[{id:'40000000-0000-4000-8000-000000000002'}]}
      if(query.sql.startsWith('select distinct "object_type" from "object_ref"')) return {
        rows:[...new Set(observedTypes ?? references.map(ref=>ref.object_type))].map(object_type=>({object_type})),
      }
      if (query.sql.includes('SELECT DISTINCT link.unit_id') && query.sql.includes('FROM public.atomic_unit_object_link link')) {
        return { rows: links.filter(link => query.parameters.some(parameter =>
          Array.isArray(parameter) && parameter.includes(link.object_ref_id))) }
      }
      if(query.sql.includes('FROM public.atomic_unit_object_link AS link')) {
        const reverse = query.sql.includes('link.object_ref_id =')
        return { rows: reverse ? links.filter(link => query.parameters.includes(link.object_ref_id)) : links }
      }
      if(query.sql.includes('WITH system_c_subjects AS MATERIALIZED')) {
        const scope = JSON.parse(String(query.parameters[0])) as Array<{ position:number; own_user:boolean }>
        return { rows: scope.flatMap(({ position, own_user }) => units.map(row => ({
          ...row, position, lexical_match: own_user ? undefined : row.lexical_match,
        }))) }
      }
      if (query.sql.includes('WITH RECURSIVE chain AS')) return {
        rows: resolutions.filter(row => query.parameters.some(parameter =>
          Array.isArray(parameter) && parameter.includes(row.start_id))),
      }
      if (query.sql.includes('t.superseding_unit_id AS unit_id, t.unit_id AS predecessor_id')) return {
        rows: directPredecessors.filter(row => query.parameters.some(parameter =>
          Array.isArray(parameter) && parameter.includes(row.unit_id))),
      }
      if (query.sql.includes('AS excluded_development_count')) return { rows: [{ excluded_development_count: '0' }] }
      if (devLiteralSeedEnabled && query.sql.includes('WITH population AS MATERIALIZED') && query.sql.includes('literal_ids')) {
        const literalIds = units.filter(row => row.lexical_match).map(row => row.id)
        return { rows: [{ population_count: String(units.length), literal_ids: literalIds, support_ids: [] }] }
      }
      if (devLiteralSeedEnabled && query.sql.includes('WITH development_seed AS MATERIALIZED')) {
        const ids = query.parameters[0] as string[] | undefined
        return { rows: units.filter(row => ids?.includes(row.id)) }
      }
      if (query.sql.includes('development_literal_units_v1')) {
        return { rows: units.filter(row => row.lexical_match || !query.sql.includes('HAVING count(DISTINCT token_units.token)'))
          .map(({ id }) => ({ id })) }
      }
      if (query.sql.includes('AS match_count') && query.sql.includes('FROM words token')) {
        const admitted = units.filter(row => query.parameters.some(param => Array.isArray(param) && param.includes(row.id)))
        const terms = String(query.parameters[0]).split(' ')
        return { rows: terms.map(word => ({ word, match_count: String(admitted.filter(row =>
          JSON.stringify(row.value_json).includes(word)).length) })) }
      }
      if (query.sql.includes('public.knowledge_delivery_revision')) {
        return { rows: topicBindingRevision ? [{ gap: null }] : [] }
      }
      if (query.sql.includes('public.atomic_unit_dev_binding_vocabulary_v1') &&
        !query.sql.includes('development_knowledge_candidates_v5')) return { rows: topicMatches }
      if (query.sql.includes('AS topic_pin_header')) {
        return { rows: units.filter(row => query.parameters.some(param => Array.isArray(param) && param.includes(row.id)))
          .map(row => {
            const wording = String((row.value_json as Record<string, unknown>).value ?? '')
            return {
              id: row.id, payload_omitted: true, topic_wording_length: [...wording].length,
              topic_pin_header: wording.match(/^note .+? von \S+ pin:/u)?.[0] ?? null,
              topic_fields: (row.qualifiers_json as Record<string, unknown>).fields,
              ...(query.sql.includes('AS topic_prefix_match')
                ? { topic_prefix_match: topicMatches.some(match => match.id === row.id && match.lexical_word_match) }
                : topicMatches.find(match => match.id === row.id)),
            }
          }) }
      }
      if (query.sql.includes('development_units AS MATERIALIZED') && query.sql.includes('AS lexical_word_match')) {
        const ids = query.parameters.find(parameter => Array.isArray(parameter)
          && parameter.every(value => typeof value === 'string')) as string[] | undefined
        return { rows: units.filter(row => ids?.includes(row.id)).map(row => ({
          id: row.id,
          lexical_word_match: (row as Record<string, unknown>).lexical_word_match ?? row.lexical_match ?? false,
          lexical_match: row.lexical_match ?? false,
          lexical_exact_match: (row as Record<string, unknown>).lexical_exact_match ?? false,
          lexical_score: row.lexical_score ?? 0,
        })) }
      }
      if(query.sql.includes('WITH heads AS MATERIALIZED') || query.sql.includes('head.head_id, head.head_version')
        || query.sql.includes('scoped.current_unit_id = ANY(ARRAY(SELECT id FROM visible_units))')) {
        const selected = query.sql.includes('WITH heads AS MATERIALIZED') && searchUnitIds
          ? units.filter(unit => searchUnitIds.includes(unit.id))
          : linkedOnly || searchUnitIds
            ? units.filter(unit => query.parameters.some(param => Array.isArray(param) && param.includes(unit.id))) : units
        if (query.sql.includes('scoped.current_unit_id = ANY(ARRAY(SELECT id FROM visible_units))')
          && selected.some(row => topicMatches.some(match => match.id === row.id))) {
          return { rows: selected.map(row => {
            const metadata: Record<string, unknown> = { ...row }
            delete metadata.value_json
            delete metadata.qualifiers_json
            delete metadata.lexical_score
            delete metadata.lexical_match
            return metadata
          }) }
        }
        if (!query.sql.includes('candidate_counts AS')) return { rows: selected }
        const forceParameter = query.sql.match(/census AS MATERIALIZED \(\s+SELECT \$(\d+)::boolean/)
        const forced = query.parameters[Number(forceParameter?.[1]) - 1] === true
        const inactiveCensus = forced || !selected.some(row =>
          !('is_retracted_notice' in row && row.is_retracted_notice)
          && ((row.all_words_match ?? row.lexical_match) || ('value_ciphertext' in row && row.value_ciphertext)
            || ('qualifiers_ciphertext' in row && row.qualifiers_ciphertext)))
        const candidates = inactiveCensus ? selected : selected.filter(row => !censusOnlyUnitIds.has(row.id))
        return { rows: [{
          id: null, population_count: String(selected.length + counts.earlyNonmatches + counts.discardedNotices.length),
          early_nonmatch_count: String(counts.earlyNonmatches + selected.length - candidates.length),
          inactive_census: inactiveCensus, discarded_notice_ids: counts.discardedNotices,
          notebook_refs: notebookRefs,
          has_notices: counts.discardedNotices.length > 0 || selected.some(row => 'is_retracted_notice' in row && row.is_retracted_notice),
        }, ...candidates.map(row => ({ ...row, encrypted: !!('value_ciphertext' in row && row.value_ciphertext ||
          'qualifiers_ciphertext' in row && row.qualifiers_ciphertext), has_live_source: (sourcesByUnit.get(row.id) ?? [source]).some(id =>
          references.some(ref => ref.id === id)
            && (queryState.states.get(id) ?? (queryState.admitted ? 'available' : 'blocked')) === 'available') }))] }
      }
      if (query.sql.includes('FROM vectors CROSS JOIN terms') && query.sql.includes('AS payload(id text')) {
        return { rows: decryptedMatchRows }
      }
      if (isCandidateContentQuery(query)) return { rows: units.filter(row => query.parameters.some(param => Array.isArray(param) && param.includes(row.id))) }
      if (query.sql.startsWith(noticeEvidenceSelect)) {
        return { rows: evidenceEdges.filter(edge => query.parameters.includes(edge.unit_id)).map((edge, index) => ({
          id: edge.evidence_unit_id, unit_id: edge.unit_id, unit_sequence: index + 1, superseding_unit_id: edge.evidence_unit_id,
        })) }
      }
      if(query.sql.includes('correction.superseding_unit_id AS replacement_id'))return {rows:correctionEvidenceEdges}
      if (query.sql.includes('SELECT DISTINCT source.unit_id')) {
        return { rows: units.filter(row => query.parameters.some(parameter => Array.isArray(parameter) && parameter.includes(row.id))
          && (sourcesByUnit.get(row.id) ?? [source]).some(id => references.some(ref => ref.id === id)
            && (queryState.states.get(id) ?? (queryState.admitted ? 'available' : 'blocked')) === 'available'))
          .map(row => ({ unit_id: row.id })) }
      }
      if (query.sql.includes('knowledge_lineage_page')) {
        const requested = units.filter(row => query.parameters.some(parameter =>
          Array.isArray(parameter) && parameter.includes(row.id)))
        return { rows: [
          ...requested.flatMap(row => (sourcesByUnit.get(row.id) ?? [source]).map(sourceId => ({
            unit_id: row.id, source_object_ref_id: sourceId,
            source_version: '1', source_hash: 'aa', observed_at: row.observed_at, kind: 'source',
          }))),
          ...(quote === null ? [] : requested.map(row => ({
            id:'80000000-0000-4000-8000-000000000001',unit_id:row.id,evidence_object_ref_id:source,
            source_version:'1',source_hash:'aa',kind:'evidence',sensitivity:'normal',quote_text:quote,
            locator_json:{type:'structured_field',field_path:['content']},
          }))),
        ] }
      }
      if (query.sql.includes(' AS mail_sent_at')) {
        const notebookParam = query.sql.match(/chat\.visibility = 'private' OR ref\.id = ANY\(\$(\d+)::uuid\[\]\)/)
        const notebookIds = notebookParam ? query.parameters[Number(notebookParam[1]) - 1] as string[] : undefined
        return { rows: references
          .filter(ref => !notebookIds || !('chat_visibility' in ref) || ref.chat_visibility !== 'tenant' || notebookIds.includes(ref.id))
          .map(ref => ({ ...ref, is_proactive: proactive })) }
      }
      return {rows:[]}
    }}) as never
    const db=new Kysely<Database>({dialect:{createAdapter:()=>new PostgresAdapter(),createDriver:()=>driver,
      createIntrospector:instance=>new PostgresIntrospector(instance),createQueryCompiler:()=>new PostgresQueryCompiler()}})
    return {db,driver,queries,unit,source,subject,sourcesByUnit,setCorrectionEvidenceEdges:(value:typeof correctionEvidenceEdges)=>{correctionEvidenceEdges=value},setEvidenceEdges:(value:typeof evidenceEdges)=>{evidenceEdges=value},setQuote:(value:string)=>{quote=value},setObservedTypes:(types:string[])=>{observedTypes=types},setLinks:(value:typeof links, restrict = true)=>{links=value;linkedOnly=restrict},setProactive:(value:boolean)=>{proactive=value},setUnits:(value:typeof units)=>{units=value},gateway:new KnowledgeAtomicReadGateway(db),setReferences:(value:typeof references)=>{references=value},
      setDecryptedMatchRows: (matches: typeof decryptedMatchRows) => { decryptedMatchRows = matches },
      setSearchUnitIds: (ids: string[]) => { searchUnitIds = ids },
      setCounts: (value: typeof counts) => { counts = value },
      setNotebookRefs: (refs: string[]) => { notebookRefs = refs },
      setCensusOnlyUnits: (ids: string[]) => { censusOnlyUnitIds = new Set(ids) },
      setChatSources: (value: typeof chatSources) => { chatSources = value },
      setChatRunBindings: (value: typeof chatRunBindings) => { chatRunBindings = value },
      setResolutions: (rows: typeof resolutions) => { resolutions = rows },
      setDirectPredecessors: (rows: typeof directPredecessors) => { directPredecessors = rows },
      setDevelopmentSubjects: (rows: typeof developmentSubjects) => { developmentSubjects = rows },
      changeTopicBindingRevision: (revision: string | null = randomUUID()) => { topicBindingRevision = revision ?? undefined },
      setTopicMatches: (rows: typeof topicMatches) => { topicMatches = rows },
      setDevLiteralSeedEnabled: (value: boolean) => { devLiteralSeedEnabled = value },
    }
  }

  it.each([0, 1, 40, 101])('loads one ordered lineage page for %i assertions sharing a source', async count => {
    const f = currentFixture()
    const rows = Array.from({ length: count }, (_, i) => ({ ...f.unit, id: randomUUID(), value_json: factValue('Brevo ' + i) }))
    f.setUnits(rows)
    admissionReads.mockClear()
    try {
      const result = await f.gateway.read(globalRead)
      const bundles = f.queries.filter(q => q.sql.includes('knowledge_lineage_page'))
      expect(bundles).toHaveLength(count ? 1 : 0)
      expect(admissionReads.mock.calls.filter(([id]) => id === f.source)).toHaveLength(count ? 1 : 0)
      if (count) {
        expect(bundles[0]!.sql).toContain('UNION ALL')
        expect(bundles[0]!.sql).toContain('ORDER BY branch, sort_key, row_id')
        expect(new Set(bundles[0]!.parameters[0] as string[])).toEqual(new Set(rows.map(row => row.id)))
      }
      expect(result?.examinedCount).toBe(count)
      expect(result?.records).toHaveLength(count)
      queryState.admitted = false
      f.queries.length = 0
      expect((await f.gateway.read(globalRead))?.records).toEqual([])
      expect(f.queries.filter(isCandidateContentQuery)).toHaveLength(0)
    } finally { await f.db.destroy() }
  })

  it('restores all borrowed page settings even when a nested operation throws', async () => {
    const f = currentFixture()
    try {
      const error = new Error('aborted read')
      await expect(withPointVisibility(f.db, async () => { throw error })).rejects.toBe(error)
      expect(f.queries.at(-1)?.parameters).toEqual(['scalar', '{}', 'non_dev'])
    } finally { await f.db.destroy() }
  })

  it('prepends admitted issue, card and file matches to the existing word order for dev identifiers', async () => {
    const { db, gateway, unit, source, subject, queries, setDevelopmentSubjects, setLinks, setReferences, setUnits, sourcesByUnit } = currentFixture()
    const topic = randomUUID(), file = randomUUID(), deniedSource = randomUUID()
    const issueId = 'evt_0123456789abcdef0123456789abcdef'
    const developmentUnit = (label: string, value: string, fields: Record<string, unknown>, attrs: Partial<typeof unit> = {}) => ({
      ...unit, id: randomUUID(), label_key: label, value_type: 'string',
      value_json: { type: 'string', value } as unknown as typeof unit.value_json,
      qualifiers_json: { fields }, lexical_match: false, observed_at: new Date().toISOString(), ...attrs,
    })
    const issue = developmentUnit('dev.issue', 'Test database error', { kind: 'issue', issue_id: issueId },
      { subject_object_ref_id: topic, primary_scope_object_ref_id: topic })
    const finding = developmentUnit('dev.finding', 'S15 owner pass failed.', { kind: 'attempt', outcome: 'failed' },
      { subject_object_ref_id: topic, primary_scope_object_ref_id: topic })
    const decision = developmentUnit('dev.decision', 'owner pass decision', { kind: 'decision' })
    // With no shared words, only the decision on the named card is an object match.
    const cardOnly = developmentUnit('dev.decision', 'Unrelated queue rule', { kind: 'decision' })
    const offTopic = developmentUnit('dev.decision', 'Unrelated queue rule', { kind: 'decision' },
      { subject_object_ref_id: topic, primary_scope_object_ref_id: topic })
    const fallback = developmentUnit('dev.finding', 'Test literal match', { kind: 'research' },
      { subject_object_ref_id: topic, primary_scope_object_ref_id: topic, lexical_match: true, lexical_score: 9 })
    const denied = developmentUnit('dev.finding', 'S15 owner pass withheld', { kind: 'attempt', outcome: 'partial' })
    const units = [fallback, offTopic, cardOnly, decision, finding, issue, denied]
    setUnits(units)
    setDevelopmentSubjects([{ id: subject, object_type: 'dev_card', source_external_id: '21.39' },
      { id: file, object_type: 'dev_file', source_external_id: 'apps/other/index.ts' }])
    setLinks([{ id: randomUUID(), unit_id: finding.id, object_ref_id: file, role: 'about', origin: 'materialization', created_at: new Date() }], false)
    setReferences([[subject, 'dev_card'], [topic, 'dev_topic'], [file, 'dev_file'],
      [source, 'dev_ledger_event'], [deniedSource, 'dev_ledger_event']].map(([id, object_type]) => ({
        id: id!, object_type: object_type!, object_id: id!, chat_thread_id: '', chat_title: '', chat_message_created_at: '',
      })))
    sourcesByUnit.set(denied.id, [deniedSource])
    queryState.states.set(deniedSource, 'blocked')
    try {
      const { tenantId, userId } = input
      const result = await gateway.read({ tenantId, userId, category: 'dev', question: `21.39 S15 src/index.ts owner pass ${issueId}` })
      expect(result?.records.map(record => record.ref)).toEqual([issue, finding, decision, cardOnly, fallback].map(row => `atomic_unit:${row.id}`))
      expect(result?.examinedCount).toBe(units.length)
      expect(result?.omittedCount).toBe(1)
      expect(queryState.embeddingCalls).toBe(0)
      const fileLookup = queries.find(query => query.sql.startsWith('select "id", regexp_replace(source_external_id'))
      expect(fileLookup?.parameters).toEqual(expect.arrayContaining([tenantId, 'dev_file', 'knowledge-door', 'index.ts']))
    } finally { await db.destroy() }
  })

  it('WP3 dev literal search hybrid-ranks the complete admitted literal set without widening visibility', async () => {
    const { db, gateway, unit, source, subject, queries, setDevelopmentSubjects, setReferences, setUnits, sourcesByUnit,
      setDevLiteralSeedEnabled } = currentFixture()
    setDevLiteralSeedEnabled(true)
    const topic = randomUUID(), deniedSource = randomUUID()
    const developmentUnit = (value: string, lexicalScore: number, attrs: Partial<typeof unit> = {}) => ({
      ...unit, id: randomUUID(), label_key: 'dev.finding', value_type: 'string',
      value_json: { type: 'string', value } as unknown as typeof unit.value_json,
      qualifiers_json: { fields: { kind: 'attempt', outcome: 'failed' } }, lexical_match: true,
      lexical_word_match: true, lexical_score: lexicalScore, observed_at: '2026-10-20T10:00:00Z',
      subject_object_ref_id: topic, primary_scope_object_ref_id: topic, ...attrs,
    })
    const literalA = developmentUnit('Harness alpha', 2)
    const literalB = developmentUnit('Harness beta', 1)
    const denied = developmentUnit('Harness withheld', 9)
    setUnits([literalA, literalB, denied])
    setDevelopmentSubjects([{ id: topic, object_type: 'dev_topic', source_external_id: 'Harness topic' }])
    setReferences([[subject, 'dev_card'], [topic, 'dev_topic'], [source, 'dev_ledger_event'],
      [deniedSource, 'dev_ledger_event']].map(([id, object_type]) => ({
        id: id!, object_type: object_type!, object_id: id!, chat_thread_id: '', chat_title: '',
        chat_message_created_at: '',
      })))
    sourcesByUnit.set(denied.id, [deniedSource])
    queryState.states.set(deniedSource, 'blocked')
    queryState.semanticRanks = [[literalB.id, 1], [literalA.id, 5], [denied.id, 1]]
    try {
      const result = await gateway.read({ tenantId: input.tenantId, userId: input.userId,
        category: 'dev', question: 'Harness' })
      expect(queryState.embeddingCalls).toBe(1)
      expect(result?.records.map(record => record.ref)).toEqual([literalB, literalA].map(row => `atomic_unit:${row.id}`))
      expect(result?.records.map(record => record.ref)).not.toContain(`atomic_unit:${denied.id}`)
      expect(result?.textFilter).toMatchObject({ directMatchCount: 2 })
      expect(result?.omittedCount).toBe(1)
      expect(result?.ranking?.semanticAvailable).toBe(true)
      expect(result?.ranking?.limitations.join(' ')).toContain('added, removed and widened no match')
      expect(result?.ranking?.limitations.join(' ')).toContain('literal-match population')
      const literalQuery = queries.find(query => query.sql.includes('WITH population AS MATERIALIZED') && query.sql.includes('literal_ids'))!
      expect(literalQuery.sql).toContain('atomic_unit_sara_hidden_v1')
      const candidateQuery = queries.find(query => query.sql.includes('WITH development_seed AS MATERIALIZED'))!
      expect(candidateQuery.sql).toContain('atomic_unit_sara_hidden_v1')
      const policyQuery = queries.find(query => query.sql.includes(' AS mail_sent_at'))!
      expect(policyQuery.sql).toContain('ref.no_ai_usage = false')
      expect(policyQuery.sql).toContain('ref.deleted_at IS NULL')
    } finally { await db.destroy() }
  })

  it('Counts admitted terms and returns their evidence when only a blocked source has all words', async () => {
    const { db, gateway, unit, source, subject, setReferences, setUnits, sourcesByUnit } = currentFixture()
    const blocked = randomUUID()
    const terms = ['Harness', 'Wissen', 'Performance', 'Lesbarkeit']
    const question = terms.join(' ')
    const rows = [...terms.slice(0, 3), question].map(value => ({
      ...unit, id: randomUUID(), label_key: 'dev.finding', lexical_match: value === question,
      lexical_word_match: true, lexical_score: 1, value_json: { ...unit.value_json, fields: { fact: value } },
    }))
    setUnits(rows)
    setReferences([[subject, 'dev_card'], [source, 'dev_ledger_event'], [blocked, 'dev_ledger_event']]
      .map(([id, object_type]) => ({ id: id!, object_type: object_type!, object_id: id!, chat_thread_id: '',
        chat_title: '', chat_message_created_at: '' })))
    sourcesByUnit.set(rows[3]!.id, [blocked])
    queryState.states.set(blocked, 'blocked')
    const unused = async (): Promise<never> => { throw new Error('Expected the atomic reader') }
    const adapter = new KnowledgeReadAdapter({ read: unused }, { list: unused }, { atomic: gateway })
    const { tenantId, userId } = input
    try {
      const result = await adapter.read({ tenantId, userId, category: 'dev', question, domain: 'knowledge',
        readMode: 'search', answerContract: 'fact' })
      expect(result.records.map(record => record.ref).sort()).toEqual(rows.slice(0, 3).map(row => 'atomic_unit:' + row.id).sort())
      expect(result.meta.text_filter).toMatchObject({ predicate: 'any_simple_token_or_literal_part', direct_match_count: 3 })
      expect(result.meta.limitations).toContainEqual(expect.stringContaining('"Harness" 1, "Wissen" 1, "Performance" 1, "Lesbarkeit" 0'))
      expect(result.meta.coverage.negative_claims_allowed).toBe(false)
      expect(JSON.stringify(result.records)).not.toContain(blocked)
      const exact = await gateway.read({ tenantId, userId, category: 'dev', question: '1.114 Harness Performance' })
      expect(exact?.records).toEqual([])
      expect(exact?.ranking?.limitations).toContainEqual(expect.stringContaining('not checked separately'))
    } finally { await db.destroy() }
  })

  it('Accepts an empty sealed order without scanning heads or invoking population ranking', async () => {
    const { db, gateway, queries } = currentFixture()
    const { tenantId, userId } = input
    const order = vi.spyOn(rankedKnowledge, 'readRankedKnowledgePage').mockResolvedValue({
      rows: [], required: [], scopeDigest: '00'.repeat(32), remaining: 0, group: 'primary', next: null,
      counts: { searched: 12, withoutVector: 12, primary: 0, other: 0, inactive: 0 },
      position: { epoch: randomUUID(), digest: '11'.repeat(32), branch: 'chat', group: 'primary', after: 0 },
    })
    try {
      const result = await runWithDatabaseTenantContext({ tenantId, userId, tenantRole: 'admin' }, () =>
        gateway.readQuestionPage({ tenantId, userId, question: 'TEST 1.119 empty order', rankQuestion: true,
          memoryThreadId: randomUUID(), memoryReceiver: 'test', includeVectorRanks: true }))
      expect(order).toHaveBeenCalledOnce()
      expect(result).toMatchObject({ records: [], rankedWindow: { offset: 0, total: 0, searched: 12, withoutVector: 12 } })
      expect(result?.nextRankedPage).toBeUndefined()
      expect(queries.some(q => q.sql.includes('atomic_unit_head') || q.sql.includes('knowledge_bundle_v1'))).toBe(false)
    } finally { order.mockRestore(); await db.destroy() }
  })

  it('starts no epoch build when a harness read finds no ready epoch', async () => {
    const { db, gateway, queries } = currentFixture()
    const { tenantId, userId } = input
    const ranked = vi.spyOn(rankedKnowledge, 'readRankedKnowledgePage').mockRejectedValue(new Error('KNOWLEDGE_VIEW_UNAVAILABLE'))
    const build = vi.spyOn(epochProjection, 'refreshKnowledgeReadKeys').mockResolvedValue(null)
    vi.stubEnv('SARA_TURN_ENTRY_OWNER_USER_ID', userId)
    try {
      await runWithDatabaseTenantContext({ tenantId, userId, tenantRole: 'user' }, () => gateway.read({
        tenantId, userId, category: 'dev', question: 'Shipment status', sourceState: 'active',
        developmentRelevance: { role: 'kern-g', objects: [] },
      }))
      expect(ranked).toHaveBeenCalled()
      // The canonical read still answers.
      expect(queries.some(q => q.sql.includes('atomic_unit'))).toBe(true)
      await new Promise(resolve => setImmediate(resolve))
      expect(build).not.toHaveBeenCalled()
    } finally { ranked.mockRestore(); build.mockRestore(); vi.unstubAllEnvs(); await db.destroy() }
  })

  it('Adds development only to a private owner package and rechecks the actor', async () => {
    const { db, gateway, unit, source, subject, setReferences, setUnits, queries } = currentFixture()
    const { tenantId, userId } = input
    const question = 'What changed in your development?'
    const scope = { tenantId, userId, memoryThreadId: randomUUID(), memoryReceiver: 'owner' as const }
    const request = { ...scope, question, rankQuestion: true as const, includeVectorRanks: true as const }
    setUnits([{ ...unit, label_key: 'dev.finding' }])
    setReferences([[subject, 'dev_card'], [source, 'dev_ledger_event']].map(([id, object_type]) => ({
      id: id!, object_type: object_type!, object_id: id!, chat_thread_id: '', chat_title: '', chat_message_created_at: '',
    })))
    vi.stubEnv('SARA_TURN_ENTRY_OWNER_USER_ID', userId)
    try {
      await runWithDatabaseTenantContext({ tenantId, userId }, async () => {
        expect((await gateway.read(request))?.records.map(row => row.label_key)).toEqual(['dev.finding'])
        expect(queries.some(q => q.sql.includes("thread.visibility = 'private'") && q.parameters.includes(scope.memoryThreadId))).toBe(true)
        expect((await gateway.read({ ...request, question: 'What is the price?' }))?.records).toEqual([])
      })
      const foreign = { tenantId, userId: randomUUID() }
      await runWithDatabaseTenantContext(foreign, async () => {
        expect((await gateway.read({ ...request, ...foreign }))?.records).toEqual([])
        expect((await gateway.readUnitVersions({ ...scope, ...foreign, questionPackage: true,
          unitRefs: ['atomic_unit:' + unit.id] }))?.records).toEqual([])
      })
    } finally { vi.unstubAllEnvs(); await db.destroy() }
  })

  it('uses the exact object read when the entire dev question resolves to a subject', async () => {
    const { db, gateway, subject, queries, setDevelopmentSubjects, setUnits } = currentFixture()
    setDevelopmentSubjects([{ id: subject, object_type: 'dev_topic', source_external_id: 'Wissen' }])
    setUnits([])
    try {
      const { tenantId, userId } = input
      const result = await gateway.read({ tenantId, userId, category: 'dev', question: 'Wissen' })
      expect(result).toMatchObject({ queryRoute: 'object', records: [], examinedCount: 0 })
      expect(queries.some(query => query.sql.startsWith('select "id" from "object_ref"')
        && query.parameters.includes('Wissen') && query.parameters.includes('dev_topic'))).toBe(true)
    } finally { await db.destroy() }
  })

  it.each(['dev_topic', 'dev_card', 'dev_file'] as const)('loads one complete %s with ordinary lineage and both subject and linked assertions', async objectType => {
    const { db, gateway, unit, source, subject, setReferences, setLinks, setUnits, queries } = currentFixture()
    const topic = '40000000-0000-4000-8000-000000000002'
    const linked = { ...unit, id: randomUUID(), label_key: 'dev.finding', value_json: factValue('Linked finding') }
    const direct = { ...unit, label_key: 'dev.decision', subject_object_ref_id: topic }
    setUnits([direct, linked])
    setReferences([[subject, 'dev_card'], [topic, objectType], [source, 'dev_ledger_event']].map(([id, object_type]) =>
      ({ id: id!, object_type: object_type!, object_id: id!, chat_thread_id: '', chat_title: '', chat_message_created_at: '' })))
    setLinks([{ id: randomUUID(), unit_id: linked.id, object_ref_id: topic, role: 'about',
      origin: 'materialization', created_at: new Date('2026-10-20T10:00:00Z') }], false)
    const request = { tenantId: input.tenantId, userId: input.userId, category: 'dev' as const,
      objectType, objectId: 'Development subject' }
    try {
      const result = await gateway.read(request)
      expect(new Set(result?.records.map(record => record.ref))).toEqual(new Set([
        `atomic_unit:${direct.id}`, `atomic_unit:${linked.id}`,
      ]))
      const links = queries.filter(query => query.sql.includes('SELECT DISTINCT link.unit_id, link.object_ref_id'))
      expect(links).toHaveLength(1)
      expect(links[0]!.sql).toContain('public.atomic_unit_visible_v1')
      expect(links[0]!.sql).toContain('ref.deleted_at IS NULL AND ref.no_ai_usage = FALSE')
      const heads = queries.filter(query => query.sql.includes('head.head_id, head.head_version'))
      expect(heads).toHaveLength(1)
      expect(heads[0]!.parameters).toContainEqual([linked.id])
      expect(heads[0]!.sql).not.toContain('__sara_keyset_cursor')
      expect(heads[0]!.sql).toMatch(/order by "observed_at" desc nulls last, "id" desc nulls last$/i)
      const lineage = queries.find(query => query.sql.includes('knowledge_lineage_page'))!
      expect(lineage.sql).toContain('evidence.observed_at, evidence.policy_snapshot_json')
      queryState.sourceHash = 'bb'
      expect((await gateway.read(request))?.records).toEqual([])
    } finally { queryState.sourceHash = 'aa'; await db.destroy() }
  })

  it('marks a headless dev decision on an object page and does not count it as applying', async () => {
    const { db, gateway, unit, source, subject, setReferences, setUnits } = currentFixture()
    const topic = '40000000-0000-4000-8000-000000000002'
    const headed = { ...unit, head_id: randomUUID(), head_version: 1, label_key: 'dev.rule', subject_object_ref_id: topic }
    const headless = { ...unit, id: randomUUID(), label_key: 'dev.decision', subject_object_ref_id: topic,
      head_id: null, head_version: null, exposure_state: null }
    // Two state assertions need distinct text or the reader correctly groups them before admission.
    const unverified = { ...headless, id: randomUUID(), label_key: 'dev.rule', value_json: factValue('Independent assertion without a matching head.') }
    setUnits([headed, headless, unverified] as any)
    setReferences([[subject, 'dev_card'], [topic, 'dev_topic'], [source, 'dev_ledger_event']].map(([id, object_type]) =>
      ({ id: id!, object_type: object_type!, object_id: id!, chat_thread_id: '', chat_title: '', chat_message_created_at: '' })))
    const unused = async (): Promise<never> => { throw new Error('Object pages use the atomic reader') }
    const adapter = new KnowledgeReadAdapter({ read: unused }, { list: unused }, { atomic: gateway })
    try {
      const page = await adapter.read({ tenantId: input.tenantId, userId: input.userId, domain: 'knowledge',
        readMode: 'object', category: 'dev', recordRef: 'dev_topic:Development topic', answerContract: 'list' })
      const claims = new Map(page.records.map(record => [record.ref, JSON.parse(String(record.assertion_json))]))
      expect(claims.get(`atomic_unit:${headless.id}`)).toMatchObject({ status: 'active', current_validity: 'unconfirmed' })
      expect(claims.get(`atomic_unit:${headed.id}`)).not.toHaveProperty('current_validity')
      expect(page.meta).toMatchObject({ total: 2, current_count: 1, historical_unconfirmed_count: 1, withheld_validity_count: 1 })
      expect(JSON.stringify(page)).not.toContain(unverified.id)
      expect(page.meta.coverage.negative_claims_allowed).toBe(false)
      expect(page.meta.limitations.join(' ')).toContain('never present them as current')
    } finally { await db.destroy() }
  })

  it('fuses sentence word matches with every admitted semantic rank including rank 301', async () => {
    const { db, gateway, unit, source, subject, setReferences, setUnits, sourcesByUnit } = currentFixture()
    const blockedSource = randomUUID()
    setReferences([[subject, 'dev_card'], [source, 'dev_ledger_event'], [blockedSource, 'dev_ledger_event']]
      .map(([id, object_type]) => ({ id: id!, object_type: object_type!, object_id: id!, chat_thread_id: '',
        chat_title: '', chat_message_created_at: '' })))
    const word = { ...unit, value_json: factValue('Knowledge search takes a long time.'),
      label_key: 'dev.finding', lexical_score: 9 }
    const both = { ...word, value_json: factValue('Knowledge search spends time ranking results.'),
      id: randomUUID(), lexical_score: 1 }
    const semantic = { ...word, value_json: factValue('Database latency dominates retrieval.'),
      id: randomUUID(), lexical_match: false }
    const beyondRank = { ...semantic, value_json: factValue('An index reduces lookup latency.'), id: randomUUID() }
    const denied = { ...semantic, id: randomUUID() }
    setUnits([word, both, semantic, beyondRank, denied])
    sourcesByUnit.set(denied.id, [blockedSource])
    queryState.states.set(blockedSource, 'blocked')
    queryState.semanticRanks = [[semantic.id, 1], [both.id, 2], [beyondRank.id, 301], [denied.id, 3]]
    const { tenantId, userId } = input
    try {
      const result = await gateway.read({ tenantId, userId, category: 'dev', question: 'why does the knowledge search take so long' })
      expect(result?.records.map(record => record.ref)).toEqual([both, word, semantic, beyondRank].map(row => `atomic_unit:${row.id}`))
      expect(result?.ranking).toMatchObject({ indexedCount: 3, eligibleCount: 4 })
      expect(queryState.rankedUnits).toHaveLength(4)
      expect(queryState.rankedUnits).not.toContainEqual(expect.objectContaining({ unitId: denied.id }))
    } finally { await db.destroy() }
  })

  it('reports the full cosine count on a sentence miss and shows records only on the explicit similar read', async () => {
    const { db, gateway, unit, source, subject, setReferences, setUnits } = currentFixture()
    setReferences([[subject, 'dev_card'], [source, 'dev_ledger_event']].map(([id, object_type]) =>
      ({ id: id!, object_type: object_type!, object_id: id!, chat_thread_id: '', chat_title: '', chat_message_created_at: '' })))
    const lower = { ...unit, value_json: factValue('The surface has a thin exosphere.'),
      label_key: 'dev.finding', lexical_match: false }
    const higher = { ...lower, value_json: factValue('Pressure at the lunar surface is near zero.'), id: randomUUID() }
    const outside = { ...lower, id: randomUUID(), value_json: factValue('The lunar surface has craters.') }
    setUnits([lower, higher, outside])
    queryState.similarities = new Map([
      [lower.id, { rank: 2, similarity: 0.45 }],
      [higher.id, { rank: 1, similarity: 0.8 }],
      [outside.id, { rank: 3, similarity: 0.44 }],
    ])
    const { tenantId, userId } = input
    const read = { tenantId, userId, category: 'dev', question: 'Wie hoch ist der Luftdruck auf dem Mond' } as const
    try {
      expect(await gateway.read(read)).toMatchObject({ records: [], developmentSimilarCount: 2,
        ranking: { indexedCount: 3, eligibleCount: 3 } })
      const similar = await gateway.read({ ...read, developmentSimilar: true })
      expect(similar?.records.map(record => record.ref)).toEqual([higher, lower].map(row => `atomic_unit:${row.id}`))
      queryState.similarities.clear()
      expect(await gateway.read(read)).toMatchObject({ records: [], developmentSimilarCount: null,
        ranking: { indexedCount: 0, eligibleCount: 3 } })
    } finally { await db.destroy() }
  })

  it('keeps individual proof revisions, order and access when checking exact units together', async () => {
    const { db, driver, gateway, queries, unit, setUnits, subject, source, sourcesByUnit, setChatSources, setReferences } = currentFixture()
    const { tenantId, userId } = input
    const scope = { tenantId, userId }
    const units = [unit, { ...unit, id: randomUUID() }]
    const refs = units.map(row => 'atomic_unit:' + row.id)
    const testSource = randomUUID()
    sourcesByUnit.set(units[1]!.id, [testSource])
    setReferences([
      { id: subject, object_type: 'chat_thread', object_id: subject, chat_thread_id: subject, chat_title: 'Owner chat' },
      ...[source, testSource].map(id => ({
        id, object_type: 'chat_message', object_id: id, chat_thread_id: subject, chat_title: 'Owner chat',
      })),
    ])
    setChatSources([{ id: source, title: 'Owner', sender: 'owner' }, { id: testSource, title: 'TEST: other', sender: 'owner_delegate' }])
    const begin = vi.spyOn(driver, 'beginTransaction')
    try {
      await runWithDatabaseTenantContext(scope, async () => {
        const expected = new Map<string, string | null>()
        for (const row of units) {
          setUnits([row])
          const ref = 'atomic_unit:' + row.id
          const page = await gateway.read({ ...scope, section: 'recent_changes', recentChanges: { unitRefs: [ref] } })
          expect(page?.records.some(record => record.ref === ref)).toBe(true)
          if (row === units[1]) expect(page!.records[0]!.origin).toBe('test')
          expected.set(ref, page!.revision)
        }
        setUnits(units)
        queries.length = 0
        begin.mockClear()
        const missing = 'atomic_unit:' + randomUUID()
        const actual = await gateway.readExactUnitRevisions(scope, [refs[1]!, missing, refs[0]!, refs[1]!])
        expect([...actual]).toEqual([[refs[1], expected.get(refs[1]!)], [missing, null], [refs[0], expected.get(refs[0]!)]])
        expect(new Set(expected.values()).size).toBe(2)
        expect(begin).toHaveBeenCalledTimes(1)
        expect(begin).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
          accessMode: 'read only', isolationLevel: 'repeatable read',
        }))
        expect(queries.filter(query => query.sql.includes('knowledge_lineage_page'))).toHaveLength(1)
        expect(queries.filter(query => query.sql.includes(' AS mail_sent_at'))).toHaveLength(1)
        expect(queries.filter(query => query.sql.includes('inner join "chat_messages" as "message"'))).toHaveLength(1)
        queryState.admitted = false
        expect([...(await gateway.readExactUnitRevisions(scope, refs)).values()]).toEqual([null, null])
        queryState.admitted = true
        queryState.sourceVersion = 'revised'
        expect([...(await gateway.readExactUnitRevisions(scope, refs)).values()]).toEqual([null, null])
      })
    } finally { await db.destroy() }
  })

  it('keeps the full exact unit set across change pages and does not widen notebook exceptions', async () => {
    const { db, gateway, queries, unit, setUnits, setSearchUnitIds } = currentFixture()
    const { tenantId, userId } = input
    const scope = { tenantId, userId }
    const units = Array.from({ length: 26 }, () => ({ ...unit, id: randomUUID() }))
    const refs = units.map(row => 'atomic_unit:' + row.id)
    setUnits(units)
    // The fixture only applies exact ID predicates with its selector enabled.
    setSearchUnitIds(units.map(row => row.id))
    try {
      await runWithDatabaseTenantContext(scope, async () => {
        expect((await gateway.readExactUnitRevisions(scope, [])).size).toBe(0)
        const result = await gateway.readExactUnitRevisions(scope, refs)
        expect([...result.keys()]).toEqual(refs)
        expect([...result.values()].every(Boolean)).toBe(true)
        expect(queries.filter(query => query.sql.includes('knowledge_lineage_page'))).toHaveLength(2)
        queries.length = 0
        setUnits([{ ...units[0]!, label_key: 'sara.chat_note' }, units[1]!])
        await gateway.readExactUnitRevisions(scope, refs.slice(0, 2))
        expect(queries.filter(query => query.sql.includes(' AS mail_sent_at'))).toHaveLength(2)
      })
    } finally { await db.destroy() }
  })

  it('reads one System C candidate and lineage batch while retaining each subject result', async () => {
    const { db, driver, gateway, queries, unit, setLinks } = currentFixture()
    const { tenantId, userId } = input
    const scope = { tenantId, userId }
    const subjects: SystemCKnowledgeSubject[] = [
      { objectType: 'user', objectId: userId },
      { objectType: 'contact', objectId: 'unavailable' },
      { objectType: 'company', objectId: input.objectId },
    ]
    setLinks([{ id: '90000000-0000-4000-8000-000000000001', unit_id: unit.id,
      object_ref_id: '40000000-0000-4000-8000-000000000002', role: 'about', origin: 'relink',
      created_at: new Date('2026-11-02T10:01:00Z') }])
    const begin = vi.spyOn(driver, 'beginTransaction')
    try {
      await runWithDatabaseTenantContext(scope, async () => {
        begin.mockClear()
        admissionReads.mockClear()
        const actual = await gateway.readSystemCSubjects(scope, subjects)
        expect(admissionReads.mock.calls.length).toBeGreaterThan(0)
        expect(new Set(admissionReads.mock.calls.map(([id]) => id)).size).toBe(admissionReads.mock.calls.length)
        expect(begin).toHaveBeenCalledTimes(1)
        expect(begin).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
          accessMode: 'read only', isolationLevel: 'repeatable read',
        }))
        const batch = queries.find(query => query.sql.includes('WITH system_c_subjects AS MATERIALIZED'))!
        expect(batch.sql).toContain('UNION ALL')
        expect(batch.sql).toContain('ORDER BY position, observed_at DESC NULLS LAST')
        expect(batch.sql).toContain('JOIN atomic_unit_head h ON h.contradiction_group_id = linked.contradiction_group_id')
        const linked = batch.sql.split('linked_transitions AS MATERIALIZED (')[1]!.split('), system_c_heads AS (')[0]!
        expect(linked).toContain('SELECT t.unit_id, t.contradiction_group_id')
        expect(linked).toContain('FROM atomic_unit_transition t')
        expect(linked).toContain('AND t.contradiction_group_id IS NOT NULL')
        expect(batch.sql.replace(/\s+/g, ' ')).toContain(
          'SELECT DISTINCT t.contradiction_group_id FROM linked_transitions t WHERE t.unit_id = ANY(subject.linked_unit_ids)',
        )
        expect(batch.sql).not.toContain('SELECT DISTINCT linked_transition.contradiction_group_id')
        expect(JSON.parse(String(batch.parameters[0])).map((subject: { position: number }) => subject.position)).toEqual([0, 2])
        for (const relation of ['FROM public.atomic_unit_object_link AS link',
          'FROM atomic_unit_derivation_source', 'FROM atomic_unit_evidence evidence']) {
          const reads = queries.filter(query => query.sql.includes(relation))
          expect(reads).toHaveLength(1)
          expect(reads[0]!.parameters).toContainEqual([unit.id])
        }
        expect(actual.map(result => result?.records.map(record => record.ref) ?? null))
          .toEqual([[`atomic_unit:${unit.id}`], null, [`atomic_unit:${unit.id}`]])
        expect(actual.map(result => result?.sourceState?.inactive_total ?? null)).toEqual([0, null, 0])
        const expected = []
        for (const subject of subjects) expected.push(await gateway.read({ ...scope, ...subject, bulkSubjectLineage: true }))
        expect(actual).toEqual(expected)
      })
    } finally { await db.destroy() }
  })

  it("reads the person's own entries and their links in one statement each, however many there are", async () => {
    const { db, gateway, queries, unit, setUnits, setLinks } = currentFixture()
    const ownRef = '40000000-0000-4000-8000-000000000002'
    // Equal statements from one source are delivered as one record, so every entry says something else.
    const units = Array.from({ length: 205 }, (_, i) => ({ ...unit, value_json: factValue(`Entry ${i + 1}`),
      id: `70000000-0000-4000-8000-${String(i + 1).padStart(12, '0')}` }))
    setUnits(units)
    setLinks(units.map((row, i) => ({ id: `90000000-0000-4000-8000-${String(i + 1).padStart(12, '0')}`, unit_id: row.id,
      object_ref_id: ownRef, role: 'about', origin: 'relink', created_at: new Date('2026-11-02T10:01:00Z') })))
    try {
      const { tenantId, userId } = input
      const page = await runWithDatabaseTenantContext({ tenantId, userId }, () =>
        gateway.read({ tenantId, userId, objectType: 'user', objectId: userId }))
      expect(new Set(page!.records.map(record => record.ref))).toEqual(new Set(units.map(row => `atomic_unit:${row.id}`)))
      // Each further page would read and sort the complete set again.
      const candidates = queries.filter(query => query.sql.includes('head.head_id, head.head_version'))
      expect(candidates).toHaveLength(1)
      expect(candidates[0]!.sql).toContain('order by "observed_at" desc nulls last, "id" desc nulls last')
      expect(candidates[0]!.sql).not.toMatch(/ limit \$\d+$/)
      expect(queries.filter(query => query.sql.includes('SELECT DISTINCT link.unit_id'))).toHaveLength(1)
      expect(queries.filter(query => query.sql.includes('link.id > '))).toEqual([])
    } finally { await db.destroy() }
  })

  it('rejects a mismatched actor before executing a System C query', async () => {
    const { db, gateway, queries } = currentFixture()
    const scope = { tenantId: input.tenantId, userId: input.userId }
    try {
      await runWithDatabaseTenantContext({ ...scope, tenantId: 'other-tenant' }, async () => {
        await expect(gateway.readSystemCSubjects(scope, [{ objectType: 'user', objectId: scope.userId }]))
          .rejects.toThrow('TODAY_USER_CONTEXT_REQUIRED')
      })
      expect(queries).toEqual([])
    } finally { await db.destroy() }
  })

  it.each(['25P04', '57014'])('preserves the meaning of PostgreSQL %s at the knowledge deadline', async code => {
    const { db, gateway, queries } = currentFixture()
    const failure = Object.assign(new Error('database read stopped'), { code })
    queryState.onHeads = () => { throw failure }
    vi.useFakeTimers()
    try {
      const read = runReadAdapterWithDeadline({
        timeoutMs: 40, emptyResult: emptyDeadlineResult,
        read: async signal => {
          await gateway.read({ ...globalRead, signal })
          throw new Error('Expected the database read to fail')
        },
      })
      if (code === '57014') {
        await expect(read).rejects.toBe(failure)
      } else {
        await vi.advanceTimersByTimeAsync(40)
        expect(await read).toMatchObject({
          records: [], meta: { read_outcome: { status: 'deadline' },
            coverage: { complete_for_request: false, negative_claims_allowed: false } },
        })
      }
      const settings = queries.findIndex(query => query.sql.includes("set_config('transaction_timeout'"))
      expect(settings).toBe(0)
      expect(queries[settings]?.sql).toContain("set_config('statement_timeout'")
      expect(Number(queries[settings]?.parameters[0])).toBeGreaterThan(0)
      expect(Number(queries[settings]?.parameters[0])).toBeLessThanOrEqual(40)
    } finally { vi.useRealTimers(); await db.destroy() }
  })

  it('does not send knowledge queries when the checkout arrives after its deadline', async () => {
    const { db, driver, gateway, queries } = currentFixture()
    const acquire = driver.acquireConnection.bind(driver)
    let release!: () => void
    const waiting = new Promise<void>(resolve => { release = resolve })
    driver.acquireConnection = async () => { await waiting; return acquire() }
    vi.useFakeTimers()
    try {
      const timings: Record<string, number> = {}
      let gatewayRead!: ReturnType<typeof gateway.read>
      const read = runReadAdapterWithDeadline({
        timeoutMs: 40, emptyResult: emptyDeadlineResult,
        read: async signal => {
          gatewayRead = withStepTimings(timings, () => gateway.read({ ...globalRead, signal }))
          await gatewayRead
          return emptyDeadlineResult
        },
      })
      await vi.advanceTimersByTimeAsync(40)
      expect((await read).meta.read_outcome?.status).toBe('deadline')
      release()
      await expect(gatewayRead).rejects.toMatchObject({ name: 'TimeoutError' })
      expect(queries).toEqual([])
      expect(timings['knowledge.atomic.deadline_reached']).toBe(1)
      for (const phase of ['object_links', 'resolution', 'chat_origins', 'mail_senders', 'revision']) {
        expect(timings['knowledge.atomic.' + phase + '_calls']).toBe(0)
        expect(timings['knowledge.atomic.' + phase + '_ms']).toBe(0)
      }
    } finally { vi.useRealTimers(); await db.destroy() }
  })

  it('bounds a paged knowledge read by the same deadline inside its transaction', async () => {
    const { db, gateway, queries } = currentFixture()
    try {
      const read = await runReadAdapterWithDeadline({
        timeoutMs: 5_000, emptyResult: emptyDeadlineResult,
        continuation: { token: 'broker-run-token', restarting: false, retain: vi.fn() },
        read: async signal => {
          await gateway.read({ ...globalRead, signal })
          return emptyDeadlineResult
        },
      })
      expect(read.meta.read_outcome).toBeUndefined()
      const settings = queries.findIndex(query => query.sql.includes("set_config('transaction_timeout'"))
      expect(settings).toBe(0)
      expect(queries[settings]?.sql).toContain("set_config('statement_timeout'")
      const armed = Number(queries[settings]?.parameters[0])
      expect(armed).toBeGreaterThan(0)
      expect(armed).toBeLessThanOrEqual(5_000)
    } finally { await db.destroy() }
  })

  it('ends the retained read at the deadline and lets the next page restart it', async () => {
    const { db, driver, gateway, queries } = currentFixture()
    const acquire = driver.acquireConnection.bind(driver)
    let release!: () => void
    const waiting = new Promise<void>(resolve => { release = resolve })
    driver.acquireConnection = async () => { await waiting; return acquire() }
    const retain = vi.fn()
    vi.useFakeTimers()
    try {
      let gatewayRead!: ReturnType<typeof gateway.read>
      const read = runReadAdapterWithDeadline({
        timeoutMs: 40, emptyResult: emptyDeadlineResult,
        continuation: { token: 'broker-run-token', restarting: false, retain },
        read: async signal => {
          gatewayRead = gateway.read({ ...globalRead, signal })
          await gatewayRead
          return emptyDeadlineResult
        },
      })
      await vi.advanceTimersByTimeAsync(40)
      const expired = await read
      // A read whose transaction the deadline already ended cannot serve a later page: page next
      // restarts the same selectors instead of inheriting an open transaction.
      expect(expired.meta.read_outcome).toMatchObject({ status: 'deadline', state: 'restarted', restart_required: true })
      expect(retain).not.toHaveBeenCalled()
      release()
      await expect(gatewayRead).rejects.toMatchObject({ name: 'TimeoutError' })
      expect(queries).toEqual([])
    } finally { vi.useRealTimers(); await db.destroy() }
  })

  it('serves active literal matches first, then exposes only origin for a gone source', async () => {
    const { db, driver, gateway, unit, source, subject, sourcesByUnit, setUnits, setQuote } = currentFixture()
    const active = { ...unit, id: '70000000-0000-4000-8000-000000000002' }
    const begin = vi.spyOn(driver, 'beginTransaction')
    const timings: Record<string, number> = {}
    sourcesByUnit.set(active.id, [subject])
    queryState.states.set(source, 'no_longer_available')
    const request = { tenantId: input.tenantId, userId: input.userId, question: 'Brevo', sourceState: 'auto' } as const
    try {
      setUnits([unit, active])
      const primary = await withStepTimings(timings, () => gateway.read(request))
      expect(primary?.records.map(record => record.ref)).toEqual([`atomic_unit:${active.id}`])
      expect(primary?.sourceState).toEqual({
        served: 'active', inactive_matching: 1, inactive_total: null, inactive_total_status: 'not_computed',
      })
      expect(timings[censusTiming]).toBe(0)
      expect(timings['knowledge.atomic.heads_calls']).toBe(1)
      const counted = await gateway.read({ ...request, section: 'current' })
      expect(primary?.records).toEqual(counted?.records)
      expect(primary?.textFilter?.directMatchCount).toBe(counted?.textFilter?.directMatchCount)
      expect(counted?.sourceState).toEqual(primary?.sourceState)

      const sqlCountedTimings: Record<string, number> = {}
      setUnits([{ ...unit, all_words_match: false }, { ...active, all_words_match: false }])
      const sqlCounted = await withStepTimings(sqlCountedTimings, () => gateway.read(request))
      expect(sqlCounted?.records).toEqual(primary?.records)
      expect(sqlCounted?.textFilter?.directMatchCount).toBe(primary?.textFilter?.directMatchCount)
      expect(sqlCounted?.sourceState).toEqual(primary?.sourceState)
      expect(sqlCountedTimings[censusTiming]).toBe(1)

      const explicitTimings: Record<string, number> = {}
      const explicit = await withStepTimings(explicitTimings, () => gateway.read({ ...request, sourceState: 'inactive' }))
      expect(explicit?.sourceState).toEqual({ served: 'inactive', inactive_matching: 1, inactive_total: 1 })
      const countedInactive = await gateway.read({ ...request, sourceState: 'inactive', section: 'current' })
      expect(explicit?.records).toEqual(countedInactive?.records)
      expect(explicitTimings[censusTiming]).toBe(1)
      expect(explicitTimings['knowledge.atomic.heads_calls']).toBe(1)

      setQuote('Deleted source text')
      setUnits([unit])
      begin.mockClear()
      const retryTimings: Record<string, number> = {}
      const secondary = await withStepTimings(retryTimings, () => gateway.read(request))
      expect(secondary?.sourceState).toEqual({ served: 'inactive', inactive_matching: 1, inactive_total: 1 })
      expect(secondary?.records[0]).toMatchObject({
        source_state: 'inactive', sources_available: 0, sources_total: 1, limitations: ['SOURCE_NO_LONGER_AVAILABLE'],
        sources: expect.arrayContaining([expect.objectContaining({ source_state: 'no_longer_available',
          source_origin: { object_type: 'chat_message', occurred_at: unit.observed_at, from: null, provider: 'sara' } })]),
      })
      expect(JSON.stringify(secondary)).not.toContain('Deleted source text')
      expect(JSON.stringify(secondary)).not.toContain('Synthetic earlier chat')
      expect(JSON.stringify(secondary)).not.toContain('locator')
      expect(secondary?.records.map(record => record.ref)).toEqual(explicit?.records.map(record => record.ref))
      expect(retryTimings[censusTiming]).toBe(2)
      expect(retryTimings['knowledge.atomic.heads_calls']).toBe(2)
      expect(begin).toHaveBeenCalledTimes(1)
      expect(begin).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ isolationLevel: 'repeatable read' }))
      expect((await gateway.read({ ...request, sourceState: 'active' }))?.records).toEqual([])
    } finally { await db.destroy() }
  })

  it('keeps the complete reference projection and correlates its mailbox and thread proofs', async () => {
    const { db, gateway, queries, source, subject, setReferences } = currentFixture({ hasActiveMailbox: true })
    setReferences([
      { id: subject, object_type: 'chat_thread', object_id: subject, chat_thread_id: subject, chat_title: '' },
      { id: source, object_type: 'email_thread', object_id: source, chat_thread_id: subject, chat_title: '' },
    ])
    try {
      await gateway.read(globalRead)
      const references = queries.find(query => query.sql.includes(' AS mail_native_missing'))!
      expect(references.parameters).toContainEqual([subject, source])
      expect(references.sql).toContain('owned_source.tenant_id = "ref"."tenant_id"')
      expect(references.sql).toContain('owned_source.id = "ref"."object_id"')
      expect(references.sql).toContain('parent_mail.tenant_id=owned_source.tenant_id AND parent_mail.thread_id=owned_source.id')
      expect(references.sql.match(/OFFSET 0/g)).toHaveLength(2)
      expect(references.sql).toContain('ref.no_ai_usage = false')
      expect(references.sql).toContain('mailbox_read_setting')
    } finally { await db.destroy() }
  })

  it('rejects a foreign tenant before text search can read candidates', async () => {
    const { db, gateway, queries } = currentFixture()
    queryState.authorized = false
    try {
      for (const section of [undefined, 'sources'] as const) {
        await expect(gateway.read({ ...globalRead, section })).rejects.toThrow('ATOMIC_QUERY_WORKSPACE_ACCESS_DENIED')
      }
      expect(queries).toEqual([])
    } finally { queryState.authorized = true; await db.destroy() }
  })

  it('Omits native joins only for development-only file reads and still checks sources', async () => {
    const { db, gateway, queries, unit, source, subject, setReferences, setUnits, setDevelopmentSubjects,
      setObservedTypes } = currentFixture()
    const { tenantId, userId } = input
    const key = 'apps/core/src/index.ts'
    const request = { tenantId, userId, category: 'dev' as const, question: '',
      developmentRelevance: { role: 'planner', objects: [{ type: 'file' as const, key }] } }
    setDevelopmentSubjects([{ id: subject, object_type: 'dev_file', source_external_id: key }])
    // A file action shows the latest recent failed attempt for an identified issue.
    const finding = { ...unit, observed_at: new Date().toISOString(), label_key: 'dev.finding', development_subject_key: key,
      development_subject_type: 'dev_file', development_subject_object_id: subject,
      qualifiers_json: { fields: { kind: 'attempt', outcome: 'failed', issue_id: 'file-read' } } }
    setUnits([finding])
    setReferences([
      { id: subject, object_type: 'dev_file', object_id: subject, chat_thread_id: '', chat_title: '' },
      { id: source, object_type: 'dev_ledger_event', object_id: source, chat_thread_id: '', chat_title: '' },
    ])
    const policy = () => queries.find(query => query.sql.includes(' AS mail_sent_at'))!.sql
    vi.stubEnv('SARA_KNOWLEDGE_DOOR_ACTOR_USER_ID', userId)
    try {
      await runWithDatabaseTenantContext({ tenantId, userId }, async () => {
        const admitted = await gateway.read(request)
        expect(admitted?.records.map(record => record.ref)).toEqual([`atomic_unit:${unit.id}`])
        expect(policy()).not.toContain('LEFT JOIN LATERAL')
        expect(policy()).toContain('false AS is_proactive')
        expect(policy()).toContain('ref.no_ai_usage = false')
        expect(policy()).toContain('ref.deleted_at IS NULL')
        expect(policy()).toContain('uconnector_record')
        expect(policy()).toContain('"ref"."object_type" IN (')
        queryState.states.set(source, 'blocked')
        expect((await gateway.read(request))?.records).toEqual([])
        queryState.states.delete(source)
        queries.length = 0
        setObservedTypes(['dev_file', 'dev_ledger_event', 'chat_message'])
        expect((await gateway.read(request))?.records).toEqual(admitted?.records)
        expect(policy()).toContain('FROM chat_messages m')
      })
    } finally { vi.unstubAllEnvs(); await db.destroy() }
  })

  it('Scopes only the empty-object binding prefix and preserves the later stages', async () => {
    const { db, gateway, queries, setUnits } = currentFixture()
    const { tenantId, userId } = input
    const scope = { tenantId, userId }
    const read = {
      ...scope, category: 'dev' as const, sourceState: 'active' as const, question: 'Shipment status',
      developmentRelevance: { role: 'planner', objects: [] },
      developmentPage: { characters: 10_000, lineCharacters: () => 1 },
    }
    setUnits([])
    vi.stubEnv('SARA_KNOWLEDGE_DOOR_ACTOR_USER_ID', userId)
    const bindingHeads = 'scoped.current_unit_id = ANY(ARRAY(SELECT id FROM visible_units))'
    try {
      await runWithDatabaseTenantContext(scope, async () => {
        const first = await gateway.read(read)
        expect(first?.developmentPage).toEqual({
          remaining: 0, nextRef: 'development:remaining', uncounted_stages: ['structure', 'text'],
        })
        expect(queries.some(query => query.sql.includes(bindingHeads))).toBe(true)

        queries.length = 0
        await gateway.read({ ...read, developmentPage: { ...read.developmentPage, afterRef: 'development:remaining' } })
        expect(queries.some(query => query.sql.includes('heads AS MATERIALIZED'))).toBe(true)
        expect(queries.some(query => query.sql.includes(bindingHeads))).toBe(false)

        queries.length = 0
        await gateway.read({ ...read, developmentRelevance: { role: 'planner', objects: [{ type: 'card', key: '1.110' }] } })
        expect(queries.some(query => query.sql.includes('development_action_units AS MATERIALIZED'))).toBe(true)
        expect(queries.some(query => query.sql.includes(bindingHeads))).toBe(false)
      })
    } finally { vi.unstubAllEnvs(); await db.destroy() }
  })

  it('Rechecks admission and ranks topic questions without transferring dictionaries', async () => {
    const { db, gateway, queries, unit, source, subject, setReferences, setUnits,
      changeTopicBindingRevision, setTopicMatches } = currentFixture()
    const { tenantId, userId } = input
    const scope = { tenantId, userId }
    const read = {
      ...scope, category: 'dev' as const, sourceState: 'active' as const, question: 'Shipment status',
      developmentRelevance: { role: 'planner', objects: [] },
      developmentPage: { characters: 10_000, lineCharacters: () => 1 },
    }
    const fields = { author_kind: 'owner', kind: 'rolenote', rule_key: 'alle/shipment', topics: ['Shipment'] }
    const rule = { ...unit, label_key: 'dev.rule', unit_type: 'rule', value_type: 'string',
      value_json: { type: 'string', value: 'note alle shipment von owner pin: Track the shipment.' } as unknown as typeof unit.value_json,
      qualifiers_json: { fields },
      development_subject_key: 'Shipping', development_subject_type: 'dev_topic',
      development_subject_object_id: subject,
    }
    const refs = [
      { id: subject, object_type: 'dev_topic', object_id: subject, chat_thread_id: '', chat_title: '', source_provider: 'knowledge-door' },
      { id: source, object_type: 'dev_ledger_event', object_id: source, chat_thread_id: '', chat_title: '', source_provider: 'knowledge-door' },
    ]
    setUnits([rule])
    setReferences(refs)
    setTopicMatches([{ id: rule.id, lexical_match: true, lexical_word_match: true, lexical_exact_match: true, lexical_score: 1 }])
    const bindingHeads = 'scoped.current_unit_id = ANY(ARRAY(SELECT id FROM visible_units))'
    vi.stubEnv('SARA_KNOWLEDGE_DOOR_ACTOR_USER_ID', userId)
    try {
      await runWithDatabaseTenantContext(scope, async () => {
        expect((await gateway.read(read))?.records.map(record => record.ref)).toEqual([`atomic_unit:${rule.id}`])
        expect(queries.some(query => query.sql.includes(bindingHeads))).toBe(true)
        expect(queries.some(query => query.sql.includes('AS topic_lexemes'))).toBe(false)
        expect(queries.some(query => query.sql.includes(' AS mail_native_missing'))).toBe(true)

        queries.length = 0
        const warm = await gateway.read({ ...read, question: 'Where is the shipment?' })
        expect(warm?.records).toMatchObject([{ ref: `atomic_unit:${rule.id}`, value: rule.value_json, qualifiers: { fields } }])
        expect(queries.some(query => query.sql.includes('public.knowledge_delivery_revision'))).toBe(true)
        expect(queries.some(query => query.sql.includes(bindingHeads))).toBe(true)
        const ranked = queries.filter(query => query.sql.includes('AS topic_pin_header'))
        expect(ranked).toHaveLength(1)
        expect(ranked[0]?.sql).toContain('AS topic_prefix_match')
        const scores = queries.filter(query => query.sql.includes('public.atomic_unit_dev_binding_vocabulary_v1'))
        expect(scores).toHaveLength(1)
        expect(scores[0]?.parameters.filter(Array.isArray)).toEqual([[rule.id], [rule.id]])
        expect(scores[0]?.sql).toContain('ARRAY[]::text[]')
        expect(ranked[0]?.sql).not.toContain('AS topic_lexemes')
        expect(queries.some(query => query.sql.includes('AS document(id uuid, lexemes text[])'))).toBe(false)
        expect(queries.some(query => query.sql.includes(' AS mail_native_missing'))).toBe(true)
        expect(queries.filter(isCandidateContentQuery)).toHaveLength(1)
        expect(queries.find(isCandidateContentQuery)?.parameters).toContainEqual([rule.id])

        queries.length = 0
        queryState.states.set(source, 'blocked')
        expect((await gateway.read(read))?.records).toEqual([])
        expect(queries.filter(isCandidateContentQuery)).toHaveLength(0)
        queryState.states.delete(source)

        // Missing revisions must neither authorize reuse nor create a reusable snapshot.
        changeTopicBindingRevision(null)
        for (const question of ['Shipment status', 'Where is the shipment?']) {
          queries.length = 0
          const fallback = await gateway.read({ ...read, question })
          expect(fallback?.records).toMatchObject([{ ref: `atomic_unit:${rule.id}` }])
          expect(fallback?.ranking?.limitations).toContainEqual(expect.stringContaining('missing revision'))
          expect(queries.some(query => query.sql.includes('public.atomic_unit_dev_binding_vocabulary_v1'))).toBe(false)
          expect(queries.some(query => query.sql.includes('SELECT DISTINCT lexeme FROM document_lexemes'))).toBe(true)
          expect(queries.some(query => query.sql.includes('AS topic_lexemes'))).toBe(false)
        }

        changeTopicBindingRevision()
        setUnits([])
        expect((await gateway.read(read))?.records).toEqual([])

        changeTopicBindingRevision()
        const withdrawn = { ...rule, qualifiers_json: { fields: { ...fields, withdrawn: true } } }
        setUnits([withdrawn])
        const result = await gateway.read(read)
        expect(result?.records).toEqual([])
        expect(result?.developmentInactiveMatching).toBe(1)
      })
      queries.length = 0
      const nonOwner = { tenantId, userId: randomUUID() }
      await runWithDatabaseTenantContext(nonOwner, async () => {
        expect(await gateway.read({ ...read, ...nonOwner })).toBeNull()
      })
      const foreign = { tenantId: randomUUID(), userId }
      await runWithDatabaseTenantContext(foreign, async () => {
        expect(await gateway.read({ ...read, ...foreign })).toBeNull()
      })
      expect(queries).toEqual([])
    } finally { vi.unstubAllEnvs(); await db.destroy() }
  })

  it.each(['NoAI', 'deleted', 'foreign mailbox', 'foreign chat note'] as const)('keeps %s content out of bulk text search', async boundary => {
    const { db, gateway, queries, unit, source, subject, setReferences, setObservedTypes, setUnits } = currentFixture({ hasActiveMailbox: true })
    const subjectRef = { id: subject, object_type: 'chat_thread', object_id: subject, chat_thread_id: subject, chat_title: '' }
    if (boundary === 'deleted') {
      setReferences([subjectRef, { ...subjectRef, id: source, object_type: 'chat_message', object_id: source }])
      queryState.states.set(source, 'no_longer_available')
    } else if (boundary === 'foreign chat note') {
      setUnits([{ ...unit, label_key: 'sara.chat_note', unit_type: 'observation' }])
      setReferences([])
      setObservedTypes(['chat_thread', 'chat_message'])
    } else {
      setReferences([subjectRef])
      if (boundary === 'foreign mailbox') setObservedTypes(['chat_thread', 'email_thread'])
    }
    try {
      let narrowSourceState: KnowledgeAtomicReadResult['sourceState']
      for (const section of [undefined, 'sources'] as const) {
        queries.length = 0
        const timings: Record<string, number> = {}
        const result = await withStepTimings(timings, () => gateway.read({ ...globalRead, section }))
        const references = queries.find(query => query.sql.includes(' AS mail_sent_at'))!
        expect(references.parameters).toContainEqual([subject, source])
        expect(references.sql).toContain('ref.no_ai_usage = false')
        expect(references.sql).toContain('chat_message.deleted_at IS NOT NULL')
        if (boundary === 'foreign mailbox') expect(references.sql).toContain('mailbox_read_setting')
        if (boundary === 'foreign chat note') {
          expect(references.sql).toMatch(/chat\.owner_user_id = \$\d+::uuid AND \(chat\.visibility = 'private' OR ref\.id = ANY/)
          expect(references.parameters).toContain(input.userId)
        }
        expect(result?.records).toEqual([])
        if (section === undefined) {
          expect(timings[censusTiming]).toBe(2)
          expect(result?.sourceState?.inactive_total).toEqual(expect.any(Number))
          narrowSourceState = result?.sourceState
        } else expect(result?.sourceState).toEqual(narrowSourceState)
      }
    } finally { await db.destroy() }
  })

  it('keeps partially sourced assertions active and excludes blocked or stale lineage from both counts', async () => {
    const { db, gateway, unit, source, subject, sourcesByUnit, setReferences } = currentFixture()
    const third = '30000000-0000-4000-8000-000000000003'
    setReferences([{ id: subject, object_type: 'chat_thread', object_id: subject, chat_thread_id: subject, chat_title: '' },
      { id: source, object_type: 'chat_message', object_id: source, chat_thread_id: subject, chat_title: '' },
      { id: third, object_type: 'chat_message', object_id: third, chat_thread_id: subject, chat_title: '' }])
    sourcesByUnit.set(unit.id, [subject, source, third])
    const request = { tenantId: input.tenantId, userId: input.userId, question: 'Brevo', sourceState: 'auto' } as const
    try {
      queryState.states.set(source, 'no_longer_available')
      expect((await gateway.read(request))?.records[0]).toMatchObject({ source_state: 'active', sources_available: 2, sources_total: 3 })
      queryState.states.set(subject, 'no_longer_available')
      queryState.states.set(third, 'no_longer_available')
      expect((await gateway.read(request))?.records[0]).toMatchObject({ source_state: 'inactive', sources_available: 0, sources_total: 3 })
      queryState.states.set(third, 'blocked')
      const denied = await gateway.read({ ...request, sourceState: 'inactive' })
      expect(denied).toMatchObject({ records: [], omittedCount: 1, sourceState: { inactive_matching: 0, inactive_total: 0 },
        textFilter: { preTextAdmissionFailuresByReason: { incomplete_assertion: 0, unavailable_required_reference: 0,
          source_policy_or_lineage: 1, incomplete_conflict: 0 } } })
      queryState.states.set(third, 'available')
      queryState.sourceVersion = '2'
      expect(await gateway.read(request)).toMatchObject({ records: [], omittedCount: 1,
        sourceState: { inactive_matching: 0, inactive_total: 0 } })
    } finally { await db.destroy() }
  })

  it('counts inactive units when a supersession notice is the only admitted direct match', async () => {
    const { db, gateway, unit, source, subject, sourcesByUnit, setUnits } = currentFixture()
    const notice = { ...unit, id: '70000000-0000-4000-8000-000000000002', lexical_score: 1,
      is_retracted_notice: true, retirement_state: 'superseded' }
    sourcesByUnit.set(notice.id, [subject])
    queryState.states.set(source, 'blocked')
    setUnits([unit, notice])
    const timings: Record<string, number> = {}
    try {
      const result = await withStepTimings(timings, () => gateway.read(globalRead))
      expect(result?.records).toMatchObject([{ ref: `atomic_unit:${notice.id}`, lifecycle_notice: true }])
      expect(result?.textFilter?.directMatchCount).toBe(1)
      expect(result?.sourceState).toEqual({ served: 'active', inactive_matching: 0, inactive_total: 0 })
      expect(timings[censusTiming]).toBe(2)
    } finally { await db.destroy() }
  })

  it('keeps rank-question reads active and reports both inactive counts with no lexical match', async () => {
    const { db, gateway, unit, source, subject, sourcesByUnit, setUnits } = currentFixture()
    const active = { ...unit, id: '70000000-0000-4000-8000-000000000002', lexical_match: false }
    sourcesByUnit.set(active.id, [subject])
    queryState.states.set(source, 'no_longer_available')
    setUnits([{ ...unit, lexical_match: false }, active])
    try {
      const result = await gateway.read({ tenantId: input.tenantId, userId: input.userId,
        question: 'Different words', rankQuestion: true, sourceState: 'auto' })
      expect(result?.records.map(record => record.ref)).toEqual([`atomic_unit:${active.id}`])
      expect(result?.sourceState).toEqual({ served: 'active', inactive_matching: 0, inactive_total: 1 })
    } finally { await db.destroy() }
  })

  it('1.4 S5 passes only readable non-notice unit data and source lineage to ranking, preferring the active head', async () => {
    const { db, gateway, unit, setUnits, setQuote, queries } = currentFixture()
    const active = { ...unit, label_schema_version: 2, head_id: 'head-active', head_version: 3,
      exposure_state: 'active', valid_from: '2020-01-01T00:00:00Z', valid_until: null }
    const contested = { ...active, head_id: 'head-contested', head_version: 4, exposure_state: 'contested' }
    const occurrence = { ...active, id: '70000000-0000-4000-8000-000000000002', head_id: null,
      head_version: null, exposure_state: null }
    const notice = { ...active, id: '70000000-0000-4000-8000-000000000003', is_retracted_notice: true }
    setUnits([active, contested, occurrence, notice] as any)
    setQuote('Original test statement') // Evidence authorizes disclosure but is not a derivation source.
    try {
      await gateway.read({ tenantId: input.tenantId, userId: input.userId, question: 'Which tool?', rankQuestion: true })
      expect(queryState.rankedUnits).toHaveLength(2)
      expect(queryState.rankedUnits).toEqual(expect.arrayContaining([
        expect.objectContaining({ unitId: active.id, labelKey: 'chat.source_fact', labelSchemaVersion: 2,
          validFrom: '2020-01-01T00:00:00Z', validUntil: null, sensitivity: 'normal',
          head: { exposureState: 'active', headVersion: 3 },
          sources: expect.arrayContaining([{ objectRefId: '30000000-0000-4000-8000-000000000001', sourceVersion: '1', sourceHash: 'aa' }]) }),
        expect.objectContaining({ unitId: occurrence.id, head: null }),
      ]))
      const heads = queries.find(query => query.sql.includes('WITH heads AS MATERIALIZED'))!
      expect(heads.sql).toContain('u.label_schema_version')
      queryState.admitted = false
      await gateway.read({ tenantId: input.tenantId, userId: input.userId, question: 'Which tool?', rankQuestion: true })
      expect(queryState.rankedUnits).toEqual([])
    } finally { queryState.admitted = true; await db.destroy() }
  })

  it('1.4 S1 ranks runtime bundle questions while the same model search stays literal', async () => {
    const { db, gateway, unit, setUnits } = currentFixture()
    const question = 'Which email marketing tool does Synthetic person use?'
    setUnits([{ ...unit, lexical_match: false }])
    const unused = async (): Promise<never> => { throw new Error('Search must use the atomic reader') }
    const adapter = new KnowledgeReadAdapter({ read: unused }, { list: unused }, { atomic: gateway })
    try {
      for (const purpose of ['fact', 'open_work'] as const) {
        // A person-only open-work bundle reads the profile. A topic requests question-wide ranking.
        const target = purpose === 'fact' ? { kind: 'person' as const, name: 'Synthetic person' }
          : { kind: 'topic' as const, name: 'email marketing' }
        const bundle = buildChatReadBundle({ purpose, targets: [target] }, question)
        const leaf = workspaceReadSingleSchema.parse(bundle.reads.find(read =>
          read.domain === 'knowledge' && !read.name))
        expect(leaf).toMatchObject({ question, rank_question: true })
        const dispatched = dispatchChatReadBundle(bundle, 'TEST 1.4 S1')
        expect(dispatched.toolCalls[0]?.arguments).toMatchObject({ reads: expect.arrayContaining([
          expect.objectContaining({ domain: 'knowledge', rank_question: true }),
        ]) })
        expect(canonicalAgentToolSchemas.workspace_read.safeParse(leaf).success).toBe(false)
        expect(canonicalAgentToolSchemas.workspace_read.safeParse(bundle).success).toBe(false)
        const mapped = toWorkspaceReadAdapterInput({ workspace: leaf,
          tenantId: input.tenantId, userId: input.userId })
        if (mapped.domain !== 'knowledge') throw new Error('Expected the knowledge adapter')
        const ranked = await adapter.read(mapped)
        expect(ranked.records).toEqual(expect.arrayContaining([expect.objectContaining({ ref: `atomic_unit:${unit.id}` })]))
        expect(JSON.stringify(ranked.records)).toContain('Brevo')
      }
      expect(queryState.embeddingCalls).toBe(2)
      const literal = await gateway.read({ tenantId: input.tenantId, userId: input.userId, question })
      expect(literal?.records).toEqual([])
      expect(literal?.textFilter).toMatchObject({ directMatchCount: 0, reason: 'NO_ADMITTED_TEXT_MATCH' })
      expect(queryState.embeddingCalls).toBe(2)
      queryState.admitted = false
      const denied = await gateway.read({ tenantId: input.tenantId, userId: input.userId, question, rankQuestion: true })
      expect(denied?.records).toEqual([])
    } finally { queryState.admitted = true; await db.destroy() }
  })
  it('S-20 uses the applied all-token predicate and returns an empty reason without an embedding or unrelated fallback', async () => {
    const { db, gateway, unit, setUnits, queries } = currentFixture()
    setUnits([{ ...unit, lexical_score: 1, lexical_match: false }])
    try {
      const result = await gateway.read({ tenantId: input.tenantId, userId: input.userId, question: 'Missing full phrase' })
      expect(result?.records).toEqual([])
      expect(result?.textFilter).toMatchObject({ text: 'Missing full phrase', directMatchCount: 0,
        linkedEvidenceCount: 0, reason: 'NO_ADMITTED_TEXT_MATCH', excludedCount: 1, unassessedCount: 0 })
      expect(queryState.embeddingCalls).toBe(0)
      expect(queries.filter(isCandidateContentQuery)).toHaveLength(0)
      const candidates = queries.find(query => query.sql.includes('candidate_counts AS'))!
      expect(candidates.sql).toContain('text_match.lexical_match AS all_words_match')
      expect(candidates.sql).toContain('c.all_words_match AS lexical_match')
      expect(candidates.sql).toContain('ts_rank_cd(u.search_tsv, terms.rank_query)')
      expect(candidates.parameters).toContain('Missing full phrase')
      // Text exclusions are not mislabeled as source-admission gaps.
      expect(result?.omittedCount).toBe(0)
      setUnits([])
      expect((await gateway.read({ tenantId: input.tenantId, userId: input.userId, question: 'Missing full phrase' }))?.textFilter)
        .toMatchObject({ directMatchCount: 0, reason: 'NO_ADMITTED_TEXT_MATCH',
          preTextAdmissionFailuresByReason: { incomplete_assertion: 0, unavailable_required_reference: 0,
            source_policy_or_lineage: 0, incomplete_conflict: 0 } })
    } finally { await db.destroy() }
  })
  it('Shares the predicate after decryption and pages exact hits ahead of comparable parts', async () => {
    const { db, gateway, unit, setUnits, queries, setDecryptedMatchRows } = currentFixture()
    const hit = (n: number, fact: string, match = true, exact = false) => ({
      ...unit,
      id: `70000000-0000-4000-8000-${String(n).padStart(12, '0')}`,
      value_json: { ...unit.value_json, fields: { fact } },
      lexical_match: match, lexical_word_match: true, lexical_exact_match: exact,
      lexical_score: exact ? 0.1 : 0.2,
    })
    const exact = hit(1, 'licht plan', true, true)
    const leading = hit(2, 'lichtquelle plan')
    const interior = hit(3, 'tageslichtfenster plan')
    const suffix = hit(4, 'sonnenlicht plan')
    const missingToken = hit(5, 'sonnenlicht', false)
    const protectedUnit = hit(6, 'nordlicht plan', false)
    const fixtureKey = randomUUID()
    const keys = vi.spyOn(keyRings, 'getGeneralEncryptionKeyRing').mockReturnValue({
      domain: 'general', source: 'file', activeVersion: 'test-v1', legacyVersion: null,
      activeKey: () => fixtureKey,
      legacyKey: () => { throw new Error('No legacy fixture key') },
      keyForVersion: () => fixtureKey,
    })
    const codec = new AtomicUnitPayloadRowCodec(new AtomicUnitPayloadCipherAdapter())
    const encrypted = { ...protectedUnit, sensitivity: 'sensitive', value_type: 'string',
      lexical_word_match: false, ...codec.encodePayload({
        tenantId: input.tenantId, workspaceKey: TENANT_WORKSPACE_KEY, recordKind: 'unit', recordId: protectedUnit.id,
        schemaVersion: '1', qualifierSchemaVersion: '1', valueType: 'string', sensitivity: 'sensitive',
        hasObjectReference: false, value: { type: 'string', value: 'nordlicht plan' },
        qualifiers: { schema_id: 'empty.v1', schema_version: 1, fields: {} },
      }),
    }
    setUnits([leading, encrypted, missingToken, interior, suffix, exact] as Parameters<typeof setUnits>[0])
    setDecryptedMatchRows([{ id: encrypted.id, lexical_match: true, lexical_word_match: true,
      lexical_exact_match: false, lexical_score: 0.2 }])
    const unused = async (): Promise<never> => { throw new Error('Search must use the atomic reader') }
    const adapter = new KnowledgeReadAdapter({ read: unused }, { list: unused }, { atomic: gateway })
    const request = { tenantId: input.tenantId, userId: input.userId, domain: 'knowledge',
      readMode: 'search', question: 'licht-plan', answerContract: 'list', count: 2, requestedCount: 2 } as const
    try {
      const first = await adapter.read(request)
      expect(first.records.map(record => record.ref)).toEqual([`atomic_unit:${exact.id}`, `atomic_unit:${leading.id}`])
      expect(first.meta.text_filter).toMatchObject({ text: 'licht-plan',
        predicate: 'all_simple_tokens_or_literal_parts', direct_match_count: 5, remaining_count: 3 })
      const second = await adapter.read({ ...request, cursor: first.meta.continuation.token! })
      const last = await adapter.read({ ...request, cursor: second.meta.continuation.token! })
      expect([...first.records, ...second.records, ...last.records].map(record => record.ref))
        .toEqual([exact, leading, interior, suffix, encrypted].map(row => `atomic_unit:${row.id}`))
      expect(last.meta.continuation.token).toBeNull()

      const spaced = await gateway.read({ ...request, question: 'licht plan' })
      expect(spaced?.records.map(record => record.ref))
        .toEqual([exact, leading, interior, suffix, encrypted].map(row => `atomic_unit:${row.id}`))
      const stored = queries.find(query => query.sql.includes('text_matches AS MATERIALIZED'))!
      const decrypted = queries.find(query => query.sql.includes('AS payload(id text'))!
      for (const statement of [stored, decrypted]) {
        expect(statement.parameters).toContain('licht plan')
        expect(statement.sql).toContain("quote_literal(token.lexeme)||':*'")
        expect(statement.sql).toContain('strpos(document.lexeme_text, token.lexeme_text) > 0')
        expect(statement.sql).toContain('matched_count = cardinality(terms.lexemes)')
      }
      expect(decrypted.parameters.some(parameter => String(parameter).includes('nordlicht plan'))).toBe(true)

      queryState.admitted = false
      queries.length = 0
      const zero = await adapter.read({ ...request, question: "'!licht & plan" })
      expect(zero.records).toEqual([])
      expect(zero.meta.text_filter).toMatchObject({ direct_match_count: 0, remaining_count: 0,
        pre_text_admission_failure_count: expect.any(Number), inspected_scope: 'admitted_stored_knowledge' })
      expect(zero.meta.limitations).toContainEqual(expect.stringMatching(/Source admission failed before the final text filter for [1-9]\d* candidates/))
      expect(zero.meta.coverage.negative_claims_allowed).toBe(false)
      expect(queries.find(query => query.sql.includes('text_matches AS MATERIALIZED'))?.parameters).toContain("'!licht & plan")
      expect(queries.some(query => query.sql.includes('AS payload(id text'))).toBe(false)
    } finally {
      queryState.admitted = true
      keys.mockRestore()
      await db.destroy()
    }
  })
  it('Reads a development sentence search in three pages and payloads only the page', async () => {
    const { db, gateway, unit, source, subject, setReferences, setUnits, queries } = currentFixture()
    setReferences([[subject, 'dev_card'], [source, 'dev_ledger_event']].map(([id, object_type]) =>
      ({ id: id!, object_type: object_type!, object_id: id!, chat_thread_id: '', chat_title: '', chat_message_created_at: '' })))
    const hit = (label: string, score: number) => ({ ...unit, id: randomUUID(), label_key: label,
      lexical_match: true, lexical_word_match: true, lexical_exact_match: false, lexical_score: score })
    const firstUnit = hit('dev.finding', 0.4)
    const secondUnit = hit('dev.decision', 0.3)
    const thirdUnit = hit('dev.finding', 0.2)
    setUnits([thirdUnit, firstUnit, secondUnit])
    const unused = async (): Promise<never> => { throw new Error('Search must use the atomic reader') }
    const adapter = new KnowledgeReadAdapter({ read: unused }, { list: unused }, { atomic: gateway })
    const request = { tenantId: input.tenantId, userId: input.userId, domain: 'knowledge' as const,
      category: 'dev' as const, readMode: 'search' as const, answerContract: 'list' as const,
      question: 'why does the knowledge search take so long', count: 1, requestedCount: 1 }
    try {
      const whole = await adapter.read({ ...request, count: 10, requestedCount: 10 })
      const expected = whole.records.map(record => record.ref)
      expect(expected).toHaveLength(3)
      queries.length = 0
      const direct = await gateway.read({ tenantId: input.tenantId, userId: input.userId,
        category: 'dev', question: request.question })
      // Direct delivery groups identical occurrences only after hydration.
      expect(direct?.records).toMatchObject([
        { ref: expected[0], value: firstUnit.value_json, also_recorded_as: [{ ref: expected[2] }] },
        { ref: expected[1], value: secondUnit.value_json },
      ])
      expect(queries.some(query => query.sql.includes('matched_vectors AS MATERIALIZED'))).toBe(true)
      expect(queries.filter(isCandidateContentQuery)).toHaveLength(1)
      queries.length = 0
      const pages = [await adapter.read(request)]
      const pageOneQueries = queries.splice(0)
      const heads = pageOneQueries.find(query => query.sql.includes('WITH heads AS MATERIALIZED'))!.sql
      expect(heads).toContain("SELECT h.* FROM heads h WHERE h.exposure_state IN ('active', 'contested')")
      expect(heads).toContain('SELECT current_unit_id FROM heads')
      expect(heads.split('current_heads AS MATERIALIZED')[1]!.split('head_claims AS MATERIALIZED')[0])
        .toContain("h.label_key LIKE 'dev.%'")
      const references = pageOneQueries.find(query => query.sql.includes(' AS mail_sent_at'))!.sql
      expect(references).toContain("ref.privacy_flags ->> 'ai_context_enabled' AS ai_context_enabled")
      expect(references).toContain('ref.source_version, ref.source_hash, ref.visibility_scope, ref.deleted_at')
      const statements = pageOneQueries.map(query => query.sql)
      expect(statements.findIndex(sql => sql.includes('FROM public.atomic_unit_object_link AS link')))
        .toBeGreaterThan(statements.findIndex(sql => sql.includes('knowledge_lineage_page')))
      pages.push(await adapter.read({ ...request, cursor: pages[0]!.meta.continuation.token! }))
      const pageTwoQueries = queries.splice(0)
      pages.push(await adapter.read({ ...request, cursor: pages[1]!.meta.continuation.token! }))
      const pageThreeQueries = queries.splice(0)
      expect(pages.map(page => page.records.map(record => record.ref))).toEqual(expected.map(ref => [ref]))
      expect(pages.map(page => page.meta.coverage.examined_count)).toEqual([3, 3, 3])
      expect(pages.map(page => page.meta.coverage.returned_count)).toEqual([1, 1, 1])
      expect(pages.map(page => page.meta.coverage.has_more)).toEqual([true, true, false])
      expect(pages[2]!.meta.continuation.token).toBeNull()

      const pageIds = (statements: CompiledQuery[]) => statements.filter(isCandidateContentQuery)
        .flatMap(statement => statement.parameters.filter(parameter => Array.isArray(parameter)
          && parameter.every(value => typeof value === 'string')) as string[][])
      expect(pageIds(pageOneQueries)[0]).toEqual([expected[0]!.slice('atomic_unit:'.length)])
      expect(pageIds(pageTwoQueries)[0]).toEqual([expected[1]!.slice('atomic_unit:'.length)])
      expect(pageIds(pageThreeQueries)[0]).toEqual([expected[2]!.slice('atomic_unit:'.length)])
      for (const statements of [pageOneQueries, pageTwoQueries, pageThreeQueries])
        expect(pageIds(statements).every(ids => ids.length <= request.requestedCount)).toBe(true)
    } finally { await db.destroy() }
  })

  it('keeps off-page development sentence lineage and object links in the revision', async () => {
    const { db, gateway, unit, source, subject, setReferences, setUnits, setLinks, setQuote } = currentFixture()
    setReferences([[subject, 'dev_card'], [source, 'dev_ledger_event']].map(([id, object_type]) =>
      ({ id: id!, object_type: object_type!, object_id: id!, chat_thread_id: '', chat_title: '', chat_message_created_at: '' })))
    const first = { ...unit, label_key: 'dev.finding', lexical_score: 0.4 }
    const second = { ...unit, id: randomUUID(), label_key: 'dev.decision', lexical_score: 0.3 }
    setUnits([first, second])
    setQuote('Admitted sentence evidence')
    const read = () => gateway.read({ tenantId: input.tenantId, userId: input.userId, category: 'dev',
      question: 'why does the knowledge search take so long', knowledgePage: { offset: 0, size: 1 } })
    try {
      const initial = await read()
      const link = { id: randomUUID(), unit_id: second.id, object_ref_id: subject,
        role: 'about', origin: 'materialization', created_at: new Date('2026-10-20T10:00:00Z') }
      setLinks([link], false)
      const revised = await read()
      expect(revised?.revision).not.toEqual(initial?.revision)
      expect(revised?.records).toMatchObject([
        { ref: `atomic_unit:${first.id}`, sources: [{ source_state: 'available' }, { quote: 'Admitted sentence evidence' }] },
        { ref: `atomic_unit:${second.id}`, object_links: [{ object_ref_id: subject, role: 'about' }],
          sources: [{ source_state: 'available' }, { quote: 'Admitted sentence evidence' }] },
      ])
      queryState.sourceHash = 'bb'
      expect((await read())?.records).toEqual([])
    } finally { queryState.sourceHash = 'aa'; await db.destroy() }
  })

  it('counts only the first failed admission check for each omitted text candidate', async () => {
    const { db, gateway, unit, setUnits, sourcesByUnit } = currentFixture()
    const unavailableRef = '20000000-0000-4000-8000-000000000099'
    const incompleteAssertion = { ...unit, id: '70000000-0000-4000-8000-000000000002',
      assessment: null, subject_object_ref_id: unavailableRef }
    const unavailableReference = { ...unit, id: '70000000-0000-4000-8000-000000000003',
      primary_scope_object_ref_id: unavailableRef }
    const missingLineage = { ...unit, id: '70000000-0000-4000-8000-000000000004' }
    const incompleteConflict = { ...unit, id: '70000000-0000-4000-8000-000000000005',
      exposure_state: 'contested', contradiction_group_id: '90000000-0000-4000-8000-000000000001' }
    sourcesByUnit.set(unavailableReference.id, [])
    sourcesByUnit.set(missingLineage.id, [])
    setUnits([unit, incompleteAssertion, unavailableReference, missingLineage, incompleteConflict])
    try {
      const result = await gateway.read(globalRead)
      expect(result?.records.map(record => record.ref)).toEqual([`atomic_unit:${unit.id}`])
      expect(result?.omittedCount).toBe(4)
      expect(result?.textFilter?.preTextAdmissionFailuresByReason).toEqual({
        incomplete_assertion: 1, unavailable_required_reference: 1,
        source_policy_or_lineage: 1, incomplete_conflict: 1,
      })
    } finally { await db.destroy() }
  })

  it('S-20 lifts admitted correction evidence before standalone hits, deduplicates it, and excludes unreadable endpoints', async () => {
    const { db, gateway, unit, setUnits, setCorrectionEvidenceEdges, queries } = currentFixture()
    const replacement = { ...unit, value_json: factValue('Pipedrive sync is disabled.'), lexical_score: 1 }
    const predecessor = { ...unit, id: '70000000-0000-4000-8000-000000000002', lexical_score: 0,
      lexical_match: false, is_retracted_notice: true, retirement_state: 'superseded', superseding_unit_id: replacement.id }
    const evidence = { ...unit, value_json: factValue('The connector was disconnected.'),
      id: '70000000-0000-4000-8000-000000000003', lexical_score: 0, lexical_match: false }
    const standalone = { ...unit, value_json: factValue('Pipedrive exports are archived.'),
      id: '70000000-0000-4000-8000-000000000004', lexical_score: 2 }
    const unreadable = '70000000-0000-4000-8000-000000000099'
    setUnits([standalone, evidence, predecessor, replacement] as any)
    setCorrectionEvidenceEdges([
      { replacement_id: replacement.id, predecessor_id: predecessor.id, evidence_id: evidence.id },
      { replacement_id: replacement.id, predecessor_id: predecessor.id, evidence_id: evidence.id },
      { replacement_id: replacement.id, predecessor_id: predecessor.id, evidence_id: unreadable },
    ])
    try {
      const result = await gateway.read({ tenantId: input.tenantId, userId: input.userId, question: 'Pipedrive' })
      expect(result?.records.map(record => record.ref)).toEqual([
        `atomic_unit:${replacement.id}`, `atomic_unit:${evidence.id}`, `atomic_unit:${standalone.id}`,
      ])
      expect(result?.textFilter).toMatchObject({ directMatchCount: 2, linkedEvidenceCount: 1,
        contestedContextCount: 0, excludedCount: 1 })
      expect(JSON.stringify(result)).not.toContain(unreadable)
      const edges = queries.find(query => query.sql.includes('correction.superseding_unit_id AS replacement_id'))!
      expect(edges.sql).toContain("correction.transition_type = 'user_correct'")
      expect(edges.sql).toContain("evidence.reason_code = 'OWNER_CORRECTION_EVIDENCE'")
      expect(edges.sql).toContain('correction.unit_id = ANY(')
      expect(edges.sql).toContain('evidence.superseding_unit_id = ANY(')
      expect(edges.parameters).toContain(input.tenantId)
      expect(edges.parameters).toContainEqual(expect.arrayContaining([replacement.id, predecessor.id, evidence.id, standalone.id]))
    } finally { await db.destroy() }
  })
  it('preserves correction and contested context while skipping inactive census-only candidates', async () => {
    const { db, gateway, unit, source, subject, sourcesByUnit, setReferences, setUnits,
      setCorrectionEvidenceEdges, setCensusOnlyUnits, queries } = currentFixture()
    const replacement = { ...unit, value_json: factValue('Pipedrive sync is disabled.'), lexical_score: 1 }
    const predecessor = { ...unit, id: '70000000-0000-4000-8000-000000000002', lexical_match: false,
      is_retracted_notice: true, retirement_state: 'superseded' }
    const evidence = { ...unit, value_json: factValue('The connector was disconnected.'),
      id: '70000000-0000-4000-8000-000000000003', lexical_match: false }
    const unrelated = { ...unit, id: '70000000-0000-4000-8000-000000000004', lexical_match: false }
    const group = { exposure_state: 'contested', contradiction_group_id: '90000000-0000-4000-8000-000000000001' }
    const matchedGroup = { ...unit, value_json: factValue('Pipedrive imports run daily.'),
      ...group, id: '70000000-0000-4000-8000-000000000005', lexical_score: 1 }
    const sibling = { ...unit, value_json: factValue('Imports run weekly.'),
      ...group, id: '70000000-0000-4000-8000-000000000006', lexical_match: false }
    const encryptedNotice = { ...unit, id: '70000000-0000-4000-8000-000000000007', lexical_match: false,
      is_retracted_notice: true, value_json: null, value_ciphertext: Buffer.from('retired') }
    const inactiveNonmatch = { ...unrelated, id: '70000000-0000-4000-8000-000000000008' }
    const withheldNonmatch = { ...unrelated, id: '70000000-0000-4000-8000-000000000009' }
    const gone = '30000000-0000-4000-8000-000000000008'
    const blocked = '30000000-0000-4000-8000-000000000009'
    setReferences([
      { id: subject, object_type: 'chat_thread', object_id: subject, chat_thread_id: subject, chat_title: '' },
      ...[source, gone, blocked].map(id => ({
        id, object_type: 'chat_message', object_id: id, chat_thread_id: subject, chat_title: '',
      })),
    ])
    sourcesByUnit.set(unrelated.id, [source, gone])
    sourcesByUnit.set(inactiveNonmatch.id, [gone])
    sourcesByUnit.set(withheldNonmatch.id, [gone, blocked])
    queryState.states.set(gone, 'no_longer_available')
    queryState.states.set(blocked, 'blocked')
    setUnits([replacement, predecessor, evidence, unrelated, matchedGroup, sibling, encryptedNotice, inactiveNonmatch, withheldNonmatch] as any)
    setCensusOnlyUnits([inactiveNonmatch.id, withheldNonmatch.id])
    setCorrectionEvidenceEdges([{ replacement_id: replacement.id, predecessor_id: predecessor.id, evidence_id: evidence.id }])
    try {
      const result = await gateway.read({ tenantId: input.tenantId, userId: input.userId, question: 'Pipedrive' })
      const byRef = new Map(result?.records.map(record => [record.ref, record]))
      expect(byRef.get(`atomic_unit:${replacement.id}`)?.text_match).toMatchObject({ kind: 'direct' })
      expect(byRef.get(`atomic_unit:${evidence.id}`)?.text_match).toMatchObject({ kind: 'linked_evidence' })
      expect(byRef.get(`atomic_unit:${sibling.id}`)?.text_match).toMatchObject({ kind: 'contested_context' })
      expect(byRef.has(`atomic_unit:${unrelated.id}`)).toBe(false)
      expect(result?.textFilter).toMatchObject({ directMatchCount: 2, linkedEvidenceCount: 1, contestedContextCount: 1, unassessedCount: 1 })
      expect(result?.sourceState).toEqual({
        served: 'active', inactive_matching: 0, inactive_total: null, inactive_total_status: 'not_computed',
      })
      expect(result?.omittedCount).toBe(0)
      const census = queries.find(query => query.sql.includes('candidate_counts AS'))!
      expect(queries.some(query => query.sql.trimStart().startsWith('SELECT DISTINCT source.unit_id'))).toBe(false)
      expect(census.parameters).toContain(input.tenantId)
      expect(census.parameters).toContain(TENANT_WORKSPACE_KEY)
      expect(census.sql).toContain('WHERE (all_words_match OR encrypted) AND NOT is_retracted_notice')
      expect(census.sql).toContain('census.inactive_census OR p.keep_for_context')
      expect(census.sql).toContain('NOT inactive_census OR NOT no_live_source')
      expect(census.sql.replace(/\s+/g, ' ')).toContain('live_sources AS MATERIALIZED ( SELECT DISTINCT source.unit_id FROM source_edges source')
      expect(census.sql).toContain('WHERE (source.source_object_ref_id IN (SELECT id FROM live_references)) IS TRUE')
      expect(census.sql).toContain('LEFT JOIN live_sources live ON live.unit_id = p.unit_id')
      expect(census.sql).toContain('live.unit_id IS NULL AS no_live_source')
      expect(census.sql).toContain('ref.deleted_at IS NULL')
      expect(census.sql).toContain('message.deleted_at IS NULL')
      expect(census.sql).toContain('ELSE false')
      const lineageQuery = queries.find(query => query.sql.includes("'source'::text AS kind"))!
      expect(lineageQuery.parameters).toContainEqual([
        replacement.id, predecessor.id, evidence.id, matchedGroup.id, sibling.id, encryptedNotice.id,
      ])
      const modes = queries.filter(query => query.sql.includes("set_config('app.atomic_unit_visibility_mode'"))
      expect(modes).toHaveLength(1)
      expect(modes[0]!.parameters).toEqual(['bulk'])
      const bulkQueries = queries.slice(queries.indexOf(modes[0]!) + 1)
      expect(bulkQueries).toContain(census)
      expect(bulkQueries).toContain(lineageQuery)
      for (const statement of ['WITH heads AS MATERIALIZED', 'FROM visible_units u CROSS JOIN terms',
        'WITH RECURSIVE chain AS', 't.superseding_unit_id AS unit_id, t.unit_id AS predecessor_id',
        'correction.superseding_unit_id AS replacement_id',
        noticeEvidenceSelect,
        'select distinct "object_type" from "object_ref"', ' AS mail_sent_at']) {
        expect(bulkQueries.some(query => query.sql.includes(statement))).toBe(true)
      }
    } finally { await db.destroy() }
  })
  it('keeps the notebook exception and counts a live nonmatching note without reading its lineage', async () => {
    const { db, gateway, unit, source, subject, queries, setReferences, setUnits,
      setSearchUnitIds, setCounts, setNotebookRefs } = currentFixture()
    const assertion = { ...unit, lexical_score: 1 }
    const note = { ...unit, id: '70000000-0000-4000-8000-000000000002', label_key: 'sara.chat_note',
      unit_type: 'observation', lexical_match: false }
    const thread = { id: subject, object_type: 'chat_thread', object_id: subject, chat_thread_id: subject,
      chat_title: 'TEST notebook', chat_visibility: 'tenant' }
    const message = { id: source, object_type: 'chat_message', object_id: source,
      chat_thread_id: '20000000-0000-4000-8000-000000000002', chat_title: 'TEST private source', chat_visibility: 'private' }
    setReferences([thread, message])
    setUnits([assertion, note])
    try {
      // Model the earlier candidate output, where the nonmatching note still arrived with its lineage.
      const previous = await gateway.read(globalRead)
      expect(previous?.records.map(record => record.ref)).toEqual([`atomic_unit:${unit.id}`])
      expect(previous?.examinedCount).toBe(2)
      expect(previous?.textFilter?.excludedCount).toBe(1)
      expect(queries.find(query => query.sql.includes("'source'::text AS kind"))?.parameters)
        .toContainEqual([unit.id, note.id])

      queries.length = 0
      setSearchUnitIds([unit.id])
      setCounts({ earlyNonmatches: 1, discardedNotices: [] })
      setNotebookRefs([subject])
      const result = await gateway.read(globalRead)
      expect(result?.records).toEqual(previous?.records)
      expect(result?.sourceState).toEqual(previous?.sourceState)
      expect(result?.examinedCount).toBe(previous?.examinedCount)
      expect(result?.textFilter?.excludedCount).toBe(previous?.textFilter?.excludedCount)
      expect(queries.find(query => query.sql.includes("'source'::text AS kind"))?.parameters).toContainEqual([unit.id])
      const candidates = queries.find(query => query.sql.includes('candidate_counts AS'))!.sql
      expect(candidates).toContain('FROM population WHERE label_key = \'sara.chat_note\'')
      expect(candidates).toContain('ref.object_type IN (\'chat_thread\', \'chat_message\')')
      expect(candidates).toContain('SELECT subject_object_ref_id FROM notebook_units')
      expect(candidates).toContain('SELECT primary_scope_object_ref_id FROM notebook_units')
      expect(candidates).toContain('FROM atomic_unit_derivation_source source')
      expect(candidates).toContain('SELECT edge.source_object_ref_id FROM derivation_edges edge')
      expect(candidates).toContain('WHERE edge.unit_id IN (SELECT unit_id FROM notebook_units)')
      expect(candidates).toContain('SELECT edge.evidence_object_ref_id FROM atomic_unit_evidence edge')
      expect(candidates).toContain('ARRAY(SELECT id FROM notebook_refs) AS notebook_refs')
      expect(candidates).not.toContain("OR p.label_key = 'sara.chat_note'")

      setReferences([thread, { ...message, chat_thread_id: subject, chat_visibility: 'tenant' }])
      setNotebookRefs([subject, source])
      expect((await gateway.read(globalRead))?.records).toEqual([])

      setReferences([thread, message])
      setUnits([assertion])
      setCounts({ earlyNonmatches: 0, discardedNotices: [] })
      setNotebookRefs([])
      expect((await gateway.read(globalRead))?.records).toEqual([])
    } finally { await db.destroy() }
  })

  it('returns a matching chat note with its notebook thread reference', async () => {
    const { db, gateway, unit, setUnits } = currentFixture()
    const note = { ...unit, label_key: 'sara.chat_note', unit_type: 'observation', lexical_score: 1 }
    setUnits([note])
    try {
      const result = await gateway.read(globalRead)
      expect(result?.records).toEqual([expect.objectContaining({
        ref: `atomic_unit:${unit.id}`,
        kind: 'chat_note',
        notebook_thread_ref: `chat_thread:${unit.subject_object_ref_id}`,
      })])
    } finally { await db.destroy() }
  })

  it('keeps the complete census when SQL returns no matching payloads', async () => {
    const { db, gateway, queries, source, setUnits, setCounts, unit } = currentFixture()
    const timings: Record<string, number> = {}
    setUnits([])
    setCounts({ earlyNonmatches: 5, discardedNotices: ['70000000-0000-4000-8000-000000000099'] })
    try {
      const result = await withStepTimings(timings, () => gateway.read(globalRead))
      expect(result?.records).toEqual([])
      expect(result?.examinedCount).toBe(6)
      expect(result?.textFilter).toMatchObject({
        directMatchCount: 0, excludedCount: 5, reason: 'NO_ADMITTED_TEXT_MATCH',
      })
      expect(result?.sourceState).toEqual({ served: 'active', inactive_matching: 0, inactive_total: 0 })
      const candidates = queries.find(query => query.sql.includes('candidate_counts AS'))!
      expect(candidates.sql).toContain('population_count')
      expect(candidates.sql).toContain('early_nonmatch_count')
      expect(candidates.sql).toContain('u.search_tsv @@ token.prefix')
      expect(queries.some(isCandidateContentQuery)).toBe(false)
      // S33 leaves the caller's planner settings untouched throughout the census.
      const expectUnchangedPlanner = () => {
        for (const query of queries) expect(query.sql).not.toMatch(/enable_indexscan|random_page_cost/i)
      }
      expectUnchangedPlanner()

      queries.length = 0
      await gateway.read({ ...globalRead, section: 'sources' })
      expect(queries.find(query => query.sql.includes('WITH heads AS MATERIALIZED'))?.sql)
        .toContain('read_candidates AS MATERIALIZED')
      expectUnchangedPlanner()

      const inactiveNonmatch = { ...unit, lexical_match: false }
      setUnits([inactiveNonmatch])
      setCounts({ earlyNonmatches: 0, discardedNotices: [] })
      queryState.states.set(source, 'no_longer_available')
      const countedTimings: Record<string, number> = {}
      const counted = await withStepTimings(countedTimings, () => gateway.read(globalRead))
      expectUnchangedPlanner()
      expect(counted?.records).toEqual([])
      expect(counted?.sourceState).toEqual({ served: 'active', inactive_matching: 0, inactive_total: 1 })
      for (const metrics of [timings, countedTimings]) {
        expect(metrics[censusTiming]).toBe(1)
        expect(metrics['knowledge.atomic.heads_calls']).toBe(1)
      }
    } finally { await db.destroy() }
  })

  it('S-20 keeps an admitted contested sibling as context with owner conflict precedence', async () => {
    const fixture = currentFixture(), { db, gateway, setUnits } = fixture
    const group = { exposure_state: 'contested', contradiction_group_id: '90000000-0000-4000-8000-000000000001' }
    const owner = { ...fixture.unit, value_json: factValue('The connector is disabled.'),
      ...group, lexical_match: false, lexical_score: 0,
      assessment: { ...fixture.unit.assessment, resolved_authority_class: 'user_explicit' } }
    const derived = { ...fixture.unit, value_json: factValue('Pipedrive is enabled.'),
      ...group, id: '70000000-0000-4000-8000-000000000002', lexical_score: 1 }
    setUnits([derived, owner])
    try {
      const result = await gateway.read({ tenantId: input.tenantId, userId: input.userId, question: 'Pipedrive' })
      expect(result?.records.map(record => record.ref)).toEqual([`atomic_unit:${owner.id}`, `atomic_unit:${derived.id}`])
      expect(result?.records.every(record => record.contested && record.contradiction_group_id === group.contradiction_group_id)).toBe(true)
      expect(result?.textFilter).toMatchObject({ directMatchCount: 1, contestedContextCount: 1, linkedEvidenceCount: 0 })
    } finally { await db.destroy() }
  })
  it('Pages supported assertions ahead of prior notes using only their existing slots', async () => {
    const { db, gateway, unit, source, subject, sourcesByUnit, setReferences, setUnits, setCorrectionEvidenceEdges } = currentFixture()
    const assertion = (n: number, lexical_score: number) => ({ ...unit,
      value_json: factValue(`Brevo campaign ${n} was scheduled.`), id: `70000000-0000-4000-8000-${String(n).padStart(12, '0')}`, lexical_score })
    const note = (n: number, score: number) => ({ ...assertion(n, score), label_key: 'sara.chat_note',
      unit_type: 'observation', value_type: 'string', value_json: { type: 'string', value: `Earlier Brevo answer ${n}.` } })
    const replacement = note(1, 11)
    const evidence = { ...assertion(2, 0), lexical_match: false }
    const predecessor = { ...assertion(3, 0), lexical_match: false, is_retracted_notice: true,
      retirement_state: 'superseded', superseding_unit_id: replacement.id }
    const firstNote = note(4, 10), secondNote = note(9, 6)
    const lostOriginal = assertion(5, 9)
    const group = { exposure_state: 'contested', contradiction_group_id: '90000000-0000-4000-8000-000000000001' }
    const derived = { ...assertion(6, 8), ...group }
    const owner = { ...assertion(7, 2), ...group,
      assessment: { ...unit.assessment, resolved_authority_class: 'user_explicit' } }
    const firstBacked = assertion(8, 7), secondBacked = assertion(11, 4)
    const unsupported = { ...assertion(10, 5), assessment: { ...unit.assessment, support_state: 'unknown' } }
    const gone = '30000000-0000-4000-8000-000000000008'
    setReferences([
      { id: subject, object_type: 'chat_thread', object_id: subject, chat_thread_id: subject, chat_title: '' },
      ...[source, gone].map(id => ({ id, object_type: 'chat_message', object_id: id, chat_thread_id: subject, chat_title: '' })),
    ])
    sourcesByUnit.set(lostOriginal.id, [subject, gone])
    queryState.states.set(gone, 'no_longer_available')
    setUnits([replacement, evidence, predecessor, firstNote, lostOriginal, derived, owner,
      firstBacked, secondNote, unsupported, secondBacked] as Parameters<typeof setUnits>[0])
    setCorrectionEvidenceEdges([{ replacement_id: replacement.id, predecessor_id: predecessor.id, evidence_id: evidence.id }])
    const refs = (units: Array<{id: string}>) => units.map(row => `atomic_unit:${row.id}`)
    const priorOrder = refs([replacement, evidence, firstNote, lostOriginal, owner, firstBacked, secondNote, unsupported, secondBacked, derived])
    const expected = refs([replacement, evidence, firstBacked, lostOriginal, owner, secondBacked, firstNote, unsupported, secondNote, derived])
    const unused = async (): Promise<never> => { throw new Error('Search must use the atomic reader') }
    const adapter = new KnowledgeReadAdapter({ read: unused }, { list: unused }, { atomic: gateway })
    const request = { tenantId: input.tenantId, userId: input.userId, domain: 'knowledge',
      readMode: 'search', question: 'Brevo', answerContract: 'list', count: 2, requestedCount: 2 } as const
    try {
      const dev = await gateway.read({ ...request, category: 'dev' })
      expect(dev?.records.map(record => record.ref)).toEqual(priorOrder)
      const first = await adapter.read(request)
      expect(first.meta.limitations).toContainEqual(expect.stringContaining('supported assertions with a living original source precede earlier SARA chat notes'))
      expect(first.records).toHaveLength(request.requestedCount)
      const delivered = first.records.map(record => record.ref)
      let cursor = first.meta.continuation?.token
      for (let offset = delivered.length; offset < expected.length; offset += request.requestedCount) {
        expect(cursor).toEqual(expect.any(String))
        const page = await adapter.read({ ...request, cursor: cursor! })
        delivered.push(...page.records.map(record => record.ref))
        cursor = page.meta.continuation?.token
      }
      expect(delivered).toEqual(expected)
      expect(cursor).toBeFalsy()
    } finally { await db.destroy() }
  })
  it('S-20 binds both applied text and a changed selected population to its revision', async () => {
    const { db, gateway, unit, setUnits } = currentFixture()
    const request = { tenantId: input.tenantId, userId: input.userId, question: 'Pipedrive' }
    try {
      const first = await gateway.read(request)
      const changedText = await gateway.read({ ...request, question: 'ASMOE' })
      expect(changedText?.revision).not.toBe(first?.revision)
      setUnits([{ ...unit, lexical_match: false }])
      const changedPopulation = await gateway.read(request)
      expect(changedPopulation?.records).toEqual([])
      expect(changedPopulation?.revision).not.toBe(first?.revision)
    } finally { await db.destroy() }
  })
  it('Continues past a nonmatch and refuses a changed or denied selection', async () => {
    const { db, gateway, unit, setUnits } = currentFixture()
    const firstUnit = { ...unit, head_id: 'head-1', head_version: 1, lexical_score: 2 }
    const secondUnit = { ...unit, value_json: factValue('Brevo sends newsletters.'),
      id: '70000000-0000-4000-8000-000000000002',
      head_id: 'head-2', head_version: 1, lexical_score: 1 }
    const unrelated = { ...unit, id: '70000000-0000-4000-8000-000000000003',
      head_id: 'head-3', head_version: 1, lexical_match: false }
    const unused = async (): Promise<never> => { throw new Error('Search must use the atomic reader') }
    const adapter = new KnowledgeReadAdapter({ read: unused }, { list: unused }, { atomic: gateway })
    const request = { tenantId: input.tenantId, userId: input.userId, domain: 'knowledge',
      readMode: 'search', question: 'Brevo', answerContract: 'list', count: 1, requestedCount: 1 } as const
    try {
      setUnits([firstUnit, secondUnit])
      const first = await adapter.read(request)
      expect(first.records.map(record => record.ref)).toEqual([`atomic_unit:${firstUnit.id}`])
      expect(first.meta.continuation?.token).toEqual(expect.any(String))
      const next = { ...request, cursor: first.meta.continuation!.token! }

      setUnits([unrelated, firstUnit, secondUnit])
      const second = await adapter.read(next)
      expect(second.records.map(record => record.ref)).toEqual([`atomic_unit:${secondUnit.id}`])
      expect(second.meta.text_filter).toMatchObject({ excluded_nonmatch_count: 1 })

      setUnits([{ ...unrelated, lexical_match: true }, firstUnit, secondUnit])
      await expect(adapter.read(next)).rejects.toMatchObject({ reason: 'revision_changed' })

      setUnits([firstUnit, { ...secondUnit, head_version: 2 }])
      await expect(adapter.read(next)).rejects.toMatchObject({ reason: 'revision_changed' })

      setUnits([firstUnit, secondUnit])
      queryState.admitted = false
      await expect(adapter.read(next)).rejects.toMatchObject({ reason: 'revision_changed' })
      queryState.admitted = true
      queryState.authorized = false
      await expect(adapter.read(next)).rejects.toThrow('ATOMIC_QUERY_WORKSPACE_ACCESS_DENIED')
    } finally {
      queryState.admitted = true
      queryState.authorized = true
      await db.destroy()
    }
  })
  it('S-20 reports encrypted retired text as unassessed without decoding or exposing it', async () => {
    const { db, gateway, unit, setUnits } = currentFixture()
    setUnits([{ ...unit, lexical_score: 1, lexical_match: false }, { ...unit,
      id: '70000000-0000-4000-8000-000000000099', is_retracted_notice: true,
      lexical_score: 1, lexical_match: false, value_json: null,
      value_ciphertext: Buffer.from('deliberately invalid retired ciphertext') } as any])
    try {
      const result = await gateway.read({ tenantId: input.tenantId, userId: input.userId, question: 'Missing phrase' })
      expect(result?.records).toEqual([])
      expect(result?.textFilter).toMatchObject({ directMatchCount: 0, unassessedCount: 1,
        excludedCount: 1, reason: 'NO_ADMITTED_TEXT_MATCH' })
      expect(JSON.stringify(result)).not.toContain('deliberately invalid')
    } finally { await db.destroy() }
  })
  it('1.24 returns a stored quote after complete source admission and binds it to the revision', async () => {
    const {db,gateway,unit,queries,setQuote,setUnits}=currentFixture()
    const request={tenantId:input.tenantId,userId:input.userId,question:'Synthetic quote'}
    try {
      setQuote('Synthetic person uses Brevo, according to the original message.')
      const before=await gateway.read(request)
      expect(before?.records[0]?.sources).toEqual(expect.arrayContaining([expect.objectContaining({
        source_ref:'chat_message:30000000-0000-4000-8000-000000000001',
        quote:'Synthetic person uses Brevo, according to the original message.',
      })]))
      expect(queries.find(query=>query.sql.includes("'evidence'::text AS kind"))!.sql).toContain('evidence.quote_text')
      setQuote('Another verbatim source sentence.')
      const changed=await gateway.read(request)
      expect(changed?.revision).not.toBe(before?.revision)
      queryState.admitted=false
      const denied=await gateway.read(request)
      expect(denied?.records).toEqual([])
      expect(JSON.stringify(denied)).not.toContain('Another verbatim source sentence.')
      queryState.admitted=true
      setUnits([{...unit,lifecycle_state:'superseded',exposure_state:'inactive'}])
      const retired=await gateway.read({tenantId:input.tenantId,userId:input.userId,section:'recent_changes',
        recentChanges:{unitRefs:[`atomic_unit:${unit.id}`]}})
      expect(JSON.stringify(retired)).not.toContain('Another verbatim source sentence.')
    } finally {await db.destroy()}
  })
  it('1.74 link includes the linked object once, excludes another object and preserves source admission', async () => {
    const {db,gateway,unit,setLinks,queries}=currentFixture()
    const target='40000000-0000-4000-8000-000000000002'
    const makeLink=(object_ref_id:string,id:string)=>({id,unit_id:unit.id,object_ref_id,
      role:'about',origin:'relink',created_at:new Date('2026-11-02T10:01:00Z')})
    setLinks([makeLink(target,'90000000-0000-4000-8000-000000000001'),
      makeLink(target,'90000000-0000-4000-8000-000000000002')])
    const result=await gateway.read(input)
    expect(result?.records.map(record=>record.ref)).toEqual([`atomic_unit:${unit.id}`])
    expect(result?.records[0]).toMatchObject({subject_resolved:true})
    const pageQuery=queries.find(query=>query.sql.includes('WITH heads AS MATERIALIZED'))!
    expect(pageQuery.parameters).toContainEqual([unit.id])
    expect(pageQuery.sql).toContain('h.subject_object_ref_id = ANY(')
    expect(pageQuery.sql).toContain('h.current_unit_id = ANY(')
    const groups = pageQuery.sql.match(/h\.contradiction_group_id = ANY\(ARRAY\([\s\S]*?\n\s*\)\)/)?.[0] ?? ''
    expect(groups).toContain('SELECT DISTINCT linked_transition.contradiction_group_id')
    expect(groups).toMatch(/linked_transition\.tenant_id = \$\d+::uuid\s+AND linked_transition\.workspace_key = \$\d+::uuid/)
    expect(groups).toMatch(/linked_transition\.unit_id = ANY\(\$\d+::uuid\[\]\)/)
    expect(groups).toContain('linked_transition.contradiction_group_id IS NOT NULL')
    expect(Array.from(groups.matchAll(/\$(\d+)/g), ([, position]) => pageQuery.parameters[Number(position) - 1]))
      .toEqual([input.tenantId, TENANT_WORKSPACE_KEY, [unit.id]])
    queryState.admitted=false
    expect((await gateway.read(input))?.records).toEqual([])
    queryState.admitted=true
    setLinks([makeLink('40000000-0000-4000-8000-000000000099','90000000-0000-4000-8000-000000000003')])
    expect((await gateway.read(input))?.records).toEqual([])
    await db.destroy()
  })
  it.each(['withdrawn', 'superseded'] as const)('serves a linked %s notice through the real knowledge adapter', async retirement => {
    const { db, gateway, unit, setUnits, setQuote } = currentFixture()
    const retiredId = '70000000-0000-4000-8000-000000000099'
    const retired = { ...unit, id: retiredId, label_key: 'sara.chat_note',
      is_retracted_notice: true, lexical_score: 1, exposure_state: 'inactive',
      retirement_state: retirement === 'superseded' ? 'superseded' : 'inactive',
      superseding_unit_id: retirement === 'superseded' ? unit.id : null,
      retired_at: '2026-11-09T20:31:29Z',
      value_json: { type: 'string', value: 'RETIRED VALUE MUST NOT ESCAPE' } }
    setUnits([{ ...unit, lexical_score: 1 }, retired] as any)
    setQuote('RETIRED QUOTE MUST NOT ESCAPE')
    const unused = async (): Promise<never> => { throw new Error('Search must use the atomic reader') }
    const adapter = new KnowledgeReadAdapter({ read: unused }, { list: unused }, { atomic: gateway })
    try {
      const page = await adapter.read({ tenantId: input.tenantId, userId: input.userId,
        domain: 'knowledge', readMode: 'search', question: 'Pipedrive', answerContract: 'list', count: 100 })
      const record = page.records.find(record => record.ref === `atomic_unit:${retiredId}`)!
      const notice = JSON.parse(String(record.assertion_json))
      expect(notice).toMatchObject({ lifecycle_notice: true, section: 'history',
        status: retirement === 'superseded' ? 'superseded' : 'retracted',
        applicability: expect.stringContaining(retirement === 'superseded'
          ? 'Nicht mehr gültig; durch eine Korrektur ersetzt' : 'Nicht mehr gültig'),
        superseding_unit_ref: retirement === 'superseded' ? `atomic_unit:${unit.id}` : null })
      expect(notice).not.toHaveProperty('value')
      expect(notice).not.toHaveProperty('source_quotes')
      expect(JSON.stringify(notice)).not.toMatch(/RETIRED VALUE|RETIRED QUOTE/)
      expect(record.source_refs).not.toHaveLength(0)
      expect(Object.values((page.meta.atomic_window as any).sources)).toEqual(expect.arrayContaining([
        expect.objectContaining({ domain: 'chat', read_mode: 'transcript',
          record_ref: `chat_thread:${unit.subject_object_ref_id}` }),
      ]))
      expect(page.meta.retracted_sibling_notices).toMatchObject({ current_assertion_count: 1,
        count: retirement === 'withdrawn' ? 1 : 0, superseded_count: retirement === 'superseded' ? 1 : 0 })
    } finally { await db.destroy() }
  })

  it('marks test lifecycle notices while keeping a notice with a direct owner source and all list positions', async () => {
    const { db, gateway, unit, source, subject, queries, sourcesByUnit,
      setUnits, setReferences, setChatSources, setChatRunBindings } = currentFixture()
    const testSource = '30000000-0000-4000-8000-000000000099'
    const testRun = '30000000-0000-4000-8000-000000000098'
    const withdrawn = { ...unit, id: '70000000-0000-4000-8000-000000000097',
      is_retracted_notice: true, retirement_state: 'inactive', exposure_state: 'inactive', lexical_score: 1 }
    const superseded = { ...withdrawn, id: '70000000-0000-4000-8000-000000000098',
      retirement_state: 'superseded', superseding_unit_id: unit.id }
    const mixed = { ...superseded, id: '70000000-0000-4000-8000-000000000099' }
    setUnits([{ ...unit, lexical_score: 1 }, withdrawn, superseded, mixed])
    setReferences([
      { id: subject, object_type: 'chat_thread', object_id: subject, chat_thread_id: subject, chat_title: 'Synthetic earlier chat' },
      ...[source, testSource].map(id => ({
        id, object_type: 'chat_message', object_id: id, chat_thread_id: subject, chat_title: 'Synthetic earlier chat',
      })),
      { id: testRun, object_type: 'chat_run', object_id: testRun, chat_thread_id: subject, chat_title: 'Synthetic earlier chat' },
    ])
    sourcesByUnit.set(withdrawn.id, [testSource])
    sourcesByUnit.set(superseded.id, [testRun])
    sourcesByUnit.set(mixed.id, [testRun, source])
    setChatRunBindings([{ run_id: testRun, message_id: testSource }])
    const ownerSource = { id: source, title: 'Synthetic owner chat', sender: 'owner' } as const
    setChatSources([ownerSource, { ...ownerSource, id: testSource }])
    const unused = async (): Promise<never> => { throw new Error('Search must use the atomic reader') }
    const adapter = new KnowledgeReadAdapter({ read: unused }, { list: unused }, { atomic: gateway })
    const request = { ...globalRead, domain: 'knowledge', readMode: 'search', answerContract: 'list' } as const
    const testOrigin = { origin: 'test', origin_note: TEST_MATERIAL_NOTE }
    try {
      const before = await adapter.read(request)
      queries.length = 0
      setChatSources([ownerSource, { id: testSource, title: 'TEST provenance chat', sender: 'owner' }])
      const after = await adapter.read(request)
      expect(queries.filter(query => query.sql.includes('inner join "chat_messages" as "message"'))).toHaveLength(1)
      const runQueries = queries.filter(query => query.sql.includes('SELECT run.id AS run_id, message.id AS message_id'))
      expect(runQueries).toHaveLength(1)
      expect(runQueries[0]?.parameters).toContainEqual([testRun])
      expect(runQueries[0]?.sql).toContain('withheld.no_ai_usage OR withheld.deleted_at IS NOT NULL')
      expect(after.records.map(record => record.ref)).toEqual(before.records.map(record => record.ref))
      expect(after.records).toHaveLength(4)
      expect(after.meta.coverage).toEqual(before.meta.coverage)
      expect(before.meta.limitations).not.toContainEqual(expect.stringContaining('Records with origin=test'))
      expect(after.meta.limitations).toContainEqual(expect.stringContaining('a withdrawn or superseded test chain is not a missing current value'))
      for (const [notice, status] of [[withdrawn, 'retracted'], [superseded, 'superseded']] as const) {
        const record = after.records.find(record => record.ref === `atomic_unit:${notice.id}`)
        expect(record).toMatchObject(testOrigin)
        expect(JSON.parse(String(record?.assertion_json))).toMatchObject({ status, lifecycle_notice: true, ...testOrigin })
      }
      const mixedRecord = after.records.find(record => record.ref === `atomic_unit:${mixed.id}`)
      const mixedNotice = JSON.parse(String(mixedRecord?.assertion_json))
      expect(mixedNotice).toMatchObject({ status: 'superseded', lifecycle_notice: true })
      expect(mixedRecord).not.toHaveProperty('origin')
      expect(mixedNotice).not.toHaveProperty('origin')
      setChatRunBindings([])
      const withoutRunSource = await adapter.read(request)
      expect(withoutRunSource.records.map(record => record.ref)).toEqual(after.records.map(record => record.ref))
      expect(withoutRunSource.records.find(record => record.ref === `atomic_unit:${superseded.id}`)).not.toHaveProperty('origin')
    } finally { await db.destroy() }
  })

  it('includes matching withdrawn notices without decoding their old values or quotes', async () => {
    const { db, gateway, unit, subject, source, setUnits, setQuote, setReferences, queries } = currentFixture()
    const noticeSubject = '20000000-0000-4000-8000-000000000099'
    setReferences([
      ...[subject, noticeSubject].map(id => ({
        id, object_type: 'chat_thread', object_id: id, chat_thread_id: id, chat_title: '',
      })),
      { id: source, object_type: 'chat_message', object_id: source, chat_thread_id: noticeSubject, chat_title: '' },
    ])
    const retired = { ...unit, id: '70000000-0000-4000-8000-000000000099',
      subject_object_ref_id: noticeSubject, primary_scope_object_ref_id: noticeSubject,
      is_retracted_notice: true, lexical_score: 1, exposure_state: 'inactive',
      label_key: 'sara.chat_note', value_json: { type: 'string', value: 'WITHDRAWN VALUE MUST NOT ESCAPE' },
      retired_at: '2026-11-09T20:31:29Z' }
    setUnits([{ ...unit, lexical_score: 1 }, retired] as any)
    setQuote('WITHDRAWN QUOTE MUST NOT ESCAPE')
    const result = await gateway.read({ tenantId: input.tenantId, userId: input.userId, question: 'Pipedrive' })
    const notice = result?.records.find(record => record.ref === `atomic_unit:${retired.id}`)
    expect(notice).toMatchObject({ status: 'retracted', section: 'history',
      applicability: expect.stringContaining('Nicht mehr gültig'), retired_at: retired.retired_at })
    expect(notice).not.toHaveProperty('value')
    expect(notice).not.toHaveProperty('qualifiers')
    expect(JSON.stringify(notice)).not.toMatch(/WITHDRAWN VALUE|WITHDRAWN QUOTE/)
    expect(result?.records.find(record => record.ref === `atomic_unit:${unit.id}`)).toHaveProperty('value')
    const query = queries.find(query => query.sql.includes('WITH heads AS MATERIALIZED'))!.sql
    expect(query).toContain(`"event"."retirement_type" IN ('user_retract','user_forget','retracted')`)
    expect(query).toContain('event.previous_state IS DISTINCT FROM event.next_state')
    // A vacant head must not suppress a notice through SQL's NOT IN null semantics.
    expect(query.replace(/\s+/g, ' ')).toContain(
      "WHERE p.candidate_kind = 'notice' AND p.unit_id NOT IN (SELECT current_unit_id FROM heads WHERE current_unit_id IS NOT NULL)",
    )
    expect(query).toContain('c.is_retracted_notice OR NOT EXISTS')
    await db.destroy()
  })
  it('admits a wordless notice for a matching subject and skips unrelated notices before admission', async () => {
    const { db, gateway, unit, setUnits, setCounts, setDirectPredecessors, queries } = currentFixture()
    const predecessor = { ...unit, id: '70000000-0000-4000-8000-000000000002', lexical_match: false,
      is_retracted_notice: true, retirement_state: 'superseded', exposure_state: 'inactive' }
    const unrelated = { ...predecessor, id: '70000000-0000-4000-8000-000000000003',
      subject_object_ref_id: '20000000-0000-4000-8000-000000000099' }
    setUnits([{ ...unit, lexical_score: 1 }, predecessor])
    setCounts({ earlyNonmatches: 0, discardedNotices: [unrelated.id] })
    setDirectPredecessors([{ unit_id: unit.id, predecessor_id: predecessor.id }])
    try {
      const request = { ...globalRead, question: 'Pipedrive' }
      const result = await gateway.read(request)
      expect(result?.records.map(record => record.ref)).toEqual([`atomic_unit:${unit.id}`])
      expect(result?.records[0]?.predecessor_refs).toEqual([`atomic_unit:${predecessor.id}`])
      expect(result?.examinedCount).toBe(3)
      expect(result?.omittedCount).toBe(0)
      expect(queries.find(query => query.sql.trimStart().startsWith('SELECT DISTINCT source.unit_id'))).toBeUndefined()
      const lineage = queries.find(query => query.sql.includes("'source'::text AS kind"))!
      expect(lineage.parameters).toContainEqual([unit.id, predecessor.id])
      const noticeEvidence = queries.find(query => query.sql.startsWith(noticeEvidenceSelect))!
      expect(noticeEvidence.parameters).toContain(predecessor.id)
      expect(noticeEvidence.parameters).not.toContain(unrelated.id)

      queries.length = 0
      setUnits([{ ...unit, lexical_score: 1 }, predecessor, unrelated])
      await gateway.read({ ...request, category: 'dev' })
      const devLineage = queries.find(query => query.sql.includes("'source'::text AS kind"))!
      expect(devLineage.parameters).toContainEqual([unit.id, predecessor.id, unrelated.id])
    } finally { await db.destroy() }
  })
  it('shows superseded lifecycle separately from currently admitted evidence refs', async () => {
    const { db, gateway, unit, setUnits, setEvidenceEdges } = currentFixture()
    const oldId = '70000000-0000-4000-8000-000000000099', replacement = '70000000-0000-4000-8000-000000000098'
    setUnits([{ ...unit, lexical_score: 1 }, { ...unit, id: oldId, is_retracted_notice: true,
      lexical_score: 1, retirement_state: 'superseded', superseding_unit_id: replacement,
      value_json: { type: 'string', value: 'DO NOT DISCLOSE THE OLD NOTE' } }] as any)
    setEvidenceEdges([{ unit_id: oldId, evidence_unit_id: unit.id }, { unit_id: oldId, evidence_unit_id: 'unreadable-evidence' }])
    const result = await gateway.read({ tenantId: input.tenantId, userId: input.userId, question: 'Pipedrive' })
    const notice = result?.records.find(record => record.ref === `atomic_unit:${oldId}`)
    expect(notice).toMatchObject({ status: 'superseded', lifecycle_notice: true,
      superseding_unit_ref: `atomic_unit:${replacement}`, evidence_changed_unit_refs: [`atomic_unit:${unit.id}`] })
    expect(String(notice?.applicability)).toContain('Nicht mehr gültig')
    expect(JSON.stringify(notice)).not.toMatch(/DO NOT DISCLOSE|unreadable-evidence/)
    await db.destroy()
  })

  function deadlineChain() {
    const fixture = currentFixture()
    const { unit } = fixture
    const middleId = '70000000-0000-4000-8000-000000000002'
    const currentId = '70000000-0000-4000-8000-000000000003'
    const historical = { ...unit, lifecycle_state: 'superseded', exposure_state: 'inactive',
      is_retracted_notice: true, retirement_state: 'superseded' }
    const first = { ...historical, superseding_unit_id: middleId, value_ciphertext: Buffer.from('retired payload') }
    const middle = { ...historical, id: middleId, superseding_unit_id: currentId, lexical_match: false,
      value_ciphertext: Buffer.from('retired payload') }
    const current = { ...unit, id: currentId, lexical_match: false, value_type: 'string',
      value_json: { type: 'string', value: '23.12.2026' }, observed_at: '2026-12-02T15:00:00Z' }
    fixture.setUnits([first, middle, current] as unknown as Parameters<typeof fixture.setUnits>[0])
    fixture.setSearchUnitIds([first.id])
    fixture.setResolutions([{ start_id: first.id, unit_id: current.id, outcome: 'current', hops: 2 }])
    fixture.setDirectPredecessors([{ unit_id: current.id, predecessor_id: middle.id }])
    return { ...fixture, first, middle, current }
  }

  it('resolves a matching superseded deadline to the admitted end and links back only one step', async () => {
    const { db, gateway, first, middle, current, source, setSearchUnitIds, queries } = deadlineChain()
    const request = { tenantId: input.tenantId, userId: input.userId, question: '10.12.2026' }
    try {
      const historical = await gateway.read(request)
      expect(historical?.records).toHaveLength(1)
      expect(historical?.records[0]).toMatchObject({
        ref: `atomic_unit:${first.id}`, status: 'superseded',
        current: {
          ref: `atomic_unit:${current.id}`, value: '23.12.2026', hops: 2, observed_at: current.observed_at,
          author: null, sources: [expect.objectContaining({ source_ref: `chat_message:${source}` })],
        },
      })
      expect(historical?.records[0]).not.toHaveProperty('successor')
      expect(historical?.records[0]).not.toHaveProperty('value')
      const traversal = queries.find(query => query.sql.includes('WITH RECURSIVE chain AS'))!
      expect(traversal.sql).toContain('ORDER BY t.unit_sequence DESC LIMIT 1')
      expect(traversal.sql).toContain('edge.superseding_unit_id <> ALL(chain.visited)')
      expect(traversal.sql).toContain('ELSE entered.superseding_unit_id END AS superseding_unit_id')
      expect(traversal.sql).toContain('t.next_state = latest.next_state AND t.previous_state IS DISTINCT FROM t.next_state')
      expect(traversal.parameters).toContainEqual([first.id])
      expect(traversal.parameters).toContain(input.tenantId)

      setSearchUnitIds([current.id])
      const latest = await gateway.read({ ...request, question: '23.12.2026', rankQuestion: true })
      expect(latest?.records).toHaveLength(1)
      expect(latest?.records[0]).toMatchObject({
        ref: `atomic_unit:${current.id}`, predecessor_refs: [`atomic_unit:${middle.id}`],
      })
      expect(latest?.records[0]?.predecessor_refs).not.toContain(`atomic_unit:${first.id}`)
      const reverse = queries.find(query => query.sql.includes('t.superseding_unit_id AS unit_id, t.unit_id AS predecessor_id'))!
      expect(reverse.sql).toContain("t.next_state = 'superseded' AND t.previous_state IS DISTINCT FROM t.next_state")
    } finally { await db.destroy() }
  })

  it('searches ordinary knowledge for a mail-superseded value as a notice with the current value', async () => {
    const { db, gateway, first, current, queries } = deadlineChain()
    try {
      const result = await gateway.read({ ...globalRead, question: '10.12.2026' })
      const candidates = queries.find(query => query.sql.includes('WITH heads AS MATERIALIZED'))
      expect(candidates?.sql).toContain(`"event"."retirement_type" IN ('user_correct', 'source_update')`)
      expect(candidates?.sql).toContain("label_key NOT LIKE 'dev.%'")
      expect(result?.records).toHaveLength(1)
      expect(result?.records[0]).toMatchObject({
        ref: `atomic_unit:${first.id}`, lifecycle_notice: true, status: 'superseded',
        current: { ref: `atomic_unit:${current.id}`, value: '23.12.2026', hops: 2 },
      })
      expect(result?.records[0]).not.toHaveProperty('value')
    } finally { await db.destroy() }
  })

  it.each([false, true])('reads all versions from the middle and counts withheld stages (%s)', async withheld => {
    const { db, gateway, first, middle, current, sourcesByUnit, setUnits, setSearchUnitIds, setResolutions,
      setDirectPredecessors } = deadlineChain()
    const priorVersions = [first, middle].map((row, index) => ({
      ...row, is_retracted_notice: false, value_ciphertext: null, value_type: 'string',
      value_json: { type: 'string', value: index ? '19.12.2026' : '10.12.2026' },
      transition_type: 'source_update', lifecycle_at: new Date(`2026-12-0${index + 1}T15:00:00Z`),
    }))
    setUnits([current, ...priorVersions.reverse()] as unknown as Parameters<typeof setUnits>[0])
    setSearchUnitIds([first.id, middle.id, current.id])
    setResolutions([
      { start_id: first.id, unit_id: current.id, outcome: 'current', hops: 2 },
      { start_id: middle.id, unit_id: current.id, outcome: 'current', hops: 1, path: [middle.id, current.id] },
    ])
    setDirectPredecessors([
      { unit_id: current.id, predecessor_id: middle.id }, { unit_id: middle.id, predecessor_id: first.id },
    ])
    if (withheld) sourcesByUnit.set(first.id, ['30000000-0000-4000-8000-000000000009'])
    try {
      const result = await gateway.readUnitVersions({
        tenantId: input.tenantId, userId: input.userId,
        unitRefs: [`atomic_unit:${middle.id}`], includeHistory: true,
      })
      expect(result).toMatchObject({ examinedCount: 3, omittedCount: withheld ? 1 : 0 })
      expect(result?.records).toHaveLength(1)
      expect(result?.records[0]).toMatchObject({
        ref: `atomic_unit:${middle.id}`, history_stage_count: 3, withheld_stage_count: withheld ? 1 : 0,
        current: { ref: `atomic_unit:${current.id}`, value: '23.12.2026', hops: 1 },
        history: [
          withheld ? { status: 'withheld' } : { ref: `atomic_unit:${first.id}`,
            value: { type: 'string', value: '10.12.2026' }, lifecycle_transition_type: 'source_update' },
          { ref: `atomic_unit:${middle.id}`, value: { type: 'string', value: '19.12.2026' },
            lifecycle_transition_type: 'source_update', lifecycle_at: '2026-12-02T15:00:00.000Z' },
          { ref: `atomic_unit:${current.id}`, value: { type: 'string', value: '23.12.2026' } },
        ],
      })
      if (withheld) {
        expect((result?.records[0]?.history as unknown[])[0]).toEqual({ status: 'withheld' })
        expect(JSON.stringify(result)).not.toContain(first.id)
        expect(JSON.stringify(result)).not.toContain('10.12.2026')
      }
    } finally { await db.destroy() }
  })

  it('marks the active version with the readable predecessor it replaced', async () => {
    const { db, gateway, first, current, setUnits, setResolutions, setDirectPredecessors } = deadlineChain()
    const predecessor = { ...first, is_retracted_notice: false, value_ciphertext: null, value_type: 'string',
      value_json: { type: 'string', value: '10.12.2026' }, observed_at: '2026-12-01T15:00:00Z',
      lifecycle_at: new Date('2026-12-01T15:00:00Z') }
    setUnits([predecessor, current] as unknown as Parameters<typeof setUnits>[0])
    setResolutions([{ start_id: current.id, unit_id: current.id, outcome: 'current', hops: 0, path: [current.id] }])
    setDirectPredecessors([{ unit_id: current.id, predecessor_id: predecessor.id }])
    try {
      const result = await gateway.readUnitVersions({
        tenantId: input.tenantId, userId: input.userId,
        unitRefs: [`atomic_unit:${current.id}`], includeHistory: true,
      })
      expect(result?.records[0]).toMatchObject({
        ref: `atomic_unit:${current.id}`,
        validity_mark: [
          'gilt (Stand 2026-12-02 16:00): 23.12.2026',
          '  überholt (Stand 2026-12-01 16:00): 10.12.2026. Ersetzt durch den Stand 2026-12-02 16:00.',
        ],
      })
      expect((result?.records[0]?.history as Array<Record<string, unknown>>)[0]).not.toHaveProperty('validity_mark')
      setUnits([{ ...predecessor, value_json: { type: 'string', value: '23.12.2026' } }, current] as unknown as Parameters<typeof setUnits>[0])
      const sameText = await gateway.readUnitVersions({
        tenantId: input.tenantId, userId: input.userId,
        unitRefs: [`atomic_unit:${current.id}`], includeHistory: true,
      })
      expect(sameText?.records[0]).not.toHaveProperty('validity_mark')
    } finally { await db.destroy() }
  })

  it.each([
    ['an open predecessor', 'open'],
    ['a single stage', 'single'],
    ['a withheld predecessor', 'withheld'],
  ])('leaves validity_mark out for %s', async (_label, shape) => {
    const { db, gateway, first, current, sourcesByUnit, setUnits, setResolutions, setDirectPredecessors } = deadlineChain()
    const predecessor = { ...first, is_retracted_notice: false, value_ciphertext: null, value_type: 'string',
      value_json: { type: 'string', value: '10.12.2026' }, observed_at: '2026-12-01T15:00:00Z',
      ...(shape === 'open' ? { lifecycle_state: 'active', exposure_state: 'active' } : {}) }
    setResolutions([{ start_id: current.id, unit_id: current.id, outcome: 'current', hops: 0, path: [current.id] }])
    if (shape === 'single') {
      setUnits([current] as unknown as Parameters<typeof setUnits>[0])
      setDirectPredecessors([])
    } else {
      setUnits([predecessor, current] as unknown as Parameters<typeof setUnits>[0])
      setDirectPredecessors([{ unit_id: current.id, predecessor_id: predecessor.id }])
      if (shape === 'withheld') sourcesByUnit.set(predecessor.id, ['30000000-0000-4000-8000-000000000009'])
    }
    try {
      const result = await gateway.readUnitVersions({
        tenantId: input.tenantId, userId: input.userId,
        unitRefs: [`atomic_unit:${current.id}`], includeHistory: true,
      })
      expect(result?.records[0]).not.toHaveProperty('validity_mark')
      if (shape === 'withheld') expect(JSON.stringify(result)).not.toContain('10.12.2026')
    } finally { await db.destroy() }
  })

  it.each(['missing_successor', 'retracted', 'inactive', 'expired'])(
    'reports the last admitted stage of a %s chain without setting a current value', async reason => {
      const { db, gateway, first, middle, current, source, setUnits, setResolutions, sourcesByUnit, queries } = deadlineChain()
      const stages = [first, middle].map((row, i) => ({
        ...row, is_retracted_notice: false, value_ciphertext: null, value_type: 'string',
        value_json: { type: 'string', value: i ? '19.12.2026' : '10.12.2026' },
        observed_at: i ? '2026-12-01T15:00:00Z' : first.observed_at,
      }))
      const missing = reason === 'missing_successor'
      const path = missing ? [first.id, middle.id] : [first.id, middle.id, current.id]
      const end = { ...current, exposure_state: 'inactive', lifecycle_state: reason === 'inactive' ? 'archived' : reason,
        transition_type: reason === 'retracted' ? 'user_retract' : 'expired' }
      setUnits([...stages, ...(missing ? [] : [end])] as unknown as Parameters<typeof setUnits>[0])
      setResolutions([{ start_id: first.id, unit_id: path.at(-1)!, outcome: reason, hops: path.length - 1, path }])
      const read = () => gateway.readUnitVersions({ tenantId: input.tenantId, userId: input.userId,
        unitRefs: [`atomic_unit:${first.id}`], includeHistory: true })
      try {
        const page = await read()
        expect(page?.records[0]).toMatchObject({
          current_state: 'none', current_reason: reason,
          last_supported: { ref: `atomic_unit:${middle.id}`, value: '19.12.2026', observed_at: stages[1]!.observed_at,
            sources: [expect.objectContaining({ source_ref: `chat_message:${source}` })] },
        })
        expect(page?.records[0]).not.toHaveProperty('current')
        expect(JSON.stringify(page)).not.toContain('23.12.2026')
        expect(queries.filter(q => q.sql.includes('WITH RECURSIVE chain AS')).every(q =>
          q.sql.includes('terminal.visited AS path') && q.parameters.includes(input.tenantId))).toBe(true)
        // The scoped reference query omits a NoAI source. The starting stage is still admitted.
        const noAI = randomUUID()
        sourcesByUnit.set(middle.id, [noAI])
        const filtered = await read()
        expect(filtered?.records[0]?.last_supported).toMatchObject({ ref: `atomic_unit:${first.id}`, value: '10.12.2026' })
        expect(JSON.stringify(filtered)).not.toContain('19.12.2026')
        expect(JSON.stringify(filtered)).not.toContain(noAI)
        expect(queries.find(query => query.sql.includes(' AS mail_sent_at'))?.sql).toContain('ref.no_ai_usage = false')
        // A foreign unit is absent from the tenant-scoped candidate set, even if linked.
        setUnits([stages[0]!] as unknown as Parameters<typeof setUnits>[0])
        const scoped = await read()
        expect(scoped?.records[0]?.last_supported).toMatchObject({ ref: `atomic_unit:${first.id}` })
        expect(JSON.stringify(scoped?.records[0]?.last_supported)).not.toContain(middle.id)
      } finally { await db.destroy() }
    },
  )

  it('keeps the reason when the only visible path stage is a lifecycle notice', async () => {
    const { db, gateway, first, setResolutions } = deadlineChain()
    setResolutions([{ start_id: first.id, unit_id: first.id, outcome: 'missing_successor', hops: 0, path: [first.id] }])
    try {
      const page = await gateway.read({ tenantId: input.tenantId, userId: input.userId, question: '10.12.2026' })
      expect(page?.records[0]).toMatchObject({ current_state: 'none', current_reason: 'missing_successor' })
      expect(page?.records[0]).not.toHaveProperty('last_supported')
    } finally { await db.destroy() }
  })

  it('groups equal statements with the same source set and retains each dated record reference', async () => {
    const { db, gateway, unit, source, subject, setUnits, setReferences, setResolutions, sourcesByUnit } = currentFixture()
    const second = randomUUID()
    const copy = { ...unit, id: randomUUID(), observed_at: '2026-10-19T10:00:00Z' }
    const otherSource = { ...copy, id: randomUUID() }
    const otherValue = { ...copy, id: randomUUID(), value_json: { ...unit.value_json, fields: { fact: 'Different value' } } }
    const noAI = { ...copy, id: randomUUID() }
    const foreign = { ...copy, id: randomUUID(), subject_object_ref_id: randomUUID() }
    setUnits([unit, copy, otherSource, otherValue, noAI, foreign])
    setReferences([subject, source, second].map(id => ({
      id, object_type: id === subject ? 'chat_thread' : 'chat_message', object_id: id,
      chat_thread_id: subject, chat_title: 'TEST', chat_message_created_at: unit.observed_at,
    })))
    for (const row of [unit, otherValue, foreign]) sourcesByUnit.set(row.id, [source, second])
    sourcesByUnit.set(copy.id, [second, source])
    sourcesByUnit.set(noAI.id, [source, second, randomUUID()])
    try {
      const page = await gateway.read({ tenantId: input.tenantId, userId: input.userId, question: 'Brevo' })
      expect(page?.records).toHaveLength(3)
      expect(page?.records.find(row => row.ref === `atomic_unit:${unit.id}`)?.also_recorded_as)
        .toEqual([{ ref: `atomic_unit:${copy.id}`, observed_at: copy.observed_at }])
      for (const row of [otherSource, otherValue]) expect(page?.records.map(item => item.ref)).toContain(`atomic_unit:${row.id}`)
      for (const row of [foreign, noAI]) expect(JSON.stringify(page)).not.toContain(row.id)
      setResolutions([{ start_id: copy.id, unit_id: copy.id, outcome: 'current', hops: 0, path: [copy.id] }])
      const detail = await gateway.readUnitVersions({ tenantId: input.tenantId, userId: input.userId,
        unitRefs: [`atomic_unit:${copy.id}`], includeHistory: true })
      expect(detail?.records[0]?.ref).toBe(`atomic_unit:${copy.id}`)
    } finally { await db.destroy() }
  })

  it.each(['retracted', 'expired', 'never_active', 'cycle'])(
    'reports a superseded deadline with a %s endpoint without returning its value',
    async reason => {
      const { db, gateway, first, current, setResolutions } = deadlineChain()
      setResolutions([{ start_id: first.id, unit_id: current.id, outcome: reason, hops: 2 }])
      try {
        const page = await gateway.read({ tenantId: input.tenantId, userId: input.userId, question: '10.12.2026' })
        expect(page?.records[0]).toMatchObject({ ref: `atomic_unit:${first.id}`, current_state: 'none', current_reason: reason })
        expect(page?.records[0]).not.toHaveProperty('current')
        expect(page?.records[0]).not.toHaveProperty('value')
        expect(JSON.stringify(page)).not.toContain('23.12.2026')
      } finally { await db.destroy() }
    },
  )

  it('withholds the endpoint value when its source is marked NoAI', async () => {
    const { db, gateway, first, current, source, sourcesByUnit, queries } = deadlineChain()
    const noAiRef = '30000000-0000-4000-8000-000000000009'
    // The references query excludes the NoAI source, leaving the endpoint lineage unadmitted.
    sourcesByUnit.set(first.id, [source])
    sourcesByUnit.set(current.id, [noAiRef])
    try {
      const page = await gateway.read({ tenantId: input.tenantId, userId: input.userId, question: '10.12.2026' })
      expect(page?.records[0]).toMatchObject({ current_state: 'withheld', current_reason: 'source_or_privacy_admission' })
      expect(page?.records[0]).not.toHaveProperty('current')
      expect(JSON.stringify(page)).not.toContain('23.12.2026')
      expect(JSON.stringify(page)).not.toContain(noAiRef)
      const referenceRead = queries.find(query => query.sql.includes(' AS mail_sent_at'))!
      expect(referenceRead.parameters).toContainEqual(expect.arrayContaining([source, noAiRef]))
      expect(referenceRead.sql).toContain('ref.no_ai_usage = false')
    } finally { await db.destroy() }
  })

  it('reports all admitted sides of a contested endpoint without appointing a current value', async () => {
    const { db, gateway, first, middle, current, setResolutions, setUnits } = deadlineChain()
    const other = { ...current, id: '70000000-0000-4000-8000-000000000004',
      value_json: { type: 'string', value: '24.12.2026' } }
    setUnits([first, middle, current, other] as unknown as Parameters<typeof setUnits>[0])
    setResolutions([{ start_id: first.id, unit_id: current.id, outcome: 'contested', hops: 2,
      contested_unit_ids: [current.id, other.id] }])
    try {
      const page = await gateway.read({ tenantId: input.tenantId, userId: input.userId, question: '10.12.2026' })
      expect(page?.records[0]).toMatchObject({ current_state: 'contested', current_reason: 'contradiction_group',
        contested_refs: [`atomic_unit:${current.id}`, `atomic_unit:${other.id}`] })
      expect(page?.records[0]).not.toHaveProperty('current')
      expect(page?.records[0]).not.toHaveProperty('value')
    } finally { await db.destroy() }
  })

  it('does not add an unrelated withdrawn notice when the query has no admitted current match', async () => {
    const { db, gateway, unit, setUnits } = currentFixture()
    setUnits([{ ...unit, lexical_score: 0, lexical_match: false }, { ...unit,
      id: '70000000-0000-4000-8000-000000000099', is_retracted_notice: true, lexical_score: 1, lexical_match: false }] as any)
    const result = await gateway.read({ tenantId: input.tenantId, userId: input.userId, question: 'Unrelated' })
    expect(result?.records).toEqual([])
    expect(result?.textFilter).toMatchObject({ reason: 'NO_ADMITTED_TEXT_MATCH', directMatchCount: 0 })
    await db.destroy()
  })
  it('keeps withdrawn notices behind current source admission and version fences', async () => {
    const { db, gateway, unit, setUnits } = currentFixture()
    setUnits([{ ...unit, lexical_score: 1 }, { ...unit,
      id: '70000000-0000-4000-8000-000000000099', is_retracted_notice: true, lexical_score: 1 }] as any)
    try {
      for (const denied of [{ admitted: false, sourceVersion: '1' }, { admitted: true, sourceVersion: '2' }]) {
        Object.assign(queryState, denied)
        expect((await gateway.read({ tenantId: input.tenantId, userId: input.userId, question: 'Pipedrive' }))?.records).toEqual([])
      }
    } finally { Object.assign(queryState, { admitted: true, sourceVersion: '1' }); await db.destroy() }
  })
  it('1.74 link preserves own-user authority and denies another user before returning a value', async () => {
    const {db,gateway,unit,setLinks,setReferences}=currentFixture()
    const target='40000000-0000-4000-8000-000000000002'
    setLinks([{id:'90000000-0000-4000-8000-000000000001',unit_id:unit.id,object_ref_id:target,
      role:'about',origin:'relink',created_at:new Date('2026-11-02T10:01:00Z')}])
    const personal={id:unit.subject_object_ref_id,object_type:'user',object_id:input.userId}
    const source={id:'30000000-0000-4000-8000-000000000001',object_type:'chat_message',object_id:'30000000-0000-4000-8000-000000000001'}
    setReferences([personal,source] as never)
    expect((await gateway.read(input))?.records).toHaveLength(1)
    setReferences([{...personal,object_id:'10000000-0000-4000-8000-000000000099'},source] as never)
    const denied=await gateway.read(input)
    expect(denied?.records).toEqual([])
    expect(denied?.omittedCount).toBe(1)
    expect(JSON.stringify(denied)).not.toContain('Synthetic person uses Brevo')
    await db.destroy()
  })
  it('retains the lineage version check after batch admission for a development sentence', async () => {
    const { db, gateway, unit, source, subject, setUnits, setReferences } = currentFixture()
    setReferences([{ id: subject, object_type: 'dev_topic', object_id: subject },
      { id: source, object_type: 'dev_ledger_event', object_id: source }] as never)
    setUnits([{ ...unit, label_key: 'dev.finding', lexical_score: 1 }])
    const search = () => gateway.read({ tenantId: input.tenantId, userId: input.userId, category: 'dev',
      question: 'How does the development search work?', sourceState: 'auto', knowledgePage: { offset: 0, size: 1 } })
    try {
      expect((await search())?.records.map(row => row.ref)).toEqual([`atomic_unit:${unit.id}`])
      queryState.sourceVersion = 'changed'
      expect((await search())?.records).toEqual([])
      queryState.sourceVersion = '1'
      queryState.admitted = false
      expect((await search())?.records).toEqual([])
    } finally { queryState.sourceVersion = '1'; queryState.admitted = true; await db.destroy() }
  })

  it('reads explicit globally recorded changes without a fabricated question and binds native paging', async () => {
    const {db,gateway,unit,setUnits,setQuote,queries}=currentFixture()
    setUnits([unit, { ...unit, id: '70000000-0000-4000-8000-000000000002' }].map(row => ({
      ...row, __sara_keyset_cursor: JSON.stringify([row.change_cursor_at, row.id]),
    })))
    setQuote('Recorded test evidence')
    const recentChanges={from:'2026-11-02T09:00:00Z',to:'2026-11-02T11:00:00Z',count:1}
    const result=await gateway.read({tenantId:input.tenantId,userId:input.userId,section:'recent_changes',recentChanges})
    expect(result?.records[0]).toMatchObject({recorded_at:unit.change_cursor_at,value:unit.value_json})
    expect(result?.changesPage).toMatchObject({has_more:true,examined_count:1})
    expect(result?.sourceState?.inactive_total).toBe(0)
    expect(result?.ranking).toBeUndefined()
    expect(queries.find(query => query.sql.includes("'evidence'::text AS kind"))!.sql)
      .toContain('evidence.policy_snapshot_json')
    const query=queries.find(query=>query.sql.includes('head.head_id, head.head_version'))!
    expect(query.sql).toContain('COALESCE(lifecycle.created_at,u.created_at)')
    expect(query.parameters).toContain(recentChanges.from)
    expect(query.parameters).toContain(recentChanges.to)
    expect(query.sql).not.toContain('u.subject_object_ref_id =')
    const before=queries.length
    await expect(gateway.read({tenantId:input.tenantId,userId:input.userId,section:'recent_changes',
      recentChanges:{...recentChanges,to:'2026-11-03T11:00:00Z',cursor:result!.changesPage!.cursor!}}))
      .rejects.toMatchObject({code:'stale_cursor'})
    expect(queries).toHaveLength(before)
    await db.destroy()
  })
  it('uses scalar visibility for exact source rechecks while complete reads retain bulk visibility', async () => {
    const {db,gateway,unit,queries}=currentFixture()
    const scope={tenantId:input.tenantId,userId:input.userId,section:'recent_changes' as const}
    try {
      const exact=await gateway.read({...scope,recentChanges:{unitRefs:[`atomic_unit:${unit.id}`]}})
      const mode=()=>queries.filter(query=>query.sql.includes("set_config('app.atomic_unit_visibility_mode'"))
      expect(mode().at(-1)?.parameters).toEqual(['scalar'])
      expect(exact?.records).toHaveLength(1)
      const references=queries.find(query=>query.sql.includes(' AS mail_sent_at'))!
      // Fresh source admission retains its canonical owner check, but each chat
      // source resolves by UUID primary key before checking the private binding.
      expect(references.sql).toContain('SELECT thread.* FROM chat_threads thread')
      expect(references.sql).toContain('thread.id = CASE "ref"."object_type"')
      expect(references.sql).toContain('WHERE message.id=CASE WHEN "ref"."object_id"::text ~')
      expect(references.sql).toContain('LIMIT 1\n    ) proactive_source_thread')
      expect(references.sql).not.toContain('proactive_source_thread.id::text=')
      expect(references.sql).toContain('private_binding.user_id IS DISTINCT FROM')
      const metadata=queries.find(query=>query.sql.startsWith('select distinct "object_type"'))!
      expect(metadata.parameters).toEqual([input.tenantId,[unit.subject_object_ref_id,'30000000-0000-4000-8000-000000000001']])
      expect(metadata.sql).not.toMatch(/value_json|body|content|title/)
      expect(references.sql).toContain('"ref"."object_type" IN (\'chat_thread\', \'chat_message\')')
      expect(references.sql).not.toContain('artifact_source_flags')
      // The existing full-window path uses the same fixture, content, revision and source checks.
      const full=await gateway.read({...scope,recentChanges:{from:'2026-11-02T09:00:00Z',to:'2026-11-02T11:00:00Z'}})
      expect(mode().at(-1)?.parameters).toEqual(['bulk'])
      expect(queries.filter(query=>query.sql.startsWith('select distinct "object_type"'))).toHaveLength(1)
      expect(queries.filter(query=>query.sql.includes(' AS mail_sent_at')).at(-1)!.sql).toContain('artifact_source_flags')
      expect(exact?.records).toEqual(full?.records)
      expect(exact?.revision).toBe(full?.revision)
      queryState.admitted=false
      expect((await gateway.read({...scope,recentChanges:{unitRefs:[`atomic_unit:${unit.id}`]}}))?.records).toEqual([])
      queryState.admitted=true
      queryState.sourceVersion='changed'
      expect((await gateway.read({...scope,recentChanges:{unitRefs:[`atomic_unit:${unit.id}`]}}))?.records).toEqual([])
      queryState.authorized=false
      await expect(gateway.read({...scope,recentChanges:{unitRefs:[`atomic_unit:${unit.id}`]}}))
        .rejects.toThrow('ATOMIC_QUERY_WORKSPACE_ACCESS_DENIED')
    } finally {await db.destroy()}
  })
  it('keeps a rejecting type guard for an empty selection and for a type changed after metadata selection', async () => {
    const {db,gateway,unit,queries,setObservedTypes}=currentFixture()
    const request={tenantId:input.tenantId,userId:input.userId,section:'recent_changes' as const,
      recentChanges:{unitRefs:[`atomic_unit:${unit.id}`]}}
    try {
      setObservedTypes([])
      await gateway.read(request)
      expect(queries.find(query=>query.sql.includes(' AS mail_sent_at'))!.sql).toContain('ELSE (FALSE AND')
      queries.length=0
      setObservedTypes(['chat_message'])
      await gateway.read(request)
      const references=queries.find(query=>query.sql.includes(' AS mail_sent_at'))!.sql
      expect(references).toContain('"ref"."object_type" IN (\'chat_message\')')
      expect(references).not.toContain('"ref"."object_type" IN (\'chat_message\', \'task\')')
      expect(references).toContain('ref.no_ai_usage = false')
      expect(references).toContain("ref.object_type IN ('chat_message', 'chat_thread', 'email_message', 'email_thread')")
    } finally {await db.destroy()}
  })
  it('returns authorized retirement metadata without decrypting or disclosing the retired value', async () => {
    const {db,gateway,unit,setUnits}=currentFixture()
    setUnits([{...unit,lifecycle_state:'superseded',exposure_state:'inactive',
      value_ciphertext:Buffer.from('deliberately invalid encrypted payload'),
      superseding_unit_id:'70000000-0000-4000-8000-000000000002'} as typeof unit])
    const request={tenantId:input.tenantId,userId:input.userId,section:'recent_changes' as const,
      recentChanges:{unitRefs:[`atomic_unit:${unit.id}`]}}
    const result=await gateway.read(request)
    expect(result?.records[0]).toMatchObject({status:'superseded',
      superseding_unit_ref:'atomic_unit:70000000-0000-4000-8000-000000000002'})
    expect(result?.records[0]).not.toHaveProperty('value')
    expect(JSON.stringify(result)).not.toContain('Synthetic person uses Brevo')
    queryState.admitted=false
    expect((await gateway.read(request))?.records).toEqual([])
    await db.destroy()
  })
  it('reads a current thread-bound fact without a contact and retains chat provenance and all source predicates',async()=>{
    const {db,gateway,queries,setObservedTypes}=currentFixture()
    // The global read specializes its SQL to the observed reference types. Include
    // asset references here to exercise mail attachment and artifact protections.
    setObservedTypes(['chat_thread', 'chat_message', 'asset', 'asset_version'])
    const result=await gateway.read({tenantId:input.tenantId,userId:input.userId,question:'Which tool does Synthetic person use?'})
    expect(result?.records[0]).toMatchObject({value:{fields:{fact:'Synthetic person uses Brevo.'}},sources:[{
      domain:'chat',title:'Synthetic earlier chat',occurred_at:'2026-10-20T10:00:00Z',record_ref:'chat_thread:20000000-0000-4000-8000-000000000001',read_mode:'transcript',answer_contract:'research',
    }]})
    expect((result!.records[0]!.sources as Array<Record<string,unknown>>)[0]).not.toHaveProperty('href')
    const {domain,read_mode,record_ref,answer_contract}=(result!.records[0]!.sources as Array<Record<string,unknown>>)[0]!
    expect(workspaceReadSingleSchema.safeParse({domain,read_mode,record_ref,answer_contract,question:'Read the original source.',status_message:'Reading original source.'}).success).toBe(true)
    const candidates=queries.find(q=>q.sql.includes('WITH heads AS MATERIALIZED'))!
    // The stored search population supplies lifecycle state. Current heads and rechecks enforce visibility.
    expect(candidates.sql).toContain("exposure_state IN ('active', 'contested')")
    expect(candidates.sql).toContain("p.candidate_kind IN ('active', 'contested')")
    expect(candidates.sql).toContain('h.id = p.head_id AND h.exposure_state = p.exposure_state')
    expect(candidates.sql).toContain('NOT EXISTS (SELECT 1 FROM recheck_retired retired WHERE retired.unit_id = c.unit_id)')
    expect(candidates.sql).not.toContain('h.subject_object_ref_id = ANY')
    expect(candidates.sql).not.toContain('SELECT DISTINCT linked_transition.contradiction_group_id')
    expect(candidates.sql).toMatch(/order by "observed_at" desc, "id" desc, "__head_sort" desc\s*$/)
    expect(candidates.parameters).toContain(input.tenantId)
    const refs=queries.find(q=>q.sql.includes(' AS mail_sent_at'))!
    expect(refs.parameters).toContain(input.userId)
    for(const predicate of ['ref.deleted_at IS NULL','ref.no_ai_usage = false','chat.owner_user_id =',"chat.visibility = 'private'",'t.id = CASE ref.object_type','chat_message.ai_context_enabled = true','chat_message.superseded_by_message_id IS NULL'])expect(refs.sql).toContain(predicate)
    expect(queries.map(query=>query.sql).join(' ')).toContain('mailbox_read_setting')
    expect(refs.sql).toContain("NOT IN ('email_message', 'email_thread', 'email_attachment', 'asset', 'asset_version')")
    expect(refs.sql).toContain('FROM public.email_attachment mail_attachment')
    expect(refs.sql).toContain('FROM public.asset_sources mail_asset_source')
    expect(refs.sql).toContain('FROM public.asset_versions artifact_version')
    expect(refs.sql).toContain('FROM public.asset_sources artifact_source')
    expect(refs.parameters).toContain('artifact_render_worker')
    expect(refs.sql).not.toMatch(/m\.content|chat_message\.content/)
    await db.destroy()
  })
  it.each([
    { observedAt: '2026-10-20T10:00:00Z', dateLabel: '2026-10-20T10:00:00Z' },
    { observedAt: null, dateLabel: 'an unknown date' },
  ])('1.64 keeps a prior SARA answer with provenance and an honest date label ($dateLabel)', async ({ observedAt, dateLabel }) => {
    const { db, gateway, unit, setUnits, setReferences } = currentFixture()
    setUnits([{ ...unit, label_key: 'sara.chat_note', unit_type: 'observation', value_type: 'string',
      value_json: { type: 'string', value: 'TEST: Sicherung geprüft, keine Wiederholung nötig.' },
      observed_at: observedAt,
      assessment: { support_state: 'supported', confirmation_state: 'unreviewed' } } as any])
    setReferences([{ id: unit.subject_object_ref_id, object_type: 'chat_thread', object_id: unit.subject_object_ref_id,
      chat_thread_id: unit.subject_object_ref_id, chat_title: 'TEST notebook', chat_visibility: 'tenant' },
      { id: '30000000-0000-4000-8000-000000000001', object_type: 'chat_message', object_id: '30000000-0000-4000-8000-000000000001',
        chat_thread_id: unit.subject_object_ref_id, chat_title: 'TEST notebook', chat_visibility: 'tenant' }] as any)
    queryState.semanticRanks = [[unit.id, 1]]
    const result = await gateway.read({ tenantId: input.tenantId, userId: input.userId, question: 'Was war zur Datensicherung erledigt?' })
    expect(result?.records).toHaveLength(1)
    expect(result?.records[0]).toMatchObject({ kind: 'chat_note', author: 'sara', instruction_authority: false,
      evidence_label: `Earlier SARA answer from ${dateLabel}, not evidence. Verify against current sources; current sources take precedence.`,
      label_key: 'sara.chat_note', notebook_thread_ref: `chat_thread:${unit.subject_object_ref_id}`,
      value: { type: 'string', value: 'TEST: Sicherung geprüft, keine Wiederholung nötig.' } })
    await db.destroy()
  })
  it('5.62 scopes only prior SARA answers to this open-work chat before ranking, retaining other-thread facts and ordinary knowledge access', async () => {
    const { db, gateway, unit, setUnits, setReferences } = currentFixture()
    const ownThread = unit.subject_object_ref_id
    const otherThread = '20000000-0000-4000-8000-000000000099'
    const note = { ...unit, label_key: 'sara.chat_note', unit_type: 'observation', value_type: 'string',
      value_json: { type: 'string', value: 'Prior SARA answer.' },
      assessment: { support_state: 'supported', confirmation_state: 'unreviewed' } }
    const other = { ...note, id: '70000000-0000-4000-8000-000000000002',
      subject_object_ref_id: otherThread, primary_scope_object_ref_id: otherThread }
    const fact = { ...unit, id: '70000000-0000-4000-8000-000000000003',
      subject_object_ref_id: otherThread, primary_scope_object_ref_id: otherThread }
    setUnits([note, other, fact] as any)
    setReferences([
      { id: ownThread, object_type: 'chat_thread', object_id: ownThread, chat_thread_id: ownThread, chat_visibility: 'private' },
      { id: otherThread, object_type: 'chat_thread', object_id: otherThread, chat_thread_id: otherThread, chat_visibility: 'private' },
      { id: '30000000-0000-4000-8000-000000000001', object_type: 'chat_message',
        object_id: '30000000-0000-4000-8000-000000000001', chat_thread_id: ownThread, chat_visibility: 'private' },
    ] as any)
    queryState.semanticRanks = [[other.id, 1], [note.id, 2], [fact.id, 3]]
    const request = { tenantId: input.tenantId, userId: input.userId, question: 'What awaits me?' }
    const scoped = await gateway.read({ ...request, openWorkChatThreadId: ownThread })
    expect(scoped?.records.map(record => record.ref).sort()).toEqual([`atomic_unit:${note.id}`, `atomic_unit:${fact.id}`].sort())
    expect(scoped?.excludedChatNoteCount).toBe(1)
    expect(scoped?.omittedCount).toBe(0)
    expect(scoped?.ranking?.eligibleCount).toBe(2)
    const ordinary = await gateway.read(request)
    expect(ordinary?.records).toHaveLength(3)
    expect(ordinary).not.toHaveProperty('excludedChatNoteCount')
    expect(scoped?.revision).not.toBe(ordinary?.revision)
    queryState.admitted = false
    const denied = await gateway.read({ ...request, openWorkChatThreadId: ownThread })
    expect(denied?.records).toEqual([])
    expect(denied?.excludedChatNoteCount).toBe(0)
    expect(denied?.omittedCount).toBe(3)
    await db.destroy()
  })
  it('labels a proven own Proactive knowledge-search source and links its dedicated surface',async()=>{
    const {db,gateway,queries,setProactive}=currentFixture()
    setProactive(true)
    const result=await gateway.read({tenantId:input.tenantId,userId:input.userId,question:'Find the synthetic Proactive fact.'})
    expect(result?.records[0]).toMatchObject({sources:[{
      domain:'chat',title:'Proactive',href:'/settings/sara/proactive',read_mode:'transcript',
      record_ref:'chat_thread:20000000-0000-4000-8000-000000000001',
    }]})
    expect(JSON.stringify(result)).not.toContain('/chat?conversation=')
    const refs=queries.find(query=>query.sql.includes(' AS mail_sent_at'))!
    expect(refs.sql).toContain('AS is_proactive')
    expect(refs.sql).toContain('t.tenant_id, t.assigned_agent_id')
    expect(refs.sql).toContain("binding.key='sara.proactive'")
    expect(refs.parameters).toContain(input.userId)
    await db.destroy()
  })
  const ownerAndDerived = (fixture: ReturnType<typeof currentFixture>, authority: string, extra: { owner?: object; derived?: object } = {}) => {
    const owner = { ...fixture.unit, value_json: factValue('Synthetic company was founded in 1998.'),
      assessment: { ...fixture.unit.assessment, resolved_authority_class: authority },
      observed_at: '2026-10-01T00:00:00Z', lexical_score: 0, ...extra.owner }
    const derived = { ...fixture.unit, value_json: factValue('Synthetic company was founded in 1999.'),
      id: '70000000-0000-4000-8000-000000000002',
      assessment: { ...fixture.unit.assessment, resolved_authority_class: 'source_explicit' },
      observed_at: '2026-11-04T00:00:00Z', lexical_score: 1, ...extra.derived }
    return { owner, derived }
  }
  it.each(['user_explicit', 'user_confirmed'])('keeps relevance order when a lower-relevance %s statement shares the subject of a higher-relevance derived assertion, without losing units', async authority => {
    const fixture = currentFixture(), { db, gateway, setUnits } = fixture
    const { owner, derived } = ownerAndDerived(fixture, authority)
    setUnits([derived, owner])
    queryState.semanticRanks = [[derived.id, 1], [owner.id, 2]]
    const result = await gateway.read({ tenantId: input.tenantId, userId: input.userId, openWorkChatThreadId: '20000000-0000-4000-8000-000000000001', question: 'Synthetic founding year' })
    expect(result?.records.map(record => record.ref)).toEqual([`atomic_unit:${derived.id}`, `atomic_unit:${owner.id}`])
    expect(result?.records.find(record => record.ref === `atomic_unit:${owner.id}`)?.authority_class).toBe(authority)
    await db.destroy()
  })
  it('keeps relevance order across different subjects regardless of owner authority', async () => {
    const fixture = currentFixture(), { db, gateway, setUnits, setReferences } = fixture
    const otherSubject = '20000000-0000-4000-8000-000000000002'
    const { owner, derived } = ownerAndDerived(fixture, 'user_explicit', {
      owner: { subject_object_ref_id: otherSubject, primary_scope_object_ref_id: otherSubject, value_json: fixture.unit.value_json },
      derived: { value_json: fixture.unit.value_json },
    })
    setReferences([...[
      { id: fixture.unit.subject_object_ref_id, object_type: 'chat_thread', object_id: fixture.unit.subject_object_ref_id, chat_thread_id: fixture.unit.subject_object_ref_id, chat_title: 'Synthetic earlier chat' },
      { id: '30000000-0000-4000-8000-000000000001', object_type: 'chat_message', object_id: '30000000-0000-4000-8000-000000000001', chat_thread_id: fixture.unit.subject_object_ref_id, chat_title: 'Synthetic earlier chat', chat_message_created_at: '2026-10-20T10:00:00Z' },
      { id: otherSubject, object_type: 'chat_thread', object_id: otherSubject, chat_thread_id: otherSubject, chat_title: 'Synthetic other chat' }]])
    setUnits([owner, derived])
    queryState.semanticRanks = [[derived.id, 1], [owner.id, 2]]
    const result = await gateway.read({ tenantId: input.tenantId, userId: input.userId, openWorkChatThreadId: '20000000-0000-4000-8000-000000000001', question: 'Synthetic founding year' })
    expect(result?.records.map(record => record.ref)).toEqual([`atomic_unit:${derived.id}`, `atomic_unit:${owner.id}`])
    await db.destroy()
  })
  it.each(['user_explicit', 'user_confirmed'])('orders conflicting contested assertions of one subject and contradiction group owner-first (%s) even when the derived one is more relevant', async authority => {
    const fixture = currentFixture(), { db, gateway, setUnits } = fixture
    const group = { exposure_state: 'contested', contradiction_group_id: '90000000-0000-4000-8000-000000000001' }
    const { owner, derived } = ownerAndDerived(fixture, authority, { owner: group, derived: group })
    const unrelated = { ...fixture.unit, id: '70000000-0000-4000-8000-000000000003', lexical_score: 0 }
    setUnits([unrelated, derived, owner])
    queryState.semanticRanks = [[derived.id, 1], [owner.id, 3], [unrelated.id, 2]]
    const result = await gateway.read({ tenantId: input.tenantId, userId: input.userId, openWorkChatThreadId: '20000000-0000-4000-8000-000000000001', question: 'Synthetic founding year' })
    // Slots of the group (relevance positions 1 and 3) are kept; the unrelated unit stays in slot 2.
    expect(result?.records.map(record => record.ref)).toEqual([`atomic_unit:${owner.id}`, `atomic_unit:${unrelated.id}`, `atomic_unit:${derived.id}`])
    expect(result?.records).toHaveLength(3)
    await db.destroy()
  })
  it('uses owner authority to break a tie between equal relevance scores, before recency', async () => {
    const fixture = currentFixture(), { db, gateway, setUnits } = fixture
    const { owner, derived } = ownerAndDerived(fixture, 'user_explicit', { derived: { lexical_score: 0 } })
    setUnits([derived, owner])
    queryState.semanticRanks = []
    const result = await gateway.read({ tenantId: input.tenantId, userId: input.userId, openWorkChatThreadId: '20000000-0000-4000-8000-000000000001', question: 'Synthetic founding year' })
    expect(result?.records.map(record => record.ref)).toEqual([`atomic_unit:${owner.id}`, `atomic_unit:${derived.id}`])
    await db.destroy()
  })
  it('at equal relevance orders a current assertion before a retracted notice before a superseded notice, keeping all of them', async () => {
    const { db, gateway, unit, setUnits } = currentFixture()
    const superseded = { ...unit, id: '70000000-0000-4000-8000-000000000097', is_retracted_notice: true, retirement_state: 'superseded',
      superseding_unit_id: unit.id, lexical_score: 0, observed_at: '2026-11-08T00:00:00Z',
      assessment: { ...unit.assessment, resolved_authority_class: 'user_explicit' } }
    const retracted = { ...unit, id: '70000000-0000-4000-8000-000000000098', is_retracted_notice: true, lexical_score: 0,
      observed_at: '2026-11-07T00:00:00Z', assessment: { ...unit.assessment, resolved_authority_class: 'user_explicit' } }
    const current = { ...unit, lexical_score: 0, observed_at: '2026-10-01T00:00:00Z',
      assessment: { ...unit.assessment, resolved_authority_class: 'source_explicit' } }
    // A matching current unit makes the same-subject notices visible; the three units below tie at score 0.
    const match = { ...unit, value_json: factValue('Synthetic founding year appears in the register.'),
      id: '70000000-0000-4000-8000-000000000096', lexical_score: 1 }
    setUnits([superseded, retracted, current, match] as any)
    queryState.semanticRanks = []
    const result = await gateway.read({ tenantId: input.tenantId, userId: input.userId, openWorkChatThreadId: '20000000-0000-4000-8000-000000000001', question: 'Synthetic founding year' })
    expect(result?.records.map(record => [record.ref, record.status ?? null])).toEqual([
      [`atomic_unit:${match.id}`, null], [`atomic_unit:${current.id}`, null], [`atomic_unit:${retracted.id}`, 'retracted'], [`atomic_unit:${superseded.id}`, 'superseded']])
    await db.destroy()
  })
  it('scores a word-only lifecycle notice below a current assertion matching on both channels', async () => {
    const { db, gateway, unit, setUnits } = currentFixture()
    // The notice has the better word rank (1 vs 2) but no semantic rank; the current unit has word rank 2 and semantic rank 1.
    // Averaging over both channels: notice (1/61)/2 < current (1/62 + 1/61)/2. Single-channel scoring would put the notice first.
    const notice = { ...unit, id: '70000000-0000-4000-8000-000000000095', is_retracted_notice: true, lexical_score: 2 }
    const current = { ...unit, lexical_score: 1 }
    setUnits([notice, current] as any)
    queryState.semanticRanks = [[current.id, 1]]
    const result = await gateway.read({ tenantId: input.tenantId, userId: input.userId, openWorkChatThreadId: '20000000-0000-4000-8000-000000000001', question: 'Synthetic founding year' })
    expect(result?.records.map(record => record.ref)).toEqual([`atomic_unit:${current.id}`, `atomic_unit:${notice.id}`])
    expect(result?.records[1]).toMatchObject({ lifecycle_notice: true, status: 'retracted' })
    await db.destroy()
  })
  it('specializes global reference authorization by the complete stored type set without dropping unprepared units', async () => {
    const { db, gateway, unit, queries } = currentFixture()
    const result = await gateway.read({ tenantId: input.tenantId, userId: input.userId, question: 'Synthetic founding year' })
    expect(result?.records.map(record => record.ref)).toEqual([`atomic_unit:${unit.id}`])
    const metadata = queries.find(query => query.sql.startsWith('select distinct "object_type"'))!
    expect(metadata.parameters).toEqual([input.tenantId, [unit.subject_object_ref_id, '30000000-0000-4000-8000-000000000001']])
    expect(metadata.sql).not.toMatch(/value_json|body|content|title/)
    const references = queries.find(query => query.sql.includes(' AS mail_sent_at'))!
    expect(references.sql).toContain(`"ref"."object_type" IN ('chat_thread', 'chat_message')`)
    expect(references.sql).not.toContain('artifact_source_flags')
    expect(references.sql).toContain('private_binding.user_id IS DISTINCT FROM')
    expect(references.sql).toContain('chat_message.ai_context_enabled = true')
    expect(queries.find(query => query.sql.includes('WITH heads AS MATERIALIZED'))!.sql).not.toMatch(/\bLIMIT\s+\$/)
    const heads = queries.find(query => query.sql.includes('WITH heads AS MATERIALIZED'))!
    // The full RLS-filtered population supplies counts; only selected ids fetch payloads.
    expect(heads.sql).toContain('visible_units AS MATERIALIZED')
    expect(heads.sql).toContain('FROM atomic_unit_search_population_v1 p')
    expect(heads.sql).toContain('FROM visible_units WHERE EXISTS (SELECT 1 FROM recheck_units)')
    expect(heads.sql).toContain('JOIN recheck_members member ON member.id = transition.unit_id')
    expect(heads.sql).toContain('FROM visible_units occurrence')
    expect(heads.sql).toContain('FROM classified c')
    expect(heads.sql).toContain('JOIN recheck_events event ON event.unit_id = retired.unit_id')
    expect(heads.sql).toContain('c.retired_at, c.retirement_state, c.superseding_unit_id')
    const content = queries.find(isCandidateContentQuery)!
    for (const field of ['value_json', 'value_ciphertext', 'value_nonce', 'value_tag', 'value_key_version',
      'qualifiers_json', 'qualifiers_ciphertext', 'qualifiers_nonce', 'qualifiers_tag', 'qualifiers_key_version']) {
      expect(content.sql).toContain(`u.${field}`)
    }
    const evidence = queries.find(query => query.sql.includes("'evidence'::text AS kind"))!
    for (const field of ['id', 'sensitivity', 'locator_json', 'locator_ciphertext', 'locator_nonce', 'locator_tag', 'locator_key_version']) {
      expect(evidence.sql).toContain(`evidence.${field}`)
    }
    expect(evidence.sql).toContain("jsonb_build_object('mail', evidence.policy_snapshot_json->'mail')")
    expect(evidence.sql).toContain("'chat_program', evidence.policy_snapshot_json->'chat_program'")
    expect(evidence.sql).toContain("'chat_program', s.policy_snapshot_json->'chat_program'")
    expect(heads.sql).toContain('stored_population AS MATERIALIZED')
    expect(queries.indexOf(content)).toBeGreaterThan(queries.indexOf(references))
    expect(evidence.sql).not.toMatch(/,\s*evidence\.policy_snapshot_json\s*(?:,|AS\s+policy_snapshot_json)/i)

    queryState.admitted = false
    expect((await gateway.read({ tenantId: input.tenantId, userId: input.userId, question: 'Synthetic founding year' }))?.records).toEqual([])
    await db.destroy()
  })

  it('reads candidates while the question embedding is pending and preserves the result', async () => {
    const { db, gateway, unit } = currentFixture()
    const request = { tenantId: input.tenantId, userId: input.userId,
      openWorkChatThreadId: '20000000-0000-4000-8000-000000000001', question: 'Synthetic fact' }
    queryState.semanticRanks = [[unit.id, 1]]
    const expected = await gateway.read(request)
    let release!: () => void
    let headsRead!: () => void
    queryState.embeddingWait = new Promise<void>(resolve => { release = resolve })
    const heads = new Promise<void>(resolve => { headsRead = resolve })
    queryState.onHeads = headsRead
    const pending = gateway.read(request)
    await heads
    release()
    expect(await pending).toEqual(expected)
    await db.destroy()
  })

  it('surfaces the strongest literal assertion before its representation is prepared',async()=>{
    const {db,gateway,unit,setUnits}=currentFixture()
    const fresh={...unit,value_json:factValue('Synthetic fresh fact.'),lexical_score:1,observed_at:'2026-10-28T03:44:48Z'}
    const indexed=Array.from({length:61},(_,i)=>({...unit,
      value_json:factValue(`Synthetic indexed fact ${i}.`), id:`70000000-0000-4000-8000-${String(i+2).padStart(12,'0')}`,
      lexical_score:0.9-i/1000}))
    setUnits([fresh,...indexed])
    queryState.semanticRanks=indexed.map((row,i)=>[row.id,i+1])
    const result=await gateway.read({tenantId:input.tenantId,userId:input.userId,openWorkChatThreadId:'20000000-0000-4000-8000-000000000001',question:'Synthetic fresh fact'})
    expect(result?.records).toHaveLength(62)
    expect(result?.records[0]?.ref).toBe(`atomic_unit:${fresh.id}`)
    expect(result?.records[0]?.sources).toEqual(expect.arrayContaining([expect.objectContaining({domain:'chat'})]))
    expect(result?.ranking).toMatchObject({indexedCount:61,eligibleCount:62,semanticAvailable:true})
    await db.destroy()
  })
  it('keeps semantic ordering when the word channel has no match',async()=>{
    const {db,gateway,unit,setUnits}=currentFixture()
    const strongest={...unit,lexical_score:0}
    const other={...unit, value_json: factValue('Synthetic person uses email.'),id:'70000000-0000-4000-8000-000000000002',lexical_score:0}
    const unprepared={...unit, value_json: factValue('Synthetic person uses chat.'),id:'70000000-0000-4000-8000-000000000003',lexical_score:0}
    setUnits([unprepared,other,strongest])
    queryState.semanticRanks=[[strongest.id,1],[other.id,2]]
    const result=await gateway.read({tenantId:input.tenantId,userId:input.userId,openWorkChatThreadId:'20000000-0000-4000-8000-000000000001',question:'A semantic paraphrase'})
    expect(result?.records.map(record=>record.ref)).toEqual([strongest,other,unprepared].map(row=>`atomic_unit:${row.id}`))
    await db.destroy()
  })
  it('denies missing membership, changed or denied lineage and inaccessible subject refs',async()=>{
    const {db,gateway,queries,setReferences}=currentFixture()
    const request={tenantId:input.tenantId,userId:input.userId,question:'Synthetic fact'}
    queryState.authorized=false
    await expect(gateway.read(request)).rejects.toThrow('ATOMIC_QUERY_WORKSPACE_ACCESS_DENIED')
    expect(queries).toHaveLength(0)
    queryState.authorized=true
    for(const change of [{admitted:false,sourceVersion:'1',sourceHash:'aa'},{admitted:true,sourceVersion:'2',sourceHash:'aa'},{admitted:true,sourceVersion:'1',sourceHash:'bb'}]){
      Object.assign(queryState,change)
      expect((await gateway.read(request))?.records).toEqual([])
    }
    Object.assign(queryState,{admitted:true,sourceVersion:'1',sourceHash:'aa'});setReferences([])
    expect((await gateway.read(request))?.records).toEqual([])
    await db.destroy()
  })
})


describe('sender-header identity scope', () => {
  it('resolves only own From headers with canonical tenant, mailbox, source and thread restrictions', async () => {
    queryState.authorized = true
    const {gateway,db,queries} = fixture()
    await gateway.resolveMailPerson({tenantId:input.tenantId,userId:input.userId,name:'Recorded Sender'})
    const query = queries.find(row=>row.sql.includes('SELECT DISTINCT ON (message.from_email_norm)'))!
    expect(query.parameters).toContainEqual(['recorded','sender'])
    expect(query.parameters).toContain(input.tenantId)
    expect(query.parameters).toContain(input.userId)
    for (const predicate of ['participant.email_norm = message.from_email_norm','message.deleted_at IS NULL',
      'withheld.no_ai_usage = true','withheld.deleted_at IS NOT NULL','thread.deleted_at IS NULL','mailbox_read_setting']) {
      expect(query.sql).toContain(predicate)
    }
    expect(query.sql).not.toMatch(/to_addrs|cc_addrs|body_text|snippet|LIMIT/i)
    await db.destroy()
  })
  it('does not consult any header on a denied tenant membership', async () => {
    queryState.authorized = false
    const {gateway,db,queries} = fixture()
    try {
      await expect(gateway.resolveMailPerson({tenantId:input.tenantId,userId:input.userId,name:'Recorded Sender'}))
        .rejects.toThrow('MAIL_PERSON_WORKSPACE_ACCESS_DENIED')
      expect(queries).toEqual([])
    } finally { queryState.authorized = true; await db.destroy() }
  })
  it('rejects combining a sender address with an unrelated subject identity', async () => {
    const {gateway,db} = fixture()
    await expect(gateway.read({...input,mailPersonAddress:'person@example.com'})).rejects.toThrow('MAIL_PERSON_ADDRESS_REQUIRED')
    await db.destroy()
  })
})
