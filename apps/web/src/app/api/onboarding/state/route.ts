import type { NextRequest } from 'next/server'
import { proxyToAuthenticatedCore } from '@/app/api/_core-proxy'

const path = '/api/onboarding/state'

export function GET(request: NextRequest) {
  return proxyToAuthenticatedCore(request, path)
}

export function PATCH(request: NextRequest) {
  return proxyToAuthenticatedCore(request, path, { method: 'PATCH' })
}
