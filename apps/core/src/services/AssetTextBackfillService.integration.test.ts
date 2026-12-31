import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { Kysely, sql } from 'kysely'
import type { Database } from '../config/database'
import { cleanupTenant, createTestDb, ensureTenant, id } from '../tests/heartbeat/test-fixtures'
import {
  recoverStaleAssetTextExtractionJobs,
  runAssetTextBackfill,
} from './AssetTextBackfillService'

const tenantId = id()
const ownerId = id()
let db: Kysely<Database>

async function createPdfAsset(input: {
  assetId?: string
  versionId?: string
  filename: string
  textPlain?: string
  nativeAttempt?: boolean
  ocrAttempt?: boolean
}) {
  const assetId = input.assetId ?? id()
  const versionId = input.versionId ?? id()
  const now = new Date()

  await db
    .insertInto('assets')
    .values({
      id: assetId,
      tenant_id: tenantId,
      owner_id: ownerId,
      title: input.filename,
      description: null,
      original_filename: input.filename,
      mime: 'application/pdf',
      size_bytes: 128,
      read_only: false,
      no_ai_usage: false,
      current_version: 1,
      status: 'ready',
      created_at: now,
      updated_at: now,
    })
    .execute()

  await db
    .insertInto('asset_versions')
    .values({
      id: versionId,
      asset_id: assetId,
      version_number: 1,
      storage_bucket: 'assets',
      storage_path: `tests/${versionId}/${input.filename}`,
      filename: input.filename,
      mime: 'application/pdf',
      size_bytes: 128,
      checksum: null,
      metadata: {},
      status: 'ready',
      created_by: ownerId,
      created_at: now,
      updated_at: now,
    })
    .execute()

  if (input.textPlain !== undefined) {
    await db
      .insertInto('asset_text')
      .values({
        asset_version_id: versionId,
        text_plain: input.textPlain,
        text_source: 'pdf_native',
        confidence: input.textPlain.trim() ? 0.9 : null,
        created_at: now,
        updated_at: now,
      })
      .execute()
  }

  for (const source of [
    input.nativeAttempt ? 'pdf_native' : null,
    input.ocrAttempt ? 'ocr' : null,
  ] as const) {
    if (!source) continue
    await db
      .insertInto('asset_text_extraction_attempt')
      .values({
        tenant_id: tenantId,
        asset_id: assetId,
        asset_version_id: versionId,
        asset_processing_job_id: null,
        source,
        status: 'completed_empty',
        quality_state: 'completed_empty',
        char_count: 0,
        normalized_char_count: 0,
        page_count: 1,
        confidence: null,
        warnings_json: sql`${JSON.stringify(['extraction_completed_empty'])}::jsonb`,
        errors_json: sql`${JSON.stringify([])}::jsonb`,
        metadata: sql`${JSON.stringify({})}::jsonb`,
        started_at: now,
        finished_at: now,
        created_at: now,
      })
      .execute()
  }

  return { assetId, versionId }
}

describe('AssetTextBackfillService', () => {
  beforeAll(async () => {
    db = createTestDb()
    await ensureTenant(db, tenantId)
  })

  afterAll(async () => {
    await cleanupTenant(db, tenantId)
    await db.destroy()
  })

  it('dry-runs missing extraction attempts without requeueing terminal empty attempts', async () => {
    await createPdfAsset({
      filename: 'legacy-no-attempt.pdf',
      textPlain: '',
    })
    await createPdfAsset({
      filename: 'terminal-empty-attempt.pdf',
      textPlain: '',
      nativeAttempt: true,
      ocrAttempt: true,
    })

    const result = await runAssetTextBackfill(
      {
        tenantId,
        limit: 20,
        execute: false,
      },
      db
    )

    expect(result).toMatchObject({
      mode: 'dry_run',
      scanned: 2,
      registered: 2,
      native_jobs_created: 1,
      ocr_jobs_created: 1,
      stale_jobs_recovered: 0,
      stale_jobs_dead_lettered: 0,
    })
  })

  it('recovers stale running text/OCR jobs and dead-letters exhausted stale jobs', async () => {
    const retryAsset = await createPdfAsset({
      filename: 'stale-retry.pdf',
      textPlain: '',
    })
    const exhaustedAsset = await createPdfAsset({
      filename: 'stale-exhausted.pdf',
      textPlain: '',
    })
    const now = new Date('2026-05-04T12:00:00.000Z')
    const staleLockedAt = new Date(now.getTime() - 2 * 60 * 60_000)

    const retryJobId = id()
    const exhaustedJobId = id()
    await db
      .insertInto('asset_processing_jobs')
      .values([
        {
          id: retryJobId,
          tenant_id: tenantId,
          asset_id: retryAsset.assetId,
          asset_version_id: retryAsset.versionId,
          job_type: 'text_extract',
          status: 'running',
          priority: 60,
          attempts: 1,
          max_attempts: 3,
          not_before: staleLockedAt,
          locked_at: staleLockedAt,
          locked_by: 'test-stale-worker',
          started_at: staleLockedAt,
          finished_at: null,
          last_error: null,
          payload: { source: 'pdf_native' },
          created_at: staleLockedAt,
          updated_at: staleLockedAt,
        },
        {
          id: exhaustedJobId,
          tenant_id: tenantId,
          asset_id: exhaustedAsset.assetId,
          asset_version_id: exhaustedAsset.versionId,
          job_type: 'ocr',
          status: 'running',
          priority: 70,
          attempts: 3,
          max_attempts: 3,
          not_before: staleLockedAt,
          locked_at: staleLockedAt,
          locked_by: 'test-stale-worker',
          started_at: staleLockedAt,
          finished_at: null,
          last_error: null,
          payload: { languages: ['de', 'en'] },
          created_at: staleLockedAt,
          updated_at: staleLockedAt,
        },
      ])
      .execute()

    const recovery = await recoverStaleAssetTextExtractionJobs(db, {
      tenantId,
      now,
      staleRunningMinutes: 30,
    })

    expect(recovery).toEqual({ recovered: 1, dead_lettered: 1 })

    const jobs = await db
      .selectFrom('asset_processing_jobs')
      .select(['id', 'status', 'locked_at', 'locked_by', 'last_error'])
      .where('id', 'in', [retryJobId, exhaustedJobId])
      .orderBy('id')
      .execute()
    const byId = new Map(jobs.map((job) => [job.id, job]))

    expect(byId.get(retryJobId)).toMatchObject({
      status: 'failed',
      locked_at: null,
      locked_by: null,
    })
    expect(byId.get(exhaustedJobId)).toMatchObject({
      status: 'dead_letter',
      locked_at: null,
      locked_by: null,
    })
    expect(JSON.stringify(byId.get(retryJobId)?.last_error)).toContain('stale text extraction')
  })
})
