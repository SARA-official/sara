import { beforeEach, describe, expect, it, vi } from 'vitest'

const assertExecutionAllowed = vi.hoisted(() => vi.fn())
const executeClaimedJob = vi.hoisted(() => vi.fn())
const database = vi.hoisted(() => ({}))
const atomicUnitShadow = vi.hoisted(() => ({ afterPrimaryPromotion: vi.fn() }))
const createMemoryFirewallAtomicUnitShadowHook = vi.hoisted(() => vi.fn(() => atomicUnitShadow))

vi.mock('../../config/database', () => ({
  getDatabase: () => database,
}))

vi.mock('../../services/memory/MemoryFirewallService', () => ({
  MemoryFirewallService: class MemoryFirewallService {
    constructor(_database: unknown, options?: { atomicUnitShadow?: typeof atomicUnitShadow }) {
      expect(options?.atomicUnitShadow).toBe(atomicUnitShadow)
    }
    executeClaimedJob = executeClaimedJob
  },
}))

vi.mock('../../services/memory/MemoryFirewallAtomicUnitShadowRuntime', () => ({
  createMemoryFirewallAtomicUnitShadowHook,
}))

vi.mock('../../toolbroker/rollout/ToolBrokerRolloutService', () => ({
  ToolBrokerRolloutService: class ToolBrokerRolloutService {
    assertExecutionAllowed = assertExecutionAllowed
  },
}))

import { executeMemoryFirewall } from './memoryFirewallExecutor'

const tenantId = '11111111-1111-4111-8111-111111111111'

function job() {
  return {
    data: {
      tenant_id: tenantId,
      item_id: '22222222-2222-4222-8222-222222222222',
      worker_id: 'worker-1',
      lease_generation: 3,
    },
  } as any
}

describe('Memory Firewall worker rollout guard', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    assertExecutionAllowed.mockResolvedValue({ execution_allowed: true })
    executeClaimedJob.mockImplementation(async (input) => {
      await input.beforeExecution?.()
      return { completed: true }
    })
  })

  it('checks the exact capability version before executing a claimed job', async () => {
    await expect(executeMemoryFirewall(job())).resolves.toMatchObject({ success: true })

    expect(assertExecutionAllowed).toHaveBeenCalledWith(tenantId, 'memory.firewall', '1.0.0')
    expect(createMemoryFirewallAtomicUnitShadowHook).toHaveBeenCalledWith(database)
  })

  it('converts a disabled rollout into a non-retryable policy error for the job owner', async () => {
    assertExecutionAllowed.mockRejectedValueOnce(new Error('Capability is emergency-disabled.'))

    await expect(executeMemoryFirewall(job())).resolves.toMatchObject({
      success: false,
      error: 'POLICY_BLOCKED: Capability is emergency-disabled.',
    })
  })
})
