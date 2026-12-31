import { NextRequest } from 'next/server'
import { proxyToAuthenticatedCore } from '@/app/api/_core-proxy'

type ParamsContext = { params: Promise<{ id: string }> }

async function formalityPath(request: NextRequest, context: ParamsContext): Promise<string> {
  const { id } = await context.params
  return `/api/contacts/${encodeURIComponent(id)}/formality${request.nextUrl.search || ''}`
}

export async function POST(request: NextRequest, context: ParamsContext) {
  return proxyToAuthenticatedCore(request, await formalityPath(request, context), {
    method: 'POST',
  })
}

export async function PATCH(request: NextRequest, context: ParamsContext) {
  return proxyToAuthenticatedCore(request, await formalityPath(request, context), {
    method: 'PATCH',
  })
}
