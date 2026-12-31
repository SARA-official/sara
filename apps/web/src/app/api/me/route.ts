import { NextRequest, NextResponse } from 'next/server'
import { buildCoreForwardHeaders, forwardToCore } from '@/app/api/_core-proxy'

/*
 * Same gap as `/api/tenant/current`: Core serves `/api/me`, the shell and the settings panels
 * call it against this origin, and Next.js answered 404 because no proxy route existed.
 */
export async function GET(request: NextRequest) {
  try {
    const forwardHeaders = buildCoreForwardHeaders(request)
    const response = await forwardToCore(request, '/api/me', {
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
    console.error('Error in GET /api/me proxy:', error)
    return NextResponse.json({ error: 'Failed to fetch current user' }, { status: 502 })
  }
}
