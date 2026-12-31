import { NextRequest, NextResponse } from 'next/server'
import { buildCoreForwardHeaders, forwardToCore } from '@/app/api/_core-proxy'

export async function GET(request: NextRequest) {
  try {
    const response = await forwardToCore(request, '/api/tools/catalog', {
      method: 'GET',
      headers: buildCoreForwardHeaders(request),
    })

    const payload = await response.json().catch(() => null)
    if (!response.ok) {
      return NextResponse.json(payload || { error: 'Backend request failed' }, {
        status: response.status,
      })
    }

    return NextResponse.json(payload)
  } catch (error) {
    console.error('Error proxying tools catalog:', error)
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 })
  }
}
