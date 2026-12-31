import { NextRequest } from 'next/server'
import { proxyToAuthenticatedCore } from '@/app/api/_core-proxy'

function preferencesPath(request: NextRequest): string {
  return `/api/user/preferences${request.nextUrl.search || ''}`
}

export async function GET(request: NextRequest) {
  return proxyToAuthenticatedCore(request, preferencesPath(request))
}

export async function PATCH(request: NextRequest) {
  return proxyToAuthenticatedCore(request, preferencesPath(request), { method: 'PATCH' })
}
