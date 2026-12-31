import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { getAuthHeaders } from '@/lib/auth-utils'
import { getIntegrationsVisibility } from './integrations'

vi.mock('@/lib/auth-utils', () => ({ getAuthHeaders: vi.fn() }))

const fetchMock = vi.fn()

beforeEach(() => {
  vi.clearAllMocks()
  vi.stubGlobal('fetch', fetchMock)
})

afterEach(() => {
  vi.useRealTimers()
})

describe('integration visibility request', () => {
  it('bounds authentication-header acquisition before fetch', async () => {
    vi.useFakeTimers()
    vi.mocked(getAuthHeaders).mockReturnValue(new Promise(() => undefined))

    const request = getIntegrationsVisibility(30, { timeoutMs: 100 })
    const rejection = expect(request).rejects.toThrow('Loading integration visibility timed out')
    await vi.advanceTimersByTimeAsync(100)

    await rejection
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('rejects a pre-aborted caller before acquiring authentication headers', async () => {
    const controller = new AbortController()
    controller.abort()

    await expect(
      getIntegrationsVisibility(30, { signal: controller.signal })
    ).rejects.toMatchObject({ name: 'AbortError' })
    expect(getAuthHeaders).not.toHaveBeenCalled()
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('preserves a structured server error message', async () => {
    vi.mocked(getAuthHeaders).mockResolvedValue({})
    fetchMock.mockResolvedValue({
      ok: false,
      status: 503,
      json: async () => ({ error: 'Visibility projection unavailable.' }),
    })

    await expect(getIntegrationsVisibility()).rejects.toThrow('Visibility projection unavailable.')
  })
})
