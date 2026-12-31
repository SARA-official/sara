/**
 * Width and open state of the right-hand "At hand" column, kept in cookies like the chat rail and the
 * companion panel (see `lib/chat-rail-cookie.ts`): a cookie reaches the server render, so the first
 * paint already has the reader's width and no hydration mismatch appears.
 */

export const TODAY_RAIL_WIDTH_COOKIE = 'SARA_TODAY_RAIL_WIDTH'
export const TODAY_RAIL_OPEN_COOKIE = 'SARA_TODAY_RAIL_OPEN'
const MAX_AGE = 31_536_000

export const DEFAULT_TODAY_RAIL_WIDTH = 320
export const MIN_TODAY_RAIL_WIDTH = 280
export const MAX_TODAY_RAIL_WIDTH = 480

/** 280..480, and never more than a third of the window (but never below 280). */
export function clampTodayRailWidth(value: number, viewportWidth?: number): number {
  const third = viewportWidth && viewportWidth > 0 ? Math.floor(viewportWidth / 3) : MAX_TODAY_RAIL_WIDTH
  const max = Math.max(MIN_TODAY_RAIL_WIDTH, Math.min(MAX_TODAY_RAIL_WIDTH, third))
  return Math.min(max, Math.max(MIN_TODAY_RAIL_WIDTH, Math.round(value)))
}

function readCookie(name: string, header?: string): string | null {
  const source = header ?? (typeof document === 'undefined' ? '' : document.cookie)
  const prefix = `${name}=`
  const hit = source
    .split(';')
    .map((part) => part.trim())
    .find((part) => part.startsWith(prefix))
  return hit === undefined ? null : decodeURIComponent(hit.slice(prefix.length))
}

export function readTodayRailWidth(header?: string): number | null {
  const raw = readCookie(TODAY_RAIL_WIDTH_COOKIE, header)
  const parsed = raw === null ? Number.NaN : Number(raw)
  return Number.isFinite(parsed) ? clampTodayRailWidth(parsed) : null
}

/** `true` open, `false` closed, `null` no choice stored yet. */
export function readTodayRailOpen(header?: string): boolean | null {
  const raw = readCookie(TODAY_RAIL_OPEN_COOKIE, header)
  return raw === '1' ? true : raw === '0' ? false : null
}

function write(name: string, value: string): void {
  if (typeof document === 'undefined') return
  const secure = typeof window !== 'undefined' && window.location.protocol === 'https:'
  document.cookie = `${name}=${encodeURIComponent(value)}; Path=/; Max-Age=${MAX_AGE}; SameSite=Lax${secure ? '; Secure' : ''}`
}

export function writeTodayRailWidth(width: number): void {
  write(TODAY_RAIL_WIDTH_COOKIE, String(clampTodayRailWidth(width)))
}

export function writeTodayRailOpen(open: boolean): void {
  write(TODAY_RAIL_OPEN_COOKIE, open ? '1' : '0')
}
