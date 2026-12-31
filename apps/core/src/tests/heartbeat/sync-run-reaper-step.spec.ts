/**
 * The heartbeat step that drains abandoned sync runs.
 *
 * The sweep runs on every tick and is a no-op almost always, so the observability contract is
 * asymmetric: a tick that closed nothing stays silent, and a tick that closed something (or failed
 * trying) emits exactly one structured line with the counts and no tenant identifiers.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { runAbandonedSyncRunSweepHeartbeatStep } from '../../heartbeat/tickJob'

const emptySweep = {
  scanned: 0,
  closed: 0,
  tenantsAffected: 0,
  batchLimitReached: false,
  oldestAgeMinutes: null,
  errors: 0,
}
const OWNER_TENANT_ID = '00000000-0000-4000-8000-000000000001'
const OTHER_TENANT_ID = '00000000-0000-4000-8000-000000000002'
const PROCESSING_CUTOFF = '2026-09-29T08:20:00Z'

afterEach(() => {
  vi.unstubAllEnvs()
})

describe('Heartbeat abandoned sync run sweep step', () => {
  it('stays disabled under an allowlist that excludes the lane', async () => {
    const log = vi.fn()
    const runSweep = vi.fn()

    await expect(
      runAbandonedSyncRunSweepHeartbeatStep({
        job: { log },
        tickNumber: 7,
        enabled: false,
        runtimeEnvironment: 'dev',
        runSweep,
      })
    ).resolves.toMatchObject({
      lane: 'integration.sync_run_reaper',
      status: 'skipped',
      skip_reason: 'disabled_by_heartbeat_lane_gate',
      errors: 0,
    })
    expect(runSweep).not.toHaveBeenCalled()
  })

  it('logs nothing when the sweep closed nothing', async () => {
    const log = vi.fn()

    const result = await runAbandonedSyncRunSweepHeartbeatStep({
      job: { log },
      tickNumber: 8,
      enabled: true,
      runtimeEnvironment: 'dev',
      runSweep: vi.fn(async () => emptySweep),
    })

    expect(result).toEqual({
      lane: 'integration.sync_run_reaper',
      discovered: 0,
      claimed: 0,
      enqueued: 0,
      errors: 0,
      status: 'ran',
    })
    expect(log).not.toHaveBeenCalled()
  })

  it('emits one structured line with counts when runs were closed', async () => {
    const log = vi.fn()
    const tenantId = '11111111-1111-4111-8111-111111111111'

    const result = await runAbandonedSyncRunSweepHeartbeatStep({
      job: { log },
      tickNumber: 9,
      enabled: true,
      runtimeEnvironment: 'dev',
      runSweep: vi.fn(async () => ({
        scanned: 100,
        closed: 97,
        tenantsAffected: 4,
        batchLimitReached: true,
        oldestAgeMinutes: 4320,
        errors: 0,
      })),
    })

    expect(result).toEqual({
      lane: 'integration.sync_run_reaper',
      discovered: 100,
      claimed: 97,
      enqueued: 97,
      errors: 0,
      status: 'ran',
    })

    expect(log).toHaveBeenCalledTimes(1)
    const line = String(log.mock.calls[0]?.[0])
    expect(line).toContain('integration.sync_run_reaper')
    expect(line).toContain('scanned=100')
    expect(line).toContain('closed=97')
    expect(line).toContain('tenants=4')
    expect(line).toContain('batch_limit_reached=true')
    expect(line).toContain('oldest_age_minutes=4320')
    expect(line).toContain('errors=0')
    expect(line).not.toContain(tenantId)
  })

  it('reports partial tenant failures without going silent', async () => {
    const log = vi.fn()

    const result = await runAbandonedSyncRunSweepHeartbeatStep({
      job: { log },
      tickNumber: 10,
      enabled: true,
      runtimeEnvironment: 'dev',
      runSweep: vi.fn(async () => ({
        scanned: 5,
        closed: 0,
        tenantsAffected: 2,
        batchLimitReached: false,
        oldestAgeMinutes: 60,
        errors: 2,
      })),
    })

    expect(result).toMatchObject({ status: 'ran', errors: 2 })
    expect(log).toHaveBeenCalledTimes(1)
  })

  it('collapses unexpected errors to a content-free stable code', async () => {
    const tenantId = '11111111-1111-4111-8111-111111111111'

    const result = await runAbandonedSyncRunSweepHeartbeatStep({
      job: { log: vi.fn() },
      tickNumber: 11,
      enabled: true,
      runtimeEnvironment: 'dev',
      runSweep: vi.fn(async () => {
        throw new Error(`sweep failed for ${tenantId}`)
      }),
    })

    expect(result).toMatchObject({
      lane: 'integration.sync_run_reaper',
      status: 'failed',
      errors: 1,
      error: 'abandoned_sync_run_sweep_failed',
    })
    expect(JSON.stringify(result)).not.toContain(tenantId)
  })

  it('passes only the explicitly bound Demo owner tenant to the sweep', async () => {
    vi.stubEnv('SARA_ASSET_PROCESSING_TENANT_IDS', OWNER_TENANT_ID)
    vi.stubEnv('SARA_ASSET_PROCESSING_TENANT_SCOPE_REQUIRED', 'true')
    vi.stubEnv('HEARTBEAT_TENANT_ALLOWLIST', `${OWNER_TENANT_ID},${OTHER_TENANT_ID}`)
    vi.stubEnv('HEARTBEAT_ALLOW_ALL_TENANTS', 'false')
    vi.stubEnv('SARA_BACKGROUND_PROCESSING_CUTOFF_UTC', PROCESSING_CUTOFF)
    const runSweep = vi.fn(async () => emptySweep)

    await runAbandonedSyncRunSweepHeartbeatStep({
      job: { log: vi.fn() },
      tickNumber: 12,
      enabled: true,
      runtimeEnvironment: 'demo',
      runSweep,
    })

    expect(runSweep).toHaveBeenCalledWith({
      tenantIds: [OWNER_TENANT_ID],
      sourceCutoff: new Date(PROCESSING_CUTOFF),
    })
  })

  it('fails closed when the Demo root processing cutoff is missing', async () => {
    vi.stubEnv('SARA_ASSET_PROCESSING_TENANT_IDS', OWNER_TENANT_ID)
    vi.stubEnv('SARA_ASSET_PROCESSING_TENANT_SCOPE_REQUIRED', 'true')
    vi.stubEnv('HEARTBEAT_TENANT_ALLOWLIST', OWNER_TENANT_ID)
    vi.stubEnv('HEARTBEAT_ALLOW_ALL_TENANTS', 'false')
    vi.stubEnv('SARA_BACKGROUND_PROCESSING_CUTOFF_UTC', '')
    const runSweep = vi.fn(async () => emptySweep)

    const result = await runAbandonedSyncRunSweepHeartbeatStep({
      job: { log: vi.fn() },
      tickNumber: 14,
      enabled: true,
      runtimeEnvironment: 'demo',
      runSweep,
    })

    expect(result).toMatchObject({ status: 'failed', errors: 1 })
    expect(runSweep).not.toHaveBeenCalled()
  })

  it('skips the Demo sweep when the configured Heartbeat gate excludes its owner', async () => {
    vi.stubEnv('SARA_ASSET_PROCESSING_TENANT_IDS', OWNER_TENANT_ID)
    vi.stubEnv('SARA_ASSET_PROCESSING_TENANT_SCOPE_REQUIRED', 'true')
    vi.stubEnv('HEARTBEAT_TENANT_ALLOWLIST', OTHER_TENANT_ID)
    vi.stubEnv('HEARTBEAT_ALLOW_ALL_TENANTS', 'false')
    vi.stubEnv('SARA_BACKGROUND_PROCESSING_CUTOFF_UTC', PROCESSING_CUTOFF)
    const runSweep = vi.fn(async () => emptySweep)

    const result = await runAbandonedSyncRunSweepHeartbeatStep({
      job: { log: vi.fn() },
      tickNumber: 13,
      enabled: true,
      runtimeEnvironment: 'demo',
      runSweep,
    })

    expect(result).toMatchObject({ status: 'skipped', skip_reason: 'tenant_scope_denied' })
    expect(runSweep).not.toHaveBeenCalled()
  })
})
