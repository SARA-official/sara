import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_TIME_ZONE, TIMEZONE_COOKIE_NAME } from '@sara/contracts'
import { formatDisplayTime } from '../formats'
import { readTimezonePreference, timezonePreferencePatch } from '../timezone-preference'

/**
 * The resolution order the shell clock and `@/i18n/formats` depend on:
 * account setting (cookie, written from the stored preference) > device > `DEFAULT_TIME_ZONE`.
 */
describe('timezone resolution preference order', () => {
  const originalResolvedOptions = Intl.DateTimeFormat.prototype.resolvedOptions

  function setDeviceTimezone(timeZone: string) {
    Intl.DateTimeFormat.prototype.resolvedOptions = function resolvedOptions(
      this: Intl.DateTimeFormat
    ) {
      const options = originalResolvedOptions.call(this)
      return { ...options, timeZone }
    }
  }

  function setCookie(value: string | null) {
    document.cookie = value
      ? `${TIMEZONE_COOKIE_NAME}=${encodeURIComponent(value)}; Path=/`
      : `${TIMEZONE_COOKIE_NAME}=; Path=/; Max-Age=0`
  }

  beforeEach(() => {
    vi.resetModules()
    setCookie(null)
    setDeviceTimezone('America/New_York')
  })

  afterEach(() => {
    Intl.DateTimeFormat.prototype.resolvedOptions = originalResolvedOptions
    setCookie(null)
  })

  it('prefers the account setting over the device timezone', async () => {
    const { resolveClientTimezone } = await import('@/lib/locale-cookie')
    setCookie('Europe/Vienna')

    expect(resolveClientTimezone()).toBe('Europe/Vienna')
  })

  it('falls back to the device timezone when no account setting is stored', async () => {
    const { resolveClientTimezone } = await import('@/lib/locale-cookie')

    expect(resolveClientTimezone()).toBe('America/New_York')
  })

  it('falls back to the default timezone when the device reports an unusable zone', async () => {
    const { resolveClientTimezone } = await import('@/lib/locale-cookie')
    setDeviceTimezone('Not/AZone')

    expect(resolveClientTimezone()).toBe(DEFAULT_TIME_ZONE)
  })

  it('ignores a stored value that is not a usable zone and falls back to the device', async () => {
    const { resolveClientTimezone } = await import('@/lib/locale-cookie')
    setCookie('Not/AZone')

    expect(resolveClientTimezone()).toBe('America/New_York')
  })

  it('formats the same instant differently once the account setting overrides the device', async () => {
    const { resolveClientTimezone } = await import('@/lib/locale-cookie')
    const instant = new Date('2026-07-15T12:00:00Z')

    expect(formatDisplayTime('en', instant, resolveClientTimezone())).toBe('08:00')
    setCookie('Europe/Vienna')
    expect(formatDisplayTime('en', instant, resolveClientTimezone())).toBe('14:00')
  })

  it('clearing the account setting hands resolution back to the device', async () => {
    const { clearTimezoneCookie, resolveClientTimezone, writeTimezoneCookie } =
      await import('@/lib/locale-cookie')

    writeTimezoneCookie('Europe/Vienna')
    expect(resolveClientTimezone()).toBe('Europe/Vienna')

    clearTimezoneCookie()
    expect(resolveClientTimezone()).toBe('America/New_York')
  })
})

describe('timezone preference storage', () => {
  it('reads the override out of the additional_preferences bag', () => {
    expect(readTimezonePreference({ locale: { time_zone: 'Europe/Vienna' } })).toBe('Europe/Vienna')
  })

  it('treats an absent, empty, or unusable value as no override', () => {
    expect(readTimezonePreference(undefined)).toBeNull()
    expect(readTimezonePreference({})).toBeNull()
    expect(readTimezonePreference({ locale: {} })).toBeNull()
    expect(readTimezonePreference({ locale: { time_zone: null } })).toBeNull()
    expect(readTimezonePreference({ locale: { time_zone: 'Not/AZone' } })).toBeNull()
    expect(readTimezonePreference([{ locale: { time_zone: 'Europe/Vienna' } }])).toBeNull()
  })

  it('round-trips a chosen zone through the patch it writes', () => {
    const patch = timezonePreferencePatch('Europe/Vienna')

    expect(patch).toEqual({ locale: { time_zone: 'Europe/Vienna' } })
    expect(readTimezonePreference(patch)).toBe('Europe/Vienna')
  })

  it('writes an explicit null so clearing the override reaches the database', () => {
    const patch = timezonePreferencePatch(null)

    expect(patch).toEqual({ locale: { time_zone: null } })
    expect(readTimezonePreference(patch)).toBeNull()
  })
})
