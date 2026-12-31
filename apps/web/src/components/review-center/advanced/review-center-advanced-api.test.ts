import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  confirmCapabilityChange,
  confirmGovernedAction,
  getPlatformCapabilityDetail,
  isGovernanceCatalogUnavailable,
  listPlatformCapabilities,
  listQualitySummarySelectors,
  previewCapabilityChange,
  previewGovernedAction,
  ReviewCenterAdvancedRequestError,
  searchAtomicUnits,
} from '@/lib/api/review-center-advanced'

vi.mock('@/lib/api-config', () => ({ getApiBaseUrl: () => 'https://api.test' }))
vi.mock('@/lib/auth-utils', () => ({ getAuthHeaders: vi.fn().mockResolvedValue({}) }))

const fetchMock = vi.fn()

beforeEach(() => {
  fetchMock.mockReset()
  vi.stubGlobal('fetch', fetchMock)
})

describe('advanced Review Center API contracts', () => {
  it('uses tenant-scoped quality selectors and bounded Atomic Unit object search', async () => {
    fetchMock
      .mockResolvedValueOnce(
        response({
          schema: 'sara.review-center.quality-list.v1',
          items: [],
          limitations: [],
        })
      )
      .mockResolvedValueOnce(
        response({
          schema: 'sara.review-center.atomic-units.v1',
          items: [],
          page: { nextCursor: null, limit: 25 },
          limitations: [],
        })
      )

    await listQualitySummarySelectors({ tenantId: 'tenant-1' })
    await searchAtomicUnits(
      { query: 'Acme and contacts', cursor: 'next-page', limit: 25 },
      { tenantId: 'tenant-1' }
    )

    expect(fetchMock.mock.calls[0][0]).toBe('https://api.test/api/review-center/quality')
    expect(headersAt(0).get('x-sara-tenant-id')).toBe('tenant-1')
    expect(fetchMock.mock.calls[1][0]).toBe(
      'https://api.test/api/review-center/atomic-units?query=Acme+and+contacts&cursor=next-page&limit=25'
    )
    expect(headersAt(1).get('x-sara-tenant-id')).toBe('tenant-1')
  })

  it('preserves the fail-closed governance catalog prerequisite response', async () => {
    fetchMock.mockResolvedValueOnce({
      ok: false,
      status: 409,
      json: async () => ({
        error: {
          code: 'GOVERNANCE_CATALOG_UNAVAILABLE',
          message: 'A persisted catalog head is required.',
        },
      }),
    })

    const request = listQualitySummarySelectors({ tenantId: 'tenant-1' })
    await expect(request).rejects.toMatchObject({
      status: 409,
      code: 'GOVERNANCE_CATALOG_UNAVAILABLE',
    })
    await request.catch((error: unknown) => {
      expect(error).toBeInstanceOf(ReviewCenterAdvancedRequestError)
      expect(isGovernanceCatalogUnavailable(error)).toBe(true)
    })
  })

  it('previews Atomic Unit actions with opaque targets and confirms with token only', async () => {
    fetchMock
      .mockResolvedValueOnce(
        response({
          schema: 'sara.review-center.governed-action-preview.v1',
          token: 'opaque-action-token',
        })
      )
      .mockResolvedValueOnce(response({ schema: 'sara.review-center.governed-action-result.v1' }))

    await previewGovernedAction(
      {
        action: 'promote_scope',
        targetReference: 'opaque-target-reference',
        proposedScope: { scope: 'All verified customer records' },
      },
      { tenantId: 'tenant-1' }
    )
    await confirmGovernedAction('opaque-action-token', { tenantId: 'tenant-1' })

    expect(fetchMock.mock.calls[0][0]).toBe(
      'https://api.test/api/review-center/atomic-units/actions/preview'
    )
    expect(bodyAt(0)).toEqual({
      action: 'promote_scope',
      targetReference: 'opaque-target-reference',
      proposedScope: { scope: 'All verified customer records' },
    })
    expect(fetchMock.mock.calls[1][0]).toBe(
      'https://api.test/api/review-center/atomic-units/actions/confirm'
    )
    expect(bodyAt(1)).toEqual({ token: 'opaque-action-token' })
  })

  it('passes tenant scope on every capability request and reason only on confirm', async () => {
    fetchMock
      .mockResolvedValueOnce(response({ schema: 'sara.review-center.capabilities.v1', items: [] }))
      .mockResolvedValueOnce(response({ schema: 'sara.review-center.capability.v1' }))
      .mockResolvedValueOnce(
        response({ schema: 'sara.review-center.capability-change-preview.v1' })
      )
      .mockResolvedValueOnce(response({ applied: true }))

    await listPlatformCapabilities('tenant-1')
    await getPlatformCapabilityDetail('opaque-capability', 'tenant-1')
    await previewCapabilityChange('opaque-capability', { kind: 'fallback_restore' }, 'tenant-1')
    await confirmCapabilityChange(
      'preview-token',
      'preview-revision',
      'Restore the exact fallback after incident review.',
      'tenant-1'
    )

    for (let index = 0; index < 4; index += 1) {
      expect(headersAt(index).get('x-sara-tenant-id')).toBe('tenant-1')
    }
    expect(bodyAt(2)).toEqual({ kind: 'fallback_restore' })
    expect(bodyAt(3)).toEqual({
      token: 'preview-token',
      revision: 'preview-revision',
      reason: 'Restore the exact fallback after incident review.',
    })
  })
})

function response(payload: unknown): Pick<Response, 'ok' | 'json'> {
  return { ok: true, json: async () => payload }
}

function headersAt(index: number): Headers {
  return fetchMock.mock.calls[index][1].headers as Headers
}

function bodyAt(index: number): unknown {
  return JSON.parse(fetchMock.mock.calls[index][1].body as string)
}
