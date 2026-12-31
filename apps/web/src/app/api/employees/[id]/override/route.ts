import { NextRequest, NextResponse } from 'next/server'
import { buildCoreForwardHeaders, forwardToCore } from '@/app/api/_core-proxy'

export async function GET(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const { id } = await params
    const response = await forwardToCore(
      request,
      `/api/employees/${encodeURIComponent(id)}/override`,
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
    console.error('Error proxying employee override get:', error)
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 })
  }
}

export async function PATCH(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const { id } = await params
    const body = await request.json()
    const response = await forwardToCore(
      request,
      `/api/employees/${encodeURIComponent(id)}/override`,
      {
        method: 'PATCH',
        headers: {
          ...buildCoreForwardHeaders(request),
          'content-type': 'application/json',
        },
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
    console.error('Error proxying employee override patch:', error)
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 })
  }
}
