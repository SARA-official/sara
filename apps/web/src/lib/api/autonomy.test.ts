import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  getAuthHeaders: vi.fn(async () => ({ authorization: 'Bearer test' })),
}))

vi.mock('../api-config', () => ({ getApiBaseUrl: () => 'https://api.test' }))
vi.mock('../auth-utils', () => ({ getAuthHeaders: mocks.getAuthHeaders }))

import { getApprovals } from './autonomy'

const APPROVAL_ID = '00000000-0000-4000-8000-000000000010'

describe('autonomy approval API', () => {
  beforeEach(() => {
    vi.restoreAllMocks()
    mocks.getAuthHeaders.mockClear()
  })

  it('adds an ID-qualified approval read without changing the existing endpoint', async () => {
    const fetchMock = vi.fn(async () =>
      new Response(JSON.stringify({ approvals: [] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    )
    vi.stubGlobal('fetch', fetchMock)

    await getApprovals({ approval_id: APPROVAL_ID, status: 'pending', limit: 1 })

    expect(fetchMock).toHaveBeenCalledWith(
      `https://api.test/api/approvals?approval_id=${APPROVAL_ID}&status=pending&limit=1`,
      expect.objectContaining({
        cache: 'no-store',
        headers: { authorization: 'Bearer test' },
      })
    )
  })

  it('preserves the unqualified bounded list call for existing consumers', async () => {
    const fetchMock = vi.fn(async () =>
      new Response(JSON.stringify({ approvals: [] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    )
    vi.stubGlobal('fetch', fetchMock)

    await getApprovals({ status: 'pending', limit: 100 })

    expect(fetchMock).toHaveBeenCalledWith(
      'https://api.test/api/approvals?status=pending&limit=100',
      expect.anything()
    )
  })
})
