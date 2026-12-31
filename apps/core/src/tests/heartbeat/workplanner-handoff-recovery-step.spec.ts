import { afterEach, describe, expect, it, vi } from 'vitest'
import { runWorkPlannerHandoffRecoveryHeartbeatStep } from '../../heartbeat/tickJob'
import { getDatabaseTenantContext, runWithDatabaseTenantContext } from '../../services/DatabaseTenantContext'

const owner = '00000000-0000-4000-8000-000000000001'
const testTenant = '81d0c5d3-fd55-4670-a4b7-6a6491dcac54'
const other = '11111111-1111-4111-8111-111111111111'
const platform = <T>(operation: () => T) => runWithDatabaseTenantContext({
  tenantId: null, userId: null, tenantRole: 'platform_worker', isPlatformAdmin: true,
}, operation)
function database(tenants: string[]) {
  const query = { select: vi.fn(), distinct: vi.fn(), orderBy: vi.fn(),
    execute: vi.fn(async () => tenants.map(tenant_id => ({ tenant_id }))) }
  query.select.mockReturnValue(query)
  query.distinct.mockReturnValue(query)
  query.orderBy.mockReturnValue(query)
  return { selectFrom: vi.fn(() => query) }
}
afterEach(() => vi.unstubAllEnvs())

describe('existing maintenance WorkPlanner handoff recovery', () => {
  it('does no recovery or tenant read on another dispatcher task', async () => {
    const db = database([owner]), recover = vi.fn()
    expect(await runWorkPlannerHandoffRecoveryHeartbeatStep({
      task: 'email.gate', runtimeEnvironment: 'dev', db: db as any, recover,
    })).toBeNull()
    expect(recover).not.toHaveBeenCalled()
    expect(db.selectFrom).not.toHaveBeenCalled()
  })

  it('calls the existing recovery once per tenant with worker scope and restores platform scope', async () => {
    const db = database([owner, other])
    const recover = vi.fn(async ({ tenantId }: { tenantId: string }) => {
      expect(getDatabaseTenantContext()).toEqual({
        tenantId, userId: null, tenantRole: 'worker', isPlatformAdmin: false,
      })
      return { scanned: 1, delivered: 1, failed: 0 }
    })
    await platform(async () => {
      expect(await runWorkPlannerHandoffRecoveryHeartbeatStep({
        task: 'automation.schedule_dispatch', runtimeEnvironment: 'dev', db: db as any, recover,
      })).toEqual({ tenants: 2, scanned: 2, delivered: 2, failed: 0 })
      expect(getDatabaseTenantContext()?.isPlatformAdmin).toBe(true)
    })
    expect(recover.mock.calls).toEqual([[{ tenantId: owner, limit: 8 }], [{ tenantId: other, limit: 8 }]])
  })

  it('keeps a failed tenant visible and still recovers the next tenant', async () => {
    const recover = vi.fn().mockRejectedValueOnce(new Error('unavailable'))
      .mockResolvedValueOnce({ scanned: 1, delivered: 1, failed: 0 })
    expect(await platform(() => runWorkPlannerHandoffRecoveryHeartbeatStep({
      task: 'automation.schedule_dispatch', runtimeEnvironment: 'dev', db: database([owner, other]) as any, recover,
    }))).toEqual({ tenants: 2, scanned: 1, delivered: 1, failed: 1 })
    expect(recover).toHaveBeenCalledTimes(2)
  })

  it('rejects a tenant-bound caller before any scope read or recovery', async () => {
    const db = database([owner]), recover = vi.fn()
    await expect(runWithDatabaseTenantContext({ tenantId: owner, tenantRole: 'worker', isPlatformAdmin: false },
      () => runWorkPlannerHandoffRecoveryHeartbeatStep({
        task: 'automation.schedule_dispatch', runtimeEnvironment: 'dev', db: db as any, recover,
      }))).rejects.toThrow('HANDOFF_PLATFORM_MAINTENANCE_REQUIRED')
    expect(db.selectFrom).not.toHaveBeenCalled()
    expect(recover).not.toHaveBeenCalled()
  })

  it('retains the existing Demo owner fence without scanning other tenants', async () => {
    vi.stubEnv('SARA_ASSET_PROCESSING_TENANT_IDS', owner)
    vi.stubEnv('SARA_ASSET_PROCESSING_TENANT_SCOPE_REQUIRED', 'true')
    vi.stubEnv('HEARTBEAT_ALLOW_ALL_TENANTS', 'true')
    const db = database([other]), recover = vi.fn(async () => ({ scanned: 1, delivered: 1, failed: 0 }))
    await platform(() => runWorkPlannerHandoffRecoveryHeartbeatStep({
      task: 'automation.schedule_dispatch', runtimeEnvironment: 'demo', db: db as any, recover,
    }))
    expect(recover).toHaveBeenCalledTimes(1)
    expect(recover).toHaveBeenCalledWith({ tenantId: owner, limit: 8 })
    expect(db.selectFrom).not.toHaveBeenCalled()
  })

  it('recovers both admitted Demo tenants owner first with isolated worker contexts and no tenant scan', async () => {
    vi.stubEnv('SARA_ASSET_PROCESSING_TENANT_IDS', owner)
    vi.stubEnv('SARA_ASSET_PROCESSING_TENANT_SCOPE_REQUIRED', 'true')
    vi.stubEnv('HEARTBEAT_ALLOW_ALL_TENANTS', 'false')
    vi.stubEnv('HEARTBEAT_TENANT_ALLOWLIST', `${testTenant},${owner}`)
    const db = database([other])
    const recover = vi.fn(async ({ tenantId }: { tenantId: string }) => {
      expect(getDatabaseTenantContext()).toEqual({
        tenantId, userId: null, tenantRole: 'worker', isPlatformAdmin: false,
      })
      return { scanned: 1, delivered: 1, failed: 0 }
    })
    await platform(async () => {
      expect(await runWorkPlannerHandoffRecoveryHeartbeatStep({
        task: 'automation.schedule_dispatch', runtimeEnvironment: 'demo', db: db as any, recover,
      })).toEqual({ tenants: 2, scanned: 2, delivered: 2, failed: 0 })
      expect(getDatabaseTenantContext()?.isPlatformAdmin).toBe(true)
      expect(getDatabaseTenantContext()?.tenantId).toBeNull()
    })
    expect(recover.mock.calls).toEqual([[{ tenantId: owner, limit: 8 }], [{ tenantId: testTenant, limit: 8 }]])
    expect(db.selectFrom).not.toHaveBeenCalled()
  })

  it('keeps an empty Demo allowlist closed before recovery', async () => {
    vi.stubEnv('SARA_ASSET_PROCESSING_TENANT_IDS', owner)
    vi.stubEnv('SARA_ASSET_PROCESSING_TENANT_SCOPE_REQUIRED', 'true')
    vi.stubEnv('HEARTBEAT_ALLOW_ALL_TENANTS', 'false')
    vi.stubEnv('HEARTBEAT_TENANT_ALLOWLIST', '')
    const db = database([owner, other]), recover = vi.fn()
    await expect(platform(() => runWorkPlannerHandoffRecoveryHeartbeatStep({
      task: 'automation.schedule_dispatch', runtimeEnvironment: 'demo', db: db as any, recover,
    }))).rejects.toThrow('HANDOFF_DEMO_TENANT_SCOPE_UNAVAILABLE')
    expect(recover).not.toHaveBeenCalled()
    expect(db.selectFrom).not.toHaveBeenCalled()
  })
})
