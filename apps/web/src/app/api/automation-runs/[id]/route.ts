import { NextRequest, NextResponse } from 'next/server'
import { buildCoreForwardHeaders, forwardToCore } from '@/app/api/_core-proxy'

function buildPath(request: NextRequest, id: string): string {
  const query = request.nextUrl.search || ''
  return `/api/automation-runs/${encodeURIComponent(id)}${query}`
}

export async function GET(
  request: NextRequest,
  context: { params: Promise<{ id: string }> }
): Promise<NextResponse> {
  try {
    const { id } = await context.params
    const response = await forwardToCore(request, buildPath(request, id), {
      method: 'GET',
      headers: buildCoreForwardHeaders(request),
    })
    const payload = await response.text()
    const responseContentType = response.headers.get('content-type') || 'application/json'
    return new NextResponse(payload, {
      status: response.status,
      headers: {
        'content-type': responseContentType,
      },
    })
  } catch (error) {
    console.error('Error proxying /api/automation-runs request:', error)
    return NextResponse.json({ error: 'Failed to reach automation run backend' }, { status: 502 })
  }
}
