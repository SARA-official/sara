import { NextRequest } from 'next/server'
import { proxyToAuthenticatedCore } from '@/app/api/_core-proxy'

export async function POST(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params
  return proxyToAuthenticatedCore(
    request,
    `/api/user/api-keys/${encodeURIComponent(id)}/test${request.nextUrl.search || ''}`,
    { method: 'POST' }
  )
}
