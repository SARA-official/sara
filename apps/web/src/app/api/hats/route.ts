import { NextRequest, NextResponse } from 'next/server'
import { buildCoreForwardHeaders, forwardToCore } from '@/app/api/_core-proxy'

export async function GET(request: NextRequest) {
  const tenantId = request.nextUrl.searchParams.get('tenant_id')

  try {
    const forwardHeaders = buildCoreForwardHeaders(request)
    const query = tenantId ? `?tenant_id=${encodeURIComponent(tenantId)}` : ''
    const response = await forwardToCore(request, `/api/hats${query}`, {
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
    console.error('Error in GET /api/hats proxy:', error)
    return NextResponse.json({ error: 'Failed to fetch hats' }, { status: 502 })
  }
}
