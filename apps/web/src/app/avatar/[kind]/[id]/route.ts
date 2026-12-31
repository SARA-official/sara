import { NextRequest, NextResponse } from 'next/server'
import { proxyToAuthenticatedCore } from '@/app/api/_core-proxy'

const allowedKinds = new Set(['user', 'contact', 'agent'])

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ kind: string; id: string }> }
) {
  const { kind, id } = await params

  if (!allowedKinds.has(kind)) {
    return NextResponse.json({ error: 'Invalid avatar kind' }, { status: 400 })
  }

  return proxyToAuthenticatedCore(
    request,
    `/api/avatars/${encodeURIComponent(kind)}/${encodeURIComponent(id)}${request.nextUrl.search}`,
    { method: 'GET' }
  )
}
