import type { NextRequest } from 'next/server'
import { proxyToAuthenticatedCore } from '@/app/api/_core-proxy'

export function POST(request: NextRequest) {
  return proxyToAuthenticatedCore(request, '/api/onboarding/state/thread', { method: 'POST' })
}
