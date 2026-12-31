import { describe, expect, it, vi } from 'vitest'
import type { AssetExtractItem } from './types'
import {
  AssetExtractLane,
  getAssetExtractSourceCutoff,
  getAssetExtractTenantScope,
} from './assetExtractLane'

const lanes = vi.hoisted(() => ({ rows: [] as object[] }))
vi.mock('../../services/AssetService', () => ({ AssetService: class { discoverPendingTextExtractionJobs = async () => lanes.rows } }))
vi.mock('../../services/ChatUploadService', () => ({ ChatUploadService: class { expireAbandonedDrafts = async () => undefined } }))
vi.mock('../../services/prepared-work/PreparedAssetWorkBridgeService', () => ({ PreparedAssetWorkBridgeService: class {
  reconcilePolicyBlockedJobs = async () => 0
  ensureForSourceJob = async () => ({ envelope: { id: 'prepared' }, policyBlocked: false })
} }))

describe('asset extract tenant scope', () => {
  it('serves every authorized tenant when the queue and lane are enabled', () => {
    expect(getAssetExtractTenantScope()).toBeNull()
  })

  it('requires a valid source cutoff in Demo while preserving optional non-Demo cutoffs', () => {
    expect(() =>
      getAssetExtractSourceCutoff({ runtimeEnvironment: 'demo', cutoff: undefined })
    ).toThrow(/root-managed background processing cutoff/)
    expect(
      getAssetExtractSourceCutoff({
        runtimeEnvironment: 'demo',
        cutoff: '2026-09-29T08:20:00Z',
      })
    ).toEqual(new Date('2026-09-29T08:20:00Z'))
    expect(getAssetExtractSourceCutoff({ runtimeEnvironment: 'dev', cutoff: undefined })).toBe(
      undefined
    )
    expect(() =>
      getAssetExtractSourceCutoff({ runtimeEnvironment: 'demo', cutoff: 'not-a-date' })
    ).toThrow(/UTC ISO timestamp/)
  })

  it('dispatches each prepared retry under its lease-specific BullMQ id', async () => {
    const add = vi.fn(async () => undefined)
    const lane = new AssetExtractLane()
    const item: AssetExtractItem = {
      id: 'source-job-1',
      tenant_id: 'tenant-1',
      lane: 'asset.extract',
      asset_id: 'asset-1',
      asset_version_id: 'version-1',
      job_id: 'source-job-1',
      job_type: 'text_extract',
      priority: 60,
      prepared_job_id: 'prepared-job-1',
      prepared_work_lease_generation: 3,
    }

    await lane.dispatch([item], {
      db: {} as any,
      queue: { add } as any,
      worker_id: 'worker-1',
      batch_size: 5,
      lease_duration_seconds: 120,
    })

    expect(add).toHaveBeenCalledWith(
      'asset.extract:source-job-1',
      expect.objectContaining({
        item_id: 'source-job-1',
        prepared_work_lease_generation: 3,
      }),
      expect.objectContaining({
        jobId: 'asset.extract-source-job-1-lease-3',
        priority: 60,
      })
    )
  })

  it('puts a chat upload before the files a worker already fetched, and past the OCR share of a round', async () => {
    const row = (id: string, job_type: 'text_extract' | 'ocr', priority: number) => ({ id, tenant_id: 't', asset_id: 'a' + id, asset_version_id: 'v' + id, job_type, priority })
    lanes.rows = [row('photo1', 'ocr', 35), row('photo2', 'ocr', 35), row('mail', 'text_extract', 60), row('scan1', 'ocr', 70), row('scan2', 'ocr', 70)]
    const add = vi.fn(async () => undefined), lane = new AssetExtractLane()
    const options = { db: {} as any, queue: { add } as any, worker_id: 'w', batch_size: 5, lease_duration_seconds: 120 }
    const { items } = await lane.discover(options)
    expect(items.map(item => item.id)).toEqual(['photo1', 'photo2', 'mail', 'scan1'])
    await lane.dispatch(items.map(item => ({ ...item, prepared_work_lease_generation: 1 })), options)
    expect(add.mock.calls.map(call => (call as unknown as [string, object, { priority?: number }])[2].priority)).toEqual([undefined, undefined, 60, 70])
  })
})
