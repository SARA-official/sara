import { NextRequest, NextResponse } from 'next/server'
import { buildCoreForwardHeaders, forwardToCore } from '@/app/api/_core-proxy'

export async function POST(request: NextRequest) {
  try {
    const rawBody = await request.text()
    const forwardHeaders = {
      ...buildCoreForwardHeaders(request),
      'content-type': request.headers.get('content-type') || 'application/json',
    } as Record<string, string>

    const telegramSecret = request.headers.get('x-telegram-bot-api-secret-token')
    if (telegramSecret) {
      forwardHeaders['x-telegram-bot-api-secret-token'] = telegramSecret
    }

    const response = await forwardToCore(request, '/api/integrations/telegram/webhook', {
      method: 'POST',
      headers: forwardHeaders,
      body: rawBody,
      timeoutMs: 15000,
    })

    const payload = await response.text()
    return new NextResponse(payload, {
      status: response.status,
      headers: {
        'content-type': response.headers.get('content-type') || 'application/json',
      },
    })
  } catch (error) {
    console.error('Telegram webhook proxy failed:', error)
    return NextResponse.json({ error: 'Failed to proxy Telegram webhook' }, { status: 500 })
  }
}
