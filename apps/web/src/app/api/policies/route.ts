import { NextRequest } from 'next/server'
import { proxyToAuthenticatedCore } from '@/app/api/_core-proxy'

function policiesPath(request: NextRequest): string {
  return `/api/policies${request.nextUrl.search || ''}`
}

export async function GET(request: NextRequest) {
  return proxyToAuthenticatedCore(request, policiesPath(request))
}

export async function POST(request: NextRequest) {
  return proxyToAuthenticatedCore(request, policiesPath(request), { method: 'POST' })
}
