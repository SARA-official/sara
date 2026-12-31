import { describe, expect, it, vi } from 'vitest'
import { modelRuntimeCache } from '../ai-runtime/ModelRuntimeCache'
import { policyRowMatchesUrl, ProviderEgressPolicyService } from './ProviderEgressPolicyService'

const row = {
  id: 'policy-a',
  tenant_id: 'tenant-a',
  scheme: 'http:' as const,
  hostname: 'internal.example',
  port: '8080',
  path_prefix: '/v1',
  allow_private_network: true,
  forward_credentials: true,
  pinned_addresses: ['10.0.0.10'],
  expires_at: new Date(Date.now() + 60_000),
  enabled: true,
}

describe('provider endpoint policy matching', () => {
  it('matches exact scheme, host, port and bounded path prefix', () => {
    expect(policyRowMatchesUrl(row, new URL('http://internal.example:8080/v1/models'))).toBe(true)
    expect(policyRowMatchesUrl(row, new URL('https://internal.example:8080/v1/models'))).toBe(false)
    expect(policyRowMatchesUrl(row, new URL('http://other.example:8080/v1/models'))).toBe(false)
    expect(policyRowMatchesUrl(row, new URL('http://internal.example:8080/admin'))).toBe(false)
  })

  it('fails closed for expired or disabled rows', () => {
    expect(
      policyRowMatchesUrl({ ...row, enabled: false }, new URL('http://internal.example:8080/v1'))
    ).toBe(false)
    expect(
      policyRowMatchesUrl(
        { ...row, expires_at: new Date(0) },
        new URL('http://internal.example:8080/v1')
      )
    ).toBe(false)
  })
})


describe('endpoint authority with a request-memoized configuration revision', () => {
  it('freshly detects null-to-policy, changed authority, disable/delete and wall-clock expiry', async () => {
    let current: typeof row | null = null
    const queries: Array<Array<[string, string, unknown]>> = []
    const db = { selectFrom: () => {
      const filters: Array<[string, string, unknown]> = []
      const query: any = { selectAll: () => query, orderBy: () => query,
        where: (column: string, op: string, value: unknown) => { filters.push([column, op, value]); return query },
        execute: async () => {
          queries.push(filters)
          return current && filters.every(([column, op, value]) => op === '>'
            ? new Date((current as any)[column]).getTime() > new Date(value as any).getTime()
            : (current as any)[column] === value) ? [structuredClone(current)] : []
        } }
      return query
    } }
    let stored: any, seeded = false
    const cache = vi.spyOn(modelRuntimeCache, 'read').mockImplementation(async (input: any) => {
      if (seeded && await input.valid(stored)) return structuredClone(stored)
      stored = structuredClone(await input.load()); seeded = true; return structuredClone(stored)
    })
    const service = new ProviderEgressPolicyService(db as never)
    const resolve = () => service.resolveForTenant('tenant-a', 'http://internal.example:8080/v1/models')
    try {
      expect(await resolve()).toBeNull()
      current = { ...row, expires_at: new Date(Date.now() + 60_000) }
      expect(await resolve()).toMatchObject({ id: 'policy-a', forwardCredentials: true })
      current = { ...current, forward_credentials: false, pinned_addresses: ['10.0.0.11'] }
      expect(await resolve()).toMatchObject({ forwardCredentials: false, pinnedAddresses: ['10.0.0.11'] })
      current = { ...current, enabled: false }
      expect(await resolve()).toBeNull()
      current = { ...current, enabled: true }
      expect(await resolve()).toMatchObject({ id: 'policy-a' })
      current = { ...current, expires_at: new Date(0) }
      expect(await resolve()).toBeNull()
      current = { ...current, expires_at: new Date(Date.now() + 60_000) }
      expect(await resolve()).toMatchObject({ id: 'policy-a' })
      current = null
      expect(await resolve()).toBeNull()
      expect(queries.every(filters => filters.some(([key, , value]) => key === 'tenant_id' && value === 'tenant-a'))).toBe(true)
    } finally { cache.mockRestore() }
  })
})
