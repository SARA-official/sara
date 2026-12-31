import { NextRequest } from 'next/server'
import { proxyToAuthenticatedCore } from '@/app/api/_core-proxy'

export async function POST(request: NextRequest) {
  return proxyToAuthenticatedCore(request, `/api/user/password${request.nextUrl.search || ''}`, {
    method: 'POST',
  })
}
