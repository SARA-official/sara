import { NextRequest, NextResponse } from 'next/server'
import { buildCoreForwardHeaders, forwardToCore } from '@/app/api/_core-proxy'

export async function POST(request: NextRequest) {
  try {
    const url = new URL(request.url)
    const query = url.searchParams.toString()
    const path = `/api/employees/seed-standard${query ? `?${query}` : ''}`
    const response = await forwardToCore(request, path, {
      method: 'POST',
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
    console.error('Error proxying standard employee seed:', error)
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 })
  }
}
