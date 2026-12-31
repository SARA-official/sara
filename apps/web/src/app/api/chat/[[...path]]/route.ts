import { NextRequest, NextResponse } from 'next/server'
import { buildCoreForwardHeaders, forwardToCore } from '@/app/api/_core-proxy'
import { createClient } from '@/lib/supabase/server'
import { resolveUpstreamPath } from '@/lib/api/upstream-path'

function buildChatPath(request: NextRequest, paramsPath: string[] | undefined): string | null {
  const result = resolveUpstreamPath({
    prefix: '/api/chat',
    segments: paramsPath,
    search: request.nextUrl.search || '',
  })
  return result.ok ? result.pathname : null
}

/**
 * A transcript and a copy are the whole conversation, and Core answers when it has read all of it: the
 * largest has thousands of messages. These two get as long as Node waits for an answer; every other chat
 * route keeps the short limit.
 */
const TIMEOUT_MS = 15_000
const WHOLE_CONVERSATION_TIMEOUT_MS = 300_000
const WHOLE_CONVERSATION_PATH = /^\/api\/chat\/threads\/[^/?]+\/(?:transcript|duplicate)(?:\?|$)/u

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
      console.warn('Chat proxy: unable to resolve session token', error)
    }
  }

  const contentType = request.headers.get('content-type')
  if (contentType) {
    headers['content-type'] = contentType
  }

  return headers
}

async function proxyChatRequest(
  request: NextRequest,
  params: Promise<{ path?: string[] }>
): Promise<NextResponse> {
  try {
    const { path } = await params
    const corePath = buildChatPath(request, path)
    if (corePath === null) {
      return NextResponse.json({ error: 'Invalid path' }, { status: 400 })
    }
    const method = request.method.toUpperCase()
    const body = method === 'GET' || method === 'HEAD' ? undefined : await request.text()

    const response = await forwardToCore(request, corePath, {
      method,
      headers: await resolveForwardHeaders(request),
      body: body && body.length > 0 ? body : undefined,
      timeoutMs: WHOLE_CONVERSATION_PATH.test(corePath) ? WHOLE_CONVERSATION_TIMEOUT_MS : TIMEOUT_MS,
    })

    const payload = await response.text()
    const contentDisposition = response.headers.get('content-disposition')
    return new NextResponse(payload, {
      status: response.status,
      headers: {
        'content-type': response.headers.get('content-type') || 'application/json',
        // The name of a file Core sends, such as the Markdown of a chat.
        ...(contentDisposition ? { 'content-disposition': contentDisposition } : {}),
      },
    })
  } catch (error) {
    console.error('Error proxying /api/chat request:', error)
    return NextResponse.json({ error: 'Failed to reach chat backend' }, { status: 502 })
  }
}

export async function GET(request: NextRequest, context: { params: Promise<{ path?: string[] }> }) {
  return proxyChatRequest(request, context.params)
}

export async function POST(
  request: NextRequest,
  context: { params: Promise<{ path?: string[] }> }
) {
  return proxyChatRequest(request, context.params)
}

export async function PUT(request: NextRequest, context: { params: Promise<{ path?: string[] }> }) {
  return proxyChatRequest(request, context.params)
}

export async function PATCH(
  request: NextRequest,
  context: { params: Promise<{ path?: string[] }> }
) {
  return proxyChatRequest(request, context.params)
}

export async function DELETE(
  request: NextRequest,
  context: { params: Promise<{ path?: string[] }> }
) {
  return proxyChatRequest(request, context.params)
}

export async function OPTIONS(
  request: NextRequest,
  context: { params: Promise<{ path?: string[] }> }
) {
  return proxyChatRequest(request, context.params)
}
