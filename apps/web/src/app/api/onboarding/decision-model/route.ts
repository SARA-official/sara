import type { NextRequest } from 'next/server'
import { proxyToAuthenticatedCore } from '@/app/api/_core-proxy'

export async function GET(request: NextRequest) {
  return proxyToAuthenticatedCore(request, '/api/onboarding/decision-model')
}

export async function POST(request: NextRequest) {
  return proxyToAuthenticatedCore(request, '/api/onboarding/decision-model', { method: 'POST' })
}
