import pg from 'pg'
import { Kysely, PostgresDialect, sql } from 'kysely'
import { expect, it, vi } from 'vitest'

vi.mock('../../config/database', () => ({ getDatabase: () => ({}) }))
// These registry ports are unrelated to listing messages and load uninstalled plugin packages.
vi.mock('../../ai-employees/registry', () => ({ getDefaultNewChatAgentLoopVersionId: () => null }))
vi.mock('../../toolbroker/runtime', () => ({
  getToolBrokerHarnessReadiness: async () => ({ ready: true, reasons: [] }),
}))
import { ChatService } from '../ChatService'

// Existing vitest.integration.config.ts integration-guard verifies isolated DB before this test.
it('projects exact scoped turn associations once per message and refuses an unauthorized thread first', async () => {
  const queries: string[] = []
  const db = new Kysely<any>({
    dialect: new PostgresDialect({
      pool: new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL, max: 1 }),
    }),
    log: (event) => {
      if (event.level === 'query') queries.push(event.query.sql)
    },
  })
  try {
    await sql`CREATE TEMP TABLE chat_messages (id text PRIMARY KEY, thread_id text, role text, content text, semantic_type text, chat_turn_id text, created_at timestamptz)`.execute(
      db
    )
    await sql`CREATE TEMP TABLE chat_turn (id text PRIMARY KEY, tenant_id text, thread_id text, user_message_id text, UNIQUE(tenant_id,user_message_id))`.execute(
      db
    )
    await sql`CREATE TEMP TABLE chat_message_attachments (tenant_id text, message_id text, created_at timestamptz)`.execute(
      db
    )
    await db
      .insertInto('chat_turn')
      .values([
        {
          id: 'turn-valid',
          tenant_id: 'tenant-a',
          thread_id: 'thread-a',
          user_message_id: 'user-valid',
        },
        {
          id: 'turn-other-thread',
          tenant_id: 'tenant-a',
          thread_id: 'thread-b',
          user_message_id: 'user-other-thread',
        },
        {
          id: 'turn-other-tenant',
          tenant_id: 'tenant-b',
          thread_id: 'thread-a',
          user_message_id: 'user-other-tenant',
        },
      ])
      .execute()
    const fixtures = [
      ['user-valid', 'user', null],
      ['understanding', 'assistant', 'turn-valid'],
      ['legacy', 'assistant', null],
      ['user-other-thread', 'user', null],
      ['user-other-tenant', 'user', null],
      ['wrong-thread', 'assistant', 'turn-other-thread'],
      ['wrong-tenant', 'assistant', 'turn-other-tenant'],
      ['nearby', 'assistant', null],
    ] as const
    await db
      .insertInto('chat_messages')
      .values(
        fixtures.map(([id, role, turn], index) => ({
          id,
          thread_id: 'thread-a',
          role,
          content: id,
          semantic_type: id === 'understanding' ? 'understanding' : 'plain',
          chat_turn_id: turn,
          created_at: new Date(Date.UTC(2026, 9, 17, 0, 0, index)),
        }))
      )
      .execute()
    const service = new ChatService(db as never)
    const authorize = vi
      .spyOn(service, 'getThreadById')
      .mockImplementation(async (threadId, tenantId, userId) =>
        threadId === 'thread-a' && tenantId === 'tenant-a' && userId === 'owner-a'
          ? ({ id: threadId } as never)
          : null
      )
    // Stub unrelated enrichment ports, not the actual relation query or DTO normalization.
    vi.spyOn(service as any, 'loadRuntimeTracesForMessages').mockResolvedValue(new Map())
    vi.spyOn(service as any, 'loadWebCapturesForMessages').mockResolvedValue(new Map())
    queries.length = 0
    const messages = await service.listMessages('thread-a', 'tenant-a', 'owner-a')
    expect(authorize).toHaveBeenCalledWith('thread-a', 'tenant-a', 'owner-a')
    expect(messages.map((message) => message.id)).toEqual(fixtures.map(([id]) => id))
    expect(
      messages.map((message) => [message.chat_turn_id, message.chat_turn_user_message_id])
    ).toEqual([
      ['turn-valid', 'user-valid'],
      ['turn-valid', 'user-valid'],
      [null, null],
      [null, null],
      [null, null],
      ['turn-other-thread', null],
      ['turn-other-tenant', null],
      [null, null],
    ])
    expect(messages.every((message) => !Object.hasOwn(message, 'user_message_turn_id'))).toBe(true)
    expect(queries.filter((query) => query.includes('from "chat_messages"'))).toHaveLength(1)
    const before = queries.length
    await expect(service.listMessages('thread-a', 'tenant-b', 'owner-a')).rejects.toMatchObject({
      code: 'NOT_FOUND',
    })
    expect(queries).toHaveLength(before)
  } finally {
    await db.destroy()
  }
})
