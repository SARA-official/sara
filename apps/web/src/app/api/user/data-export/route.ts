import { NextRequest } from 'next/server'
import { proxyToAuthenticatedCore } from '@/app/api/_core-proxy'

function dataExportPath(request: NextRequest): string {
  return `/api/user/data-export${request.nextUrl.search || ''}`
}

export async function GET(request: NextRequest) {
  return proxyToAuthenticatedCore(request, dataExportPath(request))
}

export async function POST(request: NextRequest) {
  return proxyToAuthenticatedCore(request, dataExportPath(request), { method: 'POST' })
}
