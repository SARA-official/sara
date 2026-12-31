import {
  DummyDriver,
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
  type CompiledQuery,
} from 'kysely'
import { describe, expect, it, vi } from 'vitest'
import type { Database } from '../config/database'
import { AssetService } from './AssetService'

const OWNER_TENANT = '00000000-0000-4000-8000-000000000001'
const OTHER_TENANT = '00000000-0000-4000-8000-000000000002'

function scriptedDb(
  selectedTenantId: string,
  createdAt = new Date(0),
  jobType: 'attachment_ingest' | 'text_extract' | 'ocr' = 'attachment_ingest',
  sourceCutoff?: Date
) {
  const queries: CompiledQuery[] = []
  const driver = new DummyDriver()
  driver.acquireConnection = async () =>
    ({
      executeQuery: async (query: CompiledQuery) => {
        queries.push(query)
        if (/^select .* from "asset_processing_jobs"/is.test(query.sql)) {
          const pastSourceCutoff =
            sourceCutoff &&
            query.sql.includes('"created_at" >') &&
            createdAt.getTime() <= sourceCutoff.getTime()
          return {
            rows: pastSourceCutoff
              ? []
              : [
                  {
                    id: 'asset-job-1',
                    tenant_id: selectedTenantId,
                    asset_id: 'asset-1',
                    asset_version_id: 'version-1',
                    job_type: jobType,
                    status: 'pending',
                    attempts: 0,
                    max_attempts: 5,
                    not_before: new Date(0),
                    created_at: createdAt,
                    priority: 0,
                    locked_at: null,
                  },
                ],
          }
        }
        if (
          sourceCutoff &&
          /^update /i.test(query.sql) &&
          query.sql.includes('"created_at" >') &&
          createdAt.getTime() <= sourceCutoff.getTime()
        ) {
          return { rows: [] }
        }
        return { rows: [{ id: 'asset-job-1' }] }
      },
      // eslint-disable-next-line require-yield
      streamQuery: async function* () {
        throw new Error('streaming is not used here')
      },
    }) as never
  const db = new Kysely<Database>({
    dialect: {
      createAdapter: () => new PostgresAdapter(),
      createDriver: () => driver,
      createIntrospector: (instance) => new PostgresIntrospector(instance),
      createQueryCompiler: () => new PostgresQueryCompiler(),
    },
  })
  return { db, queries }
}

describe('AssetService.processPendingJobs tenant scope', () => {
  it('filters selection and claim by the same authorized tenant', async () => {
    const { db, queries } = scriptedDb(OWNER_TENANT)
    const service = new AssetService(db)
    vi.spyOn(service as any, 'executeProcessingJob').mockResolvedValue(undefined)

    await expect(
      service.processPendingJobs('dam-worker-test', 1, {
        tenantIds: [OWNER_TENANT],
        tenantScopeRequired: true,
      })
    ).resolves.toEqual({ processed: 1, failed: 0 })

    const selection = queries.find((query) => /^select /i.test(query.sql))
    const claim = queries.find((query) => /^update /i.test(query.sql))
    expect(selection?.sql).toContain('"tenant_id" in')
    expect(selection?.parameters).toContain(OWNER_TENANT)
    expect(claim?.sql).toContain('"tenant_id" =')
    expect(claim?.sql).toContain('"tenant_id" in')
    expect(claim?.parameters.filter((value) => value === OWNER_TENANT)).toHaveLength(2)
  })

  it('filters selection and claim to an explicit positive job-type allowlist', async () => {
    const { db, queries } = scriptedDb(OWNER_TENANT, new Date(), 'attachment_ingest')
    const service = new AssetService(db)
    vi.spyOn(service as any, 'executeProcessingJob').mockResolvedValue(undefined)

    await expect(
      service.processPendingJobs('dam-worker-test', 1, {
        tenantIds: [OWNER_TENANT],
        tenantScopeRequired: true,
        includeJobTypes: ['attachment_ingest'],
      })
    ).resolves.toEqual({ processed: 1, failed: 0 })

    const selection = queries.find((query) => /^select /i.test(query.sql))
    const claim = queries.find((query) => /^update /i.test(query.sql))
    expect(selection?.sql).toContain('"job_type" in')
    expect(selection?.parameters).toContain('attachment_ingest')
    expect(claim?.sql).toContain('"job_type" in')
    expect(claim?.parameters).toContain('attachment_ingest')
  })

  it('does not claim a row outside the positive job-type allowlist returned by a query adapter', async () => {
    const { db, queries } = scriptedDb(OWNER_TENANT, new Date(), 'text_extract')
    const service = new AssetService(db)
    const executeProcessingJob = vi.spyOn(service as any, 'executeProcessingJob')

    await expect(
      service.processPendingJobs('dam-worker-test', 1, {
        tenantIds: [OWNER_TENANT],
        tenantScopeRequired: true,
        includeJobTypes: ['attachment_ingest'],
      })
    ).resolves.toEqual({ processed: 0, failed: 0 })

    expect(queries).toHaveLength(1)
    expect(queries[0].sql).toContain('"job_type" in')
    expect(executeProcessingJob).not.toHaveBeenCalled()
  })

  it('fails closed before touching the database when a required scope is empty', async () => {
    const { db, queries } = scriptedDb(OWNER_TENANT)
    const service = new AssetService(db)

    await expect(
      service.processPendingJobs('dam-worker-test', 1, {
        tenantIds: [],
        tenantScopeRequired: true,
      })
    ).rejects.toThrow(/explicit non-empty tenant scope/)
    expect(queries).toHaveLength(0)
  })

  it('does not claim a row outside the authorized list even if selection returns it', async () => {
    const { db, queries } = scriptedDb(OTHER_TENANT)
    const service = new AssetService(db)

    await expect(
      service.processPendingJobs('dam-worker-test', 1, {
        tenantIds: [OWNER_TENANT],
        tenantScopeRequired: true,
      })
    ).resolves.toEqual({ processed: 0, failed: 0 })
    expect(queries).toHaveLength(1)
    expect(queries[0].sql).toContain('"tenant_id" in')
  })

  it('applies the source-time cutoff to both selection and claim', async () => {
    const cutoff = new Date('2026-09-29T08:20:00.000Z')
    const { db, queries } = scriptedDb(OWNER_TENANT, new Date('2026-10-01T00:00:00.000Z'))
    const service = new AssetService(db)
    vi.spyOn(service as any, 'executeProcessingJob').mockResolvedValue(undefined)

    await expect(
      service.processPendingJobs('dam-worker-test', 1, {
        tenantIds: [OWNER_TENANT],
        tenantScopeRequired: true,
        createdAfter: cutoff,
      })
    ).resolves.toEqual({ processed: 1, failed: 0 })

    const selection = queries.find((query) => /^select /i.test(query.sql))
    const claim = queries.find((query) => /^update /i.test(query.sql))
    expect(selection?.sql).toContain('"created_at" >')
    expect(selection?.parameters).toContain(cutoff)
    expect(claim?.sql).toContain('"created_at" >')
    expect(claim?.parameters).toContain(cutoff)
  })

  it('keeps a pre-cutoff source row parked even if a query adapter returns it', async () => {
    const { db, queries } = scriptedDb(OWNER_TENANT, new Date('2026-09-01T00:00:00.000Z'))
    const service = new AssetService(db)

    await expect(
      service.processPendingJobs('dam-worker-test', 1, {
        tenantIds: [OWNER_TENANT],
        tenantScopeRequired: true,
        createdAfter: new Date('2026-09-29T08:20:00.000Z'),
      })
    ).resolves.toEqual({ processed: 0, failed: 0 })
    expect(queries).toHaveLength(1)
    expect(queries[0].sql).toContain('"created_at" >')
  })

  it.each([
    { label: 'before', createdAt: new Date('2026-09-01T00:00:00.000Z'), expected: 0 },
    { label: 'after', createdAt: new Date('2026-10-01T00:00:00.000Z'), expected: 1 },
  ])(
    'discovers only $label-cutoff text extraction source jobs',
    async ({ createdAt, expected }) => {
      const cutoff = new Date('2026-09-29T08:20:00.000Z')
      const { db, queries } = scriptedDb(OWNER_TENANT, createdAt, 'text_extract', cutoff)
      const service = new AssetService(db)

      const rows = await service.discoverPendingTextExtractionJobs(10, {
        tenantIds: [OWNER_TENANT],
        createdAfter: cutoff,
      })

      expect(rows).toHaveLength(expected)
      const selection = queries.find((query) => /^select /i.test(query.sql))
      expect(selection?.sql).toContain('"job"."created_at" >')
      expect(selection?.parameters).toContain(cutoff)
    }
  )

  it('fences text extraction claims by the source-job cutoff', async () => {
    const cutoff = new Date('2026-09-29T08:20:00.000Z')
    const { db, queries } = scriptedDb(
      OWNER_TENANT,
      new Date('2026-09-01T00:00:00.000Z'),
      'text_extract',
      cutoff
    )
    const service = new AssetService(db)

    const claimResult = await service.claimProcessingJob({
      jobId: 'asset-job-1',
      tenantId: OWNER_TENANT,
      workerId: 'demo-asset-extract',
      createdAfter: cutoff,
    })

    const claim = queries.find((query) => /^update /i.test(query.sql))
    expect(claimResult.claimed).toBe(false)
    expect(claim?.sql).toContain('"created_at" >')
    expect(claim?.parameters).toContain(cutoff)
  })
})
