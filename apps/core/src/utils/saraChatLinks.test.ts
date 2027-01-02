import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { resolveConfiguredSaraChatLink } from './saraChatLinks'

const thread = '10000000-0000-4000-8000-000000000001'
beforeEach(() => {
  for (const key of ['PUBLIC_URL', 'APP_PUBLIC_URL', 'NEXT_PUBLIC_APP_URL', 'CORS_ORIGIN']) vi.stubEnv(key, '')
})
afterEach(() => vi.unstubAllEnvs())

describe('configured SARA Chat URL aliases', () => {
  it.each(['demo', 'app', 'dev'])('uses configured origins for %s, without fetching or granting access', environment => {
    const origin = `https://${environment}.hosted-sara.example`
    vi.stubEnv('PUBLIC_URL', origin)
    expect(resolveConfiguredSaraChatLink(new URL(`${origin}/chat?conversation=${thread}`)))
      .toEqual({ conversationId: thread })
  })

  it('accepts exact additional configured SARA origins but never a wildcard or unrelated CORS host', () => {
    vi.stubEnv('PUBLIC_URL', 'https://demo.hosted-sara.example')
    vi.stubEnv('CORS_ORIGIN', 'https://dev.hosted-sara.example,https://example.com,*')
    expect(resolveConfiguredSaraChatLink(new URL(`https://dev.hosted-sara.example/chat?conversation=${thread}`)))
      .toEqual({ conversationId: thread })
    for (const origin of ['https://app.hosted-sara.example', 'https://example.com', 'https://demo.hosted-sara.example.evil.example'])
      expect(resolveConfiguredSaraChatLink(new URL(`${origin}/chat?conversation=${thread}`))).toBeNull()
  })

  it('knows an installation on its own domain, and still no foreign CORS host', () => {
    vi.stubEnv('PUBLIC_URL', 'https://assistant.example.org')
    vi.stubEnv('CORS_ORIGIN', 'https://other.example.org')
    expect(resolveConfiguredSaraChatLink(new URL(`https://assistant.example.org/chat?conversation=${thread}`)))
      .toEqual({ conversationId: thread })
    expect(resolveConfiguredSaraChatLink(new URL(`https://other.example.org/chat?conversation=${thread}`))).toBeNull()
  })

  it('discloses ambiguous or credential-bearing Chat links as invalid selectors, not another thread', () => {
    vi.stubEnv('PUBLIC_URL', 'https://demo.hosted-sara.example')
    for (const value of [`https://demo.hosted-sara.example/chat?conversation=${thread}&conversation=${thread}`,
      `https://unused:unused@demo.hosted-sara.example/chat?conversation=${thread}`, 'https://demo.hosted-sara.example/chat'])
      expect(resolveConfiguredSaraChatLink(new URL(value))).toEqual({ conversationId: null })
    expect(resolveConfiguredSaraChatLink(new URL('https://demo.hosted-sara.example/other'))).toBeNull()
  })
})
