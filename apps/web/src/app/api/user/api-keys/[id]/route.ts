import { NextRequest } from 'next/server'
import { proxyToAuthenticatedCore } from '@/app/api/_core-proxy'

type ParamsContext = { params: Promise<{ id: string }> }

async function apiKeyPath(request: NextRequest, context: ParamsContext): Promise<string> {
  const { id } = await context.params
  return `/api/user/api-keys/${encodeURIComponent(id)}${request.nextUrl.search || ''}`
}

async function apiKeyTestPath(request: NextRequest, context: ParamsContext): Promise<string> {
  const { id } = await context.params
  return `/api/user/api-keys/${encodeURIComponent(id)}/test${request.nextUrl.search || ''}`
}

export async function DELETE(request: NextRequest, context: ParamsContext) {
  return proxyToAuthenticatedCore(request, await apiKeyPath(request, context), { method: 'DELETE' })
}

// Backward-compatible saved-key test path for older callers.
export async function POST(request: NextRequest, context: ParamsContext) {
  return proxyToAuthenticatedCore(request, await apiKeyTestPath(request, context), {
    method: 'POST',
  })
}
