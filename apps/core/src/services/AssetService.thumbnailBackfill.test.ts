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

vi.mock('../config/env', async (importOriginal) => {
  const originalDatabaseUrl = process.env.DATABASE_URL
  process.env.DATABASE_URL ??= 'postgresql://unit:unit@127.0.0.1:1/unused'
  try {
    return { ...await importOriginal<typeof import('../config/env')>(), env: {} }
  } finally {
    if (originalDatabaseUrl === undefined) delete process.env.DATABASE_URL
    else process.env.DATABASE_URL = originalDatabaseUrl
  }
})

import { AssetService } from './AssetService'

const OWNER_TENANT = '00000000-0000-4000-8000-000000000001'
const OTHER_TENANT = '00000000-0000-4000-8000-000000000002'
const CUTOFF = new Date('2026-09-29T08:20:00.000Z')

function scriptedDb(activeCount = 0, withVersion = false) {
  const queries: CompiledQuery[] = []
  const driver = new DummyDriver()
  driver.acquireConnection = async () =>
    ({
      executeQuery: async (query: CompiledQuery) => {
        queries.push(query)
        if (query.sql.includes('count(*)::integer AS count')) {
          return { rows: [{ count: activeCount }] }
        }
        if (withVersion && query.sql.includes('from "asset_versions"')) {
          return { rows: [{ id: 'version-1', asset_id: 'asset-1' }] }
        }
        if (withVersion && query.sql.includes('from "asset_processing_jobs"')) {
          return { rows: [{ total: 1, active_jobs: 1, failed_jobs: 0 }] }
        }
        if (query.sql.includes('INSERT INTO asset_processing_jobs')) {
          const slots = Number(query.parameters.at(-1))
          return { rows: Array.from({ length: slots }, (_, index) => ({ id: `job-${index}` })) }
        }
        if (query.sql.includes('update "asset_processing_jobs"')) {
          return { rows: [{ id: 'job-1' }] }
        }
        return { rows: [] }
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

describe('AssetService optional image thumbnail backfill', () => {
  it('requires the exact owner tenant and a usable cutoff before querying', async () => {
    const { db, queries } = scriptedDb()
    const service = new AssetService(db)

    await expect(
      service.enqueueMissingImageThumbnailJobs({
        tenantId: OTHER_TENANT,
        sourceCutoff: CUTOFF,
        maxActive: 3,
      })
    ).rejects.toThrow(/Demo owner tenant/)
    await expect(
      service.enqueueMissingImageThumbnailJobs({
        tenantId: OWNER_TENANT,
        sourceCutoff: new Date('invalid'),
        maxActive: 3,
      })
    ).rejects.toThrow(/valid timestamp/)
    expect(queries).toHaveLength(0)
  })

  it('serializes enqueue, caps active work, and puts post-cutoff ready current images first', async () => {
    const { db, queries } = scriptedDb(2)
    const queued = await new AssetService(db).enqueueMissingImageThumbnailJobs({
      tenantId: OWNER_TENANT,
      sourceCutoff: CUTOFF,
      maxActive: 10,
    })

    expect(queued).toBe(1)
    expect(queries[0]?.sql).toContain('pg_advisory_xact_lock')
    expect(queries[1]?.sql).toContain("status IN ('pending', 'running', 'failed')")
    const insert = queries[2]!
    expect(insert.sql).toContain('av.version_number = a.current_version')
    expect(insert.sql).toContain("a.status = 'ready'")
    expect(insert.sql).toContain("av.status = 'ready'")
    expect(insert.sql).toContain('a.deleted_at IS NULL')
    expect(insert.sql).toContain('av.deleted_at IS NULL')
    expect(insert.sql).toContain("av.mime LIKE 'image/%'")
    expect(insert.sql).toContain("internal_version.metadata ->> 'schema'")
    expect(insert.sql).toContain('ORDER BY CASE WHEN av.created_at >')
    expect(insert.sql).toContain('av.created_at ASC, av.id ASC')
    expect(insert.sql).toContain('LIMIT $')
    expect(insert.parameters).toContain(OWNER_TENANT)
    expect(insert.parameters).toContain(CUTOFF)
    expect(insert.parameters.at(-1)).toBe(1)
    expect(insert.parameters).toContain('sharp_webp_resize')
    expect(insert.parameters).toContain(256 * 1024)
    expect(insert.parameters).toContain('thumbnail_backfill')
  })

  it('retries only completed old unsupported formats and blocks dead-letter or refreshed attempts', async () => {
    const { db, queries } = scriptedDb(0)
    await new AssetService(db).enqueueMissingImageThumbnailJobs({
      tenantId: OWNER_TENANT,
      sourceCutoff: CUTOFF,
      maxActive: 3,
    })
    const insert = queries[2]!

    expect(insert.sql).toContain("d.status = 'ready' AND d.mime = 'image/webp'")
    expect(insert.sql).toContain("d.status = 'skipped' AND d.metadata ->> 'mode' = 'skipped'")
    expect(insert.sql).toContain("old_thumb.metadata ->> 'reason' = 'unsupported_image_format'")
    expect(insert.sql).toContain('av.mime = ANY(')
    expect(insert.sql).toContain('AND NOT format_refresh.eligible')
    expect(insert.sql).toContain("j.status IN ('pending', 'running', 'failed')")
    expect(insert.sql).toContain("j.payload ->> 'source' =")
    expect(insert.sql).toMatch(
      /j\.status IN \('pending', 'running', 'failed'\)\s+OR \(j\.payload ->> 'source' = \$\d+\s+AND NOT \(format_refresh\.eligible\s+AND j\.status = 'completed'\s+AND j\.payload ->> 'format_refresh' IS DISTINCT FROM \$\d+\)\)/
    )
    expect(insert.parameters).toContainEqual([
      'image/svg+xml',
      'image/gif',
      'image/avif',
      'image/tiff',
    ])
    expect(
      insert.parameters.some(
        (parameter) => typeof parameter === 'string' && parameter.includes('"format_refresh":1')
      )
    ).toBe(true)
    expect(insert.sql).not.toContain('passthrough_copy')
    expect(insert.sql).not.toContain("j.status = 'dead_letter'")
    expect(insert.parameters.at(-1)).toBe(3)
  })

  it('returns null without scanning when tagged work fills the active limit', async () => {
    const { db, queries } = scriptedDb(3)
    await expect(
      new AssetService(db).enqueueMissingImageThumbnailJobs({
        tenantId: OWNER_TENANT,
        sourceCutoff: CUTOFF,
        maxActive: 3,
      })
    ).resolves.toBeNull()
    expect(queries).toHaveLength(2)
  })

  it('keeps source readiness untouched on tagged success and failure', async () => {
    const { db, queries } = scriptedDb()
    const service = new AssetService(db)
    const internals = service as any
    const process = vi.spyOn(internals, 'processImageThumbnailJob').mockResolvedValue(undefined)
    vi.spyOn(internals, 'markJobCompleted').mockResolvedValue(true)
    const finalize = vi.spyOn(internals, 'finalizeAssetVersionStatus').mockResolvedValue(undefined)
    const row = {
      id: 'job-1',
      tenant_id: OWNER_TENANT,
      asset_id: 'asset-1',
      asset_version_id: 'version-1',
      job_type: 'image_transform',
      payload: { source: 'thumbnail_backfill', variants: ['thumb_256'] },
      attempts: 1,
      max_attempts: 1,
    }

    await internals.executeProcessingJob(row)
    await internals.markProcessingJobFailure(row, new Error('storage unavailable'))
    expect(process).toHaveBeenCalledOnce()
    expect(finalize).not.toHaveBeenCalled()
    expect(queries.some((query) => query.sql.includes('update "asset_versions"'))).toBe(false)
    expect(queries.some((query) => query.sql.includes('update "assets"'))).toBe(false)

    await internals.executeProcessingJob({ ...row, payload: { variants: ['thumb_256'] } })
    expect(finalize).toHaveBeenCalledOnce()
  })

  it('keeps ordinary image jobs in readiness accounting when their source tag is absent', async () => {
    const { db, queries } = scriptedDb(0, true)
    await (new AssetService(db) as any).finalizeAssetVersionStatus('version-1')

    const stats = queries.find((query) => query.sql.includes('from "asset_processing_jobs"'))!
    expect(stats.sql).toContain("job_type <> 'image_transform'")
    expect(stats.sql).toContain("payload ->> 'source' IS DISTINCT FROM")
    expect(stats.parameters).toContain('thumbnail_backfill')
    expect(
      queries.filter(
        (query) =>
          query.sql.includes('update "asset_versions"') && query.parameters.includes('processing')
      )
    ).toHaveLength(1)
  })
})
