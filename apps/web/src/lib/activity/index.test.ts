import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const getAuthenticatedAuthHeaders = vi.hoisted(() => vi.fn())

vi.mock('@/lib/api-config', () => ({
  getApiBaseUrl: () => 'https://dev.hosted-sara.example',
}))

vi.mock('@/lib/auth-utils', () => ({
  getAuthenticatedAuthHeaders,
}))

async function loadActivityModule() {
  return import('./index')
}

describe('activity event authentication', () => {
  beforeEach(() => {
    vi.resetModules()
    vi.useFakeTimers()
    getAuthenticatedAuthHeaders.mockReset()
    window.localStorage.clear()
    window.sessionStorage.clear()
  })

  afterEach(() => {
    vi.clearAllTimers()
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  it('keeps queued events local when no authenticated session is available', async () => {
    getAuthenticatedAuthHeaders.mockResolvedValue(null)
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)
    const { flushActivityEvents, trackEvent } = await loadActivityModule()

    trackEvent({ eventType: 'surface.opened', action: 'opened' })
    await flushActivityEvents()

    expect(fetchMock).not.toHaveBeenCalled()
    expect(getAuthenticatedAuthHeaders).toHaveBeenCalledOnce()
  })

  it('refreshes once and retries a batch after Core rejects a stale token', async () => {
    getAuthenticatedAuthHeaders
      .mockResolvedValueOnce({
        'Content-Type': 'application/json',
        Authorization: 'Bearer stale-token',
      })
      .mockResolvedValueOnce({
        'Content-Type': 'application/json',
        Authorization: 'Bearer refreshed-token',
      })
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(new Response(null, { status: 401 }))
      .mockResolvedValueOnce(new Response(null, { status: 201 }))
    vi.stubGlobal('fetch', fetchMock)
    const { flushActivityEvents, trackEvent } = await loadActivityModule()

    trackEvent({ eventType: 'surface.opened', action: 'opened' })
    await flushActivityEvents()

    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(getAuthenticatedAuthHeaders).toHaveBeenNthCalledWith(2, { forceRefresh: true })
    expect(new Headers(fetchMock.mock.calls[1][1]?.headers).get('Authorization')).toBe(
      'Bearer refreshed-token'
    )
  })

  it('does not repeatedly send a batch for the same rejected refreshed token', async () => {
    const refreshedHeaders = {
      'Content-Type': 'application/json',
      Authorization: 'Bearer refreshed-token',
    }
    getAuthenticatedAuthHeaders
      .mockResolvedValueOnce({
        'Content-Type': 'application/json',
        Authorization: 'Bearer stale-token',
      })
      .mockResolvedValue(refreshedHeaders)
    const fetchMock = vi.fn().mockResolvedValue(new Response(null, { status: 401 }))
    vi.stubGlobal('fetch', fetchMock)
    const { flushActivityEvents, trackEvent } = await loadActivityModule()

    trackEvent({ eventType: 'surface.opened', action: 'opened' })
    await flushActivityEvents()
    await flushActivityEvents()

    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(getAuthenticatedAuthHeaders).toHaveBeenCalledTimes(3)
  })
})
