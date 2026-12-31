import { NextRequest, NextResponse } from 'next/server'
import { buildCoreForwardHeaders, forwardToCore } from '@/app/api/_core-proxy'

/*
 * Core has served `/api/tenant/current` since the tenant isolation guardrails landed, and both
 * `lib/api/current-tenant.ts` and `lib/server-core-api.ts` call it through `getApiBaseUrl()`.
 * In the browser that resolves to this origin, so the call reached Next.js, which had no route
 * for it and answered 404. Measured on dev-preview 2026-09-19: `Failed to fetch current tenant
 * (404)`, after which no workspace identity exists and every identity-gated query stays disabled
 * — the contacts list then renders its read error without ever issuing a request.
 *
 * This forwards to Core exactly as the sibling `/api/tenants` proxy does.
 */
export async function GET(request: NextRequest) {
  try {
    const forwardHeaders = buildCoreForwardHeaders(request)
    const response = await forwardToCore(request, '/api/tenant/current', {
      method: 'GET',
      headers: forwardHeaders,
    })

    const bodyText = await response.text()
    const contentType = response.headers.get('content-type') || 'application/json'

    return new NextResponse(bodyText, {
      status: response.status,
      headers: {
        'content-type': contentType,
      },
    })
  } catch (error) {
    console.error('Error in GET /api/tenant/current proxy:', error)
    return NextResponse.json({ error: 'Failed to fetch current tenant' }, { status: 502 })
  }
}
