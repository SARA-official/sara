import { NextRequest, NextResponse } from 'next/server'
import { buildCoreForwardHeaders, forwardToCore } from '@/app/api/_core-proxy'

export async function GET(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const { id } = await params
    const url = new URL(request.url)
    const hatId = url.searchParams.get('hatId')
    const query = hatId ? `?hatId=${encodeURIComponent(hatId)}` : ''
    const response = await forwardToCore(
      request,
      `/api/employees/${encodeURIComponent(id)}/resolved${query}`,
      {
        method: 'GET',
        headers: buildCoreForwardHeaders(request),
      }
    )

    const payload = await response.json().catch(() => null)
    if (!response.ok) {
      return NextResponse.json(payload || { error: 'Backend request failed' }, {
        status: response.status,
      })
    }
    return NextResponse.json(payload)
  } catch (error) {
    console.error('Error proxying employee resolved preview:', error)
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 })
  }
}
