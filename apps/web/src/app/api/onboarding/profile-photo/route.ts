import type { NextRequest } from 'next/server'
import { proxyToAuthenticatedCore } from '@/app/api/_core-proxy'

const corePath = '/api/onboarding/profile-photo'

export async function GET(request: NextRequest) {
  return proxyToAuthenticatedCore(request, corePath)
}

export async function POST(request: NextRequest) {
  return proxyToAuthenticatedCore(request, corePath, { method: 'POST' })
}
