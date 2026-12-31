import { NextRequest } from 'next/server'
import { proxyToAuthenticatedCore } from '@/app/api/_core-proxy'

function notificationsPath(request: NextRequest): string {
  return `/api/user/notifications${request.nextUrl.search || ''}`
}

export async function GET(request: NextRequest) {
  return proxyToAuthenticatedCore(request, notificationsPath(request))
}

export async function PATCH(request: NextRequest) {
  return proxyToAuthenticatedCore(request, notificationsPath(request), { method: 'PATCH' })
}
