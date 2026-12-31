import { describe, expect, it } from 'vitest'
import { getObjectEnrichTenantScope } from './objectEnrichLane'

describe('object enrich tenant rollout', () => {
  it('defaults to no tenant discovery for a heavy lane', () => {
    expect(getObjectEnrichTenantScope({})).toEqual([])
  })

  it('uses an explicit tenant canary list', () => {
    expect(
      getObjectEnrichTenantScope({
        HEARTBEAT_PREPARED_WORK_TENANT_ALLOWLIST: 'tenant-a, tenant-b,tenant-a',
      })
    ).toEqual(['tenant-a', 'tenant-b'])
  })

  it('allows broad discovery only when all tenants are explicitly enabled', () => {
    expect(
      getObjectEnrichTenantScope({
        HEARTBEAT_PREPARED_WORK_ALLOW_ALL_TENANTS: 'true',
      })
    ).toBeNull()
  })
})
