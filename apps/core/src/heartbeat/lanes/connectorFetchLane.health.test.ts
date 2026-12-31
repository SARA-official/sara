import { describe, expect, it, vi } from 'vitest'
import { createRecordingKysely } from '../../tests/recording-kysely'
import { buildConnectorFetchDiscoveryQuery, buildConnectorFetchEligibilityQuery, recordConnectorTenantExclusions } from './connectorFetchLane'
import type { LaneModuleOptions } from './types'
const notices = vi.hoisted(() => ({ syncInfo: vi.fn() }))
vi.mock('../../services/IntegrationSyncFailureInfo', () => ({ notifyIntegrationSyncFailureInfo: notices.syncInfo }))
const owner = '00000000-0000-4000-8000-000000000001'
const gate = { tenantAllowlist: new Set([owner]), defaultDenied: false, allowAllTenants: false }
const now = new Date('2026-11-07T12:00:00Z')

describe('tenant-only connector exclusions', () => {
  it('records the exclusion only for due, unleased discovery candidates outside admission', async () => {
    const f = createRecordingKysely(() => [])
    await recordConnectorTenantExclusions(f.db, gate, now)
    const q = f.queries[0]
    expect(q.sql).toContain('update "integration_account" set "last_heartbeat_error"')
    expect(q.sql).toContain('"tenant_id" not in')
    expect(q.parameters).toContain(owner)
    expect(q.sql).toContain('"heartbeat_sync_enabled" =')
    expect(q.sql).toContain('"next_retry_at" is null')
    expect(q.sql).toContain('"processing_lease_until" is null')
    expect(q.parameters[0]).toBe(now.toISOString())
    expect(q.sql).toContain("'sync_failure_episode_id', gen_random_uuid()::text")
    expect(q.sql).toMatch(/\(last_heartbeat_error->>'code' IS DISTINCT FROM 'TENANT_NOT_ADMITTED'\s+OR last_heartbeat_error->>'sync_failure_episode_id' IS NULL\)/)
    expect(q.sql).not.toMatch(/set "(?:heartbeat_sync_enabled|enabled_products|next_sync_at|updated_at)"/)
  })
  it('notifies only newly recorded exclusions, once across two ticks', async () => {
    notices.syncInfo.mockReset()
    const excluded = { id: 'account', tenant_id: 'excluded-tenant',
      last_heartbeat_error: { sync_failure_episode_id: 'episode' } }
    const f = createRecordingKysely(index => index === 0 ? [excluded] : [])
    await recordConnectorTenantExclusions(f.db, gate, now)
    await recordConnectorTenantExclusions(f.db, gate, now)
    expect(notices.syncInfo).toHaveBeenCalledTimes(1)
    expect(notices.syncInfo).toHaveBeenCalledWith(expect.objectContaining({ isTransaction: true }), {
      tenantId: excluded.tenant_id, accountId: excluded.id, episodeId: 'episode', reason: 'TENANT_NOT_ADMITTED',
    })
    expect(f.queries).toHaveLength(2)
    expect(f.queries[0].sql).toContain('returning "id", "tenant_id", "last_heartbeat_error"')
  })
  it('upgrades a legacy exclusion once, preserving its date and notifying only on the first tick', async () => {
    notices.syncInfo.mockReset()
    const legacyDate = '2026-11-07T17:48:00.271Z'
    const tick = new Date('2026-11-17T14:00:00Z')
    const upgraded = { id: 'legacy-account', tenant_id: 'excluded-tenant',
      last_heartbeat_error: { code: 'TENANT_NOT_ADMITTED', occurred_at: legacyDate,
        sync_failure_episode_id: 'legacy-episode' } }
    // The recording driver supplies UPDATE RETURNING rows; SQL assertions prove legacy eligibility
    // and date preservation, while the two results exercise notification dispatch across ticks.
    const f = createRecordingKysely(index => index === 0 ? [upgraded] : [])
    await recordConnectorTenantExclusions(f.db, gate, tick)
    await recordConnectorTenantExclusions(f.db, gate, new Date(tick.getTime() + 60_000))
    expect(f.queries).toHaveLength(2)
    const q = f.queries[0]
    expect(q.sql).toMatch(/\(last_heartbeat_error->>'code' IS DISTINCT FROM 'TENANT_NOT_ADMITTED'\s+OR last_heartbeat_error->>'sync_failure_episode_id' IS NULL\)/)
    expect(q.sql).toMatch(/CASE WHEN last_heartbeat_error->>'code' = 'TENANT_NOT_ADMITTED'\s+THEN COALESCE\(last_heartbeat_error->>'occurred_at', \$1::text\)\s+ELSE \$2::text\s+END/)
    expect(q.parameters.slice(0, 2)).toEqual([tick.toISOString(), tick.toISOString()])
    expect(q.sql).toContain("'sync_failure_episode_id', gen_random_uuid()::text")
    expect(notices.syncInfo).toHaveBeenCalledTimes(1)
    expect(notices.syncInfo).toHaveBeenCalledWith(expect.objectContaining({ isTransaction: true }), {
      tenantId: upgraded.tenant_id, accountId: upgraded.id,
      episodeId: 'legacy-episode', reason: 'TENANT_NOT_ADMITTED',
    })
  })
  it('writes no marker for unrestricted admission, and fails closed on an empty allowlist', async () => {
    const f = createRecordingKysely(() => [])
    await recordConnectorTenantExclusions(f.db, { ...gate, tenantAllowlist: new Set(), allowAllTenants: true }, now)
    expect(f.queries).toHaveLength(0)
    const denied = { ...gate, tenantAllowlist: new Set<string>(), defaultDenied: true }
    await recordConnectorTenantExclusions(f.db, denied, now)
    expect(f.queries).toHaveLength(1)
    expect(f.queries[0].sql).not.toContain('"tenant_id" not in')
    expect(buildConnectorFetchDiscoveryQuery({ db: f.db } as LaneModuleOptions, denied)).toBeNull()
  })
  it('shares the full eligibility predicate while discovery adds tenant admission', () => {
    const f = createRecordingKysely(() => [])
    const eligible = buildConnectorFetchEligibilityQuery(f.db, now).compile()
    const discovered = buildConnectorFetchDiscoveryQuery({ db: f.db } as LaneModuleOptions, gate)!.compile()
    expect(discovered.sql).toBe(eligible.sql + ` and "tenant_id" in ($${eligible.parameters.length + 1})`)
    expect(discovered.parameters.at(-1)).toBe(owner)
  })
})
