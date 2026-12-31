import {
  BUILT_IN_THEME_PRESET_IDS,
  type ContrastMode,
  type DensityMode,
  type ReadingSpacing,
  type ReducedMotionMode,
  type TextScale,
  type ThemeMode,
  type ThemePresetSelection,
} from '@sara/contracts/src/appearance-preferences'

export const APPEARANCE_COOKIE_NAME = 'SARA_APPEARANCE'
export const APPEARANCE_COOKIE_MAX_AGE = 31_536_000

export interface AppearanceCookieV1 {
  v: 1
  p: ThemePresetSelection
  m: ThemeMode
  d: DensityMode
  c: ContrastMode
  t: TextScale
  r: ReadingSpacing
  x: ReducedMotionMode
  u: string | null
}

const COOKIE_FIELDS = ['v', 'p', 'm', 'd', 'c', 't', 'r', 'x', 'u'] as const
const USER_SCOPE_PATTERN = /^[A-Za-z0-9._:-]{1,256}$/

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function isOneOf<T extends string>(value: unknown, allowed: readonly T[]): value is T {
  return typeof value === 'string' && (allowed as readonly string[]).includes(value)
}

export function parseAppearanceCookie(value: string | null | undefined): AppearanceCookieV1 | null {
  if (!value || value.length > 4096) return null

  try {
    const decoded = decodeURIComponent(value)
    const parsed: unknown = JSON.parse(decoded)
    if (!isRecord(parsed)) return null
    const keys = Object.keys(parsed)
    if (
      keys.length !== COOKIE_FIELDS.length ||
      keys.some((key) => !(COOKIE_FIELDS as readonly string[]).includes(key))
    ) {
      return null
    }

    const preset =
      parsed.p === 'custom' || isOneOf(parsed.p, BUILT_IN_THEME_PRESET_IDS) ? parsed.p : null
    const userScope =
      parsed.u === null || (typeof parsed.u === 'string' && USER_SCOPE_PATTERN.test(parsed.u))
        ? parsed.u
        : undefined

    if (
      parsed.v !== 1 ||
      !preset ||
      !isOneOf(parsed.m, ['light', 'dark', 'system']) ||
      !isOneOf(parsed.d, ['comfortable', 'compact']) ||
      !isOneOf(parsed.c, ['normal', 'high']) ||
      !isOneOf(parsed.t, ['normal', 'large', 'x-large']) ||
      !isOneOf(parsed.r, ['normal', 'increased']) ||
      !isOneOf(parsed.x, ['system', 'always']) ||
      userScope === undefined
    ) {
      return null
    }

    return {
      v: 1,
      p: preset,
      m: parsed.m,
      d: parsed.d,
      c: parsed.c,
      t: parsed.t,
      r: parsed.r,
      x: parsed.x,
      u: userScope,
    }
  } catch {
    return null
  }
}

export function readAppearanceCookie(cookieHeader?: string): AppearanceCookieV1 | null {
  const source = cookieHeader ?? (typeof document === 'undefined' ? '' : document.cookie)
  const prefix = `${APPEARANCE_COOKIE_NAME}=`
  const encoded = source
    .split(';')
    .map((part) => part.trim())
    .find((part) => part.startsWith(prefix))
    ?.slice(prefix.length)
  return parseAppearanceCookie(encoded)
}

export function serializeAppearanceCookie(value: AppearanceCookieV1, secure: boolean): string {
  const parsed = parseAppearanceCookie(encodeURIComponent(JSON.stringify(value)))
  if (!parsed) throw new TypeError('Invalid appearance cookie value')
  const encoded = encodeURIComponent(JSON.stringify(parsed))
  return `${APPEARANCE_COOKIE_NAME}=${encoded}; Path=/; SameSite=Lax; Max-Age=${APPEARANCE_COOKIE_MAX_AGE}${secure ? '; Secure' : ''}`
}

export function writeAppearanceCookie(value: AppearanceCookieV1): void {
  if (typeof document === 'undefined') return
  document.cookie = serializeAppearanceCookie(
    value,
    typeof window !== 'undefined' && window.location.protocol === 'https:'
  )
}
