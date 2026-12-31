import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { resolveConfiguredSaraChatLink } from './saraChatLinks'

const thread = '10000000-0000-4000-8000-000000000001'
beforeEach(() => {
  for (const key of ['PUBLIC_URL', 'APP_PUBLIC_URL', 'NEXT_PUBLIC_APP_URL', 'CORS_ORIGIN']) vi.stubEnv(key, '')
})
afterEach(() => vi.unstubAllEnvs())

describe('configured SARA Chat URL aliases', () => {
  it.each(['demo', 'app', 'dev'])('uses configured origins for %s, without fetching or granting access', environment => {
    const origin = `https://${environment}.getsara.pro`
    vi.stubEnv('PUBLIC_URL', origin)
    expect(resolveConfiguredSaraChatLink(new URL(`${origin}/chat?conversation=${thread}`)))
      .toEqual({ conversationId: thread })
  })

  it('accepts exact additional configured SARA origins but never a wildcard or unrelated CORS host', () => {
    vi.stubEnv('PUBLIC_URL', 'https://demo.getsara.pro')
    vi.stubEnv('CORS_ORIGIN', 'https://dev.getsara.pro,https://example.com,*')
    expect(resolveConfiguredSaraChatLink(new URL(`https://dev.getsara.pro/chat?conversation=${thread}`)))
      .toEqual({ conversationId: thread })
    for (const origin of ['https://app.getsara.pro', 'https://example.com', 'https://demo.getsara.pro.evil.example'])
      expect(resolveConfiguredSaraChatLink(new URL(`${origin}/chat?conversation=${thread}`))).toBeNull()
  })

  it('discloses ambiguous or credential-bearing Chat links as invalid selectors, not another thread', () => {
    vi.stubEnv('PUBLIC_URL', 'https://demo.getsara.pro')
    for (const value of [`https://demo.getsara.pro/chat?conversation=${thread}&conversation=${thread}`,
      `https://unused:unused@demo.getsara.pro/chat?conversation=${thread}`, 'https://demo.getsara.pro/chat'])
      expect(resolveConfiguredSaraChatLink(new URL(value))).toEqual({ conversationId: null })
    expect(resolveConfiguredSaraChatLink(new URL('https://demo.getsara.pro/other'))).toBeNull()
  })
})
