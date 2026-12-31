/**
 * Shared path-segment validation for the Next.js catch-all API/storage proxies.
 *
 * Every `[[...path]]` (and `[...path]`) route under `apps/web/src/app` forwards a
 * Next.js-decoded array of path segments to an upstream origin (Core over loopback, or
 * Supabase Storage). Historically each proxy re-implemented the same
 * `segments.map(encodeURIComponent).join('/')` join, which re-encodes each segment for
 * transport but does nothing to stop a segment that IS `.` or `..` (encodeURIComponent
 * leaves dots alone) from being forwarded as a literal dot-segment in the upstream path.
 * The WHATWG URL parser resolves `.`/`..` segments during `fetch()`, so a request such as
 * `/api/contacts/..%2F..%2Finternal/secret` can walk the upstream path outside the
 * `/api/contacts` (or `/storage`) prefix it was meant to be confined to — including onto
 * loopback-only `/internal/*` routes that trust "no forwarding headers" as a signal of
 * being an internal caller.
 *
 * `resolveUpstreamPath` is the single choke point every proxy must route through before
 * building its upstream URL. It:
 *  - rejects any segment that is empty, `.`, `..`, or contains `/`, `\`, or a NUL/control
 *    character (this also covers `a/b`, `a\b`, and the empty segment produced by
 *    `//host`-style inputs, since all of them contain a rejected character or are empty).
 *    A literal `:` or `%` in a decoded segment is allowed: `encodeURIComponent` below
 *    re-encodes it (`%3A`, `%25`) before it is joined into the upstream path, so it
 *    cannot change origin or path structure, and rejecting it would break legitimate
 *    values such as `gmail:abc`, URNs, emails, and search terms containing `%`;
 *  - as a second, independent layer, repeatedly `decodeURIComponent`-decodes the segment
 *    (bounded, and stopping as soon as a pass no longer changes the value) and rejects it
 *    if any of those passes lands on `.` or `..`, to cover double- and multi-encoding
 *    (`%252e%252e`, `%25252e%25252e`, …) even though the character blocklist above no
 *    longer blocks `%`. If a decode pass throws (a malformed `%` sequence, e.g. the
 *    literal segment `100%`, or a search term containing a bare `%`), decoding simply
 *    stops there — that segment is not a dot segment and is not rejected for that reason;
 *  - re-builds the upstream path from the validated segments and resolves it with
 *    `new URL(path, base)`, then asserts the resolved `origin` still equals the base
 *    origin AND the resolved `pathname` still starts with the caller's intended prefix.
 *    This is the defense-in-depth net for anything the first two checks did not
 *    anticipate (e.g. a scheme or authority smuggled in some other way).
 *  - rejects any resolved pathname starting with `/internal/` (or exactly `/internal`),
 *    regardless of prefix, so a proxy can never reach Core's loopback-only internal
 *    surface even if a future prefix change made that path otherwise "in scope".
 *
 * Callers pass the segments Next.js already decoded for them (do not re-decode before
 * calling this). The returned `pathname` includes the query string when `search` is
 * given, ready to append directly to a resolved upstream base.
 */

export type UpstreamPathRejectionReason =
  | 'invalid-segment'
  | 'double-encoded-dot-segment'
  | 'unresolvable-url'
  | 'origin-mismatch'
  | 'prefix-escape'
  | 'internal-path'

export interface ResolveUpstreamPathOk {
  ok: true
  pathname: string
}

export interface ResolveUpstreamPathError {
  ok: false
  reason: UpstreamPathRejectionReason
}

export type ResolveUpstreamPathResult = ResolveUpstreamPathOk | ResolveUpstreamPathError

export interface ResolveUpstreamPathParams {
  /** The upstream path prefix this proxy is confined to, e.g. `/api/contacts` or `/storage`. */
  prefix: string
  /** The Next.js-decoded catch-all path segments (already split, already decoded once). */
  segments: readonly string[] | undefined
  /** The request's query string, including leading `?` if present. Optional. */
  search?: string
  /**
   * A synthetic base origin used only to detect a path/segment that would otherwise
   * resolve outside `prefix` once run through the URL parser (e.g. `//evil`-style
   * escapes). This does not need to be, and should not be assumed to be, the real
   * upstream origin — callers may resolve the real upstream origin separately (and can
   * try several candidate bases) once this function has confirmed the path is safe.
   */
  base?: string
}

const DEFAULT_VALIDATION_BASE = 'http://upstream-path-validation.invalid'

// Rejects `/`, `\`, and any C0 control character or DEL. A literal `:` or `%` is allowed
// here — `encodeURIComponent` re-encodes both before the segment is joined into the
// upstream path, so neither can change origin or path structure.
// eslint-disable-next-line no-control-regex
const DISALLOWED_CHARACTERS = /[/\\\x00-\x1f\x7f]/

function isDotSegment(value: string): boolean {
  return value === '.' || value === '..'
}

// Caps how many extra decode passes `decodesToDotSegment` will take on a single segment.
// Real double-encoding attacks resolve in one or two extra passes; this bound just keeps
// a pathological input (or a decode that never reaches a fixed point) from looping.
const MAX_EXTRA_DECODE_PASSES = 5

/**
 * True if decoding `segment` one or more further times ever lands exactly on `.` or `..`.
 * Stops early — without rejecting — the moment a pass throws (malformed `%` escape, e.g.
 * a literal `%` or `100%`) or stops changing the value, so it never flags an opaque
 * value that merely contains `:` or `%`.
 */
function decodesToDotSegment(segment: string): boolean {
  let current = segment
  for (let pass = 0; pass < MAX_EXTRA_DECODE_PASSES; pass += 1) {
    let next: string
    try {
      next = decodeURIComponent(current)
    } catch {
      return false
    }
    if (isDotSegment(next)) return true
    if (next === current) return false
    current = next
  }
  return false
}

function trimTrailingSlash(value: string): string {
  return value.length > 1 && value.endsWith('/') ? value.slice(0, -1) : value
}

export function resolveUpstreamPath(params: ResolveUpstreamPathParams): ResolveUpstreamPathResult {
  const prefix = trimTrailingSlash(params.prefix)
  const segments = params.segments ?? []
  const search = params.search ?? ''
  const base = params.base ?? DEFAULT_VALIDATION_BASE

  for (const segment of segments) {
    if (segment.length === 0 || isDotSegment(segment) || DISALLOWED_CHARACTERS.test(segment)) {
      return { ok: false, reason: 'invalid-segment' }
    }

    if (decodesToDotSegment(segment)) {
      return { ok: false, reason: 'double-encoded-dot-segment' }
    }
  }

  const encodedSuffix = segments.map((segment) => encodeURIComponent(segment)).join('/')
  const joinedPath = `${prefix}${encodedSuffix ? `/${encodedSuffix}` : ''}${search}`

  let baseUrl: URL
  let resolved: URL
  try {
    baseUrl = new URL(base)
    resolved = new URL(joinedPath, baseUrl)
  } catch {
    return { ok: false, reason: 'unresolvable-url' }
  }

  if (resolved.origin !== baseUrl.origin) {
    return { ok: false, reason: 'origin-mismatch' }
  }

  if (resolved.pathname !== prefix && !resolved.pathname.startsWith(`${prefix}/`)) {
    return { ok: false, reason: 'prefix-escape' }
  }

  if (resolved.pathname === '/internal' || resolved.pathname.startsWith('/internal/')) {
    return { ok: false, reason: 'internal-path' }
  }

  return { ok: true, pathname: `${resolved.pathname}${resolved.search}` }
}
