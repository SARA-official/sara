import { BundleRelativePathSchema } from '@sara/plugin-contracts'

export const SESSION_BOOTSTRAP_PATH = '/v1/ui-sessions/bootstrap'
/** The static frame shell (`frame-shell.ts`) and its script. */
export const FRAME_SHELL_PATH = '/v1/ui-frame'
export const FRAME_SHELL_SCRIPT_PATH = '/v1/ui-frame.mjs'
export const HEALTH_PATHS = ['/healthz', '/readyz', '/metrics'] as const
export type HealthPath = (typeof HEALTH_PATHS)[number]

export type Route =
  | { readonly kind: 'asset'; readonly bundleSha256: string; readonly assetPath: string }
  | { readonly kind: 'session' }
  | { readonly kind: 'frame'; readonly file: 'html' | 'script' }
  | { readonly kind: 'health'; readonly path: HealthPath }
  | { readonly kind: 'not-found' }
  | { readonly kind: 'malformed'; readonly status: 400 | 414 }

const ASSET_PREFIX = /^\/sha256\/([a-f0-9]{64})\/(.+)$/u
/** One asset path segment: no leading dot (no `.`/`..`/hidden files), no encoding, no separators. */
const ASSET_SEGMENT = /^[A-Za-z0-9_-][A-Za-z0-9_.-]{0,127}$/u
const MAX_ASSET_SEGMENTS = 16

/**
 * Content types the gateway serves, decided by the gateway from the file extension alone. A file
 * with any other extension is never served, whatever Core or the store says about it.
 */
export const ASSET_CONTENT_TYPES: Readonly<Record<string, string>> = {
  html: 'text/html; charset=utf-8',
  js: 'text/javascript; charset=utf-8',
  mjs: 'text/javascript; charset=utf-8',
  css: 'text/css; charset=utf-8',
  json: 'application/json; charset=utf-8',
  svg: 'image/svg+xml',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
  woff2: 'font/woff2',
}

export const assetContentType = (assetPath: string): string | null => {
  const dot = assetPath.lastIndexOf('.')
  if (dot <= assetPath.lastIndexOf('/')) return null
  return ASSET_CONTENT_TYPES[assetPath.slice(dot + 1)] ?? null
}

/**
 * Classify the raw request target. There is no decoding step at all: any `%` is refused, so an
 * encoded slash, backslash, dot, NUL, or a double encoding can never become something else later.
 * Queries and fragments are refused because asset URLs are tokenless and content-addressed.
 */
export const classifyTarget = (rawTarget: string, maxLength: number): Route => {
  if (rawTarget.length > maxLength) return { kind: 'malformed', status: 414 }
  if (!rawTarget.startsWith('/') || rawTarget.startsWith('//')) {
    return { kind: 'malformed', status: 400 }
  }
  // Printable ASCII only, and none of the characters that change meaning under normalization.
  if (!/^[\x21-\x7e]+$/u.test(rawTarget) || /[%\\?#;]/u.test(rawTarget)) {
    return { kind: 'malformed', status: 400 }
  }
  const segments = rawTarget.slice(1).split('/')
  if (segments.some((segment) => segment === '.' || segment === '..')) {
    return { kind: 'malformed', status: 400 }
  }

  if ((HEALTH_PATHS as readonly string[]).includes(rawTarget)) {
    return { kind: 'health', path: rawTarget as HealthPath }
  }
  if (rawTarget === SESSION_BOOTSTRAP_PATH) return { kind: 'session' }
  if (rawTarget === FRAME_SHELL_PATH) return { kind: 'frame', file: 'html' }
  if (rawTarget === FRAME_SHELL_SCRIPT_PATH) return { kind: 'frame', file: 'script' }

  const asset = ASSET_PREFIX.exec(rawTarget)
  if (asset === null) return { kind: 'not-found' }
  const [, bundleSha256, assetPath] = asset as unknown as [string, string, string]
  const assetSegments = assetPath.split('/')
  if (
    assetSegments.length > MAX_ASSET_SEGMENTS ||
    !assetSegments.every((segment) => ASSET_SEGMENT.test(segment)) ||
    !BundleRelativePathSchema.safeParse(assetPath).success
  ) {
    return { kind: 'malformed', status: 400 }
  }
  return { kind: 'asset', bundleSha256, assetPath }
}

/** Hash from the path of a content-addressed asset URL on the given origin, or `null`. */
export const assetUrlBundleHash = (assetUrl: string, expectedOrigin: string): string | null => {
  let url: URL
  try {
    url = new URL(assetUrl)
  } catch {
    return null
  }
  if (url.origin !== expectedOrigin || url.search !== '' || url.hash !== '') return null
  const route = classifyTarget(url.pathname, 1_024)
  return route.kind === 'asset' ? route.bundleSha256 : null
}
