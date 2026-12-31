import {
  DEFAULT_TIME_ZONE,
  isUiLocale,
  isValidTimeZone,
  LOCALE_COOKIE_NAME,
  TIMEZONE_COOKIE_NAME,
  type UiLocale,
} from '@sara/contracts/src/locale'

const COOKIE_MAX_AGE_SECONDS = 31_536_000

function readCookie(name: string): string | null {
  if (typeof document === 'undefined') return null

  const prefix = `${name}=`
  const cookie = document.cookie
    .split(';')
    .map((entry) => entry.trim())
    .find((entry) => entry.startsWith(prefix))
  if (!cookie) return null

  try {
    return decodeURIComponent(cookie.slice(prefix.length))
  } catch {
    return null
  }
}

function writeCookie(name: string, value: string): void {
  if (typeof document === 'undefined' || typeof window === 'undefined') return

  const secure = window.location.protocol === 'https:' ? '; Secure' : ''
  document.cookie = `${name}=${encodeURIComponent(value)}; Path=/; SameSite=Lax; Max-Age=${COOKIE_MAX_AGE_SECONDS}${secure}`
}

function clearCookie(name: string): void {
  if (typeof document === 'undefined' || typeof window === 'undefined') return

  const secure = window.location.protocol === 'https:' ? '; Secure' : ''
  document.cookie = `${name}=; Path=/; SameSite=Lax; Max-Age=0${secure}`
}

export function readLocaleCookie(): UiLocale | null {
  const value = readCookie(LOCALE_COOKIE_NAME)
  return isUiLocale(value) ? value : null
}

export function writeLocaleCookie(locale: UiLocale): void {
  if (isUiLocale(locale)) writeCookie(LOCALE_COOKIE_NAME, locale)
}

export function readTimezoneCookie(): string | null {
  const value = readCookie(TIMEZONE_COOKIE_NAME)
  return isValidTimeZone(value) ? value : null
}

/**
 * Announces a timezone change to already-mounted clients. Cookie writes are invisible to React, so
 * long-lived surfaces that resolved the timezone once — the shell clock above all — would otherwise
 * keep the old zone until the next full reload.
 */
export const TIMEZONE_CHANGE_EVENT = 'sara:timezone-change'

function announceTimezoneChange(): void {
  if (typeof window === 'undefined') return
  window.dispatchEvent(new Event(TIMEZONE_CHANGE_EVENT))
}

export function writeTimezoneCookie(timeZone: string): void {
  if (!isValidTimeZone(timeZone)) return
  writeCookie(TIMEZONE_COOKIE_NAME, timeZone)
  announceTimezoneChange()
}

/** Drops the account override so resolution falls back to the device timezone. */
export function clearTimezoneCookie(): void {
  clearCookie(TIMEZONE_COOKIE_NAME)
  announceTimezoneChange()
}

/** Subscribes to timezone changes made in this tab. Returns an unsubscribe function. */
export function subscribeToTimezoneChange(listener: () => void): () => void {
  if (typeof window === 'undefined') return () => undefined
  window.addEventListener(TIMEZONE_CHANGE_EVENT, listener)
  return () => window.removeEventListener(TIMEZONE_CHANGE_EVENT, listener)
}

/** The timezone this device reports, ignoring any account override. */
export function readDeviceTimezone(): string {
  try {
    const resolved = Intl.DateTimeFormat().resolvedOptions().timeZone
    return isValidTimeZone(resolved) ? resolved : DEFAULT_TIME_ZONE
  } catch {
    return DEFAULT_TIME_ZONE
  }
}

export function resolveClientTimezone(): string {
  const cookie = readTimezoneCookie()
  if (cookie) return cookie

  return readDeviceTimezone()
}
