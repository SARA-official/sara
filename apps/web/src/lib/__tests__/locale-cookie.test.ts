import type { NextRequest } from 'next/server'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { buildCoreForwardHeaders } from '../../app/api/_core-proxy'
import { getAuthenticatedAuthHeaders } from '../auth-utils'
import {
  readLocaleCookie,
  readTimezoneCookie,
  resolveClientTimezone,
  writeLocaleCookie,
  writeTimezoneCookie,
} from '../locale-cookie'

vi.mock('../supabase/client', () => ({
  supabase: () => ({
    auth: {
      getSession: async () => ({
        data: {
          session: {
            access_token: 'synthetic-access-token',
            expires_at: Math.floor(Date.now() / 1000) + 3_600,
            user: { id: '11111111-1111-4111-8111-111111111111' },
          },
        },
        error: null,
      }),
    },
  }),
}))

vi.mock('../active-workspace', () => ({
  getActiveWorkspaceId: () => null,
}))

function request(headers: HeadersInit): NextRequest {
  return { headers: new Headers(headers) } as NextRequest
}

function clearCookies() {
  for (const cookie of document.cookie.split(';')) {
    const name = cookie.split('=')[0]?.trim()
    if (name) document.cookie = `${name}=; Path=/; Max-Age=0`
  }
}

describe('locale cookie transport', () => {
  beforeEach(clearCookies)
  afterEach(clearCookies)

  it('reads and writes valid locale and timezone cookies', () => {
    writeLocaleCookie('de')
    writeTimezoneCookie('Europe/Vienna')

    expect(readLocaleCookie()).toBe('de')
    expect(readTimezoneCookie()).toBe('Europe/Vienna')
    expect(document.cookie).toContain('sara_locale=de')
    expect(document.cookie).toContain('sara_timezone=Europe%2FVienna')
  })

  it('treats absent and invalid cookie values as absent', () => {
    expect(readLocaleCookie()).toBeNull()
    expect(readTimezoneCookie()).toBeNull()

    document.cookie = 'sara_locale=fr; Path=/'
    document.cookie = 'sara_timezone=Not%2FA_Zone; Path=/'

    expect(readLocaleCookie()).toBeNull()
    expect(readTimezoneCookie()).toBeNull()
  })

  it('rejects encoded header injection and falls back to the validated device timezone', async () => {
    document.cookie = 'sara_locale=de%0D%0AX-Injected%3A%201; Path=/'
    document.cookie = 'sara_timezone=Europe%2FVienna%0D%0AX-Injected%3A%201; Path=/'

    const headers = await getAuthenticatedAuthHeaders()

    expect(headers).not.toBeNull()
    expect(headers).not.toHaveProperty('X-User-Locale')
    expect(headers).toHaveProperty('X-User-Timezone', resolveClientTimezone())
    expect(JSON.stringify(headers)).not.toContain('X-Injected')
  })

  it('resolves timezone from cookie before Intl and otherwise returns a valid fallback', () => {
    writeTimezoneCookie('Europe/Berlin')
    expect(resolveClientTimezone()).toBe('Europe/Berlin')

    clearCookies()
    expect(() => new Intl.DateTimeFormat('en', { timeZone: resolveClientTimezone() })).not.toThrow()
  })

  it('forwards only validated locale and timezone headers at the proxy boundary', () => {
    const valid = new Headers(
      buildCoreForwardHeaders(
        request({ 'x-user-locale': 'de', 'x-user-timezone': 'Europe/Vienna' })
      )
    )
    expect(valid.get('x-user-locale')).toBe('de')
    expect(valid.get('x-user-timezone')).toBe('Europe/Vienna')

    const invalid = new Headers(
      buildCoreForwardHeaders(request({ 'x-user-locale': 'DE', 'x-user-timezone': 'Not/A_Zone' }))
    )
    expect(invalid.has('x-user-locale')).toBe(false)
    expect(invalid.has('x-user-timezone')).toBe(false)
  })

  it('carries authenticated client locale headers through the proxy input seen by Core', async () => {
    writeLocaleCookie('de')
    writeTimezoneCookie('Europe/Vienna')

    const clientHeaders = await getAuthenticatedAuthHeaders()
    const coreHeaders = new Headers(buildCoreForwardHeaders(request(clientHeaders ?? {})))

    expect(coreHeaders.get('x-user-locale')).toBe('de')
    expect(coreHeaders.get('x-user-timezone')).toBe('Europe/Vienna')
  })
})
