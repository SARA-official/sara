import { NextRequest } from 'next/server'
import { proxyToAuthenticatedCore } from '@/app/api/_core-proxy'

export async function PATCH(request: NextRequest) {
  return proxyToAuthenticatedCore(request, '/api/user/notifications/read-all', { method: 'PATCH' })
}
