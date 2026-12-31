/**
 * Persists the chat rail's width and open/closed state in cookies instead of `localStorage`,
 * mirroring `navigation-width-cookie.ts` — including its SSR-agreement argument, which applies
 * here unchanged: `localStorage` only exists on the client, so a value read from it can never
 * agree with the very first server-rendered markup. SSR would have to render the default, the
 * client would then read a different stored width/open state, and React would report a hydration
 * mismatch on every field the two feed — the inline `--sara-chat-rail-width` style on the app
 * frame and the resizer's `aria-valuenow`. A cookie travels with the request, so the Server
 * Component in `app/layout.tsx` reads the same value the client would and renders it correctly on
 * the first pass.
 *
 * The dummy (SPEC §2(b)) stored both in `localStorage` under `sara-chat-rail-w` /
 * `sara-chat-rail-open`; the cookie is this product's established answer to the same need, exactly
 * as it is for the shell navigation width.
 */

export const CHAT_RAIL_WIDTH_COOKIE_NAME = 'SARA_CHAT_RAIL_WIDTH'
export const CHAT_RAIL_OPEN_COOKIE_NAME = 'SARA_CHAT_RAIL_OPEN'
export const CHAT_RAIL_COOKIE_MAX_AGE = 31_536_000

/** SPEC §2(b): default 320px, clamped 200..420, collapsed 0 (the open cookie carries that). */
export const DEFAULT_CHAT_RAIL_WIDTH = 320
export const MIN_CHAT_RAIL_WIDTH = 200
export const MAX_CHAT_RAIL_WIDTH = 420

export function clampChatRailWidth(value: number): number {
  return Math.min(MAX_CHAT_RAIL_WIDTH, Math.max(MIN_CHAT_RAIL_WIDTH, Math.round(value)))
}

function readCookieValue(name: string, cookieHeader?: string): string | null {
  const source = cookieHeader ?? (typeof document === 'undefined' ? '' : document.cookie)
  const prefix = `${name}=`
  const encoded = source
    .split(';')
    .map((part) => part.trim())
    .find((part) => part.startsWith(prefix))
    ?.slice(prefix.length)
  return encoded === undefined ? null : decodeURIComponent(encoded)
}

/**
 * Reads the width cookie out of a raw `Cookie` header string, exactly like
 * `readNavigationWidthCookie(cookieHeader)` — the same shape, so a Server Component and a client
 * caller extract the value the same way. Omit `cookieHeader` on the client to fall back to
 * `document.cookie`. Returns `null` when the cookie is absent or not a finite number, so callers
 * can tell "no preference stored yet" apart from "stored at the default width".
 */
export function readChatRailWidthCookie(cookieHeader?: string): number | null {
  const encoded = readCookieValue(CHAT_RAIL_WIDTH_COOKIE_NAME, cookieHeader)
  if (encoded === null) return null
  const parsed = Number(encoded)
  return Number.isFinite(parsed) ? clampChatRailWidth(parsed) : null
}

/**
 * Reads the open/closed cookie. `'1'` is open, `'0'` is collapsed; anything else (absent, torn,
 * hand-edited) reads as `null` = "no preference stored yet", and the caller falls back to the
 * default open rail rather than guessing a closed one the reader never asked for.
 */
export function readChatRailOpenCookie(cookieHeader?: string): boolean | null {
  const encoded = readCookieValue(CHAT_RAIL_OPEN_COOKIE_NAME, cookieHeader)
  if (encoded === '1') return true
  if (encoded === '0') return false
  return null
}

function serializeChatRailCookie(name: string, value: string, secure: boolean): string {
  return `${name}=${value}; Path=/; SameSite=Lax; Max-Age=${CHAT_RAIL_COOKIE_MAX_AGE}${secure ? '; Secure' : ''}`
}

export function serializeChatRailWidthCookie(width: number, secure: boolean): string {
  return serializeChatRailCookie(CHAT_RAIL_WIDTH_COOKIE_NAME, String(clampChatRailWidth(width)), secure)
}

export function serializeChatRailOpenCookie(open: boolean, secure: boolean): string {
  return serializeChatRailCookie(CHAT_RAIL_OPEN_COOKIE_NAME, open ? '1' : '0', secure)
}

export function writeChatRailWidthCookie(width: number): void {
  if (typeof document === 'undefined') return
  document.cookie = serializeChatRailWidthCookie(
    width,
    typeof window !== 'undefined' && window.location.protocol === 'https:'
  )
}

export function writeChatRailOpenCookie(open: boolean): void {
  if (typeof document === 'undefined') return
  document.cookie = serializeChatRailOpenCookie(
    open,
    typeof window !== 'undefined' && window.location.protocol === 'https:'
  )
}

/** The companion panel's own cookies: width (dragged), open state and the phone sheet's height. */
export const COMPANION_WIDTH_COOKIE_NAME = 'SARA_COMPANION_WIDTH'
export const COMPANION_OPEN_COOKIE_NAME = 'SARA_COMPANION_OPEN'
export const COMPANION_SHEET_HEIGHT_COOKIE_NAME = 'SARA_COMPANION_SHEET_HEIGHT'

/** Default 420px; never below 360px (below ~340px nothing overflows, 320px clips the message actions). */
export const DEFAULT_COMPANION_WIDTH = 420
export const MIN_COMPANION_WIDTH = 360
export const MAX_COMPANION_WIDTH = 640

/** Clamped to 360..640 and, when the window width is known, to at most half the window (never below 360). */
export function clampCompanionWidth(value: number, viewportWidth?: number): number {
  const half = viewportWidth && viewportWidth > 0 ? Math.floor(viewportWidth / 2) : MAX_COMPANION_WIDTH
  const max = Math.max(MIN_COMPANION_WIDTH, Math.min(MAX_COMPANION_WIDTH, half))
  return Math.min(max, Math.max(MIN_COMPANION_WIDTH, Math.round(value)))
}

export function readCompanionWidthCookie(cookieHeader?: string): number | null {
  const encoded = readCookieValue(COMPANION_WIDTH_COOKIE_NAME, cookieHeader)
  if (encoded === null) return null
  const parsed = Number(encoded)
  return Number.isFinite(parsed) ? clampCompanionWidth(parsed) : null
}

export function readCompanionOpenCookie(cookieHeader?: string): boolean | null {
  const encoded = readCookieValue(COMPANION_OPEN_COOKIE_NAME, cookieHeader)
  if (encoded === '1') return true
  if (encoded === '0') return false
  return null
}

/** Existing pixel preferences are mapped to a point by the drawer on its first measurement. */
export type CompanionSheetHeight = import('@/design-system').DrawerPoint | number
export function readCompanionSheetHeightCookie(cookieHeader?: string): CompanionSheetHeight | null {
  const encoded = readCookieValue(COMPANION_SHEET_HEIGHT_COOKIE_NAME, cookieHeader)
  if (encoded === 'compact' || encoded === 'half' || encoded === 'full') return encoded
  if (encoded === null) return null
  const parsed = Number(encoded)
  return Number.isFinite(parsed) && parsed > 0 ? Math.round(parsed) : null
}

function companionSecure(): boolean {
  return typeof window !== 'undefined' && window.location.protocol === 'https:'
}

export function writeCompanionWidthCookie(width: number): void {
  if (typeof document === 'undefined') return
  document.cookie = serializeChatRailCookie(
    COMPANION_WIDTH_COOKIE_NAME,
    String(clampCompanionWidth(width)),
    companionSecure()
  )
}

export function writeCompanionOpenCookie(open: boolean): void {
  if (typeof document === 'undefined') return
  document.cookie = serializeChatRailCookie(COMPANION_OPEN_COOKIE_NAME, open ? '1' : '0', companionSecure())
}

export function writeCompanionSheetHeightCookie(height: CompanionSheetHeight): void {
  if (typeof document === 'undefined') return
  document.cookie = serializeChatRailCookie(
    COMPANION_SHEET_HEIGHT_COOKIE_NAME,
    typeof height === 'number' ? String(Math.max(1, Math.round(height))) : height,
    companionSecure()
  )
}
