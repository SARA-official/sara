import { NextRequest } from 'next/server'
import { proxyToAuthenticatedCore } from '@/app/api/_core-proxy'

function avatarPath(request: NextRequest): string {
  return `/api/user/avatar${request.nextUrl.search || ''}`
}

export async function POST(request: NextRequest) {
  return proxyToAuthenticatedCore(request, avatarPath(request), { method: 'POST' })
}

export async function DELETE(request: NextRequest) {
  return proxyToAuthenticatedCore(request, avatarPath(request), { method: 'DELETE' })
}
