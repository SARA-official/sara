import { NextRequest } from 'next/server'
import { proxyToAuthenticatedCore } from '@/app/api/_core-proxy'

function apiKeysPath(request: NextRequest): string {
  return `/api/user/api-keys${request.nextUrl.search || ''}`
}

export async function GET(request: NextRequest) {
  return proxyToAuthenticatedCore(request, apiKeysPath(request))
}

export async function POST(request: NextRequest) {
  return proxyToAuthenticatedCore(request, apiKeysPath(request), { method: 'POST' })
}
