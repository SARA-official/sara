import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createRecordingKysely } from '../tests/recording-kysely'
import { KnowledgeRetrievalService } from './KnowledgeRetrievalService'

const { runtime } = vi.hoisted(() => ({ runtime: vi.fn() }))
vi.mock('./KnowledgeEmbeddingService', () => ({
  getKnowledgeEmbeddingService: () => ({ resolveEmbeddingRuntime: runtime,
    generateEmbeddingVector: async () => [0.1, 0.2, 0.3] }),
}))
vi.mock('./KnowledgeFragmentService', () => ({
  KnowledgeFragmentService: class { constructor() { throw new Error('LEGACY_FRAGMENT_READER_MUST_NOT_RUN') } },
}))

const tenant = '10000000-0000-4000-8000-000000000001'
const user = '20000000-0000-4000-8000-000000000002'
const candidate = { id: 'asset-digest', record_type: 'asset_digest', title: 'Ormavo private title',
  summary_short: 'private short text', summary_long: 'private attachment contents',
  status_text: null, language: null, importance_score: 0.5, lexical_score: 0.8,
  metadata_json: { private_annotation: 'private fixture metadata' } }

function fixture() {
  const f = createRecordingKysely(index => {
    const query = f.queries[index]!
    if (query.sql.includes('FROM public.integration_account ia')) return [{ id: 'active-mailbox' }]
    if (query.sql.includes('from ai_knowledge_record r') && query.sql.includes('ts_rank')) return [candidate]
    return []
  })
  return { ...f, service: new KnowledgeRetrievalService(f.db) }
}

beforeEach(() => { runtime.mockReset(); runtime.mockResolvedValue(null) })

describe('historical query document frequency', () => {
  function historicalFixture(terms: Array<{ lexeme: string; common: boolean }>, afterFrequency?: () => void) {
    const f = createRecordingKysely(index => {
      if (f.queries[index]!.sql.includes('search_term_lexemes AS MATERIALIZED')) {
        afterFrequency?.()
        return terms
      }
      return []
    })
    return { ...f, service: new KnowledgeRetrievalService(f.db) }
  }
  it('keeps rare terms, discloses omitted terms even with no results, and keeps source authorization unchanged', async () => {
    const f = historicalFixture([{ lexeme: 'cobalt', common: false }, { lexeme: 'orchid', common: false },
      { lexeme: 'frequent', common: true }])
    const result = await f.service.searchHistorical({ tenantId: tenant, userId: user, query: 'cobalt frequent orchid' })
    expect(result.termReduction).toEqual({ retained: ['cobalt', 'orchid'], omitted: ['frequent'] })
    expect(result.records).toEqual([])
    const frequency = f.queries.find(q => q.sql.includes('search_term_lexemes AS MATERIALIZED'))!
    expect(frequency.parameters).toContain(tenant)
    expect(frequency.sql).toContain('corpus.documents * 0.05')
    const search = f.queries.find(q => q.sql.includes('lexical_matches AS MATERIALIZED'))!
    expect(search.parameters).toContainEqual(['cobalt', 'orchid'])
    expect(search.sql).toContain('source_policies AS MATERIALIZED')
    expect(search.sql).toContain('page_disclosures AS MATERIALIZED')
    expect(result).not.toHaveProperty('document_frequencies')
  })
  it.each([
    [{ lexeme: 'common', common: true }, { lexeme: 'frequent', common: true }],
    [{ lexeme: 'cobalt', common: false }, { lexeme: 'orchid', common: false }],
    [],
  ])('retains the original query if every term or no term would be omitted', async (...terms) => {
    const f = historicalFixture(terms)
    const result = await f.service.searchHistorical({ tenantId: tenant, userId: user, query: 'original query' })
    expect(result).not.toHaveProperty('termReduction')
    expect(f.queries.find(q => q.sql.includes('lexical_matches AS MATERIALIZED'))!.parameters).toContain('original query')
  })
  it('does not change explicit subject searches or run frequency selection for them', async () => {
    const f = historicalFixture([{ lexeme: 'frequent', common: true }])
    await f.service.searchHistorical({ tenantId: tenant, userId: user, query: 'original query',
      subject: { entityType: 'contact', entityId: tenant } })
    expect(f.queries.some(q => q.sql.includes('search_term_lexemes AS MATERIALIZED'))).toBe(false)
    expect(f.queries.find(q => q.sql.includes('lexical_matches AS MATERIALIZED'))!.parameters).toContain('original query')
  })
  it('does not start the main search after cancellation during frequency selection', async () => {
    const controller = new AbortController()
    const f = historicalFixture([], () => controller.abort())
    await expect(f.service.searchHistorical({ tenantId: tenant, userId: user, query: 'original query',
      signal: controller.signal })).rejects.toThrow()
    expect(f.queries.some(q => q.sql.includes('lexical_matches AS MATERIALIZED'))).toBe(false)
  })
})

describe('personal semantic search asset authority', () => {
  it('uses document mailbox authority and source/privacy fences before ranking and keeps trace content-free', async () => {
    const { service, queries } = fixture()
    const result = await service.retrieve({ tenantId: tenant, userId: user, query: 'Ormavo', consumerType: 'semantic_search' })
    expect(result.results[0]?.summaryLong).toBe(candidate.summary_long)
    const lexical = queries.find(query => query.sql.includes('ts_rank'))!
    expect(lexical.sql).toContain("CASE WHEN r.record_type = 'asset_digest'")
    expect(lexical.sql).toContain('r.historical_search_vector @@ querytree(')
    expect(lexical.sql).toContain("querytree(websearch_to_tsquery('simple',")
    expect(lexical.sql).toContain(") = 'T'")
    expect(lexical.sql).toContain("to_tsvector('simple', coalesce(r.title, '')")
    expect(lexical.sql).toContain('personal_asset.no_ai_usage = FALSE')
    expect(lexical.sql).toContain('personal_asset.deleted_at IS NULL')
    expect(lexical.sql).toContain('policy.no_ai_usage = TRUE OR policy.deleted_at IS NOT NULL')
    expect(lexical.sql).toContain('public.email_attachment owned_attachment')
    expect(lexical.sql).toContain('public.integration_account readable_mailbox')
    expect(lexical.sql).toContain("evidence.source_entity_type IS DISTINCT FROM 'asset'")
    expect(lexical.sql).toContain('link.entity_id IS DISTINCT FROM r.primary_entity_id')
    expect(lexical.parameters).toContain(user)
    expect(lexical.sql.indexOf('personal_asset')).toBeLessThan(lexical.sql.indexOf('order by'))
    const trace = queries.find(query => query.sql.startsWith('insert into "ai_retrieval_trace"'))!
    const stored = JSON.stringify(trace.parameters)
    expect(stored).toContain('ranking_only')
    expect(stored).toContain('actor_user_id')
    expect(stored).not.toContain(candidate.title)
    expect(stored).not.toContain(candidate.summary_short)
    expect(stored).not.toContain(candidate.summary_long)
    expect(stored).not.toContain('private fixture metadata')
  })

  it.each([{ consumerType: 'chat', userId: user }, { consumerType: 'semantic_search', userId: null }] as const)(
    'retains tenant-wide denial for $consumerType / $userId', async context => {
      const { service, queries } = fixture()
      await service.retrieve({ tenantId: tenant, query: 'Ormavo', ...context })
      const lexical = queries.find(query => query.sql.includes('ts_rank'))!
      expect(lexical.sql).not.toContain('personal_asset')
      expect(lexical.sql).toContain('from email_attachment')
      expect(queries.some(query => query.sql.includes('FROM public.integration_account ia'))).toBe(false)
    }
  )

  it('measures each complete search stage and preserves the selected content', async () => {
    const { service } = fixture()
    const stageTimingsMs: Record<string, number> = {}
    const result = await service.retrieve({ tenantId: tenant, userId: user, query: 'Ormavo',
      consumerType: 'semantic_search', stageTimingsMs })
    expect(result.results.map(row => row.knowledgeRecordId)).toEqual([candidate.id])
    expect(Object.keys(stageTimingsMs)).toEqual(['mailbox', 'lexical', 'vector', 'trace'])
    expect(Object.values(stageTimingsMs).every(ms => Number.isFinite(ms) && ms >= 0)).toBe(true)
  })

  it('applies the same personal authority to vector candidates', async () => {
    runtime.mockResolvedValue({ provider: 'fixture-provider', model: 'fixture-model' })
    const { service, queries } = fixture()
    await service.retrieve({ tenantId: tenant, userId: user, query: 'Ormavo', consumerType: 'semantic_search' })
    const vector = queries.find(query => query.sql.includes('from ai_knowledge_embedding e'))!
    expect(vector.sql).toContain('personal_asset.no_ai_usage = FALSE')
    expect(vector.sql).toContain('public.integration_account readable_mailbox')
    expect(vector.sql).toContain('evidence.source_entity_id IS DISTINCT FROM r.primary_entity_id')
    expect(vector.sql.indexOf('personal_asset')).toBeLessThan(vector.sql.indexOf('order by'))
  })
})
