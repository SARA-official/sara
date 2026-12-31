import { beforeEach, describe, expect, it, vi } from 'vitest'

const TENANT = '50000000-0000-4000-8000-000000000001'
const MEMBER = '50000000-0000-4000-8000-000000000002'
const ADMIN = '50000000-0000-4000-8000-000000000003'
const OTHER_MEMBER = '50000000-0000-4000-8000-000000000004'
const RUN_ID = '50000000-0000-4000-8000-000000000005'
const DEMAND_ID = '50000000-0000-4000-8000-000000000006'

const state = vi.hoisted(() => ({
  run: null as Record<string, unknown> | null,
  runUpdates: [] as Array<Record<string, unknown>>,
  reachedBuild: false,
}))

/**
 * Serves the stored run to advanceRun and records its failure write. Reaching the builder-agent
 * lookup means the owner check passed; the test stops there with a sentinel.
 */
vi.mock('../config/database', () => ({
  getDatabase: () => ({
    selectFrom(table: string) {
      const builder = {
        select: () => builder,
        selectAll: () => builder,
        where: () => builder,
        orderBy: () => builder,
        async executeTakeFirst() {
          if (table === 'agent') {
            state.reachedBuild = true
            throw new Error('sentinel:passed_owner_check')
          }
          return table === 'agent_runs' ? state.run : undefined
        },
      }
      return builder
    },
    updateTable(table: string) {
      const builder = {
        set(values: Record<string, unknown>) {
          if (table === 'agent_runs') state.runUpdates.push(values)
          return builder
        },
        where: () => builder,
        execute: async () => [],
      }
      return builder
    },
  }),
}))
vi.mock('../services/TenantAccessService', () => ({
  tenantAccessService: { resolveTenantContext: vi.fn() },
}))
vi.mock('./CapabilityAttemptLoopService', () => ({
  capabilityAttemptLoopService: { runAttemptLoop: vi.fn() },
  maxCapabilityAttemptsForSideEffectLevel: vi.fn(() => 1),
}))
vi.mock('./CapabilityDemandService', () => ({
  capabilityDemandService: { getDemand: vi.fn() },
}))
vi.mock('./CapabilityBuilderSettingsService', () => ({ capabilityBuilderSettingsService: {} }))
vi.mock('./CapabilityRegistryService', () => ({ capabilityRegistryService: {} }))
vi.mock('./CapabilityGapEvaluator', () => ({ capabilityGapEvaluator: {} }))

import { capabilityAttemptLoopService } from './CapabilityAttemptLoopService'
import { capabilityDemandService } from './CapabilityDemandService'
import { CapabilityBuildOwnerError, CapabilityEngineService } from './CapabilityEngineService'
import { tenantAccessService } from '../services/TenantAccessService'

function seed(input: { starter: string | null; demandOwner: string | null }) {
  state.run = {
    id: RUN_ID,
    tenant_id: TENANT,
    created_by: input.starter,
    run_type: 'capability_build',
    status: 'planning',
    current_step: 0,
    memory_context: { context_refs: [{ type: 'capability_demand', id: DEMAND_ID }] },
  }
  vi.mocked(capabilityDemandService.getDemand).mockResolvedValue({
    id: DEMAND_ID,
    user_id: input.demandOwner,
    raw_request: 'find my newsletters',
  } as never)
}

type Resolver = (input: {
  tenantId: string
  starterUserId: string | null | undefined
  demandUserId: string | null
}) => Promise<{ ownerUserId: string; demandUserId: string | null }>

function resolverOf(service: CapabilityEngineService): Resolver {
  return (service['resolveBuildMailboxOwner'] as Resolver).bind(service)
}

beforeEach(() => {
  vi.clearAllMocks()
  state.run = null
  state.runUpdates = []
  state.reachedBuild = false
})

describe('capability build mailbox owner', () => {
  it("uses the starter's own mailbox when the starter owns the demand", async () => {
    const labsAccess = vi.fn(async () => false)
    const resolve = resolverOf(new CapabilityEngineService({ labsAccess }))

    await expect(
      resolve({ tenantId: TENANT, starterUserId: MEMBER, demandUserId: MEMBER })
    ).resolves.toEqual({ ownerUserId: MEMBER, demandUserId: MEMBER })
    expect(labsAccess).not.toHaveBeenCalled()
  })

  it("lets a Labs holder build another user's demand, but only on the starter's own mailbox", async () => {
    const labsAccess = vi.fn(async () => true)
    const resolve = resolverOf(new CapabilityEngineService({ labsAccess }))

    await expect(
      resolve({ tenantId: TENANT, starterUserId: ADMIN, demandUserId: MEMBER })
    ).resolves.toEqual({ ownerUserId: ADMIN, demandUserId: MEMBER })
    expect(labsAccess).toHaveBeenCalledWith({ tenantId: TENANT, userId: ADMIN })
  })

  it.each([
    ['a starter without Labs access', OTHER_MEMBER, async () => false],
    [
      'a Labs lookup that fails',
      ADMIN,
      async () => {
        throw new Error('lookup failed')
      },
    ],
  ])('refuses %s on someone else’s demand', async (_label, starter, labs) => {
    const resolve = resolverOf(new CapabilityEngineService({ labsAccess: vi.fn(labs) }))

    await expect(
      resolve({ tenantId: TENANT, starterUserId: starter, demandUserId: MEMBER })
    ).rejects.toMatchObject({ code: 'CAPABILITY_BUILD_OWNER_MISMATCH' })
  })

  it.each([null, undefined, ''])('fails closed when the run records no starter (%s)', async (s) => {
    const resolve = resolverOf(new CapabilityEngineService({ labsAccess: vi.fn(async () => true) }))

    await expect(
      resolve({ tenantId: TENANT, starterUserId: s, demandUserId: MEMBER })
    ).rejects.toBeInstanceOf(CapabilityBuildOwnerError)
    await expect(
      resolve({ tenantId: TENANT, starterUserId: s, demandUserId: MEMBER })
    ).rejects.toMatchObject({ code: 'CAPABILITY_BUILD_STARTER_REQUIRED' })
  })

  it('checks Labs access with the same rule as the workspace gate', async () => {
    const resolve = resolverOf(new CapabilityEngineService())
    const context = vi.mocked(tenantAccessService.resolveTenantContext)

    context.mockResolvedValueOnce({ tenantRole: 'admin', isPlatformAdmin: false } as never)
    await expect(
      resolve({ tenantId: TENANT, starterUserId: ADMIN, demandUserId: MEMBER })
    ).resolves.toMatchObject({ ownerUserId: ADMIN })

    context.mockResolvedValueOnce({ tenantRole: 'platform_admin', isPlatformAdmin: true } as never)
    await expect(
      resolve({ tenantId: TENANT, starterUserId: ADMIN, demandUserId: MEMBER })
    ).resolves.toMatchObject({ ownerUserId: ADMIN })

    context.mockResolvedValueOnce({ tenantRole: 'user', isPlatformAdmin: false } as never)
    await expect(
      resolve({ tenantId: TENANT, starterUserId: OTHER_MEMBER, demandUserId: MEMBER })
    ).rejects.toMatchObject({ code: 'CAPABILITY_BUILD_OWNER_MISMATCH' })
    expect(context).toHaveBeenLastCalledWith({ userId: OTHER_MEMBER, requestedTenantId: TENANT })
  })
})

describe('advanceRun, called as the worker requeue calls it (tenant and run id only)', () => {
  it("fails a run started by a non-Labs member on another user's demand before any build work", async () => {
    seed({ starter: OTHER_MEMBER, demandOwner: MEMBER })
    const service = new CapabilityEngineService({ labsAccess: vi.fn(async () => false) })

    const result = await service.advanceRun({ tenantId: TENANT, runId: RUN_ID })

    expect(result).toMatchObject({ status: 'failed', error: 'CAPABILITY_BUILD_OWNER_MISMATCH' })
    expect(state.runUpdates).toContainEqual(expect.objectContaining({ status: 'failed' }))
    expect(state.reachedBuild).toBe(false)
    expect(capabilityAttemptLoopService.runAttemptLoop).not.toHaveBeenCalled()
  })

  it('fails a run with no recorded starter before any build work', async () => {
    seed({ starter: '', demandOwner: MEMBER })
    const service = new CapabilityEngineService({ labsAccess: vi.fn(async () => true) })

    const result = await service.advanceRun({ tenantId: TENANT, runId: RUN_ID })

    expect(result).toMatchObject({ status: 'failed', error: 'CAPABILITY_BUILD_STARTER_REQUIRED' })
    expect(state.reachedBuild).toBe(false)
  })

  it.each([
    ['the demand owner', MEMBER, false],
    ['a Labs holder on their own mailbox', ADMIN, true],
  ])('lets a run started by %s through the owner check', async (_label, starter, labs) => {
    seed({ starter, demandOwner: MEMBER })
    const service = new CapabilityEngineService({ labsAccess: vi.fn(async () => labs) })

    await expect(service.advanceRun({ tenantId: TENANT, runId: RUN_ID })).rejects.toThrow(
      'sentinel:passed_owner_check'
    )
    expect(state.reachedBuild).toBe(true)
  })
})
