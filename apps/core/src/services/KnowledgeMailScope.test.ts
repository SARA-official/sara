import { Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler } from 'kysely'
import type { CompiledQuery, DatabaseConnection, Driver, QueryResult } from 'kysely'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import type { Database } from '../config/database'
import {
  CONTACT_MAIL_CONTENT_SCOPE_AGGREGATES_ONLY,
  CONTACT_MAIL_CONTENT_SCOPE_METADATA_KEY,
  isMailKnowledgeEntityType,
  tenantVisibleKnowledgeRecordSql,
} from './KnowledgeMailScope'
import { KnowledgeRecordService } from './KnowledgeRecordService'
import { KnowledgeEmbeddingBatchService } from './KnowledgeEmbeddingBatchService'
import { KnowledgeRetrievalService } from './KnowledgeRetrievalService'
import { StartService } from './StartService'
import * as AtomicUnitMemoryPromotionService from './atomic-units/AtomicUnitMemoryPromotionService'
import * as AtomicUnitProductionRuntime from './atomic-units/AtomicUnitProductionRuntime'

/**
 * Issue 1294: `ai_knowledge_record` is tenant-wide, so a record carrying mail content publishes one
 * user's mail to every member. Records generated before the fix still exist; these tests pin that
 * every tenant-wide reader applies the one read predicate, ANDed with (never replaced by) the
 * caller's own filters, and before ORDER BY/LIMIT.
 *
 * Only transport is faked: a real Kysely compiles the SQL, so the assertions are against the
 * statement Postgres would receive. The predicate's evaluation against the real schema is covered by
 * `KnowledgeMailScope.integration.test.ts`.
 */

const { embeddingService } = vi.hoisted(() => ({
  embeddingService: {
    resolveEmbeddingRuntime: vi.fn(),
    generateEmbeddingVector: vi.fn(),
  },
}))

vi.mock('./KnowledgeEmbeddingService', () => ({
  getKnowledgeEmbeddingService: () => embeddingService,
}))
vi.mock('./KnowledgeFragmentService', () => ({
  KnowledgeFragmentService: class KnowledgeFragmentServiceTestDouble {
    async vectorSearch() {
      return []
    }
  },
}))

const TENANT_ID = '10000000-0000-4000-8000-000000000001'
const USER_ID = '20000000-0000-4000-8000-000000000002'

class RecordingDriver implements Driver {
  readonly executed: CompiledQuery[] = []
  constructor(private readonly respond: (query: CompiledQuery) => unknown[] = () => []) {}

  async init(): Promise<void> {}
  async destroy(): Promise<void> {}
  async beginTransaction(): Promise<void> {}
  async commitTransaction(): Promise<void> {}
  async rollbackTransaction(): Promise<void> {}
  async releaseConnection(): Promise<void> {}

  async acquireConnection(): Promise<DatabaseConnection> {
    return {
      executeQuery: async <R>(compiledQuery: CompiledQuery): Promise<QueryResult<R>> => {
        this.executed.push(compiledQuery)
        const rows = compiledQuery.sql.includes('pg_current_snapshot()')
          ? ([{ as_of: new Date('2026-10-02T12:00:00.000Z'), snapshot: 'test-snapshot' }] as R[])
          : (this.respond(compiledQuery) as R[])
        return { rows, numAffectedRows: BigInt(rows.length) }
      },
      // eslint-disable-next-line require-yield
      streamQuery: async function* () {
        throw new Error('streamQuery is not used by the knowledge readers')
      },
    }
  }
}

function fakeDb(respond?: (query: CompiledQuery) => unknown[]) {
  const driver = new RecordingDriver(respond)
  const db = new Kysely<Database>({
    dialect: {
      createAdapter: () => new PostgresAdapter(),
      createDriver: () => driver,
      createIntrospector: (instance) => new PostgresIntrospector(instance),
      createQueryCompiler: () => new PostgresQueryCompiler(),
    },
  })
  return { db, driver }
}

/** Placeholder numbers depend on the position in the statement; compare the text without them. */
function normalized(text: string): string {
  return text.replace(/\$\d+/g, '$?')
}

/** The compiled predicate for `alias`, used to recognise it inside a larger statement. */
function predicateSql(alias: string): string {
  const { db } = fakeDb()
  const text = db
    .selectFrom('ai_knowledge_record as r')
    .select('r.id')
    .where(tenantVisibleKnowledgeRecordSql(alias, TENANT_ID))
    .compile().sql
  return normalized(text.slice(text.indexOf(' where ') + ' where '.length))
}

function positionOf(query: CompiledQuery, fragment: string): number {
  return normalized(query.sql).indexOf(fragment)
}

function expectPredicate(query: CompiledQuery, alias: string) {
  expect(normalized(query.sql)).toContain(predicateSql(alias))
  for (const value of [
    'email_summary',
    'thread_summary',
    'cohort_summary',
    'workstream_summary',
    'email_message',
    'email_thread',
    'communication_cohort',
    'communication_workstream',
    'contact_rollup',
    'contact_latest_status',
    CONTACT_MAIL_CONTENT_SCOPE_METADATA_KEY,
    CONTACT_MAIL_CONTENT_SCOPE_AGGREGATES_ONLY,
  ]) {
    expect(query.parameters).toContain(value)
  }
  // The mail-derived asset set is scoped to the reader's tenant.
  expect(query.parameters).toContain(TENANT_ID)
}

beforeEach(() => {
  embeddingService.resolveEmbeddingRuntime.mockReset()
  embeddingService.generateEmbeddingVector.mockReset()
})

describe('tenantVisibleKnowledgeRecordSql', () => {
  it('denies mail record types, mail entities, mail-derived assets and unmarked contact rollups', () => {
    const { db } = fakeDb()
    const compiled = db
      .selectFrom('ai_knowledge_record as r')
      .select('r.id')
      .where(tenantVisibleKnowledgeRecordSql('r', TENANT_ID))
      .compile()

    expect(compiled.sql).toContain('not coalesce((')
    expect(compiled.sql).toContain('"r"."record_type" in (')
    expect(compiled.sql).toContain('"r"."primary_entity_type" in (')
    expect(compiled.sql).toContain('from email_attachment ea')
    expect(compiled.sql).toContain('from asset_sources s')
    expect(compiled.sql).toContain('"r"."metadata_json" ->>')
    expect(compiled.parameters).toEqual(
      expect.arrayContaining(['email_message', 'email_thread', 'email_attachment'])
    )
    expectPredicate(compiled, 'r')
  })

  it('names exactly the mail-owned entity types', () => {
    expect(isMailKnowledgeEntityType('email_message')).toBe(true)
    expect(isMailKnowledgeEntityType('email_thread')).toBe(true)
    expect(isMailKnowledgeEntityType('communication_cohort')).toBe(true)
    expect(isMailKnowledgeEntityType('communication_workstream')).toBe(true)
    // Negative pole: ordinary workspace entities keep tenant semantics.
    for (const type of ['asset', 'contact', 'task', 'note', 'company', 'calendar_event']) {
      expect(isMailKnowledgeEntityType(type)).toBe(false)
    }
  })
})

describe('KnowledgeRecordService tenant-wide reads', () => {
  it('getById applies the predicate and answers a denied record as missing', async () => {
    const { db, driver } = fakeDb(() => [])
    const record = await new KnowledgeRecordService(db).getById(TENANT_ID, 'record-mail')

    expect(record).toBeUndefined()
    expect(driver.executed).toHaveLength(1)
    expectPredicate(driver.executed[0], 'r')
    expect(driver.executed[0].parameters).toContain('record-mail')
  })

  it('getCurrentByEntity applies the predicate before ordering', async () => {
    const { db, driver } = fakeDb(() => [])
    await new KnowledgeRecordService(db).getCurrentByEntity(TENANT_ID, 'contact', 'contact-1')

    const [query] = driver.executed
    expectPredicate(query, 'r')
    expect(positionOf(query, predicateSql('r'))).toBeLessThan(positionOf(query, 'order by'))
  })

  it('leaves the primary-record lookup used by generation unfiltered', async () => {
    // Negative pole: generation must still see the current record to supersede it.
    const { db, driver } = fakeDb(() => [])
    await new KnowledgeRecordService(db).getCurrentPrimaryRecord(
      TENANT_ID,
      'asset_digest',
      'asset',
      'asset-1'
    )
    expect(driver.executed[0].sql).not.toContain('email_attachment')
  })
})

describe('KnowledgeEmbeddingBatchService', () => {
  it('rechecks visibility before staging a requested record for provider egress', async () => {
    const { db, driver } = fakeDb((query) =>
      query.sql.includes('from "ai_knowledge_embedding_batch"')
        ? [{ id: 'batch-1', tenant_id: TENANT_ID, total_records: 1 }]
        : []
    )
    const result = await new KnowledgeEmbeddingBatchService({
      db,
      embeddingService: {} as never,
      batchAccounting: {} as never,
    }).appendKnowledgeRecordsToBatch({
      tenantId: TENANT_ID,
      batchId: 'batch-1',
      knowledgeRecordIds: ['record-mail'],
    })

    expect(result.eligible_records).toBe(0)
    const recordQuery = driver.executed.find((query) =>
      query.sql.includes('from "ai_knowledge_record" as "record"')
    )
    expect(recordQuery).toBeDefined()
    expectPredicate(recordQuery!, 'record')
  })
})

describe('KnowledgeRetrievalService', () => {
  function retrievalQueries(driver: RecordingDriver) {
    return driver.executed.filter((query) => query.sql.includes('from ai_knowledge_record r'))
  }

  it('filters the lexical query before its LIMIT, even when the caller asks for mail record types', async () => {
    const { db, driver } = fakeDb(() => [])
    await new KnowledgeRetrievalService(db).retrieve({
      tenantId: TENANT_ID,
      userId: null,
      query: 'invoice',
      recordTypes: ['email_summary', 'thread_summary', 'asset_digest'],
    })

    const [lexical] = retrievalQueries(driver)
    expect(lexical).toBeDefined()
    expectPredicate(lexical, 'r')
    expect(lexical.sql).toContain('and r.record_type in (')
    const predicateAt = positionOf(lexical, predicateSql('r'))
    expect(predicateAt).toBeGreaterThan(0)
    expect(predicateAt).toBeLessThan(positionOf(lexical, 'limit'))
    expect(predicateAt).toBeLessThan(positionOf(lexical, 'order by'))
  })

  it('filters the vector query before its LIMIT', async () => {
    embeddingService.resolveEmbeddingRuntime.mockResolvedValue({
      provider: 'provider',
      model: 'model',
    })
    embeddingService.generateEmbeddingVector.mockResolvedValue([0.1, 0.2, 0.3])
    const { db, driver } = fakeDb(() => [])
    await new KnowledgeRetrievalService(db).retrieve({
      tenantId: TENANT_ID,
      userId: USER_ID,
      query: 'invoice',
      recordTypes: ['thread_summary'],
      entityFilters: [{ entityType: 'email_thread', entityId: 'thread-1' }],
    })

    const vector = driver.executed.find((query) =>
      query.sql.includes('from ai_knowledge_embedding e')
    )
    expect(vector).toBeDefined()
    expectPredicate(vector!, 'r')
    expect(positionOf(vector!, predicateSql('r'))).toBeLessThan(positionOf(vector!, 'limit'))
  })

  it('returns what the filtered query returns and nothing the caller filter could re-add', async () => {
    const allowed = {
      id: 'record-note',
      record_type: 'note_summary',
      title: 'Workspace note',
      summary_short: 'short',
      summary_long: 'long',
      status_text: null,
      language: null,
      importance_score: 0.5,
      lexical_score: 0.9,
      metadata_json: {},
    }
    const { db } = fakeDb((query) =>
      query.sql.includes('from ai_knowledge_record r') && query.sql.includes('ts_rank')
        ? [allowed]
        : []
    )
    const result = await new KnowledgeRetrievalService(db).retrieve({
      tenantId: TENANT_ID,
      userId: null,
      query: 'note',
    })
    expect(result.results.map((row) => row.knowledgeRecordId)).toEqual(['record-note'])
  })
})

describe('StartService recent learnings', () => {
  it('applies the predicate to the tenant-wide feed before its LIMIT', async () => {
    const { db, driver } = fakeDb(() => [])
    const service = new StartService(db) as unknown as {
      loadRecentLearningsSection(input: { tenantId: string }): Promise<unknown>
    }
    await service.loadRecentLearningsSection({ tenantId: TENANT_ID })

    const [query] = driver.executed
    expectPredicate(query, 'record')
    expect(positionOf(query, predicateSql('record'))).toBeLessThan(positionOf(query, 'limit'))
  })

  it('reports explicit unavailable status and does not show legacy text after Atomic source denial', async () => {
    const record = {
      id: '30000000-0000-4000-8000-000000000003',
      record_type: 'learning',
      title: 'legacy title',
      summary_short: 'legacy summary',
      summary_long: null,
      status_text: null,
      generated_at: new Date('2026-10-02T12:00:00.000Z'),
      updated_at: null,
      importance_score: null,
      signal_strength: null,
      source_hash: 'b'.repeat(64),
    }
    const { db } = fakeDb((query) =>
      query.sql.includes('ai_knowledge_record') && query.sql.includes('generated_at')
        ? [record]
        : []
    )
    const selector = vi
      .spyOn(AtomicUnitMemoryPromotionService, 'selectAtomicUnitMemoryForConsumer')
      .mockResolvedValue({
        primary: 'unavailable',
        legacyKnowledgeRecordId: record.id,
        reason: 'source_authorization_or_lineage_unavailable',
      })
    try {
      const service = new StartService(db) as unknown as {
        loadRecentLearningsSection(input: { tenantId: string; userId: string }): Promise<{
          items: unknown[]
          source_status: Record<string, { status: string; reason: string | null }>
        }>
      }
      const result = await service.loadRecentLearningsSection({
        tenantId: TENANT_ID,
        userId: USER_ID,
      })
      expect(result.items).toEqual([])
      expect(result.source_status.feed).toMatchObject({
        status: 'unavailable',
        reason: expect.stringContaining('authorization or lineage'),
      })
      expect(selector).toHaveBeenCalledWith(
        expect.objectContaining({
          tenantId: TENANT_ID,
          legacyKnowledgeRecordId: record.id,
          capabilityId: 'start.recent_learnings',
          capabilityVersion: '1.0.0',
        })
      )
    } finally {
      selector.mockRestore()
    }
  })

  it('reads the selected Atomic Unit from the canonical continuation page', async () => {
    const record = {
      id: '30000000-0000-4000-8000-000000000004',
      record_type: 'learning',
      title: 'legacy title',
      summary_short: 'legacy summary',
      summary_long: null,
      status_text: null,
      generated_at: new Date('2026-10-02T12:00:00.000Z'),
      updated_at: null,
      importance_score: null,
      signal_strength: null,
      source_hash: 'b'.repeat(64),
    }
    const preparedCandidateId = '40000000-0000-4000-8000-000000000004'
    const objectRefId = '50000000-0000-4000-8000-000000000005'
    const atomicUnitId = '60000000-0000-4000-8000-000000000006'
    const { db } = fakeDb((query) => {
      if (query.sql.includes('ai_knowledge_record') && query.sql.includes('generated_at'))
        return [record]
      if (query.sql.includes('ai_knowledge_record') && query.sql.includes('source_hash')) {
        return [{ id: record.id, source_hash: record.source_hash }]
      }
      if (query.sql.includes('atomic_unit')) return [{ subject_object_ref_id: objectRefId }]
      if (query.sql.includes('object_ref')) {
        return [{ source_version: 1, source_hash: 'c'.repeat(64) }]
      }
      return []
    })
    const selector = vi
      .spyOn(AtomicUnitMemoryPromotionService, 'selectAtomicUnitMemoryForConsumer')
      .mockResolvedValue({
        primary: 'atomic',
        legacyKnowledgeRecordId: record.id,
        atomicUnitId,
        preparedMemoryCandidateId: preparedCandidateId,
        rolloutDecisionId: '70000000-0000-4000-8000-000000000007',
      })
    const link = vi
      .spyOn(
        AtomicUnitMemoryPromotionService.KyselyAtomicUnitMemoryPromotionLinkStore.prototype,
        'findByLegacyKnowledgeRecords'
      )
      .mockResolvedValue({
        linksByRecordId: new Map([
          [record.id, {
            atomicUnitId,
            sourceHash: record.source_hash,
          } as AtomicUnitMemoryPromotionService.AtomicUnitMemoryPromotionLink],
        ]),
        ambiguousRecordIds: new Set(),
      })
    const lineage = vi
      .spyOn(
        AtomicUnitMemoryPromotionService.KyselyAtomicUnitMemoryPromotionLinkStore.prototype,
        'validateAtomicLineage'
      )
      .mockResolvedValue(true)
    const readV2 = vi
      .fn()
      .mockResolvedValueOnce({
        status: 'partial',
        current: { units: [], contradictions: [] },
        continuation_ref: 'a'.repeat(64),
      })
      .mockResolvedValueOnce({
        status: 'partial',
        current: {
          units: [{ assertion: { unit_id: atomicUnitId, value: 'selected complete assertion' } }],
          contradictions: [],
        },
        continuation_ref: null,
      })
      .mockResolvedValueOnce({
        status: 'success',
        current: {
          units: [{ assertion: { unit_id: atomicUnitId, value: 'selected complete assertion' } }],
          contradictions: [],
        },
        continuation_ref: null,
      })
    const runtime = vi
      .spyOn(AtomicUnitProductionRuntime, 'getAtomicUnitProductionRuntime')
      .mockReturnValue({
        rollout: {
          getEffectiveRollout: vi.fn().mockResolvedValue({
            state: 'decision_applied',
            decision_id: '80000000-0000-4000-8000-000000000008',
            decision_revision: '1',
            scorecard_id: null,
            consumer_read_enabled: true,
            shadow_evaluation_enabled: true,
          }),
        },
        atomicContext: { read: vi.fn(), readV2 },
      } as unknown as ReturnType<typeof AtomicUnitProductionRuntime.getAtomicUnitProductionRuntime>)
    try {
      const service = new StartService(db) as unknown as {
        loadRecentLearningsSection(input: { tenantId: string; userId: string }): Promise<{
          items: Array<{ summary: string; metadata: Record<string, unknown> }>
          source_status: Record<string, { status: string; reason: string | null }>
        }>
      }
      const result = await service.loadRecentLearningsSection({
        tenantId: TENANT_ID,
        userId: USER_ID,
      })
      expect(readV2).toHaveBeenCalledTimes(3)
      expect(readV2.mock.calls[1]?.[0]).toMatchObject({
        tenant_id: TENANT_ID,
        user_id: USER_ID,
        object_ref_id: objectRefId,
        after: 'a'.repeat(64),
      })
      expect(result.items).toMatchObject([
        { summary: 'selected complete assertion', metadata: { atomic_unit_id: atomicUnitId } },
      ])
      expect(result.source_status.feed.status).toBe('ready')

      readV2
        .mockReset()
        .mockResolvedValueOnce({
          status: 'unknown',
          current: { units: [], contradictions: [] },
          continuation_ref: 'b'.repeat(64),
        })
        .mockResolvedValueOnce({
          status: 'success',
          current: {
            units: [{ assertion: { unit_id: atomicUnitId, value: 'unverified assertion' } }],
            contradictions: [],
          },
          continuation_ref: null,
        })
      const unknown = await service.loadRecentLearningsSection({
        tenantId: TENANT_ID,
        userId: USER_ID,
      })
      expect(unknown.items).toEqual([])
      expect(unknown.source_status.feed.status).toBe('unavailable')
      expect(readV2).toHaveBeenCalledTimes(2)
    } finally {
      runtime.mockRestore()
      selector.mockRestore()
      link.mockRestore()
      lineage.mockRestore()
    }
  })
})
