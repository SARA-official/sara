import { NextRequest } from 'next/server'
import { proxyToAuthenticatedCore } from '@/app/api/_core-proxy'

export async function GET(request: NextRequest) {
  return proxyToAuthenticatedCore(request, `/api/user/sessions${request.nextUrl.search || ''}`)
}

export async function DELETE(request: NextRequest) {
  return proxyToAuthenticatedCore(request, `/api/user/sessions${request.nextUrl.search || ''}`, { method: 'DELETE' })
}
