import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { getMailVoiceProfile, previewMailCompose } from './mail-compose'
const auth = vi.hoisted(() => vi.fn())
vi.mock('../auth-utils', () => ({ getAuthHeaders: auth }))
vi.mock('../api-config', () => ({ getApiBaseUrl: () => 'http://localhost' }))
const never = () => new Promise<never>(() => {})
beforeEach(() => { auth.mockReset(); auth.mockResolvedValue({}); vi.useFakeTimers() })
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals() })
describe('mail compose request deadline', () => {
  it.each(['auth', 'fetch', 'body'] as const)('bounds a stuck %s phase without automatic retry', async phase => {
    const fetch = vi.fn().mockImplementation(() => phase === 'fetch' ? never() : Promise.resolve({ ok: true, json: () => phase === 'body' ? never() : Promise.resolve({}) }))
    vi.stubGlobal('fetch', fetch)
    if (phase === 'auth') auth.mockImplementation(never)
    const pending = previewMailCompose('fictional@example.test', 'ASMÖ original')
    const assertion = expect(pending).rejects.toMatchObject({ code: 'MAIL_COMPOSE_TIMEOUT', status: 408 })
    await vi.advanceTimersByTimeAsync(60_000); await assertion
    expect(auth).toHaveBeenCalledTimes(1)
    expect(fetch).toHaveBeenCalledTimes(phase === 'auth' ? 0 : 1)
  })
  it('preserves the exact intent and cancels an in-flight fetch', async () => {
    const fetch = vi.fn().mockImplementation(never); vi.stubGlobal('fetch', fetch)
    const controller = new AbortController(); const intent = 'ASMÖ Zusage Donnerstag, 14:30 Uhr.'
    const pending = previewMailCompose('fictional@example.test', intent, { signal: controller.signal })
    const assertion = expect(pending).rejects.toMatchObject({ name: 'AbortError' })
    await vi.advanceTimersByTimeAsync(0)
    expect(JSON.parse(fetch.mock.calls[0][1].body)).toEqual({ recipient: 'fictional@example.test', intent })
    controller.abort(); await assertion
    expect(fetch.mock.calls[0][1].signal.aborted).toBe(true); expect(fetch).toHaveBeenCalledTimes(1)
  })
  it('keeps the profile cursor on a bounded request', async () => {
    const fetch = vi.fn().mockImplementation(never); vi.stubGlobal('fetch', fetch)
    const pending = getMailVoiceProfile('fictional@example.test', 'next-page')
    const assertion = expect(pending).rejects.toMatchObject({ code: 'MAIL_COMPOSE_TIMEOUT' })
    await vi.advanceTimersByTimeAsync(60_000); await assertion
    expect(fetch).toHaveBeenCalledTimes(1)
    expect(new URL(fetch.mock.calls[0][0]).searchParams.get('email_cursor')).toBe('next-page')
  })
})
