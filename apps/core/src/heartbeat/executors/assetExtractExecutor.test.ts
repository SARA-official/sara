import type { Job } from 'bullmq'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AssetExtractJobData } from './assetExtractExecutor'

const mocks = vi.hoisted(() => ({
  database: {},
  getDatabase: vi.fn(),
  ensureForSourceJob: vi.fn(),
  processClaimedJob: vi.fn(),
  releaseProcessingJobForPolicy: vi.fn(),
  complete: vi.fn(),
  fail: vi.fn(),
  extendLease: vi.fn(),
  assetServiceConstructor: vi.fn(),
  bridgeConstructor: vi.fn(),
}))

vi.mock('../../config/database', () => ({
  getDatabase: mocks.getDatabase,
}))

vi.mock('../../config/runtimeEnvironment', () => ({
  getCapturedRuntimeEnvironmentIfPresent: () => 'demo',
}))

vi.mock('../../services/AssetService', () => ({
  AssetService: class {
    constructor(database: unknown) {
      mocks.assetServiceConstructor(database)
    }

    processClaimedJob = mocks.processClaimedJob
    releaseProcessingJobForPolicy = mocks.releaseProcessingJobForPolicy
  },
}))

vi.mock('../../services/prepared-work/PreparedAssetWorkBridgeService', () => ({
  PreparedAssetWorkBridgeService: class {
    constructor(database: unknown) {
      mocks.bridgeConstructor(database)
    }

    ensureForSourceJob = mocks.ensureForSourceJob
    complete = mocks.complete
    fail = mocks.fail
    extendLease = mocks.extendLease
  },
}))

import { executeAssetExtract } from './assetExtractExecutor'

function job(): Job<AssetExtractJobData> {
  return {
    data: {
      tenant_id: '00000000-0000-4000-8000-000000000001',
      item_id: 'old-source-job',
      worker_id: 'demo-asset-extract',
    },
  } as Job<AssetExtractJobData>
}

describe('asset extract executor source cutoff', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.stubEnv('SARA_BACKGROUND_PROCESSING_CUTOFF_UTC', '')
    mocks.getDatabase.mockReturnValue(mocks.database)
    mocks.ensureForSourceJob.mockResolvedValue(null)
  })

  afterEach(() => {
    vi.unstubAllEnvs()
  })

  it('fails closed for Demo when the root-managed cutoff is missing', async () => {
    await expect(executeAssetExtract(job())).rejects.toThrow(
      /root-managed background processing cutoff/
    )

    expect(mocks.getDatabase).not.toHaveBeenCalled()
    expect(mocks.assetServiceConstructor).not.toHaveBeenCalled()
    expect(mocks.bridgeConstructor).not.toHaveBeenCalled()
  })

  it('skips a pre-cutoff source on the executor reread without invoking its processor', async () => {
    const cutoff = '2026-09-29T08:20:00Z'
    const cutoffDate = new Date(cutoff)
    vi.stubEnv('SARA_BACKGROUND_PROCESSING_CUTOFF_UTC', cutoff)
    mocks.ensureForSourceJob.mockImplementationOnce(async (input) => {
      expect(input.createdAfter).toEqual(cutoffDate)
      const sourceCreatedAt = new Date('2026-09-01T00:00:00.000Z')
      expect(sourceCreatedAt.getTime()).toBeLessThan(cutoffDate.getTime())
      return null
    })

    await expect(executeAssetExtract(job())).resolves.toMatchObject({
      success: true,
      item_id: 'old-source-job',
      status: 'skipped',
    })
    expect(mocks.ensureForSourceJob).toHaveBeenCalledOnce()
    expect(mocks.processClaimedJob).not.toHaveBeenCalled()
  })

  it('skips a queued source already cancelled by its owner', async () => {
    vi.stubEnv('SARA_BACKGROUND_PROCESSING_CUTOFF_UTC', '2026-09-29T08:20:00Z')
    mocks.ensureForSourceJob.mockResolvedValue({ cancelledByUser: true })

    await expect(executeAssetExtract(job())).resolves.toMatchObject({
      success: true,
      item_id: 'old-source-job',
      status: 'skipped',
    })
    expect(mocks.processClaimedJob).not.toHaveBeenCalled()
    expect(mocks.fail).not.toHaveBeenCalled()
  })

  it('treats cancellation at the persistence checkpoint as a successful skip', async () => {
    vi.stubEnv('SARA_BACKGROUND_PROCESSING_CUTOFF_UTC', '2026-09-29T08:20:00Z')
    mocks.ensureForSourceJob.mockResolvedValue({
      cancelledByUser: false,
      policyBlocked: false,
      envelope: { id: 'prepared-job' },
    })
    mocks.processClaimedJob.mockResolvedValue({
      status: 'cancelled',
      asset_id: 'asset-1',
      asset_version_id: 'version-1',
    })
    const queued = job()
    queued.data.prepared_job_id = 'prepared-job'
    queued.data.prepared_work_lease_generation = 3

    await expect(executeAssetExtract(queued)).resolves.toMatchObject({
      success: true,
      item_id: 'old-source-job',
      status: 'skipped',
      asset_id: 'asset-1',
      asset_version_id: 'version-1',
    })
    expect(mocks.complete).not.toHaveBeenCalled()
    expect(mocks.fail).not.toHaveBeenCalled()
  })
})
