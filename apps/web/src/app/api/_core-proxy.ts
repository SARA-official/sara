import { NextRequest, NextResponse } from 'next/server'
import { createClient } from '@/lib/supabase/server'
import {
  isUiLocale,
  isValidTimeZone,
  LOCALE_HEADER_NAME,
  TIMEZONE_HEADER_NAME,
} from '@sara/contracts'

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu

function trimTrailingSlash(value: string): string {
  return value.endsWith('/') ? value.slice(0, -1) : value
}

function normalizeCoreBase(candidate: string): string {
  const value = trimTrailingSlash(candidate.trim())
  if (!value) return value

  // Core dev backend on :3001 is plain HTTP in this stack.
  if (value.startsWith('https://') && value.match(/:3001$/)) {
    return `http://${value.slice('https://'.length)}`
  }

  return value
}

export function resolveCoreApiBases(request: NextRequest): string[] {
  const configuredBase = process.env.SARA_CORE_API_URL
  if (configuredBase) return [normalizeCoreBase(configuredBase)]

  const candidates = [
    process.env.API_URL || '',
    'http://127.0.0.1:3001',
    process.env.NEXT_PUBLIC_API_URL || '',
  ]

  const protocol = request.nextUrl.protocol
  const hostname = request.nextUrl.hostname
  const port = request.nextUrl.port

  if (port === '3000') {
    candidates.push(`${protocol}//${hostname}:3001`)
  }

  if (hostname.startsWith('app.')) {
    candidates.push(`${protocol}//api.${hostname.slice('app.'.length)}`)
  }

  const seen = new Set<string>()
  const normalized: string[] = []
  for (const candidate of candidates) {
    if (!candidate.trim()) continue
    const value = normalizeCoreBase(candidate)
    if (seen.has(value)) continue
    seen.add(value)
    normalized.push(value)
  }

  return normalized
}

export function buildCoreForwardHeaders(request: NextRequest): HeadersInit {
  const headers: Record<string, string> = {}

  const authorization = request.headers.get('authorization')
  if (authorization) {
    headers.authorization = authorization
  }

  const cookie = request.headers.get('cookie')
  if (cookie) {
    headers.cookie = cookie
  }

  const traceId = request.headers.get('x-trace-id')
  if (traceId) {
    headers['x-trace-id'] = traceId
  }

  const requestedTenantId = request.headers.get('x-sara-tenant-id')?.trim()
  if (requestedTenantId && UUID_PATTERN.test(requestedTenantId)) {
    // Core remains authoritative for membership and platform-admin scope.
    headers['x-sara-tenant-id'] = requestedTenantId
  }

  const locale = request.headers.get(LOCALE_HEADER_NAME)?.trim()
  if (isUiLocale(locale)) {
    headers['x-user-locale'] = locale
  }

  const timeZone = request.headers.get(TIMEZONE_HEADER_NAME)?.trim()
  if (isValidTimeZone(timeZone)) {
    headers['x-user-timezone'] = timeZone
  }

  // Test-only seam for the forced background-handoff acceptance test (plan item 3.7). Forwarded
  // unconditionally here — Core itself only honors it when
  // SARA_CHAT_TEST_TIMEOUT_OVERRIDE_ENABLED=1 is set on the Core process (never true in
  // production), and even then it can only shorten Core's own foreground budget, never extend it.
  // See apps/core/src/routes/chat/stream.ts (readChatTestForegroundTimeoutOverrideMs).
  const testForegroundTimeoutOverrideMs = request.headers.get('x-sara-chat-test-timeout-ms')?.trim()
  if (testForegroundTimeoutOverrideMs && /^\d+$/.test(testForegroundTimeoutOverrideMs)) {
    headers['x-sara-chat-test-timeout-ms'] = testForegroundTimeoutOverrideMs
  }

  // Defense in depth against the confused-deputy path: Core's loopback-only internal guard
  // treats "loopback peer + no forwarding header" as an internal caller. Forwarding these
  // marks every request that came through this proxy as having passed through a reverse
  // proxy, so it is never mistaken for a direct internal call. Core does not run Fastify with
  // `trustProxy`, so neither header feeds `request.ip`/rate-limit keying or auth today; this
  // is purely a signal for the internal-path guard.
  const inboundForwardedFor = request.headers.get('x-forwarded-for')
  const clientIp = inboundForwardedFor?.split(',')[0]?.trim()
  headers['x-forwarded-for'] = clientIp && clientIp.length > 0 ? clientIp : 'unknown'

  const forwardedHost = request.headers.get('x-forwarded-host') || request.headers.get('host')
  if (forwardedHost) {
    headers['x-forwarded-host'] = forwardedHost
  }

  return headers
}

export async function buildAuthenticatedCoreForwardHeaders(
  request: NextRequest
): Promise<Record<string, string>> {
  const headers = {
    ...buildCoreForwardHeaders(request),
  } as Record<string, string>

  if (!headers.authorization) {
    const supabase = await createClient()
    const {
      data: { session },
    } = await supabase.auth.getSession()
    if (session?.access_token) {
      headers.authorization = `Bearer ${session.access_token}`
    }
  }

  const contentType = request.headers.get('content-type')
  if (contentType) {
    headers['content-type'] = contentType
  }

  return headers
}

interface ForwardCoreOptions {
  method?: string
  headers?: HeadersInit
  body?: BodyInit | null
  timeoutMs?: number
}

export async function forwardToCore(
  request: NextRequest,
  pathWithQuery: string,
  options: ForwardCoreOptions = {}
): Promise<Response> {
  const bases = resolveCoreApiBases(request)
  const { method = 'GET', headers, body, timeoutMs = 5000 } = options

  let lastError: unknown = null

  for (const base of bases) {
    const controller = new AbortController()
    const timeoutId = setTimeout(() => controller.abort(), timeoutMs)

    try {
      const response = await fetch(`${base}${pathWithQuery}`, {
        method,
        headers,
        body,
        cache: 'no-store',
        signal: controller.signal,
      })
      clearTimeout(timeoutId)
      return response
    } catch (error) {
      clearTimeout(timeoutId)
      lastError = error
    }
  }

  throw lastError instanceof Error
    ? lastError
    : new Error(`No reachable core API base URL for ${pathWithQuery}`)
}

interface ProxyCoreOptions {
  method?: string
  body?: BodyInit | null
  timeoutMs?: number
}

async function readForwardBody(
  request: NextRequest,
  method: string
): Promise<BodyInit | undefined> {
  if (method === 'GET' || method === 'HEAD') {
    return undefined
  }

  const buffer = await request.arrayBuffer()
  return buffer.byteLength > 0 ? new Uint8Array(buffer) : undefined
}

export async function proxyToAuthenticatedCore(
  request: NextRequest,
  pathWithQuery: string,
  options: ProxyCoreOptions = {}
): Promise<NextResponse> {
  try {
    const method = (options.method || request.method || 'GET').toUpperCase()
    const body = options.body === undefined ? await readForwardBody(request, method) : options.body
    const response = await forwardToCore(request, pathWithQuery, {
      method,
      headers: await buildAuthenticatedCoreForwardHeaders(request),
      body,
      timeoutMs: options.timeoutMs ?? 15000,
    })

    const payload = await response.arrayBuffer()
    const headers: Record<string, string> = {
      'content-type': response.headers.get('content-type') || 'application/json',
    }

    const cacheControl = response.headers.get('cache-control')
    if (cacheControl) {
      headers['cache-control'] = cacheControl
    }
    // Tells the browser that its sign-in is over; see lib/api/read-retry.ts.
    const signIn = response.headers.get('x-sara-session')
    if (signIn) headers['x-sara-session'] = signIn

    return new NextResponse(payload, {
      status: response.status,
      headers,
    })
  } catch (error) {
    console.error('Error proxying authenticated Core request:', error)
    return NextResponse.json({ error: 'Failed to reach backend' }, { status: 502 })
  }
}
