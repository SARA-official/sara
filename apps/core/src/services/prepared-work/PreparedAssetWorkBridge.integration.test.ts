import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { sql, type Kysely } from 'kysely'
import type { Database } from '../../config/database'
import { cleanupTenant, createTestDb, ensureTenant, id } from '../../tests/heartbeat/test-fixtures'
import { PreparedAssetWorkBridgeService } from './PreparedAssetWorkBridgeService'

describe('Prepared asset work bridge', () => {
  let db: Kysely<Database>
  let tenantId: string
  let ownerId: string

  beforeEach(async () => {
    db = createTestDb()
    tenantId = id()
    ownerId = id()
    await ensureTenant(db, tenantId)
  })

  afterEach(async () => {
    await cleanupTenant(db, tenantId)
    await db.destroy()
  })

  async function createSourceJob(
    input: {
      noAiUsage?: boolean
      checksum?: string | null
      objectRefSourceHash?: string
      jobType?: 'text_extract' | 'ocr'
      payload?: Record<string, unknown>
    } = {}
  ) {
    const assetId = id()
    const assetVersionId = id()
    const jobId = id()
    const now = new Date()

    await db
      .insertInto('assets')
      .values({
        id: assetId,
        tenant_id: tenantId,
        owner_id: ownerId,
        title: 'Prepared asset work fixture',
        description: null,
        original_filename: 'fixture.pdf',
        mime: 'application/pdf',
        size_bytes: 128,
        read_only: false,
        no_ai_usage: input.noAiUsage ?? false,
        current_version: 1,
        status: 'ready',
        created_at: now,
        updated_at: now,
      })
      .execute()
    await db
      .insertInto('asset_versions')
      .values({
        id: assetVersionId,
        asset_id: assetId,
        version_number: 1,
        storage_bucket: 'assets',
        storage_path: `tests/${assetVersionId}/fixture.pdf`,
        filename: 'fixture.pdf',
        mime: 'application/pdf',
        size_bytes: 128,
        checksum: input.checksum ?? 'asset-checksum',
        metadata: {},
        status: 'ready',
        created_by: ownerId,
        created_at: now,
        updated_at: now,
      })
      .execute()
    if (input.objectRefSourceHash) {
      await db
        .insertInto('object_ref')
        .values({
          tenant_id: tenantId,
          object_type: 'asset',
          object_id: assetId,
          source_hash: input.objectRefSourceHash,
          no_ai_usage: input.noAiUsage ?? false,
        })
        .execute()
    }
    await db
      .insertInto('asset_processing_jobs')
      .values({
        id: jobId,
        tenant_id: tenantId,
        asset_id: assetId,
        asset_version_id: assetVersionId,
        prepared_job_id: null,
        job_type: input.jobType ?? 'text_extract',
        status: 'pending',
        priority: 60,
        attempts: 0,
        max_attempts: 3,
        not_before: now,
        locked_at: null,
        locked_by: null,
        started_at: null,
        finished_at: null,
        last_error: null,
        payload: input.payload ?? { source: 'pdf_native' },
        created_at: now,
        updated_at: now,
      })
      .execute()

    return { assetId, assetVersionId, jobId }
  }

  it('links a canonical text extraction job to a versioned, fenced prepared-work row', async () => {
    const { jobId } = await createSourceJob()
    const bridge = new PreparedAssetWorkBridgeService(db)

    const ensured = await bridge.ensureForSourceJob({
      tenantId,
      assetProcessingJobId: jobId,
    })
    expect(ensured).toBeTruthy()
    expect(ensured).toMatchObject({ policyBlocked: false })

    const source = await db
      .selectFrom('asset_processing_jobs')
      .select(['prepared_job_id'])
      .where('id', '=', jobId)
      .executeTakeFirstOrThrow()
    const prepared = await db
      .selectFrom('prepared_job')
      .selectAll()
      .where('id', '=', source.prepared_job_id!)
      .executeTakeFirstOrThrow()

    expect(prepared).toMatchObject({
      source_job_table: 'asset_processing_jobs',
      source_job_id: jobId,
      lane: 'prepared.asset_extract',
      source_hash: 'asset-checksum',
      job_version: 'asset-extract:text_extract@1',
      priority_class: 'p2',
    })

    const claim = await bridge.claim({
      tenantId,
      assetProcessingJobId: jobId,
      workerId: 'prepared-asset-test-worker',
      leaseSeconds: 60,
    })
    expect(claim).toMatchObject({ claimed: true, reason: 'claimed' })
    expect(claim.envelope?.leaseGeneration).toBe(1)

    const extended = await bridge.extendLease({
      tenantId,
      assetProcessingJobId: jobId,
      preparedJobId: claim.preparedJobId,
      workerId: 'prepared-asset-test-worker',
      leaseGeneration: claim.envelope!.leaseGeneration,
      leaseSeconds: 120,
    })
    expect(extended).toBeInstanceOf(Date)
  })

  it('converges duplicate claims on one prepared lease generation', async () => {
    const { jobId } = await createSourceJob()
    const bridge = new PreparedAssetWorkBridgeService(db)

    const first = await bridge.claim({
      tenantId,
      assetProcessingJobId: jobId,
      workerId: 'prepared-asset-worker-a',
      leaseSeconds: 60,
    })
    const duplicate = await bridge.claim({
      tenantId,
      assetProcessingJobId: jobId,
      workerId: 'prepared-asset-worker-b',
      leaseSeconds: 60,
    })

    expect(first).toMatchObject({ claimed: true, reason: 'claimed' })
    expect(duplicate).toMatchObject({ claimed: false, reason: 'prepared_leased' })
    expect(first.envelope?.leaseGeneration).toBe(1)
  })

  it('reuses exact output after claim instead of executing a duplicate source job', async () => {
    const { assetId, assetVersionId, jobId } = await createSourceJob()
    const now = new Date()
    const text = 'Reusable native text '.repeat(10)
    await db
      .insertInto('asset_text')
      .values({
        asset_version_id: assetVersionId,
        text_plain: text,
        text_search: text,
        text_source: 'pdf_native',
        confidence: 1,
        char_count: text.length,
        content_hash: 'reusable-content-hash',
        coverage_status: 'complete_for_request',
        extraction_version: 'asset_text.v1',
        metadata_json: {},
        created_at: now,
        updated_at: now,
      })
      .execute()
    await db
      .insertInto('asset_text_extraction_attempt')
      .values({
        tenant_id: tenantId,
        asset_id: assetId,
        asset_version_id: assetVersionId,
        asset_processing_job_id: null,
        source: 'pdf_native',
        status: 'completed',
        quality_state: 'usable',
        char_count: text.length,
        normalized_char_count: text.length,
        page_count: 1,
        confidence: 1,
        warnings_json: sql`${JSON.stringify([])}::jsonb`,
        errors_json: sql`${JSON.stringify([])}::jsonb`,
        metadata: sql`${JSON.stringify({
          readiness_algorithm_version: 'asset_text.v1',
        })}::jsonb`,
        started_at: now,
        finished_at: now,
      })
      .execute()

    const claim = await new PreparedAssetWorkBridgeService(db).claim({
      tenantId,
      assetProcessingJobId: jobId,
      workerId: 'prepared-asset-reuse-worker',
      leaseSeconds: 60,
    })

    expect(claim).toMatchObject({ claimed: false, reason: 'source_completed' })
    expect(
      await db
        .selectFrom('asset_processing_jobs')
        .select(['status', 'payload'])
        .where('id', '=', jobId)
        .executeTakeFirstOrThrow()
    ).toMatchObject({
      status: 'completed',
      payload: { readiness_reused: true },
    })
  })

  it('rejects an old writer after a newer lease generation takes ownership', async () => {
    const { jobId } = await createSourceJob()
    const bridge = new PreparedAssetWorkBridgeService(db)
    const first = await bridge.claim({
      tenantId,
      assetProcessingJobId: jobId,
      workerId: 'prepared-asset-stale-worker',
      leaseSeconds: 60,
    })
    await db
      .updateTable('prepared_job')
      .set({
        lease_owner: 'prepared-asset-new-worker',
        lease_generation: '2',
        lease_until: new Date(Date.now() + 60_000),
      })
      .where('id', '=', first.preparedJobId)
      .execute()

    await expect(
      bridge.assertActiveLease({
        tenantId,
        preparedJobId: first.preparedJobId,
        workerId: 'prepared-asset-stale-worker',
        leaseGeneration: 1,
      })
    ).rejects.toThrow('lease is no longer active')
  })

  it('records a reversible policy skip for no_ai_usage instead of extracting content', async () => {
    const { assetId, jobId } = await createSourceJob({ noAiUsage: true })
    const bridge = new PreparedAssetWorkBridgeService(db)

    const blocked = await bridge.ensureForSourceJob({ tenantId, assetProcessingJobId: jobId })
    expect(blocked).toMatchObject({ policyBlocked: true })

    const blockedPrepared = await db
      .selectFrom('prepared_job')
      .select(['status', 'error_json'])
      .where('id', '=', blocked!.envelope.id)
      .executeTakeFirstOrThrow()
    expect(blockedPrepared.status).toBe('skipped')
    expect(blockedPrepared.error_json).toMatchObject({ reason: 'blocked_by_policy:no_ai_usage' })

    await db.updateTable('assets').set({ no_ai_usage: false }).where('id', '=', assetId).execute()
    const reactivated = await bridge.ensureForSourceJob({ tenantId, assetProcessingJobId: jobId })
    expect(reactivated).toMatchObject({ policyBlocked: false })
    const prepared = await db
      .selectFrom('prepared_job')
      .select(['status'])
      .where('id', '=', reactivated!.envelope.id)
      .executeTakeFirstOrThrow()
    expect(prepared.status).toBe('pending')
  })

  it('separates canonical object freshness from the asset-canonical runtimexecution fingerprint', async () => {
    const { assetId, assetVersionId, jobId } = await createSourceJob({
      checksum: 'asset-version-checksum',
      objectRefSourceHash: 'canonical-object-source-hash',
    })
    const bridge = new PreparedAssetWorkBridgeService(db)

    const ensured = await bridge.ensureForSourceJob({
      tenantId,
      assetProcessingJobId: jobId,
    })
    const prepared = await db
      .selectFrom('prepared_job')
      .select(['source_hash', 'metrics_json'])
      .where('id', '=', ensured!.envelope.id)
      .executeTakeFirstOrThrow()

    expect(prepared.source_hash).toBe('canonical-object-source-hash')
    expect(prepared.metrics_json).toMatchObject({
      asset_version_source_hash: 'asset-version-checksum',
    })

    await db
      .insertInto('asset_text_extraction_attempt')
      .values({
        tenant_id: tenantId,
        asset_id: assetId,
        asset_version_id: assetVersionId,
        asset_processing_job_id: jobId,
        source: 'pdf_native',
        status: 'completed',
        quality_state: 'usable',
        char_count: 128,
        normalized_char_count: 120,
        page_count: 1,
        confidence: 1,
        warnings_json: sql`${JSON.stringify([])}::jsonb`,
        errors_json: sql`${JSON.stringify([])}::jsonb`,
        metadata: sql`${JSON.stringify({})}::jsonb`,
        started_at: new Date(),
        finished_at: new Date(),
      } as any)
      .execute()
    await db
      .updateTable('asset_processing_jobs')
      .set({ status: 'completed', finished_at: new Date() })
      .where('id', '=', jobId)
      .execute()

    expect(
      await bridge.claim({
        tenantId,
        assetProcessingJobId: jobId,
        workerId: 'asset-fingerprint-worker',
        leaseSeconds: 60,
      })
    ).toMatchObject({ claimed: false, reason: 'source_completed' })
    expect(
      await db
        .selectFrom('prepared_object_requirement')
        .select(['state', 'readiness_status'])
        .where('id', '=', ensured!.envelope.requirementId!)
        .executeTakeFirstOrThrow()
    ).toEqual({ state: 'satisfied', readiness_status: 'ready' })
  })

  it('reconciles a source job completed by another worker without leaving a leased ledger row', async () => {
    const { jobId } = await createSourceJob()
    const bridge = new PreparedAssetWorkBridgeService(db)
    const ensured = await bridge.ensureForSourceJob({ tenantId, assetProcessingJobId: jobId })
    await db
      .updateTable('asset_processing_jobs')
      .set({ status: 'completed', finished_at: new Date() })
      .where('id', '=', jobId)
      .execute()

    const claim = await bridge.claim({
      tenantId,
      assetProcessingJobId: jobId,
      workerId: 'prepared-asset-test-worker',
      leaseSeconds: 60,
    })

    expect(claim).toMatchObject({ claimed: false, reason: 'source_completed' })
    const prepared = await db
      .selectFrom('prepared_job')
      .select(['status', 'lease_owner', 'lease_until'])
      .where('id', '=', ensured!.envelope.id)
      .executeTakeFirstOrThrow()
    expect(prepared).toMatchObject({ status: 'completed', lease_owner: null, lease_until: null })
  })
})
