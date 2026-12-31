import { describe, expect, it } from 'vitest'
import { heartbeatEmailLaneTenants, type HeartbeatEmailCanaryDiscoveryScope } from './rollout'

const open = { mode: 'unrestricted', targetTenantId: null, messageIds: [] } as unknown as HeartbeatEmailCanaryDiscoveryScope
const scope = (mode: string, messageIds: string[] = []) => ({ mode, targetTenantId: 'target', messageIds }) as unknown as HeartbeatEmailCanaryDiscoveryScope
const tenants = (list: string[] | 'all', emailCanaryScope = open, demoOwnerTenantId: string | null = null, denied = false) => {
  const result = heartbeatEmailLaneTenants({ emailCanaryScope, demoOwnerTenantId, denied,
    tenantGate: { tenantAllowlist: new Set(list === 'all' ? [] : list), allowAllTenants: list === 'all', defaultDenied: list.length === 0 } })
  return result && [...result]
}

describe('tenants a mail lane may touch', () => {
  it('is the allowlist, or everybody under allow-all', () => {
    expect(tenants(['a', 'b'])).toEqual(['a', 'b'])
    expect(tenants('all')).toBeNull()
    expect(tenants([])).toEqual([])
  })
  it('is one tenant on Demo, and nobody when the lane is denied or blocked', () => {
    expect(tenants(['owner', 'b'], open, 'owner')).toEqual(['owner'])
    expect(tenants('all', open, 'owner')).toEqual(['owner'])
    expect(tenants(['b'], open, 'owner')).toEqual([])
    expect(tenants(['a'], open, null, true)).toEqual([])
    expect(tenants('all', scope('block_all'))).toEqual([])
  })
  it('admits a canary target only with its messages, exactly like the message fence', () => {
    expect(tenants(['a'], scope('target_cohort', ['m']))).toEqual(['a', 'target'])
    expect(tenants([], scope('target_cohort', ['m']))).toEqual(['target'])
    expect(tenants(['a', 'target'], scope('target_cohort'))).toEqual(['a'])
    expect(tenants(['a', 'target'], scope('target_blocked'))).toEqual(['a'])
    expect(tenants('all', scope('target_blocked'))).toBeNull()
  })
})
