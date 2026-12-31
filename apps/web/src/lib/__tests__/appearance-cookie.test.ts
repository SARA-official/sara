import { describe, expect, it } from 'vitest'
import {
  APPEARANCE_COOKIE_MAX_AGE,
  APPEARANCE_COOKIE_NAME,
  parseAppearanceCookie,
  readAppearanceCookie,
  serializeAppearanceCookie,
  type AppearanceCookieV1,
} from '../appearance-cookie'

const VALID_COOKIE: AppearanceCookieV1 = {
  v: 1,
  p: 'aurora',
  m: 'system',
  d: 'compact',
  c: 'normal',
  t: 'large',
  r: 'increased',
  x: 'always',
  u: 'user-1',
}

describe('appearance cookie', () => {
  it('round-trips a strict user-scoped payload', () => {
    const serialized = serializeAppearanceCookie(VALID_COOKIE, true)

    expect(readAppearanceCookie(`other=1; ${serialized}`)).toEqual(VALID_COOKIE)
    expect(serialized).toContain(`${APPEARANCE_COOKIE_NAME}=`)
    expect(serialized).toContain(`Max-Age=${APPEARANCE_COOKIE_MAX_AGE}`)
    expect(serialized).toContain('; Path=/; SameSite=Lax;')
    expect(serialized).toContain('; Secure')
  })

  it.each([
    null,
    '',
    '%7Bbroken',
    encodeURIComponent(JSON.stringify({ ...VALID_COOKIE, v: 2 })),
    encodeURIComponent(JSON.stringify({ ...VALID_COOKIE, p: 'unknown' })),
    encodeURIComponent(JSON.stringify({ ...VALID_COOKIE, d: 'spacious' })),
    encodeURIComponent(JSON.stringify({ ...VALID_COOKIE, u: 'contains spaces' })),
    encodeURIComponent(JSON.stringify({ ...VALID_COOKIE, extra: true })),
  ])('rejects malformed or non-canonical payload %s', (value) => {
    expect(parseAppearanceCookie(value)).toBeNull()
  })

  it('supports a dedicated guest scope without storing custom theme data', () => {
    const guest = { ...VALID_COOKIE, p: 'custom' as const, u: null }
    const serialized = serializeAppearanceCookie(guest, false)

    expect(readAppearanceCookie(serialized)).toEqual(guest)
    expect(serialized).not.toContain('Secure')
    expect(serialized).not.toContain('customTheme')
  })
})
