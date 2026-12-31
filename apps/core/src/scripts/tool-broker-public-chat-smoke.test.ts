import { describe, expect, it } from 'vitest'

import {
  buildPublicChatSmokeAssistantReport,
  publicChatSmokeRequestId,
} from './tool-broker-public-chat-smoke'

describe('public chat smoke assistant report', () => {
  it('emits the user-message POST request id, not the stream id, and the full answer', () => {
    const assistantContent = 'Persisted assistant answer. '.repeat(120)
    const messagePostResponse = new Response(null, {
      headers: {
        'x-request-id': 'user-message-post-request-123',
        authorization: 'Bearer private-response-credential',
      },
    })
    const streamResponse = new Response(null, {
      headers: { 'x-request-id': 'chat-stream-request-456' },
    })

    const report = buildPublicChatSmokeAssistantReport(
      publicChatSmokeRequestId(messagePostResponse),
      { content: assistantContent }
    )

    expect(report).toEqual({
      request_id: 'user-message-post-request-123',
      assistant_content: assistantContent,
      assistant_content_preview: assistantContent.slice(0, 2_000),
    })
    expect(report.request_id).toBe(messagePostResponse.headers.get('x-request-id'))
    expect(report.request_id).not.toBe(streamResponse.headers.get('x-request-id'))
    expect(report.assistant_content).toHaveLength(assistantContent.length)
    expect(JSON.stringify(report)).not.toContain('Bearer private-response-credential')
  })
})
