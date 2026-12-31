import { NextRequest } from 'next/server'
import { proxyToAuthenticatedCore } from '@/app/api/_core-proxy'

export async function GET(request: NextRequest) {
  return proxyToAuthenticatedCore(
    request,
    `/api/user/notifications/summary${request.nextUrl.search || ''}`
  )
}
