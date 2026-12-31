import { NextRequest } from 'next/server'
import { proxyToAuthenticatedCore } from '@/app/api/_core-proxy'

type ParamsContext = { params: Promise<{ id: string }> }

async function notificationPath(request: NextRequest, context: ParamsContext): Promise<string> {
  const { id } = await context.params
  return `/api/user/notifications/${encodeURIComponent(id)}${request.nextUrl.search || ''}`
}

export async function PATCH(request: NextRequest, context: ParamsContext) {
  return proxyToAuthenticatedCore(request, await notificationPath(request, context), {
    method: 'PATCH',
  })
}
