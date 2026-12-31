import { NextRequest, NextResponse } from 'next/server'
import { resolveUpstreamPath } from '@/lib/api/upstream-path'

function trimTrailingSlash(value: string): string {
  return value.endsWith('/') ? value.slice(0, -1) : value
}

/**
 * Parse an absolute URL down to its origin (scheme + host + port).
 *
 * Returns null for anything that is not a parseable absolute URL, so callers
 * never end up comparing half-parsed strings.
 */
function parseOrigin(value: string): string | null {
  try {
    const { origin } = new URL(value)
    return origin && origin !== 'null' ? origin : null
  } catch {
    return null
  }
}

/**
 * First value of a possibly comma-separated forwarding header.
 */
function firstForwardedValue(value: string | null): string | null {
  if (!value) return null
  const first = value.split(',')[0]?.trim()
  return first ? first : null
}

/**
 * The public origin this request arrived on, as the reverse proxy in front of
 * this service saw it.
 *
 * Follows the same X-Forwarded-* convention already used by
 * `src/lib/supabase/server.ts` (forwarded host first, then `Host`), and falls
 * back to `request.nextUrl` when no host header is present at all.
 */
function getRequestOrigin(request: NextRequest): string | null {
  const host =
    firstForwardedValue(request.headers.get('x-forwarded-host')) ??
    firstForwardedValue(request.headers.get('host'))

  if (host) {
    const forwardedProto = firstForwardedValue(request.headers.get('x-forwarded-proto'))
    const proto = forwardedProto === 'https' ? 'https' : 'http'
    const origin = parseOrigin(`${proto}://${host}`)
    if (origin) return origin
  }

  try {
    return parseOrigin(request.nextUrl.origin)
  } catch {
    return null
  }
}

/**
 * Storage bases to try, with this service's own public origin removed.
 *
 * On some hosts `SUPABASE_URL` is (mis)configured to the service's own public
 * origin. Proxying to it sends the request straight back through the reverse
 * proxy into this same route, which then recurses without bound. Comparing
 * parsed origins — not string prefixes — makes the route refuse that candidate
 * however the environment happens to be configured.
 */
function getSupabaseStorageBases(request: NextRequest): string[] {
  const candidates = [
    process.env.SUPABASE_URL || '',
    process.env.NEXT_PUBLIC_SUPABASE_URL || '',
    'http://127.0.0.1:54321',
  ]
  const selfOrigin = getRequestOrigin(request)
  const seen = new Set<string>()
  const bases: string[] = []

  for (const candidate of candidates) {
    if (!candidate.trim()) continue
    const normalized = trimTrailingSlash(candidate.trim())
    if (seen.has(normalized)) continue
    seen.add(normalized)

    if (selfOrigin && parseOrigin(normalized) === selfOrigin) {
      console.error(
        `Storage proxy: refusing storage base "${normalized}" — it is this service's own origin ` +
          `(${selfOrigin}), so proxying to it would recurse through the public front door.`
      )
      continue
    }

    bases.push(normalized)
  }

  return bases
}

function buildForwardHeaders(request: NextRequest): HeadersInit {
  const headers: Record<string, string> = {}
  const range = request.headers.get('range')
  if (range) headers.range = range
  return headers
}

function buildResponseHeaders(response: Response): HeadersInit {
  const headers = new Headers()
  const forwardedHeaders = [
    'accept-ranges',
    'cache-control',
    'content-disposition',
    'content-length',
    'content-range',
    'content-type',
    'etag',
    'last-modified',
  ]

  for (const header of forwardedHeaders) {
    const value = response.headers.get(header)
    if (value) headers.set(header, value)
  }

  return headers
}

/** Uploads never use the legacy read fallback: a chunk must stay on its configured data plane. */
function getSignedUploadBase(request: NextRequest): string | null {
  const selfOrigins = new Set([getRequestOrigin(request), request.nextUrl.origin])
  for (const candidate of [process.env.SUPABASE_URL, process.env.NEXT_PUBLIC_SUPABASE_URL]) {
    if (!candidate?.trim()) continue
    try {
      const url = new URL(candidate.trim())
      if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password ||
          url.search || url.hash || url.pathname !== '/' || selfOrigins.has(url.origin)) continue
      return url.origin
    } catch {
      // Only an explicitly configured, absolute Storage origin can receive signed upload bytes.
    }
  }
  return null
}

function isTusPath(path: readonly string[]): boolean {
  return path[0] === 'v1' && path[1] === 'upload' && path[2] === 'resumable'
}

function isSignedTusResource(path: readonly string[]): boolean {
  return isTusPath(path) && path[3] === 'sign' && path.length === 5 &&
    /^[A-Za-z0-9_-]+$/.test(path[4])
}

async function proxySignedUploadRequest(
  request: NextRequest,
  path: string[],
  pathname: string
): Promise<NextResponse> {
  const method = request.method.toUpperCase()
  const signedObject = method === 'PUT' && path.length >= 6 &&
    path.slice(0, 4).join('/') === 'v1/object/upload/sign'
  const signedTus = (method === 'POST' && path.join('/') === 'v1/upload/resumable/sign') ||
    (['PATCH', 'HEAD'].includes(method) && isSignedTusResource(path))
  if (!signedObject && !signedTus) {
    return NextResponse.json({ error: 'Unsupported storage upload path or method' }, { status: 405 })
  }
  if ((signedObject && !request.nextUrl.searchParams.get('token')) ||
      (signedTus && !request.headers.get('x-signature'))) {
    return NextResponse.json({ error: 'The signed upload credential is missing' }, { status: 401 })
  }
  const base = getSignedUploadBase(request)
  if (!base) {
    return NextResponse.json(
      { error: 'Storage uploads require an explicitly configured backend origin' }, { status: 502 }
    )
  }
  const headers = new Headers()
  const allowedHeaders = signedTus ? [
    'x-signature', 'tus-resumable', 'upload-offset', 'upload-length', 'upload-metadata',
    'content-type', 'content-length',
  ] : ['content-type', 'content-length']
  for (const name of allowedHeaders) {
    const value = request.headers.get(name)
    if (value !== null) headers.set(name, value)
  }
  try {
    const init: RequestInit & { duplex?: 'half' } = {
      method, headers, cache: 'no-store', redirect: 'manual', signal: request.signal,
    }
    if (method !== 'HEAD' && request.body) {
      init.body = request.body
      init.duplex = 'half'
    }
    const response = await fetch(`${base}${pathname}`, init)
    // Redirects must never replay a signed body or credential to another endpoint.
    if (response.status >= 300 && response.status < 400) {
      await response.body?.cancel()
      return NextResponse.json({ error: 'Storage upload redirects are not supported' }, { status: 502 })
    }
    const responseHeaders = new Headers(buildResponseHeaders(response))
    for (const name of [
      'tus-resumable', 'tus-version', 'tus-extension', 'tus-max-size', 'tus-complete',
      'upload-offset', 'upload-length', 'upload-metadata', 'upload-expires', 'retry-after',
    ]) {
      const value = response.headers.get(name)
      if (value !== null) responseHeaders.set(name, value)
    }
    const location = response.headers.get('location')
    if (signedTus && location) {
      const resource = new URL(location, base)
      const publicOrigin = getRequestOrigin(request)
      // Storage 1.11.2 defaults TUS_URL_PATH to /upload/resumable (without the gateway prefix).
      const resourcePathname = resource.pathname.startsWith('/upload/resumable/')
        ? `/storage/v1${resource.pathname}` : resource.pathname
      const resourcePath = resourcePathname.split('/').slice(2)
      if (!publicOrigin || resource.search || resource.hash ||
          !resourcePathname.startsWith('/storage/') || !isSignedTusResource(resourcePath)) {
        await response.body?.cancel()
        return NextResponse.json({ error: 'Storage returned an invalid upload location' }, { status: 502 })
      }
      responseHeaders.set('location', `${publicOrigin}${resourcePathname}`)
    }
    return new NextResponse(method === 'HEAD' ? null : response.body, {
      status: response.status, headers: responseHeaders,
    })
  } catch {
    // Fetch errors can contain the signed URL; never log the credential or try another backend.
    return NextResponse.json({ error: 'Failed to reach the configured storage upload backend' }, { status: 502 })
  }
}

async function proxyStorageRequest(
  request: NextRequest,
  params: Promise<{ path?: string[] }>
): Promise<NextResponse> {
  const { path } = await params
  const resolvedPath = resolveUpstreamPath({
    prefix: '/storage',
    segments: path,
    search: request.nextUrl.search || '',
  })
  if (!resolvedPath.ok) {
    return NextResponse.json({ error: 'Invalid path' }, { status: 400 })
  }
  const method = request.method.toUpperCase()
  if (!['GET', 'HEAD'].includes(method) || (method === 'HEAD' && isTusPath(path ?? []))) {
    return proxySignedUploadRequest(request, path ?? [], resolvedPath.pathname)
  }
  const bases = getSupabaseStorageBases(request)
  let lastError: unknown = null

  if (bases.length === 0) {
    console.error(
      "Storage proxy: no usable storage base — every candidate resolved to this service's own origin."
    )
    return NextResponse.json(
      { error: 'Storage proxy is not configured with a usable backend origin' },
      { status: 502 }
    )
  }

  for (const base of bases) {
    try {
      const response = await fetch(`${base}${resolvedPath.pathname}`, {
        method,
        headers: buildForwardHeaders(request),
        cache: 'no-store',
      })

      return new NextResponse(response.body, {
        status: response.status,
        headers: buildResponseHeaders(response),
      })
    } catch (error) {
      lastError = error
    }
  }

  console.error('Storage proxy failed:', lastError)
  return NextResponse.json({ error: 'Failed to fetch storage object' }, { status: 502 })
}

export async function GET(request: NextRequest, context: { params: Promise<{ path?: string[] }> }) {
  return proxyStorageRequest(request, context.params)
}

export async function HEAD(
  request: NextRequest,
  context: { params: Promise<{ path?: string[] }> }
) {
  return proxyStorageRequest(request, context.params)
}

export async function PUT(request: NextRequest, context: { params: Promise<{ path?: string[] }> }) {
  return proxyStorageRequest(request, context.params)
}

export async function POST(request: NextRequest, context: { params: Promise<{ path?: string[] }> }) {
  return proxyStorageRequest(request, context.params)
}

export async function PATCH(request: NextRequest, context: { params: Promise<{ path?: string[] }> }) {
  return proxyStorageRequest(request, context.params)
}
