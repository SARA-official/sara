/** `turn_message_id`: the stored state of exactly one turn, read by a chat whose stream may have fallen silent. */
import Fastify from 'fastify'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { as, DENIED, fakeDatabase, MEMBER, OWNER, PRIVATE_THREAD, SHARED_THREAD, TENANT, THREADS } from './thread-menu.test-fixture'

const fake = vi.hoisted(() => {
  process.env.DATABASE_URL ??= 'postgres://unit:unit@127.0.0.1:1/unit'
  return { current: null as any }
})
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
import { threadRoutes } from './threads'

const QUESTION = '60000000-0000-4000-8000-000000000001'
const ANSWER = '60000000-0000-4000-8000-000000000002'
const isTurnRead = (sql: string) => sql.includes('from "chat_turn"') && sql.includes('"user_message_id" = ')

async function get(url: string, headers: Record<string, string>) {
  const app = Fastify()
  await app.register(threadRoutes)
  try { const response = await app.inject({ url, headers }); return { status: response.statusCode, body: response.json() } }
  finally { await app.close() }
}

beforeEach(() => fake.current?.reset())

describe('GET /:id?turn_message_id', () => {
  it('names the stored state of the asked turn, bound to the tenant and the thread', async () => {
    await get(`/${PRIVATE_THREAD}`, as(OWNER))
    fake.current.reset()
    fake.current.respond(isTurnRead, () => [{ id: 'turn', user_message_id: QUESTION, status: 'completed', final_message_id: ANSWER,
      terminal_reason: 'internal' }])
    const result = await get(`/${PRIVATE_THREAD}?turn_message_id=${QUESTION}`, as(OWNER))
    expect(result.status).toBe(200)
    expect(result.body.turn).toEqual({ user_message_id: QUESTION, status: 'completed', final_message_id: ANSWER })
    const read = fake.current.executed.find((query: { sql: string }) => isTurnRead(query.sql))
    expect(read.parameters).toEqual(expect.arrayContaining([TENANT, PRIVATE_THREAD, QUESTION]))
  })

  it('reads no turn when none is asked for, and names none that is not in this thread', async () => {
    const plain = await get(`/${PRIVATE_THREAD}`, as(OWNER))
    expect(plain.body).not.toHaveProperty('turn')
    expect(fake.current.executed.some((query: { sql: string }) => isTurnRead(query.sql))).toBe(false)
    const foreign = await get(`/${PRIVATE_THREAD}?turn_message_id=${QUESTION}`, as(OWNER))
    expect(foreign.status).toBe(200)
    expect(foreign.body).not.toHaveProperty('turn')
  })

  it.each(DENIED)('answers 404 and reads no turn when %s', async (_case, id, headers) => {
    const result = await get(`/${id}?turn_message_id=${QUESTION}`, headers)
    expect(result.status).toBe(404)
    expect(fake.current.executed.some((query: { sql: string }) => isTurnRead(query.sql))).toBe(false)
  })
})


describe('cold chat open', () => {
  const run = '60000000-0000-4000-8000-000000000003'
  const byRun = (sql: string) => sql.includes('from "chat_turn"') && sql.includes('"active_run_id" = ')
  async function open(actor: string, patch: Record<string, unknown> = {}) {
    await get('/' + SHARED_THREAD, as(actor))
    fake.current.reset()
    fake.current.respond((sql: string) => sql.startsWith('select * from "chat_threads"'), () => [{
      ...THREADS.find(t => t.id === SHARED_THREAD), agent_status: 'processing', last_agent_run_id: run,
    }])
    fake.current.respond(byRun, () => [{ thread_id: SHARED_THREAD, requested_by_user_id: OWNER,
      active_run_id: run, user_message_id: QUESTION, status: 'running', final_message_id: null, ...patch }])
    return get('/' + SHARED_THREAD, as(actor))
  }

  it('identifies the active question to its requester without a prior watch', async () => {
    const result = await open(OWNER)
    expect(result.status).toBe(200)
    expect(result.body.turn).toEqual({ user_message_id: QUESTION, status: 'running', final_message_id: null })
    expect(fake.current.executed.find((query: { sql: string }) => byRun(query.sql)).parameters)
      .toEqual(expect.arrayContaining([TENANT, run]))
  })

  it('never identifies another member’s turn or an ended, stopped or unrelated turn', async () => {
    for (const [actor, patch] of [[MEMBER, {}], [OWNER, { requested_by_user_id: MEMBER }],
      [OWNER, { thread_id: PRIVATE_THREAD }], [OWNER, { status: 'queued' }],
      [OWNER, { cancel_requested_at: new Date() }], [OWNER, { final_message_id: ANSWER }]] as const) {
      const result = await open(actor, patch)
      expect(result.status).toBe(200)
      expect(result.body).not.toHaveProperty('turn')
    }
  })
})
