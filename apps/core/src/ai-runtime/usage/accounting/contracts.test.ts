import { describe, expect, it } from 'vitest'
import { AIUsageAccountingContractError, parseAIUsageAccountingQuery } from './contracts'

const TENANT = '11111111-1111-4111-8111-111111111111'

function raw(extra: Record<string, string> = {}) {
  return {
    from: '2026-07-01T00:00:00.000Z',
    to: '2026-08-01T00:00:00.000Z',
    ...extra,
  }
}

describe('AI usage accounting query contract', () => {
  it('binds tenant queries to the authenticated tenant and rejects tenant selection', () => {
    expect(
      parseAIUsageAccountingQuery({
        raw: raw(),
        scope: 'tenant',
        authenticatedTenantId: TENANT,
      }).tenantId
    ).toBe(TENANT)
    expect(() =>
      parseAIUsageAccountingQuery({
        raw: raw({ tenant_id: '22222222-2222-4222-8222-222222222222' }),
        scope: 'tenant',
        authenticatedTenantId: TENANT,
      })
    ).toThrow(AIUsageAccountingContractError)
  })

  it('allows an explicitly authorized platform query to select one tenant', () => {
    expect(
      parseAIUsageAccountingQuery({
        raw: raw({ tenant_id: TENANT }),
        scope: 'platform',
        authenticatedTenantId: null,
      }).tenantId
    ).toBe(TENANT)
  })

  it('rejects inverted, oversized, and unknown query input', () => {
    for (const invalid of [
      { from: '2026-08-01T00:00:00.000Z', to: '2026-07-01T00:00:00.000Z' },
      { from: '2025-01-01T00:00:00.000Z', to: '2026-08-01T00:00:00.000Z' },
      raw({ unexpected: 'value' }),
    ]) {
      expect(() =>
        parseAIUsageAccountingQuery({
          raw: invalid,
          scope: 'platform',
          authenticatedTenantId: null,
        })
      ).toThrow(AIUsageAccountingContractError)
    }
  })

  it('bounds platform-wide hourly cardinality without restricting day buckets', () => {
    expect(() =>
      parseAIUsageAccountingQuery({
        raw: raw({
          from: '2026-01-01T00:00:00.000Z',
          to: '2026-03-01T00:00:00.000Z',
          bucket: 'hour',
        }),
        scope: 'platform',
        authenticatedTenantId: null,
      })
    ).toThrow('Platform hourly usage query windows cannot exceed 31 days')
    expect(
      parseAIUsageAccountingQuery({
        raw: raw({
          from: '2026-01-01T00:00:00.000Z',
          to: '2026-03-01T00:00:00.000Z',
          bucket: 'day',
        }),
        scope: 'platform',
        authenticatedTenantId: null,
      }).bucket
    ).toBe('day')
  })
})
