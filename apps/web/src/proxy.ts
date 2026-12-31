/**
 * Next.js Proxy.
 *
 * This project uses `src/app`, so the active Next.js 16 proxy file must live in
 * `src/proxy.ts` at the same level as `app`.
 */

import { NextResponse, type NextRequest } from 'next/server'
import { resolveCompatibilityRoute } from '@sara/contracts'
import { ROUTE_PATH_HEADER, FULL_CATALOG_PROBE_HEADER } from '@/i18n/client-catalog'

export async function proxy(request: NextRequest) {
  const normalizedUrl = request.nextUrl.clone()
  let removedStaleRsc = false

  // Guard against stale/shared internal Next.js RSC URLs being opened as document URLs.
  // If "_rsc" leaks into a normal browser navigation, users can see raw flight payload.
  if (request.method === 'GET' && request.nextUrl.searchParams.has('_rsc')) {
    const isRscRequest = Boolean(request.headers.get('rsc'))
    if (!isRscRequest) {
      normalizedUrl.searchParams.delete('_rsc')
      removedStaleRsc = true
    }
  }

  if (request.method === 'GET' || request.method === 'HEAD') {
    const query: Record<string, string | readonly string[]> = {}
    for (const key of new Set(normalizedUrl.searchParams.keys())) {
      const values = normalizedUrl.searchParams.getAll(key)
      query[key] = values.length === 1 ? values[0] : values
    }
    const compatibility = resolveCompatibilityRoute({
      pathname: normalizedUrl.pathname,
      query,
    })
    if (compatibility) {
      const redirectUrl = normalizedUrl.clone()
      redirectUrl.pathname = compatibility.pathname
      redirectUrl.search = ''
      redirectUrl.hash = compatibility.fragment ? `#${compatibility.fragment}` : ''
      for (const [key, value] of Object.entries(compatibility.query)) {
        if (typeof value === 'string') redirectUrl.searchParams.set(key, value)
        else for (const item of value) redirectUrl.searchParams.append(key, item)
      }
      redirectUrl.searchParams.set('sara_compat_source', compatibility.aliasId)
      redirectUrl.searchParams.set('sara_compat_target', compatibility.targetRouteId)
      const response = NextResponse.redirect(redirectUrl)
      response.headers.set('Cache-Control', 'private, no-store')
      response.headers.set('Deprecation', 'true')
      response.headers.set('Link', `<${compatibility.pathname}>; rel="successor-version"`)
      return response
    }
  }

  if (removedStaleRsc) return NextResponse.redirect(normalizedUrl)
  const routeHeaders = new Headers(request.headers)
  routeHeaders.set(ROUTE_PATH_HEADER, normalizedUrl.pathname)
  routeHeaders.delete(FULL_CATALOG_PROBE_HEADER)
  const probe = normalizedUrl.searchParams.get('__today_probe') ?? ''
  if (
    normalizedUrl.pathname === '/' &&
    normalizedUrl.searchParams.get('__today_catalog') === 'full' &&
    ['normal', 'empty'].includes(normalizedUrl.searchParams.get('__today_measure') ?? '') &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(probe)
  ) {
    routeHeaders.set(FULL_CATALOG_PROBE_HEADER, '1')
  }
  return NextResponse.next({ request: { headers: routeHeaders } })
}

export const config = {
  matcher: ['/((?!_next/static|_next/image|favicon.ico|api|.*\\..*).*)'],
}
