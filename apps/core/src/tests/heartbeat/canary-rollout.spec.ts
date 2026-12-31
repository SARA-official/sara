import { describe, it, expect } from 'vitest'
import { isTenantAllowedByCanary, parseTenantAllowlist } from '../../heartbeat/rollout'

describe('Heartbeat canary rollout helpers', () => {
  it('allows all tenants when allowlist is empty', () => {
    expect(isTenantAllowedByCanary({ tenantId: 't1', allowlistRaw: '' })).toBe(true)
    expect(isTenantAllowedByCanary({ tenantId: 't1', allowlistRaw: undefined })).toBe(true)
  })

  it('restricts to explicit tenant allowlist', () => {
    expect(isTenantAllowedByCanary({ tenantId: 't1', allowlistRaw: 't1,t2' })).toBe(true)
    expect(isTenantAllowedByCanary({ tenantId: 't3', allowlistRaw: 't1,t2' })).toBe(false)
  })

  it('parses and trims allowlist values', () => {
    const set = parseTenantAllowlist(' t1, t2 ,, t3 ')
    expect(Array.from(set)).toEqual(['t1', 't2', 't3'])
  })
})
