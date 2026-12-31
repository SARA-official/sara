/**
 * The phone footer drawer's height in rows, kept in a cookie like the navigation width, the chat rail
 * and the Today rail (`navigation-width-cookie.ts`): a cookie travels with the request and survives
 * reloads and devices of the same browser, and it is the way the other layout choices are stored.
 */

export const PHONE_FOOTER_ROWS_COOKIE = 'SARA_PHONE_FOOTER_ROWS'
const MAX_AGE = 31_536_000

export const DEFAULT_PHONE_FOOTER_ROWS = 2
export const MAX_PHONE_FOOTER_ROWS = 12

export function clampPhoneFooterRows(value: number): number {
  return Math.min(MAX_PHONE_FOOTER_ROWS, Math.max(1, Math.round(value)))
}

/** `null` when no choice is stored yet. */
export function readPhoneFooterRows(header?: string): number | null {
  const source = header ?? (typeof document === 'undefined' ? '' : document.cookie)
  const prefix = `${PHONE_FOOTER_ROWS_COOKIE}=`
  const hit = source
    .split(';')
    .map((part) => part.trim())
    .find((part) => part.startsWith(prefix))
  if (hit === undefined) return null
  const parsed = Number(decodeURIComponent(hit.slice(prefix.length)))
  return Number.isFinite(parsed) ? clampPhoneFooterRows(parsed) : null
}

export function writePhoneFooterRows(rows: number): void {
  if (typeof document === 'undefined') return
  const secure = typeof window !== 'undefined' && window.location.protocol === 'https:'
  document.cookie = `${PHONE_FOOTER_ROWS_COOKIE}=${encodeURIComponent(String(clampPhoneFooterRows(rows)))}; Path=/; Max-Age=${MAX_AGE}; SameSite=Lax${secure ? '; Secure' : ''}`
}
