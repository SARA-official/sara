/**
 * Settings scaffold for SARA's browser (sara.web.browse@1).
 *
 * Owner rule (2026-10-05, Playwright tool Variant A): limits are PREPARED as settings with NO
 * value, which means unlimited; blockers are BUILT but OFF. Nothing here may be given a default
 * that restricts the owner. Only system protection (no internal network, no secrets in the runner,
 * untrusted page content) is always on, and it lives in the runner, not here.
 *
 * Wiring only, no UI yet: each key is read from the Core environment. An unset, empty, zero or
 * malformed limit reads as `null` = unlimited.
 */

export const BROWSER_SETTING_KEYS = {
  /** Per-navigation timeout in ms. Unset: Playwright's own default applies, partial pages kept. */
  maxNavigationMs: 'SARA_BROWSER_MAX_NAVIGATION_MS',
  /** Concurrent browser sessions per Core process. Unset: unlimited. */
  maxConcurrentSessions: 'SARA_BROWSER_MAX_CONCURRENT_SESSIONS',
  /** Characters of page text the runner keeps. Unset: the whole page. */
  maxTextChars: 'SARA_BROWSER_MAX_TEXT_CHARS',
  /** Bytes of a screenshot/PDF persisted as an asset. Unset: unlimited (asset policy only). */
  maxAssetBytes: 'SARA_BROWSER_MAX_ASSET_BYTES',
  /** Blocker (future `act` operations): require a confirmation before acting. Default OFF. */
  actConfirmationRequired: 'SARA_BROWSER_ACT_CONFIRMATION_REQUIRED',
  /** Blocker: comma-separated hostname blocklist. Default empty = OFF. */
  blockedHostnames: 'SARA_BROWSER_BLOCKED_HOSTNAMES',
} as const

export interface BrowserLimits {
  readonly maxNavigationMs: number | null
  readonly maxConcurrentSessions: number | null
  readonly maxTextChars: number | null
  readonly maxAssetBytes: number | null
}

export interface BrowserBlockers {
  readonly actConfirmationRequired: boolean
  readonly blockedHostnames: readonly string[]
}

export interface BrowserSettings {
  readonly limits: BrowserLimits
  readonly blockers: BrowserBlockers
}

type Env = Readonly<Record<string, string | undefined>>

const optionalPositiveInt = (raw: string | undefined): number | null => {
  if (raw === undefined || raw.trim() === '') return null
  const value = Number(raw.trim())
  return Number.isSafeInteger(value) && value > 0 ? value : null
}

const flag = (raw: string | undefined): boolean =>
  ['1', 'true', 'yes', 'on'].includes((raw ?? '').trim().toLowerCase())

export function readBrowserSettings(env: Env = process.env): BrowserSettings {
  return {
    limits: {
      maxNavigationMs: optionalPositiveInt(env[BROWSER_SETTING_KEYS.maxNavigationMs]),
      maxConcurrentSessions: optionalPositiveInt(env[BROWSER_SETTING_KEYS.maxConcurrentSessions]),
      maxTextChars: optionalPositiveInt(env[BROWSER_SETTING_KEYS.maxTextChars]),
      maxAssetBytes: optionalPositiveInt(env[BROWSER_SETTING_KEYS.maxAssetBytes]),
    },
    blockers: {
      actConfirmationRequired: flag(env[BROWSER_SETTING_KEYS.actConfirmationRequired]),
      blockedHostnames: (env[BROWSER_SETTING_KEYS.blockedHostnames] ?? '')
        .split(',')
        .map((value) => value.trim().toLowerCase())
        .filter(Boolean),
    },
  }
}
