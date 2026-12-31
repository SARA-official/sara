import { NextRequest } from 'next/server'
import { proxyToAuthenticatedCore } from '@/app/api/_core-proxy'

type ParamsContext = { params: Promise<{ id: string }> }

async function policyPath(request: NextRequest, context: ParamsContext): Promise<string> {
  const { id } = await context.params
  return `/api/policies/${encodeURIComponent(id)}${request.nextUrl.search || ''}`
}

export async function GET(request: NextRequest, context: ParamsContext) {
  return proxyToAuthenticatedCore(request, await policyPath(request, context))
}

export async function PATCH(request: NextRequest, context: ParamsContext) {
  return proxyToAuthenticatedCore(request, await policyPath(request, context), { method: 'PATCH' })
}

export async function DELETE(request: NextRequest, context: ParamsContext) {
  return proxyToAuthenticatedCore(request, await policyPath(request, context), { method: 'DELETE' })
}
