/**
 * Persists the resizable navigation rail width in a cookie instead of `localStorage`, mirroring
 * `appearance-cookie.ts`. `localStorage` only exists on the client, so a value read from it can
 * never agree with the very first server-rendered markup: SSR has no choice but to render the
 * default, the client then reads a different stored width, and React reports a hydration
 * mismatch on every field the width feeds — the inline `--sara-navigation-width` style and the
 * resizer's `aria-valuenow`. A cookie travels with the request, so a Server Component can read
 * the same value the client would and render it correctly on the first pass, the same way the
 * appearance settings (theme, density, a11y prefs) already avoid this class of bug.
 */

export const NAVIGATION_WIDTH_COOKIE_NAME = 'SARA_NAV_WIDTH'
export const NAVIGATION_WIDTH_COOKIE_MAX_AGE = 31_536_000

export const DEFAULT_NAVIGATION_WIDTH = 236
export const MIN_NAVIGATION_WIDTH = 180
export const MAX_NAVIGATION_WIDTH = 420

export function clampNavigationWidth(value: number): number {
  return Math.min(MAX_NAVIGATION_WIDTH, Math.max(MIN_NAVIGATION_WIDTH, Math.round(value)))
}

/**
 * Reads the width cookie out of a raw `Cookie` header string, exactly like
 * `readAppearanceCookie(cookieHeader)` — the same shape, so a Server Component and a client
 * caller extract the value the same way. Omit `cookieHeader` on the client to fall back to
 * `document.cookie`. Returns `null` when the cookie is absent or not a finite number, so callers
 * can tell "no preference stored yet" apart from "stored at the default width".
 */
export function readNavigationWidthCookie(cookieHeader?: string): number | null {
  const source = cookieHeader ?? (typeof document === 'undefined' ? '' : document.cookie)
  const prefix = `${NAVIGATION_WIDTH_COOKIE_NAME}=`
  const encoded = source
    .split(';')
    .map((part) => part.trim())
    .find((part) => part.startsWith(prefix))
    ?.slice(prefix.length)
  if (encoded === undefined) return null
  const parsed = Number(decodeURIComponent(encoded))
  return Number.isFinite(parsed) ? clampNavigationWidth(parsed) : null
}

export function serializeNavigationWidthCookie(width: number, secure: boolean): string {
  const clamped = clampNavigationWidth(width)
  return `${NAVIGATION_WIDTH_COOKIE_NAME}=${clamped}; Path=/; SameSite=Lax; Max-Age=${NAVIGATION_WIDTH_COOKIE_MAX_AGE}${secure ? '; Secure' : ''}`
}

export function writeNavigationWidthCookie(width: number): void {
  if (typeof document === 'undefined') return
  document.cookie = serializeNavigationWidthCookie(
    width,
    typeof window !== 'undefined' && window.location.protocol === 'https:'
  )
}
