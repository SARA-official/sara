import { NextRequest, NextResponse } from 'next/server'
import { buildCoreForwardHeaders, forwardToCore } from '@/app/api/_core-proxy'
import { resolveUpstreamPath } from '@/lib/api/upstream-path'

function buildAutomationPath(
  request: NextRequest,
  paramsPath: string[] | undefined
): string | null {
  const result = resolveUpstreamPath({
    prefix: '/api/automations',
    segments: paramsPath,
    search: request.nextUrl.search || '',
  })
  return result.ok ? result.pathname : null
}

async function proxyAutomationRequest(
  request: NextRequest,
  params: Promise<{ path?: string[] }>
): Promise<NextResponse> {
  try {
    const { path } = await params
    const corePath = buildAutomationPath(request, path)
    if (corePath === null) {
      return NextResponse.json({ error: 'Invalid path' }, { status: 400 })
    }
    const forwardHeaders = {
      ...buildCoreForwardHeaders(request),
    } as Record<string, string>

    const contentType = request.headers.get('content-type')
    if (contentType) {
      forwardHeaders['content-type'] = contentType
    }

    const method = request.method.toUpperCase()
    const body = method === 'GET' || method === 'HEAD' ? undefined : await request.text()
    const isRunEndpoint = path?.[1] === 'run' || path?.[1] === 'run-now'
    const timeoutMs = isRunEndpoint ? 30000 : 10000

    const response = await forwardToCore(request, corePath, {
      method,
      headers: forwardHeaders,
      body: body && body.length > 0 ? body : undefined,
      timeoutMs,
    })

    const payload = await response.text()
    const responseContentType = response.headers.get('content-type') || 'application/json'

    return new NextResponse(payload, {
      status: response.status,
      headers: {
        'content-type': responseContentType,
        'cache-control': 'private, no-store, no-cache, max-age=0, must-revalidate',
        pragma: 'no-cache',
        expires: '0',
      },
    })
  } catch (error) {
    console.error('Error proxying /api/automations request:', error)
    return NextResponse.json({ error: 'Failed to reach automation backend' }, { status: 502 })
  }
}

export async function GET(request: NextRequest, context: { params: Promise<{ path?: string[] }> }) {
  return proxyAutomationRequest(request, context.params)
}

export async function POST(
  request: NextRequest,
  context: { params: Promise<{ path?: string[] }> }
) {
  return proxyAutomationRequest(request, context.params)
}

export async function PATCH(
  request: NextRequest,
  context: { params: Promise<{ path?: string[] }> }
) {
  return proxyAutomationRequest(request, context.params)
}

export async function PUT(request: NextRequest, context: { params: Promise<{ path?: string[] }> }) {
  return proxyAutomationRequest(request, context.params)
}

export async function DELETE(
  request: NextRequest,
  context: { params: Promise<{ path?: string[] }> }
) {
  return proxyAutomationRequest(request, context.params)
}
