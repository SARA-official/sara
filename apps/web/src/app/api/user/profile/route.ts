import { NextRequest } from 'next/server'
import { proxyToAuthenticatedCore } from '@/app/api/_core-proxy'

function profilePath(request: NextRequest): string {
  return `/api/user/profile${request.nextUrl.search || ''}`
}

export async function GET(request: NextRequest) {
  return proxyToAuthenticatedCore(request, profilePath(request))
}

export async function PATCH(request: NextRequest) {
  return proxyToAuthenticatedCore(request, profilePath(request), { method: 'PATCH' })
}
