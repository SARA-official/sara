import { NextRequest, NextResponse } from 'next/server'
import { buildCoreForwardHeaders, forwardToCore } from '@/app/api/_core-proxy'

export async function GET(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const { id } = await params
    const { searchParams } = new URL(request.url)
    const hatId = searchParams.get('hatId')
    if (!hatId) {
      return NextResponse.json({ error: 'hatId is required' }, { status: 400 })
    }

    const response = await forwardToCore(
      request,
      `/api/employees/${encodeURIComponent(id)}/hat-overlay?hatId=${encodeURIComponent(hatId)}`,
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
    console.error('Error proxying hat overlay get:', error)
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 })
  }
}

export async function PATCH(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const { id } = await params
    const { searchParams } = new URL(request.url)
    const hatId = searchParams.get('hatId')
    if (!hatId) {
      return NextResponse.json({ error: 'hatId is required' }, { status: 400 })
    }
    const body = await request.json()
    const headers = {
      ...buildCoreForwardHeaders(request),
      'content-type': 'application/json',
    }

    const response = await forwardToCore(
      request,
      `/api/employees/${encodeURIComponent(id)}/hat-overlay?hatId=${encodeURIComponent(hatId)}`,
      {
        method: 'PATCH',
        headers,
        body: JSON.stringify(body),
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
    console.error('Error proxying hat overlay patch:', error)
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 })
  }
}
