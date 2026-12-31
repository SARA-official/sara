import { NextRequest, NextResponse } from 'next/server'

export const dynamic = 'force-dynamic'

interface Interaction {
  id: string
  channel: 'email' | 'linkedin' | 'whatsapp' | 'calendar' | 'other'
  subject?: string
  snippet?: string
  timestamp: string
  direction: 'inbound' | 'outbound'
  replied?: boolean
}

export async function GET(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const { id } = await params
    const searchParams = request.nextUrl.searchParams
    const tenantId = searchParams.get('tenant_id')
    const limit = parseInt(searchParams.get('limit') || '20')

    if (!tenantId) {
      return NextResponse.json({ error: 'tenant_id is required' }, { status: 400 })
    }

    // In the current architecture, interactions are returned as part of the contact-enhanced endpoint
    // This endpoint provides a lightweight way to fetch just interactions
    // For now, return an empty array - interactions can be added later
    return NextResponse.json<Interaction[]>([])
  } catch (error) {
    console.error('Error fetching interactions:', error)
    return NextResponse.json({ error: 'Failed to fetch interactions' }, { status: 500 })
  }
}
