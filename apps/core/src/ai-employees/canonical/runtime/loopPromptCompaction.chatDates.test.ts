
import { describe, expect, it, vi } from 'vitest'
import type { ChatMessage } from '../../../ai-runtime/messages/chatTurnTypes'
import { loadChatMessageSentAt } from '../sources/chat/context'

vi.mock('../../../config/env', () => ({
  env: {},
  workerQueueGateValues: ['chat'],
  heartbeatLaneGateValues: ['chat'],
  preparedAdvanceWorkLaneGateValues: ['chat'],
}))
vi.mock('../../../config/env-loader', () => ({
  loadEnv: () => ({ NODE_ENV: 'test' }),
  workerQueueGateValues: ['chat'],
  heartbeatLaneGateValues: ['chat'],
  preparedAdvanceWorkLaneGateValues: ['chat'],
}))

const owner: ChatMessage = { role: 'user', content: 'TEST What happened overnight?' }
const reply: ChatMessage = { role: 'assistant', content: 'TEST Mail von heute 00:50' }
const current: ChatMessage = { role: 'user', content: 'TEST Guten Morgen!' }
type ChatRow = {
  id: string
  sentAt: string
  message: ChatMessage
  messageKey?: string
  params?: Record<string, unknown>
}
const transcript: ChatRow[] = [
  { id: 'owner', sentAt: '2026-12-03T08:24:00.000Z', message: owner },
  { id: 'reply', sentAt: '2026-12-03T08:25:00.000Z', message: reply },
  { id: 'current', sentAt: '2026-12-04T08:06:00.000Z', message: current },
]

const expectedHistory = [
  `[OWNER MESSAGE · 2026-12-03 09:24:00 GMT+01:00 Europe/Vienna]\n${owner.content}`,
  `${reply.content}\n[HISTORICAL MESSAGE METADATA · sent_at: 2026-12-03 09:25:00 GMT+01:00 Europe/Vienna]`,
  `[BEGIN CURRENT OWNER MESSAGE · 2026-12-04 09:06:00 GMT+01:00 Europe/Vienna]\n${current.content}\n[END CURRENT OWNER MESSAGE]`,
]

describe('persisted chat dates on the provider wire', () => {

  it('excludes timestamps for NoAI and deleted rows even when their ids reach the read', async () => {
    const query = {
      innerJoin: vi.fn().mockReturnThis(),
      select: vi.fn().mockReturnThis(),
      where: vi.fn().mockReturnThis(),
      orderBy: vi.fn().mockReturnThis(),
      execute: vi.fn(),
    }
    query.execute.mockImplementation(async () => {
      const filters = query.where.mock.calls
      return [
        { id: 'owner', created_at: new Date(transcript[0]!.sentAt), ai_context_enabled: true, deleted_at: null },
        { id: 'blocked', created_at: new Date(), ai_context_enabled: false, deleted_at: null },
        { id: 'deleted', created_at: new Date(), ai_context_enabled: true, deleted_at: new Date() },
      ].filter(row => (!filters.some(([name, , value]) => name === 'message.ai_context_enabled' && value === true) ||
        row.ai_context_enabled) && (!filters.some(([name, , value]) => name === 'message.deleted_at' && value === null) ||
        row.deleted_at === null))
    })
    const db = { selectFrom: vi.fn(() => query) } as unknown as Parameters<typeof loadChatMessageSentAt>[0]
    const dates = await loadChatMessageSentAt(db, {
      tenantId: 'owner-tenant',
      threadId: 'test-thread',
      messageIds: new Set(['owner', 'blocked', 'deleted']),
    })
    expect(query.where).toHaveBeenCalledWith('thread.tenant_id', '=', 'owner-tenant')
    expect(query.where).toHaveBeenCalledWith('message.thread_id', '=', 'test-thread')
    expect(dates).toEqual({ owner: transcript[0]!.sentAt })
  })
})
