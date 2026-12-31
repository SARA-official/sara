import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { LaneModuleOptions } from './types'

const mocks = vi.hoisted(() => ({
  runtimeEnvironment: 'demo' as 'production' | 'dev' | 'demo',
  discoverJobs: vi.fn(),
  claimJob: vi.fn(),
}))

vi.mock('../config', () => ({ createHeartbeatConfig: () => ({ memoryFirewallEnabled: true }) }))
vi.mock('../../config/runtimeEnvironment', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../config/runtimeEnvironment')>()),
  getCapturedRuntimeEnvironment: () => mocks.runtimeEnvironment,
}))
vi.mock('../../services/memory/MemoryFirewallService', () => ({
  MemoryFirewallService: class {
    discoverJobs(...args: unknown[]) {
      return mocks.discoverJobs(...args)
    }

    claimJob(...args: unknown[]) {
      return mocks.claimJob(...args)
    }
  },
}))

import { MemoryFirewallLane, shouldRunMemoryFirewallLane } from './memoryFirewallLane'

const OWNER_TENANT_ID = '00000000-0000-4000-8000-000000000001'
const OTHER_TENANT_ID = '00000000-0000-4000-8000-000000000002'
const PROCESSING_CUTOFF = '2026-09-29T08:20:00.000Z'

function laneOptions(): LaneModuleOptions {
  return {
    db: {} as any,
    queue: {} as any,
    worker_id: 'worker-test',
    batch_size: 5,
    lease_duration_seconds: 30,
  }
}

beforeEach(() => {
  mocks.runtimeEnvironment = 'demo'
  mocks.discoverJobs.mockReset().mockResolvedValue([])
  mocks.claimJob.mockReset().mockResolvedValue(null)
  vi.stubEnv('HEARTBEAT_TENANT_ALLOWLIST', `${OWNER_TENANT_ID},${OTHER_TENANT_ID}`)
  vi.stubEnv('HEARTBEAT_ALLOW_ALL_TENANTS', 'false')
  vi.stubEnv('SARA_ASSET_PROCESSING_TENANT_IDS', OWNER_TENANT_ID)
  vi.stubEnv('SARA_ASSET_PROCESSING_TENANT_SCOPE_REQUIRED', 'true')
  vi.stubEnv('SARA_BACKGROUND_PROCESSING_CUTOFF_UTC', PROCESSING_CUTOFF)
})

afterEach(() => {
  vi.unstubAllEnvs()
})

describe('Memory Firewall heartbeat lane rollout gate', () => {
  it('runs when its worker lane is enabled so approved jobs can drain independently of agent exposure', () => {
    expect(shouldRunMemoryFirewallLane({ heartbeatEnabled: true })).toBe(true)
    expect(shouldRunMemoryFirewallLane({ heartbeatEnabled: false })).toBe(false)
  })

  it('discovers only owner jobs created after the explicit Demo cutoff', async () => {
    const lane = new MemoryFirewallLane()
    await lane.discover(laneOptions())

    expect(mocks.discoverJobs).toHaveBeenCalledWith(6, {
      tenantIds: [OWNER_TENANT_ID],
      sourceCutoff: new Date(PROCESSING_CUTOFF),
    })
  })

  it('does not discover when the configured Heartbeat gate excludes the owner tenant', async () => {
    vi.stubEnv('HEARTBEAT_TENANT_ALLOWLIST', OTHER_TENANT_ID)
    const result = await new MemoryFirewallLane().discover(laneOptions())

    expect(result).toEqual({ items: [], has_more: false })
    expect(mocks.discoverJobs).not.toHaveBeenCalled()
  })

  it('fails closed when the Demo owner binding is missing or the cutoff is absent', async () => {
    const lane = new MemoryFirewallLane()
    vi.stubEnv('SARA_ASSET_PROCESSING_TENANT_IDS', '')
    await expect(lane.discover(laneOptions())).rejects.toThrow(/Demo asset processing requires/)
    expect(mocks.discoverJobs).not.toHaveBeenCalled()

    vi.stubEnv('SARA_ASSET_PROCESSING_TENANT_IDS', OWNER_TENANT_ID)
    vi.stubEnv('SARA_BACKGROUND_PROCESSING_CUTOFF_UTC', '')
    await expect(lane.discover(laneOptions())).rejects.toThrow(/background processing cutoff/)
    expect(mocks.discoverJobs).not.toHaveBeenCalled()
  })

  it('refuses a queued cross-tenant item before claiming it', async () => {
    const item = {
      tenant_id: OTHER_TENANT_ID,
      id: 'job-other',
      lane: 'memory.firewall' as const,
      candidate_kind: 'memory' as const,
      candidate_id: 'candidate-other',
      action: 'promote_memory' as const,
      job_id: 'job-other',
    }

    await expect(new MemoryFirewallLane().claim(item, laneOptions())).resolves.toMatchObject({
      claimed: false,
      reason: 'tenant_scope_denied',
    })
    expect(mocks.claimJob).not.toHaveBeenCalled()
  })

  it('rechecks the Demo source cutoff when claiming an owner job', async () => {
    mocks.claimJob.mockResolvedValue({
      lease_generation: '2',
      lease_until: new Date('2026-09-29T08:21:00.000Z'),
    })
    const item = {
      tenant_id: OWNER_TENANT_ID,
      id: 'job-owner',
      lane: 'memory.firewall' as const,
      candidate_kind: 'memory' as const,
      candidate_id: 'candidate-owner',
      action: 'promote_memory' as const,
      job_id: 'job-owner',
    }

    await expect(new MemoryFirewallLane().claim(item, laneOptions())).resolves.toMatchObject({
      claimed: true,
    })
    expect(mocks.claimJob).toHaveBeenCalledWith({
      tenantId: OWNER_TENANT_ID,
      jobId: 'job-owner',
      workerId: 'worker-test',
      leaseSeconds: 30,
      sourceCutoff: new Date(PROCESSING_CUTOFF),
    })
  })

  it('preserves the existing unscoped App and Dev discovery calls', async () => {
    const lane = new MemoryFirewallLane()
    for (const runtimeEnvironment of ['production', 'dev'] as const) {
      mocks.runtimeEnvironment = runtimeEnvironment
      await lane.discover(laneOptions())
    }

    expect(mocks.discoverJobs).toHaveBeenNthCalledWith(1, 6)
    expect(mocks.discoverJobs).toHaveBeenNthCalledWith(2, 6)
  })
})
