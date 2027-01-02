import { describe, expect, it } from 'vitest'
import {
  clearOAuthBrowserBindingCookie,
  createOAuthBrowserBinding,
  matchesOAuthBrowserBinding,
  serializeOAuthBrowserBindingCookie,
  usesSecureOAuthBrowserCookie,
} from './oauthBrowserBinding'

describe('OAuth browser binding cookies', () => {
  it('matches only the provider and flow whose cookie digest is signed into state', () => {
    const binding = createOAuthBrowserBinding('google')
    const header = `${binding.cookieName}=${binding.cookieValue}; other=value`

    expect(
      matchesOAuthBrowserBinding({
        cookieHeader: header,
        provider: 'google',
        flowId: binding.flowId,
        expectedDigest: binding.digest,
      })
    ).toBe(true)
    expect(
      matchesOAuthBrowserBinding({
        cookieHeader: header,
        provider: 'microsoft',
        flowId: binding.flowId,
        expectedDigest: binding.digest,
      })
    ).toBe(false)
    expect(
      matchesOAuthBrowserBinding({
        cookieHeader: header,
        provider: 'google',
        flowId: 'a'.repeat(32),
        expectedDigest: binding.digest,
      })
    ).toBe(false)
  })

  it('rejects missing, malformed, and wrong browser cookies', () => {
    const binding = createOAuthBrowserBinding('microsoft')
    const match = (cookieHeader: string | undefined, expectedDigest = binding.digest) =>
      matchesOAuthBrowserBinding({
        cookieHeader,
        provider: 'microsoft',
        flowId: binding.flowId,
        expectedDigest,
      })

    expect(match(undefined)).toBe(false)
    expect(match('other=value')).toBe(false)
    expect(match(`${binding.cookieName}=not-a-nonce`)).toBe(false)
    expect(match(`${binding.cookieName}=${'A'.repeat(43)}`)).toBe(false)
    expect(match(`${binding.cookieName}=${binding.cookieValue}`, 'not-a-digest')).toBe(false)
  })

  it('scopes an HttpOnly Lax cookie to the callback path and HTTPS origin', () => {
    const binding = createOAuthBrowserBinding('google')
    const setCookie = serializeOAuthBrowserBindingCookie({
      cookieName: binding.cookieName,
      cookieValue: binding.cookieValue,
      callbackPath: '/api/integrations/google/callback',
      maxAgeSeconds: 600,
      secure: usesSecureOAuthBrowserCookie('https://demo.hosted-sara.example'),
    })

    expect(setCookie).toContain(`Path=/api/integrations/google/callback`)
    expect(setCookie).toContain('Max-Age=600')
    expect(setCookie).toContain('HttpOnly')
    expect(setCookie).toContain('SameSite=Lax')
    expect(setCookie).toContain('Secure')
    expect(setCookie).not.toContain('Domain=')
    expect(usesSecureOAuthBrowserCookie('http://localhost:3000')).toBe(false)
  })

  it('clears only the matching path cookie with matching security attributes', () => {
    const cleared = clearOAuthBrowserBindingCookie({
      cookieName: 'sara_oauth_google_0123456789abcdef0123456789abcdef',
      callbackPath: '/api/integrations/google/callback',
      secure: true,
    })

    expect(cleared).toContain('Max-Age=0')
    expect(cleared).toContain('Expires=Thu, 01 Jan 1970 00:00:00 GMT')
    expect(cleared).toContain('Path=/api/integrations/google/callback')
    expect(cleared).toContain('HttpOnly')
    expect(cleared).toContain('SameSite=Lax')
    expect(cleared).toContain('Secure')
  })
})
