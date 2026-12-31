import { beforeEach, describe, expect, it, vi } from 'vitest'
import { authFetch } from '@/lib/auth-utils'
import { getPlatformAdminCapability, listPlatformAdminTenants } from './platform-admin'

vi.mock('@/lib/api-config', () => ({
  getApiBaseUrl: () => 'https://core.example.test',
}))
vi.mock('@/lib/auth-utils', () => ({
  authFetch: vi.fn(),
}))

describe('platform Admin API client', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('derives navigation capability from the server-authoritative /api/me response', async () => {
    vi.mocked(authFetch).mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ platform_admin: true }),
    } as Response)

    await expect(getPlatformAdminCapability()).resolves.toEqual({ platformAdmin: true })
    expect(authFetch).toHaveBeenCalledWith(
      'https://core.example.test/api/me',
      expect.objectContaining({
        cache: 'no-store',
      })
    )
  })

  it('projects tenant responses to the minimal target selector shape', async () => {
    vi.mocked(authFetch).mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => [
        { id: 'tenant-1', name: 'Acme', settings: { should_not_escape: true } },
        { id: '', name: 'Invalid' },
      ],
    } as Response)

    await expect(listPlatformAdminTenants()).resolves.toEqual([{ id: 'tenant-1', name: 'Acme' }])
    expect(authFetch).toHaveBeenCalledWith(
      'https://core.example.test/api/admin/tenants/selector',
      expect.objectContaining({ cache: 'no-store' })
    )
  })
})
