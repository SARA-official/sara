import { NextRequest, NextResponse } from 'next/server'
import { buildCoreForwardHeaders, forwardToCore } from '@/app/api/_core-proxy'

export async function GET(request: NextRequest) {
  try {
    const forwardHeaders = buildCoreForwardHeaders(request)
    const response = await forwardToCore(request, '/api/user/available-models', {
      method: 'GET',
      headers: forwardHeaders,
    })

    const payload = await response.text()
    const contentType = response.headers.get('content-type') || 'application/json'

    return new NextResponse(payload, {
      status: response.status,
      headers: {
        'content-type': contentType,
      },
    })
  } catch (error) {
    console.error('Error in GET /api/user/available-models proxy:', error)
    return NextResponse.json({ error: 'Failed to fetch available models' }, { status: 502 })
  }
}
