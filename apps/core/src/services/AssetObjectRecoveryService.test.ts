import { describe, expect, it } from 'vitest'
import {
  AssetObjectRecoveryService,
  DEFAULT_RECOVERY_LIMIT,
  MAX_RECOVERY_LIMIT,
  MIN_ASSET_STALE_RUNNING_MINUTES,
  NON_TEXT_ASSET_RECOVERY_JOB_TYPES,
  type AssetObjectRecoveryRepository,
  type AssetRecoveryQueryParams,
  type AssetRecoveryRow,
  type ObjectRecoveryQueryParams,
  type ObjectRecoveryRow,
} from './AssetObjectRecoveryService'

const tenantId = '11111111-1111-4111-8111-111111111111'
const now = new Date('2026-07-05T12:00:00.000Z')

function assetRow(
  overrides: Partial<AssetRecoveryRow> & Pick<AssetRecoveryRow, 'id' | 'job_type'>
): AssetRecoveryRow {
  const lockedAt = new Date('2026-07-05T10:30:00.000Z')
  return {
    tenant_id: tenantId,
    asset_id: '22222222-2222-4222-8222-222222222222',
    asset_version_id: '33333333-3333-4333-8333-333333333333',
    status: 'running',
    attempts: 1,
    max_attempts: 3,
    locked_at: lockedAt,
    locked_by: 'stale-worker',
    started_at: lockedAt,
    updated_at: lockedAt,
    recovery_status: 'failed',
    recovery_reason: 'stale_running_lock',
    ...overrides,
  }
}

function objectRow(overrides: Partial<ObjectRecoveryRow> & Pick<ObjectRecoveryRow, 'id'>) {
  const leaseUntil = new Date('2026-07-05T11:45:00.000Z')
  return {
    tenant_id: tenantId,
    workspace_id: null,
    object_ref_id: '44444444-4444-4444-8444-444444444444',
    object_type: 'asset',
    object_id: '22222222-2222-4222-8222-222222222222',
    recipe_key: 'deterministic.object_ref_v1',
    job_kind: 'incremental',
    status: 'running',
    attempt: 1,
    max_attempts: 3,
    run_after: new Date('2026-07-05T11:00:00.000Z'),
    lease_owner: 'stale-object-worker',
    lease_until: leaseUntil,
    started_at: new Date('2026-07-05T11:30:00.000Z'),
    updated_at: new Date('2026-07-05T11:30:00.000Z'),
    recovery_status: 'pending',
    recovery_reason: 'expired_running_lease',
    ...overrides,
  } satisfies ObjectRecoveryRow
}

function createRepository(rows?: {
  assetFind?: AssetRecoveryRow[]
  assetApply?: AssetRecoveryRow[]
  objectFind?: ObjectRecoveryRow[]
  objectApply?: ObjectRecoveryRow[]
}) {
  const calls = {
    assetFind: [] as AssetRecoveryQueryParams[],
    assetApply: [] as AssetRecoveryQueryParams[],
    objectFind: [] as ObjectRecoveryQueryParams[],
    objectApply: [] as ObjectRecoveryQueryParams[],
  }

  const repository: AssetObjectRecoveryRepository = {
    async findStaleAssetProcessingJobs(params) {
      calls.assetFind.push(params)
      return rows?.assetFind ?? []
    },
    async applyStaleAssetProcessingRecovery(params) {
      calls.assetApply.push(params)
      return rows?.assetApply ?? []
    },
    async findExpiredObjectEnrichmentJobs(params) {
      calls.objectFind.push(params)
      return rows?.objectFind ?? []
    },
    async applyExpiredObjectEnrichmentRecovery(params) {
      calls.objectApply.push(params)
      return rows?.objectApply ?? []
    },
  }

  return { repository, calls }
}

describe('AssetObjectRecoveryService', () => {
  it('rejects unbounded apply requests unless all tenants are explicit', async () => {
    const { repository, calls } = createRepository()
    const service = new AssetObjectRecoveryService(repository)

    const result = await service.applyStaleAssetProcessingJobs({ now })

    expect(result).toMatchObject({
      mode: 'dry_run',
      dry_run: true,
      tenant_id: null,
      tenant_scope: 'rejected_unbounded',
      candidate_count: 0,
      applied: 0,
      would_mutate: false,
      approval_required: true,
    })
    expect(result.warnings[0]).toContain('tenant_id is required')
    expect(result.warnings).toContain('Apply requires force=true; returned a dry-run instead.')
    expect(calls.assetFind).toHaveLength(0)
    expect(calls.assetApply).toHaveLength(0)
  })

  it('returns dry-run evidence instead of applying when force is missing', async () => {
    const { repository, calls } = createRepository({
      assetFind: [
        assetRow({
          id: '99999999-9999-4999-8999-999999999999',
          job_type: 'attachment_ingest',
        }),
      ],
    })
    const service = new AssetObjectRecoveryService(repository)

    const result = await service.applyStaleAssetProcessingJobs({
      tenantId,
      limit: 1,
      now,
    })

    expect(result).toMatchObject({
      mode: 'dry_run',
      dry_run: true,
      tenant_id: tenantId,
      candidate_count: 1,
      applied: 0,
      would_mutate: true,
      approval_required: true,
      evidence: {
        resource: 'asset_processing_jobs',
        candidate_count: 1,
        would_mutate: true,
      },
    })
    expect(result.warnings).toContain('Apply requires force=true; returned a dry-run instead.')
    expect(calls.assetFind).toHaveLength(1)
    expect(calls.assetApply).toHaveLength(0)
  })

  it('rejects invalid tenant ids before running recovery queries', async () => {
    const { repository, calls } = createRepository()
    const service = new AssetObjectRecoveryService(repository)

    const assetResult = await service.dryRunStaleAssetProcessingJobs({
      tenantId: 'not-a-uuid',
      now,
    })
    const objectResult = await service.applyExpiredObjectEnrichmentJobs({
      tenantId: 'not-a-uuid',
      now,
    })

    expect(assetResult).toMatchObject({
      tenant_id: 'not-a-uuid',
      tenant_scope: 'rejected_invalid_tenant',
      candidate_count: 0,
      would_mutate: false,
    })
    expect(objectResult).toMatchObject({
      tenant_id: 'not-a-uuid',
      tenant_scope: 'rejected_invalid_tenant',
      applied: 0,
      would_mutate: false,
    })
    expect(assetResult.warnings[0]).toContain('valid UUID')
    expect(objectResult.warnings[0]).toContain('valid UUID')
    expect(calls.assetFind).toHaveLength(0)
    expect(calls.assetApply).toHaveLength(0)
    expect(calls.objectFind).toHaveLength(0)
    expect(calls.objectApply).toHaveLength(0)
  })

  it('dry-runs only bounded non-text asset processing recovery with clamped limits', async () => {
    const { repository, calls } = createRepository({
      assetFind: [
        assetRow({
          id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
          job_type: 'attachment_ingest',
        }),
        assetRow({
          id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
          job_type: 'pdf_preview',
          attempts: 3,
          max_attempts: 3,
          locked_at: null,
          recovery_status: 'dead_letter',
          recovery_reason: 'missing_running_lock',
        }),
      ],
    })
    const service = new AssetObjectRecoveryService(repository)

    const result = await service.dryRunStaleAssetProcessingJobs({
      tenantId,
      limit: MAX_RECOVERY_LIMIT + 10,
      staleRunningMinutes: 1,
      now,
    })

    expect(result).toMatchObject({
      mode: 'dry_run',
      dry_run: true,
      tenant_id: tenantId,
      tenant_scope: 'single_tenant',
      limit: MAX_RECOVERY_LIMIT,
      stale_running_minutes: MIN_ASSET_STALE_RUNNING_MINUTES,
      candidate_count: 2,
      applied: 0,
      would_mutate: true,
      approval_required: true,
      retryable_jobs: 1,
      dead_letter_jobs: 1,
      evidence: {
        resource: 'asset_processing_jobs',
        candidate_count: 2,
        retryable_jobs: 1,
        dead_letter_jobs: 1,
      },
    })
    expect(result.job_types).toEqual(['attachment_ingest', 'image_transform', 'pdf_preview'])
    expect(result.job_types).not.toContain('text_extract')
    expect(result.job_types).not.toContain('ocr')
    expect(calls.assetFind).toHaveLength(1)
    expect(calls.assetFind[0]).toMatchObject({
      tenantId,
      limit: MAX_RECOVERY_LIMIT,
      now,
    })
    expect(calls.assetFind[0].cutoff.toISOString()).toBe(
      new Date(now.getTime() - MIN_ASSET_STALE_RUNNING_MINUTES * 60_000).toISOString()
    )
    expect(calls.assetApply).toHaveLength(0)
  })

  it('uses the asset apply path only when apply is requested', async () => {
    const { repository, calls } = createRepository({
      assetApply: [
        assetRow({
          id: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
          job_type: 'image_transform',
        }),
      ],
    })
    const service = new AssetObjectRecoveryService(repository)

    const result = await service.applyStaleAssetProcessingJobs({
      tenantId,
      limit: 2,
      staleRunningMinutes: 60,
      force: true,
      now,
    })

    expect(result).toMatchObject({
      mode: 'apply',
      dry_run: false,
      candidate_count: 1,
      applied: 1,
      would_mutate: false,
      approval_required: false,
      retryable_jobs: 1,
      dead_letter_jobs: 0,
    })
    expect(calls.assetFind).toHaveLength(0)
    expect(calls.assetApply).toHaveLength(1)
    expect(calls.assetApply[0]).toMatchObject({
      tenantId,
      limit: 2,
      now,
    })
  })

  it('dry-runs expired object enrichment recovery only when all-tenant scope is explicit', async () => {
    const { repository, calls } = createRepository({
      objectFind: [
        objectRow({ id: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd' }),
        objectRow({
          id: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee',
          attempt: 3,
          max_attempts: 3,
          recovery_status: 'failed',
        }),
      ],
    })
    const service = new AssetObjectRecoveryService(repository)

    const result = await service.dryRunExpiredObjectEnrichmentJobs({
      allowAllTenants: true,
      now,
    })

    expect(result).toMatchObject({
      mode: 'dry_run',
      dry_run: true,
      tenant_id: null,
      tenant_scope: 'all_tenants',
      limit: DEFAULT_RECOVERY_LIMIT,
      candidate_count: 2,
      applied: 0,
      would_mutate: true,
      approval_required: true,
      requeued_jobs: 1,
      failed_jobs: 1,
      evidence: {
        resource: 'object_enrichment_job',
        candidate_count: 2,
        requeued_jobs: 1,
        failed_jobs: 1,
      },
    })
    expect(calls.objectFind).toHaveLength(1)
    expect(calls.objectFind[0]).toMatchObject({
      tenantId: null,
      limit: DEFAULT_RECOVERY_LIMIT,
      now,
    })
    expect(calls.objectApply).toHaveLength(0)
  })

  it('applies expired object enrichment recovery with tenant and limit bounds', async () => {
    const { repository, calls } = createRepository({
      objectApply: [objectRow({ id: 'ffffffff-ffff-4fff-8fff-ffffffffffff' })],
    })
    const service = new AssetObjectRecoveryService(repository)

    const result = await service.applyExpiredObjectEnrichmentJobs({
      tenantId,
      limit: 0,
      force: true,
      now,
    })

    expect(result).toMatchObject({
      mode: 'apply',
      dry_run: false,
      tenant_id: tenantId,
      tenant_scope: 'single_tenant',
      limit: 1,
      candidate_count: 1,
      applied: 1,
      approval_required: false,
      requeued_jobs: 1,
      failed_jobs: 0,
    })
    expect(calls.objectFind).toHaveLength(0)
    expect(calls.objectApply).toHaveLength(1)
    expect(calls.objectApply[0]).toMatchObject({
      tenantId,
      limit: 1,
      now,
    })
  })

  it('keeps the asset recovery allow-list to the next-lane non-text job types', () => {
    expect(NON_TEXT_ASSET_RECOVERY_JOB_TYPES).toEqual([
      'attachment_ingest',
      'image_transform',
      'pdf_preview',
    ])
  })
})
