import { NextRequest } from 'next/server'
import { proxyToAuthenticatedCore } from '@/app/api/_core-proxy'

function accountDeletionPath(request: NextRequest): string {
  return `/api/user/account-deletion${request.nextUrl.search || ''}`
}

export async function GET(request: NextRequest) {
  return proxyToAuthenticatedCore(request, accountDeletionPath(request))
}

export async function POST(request: NextRequest) {
  return proxyToAuthenticatedCore(request, accountDeletionPath(request), { method: 'POST' })
}

export async function DELETE(request: NextRequest) {
  return proxyToAuthenticatedCore(request, accountDeletionPath(request), { method: 'DELETE' })
}
