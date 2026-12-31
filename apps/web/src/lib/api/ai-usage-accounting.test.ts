import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@/lib/api-config', () => ({ getApiBaseUrl: () => 'https://core.example.test' }))
vi.mock('@/lib/auth-utils', () => ({ authFetch: vi.fn() }))

import { authFetch } from '@/lib/auth-utils'
import {
  AIUsageAccountingRequestError,
  buildAIUsageAccountingRequestUrl,
  getAIUsageAccountingCsv,
  getAIUsageAccountingReport,
  type AIUsageAccountingFilters,
} from './ai-usage-accounting'

const filters: AIUsageAccountingFilters = {
  from: '2026-07-01T00:00:00.000Z',
  to: '2026-08-01T00:00:00.000Z',
  bucket: 'day',
  provider: 'openai',
  model: 'gpt-5.4-mini',
  workload: 'chat.core',
  currency: 'usd',
  tenantId: '11111111-1111-4111-8111-111111111111',
  unmatchedLimit: 40,
}

function responseReport(scope: 'tenant' | 'platform', tenantId: string | null) {
  return {
    schema: 'sara.ai-usage-accounting.v1',
    scope,
    query: { tenant_id: tenantId },
    groups: [],
    unmatched_records: [],
    budget_observation: { statuses: [] },
    reservation_observation: { statuses: [] },
    platform_policy: { pricing_versions: [] },
  }
}

describe('AI usage accounting API client', () => {
  beforeEach(() => {
    vi.mocked(authFetch).mockReset()
  })

  it('uses the exact same serialized query for dashboard and CSV export', () => {
    const report = new URL(buildAIUsageAccountingRequestUrl('platform', filters))
    const csv = new URL(buildAIUsageAccountingRequestUrl('platform', filters, 'csv'))

    expect(report.pathname).toBe('/api/admin/usage/ai')
    expect(csv.pathname).toBe('/api/admin/usage/ai/export')
    expect(csv.search).toBe(report.search)
  })

  it('propagates an explicit Admin target and never sends one on tenant scope', () => {
    const admin = new URL(buildAIUsageAccountingRequestUrl('platform', filters))
    const tenant = new URL(buildAIUsageAccountingRequestUrl('tenant', filters))

    expect(admin.searchParams.get('tenant_id')).toBe(filters.tenantId)
    expect(tenant.searchParams.has('tenant_id')).toBe(false)
    expect(admin.searchParams.get('currency')).toBe('USD')
  })

  it('downloads CSV through the authenticated fetch boundary with the server filename', async () => {
    vi.mocked(authFetch).mockResolvedValueOnce(
      new Response('column\r\nvalue', {
        status: 200,
        headers: {
          'content-type': 'text/csv',
          'content-disposition': 'attachment; filename="usage-window.csv"',
          'x-sara-ai-usage-target': 'tenant:11111111-1111-4111-8111-111111111111',
        },
      })
    )

    const result = await getAIUsageAccountingCsv('tenant', filters)

    expect(authFetch).toHaveBeenCalledWith(
      expect.stringContaining('/api/usage/ai/export?'),
      expect.objectContaining({ cache: 'no-store' })
    )
    expect(result.filename).toBe('usage-window.csv')
    expect(await result.blob.text()).toBe('column\r\nvalue')
  })

  it('accepts a report only when the payload and response header confirm the same tenant', async () => {
    vi.mocked(authFetch).mockResolvedValueOnce(
      new Response(
        JSON.stringify(
          responseReport('tenant', '11111111-1111-4111-8111-111111111111')
        ),
        {
          status: 200,
          headers: {
            'content-type': 'application/json',
            'x-sara-ai-usage-target': 'tenant:11111111-1111-4111-8111-111111111111',
          },
        }
      )
    )

    const result = await getAIUsageAccountingReport('tenant', filters)
    expect(result.query.tenant_id).toBe('11111111-1111-4111-8111-111111111111')
  })

  it('requires report and CSV targets to equal the explicitly requested Admin tenant', async () => {
    vi.mocked(authFetch)
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify(
            responseReport('platform', '22222222-2222-4222-8222-222222222222')
          ),
          {
            status: 200,
            headers: {
              'content-type': 'application/json',
              'x-sara-ai-usage-target': 'tenant:22222222-2222-4222-8222-222222222222',
            },
          }
        )
      )
      .mockResolvedValueOnce(
        new Response('csv', {
          status: 200,
          headers: {
            'content-type': 'text/csv',
            'x-sara-ai-usage-target': 'tenant:22222222-2222-4222-8222-222222222222',
          },
        })
      )

    await expect(getAIUsageAccountingReport('platform', filters)).rejects.toMatchObject({
      status: 502,
      code: 'INVALID_AI_USAGE_RESPONSE',
    })
    await expect(getAIUsageAccountingCsv('platform', filters)).rejects.toMatchObject({
      status: 502,
      code: 'INVALID_AI_USAGE_RESPONSE',
    })
  })

  it('rejects tenant-separated rows in a platform-wide aggregate payload', async () => {
    const payload = {
      ...responseReport('platform', null),
      groups: [{ tenant_id: filters.tenantId }],
    }
    vi.mocked(authFetch).mockResolvedValueOnce(
      new Response(JSON.stringify(payload), {
        status: 200,
        headers: {
          'content-type': 'application/json',
          'x-sara-ai-usage-target': 'platform:all',
        },
      })
    )

    await expect(
      getAIUsageAccountingReport('platform', { ...filters, tenantId: null })
    ).rejects.toMatchObject({ status: 502, code: 'INVALID_AI_USAGE_RESPONSE' })
  })

  it.each([401, 403])('preserves %i authorization failures for deterministic UI states', async (status) => {
    vi.mocked(authFetch).mockResolvedValueOnce(
      new Response(JSON.stringify({ error: 'Access denied', code: 'ACCESS_DENIED' }), {
        status,
        headers: { 'content-type': 'application/json' },
      })
    )

    await expect(getAIUsageAccountingReport('tenant', filters)).rejects.toEqual(
      expect.objectContaining<Partial<AIUsageAccountingRequestError>>({
        status,
        code: 'ACCESS_DENIED',
      })
    )
  })
})
