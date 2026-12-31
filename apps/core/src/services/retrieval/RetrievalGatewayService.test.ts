import { createRequire } from 'node:module'
import { sql, DummyDriver, Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler, type CompiledQuery } from 'kysely'
import { createRecordingKysely } from '../../tests/recording-kysely'
import type { Database } from '../../config/database'
import { runWithDatabaseTenantContext } from '../DatabaseTenantContext'
import { describe, expect, it, vi } from 'vitest'
import { getRetrievalBudgetProfile } from './RetrievalBudgetProfiles'
import {
  RETRIEVAL_BRANCH_RESULT_VERSION,
  RETRIEVAL_GATEWAY_REQUEST_VERSION,
  type RetrievalBranchKind,
  type RetrievalBranchResult,
  type RetrievalGatewayRequest,
} from './RetrievalGatewayContracts'
import {
  RetrievalGatewayService,
  PreparedRetrievalBranchProvider,
  type RetrievalGatewayBranchProvider,
  type AdmittedAtomicRankUnit,
} from './RetrievalGatewayService'

function request(budget: RetrievalGatewayRequest['budget_profile']): RetrievalGatewayRequest {
  return {
    schema: RETRIEVAL_GATEWAY_REQUEST_VERSION,
    tenant_id: '11111111-1111-4111-8111-111111111111',
    capability_id: 'email.research',
    profile_id: 'candidate_discovery',
    mode: 'search',
    query: 'Heinz Schnorr project',
    source_scope: 'prepared_objects',
    noise_policy: 'evidence_research',
    budget_profile: budget,
    limit: 5,
  }
}

function branchResult(branch: RetrievalBranchKind, objectId: string): RetrievalBranchResult {
  const objectRef = `object_ref:${objectId}`
  const base: {
    schema: RetrievalBranchResult['schema']
    status: 'success'
    coverage: RetrievalBranchResult['coverage']
    exclusions: RetrievalBranchResult['exclusions']
    error: null
  } = {
    schema: RETRIEVAL_BRANCH_RESULT_VERSION,
    status: 'success' as const,
    coverage: {
      status: 'complete' as const,
      examined_count: 1,
      eligible_count: 1,
      returned_count: 1,
      remaining_estimate: 0,
      next_cursor: null,
      gaps: [],
      limitations: [],
    },
    exclusions: [],
    error: null,
  }
  const hitBase = {
    candidate_ref: objectRef,
    object_ref: objectRef,
    chunk_ref: null,
    rank: 1,
    score: { kind: 'ranking_score' as const, calibration: 'ranking_only' as const, value: 0.9 },
    source_refs: [
      {
        ref: objectRef,
        kind: 'object' as const,
        object_ref: objectRef,
        source_hash: 'a'.repeat(64),
        version: null,
      },
    ],
    limitations: [],
  }
  if (branch === 'sparse') {
    return {
      ...base,
      branch: 'sparse',
      hits: [{ ...hitBase, matched_terms: ['Heinz Schnorr'], exact_identifier_match: false }],
    }
  }
  if (branch === 'dense') {
    return {
      ...base,
      branch: 'dense',
      hits: [{ ...hitBase, embedding_model: 'fixture-embedding', vector_distance: 0.1 }],
    }
  }
  return {
    ...base,
    branch: 'graph',
    hits: [
      {
        ...hitBase,
        edge_status: 'accepted',
        edge_refs: ['object_relationship:fixture'],
        expansion_reason: 'fixture:human_reviewed',
      },
    ],
  }
}

function atomicBranchResult(objectId: string, unitId: string): RetrievalBranchResult {
  const objectRef = `object_ref:${objectId}`
  const graphShaped = branchResult('graph', objectId)
  return {
    ...graphShaped,
    branch: 'atomic',
    hits: [
      {
        candidate_ref: `atomic_unit:${unitId}`,
        object_ref: objectRef,
        chunk_ref: `rag_chunk:${unitId}`,
        rank: 1,
        score: { kind: 'ranking_score' as const, calibration: 'ranking_only' as const, value: 0.8 },
        source_refs: [
          {
            ref: objectRef,
            kind: 'object' as const,
            object_ref: objectRef,
            source_hash: 'a'.repeat(64),
            version: null,
          },
        ],
        limitations: [],
        unit_id: unitId,
        label_key: 'fact.person.role',
        label_schema_version: 1,
        head_key: `head:${unitId}`,
        head_version: 3,
        semantic_fingerprint: 'f'.repeat(64),
        owner_kind: 'stored_unit' as const,
        representation_revision: {
          owner_generation: 'g'.repeat(64),
          representation_contract: 'sara.atomic-unit-representation.v1',
          renderer: 'fixture-renderer',
        },
        embedding_revision: {
          provider: 'fixture',
          model: 'fixture-embedding',
          runtime: 'fixture-runtime',
          dimensions: 8,
          index_contract: 'representation-binding-and-embedding-only',
        },
        embedding_model: 'fixture-embedding',
        vector_distance: 0.2,
      },
    ],
  } as RetrievalBranchResult
}

function provider(overrides: Partial<RetrievalGatewayBranchProvider> = {}) {
  const defaults: RetrievalGatewayBranchProvider = {
    sparse: vi.fn(async () => branchResult('sparse', 'sparse')),
    dense: vi.fn(async () => branchResult('dense', 'dense')),
    graph: vi.fn(async () => branchResult('graph', 'graph')),
    atomic: vi.fn(async () => atomicBranchResult('atomic', 'unit-1')),
  }
  return Object.assign(defaults, overrides)
}

describe('Retrieval Gateway V2 budgets', () => {
  it('keeps fast retrieval sparse-only and forbids deep source work', () => {
    expect(getRetrievalBudgetProfile('fast')).toMatchObject({
      total_timeout_ms: 1_500,
      branches: ['sparse'],
      allow_raw_body_scan: false,
      allow_source_file_fallback: false,
      allow_visual_rendering: false,
    })
  })

  it('allows background continuation only for deep research profiles', () => {
    expect(getRetrievalBudgetProfile('balanced').background_continuation).toBe(false)
    expect(getRetrievalBudgetProfile('deep').background_continuation).toBe(true)
    expect(getRetrievalBudgetProfile('forensic').allow_visual_rendering).toBe(true)
    expect(getRetrievalBudgetProfile('background_exhaustive').total_timeout_ms).toBe(1_800_000)
  })
})

describe('RetrievalGatewayService', () => {
  it('executes only the branches declared by the fast budget', async () => {
    const branches = provider()
    const result = await new RetrievalGatewayService(branches).retrieve(request('fast'))

    expect(branches.sparse).toHaveBeenCalledTimes(1)
    expect(branches.dense).not.toHaveBeenCalled()
    expect(branches.graph).not.toHaveBeenCalled()
    expect(result.execution.requested_branches).toEqual(['sparse'])
    expect(result.execution.raw_body_scan_executed).toBe(false)
    expect(result.execution.scores_are_calibrated_confidence).toBe(false)
  })

  it('keeps usable sparse results when the dense branch fails', async () => {
    const branches = provider({
      dense: vi.fn(async () => {
        throw new Error('fixture dense runtime unavailable')
      }),
    })
    const result = await new RetrievalGatewayService(branches).retrieve(request('balanced'))

    expect(result.status).toBe('partial')
    expect(result.fusion.results.map((item) => item.object_ref)).toContain('object_ref:sparse')
    expect(result.fusion.coverage.failed_branches).toEqual(['dense'])
    expect(result.coverage_gaps.some((gap) => gap.branch === 'dense')).toBe(true)
    expect(result.coverage_gaps.find((gap) => gap.code === 'BRANCH_FAILED')).toMatchObject({
      retryable: false,
      resume_token: null,
    })
  })

  it('uses source-backed sparse and dense refs as canonical graph seeds', async () => {
    const graph = vi.fn(async ({ seedObjectRefs }) => {
      expect(seedObjectRefs.sort()).toEqual(['object_ref:dense', 'object_ref:sparse'])
      return branchResult('graph', 'graph')
    })
    const branches = provider({ graph })
    const result = await new RetrievalGatewayService(branches).retrieve(request('deep'))

    expect(graph).toHaveBeenCalledTimes(1)
    expect(result.execution.requested_branches).toEqual(['sparse', 'dense', 'graph'])
    expect(result.fusion.results).toHaveLength(3)
    expect(result.evidence_packs.every((pack) => pack.allowed_use === 'candidate_selection')).toBe(
      true
    )
  })

  it('B1: executes the atomic branch in the first wave when the consumer admits it', async () => {
    const graph = vi.fn(async ({ seedObjectRefs }) => {
      expect([...seedObjectRefs].sort()).toEqual([
        'object_ref:atomic',
        'object_ref:dense',
        'object_ref:sparse',
      ])
      return branchResult('graph', 'graph')
    })
    const branches = provider({ graph })
    const result = await new RetrievalGatewayService(branches).retrieve(request('deep'), {
      atomic: { admitted: true },
    })

    expect(branches.atomic).toHaveBeenCalledTimes(1)
    expect(branches.atomic).toHaveBeenCalledWith(
      expect.objectContaining({ request: expect.objectContaining({ budget_profile: 'deep' }) })
    )
    expect(result.execution.requested_branches).toContain('atomic')
    expect(result.execution.requested_branches.indexOf('atomic')).toBeGreaterThan(
      result.execution.requested_branches.indexOf('graph')
    )
    expect(result.fusion.fusion.branch_weights.atomic).toBeGreaterThan(0)
    expect(result.fusion.results.map((item) => item.candidate_ref)).toContain('atomic_unit:unit-1')
    expect(
      result.fusion.results
        .find((item) => item.candidate_ref === 'atomic_unit:unit-1')
        ?.components.some((component) => component.branch === 'atomic')
    ).toBe(true)
  })

  it('B7: withholds the atomic branch by default so the budget stays identical to dev', async () => {
    const branches = provider()
    const result = await new RetrievalGatewayService(branches).retrieve(request('deep'))

    expect(branches.atomic).not.toHaveBeenCalled()
    expect(result.execution.requested_branches).toEqual(['sparse', 'dense', 'graph'])
    expect(result.fusion.coverage.requested_branches).not.toContain('atomic')
    expect(result.coverage_gaps.some((gap) => gap.branch === 'atomic')).toBe(false)
    expect(result.fusion.exclusions.some((item) => item.branch === 'atomic')).toBe(false)
  })

  it('B1: never admits the atomic branch into the fast budget', async () => {
    const branches = provider()
    const result = await new RetrievalGatewayService(branches).retrieve(request('fast'), {
      atomic: { admitted: true },
    })

    expect(branches.atomic).not.toHaveBeenCalled()
    expect(result.execution.requested_branches).toEqual(['sparse'])
  })

  it('B5: reports an empty or unreadable representation index as an explicit coverage gap', async () => {
    const empty = atomicBranchResult('atomic', 'unit-1')
    const branches = provider({
      atomic: vi.fn(async () => ({
        ...empty,
        status: 'partial',
        hits: [],
        coverage: {
          ...empty.coverage,
          status: 'unavailable',
          examined_count: 0,
          eligible_count: 0,
          returned_count: 0,
          remaining_estimate: null,
          gaps: [
            {
              gap_ref: 'gap:atomic:representation_index_empty',
              branch: 'atomic',
              code: 'representation_index_empty',
              severity: 'warning',
              message: 'No active Atomic Unit representation binding is readable for this tenant.',
              retryable: true,
              resume_token: null,
            },
          ],
        },
      })) as RetrievalGatewayBranchProvider['atomic'],
    })
    const result = await new RetrievalGatewayService(branches).retrieve(request('deep'), {
      atomic: { admitted: true },
    })

    expect(result.status).toBe('partial')
    expect(result.fusion.results.map((item) => item.object_ref)).toContain('object_ref:sparse')
    expect(
      result.fusion.coverage.branch_coverage.find((item) => item.branch === 'atomic')?.status
    ).toBe('unavailable')
    expect(result.fusion.coverage.partial_branches).toContain('atomic')
    const atomicGapCodes = result.coverage_gaps
      .filter((item) => item.branch === 'atomic')
      .map((item) => item.code)
    expect(atomicGapCodes).toContain('representation_index_empty')
    expect(atomicGapCodes).toContain('coverage_unavailable')
    expect(result.fusion.coverage.complete_for_request).toBe(false)
  })

  it('returns a cancelled contract without allowing late branch output to become confidence', async () => {
    const controller = new AbortController()
    controller.abort(new DOMException('user cancellation', 'AbortError'))
    const result = await new RetrievalGatewayService(provider()).retrieve(request('balanced'), {
      signal: controller.signal,
    })

    expect(result.status).toBe('cancelled')
    expect(result.fusion.coverage.cancelled_branches).toEqual(['sparse', 'dense'])
    expect(result.execution.scores_are_calibrated_confidence).toBe(false)
  })
})

describe('canonical knowledge Dense admission', () => {
  const USER = '22222222-2222-4222-8222-222222222222'
  const TENANT = request('balanced').tenant_id
  function recordingDb(rows: unknown[] = []) {
    const queries: CompiledQuery[] = []
    const driver = new DummyDriver()
    driver.acquireConnection = async () => ({
      executeQuery: async (query: CompiledQuery) => { queries.push(query); return { rows } },
      streamQuery: async function* () { yield Promise.reject(new Error('No streaming in Dense test')) },
    }) as never
    return { queries, db: new Kysely<Database>({ dialect: {
      createAdapter: () => new PostgresAdapter(), createDriver: () => driver,
      createIntrospector: db => new PostgresIntrospector(db), createQueryCompiler: () => new PostgresQueryCompiler(),
    } }) }
  }
  function input() {
    return { request: { ...request('balanced'), source_scope: 'prepared_objects' as const },
      budget: getRetrievalBudgetProfile('balanced'), limit: 2, signal: new AbortController().signal,
      eligibleKnowledgeRecords: { userId: USER,
        mailboxAccess: { tenantId: TENANT, mailboxOwnerUserId: USER, hasActiveMailbox: true },
        query: sql`SELECT r.id::text AS knowledge_record_id, r.primary_entity_type AS source_type,
          r.primary_entity_id AS source_id FROM public.ai_knowledge_record r
          WHERE r.tenant_id = ${TENANT}::uuid AND r.is_current = TRUE
            AND r.invalidated_at IS NULL AND (r.stale_after IS NULL OR r.stale_after > now())`,
      },
    }
  }
  function embedding() {
    return vi.fn(async (_input: { tenantId: string; query: string; userId?: string; signal?: AbortSignal }) => ({ vector: [0.1, 0.2, 0.3], dimensions: 3, tokenCount: 2,
      provider: 'openai', model: 'text-embedding-3-small' }))
  }
  function row(recordId: string, type: string, distance = 0.1) {
    return { knowledge_record_id: recordId, object_ref_id: `object-${recordId}`, object_type: type,
      source_hash: 'source-version', chunk_id: `chunk-${recordId}`, chunk_hash: 'chunk-version',
      embedding_model: 'text-embedding-3-small', distance }
  }
  it('joins complete authorized current records before ranking, keeps each best chunk and exact source lineage', async () => {
    const { db, queries } = recordingDb([row('one', 'asset'), row('two', 'contact', 0.2)])
    const embedQuery = embedding()
    const result = await new PreparedRetrievalBranchProvider(db, { embeddings: { embedQuery } }).dense(input())
    expect(embedQuery).toHaveBeenCalledOnce()
    expect(embedQuery).toHaveBeenCalledWith(expect.objectContaining({ tenantId: TENANT, userId: USER,
      query: input().request.query }))
    expect(result.hits.map(hit => hit.candidate_ref)).toEqual(['knowledge_record:one', 'knowledge_record:two'])
    expect(result.hits[0]).toMatchObject({ object_ref: 'object_ref:object-one', chunk_ref: 'rag_chunk:chunk-one',
      source_refs: [{ ref: 'object_ref:object-one', source_hash: 'source-version' },
        { ref: 'rag_chunk:chunk-one', source_hash: 'chunk-version' }] })
    const compiled = queries[0], text = compiled.sql.replace(/\s+/g, ' ')
    expect(text).toContain('eligible.source_type = object_ref.object_type')
    expect(text).toContain('eligible.source_id = object_ref.source_id')
    expect(text).toContain('knowledge_dense_source_identity AS MATERIALIZED')
    expect(text).toContain('knowledge_dense_admitted_records AS MATERIALIZED')
    expect(text).toContain('object_ref.object_id::text AS source_id')
    expect(text).not.toContain('eligible.source_id = object_ref.object_id::text')
    expect(text).toContain('PARTITION BY object_ref.knowledge_record_id')
    expect(text.indexOf('JOIN LATERAL (SELECT r.id::text')).toBeLessThan(text.indexOf('WHERE chunk_rank = 1'))
    expect(text.indexOf('WHERE chunk_rank = 1')).toBeLessThan(text.lastIndexOf('LIMIT'))
    expect(text).toContain('r.is_current = TRUE')
    expect(text).toContain('r.invalidated_at IS NULL')
    expect(text).toContain('r.stale_after > now()')
    for (const fence of ["chunk.owner_kind = 'source'", 'chunk.invalidated_at IS NULL',
      'chunk.is_current = TRUE', 'chunk.source_hash = embedding.source_hash',
      'object_ref.source_hash = embedding.source_hash', 'index_state.source_hash = object_ref.source_hash', 'object_ref.deleted_at IS NULL',
      'object_ref.no_ai_usage = FALSE', "index_state.status = 'ready'",
      'index_state.invalidated_at IS NULL', 'embedding.is_current = TRUE',
      'embedding.invalidated_at IS NULL', 'embedding.embedding_provider =',
      'embedding.embedding_model =', 'embedding.embedding_dim =']) expect(text).toContain(fence)
    expect(text).toContain('integration_account') // existing mailbox scope, before LIMIT
    expect(text).toContain('uconnector') // existing connector visibility, before LIMIT
    expect(text).not.toContain('AND object_ref.object_type IN') // all canonical source types
    expect(compiled.parameters).toEqual(expect.arrayContaining([TENANT, USER, 'openai', 'text-embedding-3-small', 3]))
    expect(compiled.parameters.at(-1)).toBe(3) // one extra distinct record proves more candidates
    expect(text).not.toContain('index_state.registry_hash')
    await db.destroy()
  })
  it.each(['tenant', 'actor', 'empty-user', 'ambient-actor'] as const)('rejects inconsistent %s access before embedding or SQL', async mismatch => {
    const { db, queries } = recordingDb()
    const embedQuery = embedding(), value = input()
    if (mismatch === 'tenant') value.eligibleKnowledgeRecords.mailboxAccess.tenantId = 'foreign'
    if (mismatch === 'actor') value.eligibleKnowledgeRecords.mailboxAccess.mailboxOwnerUserId = 'foreign'
    if (mismatch === 'empty-user') value.eligibleKnowledgeRecords.userId = ' '
    const call = () => new PreparedRetrievalBranchProvider(db, { embeddings: { embedQuery } }).dense(value)
    const result = mismatch === 'ambient-actor'
      ? runWithDatabaseTenantContext({ tenantId: TENANT, userId: 'foreign' }, call) : call()
    await expect(result).rejects.toThrow('KNOWLEDGE_DENSE_ACCESS_CONTEXT_MISMATCH')
    expect(embedQuery).not.toHaveBeenCalled(); expect(queries).toHaveLength(0)
    await db.destroy()
  })
  it('fails closed without a canonical embedding runtime and does not execute a legacy provider or SQL path', async () => {
    const { db, queries } = recordingDb()
    const embedQuery = vi.fn().mockRejectedValue(new Error('PREPARED_EMBEDDING_RUNTIME_NOT_CONFIGURED'))
    await expect(new PreparedRetrievalBranchProvider(db, { embeddings: { embedQuery } }).dense(input()))
      .rejects.toThrow('PREPARED_EMBEDDING_RUNTIME_NOT_CONFIGURED')
    expect(embedQuery).toHaveBeenCalledOnce(); expect(queries).toHaveLength(0)
    await db.destroy()
  })
  it('preserves ordinary Dense candidate identity and query behavior when no canonical population is supplied', async () => {
    const { db, queries } = recordingDb([row('one', 'asset')])
    const embedQuery = embedding(), { eligibleKnowledgeRecords, ...value } = input()
    const result = await new PreparedRetrievalBranchProvider(db, { embeddings: { embedQuery } }).dense(value)
    expect(result.hits[0].candidate_ref).toBe('object_ref:object-one')
    expect(embedQuery.mock.calls[0][0]).not.toHaveProperty('userId')
    expect(queries[0].sql).not.toContain('knowledge_record_id')
    expect(queries[0].sql).not.toContain('chunk_rank')
    await db.destroy()
  })
})


describe('speaker-segment email semantic ranking', () => {
  it('gates only email semantics by current immutable spans, thread revision and readable unchanged originals; excerpts retain the speaker', async () => {
    const { db } = createRecordingKysely(() => [{ id: 'active-mailbox' }])
    const tenantId = '11111111-1111-4111-8111-111111111111'
    const userId = '22222222-2222-4222-8222-222222222222'
    const provider = new PreparedRetrievalBranchProvider(db, { embeddings: { embedQuery: async () => ({
      vector: [0.1, 0.2], dimensions: 2, provider: 'test', model: 'test', tokenCount: 2,
    }) } })
    const eligibleSources = sql`SELECT NULL::uuid AS source_id,'email_message'::text AS object_type,
      1::float8 AS lexical_score,NULL::timestamptz AS occurred_at`
    const mail = await provider.prepareDomainRanking({ tenantId, userId, domain: 'email', question: 'Test', eligibleSources })
    const compiled = mail.query.compile(db)
    expect(compiled.parameters).toContain('prepared-chunker.v3.email-speakers')
    expect(compiled.parameters).not.toContain('prepared-chunker.v2.complete')
    expect(compiled.sql).toContain('speaker_view.source_hash=')
    expect(compiled.sql).toContain('speaker_segment.id::text=')
    expect(compiled.sql).toContain("->>'speaker_thread_revision'")
    const normalized = compiled.sql.replace(/\s+/g, ' ')
    // Once, in HAVING: it asks this of every current chunk of the mail, so the matching chunks need no check of their own.
    expect(normalized.match(/->'speaker_original_dependencies'/g)).toHaveLength(1)
    expect(normalized.match(/original_mail\.id=CASE WHEN \(dependency->>'id'\) COLLATE "C" ~/g)).toHaveLength(1)
    expect(normalized.match(/THEN \(dependency->>'id'\)::uuid END AND original_mail\.id::text=dependency->>'id'/g)).toHaveLength(1)
    expect(normalized.match(/original_thread_policy\.deleted_at IS NOT NULL\)\) OFFSET 0/g)).toHaveLength(1)
    expect(normalized).toContain('object_ref.id HAVING NOT EXISTS (SELECT 1 FROM public.rag_chunk current_chunk')
    expect(compiled.sql).toContain('original_mail.deleted_at IS NULL')
    expect(compiled.sql).toContain("object_type = 'email_message'")
    expect(compiled.sql).toContain("dependency->>'html_hash'")
    expect(compiled.sql).toContain("'author_email', chunk.metadata_json->'author_email'")
    expect(compiled.sql).toContain("'evidence_eligibility', chunk.metadata_json->'evidence_eligibility'")
    expect(compiled.sql).toContain("'role_basis', 'prepared_source_owner_identity'")
    expect(compiled.sql).toContain('FULL JOIN semantic USING (source_id, object_type)')
    const document = await provider.prepareDomainRanking({ tenantId, userId, domain: 'document', question: 'Test', eligibleSources })
    const unchanged = document.query.compile(db)
    expect(unchanged.parameters).toContain('prepared-chunker.v2.complete')
    expect(unchanged.sql).not.toContain('speaker_original_dependencies')
    expect(unchanged.sql).toContain('AND NOT EXISTS (SELECT 1 FROM public.rag_chunk current_chunk')
    expect(unchanged.sql).not.toContain('object_ref.id HAVING')
    expect(unchanged.sql).not.toContain('public.email_message_speaker_view')
    await db.destroy()
  })
})


describe('chat semantic ANN candidate selection', () => {
  // Execute the gateway's candidate SQL with scalar distances standing in for
  // pgvector. Keep both WHERE clauses, both limits and the reference join intact.
  async function chatCandidates(foreignCount: number, unreadable = 0, reached = 600) {
    const { db } = createRecordingKysely(() => [])
    const tenantId = '11111111-1111-4111-8111-111111111111'
    const provider = new PreparedRetrievalBranchProvider(db, { embeddings: { embedQuery: async () => ({
      vector: Array(1536).fill(0.1), dimensions: 1536, provider: 'openai', model: 'text-embedding-3-small', tokenCount: 1,
    }) } })
    const ranking = await provider.prepareChatQuestionRanking({
      tenantId, userId: '22222222-2222-4222-8222-222222222222', question: 'remember',
    })
    const query = ranking.query(predicate => sql`SELECT m.*, m.id AS message_id FROM public.chat_messages m WHERE ${predicate}`).compile(db)
    await db.destroy()
    const candidateSql = query.sql.split('sem_ann AS MATERIALIZED (')[1].split('),\n          eligible AS MATERIALIZED')[0]
      .replace(/embedding\.vector_data <=> \$\d+::vector\(1536\)/, 'embedding.vector_data')
      .replace(/binary_quantize\(embedding\.vector_data::vector\(1536\)\)::bit\(1536\)\s+<~> binary_quantize\(\$\d+::vector\(1536\)\)::bit\(1536\)/, 'embedding.vector_data')
      .replace(/\$(\d+)::uuid/g, (_, n) => {
        expect(query.parameters[Number(n) - 1]).toBe(tenantId)
        return ':tenant'
      })
    const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite')
    const fixture = new DatabaseSync(':memory:')
    try {
      fixture.function('vector_dims', (_vector) => 1536)
      fixture.exec(`
        ATTACH ':memory:' AS public;
        CREATE TABLE public.prepared_chunk_embedding (
          object_ref_id INTEGER, object_type TEXT, vector_data REAL, tenant_id TEXT DEFAULT '${tenantId}',
          is_current INTEGER DEFAULT 1, status TEXT DEFAULT 'ready', invalidated_at TEXT,
          embedding_provider TEXT DEFAULT 'openai', embedding_model TEXT DEFAULT 'text-embedding-3-small',
          embedding_dim INTEGER DEFAULT 1536
        );
        CREATE TABLE public.object_ref (
          id INTEGER, object_id TEXT, no_ai_usage INTEGER, deleted_at TEXT,
          tenant_id TEXT DEFAULT '${tenantId}', object_type TEXT DEFAULT 'chat_message'
        );
        INSERT INTO public.object_ref (id, object_id, no_ai_usage, deleted_at)
          VALUES (1,'wanted',0,NULL), (2,'withheld',1,NULL), (3,'deleted',0,'deleted');
        INSERT INTO public.prepared_chunk_embedding (object_ref_id,object_type,vector_data)
          VALUES (1,'chat_message',0.5), (2,'chat_message',0.2), (3,'chat_message',0.1);
        CREATE TABLE public.chat_messages (id TEXT); -- what the reader's own predicate admits
        INSERT INTO public.chat_messages VALUES ('wanted'), ('withheld'), ('deleted');
      `)
      for (let i = 0; i < unreadable; i++) {
        // Nearer messages of another person in the same tenant.
        fixture.prepare('INSERT INTO public.object_ref (id, object_id, no_ai_usage, deleted_at) VALUES (?,?,0,NULL)').run(10_000 + i, 'other-' + i)
        fixture.prepare("INSERT INTO public.prepared_chunk_embedding (object_ref_id,object_type,vector_data) VALUES (?,'chat_message',0)").run(10_000 + i)
      }
      const add = fixture.prepare('INSERT INTO public.prepared_chunk_embedding (object_ref_id,object_type,vector_data) VALUES (?,?,0)')
      for (let i = 0; i < foreignCount; i++) {
        // A stored unit can share the original message's reference.
        add.run(i % 3 === 2 ? 1 : i + 4, ['email_message', 'asset', null][i % 3])
      }
      // Only the index scan ends early, never the direct read that follows it.
      return fixture.prepare(candidateSql.replace(/LIMIT 600/, 'LIMIT ' + reached)).all({ tenant: tenantId })
    } finally {
      fixture.close()
    }
  }

  it('chat search ignores dominating foreign vectors', async () => {
    expect(await chatCandidates(601)).toEqual([{ message_id: 'wanted' }])
  })

  it('nearer messages of another person never use up the candidate limit', async () => {
    expect(await chatCandidates(0, 601)).toEqual([{ message_id: 'wanted' }])
  })

  it('reads the own vectors directly when the index scan ends before the candidate limit', async () => {
    // The scan reaches none of them, as it does for a reader with few vectors in a large tenant.
    expect(await chatCandidates(0, 0, 0)).toEqual([{ message_id: 'wanted' }])
  })

  it('chat search excludes unauthorized sources', async () => {
    expect(await chatCandidates(0)).toEqual([{ message_id: 'wanted' }])
  })

  it('uses the dimension-safe partial index only for its provider/model and retains native source gates', async () => {
    const { db } = createRecordingKysely(() => [])
    const provider = new PreparedRetrievalBranchProvider(db, { embeddings: { embedQuery: async () => ({
      vector: Array(1536).fill(0.1), dimensions: 1536, provider: 'openai', model: 'text-embedding-3-small', tokenCount: 1,
    }) } })
    const ranking = await provider.prepareChatQuestionRanking({ tenantId: '11111111-1111-4111-8111-111111111111',
      userId: '22222222-2222-4222-8222-222222222222', question: 'remember winter', originTurnId: '33333333-3333-4333-8333-333333333333' })
    const query = ranking.query(predicate => sql`SELECT * FROM public.chat_messages m WHERE ${predicate}`).compile(db)
    expect(query.sql).toContain('vector_dims(embedding.vector_data)=1536')
    expect(query.parameters).toContain('remember or winter')
    expect(query.parameters).toContain('remember winter')
    expect(query.sql).toContain('LIMIT 600')
    // Index candidates, the own thread and the best word hits are scored. Every word hit stays eligible.
    expect(query.sql).toContain('ORDER BY ann.distance LIMIT 600')
    expect(query.sql).toMatch(/UNION \(SELECT message_id FROM lexical ORDER BY word_score DESC,message_id\s+LIMIT 100\)/)
    expect(query.sql).toContain('SELECT id, transcript_revision, message_id, message_created_at FROM candidates')
    expect(query.sql).toContain('m.id IN (SELECT message_id FROM sem_ann')
    expect(query.sql).toContain('EXCEPT SELECT message_id FROM candidates')
    expect(query.sql).toContain('JOIN public.chat_messages original ON original.id=admitted.message_id')
    expect(query.sql).toContain('row_number() OVER (ORDER BY word_score DESC NULLS LAST,message_id) AS word_rank')
    expect(query.sql).toContain('row_number() OVER (ORDER BY semantic_score DESC NULLS LAST,message_id) AS semantic_rank')
    // The reader's own predicate decides inside the index scan, before the limit.
    expect(query.sql.split('ORDER BY binary_quantize')[0]).toMatch(/AND EXISTS \(SELECT 1 FROM \(SELECT \* FROM public\.chat_messages m WHERE m\.id=ref\.object_id\) allowed\)/)
    expect(query.sql).toContain('GROUP BY eligible.message_id')
    expect(query.sql).toContain('JOIN eligible origin ON origin.message_id=turn.user_message_id')
    expect(query.sql).toContain('previous.message_created_at<=origin.message_created_at')
    expect(query.sql).toContain('FULL JOIN semantic USING(message_id)')
    expect(query.sql).toContain("original.content || '' AS content")
    expect(query.sql).toContain('octet_length(chunk.chunk_text)>0')
    expect(query.sql).toContain('strpos(eligible.content,chunk.chunk_text)>0')
    expect(query.sql).toContain('chunk.source_hash=eligible.source_hash')
    expect(query.sql).toContain('ref.deleted_at IS NULL AND NOT ref.no_ai_usage')
    expect(ranking.semanticCandidateLimit).toBe(600)
    const words = ranking.query((predicate, score) =>
      sql`SELECT m.id AS message_id, ${score} AS word_score FROM public.chat_messages m WHERE ${predicate}`,
    { semantic: false }).compile(db)
    expect(words.sql).toContain('ts_rank_cd(m.search_tsv,')
    expect(words.sql).toContain('m.search_tsv @@')
    expect(words.sql).not.toContain('JOIN eligible')
    expect(words.sql).toContain('ORDER BY word_score DESC NULLS LAST,message_id')
    expect(words.sql).not.toContain('binary_quantize')
    await db.destroy()
  })

  it('preserves exact ranking for other embedding models and dimensions', async () => {
    const { db } = createRecordingKysely(() => [])
    const provider = new PreparedRetrievalBranchProvider(db, { embeddings: { embedQuery: async () => ({
      vector: [0.1, 0.2], dimensions: 2, provider: 'test', model: 'test', tokenCount: 1,
    }) } })
    const ranking = await provider.prepareChatQuestionRanking({ tenantId: '11111111-1111-4111-8111-111111111111',
      userId: '22222222-2222-4222-8222-222222222222', question: 'remember' })
    const query = ranking.query(predicate => sql`SELECT * FROM public.chat_messages m WHERE ${predicate}`).compile(db)
    expect(query.sql).not.toContain('binary_quantize')
    expect(query.sql).toContain('WHERE true')
    expect(query.sql).toContain('embedding.vector_data <=>')
    expect(ranking.semanticCandidateLimit).toBeNull()
    await db.destroy()
  })
})


describe('1.4 S5 admitted Atomic Unit question ranking', () => {
  const tenantId = '11111111-1111-4111-8111-111111111111'
  const userId = '22222222-2222-4222-8222-222222222222'
  const embedding = { vector: [0.1, 0.2], dimensions: 2, provider: 'test', model: 'test', tokenCount: 1 }
  function representation(unitId: string, distance: number) {
    return {
      binding_id: `binding-${unitId}`, owner_kind: 'stored_unit' as const, owner_key: unitId,
      owner_atomic_unit_id: unitId, owner_head_key: `head-${unitId}`, owner_head_version: 3,
      owner_source_version: 1, owner_source_hash: 'aa', semantic_fingerprint: 'fingerprint',
      lineage_object_ref_id: 'source', language: 'en', binding_version: 1,
      owner_generation_hash: 'generation', representation_contract: 'contract', renderer: 'renderer',
      embedding_provider: 'test', embedding_model: 'test', embedding_runtime: 'test',
      embedding_dimensions: 2, embedding_index_contract: 'test', chunk_id: `chunk-${unitId}`, chunk_hash: 'chunk',
      lineage_object_type: 'chat_message', lineage_source_hash: 'aa', lineage_source_version: 1,
      lineage_source_provider: null as string | null, lineage_source_visible: true, lineage_contact_ai_visible: true,
      lineage_visibility_scope: 'tenant', lineage_deleted: false, lineage_no_ai_usage: false,
      head_exposure_state: 'active' as 'active' | 'contested' | null, head_version_current: 3,
      head_current_unit_id: unitId, unit_label_key: 'chat.source_fact', unit_label_schema_version: 1,
      unit_valid_from: null as string | null, unit_valid_until: null as string | null,
      unit_sensitivity: 'internal', distance,
    }
  }
  function admitted(row: ReturnType<typeof representation>): AdmittedAtomicRankUnit {
    return { unitId: row.owner_atomic_unit_id, labelKey: row.unit_label_key,
      labelSchemaVersion: row.unit_label_schema_version, validFrom: row.unit_valid_from, validUntil: row.unit_valid_until,
      sensitivity: row.unit_sensitivity, head: row.head_exposure_state === null ? null
        : { exposureState: row.head_exposure_state, headVersion: row.head_version_current },
      sources: [{ objectRefId: 'source', sourceVersion: '1', sourceHash: 'aa' }] }
  }
  function fixture(rows: ReturnType<typeof representation>[]) {
    const { db, queries } = createRecordingKysely(index => index === 0 ? rows : rows.map(row => ({
      unit_id: row.owner_atomic_unit_id, source_object_ref_id: 'source', object_type: 'chat_message',
      source_version: '1', source_hash: 'aa', current_version: 1, current_hash: 'aa',
      source_provider: null, contact_ai_visible: true, visibility_scope: 'tenant',
      deleted: false, no_ai_usage: false, source_visible: true,
    })))
    const provider = new PreparedRetrievalBranchProvider(db, { embeddings: { embedQuery: async () => embedding } })
    return { db, queries, provider }
  }

  it('preserves the complete rank map and exclusions without rereading admitted units, heads or derivation sources', async () => {
    const rows = [representation('expired', 0.01), representation('contested', 0.02),
      representation('occurrence', 0.03), representation('stale-head', 0.04),
      representation('first', 0.1), representation('second', 0.2),
      { ...representation('first', 0.3), chunk_id: 'chunk-first-another-language' }]
    rows[0].unit_valid_until = '2000-01-01T00:00:00Z'
    rows[1].head_exposure_state = 'contested'
    rows[2].head_exposure_state = null
    rows[3].head_version_current = 4
    const previous = fixture(rows), next = fixture(rows)
    try {
      const oldRanking = await previous.provider.prepareAtomicQuestionRanking({ tenantId, userId, question: 'Which tool?' })
      const ranking = await next.provider.prepareAtomicQuestionRanking({ tenantId, userId, question: 'Which tool?' })
      const oldRanks = await oldRanking.rankWithSimilarity(previous.db, rows.map(row => row.owner_atomic_unit_id))
      const ranks = await ranking.rank(next.db, rows.map(admitted))
      expect([...ranks]).toEqual([...oldRanks].map(([id, value]) => [id, value.rank]))
      expect([...ranks]).toEqual([['first', 1], ['second', 2]])
      expect(previous.queries).toHaveLength(2)
      expect(previous.queries[0].sql).toContain('LEFT JOIN public.atomic_unit AS unit')
      expect(previous.queries[1].sql).toContain('FROM public.atomic_unit_derivation_source AS derivation')
      expect(next.queries).toHaveLength(1)
      const query = next.queries[0]
      expect(query.sql).not.toMatch(/\b(?:FROM|JOIN) public\.(?:atomic_unit|atomic_unit_head|atomic_unit_derivation_source)\b/)
      expect(query.sql.slice(query.sql.lastIndexOf('ORDER BY distance ASC'))).not.toMatch(/\bLIMIT\b/)
      expect(query.sql).toContain('binding.owner_atomic_unit_id = ANY(')
      expect(query.sql).toContain('ORDER BY distance ASC, binding.owner_key ASC, chunk.id ASC')
      expect(query.sql).toContain('JOIN public.atomic_unit_representation_binding AS binding')
      expect(query.sql).toContain('JOIN public.object_ref AS lineage')
      expect(query.sql).toContain('lineage_source_visible')
      expect(query.sql).toContain('lineage_contact_ai_visible')
      expect(query.parameters).toContainEqual(['expired', 'contested', 'occurrence', 'stale-head', 'first', 'second'])
    } finally { await previous.db.destroy(); await next.db.destroy() }
  })

  it.each([
    ['changed binding source', { lineage_source_hash: 'bb' }],
    ['withdrawn binding source', { lineage_no_ai_usage: true }],
    ['deleted binding source', { lineage_deleted: true }],
    ['invisible connector binding source', { lineage_source_provider: 'uconnector', lineage_source_visible: false }],
    ['restricted contact binding source', { lineage_object_type: 'contact', lineage_contact_ai_visible: false }],
  ] as const)('still excludes a %s after reusing admitted source data', async (_name, changes) => {
    const row = representation('unit', 0.1), { db, provider, queries } = fixture([{ ...row, ...changes }])
    try {
      const ranking = await provider.prepareAtomicQuestionRanking({ tenantId, userId, question: 'Which tool?' })
      expect([...(await ranking.rank(db, [admitted(row)]))]).toEqual([])
      expect(queries).toHaveLength(1)
    } finally { await db.destroy() }
  })
})
