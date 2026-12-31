import { beforeEach, describe, expect, it, vi } from 'vitest'

interface MockSessionResult {
  data: {
    session: {
      access_token: string
      expires_at?: number
      user: { id: string }
    } | null
  }
  error: { message: string } | null
}

const getSession = vi.hoisted(() =>
  vi.fn<[], Promise<MockSessionResult>>(async () => ({
    data: { session: { access_token: 'test-token', user: { id: 'user-1' } } },
    error: null,
  }))
)
const refreshSession = vi.hoisted(() =>
  vi.fn<[], Promise<MockSessionResult>>(async () => ({
    data: { session: { access_token: 'refreshed-token', user: { id: 'user-1' } } },
    error: null,
  }))
)

vi.mock('./supabase/client', () => ({
  supabase: () => ({ auth: { getSession, refreshSession } }),
}))

vi.mock('./locale-cookie', () => ({
  readLocaleCookie: () => null,
  resolveClientTimezone: () => 'Europe/Vienna',
}))

import {
  authFetch,
  createSessionMemo,
  getAuthenticatedAuthHeaders,
  getAuthenticatedSession,
} from './auth-utils'

describe('authFetch', () => {
  beforeEach(() => {
    vi.restoreAllMocks()
    getSession.mockResolvedValue({
      data: { session: { access_token: 'test-token', user: { id: 'user-1' } } },
      error: null,
    })
    refreshSession.mockResolvedValue({
      data: { session: { access_token: 'refreshed-token', user: { id: 'user-1' } } },
      error: null,
    })
  })

  it('returns no authenticated headers when no session exists', async () => {
    getSession.mockResolvedValue({ data: { session: null }, error: null })

    await expect(getAuthenticatedAuthHeaders()).resolves.toBeNull()
    expect(refreshSession).not.toHaveBeenCalled()
  })

  it('refreshes a session that is near expiry before returning headers', async () => {
    getSession.mockResolvedValue({
      data: {
        session: {
          access_token: 'stale-token',
          expires_at: Math.floor(Date.now() / 1000) + 10,
          user: { id: 'user-1' },
        },
      },
      error: null,
    })

    await expect(getAuthenticatedAuthHeaders()).resolves.toEqual({
      'Content-Type': 'application/json',
      Authorization: 'Bearer refreshed-token',
      'X-User-Timezone': 'Europe/Vienna',
    })
    expect(refreshSession).toHaveBeenCalledOnce()
  })

  it('fails closed when a forced refresh cannot produce a session', async () => {
    refreshSession.mockResolvedValue({
      data: { session: null },
      error: { message: 'refresh rejected' },
    })

    await expect(getAuthenticatedSession({ forceRefresh: true })).resolves.toBeNull()
  })

  it('does not label a bodyless authenticated POST as JSON', async () => {
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response(null, { status: 204 }))

    await authFetch('/api/user/api-keys/key-1/test', { method: 'POST' })

    const [, request] = fetchMock.mock.calls[0]
    const headers = new Headers(request?.headers)
    expect(headers.get('Authorization')).toBe('Bearer test-token')
    expect(headers.has('Content-Type')).toBe(false)
  })

  it('injects the user-scoped active workspace header', async () => {
    localStorage.setItem('sara.active-workspace:user-1', 'tenant-2')
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response(null, { status: 204 }))

    await authFetch('/api/tasks')

    const headers = new Headers(fetchMock.mock.calls[0][1]?.headers)
    expect(headers.get('X-SARA-Tenant-ID')).toBe('tenant-2')
    localStorage.removeItem('sara.active-workspace:user-1')
  })

  it('always announces the resolved settings-or-device timezone to Core', async () => {
    await expect(getAuthenticatedAuthHeaders()).resolves.toMatchObject({
      'X-User-Timezone': 'Europe/Vienna',
    })
  })

  it('keeps the legacy JSON default when a request has a body', async () => {
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response(null, { status: 204 }))

    await authFetch('/api/user/preferences', {
      method: 'PUT',
      body: JSON.stringify({ enabled: true }),
    })

    const [, request] = fetchMock.mock.calls[0]
    const headers = new Headers(request?.headers)
    expect(headers.get('Content-Type')).toBe('application/json')
  })

  it('preserves an explicit caller content type on a bodyless request', async () => {
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response(null, { status: 204 }))

    await authFetch('/api/custom-action', {
      method: 'POST',
      headers: { 'Content-Type': 'application/custom' },
    })

    const [, request] = fetchMock.mock.calls[0]
    const headers = new Headers(request?.headers)
    expect(headers.get('Content-Type')).toBe('application/custom')
  })
})

describe('createSessionMemo', () => {
  beforeEach(() => {
    vi.restoreAllMocks()
    getSession.mockResolvedValue({
      data: { session: { access_token: 'test-token', user: { id: 'user-1' } } },
      error: null,
    })
  })

  it('fetches the real session at most once, however many times the getter is called', async () => {
    const sessionGetter = createSessionMemo()

    const [first, second, third] = await Promise.all([
      sessionGetter(),
      sessionGetter(),
      sessionGetter(),
    ])

    expect(getSession).toHaveBeenCalledTimes(1)
    expect(first).toBe(second)
    expect(second).toBe(third)
  })

  it('lets getAuthenticatedSession/getAuthHeaders reuse a supplied session getter', async () => {
    const sessionGetter = createSessionMemo()

    await getAuthenticatedSession({ session: sessionGetter })
    await getAuthenticatedAuthHeaders({ session: sessionGetter })

    expect(getSession).toHaveBeenCalledTimes(1)
  })

  it('never lets a forced refresh be served from the memo', async () => {
    const sessionGetter = createSessionMemo()
    await sessionGetter()

    await getAuthenticatedSession({ session: sessionGetter, forceRefresh: true })

    expect(refreshSession).toHaveBeenCalledOnce()
  })

  it('starts a fresh fetch for every new memo instance -- nothing survives between them', async () => {
    const first = createSessionMemo()
    await first()
    const second = createSessionMemo()
    await second()

    expect(getSession).toHaveBeenCalledTimes(2)
  })
})

describe('a session lookup that loses the auth lock', () => {
  beforeEach(() => {
    vi.restoreAllMocks()
    getSession.mockReset()
  })

  it('asks again instead of failing the request on an AbortError', async () => {
    getSession
      .mockRejectedValueOnce(new DOMException('signal is aborted without reason', 'AbortError'))
      .mockResolvedValueOnce({
        data: { session: { access_token: 'test-token', user: { id: 'user-1' } } },
        error: null,
      })

    await expect(getAuthenticatedSession()).resolves.toMatchObject({ access_token: 'test-token' })
    expect(getSession).toHaveBeenCalledTimes(2)
  })

  it('surfaces the abort once the bounded retries are spent', async () => {
    const abort = new DOMException('signal is aborted without reason', 'AbortError')
    getSession.mockRejectedValue(abort)

    await expect(getAuthenticatedSession()).rejects.toBe(abort)
    expect(getSession).toHaveBeenCalledTimes(4)
  })

  it('does not retry a failure that is not an abort', async () => {
    const boom = new Error('boom')
    getSession.mockRejectedValue(boom)

    await expect(getAuthenticatedSession()).rejects.toBe(boom)
    expect(getSession).toHaveBeenCalledTimes(1)
  })
})
