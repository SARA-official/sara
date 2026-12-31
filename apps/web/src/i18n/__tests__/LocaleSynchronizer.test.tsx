import { act, render, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { LocaleSynchronizer } from '../LocaleSynchronizer'

const state = vi.hoisted(() => ({
  authFetch: vi.fn(),
  cookie: 'en',
  timezoneCookie: null as string | null,
  refresh: vi.fn(),
  user: { id: 'user-1' } as { id: string } | null,
}))

vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: state.refresh }) }))
vi.mock('@/lib/supabase/auth-context', () => ({
  useAuth: () => ({ user: state.user, loading: false }),
}))
vi.mock('@/lib/auth-utils', () => ({ authFetch: state.authFetch }))
vi.mock('@/lib/api-config', () => ({ getApiBaseUrl: () => '' }))
vi.mock('@/lib/locale-cookie', () => ({
  readLocaleCookie: () => state.cookie,
  writeLocaleCookie: (locale: string) => {
    state.cookie = locale
  },
  readTimezoneCookie: () => state.timezoneCookie,
  writeTimezoneCookie: (timeZone: string) => {
    state.timezoneCookie = timeZone
  },
  clearTimezoneCookie: () => {
    state.timezoneCookie = null
  },
}))

function renderSynchronizer() {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return render(<LocaleSynchronizer />, {
    wrapper: ({ children }) => (
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    ),
  })
}

describe('LocaleSynchronizer', () => {
  beforeEach(() => {
    state.cookie = 'en'
    state.timezoneCookie = null
    state.user = { id: 'user-1' }
    state.refresh.mockReset()
    state.authFetch.mockReset().mockResolvedValue({
      ok: true,
      json: async () => ({ data: { ui_locale: 'de' } }),
    })
  })

  it('uses the bodyless authenticated request helper', async () => {
    renderSynchronizer()
    await waitFor(() => expect(state.authFetch).toHaveBeenCalledTimes(1))

    expect(state.authFetch).toHaveBeenCalledWith('/api/user/preferences', {
      cache: 'no-store',
    })
  })

  it('reuses the cached preferences when the same user signs in again', async () => {
    const view = renderSynchronizer()
    await waitFor(() => expect(state.cookie).toBe('de'))

    state.user = null
    view.rerender(<LocaleSynchronizer />)
    await act(async () => undefined)
    state.user = { id: 'user-1' }
    view.rerender(<LocaleSynchronizer />)
    await act(async () => undefined)

    expect(state.authFetch).toHaveBeenCalledTimes(1)
  })

  it('ignores a stale response when the authenticated user changes', async () => {
    let resolveFirst!: (value: Response | PromiseLike<Response>) => void
    let resolveSecond!: (value: Response | PromiseLike<Response>) => void
    state.authFetch
      .mockReset()
      .mockImplementationOnce(() => new Promise<Response>((resolve) => (resolveFirst = resolve)))
      .mockImplementationOnce(() => new Promise<Response>((resolve) => (resolveSecond = resolve)))

    const view = renderSynchronizer()
    state.user = { id: 'user-2' }
    view.rerender(<LocaleSynchronizer />)

    resolveSecond({
      ok: true,
      json: async () => ({ data: { ui_locale: 'de' } }),
    } as Response)
    await waitFor(() => expect(state.cookie).toBe('de'))
    resolveFirst({
      ok: true,
      json: async () => ({ data: { ui_locale: 'en' } }),
    } as Response)
    await act(async () => undefined)

    expect(state.cookie).toBe('de')
    expect(state.refresh).toHaveBeenCalledTimes(1)
  })

  it('does not request preferences while unauthenticated', async () => {
    state.user = null
    renderSynchronizer()
    await act(async () => undefined)

    expect(state.authFetch).not.toHaveBeenCalled()
  })

  it('brings the account timezone to this device and refreshes once for both settings', async () => {
    state.authFetch.mockResolvedValue({
      ok: true,
      json: async () => ({
        data: {
          ui_locale: 'de',
          additional_preferences: { locale: { time_zone: 'Europe/Vienna' } },
        },
      }),
    })

    renderSynchronizer()
    await waitFor(() => expect(state.timezoneCookie).toBe('Europe/Vienna'))

    expect(state.timezoneCookie).toBe('Europe/Vienna')
    expect(state.cookie).toBe('de')
    expect(state.refresh).toHaveBeenCalledTimes(1)
  })

  it('clears a device override the account no longer carries', async () => {
    state.cookie = 'de'
    state.timezoneCookie = 'Europe/Vienna'
    state.authFetch.mockResolvedValue({
      ok: true,
      json: async () => ({ data: { ui_locale: 'de', additional_preferences: {} } }),
    })

    renderSynchronizer()
    await waitFor(() => expect(state.timezoneCookie).toBeNull())

    expect(state.timezoneCookie).toBeNull()
    expect(state.refresh).toHaveBeenCalledTimes(1)
  })

  it('does not refresh when neither the locale nor the timezone differs', async () => {
    state.cookie = 'de'
    state.timezoneCookie = 'Europe/Vienna'
    state.authFetch.mockResolvedValue({
      ok: true,
      json: async () => ({
        data: {
          ui_locale: 'de',
          additional_preferences: { locale: { time_zone: 'Europe/Vienna' } },
        },
      }),
    })

    renderSynchronizer()
    await waitFor(() => expect(state.authFetch).toHaveBeenCalledTimes(1))
    await act(async () => undefined)

    expect(state.refresh).not.toHaveBeenCalled()
  })

  it('reconciles the database locale and refreshes only once across rerenders', async () => {
    const view = renderSynchronizer()
    await waitFor(() => expect(state.cookie).toBe('de'))
    view.rerender(<LocaleSynchronizer />)
    await act(async () => undefined)

    expect(state.cookie).toBe('de')
    expect(state.refresh).toHaveBeenCalledTimes(1)
    expect(state.authFetch).toHaveBeenCalledTimes(1)
  })
})
