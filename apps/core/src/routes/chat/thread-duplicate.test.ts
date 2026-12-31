import Fastify from 'fastify'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { as, DENIED, fakeDatabase, MEMBER, OWNER, PRIVATE_THREAD, SHARED_THREAD, TENANT } from './thread-menu.test-fixture'

const fake = vi.hoisted(() => {
  // The env check of the imported services wants a URL; nothing connects to it.
  process.env.DATABASE_URL ??= 'postgres://unit:unit@127.0.0.1:1/unit'
  return { current: null as any }
})
// The repositories take their connection from the runtime module behind config/database.
vi.mock('../../config/database-runtime', async importOriginal => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getDatabase: () => (fake.current ??= fakeDatabase()).db,
}))
vi.mock('../../config/database', async importOriginal => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getDatabase: () => (fake.current ??= fakeDatabase()).db,
}))
vi.mock('../../middleware/auth', async importOriginal => ({
  ...(await importOriginal<Record<string, unknown>>()),
  requireAuth: async (request: any) => {
    request.tenantId = request.headers['x-test-tenant']
    request.user = { id: request.headers['x-test-user'] }
  },
}))
vi.mock('../../ai-employees/registry', () => ({ getDefaultNewChatAgentLoopVersionId: () => 'canonical' }))
vi.mock('../../toolbroker/runtime', async importOriginal => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getToolBrokerHarnessReadiness: async () => ({ schema_ready: false }),
}))
import { registerChatThreadMenuRoutes } from './thread-menu'
import { registerChatErrorContract } from './threadSchemas'
import { chatService } from '../../services/ChatService'

const KEY = '70000000-0000-4000-8000-000000000001'

async function duplicate(id: string, headers: Record<string, string>, payload: object = { title: 'Kopie: Team', idempotency_key: KEY }) {
  const app = Fastify()
  await app.register(async plugin => { registerChatErrorContract(plugin); registerChatThreadMenuRoutes(plugin) })
  try {
    const response = await app.inject({ method: 'POST', url: `/${id}/duplicate`, headers, payload })
    return { status: response.statusCode, body: response.json() }
  } finally { await app.close() }
}

const messageRow = (n: number, extra: Record<string, unknown> = {}) => ({
  id: `60000000-0000-4000-8000-${String(n).padStart(12, '0')}`, role: n % 2 ? 'user' : 'assistant', content: `message ${n}`,
  semantic_type: 'plain', message_key: null, message_params: {}, superseded_by_message_id: null,
  used_snippets: [], sources: [], created_at: new Date(Date.parse('2026-12-29T10:00:00Z') + n * 1000), ...extra,
})

/** The columns of one compiled insert, by name. */
function inserted(table: string) {
  return fake.current.executed.filter((query: any) => query.sql.startsWith(`insert into "${table}"`)).map((query: any) => {
    const columns = query.sql.slice(query.sql.indexOf('(') + 1, query.sql.indexOf(')')).split(', ')
    return Object.fromEntries(columns.map((column: string, index: number) => [column.replaceAll('"', ''), query.parameters[index]]))
  })
}

function source(messages: ReturnType<typeof messageRow>[]) {
  fake.current.respond((sql: string) => sql.startsWith('select "message".* from "chat_messages" as "message"'), () => messages)
  fake.current.respond((sql: string) => sql.startsWith('insert into "chat_threads"'), () => {
    const [values] = inserted('chat_threads')
    return [{ ...values, detected_entities: [] }]
  })
}

beforeEach(async () => { await duplicate(SHARED_THREAD, as(OWNER)); fake.current.reset() })

describe('POST /:id/duplicate', () => {
  it.each(DENIED)('answers 404 and writes nothing when %s', async (_case, id, headers) => {
    expect((await duplicate(id, headers)).status).toBe(404)
    expect(fake.current.executed).toHaveLength(1)
  })

  it('copies a shared chat into a private one of the caller, under the given title', async () => {
    const replaced = messageRow(2)
    const later = messageRow(3)
    replaced.superseded_by_message_id = later.id as never
    source([messageRow(1), replaced, later])
    const result = await duplicate(SHARED_THREAD, as(MEMBER))
    expect(result).toEqual({ status: 201, body: { id: KEY, title: 'Kopie: Team' } })
    expect(inserted('chat_threads')).toMatchObject([{ id: KEY, tenant_id: TENANT, owner_user_id: MEMBER,
      visibility: 'private', title: 'Kopie: Team', is_archived: false }])

    const copies = inserted('chat_messages')
    expect(copies.map((row: any) => row.content)).toEqual(['message 1', 'message 2', 'message 3'])
    expect(copies.every((row: any) => row.thread_id === KEY && !('superseded_by_message_id' in row))).toBe(true)
    // The superseding message exists only after its own insert, so the link follows the inserts.
    const writes = fake.current.executed.filter((query: any) => /^(insert|update)/.test(query.sql))
    expect(writes.at(-1).sql).toMatch(/^update "chat_messages" set "superseded_by_message_id"/)
    expect(writes.at(-1).parameters).toEqual([copies[2].id, KEY, copies[1].id])
    // The whole chat: no anchor message bounds the copy.
    const read = fake.current.executed.find((query: any) => query.sql.startsWith('select "message".*'))
    expect(read.sql).not.toContain('anchor')
  })

  it('duplicates a chat that has no messages yet', async () => {
    source([])
    expect((await duplicate(PRIVATE_THREAD, as(OWNER))).status).toBe(201)
    expect(inserted('chat_messages')).toEqual([])
  })

  it('leaves today\'s branch as it was: bounded by its message, inheriting visibility and name', async () => {
    const first = messageRow(1)
    source([first])
    fake.current.respond((sql: string) => sql.startsWith('select "id" from "chat_messages" where "thread_id"'), () => [{ id: first.id }])
    await chatService.branchThread(SHARED_THREAD, TENANT, { until_message_id: first.id }, MEMBER)
    expect(inserted('chat_threads')).toMatchObject([{ visibility: 'tenant', title: 'Branch - Team plan', owner_user_id: MEMBER }])
    const read = fake.current.executed.find((query: any) => query.sql.startsWith('select "message".*'))
    expect(read.sql).toContain('(message.created_at, message.id) <= (')
    expect(read.parameters).toContain(first.id)
  })

  it('refuses a request without an idempotency key', async () => {
    expect((await duplicate(PRIVATE_THREAD, as(OWNER), { title: 'x' })).status).toBe(400)
    expect(inserted('chat_threads')).toEqual([])
  })
})
