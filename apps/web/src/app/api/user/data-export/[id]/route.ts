import { NextRequest } from 'next/server'
import { proxyToAuthenticatedCore } from '@/app/api/_core-proxy'

export async function GET(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params
  return proxyToAuthenticatedCore(
    request,
    `/api/user/data-export/${encodeURIComponent(id)}${request.nextUrl.search || ''}`
  )
}
