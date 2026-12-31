import type { FastifyReply, FastifyRequest } from 'fastify'
import Fastify from 'fastify'
import { Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler } from 'kysely'
import type { CompiledQuery, DatabaseConnection, Driver, QueryResult } from 'kysely'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import type { Database } from '../config/database'
import { KnowledgeJobService } from '../services/KnowledgeJobService'

const TENANT_ID = '10000000-0000-4000-8000-000000000001'
const USER_ID = '20000000-0000-4000-8000-000000000002'

const runtime = vi.hoisted(() => ({
  db: null as unknown,
  resolveEmbeddingRuntime: vi.fn(),
}))

vi.mock('../config/database', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getDatabase: () => runtime.db,
}))

vi.mock('../middleware/auth', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  requireAuth: async (request: FastifyRequest, _reply: FastifyReply) => {
    request.tenantId = TENANT_ID
    request.user = { id: USER_ID, email: 'test@example.invalid', tenant_id: TENANT_ID }
  },
}))

vi.mock('../middleware/settingsCapabilities', () => ({
  requireWorkspaceAiRuntimeManage: async () => undefined,
  workspaceCapabilityGranted: () => false,
}))

vi.mock('../services/KnowledgeEmbeddingService', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getKnowledgeEmbeddingService: () => ({
    resolveEmbeddingRuntime: runtime.resolveEmbeddingRuntime,
  }),
}))

import { knowledgeRoutes } from './knowledge'

class RecordingDriver implements Driver {
  readonly executed: CompiledQuery[] = []
  recordGroups: unknown[] = [
    {
      grouping_id: 3,
      record_type: null,
      primary_entity_type: null,
      total_records: '0',
      current_records: null,
      stale_current_records: null,
      fresh_current_records: null,
      invalidated_records: null,
      latest_generated_at: null,
    },
  ]
  jobCounts: Array<{ status: string; job_type: string; count: string }> = []
  originRows: Array<{
    id: string
    record_type: string
    primary_entity_id: string | null
    projection_origin: string | null
  }> = []
  async init(): Promise<void> {}
  async destroy(): Promise<void> {}
  async beginTransaction(): Promise<void> {}
  async commitTransaction(): Promise<void> {}
  async rollbackTransaction(): Promise<void> {}
  async releaseConnection(): Promise<void> {}
  async acquireConnection(): Promise<DatabaseConnection> {
    return {
      executeQuery: async <R>(query: CompiledQuery): Promise<QueryResult<R>> => {
        this.executed.push(query)
        let rows: unknown[] = []
        if (query.sql.includes("metadata_json ->> 'projection_origin'")) {
          const afterId = query.parameters.find(
            (value) => typeof value === 'string' && this.originRows.some((row) => row.id === value)
          )
          rows = this.originRows.filter((row) => !afterId || row.id > String(afterId)).slice(0, 51)
        } else if (query.sql.includes('group by grouping sets')) {
          rows = this.recordGroups
        } else if (query.sql.includes('ai_knowledge_job_archive')) {
          rows = this.jobCounts
        }
        return { rows: rows as R[], numAffectedRows: 0n }
      },
      // eslint-disable-next-line require-yield
      streamQuery: async function* () {
        throw new Error('not used')
      },
    }
  }
}

function fakeDb() {
  const driver = new RecordingDriver()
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

beforeEach(() => {
  vi.clearAllMocks()
  runtime.resolveEmbeddingRuntime.mockResolvedValue(null)
})

describe('GET /api/knowledge/overview mail scope', () => {
  it('filters every record-backed count, grouping, timestamp, and embedding count', async () => {
    const { db, driver } = fakeDb()
    runtime.db = db
    const app = Fastify()
    await app.register(knowledgeRoutes, { atomicUnitShadowObserver: null })
    const response = await app.inject({ method: 'GET', url: '/api/knowledge/overview' })
    await app.close()

    expect(response.statusCode).toBe(200)
    expect(response.json().overview.embedding_runtime.policy).toBe(
      'tenant_visible_records_with_contact_mail_aggregates_only'
    )
    const recordQueries = driver.executed.filter((query) =>
      query.sql.includes('ai_knowledge_record')
    )
    expect(response.json().overview).toMatchObject({
      total_records: 0,
      current_records: 0,
      stale_current_records: 0,
      fresh_current_records: 0,
      invalidated_records: 0,
      latest_generated_at: null,
      by_record_type: [],
      by_primary_entity_type: [],
    })
    expect(recordQueries).toHaveLength(2)
    for (const query of recordQueries) {
      expect(query.sql).toContain('from email_attachment ea')
      expect(query.parameters).toEqual(
        expect.arrayContaining([
          TENANT_ID,
          'email_summary',
          'thread_summary',
          'cohort_summary',
          'workstream_summary',
          'communication_cohort',
          'communication_workstream',
        ])
      )
    }
    const aggregateQuery = recordQueries.find((query) =>
      query.sql.includes('group by grouping sets')
    )
    expect(aggregateQuery?.sql).toContain('order by current_records desc')
    expect(aggregateQuery?.sql.match(/from email_attachment ea/g)).toHaveLength(1)
    const cutoffs = aggregateQuery?.parameters.filter((value) => value instanceof Date)
    expect(cutoffs).toHaveLength(2)
    expect(cutoffs?.[0]).toBe(cutoffs?.[1])

    const embeddingQuery = recordQueries.find((query) =>
      query.sql.includes('ai_knowledge_embedding')
    )
    expect(embeddingQuery?.sql).toContain(
      'inner join "ai_knowledge_record" as "record" on "record"."id" = "embedding"."knowledge_record_id"'
    )
  })

  it('summarizes all tenant knowledge jobs using the same private-audio filter as list and detail', async () => {
    const { db, driver } = fakeDb()
    runtime.db = db
    driver.jobCounts = [
      { status: 'pending', job_type: 'refresh_entity', count: '4' },
      { status: 'running', job_type: 'refresh_entity', count: '3' },
      { status: 'completed', job_type: 'refresh_entity', count: '210' },
      { status: 'completed', job_type: 'backfill_legacy', count: '15' },
      { status: 'failed', job_type: 'backfill_legacy', count: '2' },
      { status: 'cancelled', job_type: 'backfill_legacy', count: '1' },
    ]
    const app = Fastify()
    await app.register(knowledgeRoutes, { atomicUnitShadowObserver: null })
    const response = await app.inject({
      method: 'GET',
      url: '/api/knowledge/overview?tenant_id=30000000-0000-4000-8000-000000000003',
    })
    await app.close()

    expect(response.statusCode).toBe(200)
    expect(response.json().overview.jobs).toEqual({
      total: 235,
      pending: 4,
      running: 3,
      completed: 225,
      failed: 2,
      skipped: 0,
      refresh_entity: 217,
      backfill_legacy: 18,
    })
    const jobQueries = driver.executed.filter((query) => query.sql.includes('ai_knowledge_job'))
    expect(jobQueries).toHaveLength(1)
    const [overview] = jobQueries
    expect(overview.sql).toContain('from ai_knowledge_job')
    expect(overview.sql).toContain('union all')
    expect(overview.sql).toContain('from ai_knowledge_job_archive')
    expect(overview.sql).toContain('count(*)')
    expect(overview.sql).toContain('"tenant_id" = $1')
    expect(overview.sql).toContain('"job_type" not in ($2, $3)')
    expect(overview.sql).toContain('group by "status", "job_type"')
    expect(overview.sql).not.toContain('limit')
    expect(overview.parameters).toEqual([TENANT_ID, 'audio_presentation', 'audio_presentation_trace'])

    const jobId = '40000000-0000-4000-8000-000000000004'
    const service = new KnowledgeJobService()
    await service.listJobs(TENANT_ID)
    await service.getJobById(TENANT_ID, jobId)
    const [list, detail] = driver.executed.slice(-2)
    expect(list.sql).toContain('"job_type" not in ($2, $3)')
    expect(list.parameters).toEqual([TENANT_ID, 'audio_presentation', 'audio_presentation_trace', 25])
    expect(detail.sql).toContain('"job_type" not in ($3, $4)')
    expect(detail.parameters).toEqual([
      TENANT_ID,
      jobId,
      'audio_presentation',
      'audio_presentation_trace',
    ])
  })

  it('reports tenant-scoped writer stages and explicit unavailable states per entity family', async () => {
    const { db, driver } = fakeDb()
    runtime.db = db
    driver.recordGroups = [
      {
        grouping_id: 3,
        record_type: null,
        primary_entity_type: null,
        total_records: '5',
        current_records: '4',
        stale_current_records: '1',
        fresh_current_records: '3',
        invalidated_records: '1',
        latest_generated_at: new Date('2026-11-30T12:00:00Z'),
      },
      {
        grouping_id: 1,
        record_type: 'legacy_summary',
        primary_entity_type: null,
        total_records: '5',
        current_records: '4',
        stale_current_records: '1',
      },
      ...['contact', 'initiative', 'project', 'unscoped'].map((type) => ({
        grouping_id: 2,
        record_type: null,
        primary_entity_type: type,
        total_records: type === 'contact' ? '2' : '1',
        current_records: '1',
        stale_current_records: type === 'contact' ? '1' : '0',
      })),
    ]
    const getControl = vi.fn(async (tenantId: string, family: string) => {
      expect(tenantId).toBe(TENANT_ID)
      if (family === 'contact') {
        return {
          objectFamily: family,
          capabilityId: 'capability',
          capabilityVersion: '1',
          stage: 'writer_freeze' as const,
          decisionId: 'decision',
          decisionRevision: '1',
          controlVersion: 1,
        }
      }
      if (family === 'initiative') return null
      throw new Error('control read failed')
    })
    const app = Fastify()
    await app.register(knowledgeRoutes, {
      atomicUnitShadowObserver: null,
      atomicUnitProjectionWriterControlReader: { getControl },
    })
    const response = await app.inject({ method: 'GET', url: '/api/knowledge/overview' })
    await app.close()

    expect(response.statusCode).toBe(200)
    expect(response.json().overview).toMatchObject({
      total_records: 5,
      current_records: 4,
      stale_current_records: 1,
      fresh_current_records: 3,
      invalidated_records: 1,
      latest_generated_at: '2026-11-30T12:00:00.000Z',
      by_record_type: [
        { key: 'legacy_summary', total_records: 5, current_records: 4, stale_current_records: 1 },
      ],
    })
    expect(getControl).toHaveBeenCalledTimes(3)
    expect(response.json().overview.by_primary_entity_type).toEqual([
      expect.objectContaining({
        key: 'contact',
        total_records: 2,
        current_records: 1,
        stale_current_records: 1,
        writer_control: { state: 'available', stage: 'writer_freeze' },
      }),
      expect.objectContaining({
        key: 'initiative',
        writer_control: { state: 'unknown', reason: 'not_configured' },
      }),
      expect.objectContaining({
        key: 'project',
        writer_control: { state: 'error', code: 'WRITER_CONTROL_READ_FAILED' },
      }),
      expect.objectContaining({ key: 'unscoped', writer_control: { state: 'not_applicable' } }),
    ])
  })

  it('pages compact current origins with authenticated tenant and mailbox scope on every page', async () => {
    const { db, driver } = fakeDb()
    runtime.db = db
    driver.originRows = Array.from({ length: 51 }, (_, index) => ({
      id: `00000000-0000-4000-8000-${String(index + 1).padStart(12, '0')}`,
      record_type: 'contact_rollup',
      primary_entity_id: '40000000-0000-4000-8000-000000000004',
      projection_origin: index === 0 ? 'atomic_units' : null,
    }))
    const app = Fastify()
    await app.register(knowledgeRoutes, { atomicUnitShadowObserver: null })

    const first = await app.inject({
      method: 'GET',
      url: '/api/knowledge/overview?origin_family=contact&tenant_id=30000000-0000-4000-8000-000000000003',
    })
    expect(first.statusCode).toBe(200)
    const firstPage = first.json().record_origins
    expect(firstPage.records).toHaveLength(50)
    expect(firstPage.records[0]).toMatchObject({
      id: driver.originRows[0].id,
      record_type: 'contact_rollup',
      projection_origin: 'atomic_units',
    })
    expect(firstPage.records[1].projection_origin).toBeNull()
    expect(firstPage.next_cursor).toEqual(expect.any(String))
    const cursor = JSON.parse(Buffer.from(firstPage.next_cursor, 'base64url').toString('utf8'))
    expect(cursor).toEqual({
      tenant_id: TENANT_ID,
      family: 'contact',
      after_id: driver.originRows[49].id,
    })

    const originQuery = driver.executed[0]
    expect(originQuery.sql).toContain('from email_attachment ea')
    expect(originQuery.sql).toContain('"record"."tenant_id" =')
    expect(originQuery.sql).toContain("coalesce(record.primary_entity_type, 'unscoped') =")
    expect(originQuery.sql).toContain('"record"."is_current" =')
    expect(originQuery.sql).toContain('"record"."invalidated_at" is null')
    expect(originQuery.sql).toContain('order by "record"."id" asc')
    expect(originQuery.parameters).toEqual(
      expect.arrayContaining([
        TENANT_ID,
        'contact',
        'email_summary',
        'thread_summary',
        'cohort_summary',
        'workstream_summary',
        'communication_cohort',
        'communication_workstream',
      ])
    )
    expect(originQuery.parameters).not.toContain('30000000-0000-4000-8000-000000000003')

    const second = await app.inject({
      method: 'GET',
      url: `/api/knowledge/overview?origin_family=contact&origin_cursor=${encodeURIComponent(firstPage.next_cursor)}`,
    })
    expect(second.statusCode).toBe(200)
    expect(second.json().record_origins.records).toHaveLength(1)
    expect(second.json().record_origins.next_cursor).toBeNull()
    const secondQuery = driver.executed[1]
    expect(secondQuery.parameters).toContain(driver.originRows[49].id)
    expect(secondQuery.parameters).toContain(TENANT_ID)
    expect(secondQuery.sql).toContain('from email_attachment ea')

    driver.originRows = [
      {
        id: '00000000-0000-4000-8000-000000000052',
        record_type: 'unscoped_summary',
        primary_entity_id: null,
        projection_origin: null,
      },
    ]
    const unscoped = await app.inject({
      method: 'GET',
      url: '/api/knowledge/overview?origin_family=unscoped',
    })
    expect(unscoped.statusCode).toBe(200)
    expect(unscoped.json().record_origins.records[0]).toMatchObject({
      id: driver.originRows[0].id,
      primary_entity_id: null,
    })
    const unscopedQuery = driver.executed[2]
    expect(unscopedQuery.sql).toContain("coalesce(record.primary_entity_type, 'unscoped') =")
    expect(unscopedQuery.parameters).toContain('unscoped')

    const foreignCursor = Buffer.from(
      JSON.stringify({ ...cursor, tenant_id: '30000000-0000-4000-8000-000000000003' }),
      'utf8'
    ).toString('base64url')
    const denied = await app.inject({
      method: 'GET',
      url: `/api/knowledge/overview?origin_family=contact&origin_cursor=${foreignCursor}`,
    })
    expect(denied.statusCode).toBe(400)
    expect(denied.json().error_code).toBe('INVALID_KNOWLEDGE_ORIGIN_CURSOR')

    const foreignFamilyCursor = Buffer.from(
      JSON.stringify({ ...cursor, family: 'initiative' }),
      'utf8'
    ).toString('base64url')
    const wrongFamily = await app.inject({
      method: 'GET',
      url: `/api/knowledge/overview?origin_family=contact&origin_cursor=${foreignFamilyCursor}`,
    })
    expect(wrongFamily.statusCode).toBe(400)
    expect(wrongFamily.json().error_code).toBe('INVALID_KNOWLEDGE_ORIGIN_CURSOR')

    const malformed = await app.inject({
      method: 'GET',
      url: '/api/knowledge/overview?origin_family=contact&origin_cursor=not-a-valid-cursor',
    })
    expect(malformed.statusCode).toBe(400)
    expect(malformed.json().error_code).toBe('INVALID_KNOWLEDGE_ORIGIN_CURSOR')
    expect(driver.executed).toHaveLength(3)
    await app.close()
  })
})
