import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { resolveChatMessageIdempotencyKey } from '../../services/chat/ChatAdmissionService'

describe('chat message admission contract', () => {
  it('keeps a client idempotency key stable across request trace retries', () => {
    const input = {
      tenantId: '11111111-1111-4111-8111-111111111111',
      threadId: '22222222-2222-4222-8222-222222222222',
      userId: '33333333-3333-4333-8333-333333333333',
      headerValue: 'turn-44444444-4444-4444-8444-444444444444',
    }
    expect(
      resolveChatMessageIdempotencyKey({ ...input, fallbackTraceId: 'trace-a-12345678' })
    ).toBe(resolveChatMessageIdempotencyKey({ ...input, fallbackTraceId: 'trace-b-12345678' }))
  })

  it('scopes the same client key by tenant, thread, and actor', () => {
    const base = {
      tenantId: '11111111-1111-4111-8111-111111111111',
      threadId: '22222222-2222-4222-8222-222222222222',
      userId: '33333333-3333-4333-8333-333333333333',
      bodyValue: 'turn-44444444-4444-4444-8444-444444444444',
      fallbackTraceId: 'trace-a-12345678',
    }
    expect(resolveChatMessageIdempotencyKey(base)).not.toBe(
      resolveChatMessageIdempotencyKey({
        ...base,
        threadId: '55555555-5555-4555-8555-555555555555',
      })
    )
  })

  it('starts Demo request execution after durable dispatch and before returning POST 201', async () => {
    const source = await readFile(
      path.resolve(process.cwd(), 'src/routes/chat/messages.ts'),
      'utf8'
    )
    const routeStart = source.indexOf("'/threads/:threadId/messages'")
    const route = source.slice(routeStart)
    const persisted = route.indexOf('messagePersisted = true')
    const dispatch = route.indexOf('chatTurnLifecycleService.dispatchNext')
    const directStart = route.indexOf('demoRequestChatExecutor.start')
    const response = route.indexOf('return reply.status(201).send(completed)')

    expect(routeStart).toBeGreaterThan(-1)
    expect(persisted).toBeGreaterThan(-1)
    expect(dispatch).toBeGreaterThan(persisted)
    expect(directStart).toBeGreaterThan(dispatch)
    expect(response).toBeGreaterThan(directStart)
    const drain = route.indexOf('await execution', directStart)
    expect(drain).toBeGreaterThan(directStart)
    expect(response).toBeGreaterThan(drain)
    expect(route.slice(directStart, response)).toContain("trigger: 'message_post'")
    expect(route.slice(directStart, response)).toContain('messagePersistedAt: message.created_at')
  })
})
