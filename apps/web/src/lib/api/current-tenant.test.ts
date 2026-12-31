import { afterEach, describe, expect, it, vi } from 'vitest'

import { getCurrentTenant } from './current-tenant'

vi.mock('../api-config', () => ({ getApiBaseUrl: () => 'https://core.example.test' }))
vi.mock('../auth-utils', () => ({ getAuthHeaders: async () => ({}) }))

describe('getCurrentTenant', () => {
  afterEach(() => {
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  it('keeps the normal unauthenticated transition out of the dev error overlay', async () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: false,
        status: 401,
      })
    )

    await expect(getCurrentTenant()).resolves.toBeNull()
    expect(consoleError).not.toHaveBeenCalled()
  })

  it('keeps unexpected tenant endpoint failures visible', async () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: false,
        status: 503,
      })
    )

    await expect(getCurrentTenant()).resolves.toBeNull()
    expect(consoleError).toHaveBeenCalledWith('Failed to fetch current tenant (503)')
  })
})
