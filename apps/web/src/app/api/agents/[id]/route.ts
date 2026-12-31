import { NextRequest, NextResponse } from 'next/server'
import { buildCoreForwardHeaders, forwardToCore } from '@/app/api/_core-proxy'

/**
 * Next.js API Route Proxy for /api/agents/[id]
 *
 * Forwards individual agent requests from Next.js to backend API
 */

export async function GET(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const { id } = await params

    const response = await forwardToCore(request, `/api/agents/${encodeURIComponent(id)}`, {
      method: 'GET',
      headers: buildCoreForwardHeaders(request),
    })

    if (!response.ok) {
      if (response.status === 404) {
        return NextResponse.json({ error: 'Agent not found' }, { status: 404 })
      }
      return NextResponse.json({ error: 'Backend request failed' }, { status: response.status })
    }

    const data = await response.json()
    return NextResponse.json(data, {
      headers: {
        'Cache-Control': 'no-store, no-cache, must-revalidate',
      },
    })
  } catch (error) {
    console.error('Error proxying agent request:', error)
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 })
  }
}

export async function PATCH(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const { id } = await params
    const body = await request.json()
    const forwardHeaders = {
      ...buildCoreForwardHeaders(request),
      'content-type': 'application/json',
    }
    const response = await forwardToCore(request, `/api/agents/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      headers: forwardHeaders,
      body: JSON.stringify(body),
    })

    if (!response.ok) {
      return NextResponse.json({ error: 'Backend request failed' }, { status: response.status })
    }

    const data = await response.json()
    return NextResponse.json(data)
  } catch (error) {
    console.error('Error proxying agent update:', error)
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 })
  }
}

export async function DELETE(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const { id } = await params
    const response = await forwardToCore(request, `/api/agents/${encodeURIComponent(id)}`, {
      method: 'DELETE',
      headers: buildCoreForwardHeaders(request),
    })

    if (!response.ok) {
      return NextResponse.json({ error: 'Backend request failed' }, { status: response.status })
    }

    return NextResponse.json({ success: true })
  } catch (error) {
    console.error('Error proxying agent deletion:', error)
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 })
  }
}
