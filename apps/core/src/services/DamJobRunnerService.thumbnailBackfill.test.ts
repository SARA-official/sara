import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  enqueue: vi.fn(),
  process: vi.fn(),
  runtime: vi.fn(),
  identity: vi.fn(),
  devPreviewOptIn: vi.fn(),
  resolveTenantScope: vi.fn(),
  getRuntimeSettings: vi.fn(),
}))

vi.mock('./AssetService', () => ({
  assetService: {
    enqueueMissingImageThumbnailJobs: mocks.enqueue,
    processPendingJobs: mocks.process,
  },
}))
vi.mock('./DatabaseTenantContext', () => ({
  runWithDatabaseTenantContext: (_context: unknown, fn: () => Promise<unknown>) => fn(),
}))
vi.mock('../config/runtimeEnvironment', () => ({
  getCapturedRuntimeEnvironment: mocks.runtime,
  getCapturedRootManagedRuntimeIdentity: mocks.identity,
}))
vi.mock('../config/env-loader', () => ({
  DEMO_ASSET_PROCESSING_TENANT_ID: '00000000-0000-4000-8000-000000000001',
  DEV_PREVIEW_DAM_PROCESSING_CUTOFF_UTC: '2026-09-29T08:20:00Z',
  isDevPreviewDamRunnerOptIn: mocks.devPreviewOptIn,
  resolveAssetProcessingTenantScope: mocks.resolveTenantScope,
}))
vi.mock('./PlatformRuntimeSettingsService', () => ({
  applyWorkerRuntimeEffectiveEnv: vi.fn(),
  platformRuntimeSettingsService: { getWorkerRuntimeSettings: mocks.getRuntimeSettings },
}))

import { DamJobRunnerService } from './DamJobRunnerService'

const OWNER_TENANT = '00000000-0000-4000-8000-000000000001'
const OTHER_TENANT = '00000000-0000-4000-8000-000000000002'
const CUTOFF = new Date('2026-09-29T08:20:00.000Z')
const CUTOFF_ENV = '2026-09-29T08:20:00Z'

beforeEach(() => {
  mocks.enqueue.mockReset().mockResolvedValue(1)
  mocks.process.mockReset().mockResolvedValue({ processed: 1, failed: 0 })
  mocks.runtime.mockReset().mockReturnValue('demo')
  mocks.identity.mockReset().mockReturnValue({
    runtimeEnvironment: 'dev',
    processName: 'sara-core-dev-preview',
  })
  mocks.devPreviewOptIn.mockReset().mockReturnValue(false)
  mocks.resolveTenantScope.mockReset().mockReturnValue(null)
  mocks.getRuntimeSettings.mockReset().mockResolvedValue({
    effective_env: {},
    effective_settings: {
      DAM_JOB_RUNNER_ENABLED: false,
      DAM_JOB_RUNNER_INTERVAL_MS: 30_000,
      DAM_JOB_RUNNER_BATCH_SIZE: 3,
    },
  })
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
})

describe('DamJobRunnerService thumbnail backfill hook', () => {
  it('queues within the governed owner scope before the existing claim cycle', async () => {
    const runner = new DamJobRunnerService() as any
    await runner.runCycle(3, [OWNER_TENANT], CUTOFF)

    expect(mocks.enqueue).toHaveBeenCalledWith({
      tenantId: OWNER_TENANT,
      sourceCutoff: CUTOFF,
      maxActive: 3,
    })
    expect(mocks.process).toHaveBeenCalledWith(expect.stringMatching(/^dam-worker-/), 3, {
      excludeJobTypes: ['text_extract', 'ocr'],
      tenantIds: [OWNER_TENANT],
      tenantScopeRequired: true,
      createdAfter: CUTOFF,
    })
    expect(mocks.enqueue.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.process.mock.invocationCallOrder[0]!
    )
  })

  it('waits six hours after an empty backfill scan and processes pending jobs each cycle', async () => {
    vi.useFakeTimers()
    mocks.enqueue.mockResolvedValue(0)
    const runner = new DamJobRunnerService() as any
    await runner.runCycle(3, [OWNER_TENANT], CUTOFF)
    expect(mocks.enqueue).toHaveBeenCalledOnce()

    vi.advanceTimersByTime(6 * 60 * 60 * 1_000 - 1)
    await runner.runCycle(3, [OWNER_TENANT], CUTOFF)
    expect(mocks.enqueue).toHaveBeenCalledOnce()
    expect(mocks.process).toHaveBeenCalledTimes(2)

    vi.advanceTimersByTime(1)
    await runner.runCycle(3, [OWNER_TENANT], CUTOFF)
    expect(mocks.enqueue).toHaveBeenCalledTimes(2)
    expect(mocks.process).toHaveBeenCalledTimes(3)
  })

  it.each([
    ['full slots', null, 0],
    ['queued jobs', 1, 1],
  ])('scans again on the next cycle after %s', async (_label, queued, loggedCount) => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {})
    mocks.enqueue.mockResolvedValueOnce(queued)
    const runner = new DamJobRunnerService() as any
    await runner.runCycle(3, [OWNER_TENANT], CUTOFF)
    expect(log).toHaveBeenCalledWith(
      `[DAM Worker] cycle queued_thumbnails=${loggedCount} processed=1 failed=0 batch=3`
    )
    await runner.runCycle(3, [OWNER_TENANT], CUTOFF)
    expect(mocks.enqueue).toHaveBeenCalledTimes(2)
    expect(mocks.process).toHaveBeenCalledTimes(2)
  })

  it('processes pending jobs after a backfill failure and retries the next cycle', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    mocks.enqueue.mockRejectedValueOnce(new Error('backfill unavailable'))
    const runner = new DamJobRunnerService() as any
    await runner.runCycle(3, [OWNER_TENANT], CUTOFF)
    expect(log).toHaveBeenCalledWith('[DAM Worker] thumbnail backfill error:', 'backfill unavailable')
    expect(mocks.process).toHaveBeenCalledOnce()

    await runner.runCycle(3, [OWNER_TENANT], CUTOFF)
    expect(mocks.enqueue).toHaveBeenCalledTimes(2)
    expect(mocks.process).toHaveBeenCalledTimes(2)
  })

  it.each([
    { tenants: [OTHER_TENANT], cutoff: CUTOFF },
    { tenants: [OWNER_TENANT, OTHER_TENANT], cutoff: CUTOFF },
    { tenants: [OWNER_TENANT], cutoff: undefined },
    { tenants: null, cutoff: CUTOFF },
  ])('does not enqueue outside the exact owner scope and cutoff', async ({ tenants, cutoff }) => {
    const runner = new DamJobRunnerService() as any
    await runner.runCycle(3, tenants, cutoff)
    expect(mocks.enqueue).not.toHaveBeenCalled()
    expect(mocks.process).toHaveBeenCalledOnce()
  })

  it('does not enqueue in a non-Demo runtime even with the owner tenant', async () => {
    mocks.runtime.mockReturnValue('dev')
    await (new DamJobRunnerService() as any).runCycle(3, [OWNER_TENANT], CUTOFF)
    expect(mocks.enqueue).not.toHaveBeenCalled()
    expect(mocks.process).toHaveBeenCalledOnce()
  })

  it('runs the exact Dev-preview Core opt-in with local fences while persisted DAM remains false', async () => {
    vi.useFakeTimers()
    mocks.runtime.mockReturnValue('dev')
    mocks.identity.mockReturnValue({
      runtimeEnvironment: 'dev',
      processName: 'sara-core-dev-preview',
    })
    mocks.devPreviewOptIn.mockReturnValue(true)
    mocks.getRuntimeSettings.mockResolvedValue({
      effective_env: { SARA_BACKGROUND_PROCESSING_CUTOFF_UTC: CUTOFF_ENV },
      effective_settings: {
        DAM_JOB_RUNNER_ENABLED: false,
        DAM_JOB_RUNNER_INTERVAL_MS: 1000,
        DAM_JOB_RUNNER_BATCH_SIZE: 100,
      },
    })
    vi.stubEnv('SARA_CORE_API_ONLY', 'false')
    vi.stubEnv('SARA_DAM_DEV_PREVIEW_OPT_IN_ENABLED', 'true')
    vi.stubEnv('SARA_ASSET_PROCESSING_TENANT_IDS', OWNER_TENANT)
    vi.stubEnv('SARA_ASSET_PROCESSING_TENANT_SCOPE_REQUIRED', 'true')
    vi.stubEnv('SARA_BACKGROUND_PROCESSING_CUTOFF_UTC', CUTOFF_ENV)

    const intervalSpy = vi.spyOn(globalThis, 'setInterval')
    const runner = new DamJobRunnerService()
    await runner.start()

    expect(mocks.devPreviewOptIn).toHaveBeenCalledWith({
      runtimeEnvironment: 'dev',
      processName: 'sara-core-dev-preview',
      apiOnly: 'false',
      enabled: 'true',
      tenantIds: OWNER_TENANT,
      tenantScopeRequired: 'true',
      cutoff: CUTOFF_ENV,
    })
    expect(mocks.getRuntimeSettings).toHaveBeenCalledOnce()
    expect(mocks.process).toHaveBeenCalledWith(expect.stringMatching(/^dam-worker-/), 1, {
      excludeJobTypes: ['text_extract', 'ocr'],
      includeJobTypes: ['attachment_ingest'],
      tenantIds: [OWNER_TENANT],
      tenantScopeRequired: true,
      createdAfter: CUTOFF,
    })
    expect(intervalSpy).toHaveBeenCalledWith(expect.any(Function), 60_000)
    await runner.stop()
  })

  it.each([
    [
      'missing root process identity',
      { runtimeEnvironment: undefined, processName: undefined },
      'dev',
    ],
    ['App Core', { runtimeEnvironment: 'production', processName: 'sara-core-dev' }, 'production'],
    ['Dev worker', { runtimeEnvironment: 'dev', processName: 'sara-core-worker-dev' }, 'dev'],
    [
      'Dev-preview Core without local opt-in',
      { runtimeEnvironment: 'dev', processName: 'sara-core-dev-preview' },
      'dev',
    ],
  ])('keeps the persisted false value authoritative for %s', async (_label, identity, runtime) => {
    mocks.identity.mockReturnValue(identity)
    mocks.runtime.mockReturnValue(runtime)
    const runner = new DamJobRunnerService()

    await runner.start()

    expect(mocks.getRuntimeSettings).toHaveBeenCalledOnce()
    expect(mocks.process).not.toHaveBeenCalled()
    await runner.stop()
  })
})
