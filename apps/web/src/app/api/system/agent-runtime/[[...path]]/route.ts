import { NextRequest, NextResponse } from 'next/server'
import { buildCoreForwardHeaders, forwardToCore } from '@/app/api/_core-proxy'
import { createClient } from '@/lib/supabase/server'
import { resolveUpstreamPath } from '@/lib/api/upstream-path'

function buildRuntimePath(request: NextRequest, paramsPath: string[] | undefined): string | null {
  const result = resolveUpstreamPath({
    prefix: '/api/system/agent-runtime',
    segments: paramsPath,
    search: request.nextUrl.search || '',
  })
  return result.ok ? result.pathname : null
}

async function resolveForwardHeaders(request: NextRequest): Promise<Record<string, string>> {
  const headers = {
    ...buildCoreForwardHeaders(request),
  } as Record<string, string>

  if (!headers.authorization) {
    try {
      const supabase = await createClient()
      const {
        data: { session },
      } = await supabase.auth.getSession()
      if (session?.access_token) {
        headers.authorization = `Bearer ${session.access_token}`
      }
    } catch (error) {
      console.warn('Agent runtime proxy: unable to resolve session token', error)
    }
  }

  const contentType = request.headers.get('content-type')
  if (contentType) {
    headers['content-type'] = contentType
  }

  return headers
}

async function proxyRuntimeRequest(
  request: NextRequest,
  params: Promise<{ path?: string[] }>
): Promise<NextResponse> {
  try {
    const { path } = await params
    const corePath = buildRuntimePath(request, path)
    if (corePath === null) {
      return NextResponse.json({ error: 'Invalid path' }, { status: 400 })
    }
    const method = request.method.toUpperCase()
    const body = method === 'GET' || method === 'HEAD' ? undefined : await request.text()

    const response = await forwardToCore(request, corePath, {
      method,
      headers: await resolveForwardHeaders(request),
      body: body && body.length > 0 ? body : undefined,
      timeoutMs: 15000,
    })

    const payload = await response.text()
    return new NextResponse(payload, {
      status: response.status,
      headers: {
        'content-type': response.headers.get('content-type') || 'application/json',
      },
    })
  } catch (error) {
    console.error('Error proxying /api/system/agent-runtime request:', error)
    return NextResponse.json({ error: 'Failed to reach agent runtime backend' }, { status: 502 })
  }
}

export async function GET(request: NextRequest, context: { params: Promise<{ path?: string[] }> }) {
  return proxyRuntimeRequest(request, context.params)
}

export async function POST(
  request: NextRequest,
  context: { params: Promise<{ path?: string[] }> }
) {
  return proxyRuntimeRequest(request, context.params)
}

export async function PUT(request: NextRequest, context: { params: Promise<{ path?: string[] }> }) {
  return proxyRuntimeRequest(request, context.params)
}

export async function PATCH(
  request: NextRequest,
  context: { params: Promise<{ path?: string[] }> }
) {
  return proxyRuntimeRequest(request, context.params)
}

export async function DELETE(
  request: NextRequest,
  context: { params: Promise<{ path?: string[] }> }
) {
  return proxyRuntimeRequest(request, context.params)
}

export async function OPTIONS(
  request: NextRequest,
  context: { params: Promise<{ path?: string[] }> }
) {
  return proxyRuntimeRequest(request, context.params)
}
