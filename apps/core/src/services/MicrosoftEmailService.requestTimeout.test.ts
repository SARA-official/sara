import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ResponseType } from '@microsoft/microsoft-graph-client'

const protectedFetch = vi.hoisted(() => vi.fn())
vi.mock('../config/database', () => ({ getDatabase: () => ({}) }))
vi.mock('./providerEgress', () => ({ providerFetch: protectedFetch, ProviderEgressError: class extends Error {} }))
import { createMicrosoftGraphClient, createProtectedMicrosoftMailClient, MICROSOFT_GRAPH_REQUEST_TIMEOUT_MS } from './MicrosoftEmailService'

const path = '/me/calendars/calendar-secret/events/event-secret/instances?$skiptoken=cursor-secret'
const fakeFetch = vi.fn()
const json = (value: unknown, status = 200, headers: Record<string, string> = {}) => new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json', ...headers } })
function stalled(_request: any, options: RequestInit) {
  return new Promise<Response>((_resolve, reject) => options.signal!.addEventListener('abort', () => reject(options.signal!.reason), { once: true }))
}
function pendingBody(_request: any, options: RequestInit) {
  return Promise.resolve(new Response(new ReadableStream({ start(controller) {
    options.signal!.addEventListener('abort', () => controller.error(options.signal!.reason), { once: true })
  } }), { headers: { 'content-type': 'application/json' } }))
}
beforeEach(() => { vi.useFakeTimers(); fakeFetch.mockReset(); protectedFetch.mockReset(); vi.stubGlobal('fetch', fakeFetch) })
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals() })

describe('real SDK Microsoft HTTP request deadline', () => {
  it.each([stalled, pendingBody])('aborts stalled headers/body at30s with safe endpoint and visible cause', async transport => {
    expect(MICROSOFT_GRAPH_REQUEST_TIMEOUT_MS).toBe(30_000)
    fakeFetch.mockImplementation(transport)
    const result = createMicrosoftGraphClient('access-secret').api(path).get().catch(error => error)
    await vi.advanceTimersByTimeAsync(29_999)
    const signal = fakeFetch.mock.calls[0][1].signal as AbortSignal
    expect(signal.aborted).toBe(false)
    await vi.advanceTimersByTimeAsync(1)
    const error = await result
    expect(signal.aborted).toBe(true)
    expect(error.message).toContain('30000ms/30s')
    expect(error.message).toContain('endpoint=https://graph.microsoft.com/v1.0/me/calendars/:id/events/:id/instances')
    expect(error.message).toContain('cause=TimeoutError')
    expect(JSON.stringify(error)).not.toMatch(/cursor-secret|access-secret|calendar-secret|event-secret/)
    expect(vi.getTimerCount()).toBe(0)
  })
  it('retains native retries with a fresh signal per attempt and the whole response body', async () => {
    fakeFetch.mockResolvedValueOnce(json({ error: { code: 'TooManyRequests' } }, 429, { 'retry-after': '0' }))
      .mockResolvedValueOnce(json({ value: [{ id: 'one' }, { id: 'last' }] }))
    const result = createMicrosoftGraphClient('token').api('/me/events').get()
    await vi.runAllTimersAsync()
    expect(await result).toEqual({ value: [{ id: 'one' }, { id: 'last' }] })
    expect(fakeFetch).toHaveBeenCalledTimes(2)
    expect(fakeFetch.mock.calls[0][1].signal).not.toBe(fakeFetch.mock.calls[1][1].signal)
    for (const [, options] of fakeFetch.mock.calls) expect(options.signal.aborted).toBe(false)
    expect(vi.getTimerCount()).toBe(0)
  })
  it('honors caller abort and cancels the in-flight request before its own deadline', async () => {
    fakeFetch.mockImplementation(stalled)
    const caller = new AbortController()
    const result = createMicrosoftGraphClient('token').api('/me/events').options({ signal: caller.signal }).get().catch(error => error)
    await vi.advanceTimersByTimeAsync(0)
    caller.abort(new DOMException('cancel-secret', 'AbortError'))
    const error = await result
    expect(error.message).toContain('aborted by caller')
    expect(error.message).toContain('cause=AbortError')
    expect(error.message).not.toContain('cancel-secret')
    expect(fakeFetch.mock.calls[0][1].signal.aborted).toBe(true)
    expect(vi.getTimerCount()).toBe(0)
  })
  it('keeps nested cause codes in the notification message without native messages/query/credentials', async () => {
    const inner = Object.assign(new Error('nested-secret?token=secret'), { code: 'UND_ERR_CONNECT_TIMEOUT' })
    fakeFetch.mockRejectedValue(new TypeError('fetch failed https://user:password@host/?secret=token', { cause: inner }))
    const error = await createMicrosoftGraphClient('access-secret').api(path).get().catch(error => error)
    expect(error.message).toContain('cause=TypeError>UND_ERR_CONNECT_TIMEOUT')
    expect(error.message.length).toBeLessThan(500)
    expect(JSON.stringify(error)).not.toMatch(/nested-secret|password|cursor-secret|access-secret|calendar-secret|event-secret/)
    expect(JSON.parse(error.body).cause.cause.code).toBe('UND_ERR_CONNECT_TIMEOUT')
  })
  it('preserves raw response metadata/status/headers and null body statuses', async () => {
    const response = json({ ok: true }, 201, { 'x-provider-header': 'retained' })
    Object.defineProperties(response, { url: { value: 'https://graph.microsoft.com/v1.0/me/events' }, type: { value: 'basic' }, redirected: { value: true } })
    fakeFetch.mockResolvedValueOnce(response).mockResolvedValueOnce(new Response(null, { status: 204 }))
    const client = createMicrosoftGraphClient('token')
    const result = await client.api('/me/events').responseType(ResponseType.RAW).get()
    expect(result.status).toBe(201); expect(result.url).toBe(response.url); expect(result.type).toBe('basic'); expect(result.redirected).toBe(true)
    expect(result.headers.get('x-provider-header')).toBe('retained')
    expect(await result.json()).toEqual({ ok: true })
    const empty = await client.api('/me/events').responseType(ResponseType.RAW).get()
    expect(empty.status).toBe(204); expect(empty.body).toBeNull()
  })
  it('retains the shorter exact-read deadline and fixed scoped provider policy', async () => {
    protectedFetch.mockImplementation(stalled)
    const client = createProtectedMicrosoftMailClient({ accessToken: 'scoped-token', tenantId: 'tenant', messageId: 'message', maxBytes: 4096, deadlineAt: Date.now() + 5000 })
    const result = client.api('/me/messages/message').get().catch(error => error)
    await vi.advanceTimersByTimeAsync(5000)
    const error = await result
    expect(error.message).toContain('5000ms/5s')
    expect(protectedFetch.mock.calls[0][2]).toEqual({ tenantId: 'tenant', serverPurpose: 'microsoft_mail_read', timeoutMs: 5000, maxBytes: 4096, maxRedirects: 0 })
    expect(protectedFetch.mock.calls[0][1].signal.aborted).toBe(true)
    protectedFetch.mockClear()
    const denied = await client.api('/me/messages/foreign').get().catch(error => error)
    expect(denied.message).toContain('target changed')
    expect(protectedFetch).not.toHaveBeenCalled()
  })
})
