import { beforeEach, describe, it, expect, vi } from 'vitest'
import { getStartOverview } from './start'
import { getAuthenticatedSession, getAuthHeaders } from '../auth-utils'
vi.mock('../api-config', () => ({ getApiBaseUrl: () => 'http://web.local' }))
vi.mock('../auth-utils', () => ({ getAuthenticatedSession: vi.fn(), getAuthHeaders: vi.fn() }))
const A = '11111111-1111-4111-8111-111111111111',
  B = '22222222-2222-4222-8222-222222222222',
  T = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const session = (user = A, token = 'current-token') =>
  ({ user: { id: user }, access_token: token, expires_at: Date.now() / 1000 + 3600 }) as any
beforeEach(() => {
  vi.clearAllMocks()
  vi.stubGlobal(
    'fetch',
    vi.fn(
      async () =>
        new Response('{"version":"v1"}', {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
    )
  )
  vi.mocked(getAuthenticatedSession).mockResolvedValue(session())
  vi.mocked(getAuthHeaders).mockImplementation(async (options) => ({
    Authorization: 'Bearer ' + (await options?.session?.())?.access_token,
    'X-SARA-Tenant-ID': 'old-workspace',
    'Content-Type': 'application/json',
  }))
})
describe('Start transport principal and workspace binding', () => {
  it('reuses an existing fresh auth session and pins the workspace instead of re-entering the browser session lock', async () => {
    await getStartOverview({ scope: { userId: A, tenantId: T }, session: session() })
    expect(getAuthenticatedSession).not.toHaveBeenCalled()
    const headers = new Headers(vi.mocked(fetch).mock.calls[0][1]?.headers)
    expect(headers.get('authorization')).toBe('Bearer current-token')
    expect(headers.get('X-SARA-Tenant-ID')).toBe(T)
  })
  it('cancels a changed actor before any request can populate the wrong cache key', async () => {
    await expect(
      getStartOverview({ scope: { userId: A, tenantId: T }, session: session(B) })
    ).rejects.toMatchObject({ name: 'AbortError' })
    expect(fetch).not.toHaveBeenCalled()
  })
  it('removes an ambient workspace header for a deliberate default-tenant read', async () => {
    await getStartOverview({ scope: { userId: A, tenantId: null }, session: session() })
    expect(new Headers(vi.mocked(fetch).mock.calls[0][1]?.headers).has('X-SARA-Tenant-ID')).toBe(
      false
    )
  })
  it('uses the existing session-refresh reader when the provided token is no longer fresh', async () => {
    await getStartOverview({
      scope: { userId: A, tenantId: T },
      session: { ...session(), expires_at: Date.now() / 1000 - 1 },
    })
    expect(getAuthenticatedSession).toHaveBeenCalledTimes(1)
  })
})
