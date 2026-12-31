import { describe, expect, it } from 'vitest'
import type { Kysely } from 'kysely'

import type { Database } from '../../../config/database'
import {
  chatTurnStageWriter,
  emitChatWorkingStateEvents,
  prepareChatWorkingStateEvent,
  writeChatWorkingStateEvents,
  type ChatWorkingStateEventInput,
  type DeferredChatWorkingState,
} from './DeferredChatWorkingState'

const tenantId = '11111111-1111-4111-8111-111111111111'
const sessionId = '22222222-2222-4222-8222-222222222222'
const runId = '33333333-3333-4333-8333-333333333333'
const threadId = '44444444-4444-4444-8444-444444444444'

const input = (overrides: Partial<ChatWorkingStateEventInput> = {}): ChatWorkingStateEventInput => ({
  tenantId, sessionId, runId, threadId, stepIndex: 1, toolName: 'workspace_read',
  presentationScope: 'primary', phase: 'started', status: 'running', detail: 'reading',
  progressKey: 'read', ...overrides,
})

const frame = (overrides: Partial<ChatWorkingStateEventInput> = {}): DeferredChatWorkingState =>
  prepareChatWorkingStateEvent(input(overrides))!

// Any property access means a query was attempted: the guard must end before the driver.
const untouchedDatabase = () => new Proxy({}, {
  get(_target, property) {
    throw new Error(`database touched: ${String(property)}`)
  },
}) as unknown as Kysely<Database>

describe('DeferredChatWorkingState scope ids', () => {
  it('accepts an empty batch without opening the database', async () => {
    await expect(writeChatWorkingStateEvents(untouchedDatabase(),
      { tenantId, sessionId, runId, events: [] })).resolves.toBeUndefined()
  })

  it.each(['tenantId', 'sessionId', 'runId'] as const)(
    'names an empty %s before the transaction starts', async field => {
      const db = untouchedDatabase()
      await expect(writeChatWorkingStateEvents(db, {
        tenantId, sessionId, runId, events: [frame()], [field]: '',
      })).rejects.toThrow(`WORKING_BOOKKEEPING_SCOPE_ID_EMPTY: ${field}`)
    })

  it('rejects a frame without an id before the transaction starts', async () => {
    const db = untouchedDatabase()
    await expect(writeChatWorkingStateEvents(db, {
      tenantId, sessionId, runId, events: [{ ...frame(), id: ' ' }],
    })).rejects.toThrow('WORKING_BOOKKEEPING_EVENT_ID_EMPTY')
  })

  it('keeps skipping frames that arrive before the run identity exists', async () => {
    const db = untouchedDatabase()
    await expect(emitChatWorkingStateEvents({ db, events: [input({ runId: '' })] }))
      .resolves.toBeUndefined()
    await expect(emitChatWorkingStateEvents({ db, events: [input({ threadId: null })] }))
      .resolves.toBeUndefined()
  })
})

describe('Chat preparation stage writer', () => {
  it('publishes the live phase without touching the database or writing a row', async () => {
    const published: unknown[] = []
    const writer = chatTurnStageWriter(untouchedDatabase(), event => {
      published.push(event)
      return true
    })
    await writer({
      tenantId, sessionId, threadId, chatTurnId: 'turn-1', sourceMessageId: 'message-1',
      id: 'frame-1', stage: 'chat_context_sources', createdAt: '2026-12-19T22:00:00.000Z',
    })
    expect(published).toEqual([{
      tenantId, sessionId, threadId, chatTurnId: 'turn-1', sourceMessageId: 'message-1',
      eventId: 'frame-1', toolName: 'chat_context_sources',
      progressKey: 'chat.tools.chatContextSources', createdAt: '2026-12-19T22:00:00.000Z',
    }])
  })
})
