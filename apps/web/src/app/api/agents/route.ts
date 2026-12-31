import { NextRequest, NextResponse } from 'next/server'
import { buildCoreForwardHeaders, forwardToCore } from '@/app/api/_core-proxy'

/**
 * Next.js API Route Proxy for /api/agents
 *
 * Forwards requests from Next.js (port 3000) to backend API (port 3001)
 *
 * Reference: docs/milestones/18-ai-employees.md
 */

export async function GET(request: NextRequest) {
  try {
    const { searchParams } = new URL(request.url)
    const tenant_id = searchParams.get('tenant_id')
    const query = tenant_id ? `?tenant_id=${encodeURIComponent(tenant_id)}` : ''

    const response = await forwardToCore(request, `/api/agents${query}`, {
      method: 'GET',
      headers: buildCoreForwardHeaders(request),
    })

    if (!response.ok) {
      return NextResponse.json({ error: 'Backend request failed' }, { status: response.status })
    }

    const data = await response.json()
    return NextResponse.json(data)
  } catch (error) {
    console.error('Error proxying agents request:', error)
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 })
  }
}

export async function POST(request: NextRequest) {
  try {
    const body = await request.json()

    const forwardHeaders = {
      ...buildCoreForwardHeaders(request),
      'content-type': 'application/json',
    }

    const response = await forwardToCore(request, '/api/agents', {
      method: 'POST',
      headers: forwardHeaders,
      body: JSON.stringify(body),
    })

    if (!response.ok) {
      return NextResponse.json({ error: 'Backend request failed' }, { status: response.status })
    }

    const data = await response.json()
    return NextResponse.json(data, { status: 201 })
  } catch (error) {
    console.error('Error proxying agent creation:', error)
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 })
  }
}
