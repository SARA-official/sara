import { randomUUID } from 'node:crypto'

import Fastify, { type FastifyInstance } from 'fastify'
import { SignJWT } from 'jose'
import { sql, type Kysely } from 'kysely'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

import { closeDatabase, getDatabase, type Database } from '../../config/database'
import { env } from '../../config/env'
import { registerDatabaseTenantRouteScope } from '../../middleware/database-tenant-route-scope'
import { registerRequestContextHooks } from '../../middleware/request-context'
import { threadRoutes } from '../../routes/chat/threads'
import { createTestDb, ensureTenant } from '../../tests/heartbeat/test-fixtures'
import { assertTenantContextTestDatabaseEnvironment } from '../../tests/heartbeat/tenant-context-test-database'

vi.hoisted(() => {
  // Synthetic JWT settings for the isolated integration runner.
  process.env.SUPABASE_JWT_SECRET = globalThis.crypto.randomUUID()
  process.env.SUPABASE_JWT_ISSUER = 'https://chat-client-thread-id.test.invalid/auth/v1'
  process.env.SARA_AUTH_LEGACY_HS256_ENABLED = 'true'
})

const tenant = randomUUID()
const foreignTenant = randomUUID()
const actors = {
  owner: { userId: randomUUID(), tenantId: tenant },
  member: { userId: randomUUID(), tenantId: tenant },
  foreignMember: { userId: randomUUID(), tenantId: foreignTenant },
}
type Actor = keyof typeof actors

let admin: Kysely<Database>
let app: FastifyInstance
const authorization = new Map<Actor, Record<string, string>>()

function postThread(actor: Actor, payload: object) {
  return app.inject({
    method: 'POST',
    url: '/api/chat/threads',
    headers: authorization.get(actor),
    payload,
  })
}

function fixtureThreads() {
  return admin.selectFrom('chat_threads').selectAll()
    .select(sql<string>`updated_at::text`.as('updated_at_exact'))
    .where('tenant_id', 'in', [tenant, foreignTenant])
    .orderBy('id')
}

function expectGenericConflict(reply: Awaited<ReturnType<typeof postThread>>, thread: {
  id: string
  title: string | null
  owner_user_id: string
}) {
  expect(reply.statusCode).toBe(409)
  expect(reply.json()).toStrictEqual({
    error: { code: 'CHAT_CONFLICT', message: 'The chat thread could not be created.', retryable: false },
    trace_id: expect.any(String),
  })
  expect(reply.body).not.toContain(thread.id)
  expect(reply.body).not.toContain(thread.title!)
  expect(reply.body).not.toContain(thread.owner_user_id)
}

beforeAll(async () => {
  assertTenantContextTestDatabaseEnvironment({
    integrationTests: process.env.SARA_INTEGRATION_TESTS,
    databaseIdentity: process.env.SARA_TEST_DATABASE_IDENTITY,
    testDatabaseUrl: process.env.TEST_DATABASE_URL,
    adminDatabaseUrl: process.env.SARA_TEST_ADMIN_DATABASE_URL,
    runtimeDatabaseUrl: env.DATABASE_URL,
  })
  const identity = await sql<{ role: string; bypass: boolean }>`
    SELECT current_user AS role, rolbypassrls AS bypass
    FROM pg_roles WHERE rolname = current_user`.execute(getDatabase())
  expect(identity.rows).toEqual([{ role: 'sara_app', bypass: false }])

  admin = createTestDb()
  await ensureTenant(admin, tenant)
  await ensureTenant(admin, foreignTenant)
  for (const actor of Object.keys(actors) as Actor[]) {
    const { userId, tenantId } = actors[actor]
    const email = `chat-client-thread-id-${userId}@test.invalid`
    await sql`INSERT INTO auth.users
        (id, aud, role, email, raw_app_meta_data, raw_user_meta_data, created_at, updated_at)
      VALUES (${userId}, 'authenticated', 'authenticated', ${email}, '{}'::jsonb, '{}'::jsonb, now(), now())`
      .execute(admin)
    await sql`INSERT INTO public.user_profiles (id, user_id, email, tenant_id, role)
      VALUES (${userId}, ${userId}, ${email}, ${tenantId}, 'user')`.execute(admin)
    await sql`INSERT INTO public.user_roles (user_id, tenant_id, role)
      VALUES (${userId}, ${tenantId}, 'user')`.execute(admin)
    const token = await new SignJWT({ email, role: 'authenticated', app_metadata: { tenant_id: tenantId } })
      .setProtectedHeader({ alg: 'HS256' })
      .setSubject(userId)
      .setAudience('authenticated')
      .setIssuer(env.SUPABASE_JWT_ISSUER!)
      .setExpirationTime('5m')
      .sign(new TextEncoder().encode(env.SUPABASE_JWT_SECRET!))
    authorization.set(actor, { authorization: `Bearer ${token}`, 'x-sara-tenant-id': tenantId })
  }

  app = Fastify()
  registerRequestContextHooks(app)
  registerDatabaseTenantRouteScope(app)
  await app.register(threadRoutes, { prefix: '/api/chat/threads' })
  await app.ready()
})

afterAll(async () => {
  await app?.close()
  await closeDatabase()
  if (!admin) return
  try {
    await admin.deleteFrom('chat_threads').where('tenant_id', 'in', [tenant, foreignTenant]).execute()
    await admin.deleteFrom('user_roles').where('tenant_id', 'in', [tenant, foreignTenant]).execute()
    await admin.deleteFrom('user_profiles').where('tenant_id', 'in', [tenant, foreignTenant]).execute()
    await admin.deleteFrom('tenant').where('id', 'in', [tenant, foreignTenant]).execute()
    await sql`DELETE FROM auth.users WHERE id in (${sql.join(Object.values(actors).map(actor => actor.userId))})`
      .execute(admin)
  } finally {
    await admin.destroy()
  }
})

describe('POST /api/chat/threads with client_thread_id', () => {
  it('creates exactly one row for two concurrent requests from the same owner', async () => {
    const payload = { client_thread_id: randomUUID(), title: 'TEST 10.93 concurrent creation' }
    const before = await fixtureThreads().execute()
    const replies = await Promise.all([postThread('owner', payload), postThread('owner', payload)])

    for (const reply of replies) {
      expect(reply.statusCode).toBe(201)
      expect(reply.json().id).toBe(payload.client_thread_id)
    }
    const after = await fixtureThreads().execute()
    expect(after).toHaveLength(before.length + 1)
    expect(after.find(thread => thread.id === payload.client_thread_id)).toMatchObject({
      tenant_id: tenant,
      owner_user_id: actors.owner.userId,
      title: payload.title,
    })
  })

  it('returns the committed thread without changing its timestamp, title, or settings', async () => {
    const id = randomUUID()
    const payload = { client_thread_id: id, title: 'TEST 10.93 original', ai_settings: { thinking: 'on' } }
    const initial = await postThread('owner', payload)
    expect(initial.statusCode).toBe(201)
    expect(initial.json().id).toBe(id)

    // Replay the original payload after the owner has changed the stored title and settings.
    const title = 'TEST 10.93 edited title'
    const settings = { thinking: 'off' } as const
    await admin.updateTable('chat_threads').set({ title, ai_settings: settings }).where('id', '=', id).execute()
    const before = await fixtureThreads().execute()

    const replay = await postThread('owner', payload)
    expect(replay.statusCode).toBe(201)
    expect(replay.json()).toMatchObject({ id, title, ai_settings: settings })
    expect(await fixtureThreads().execute()).toEqual(before)
  })

  it.each(['member', 'foreignMember'] as const)('gives %s the generic conflict without changing the thread', async (actor) => {
    const id = randomUUID()
    const created = await postThread('owner', { client_thread_id: id, title: 'TEST 10.93 private thread' })
    expect(created.statusCode).toBe(201)
    const before = await fixtureThreads().execute()
    const thread = before.find(row => row.id === id)!

    const reply = await postThread(actor, { client_thread_id: id, title: 'TEST 10.93 collision' })
    expectGenericConflict(reply, thread)
    expect(await fixtureThreads().execute()).toEqual(before)
  })

  it('gives the owner the same generic conflict for an archived thread', async () => {
    const id = randomUUID()
    const payload = { client_thread_id: id, title: 'TEST 10.93 archived thread' }
    expect((await postThread('owner', payload)).statusCode).toBe(201)
    await admin.updateTable('chat_threads').set({ is_archived: true }).where('id', '=', id).execute()
    const before = await fixtureThreads().execute()
    const thread = before.find(row => row.id === id)!
    expect(thread.is_archived).toBe(true)

    const reply = await postThread('owner', payload)
    expectGenericConflict(reply, thread)
    expect(await fixtureThreads().execute()).toEqual(before)
  })

  it('allocates a new thread ID on each request without a client key', async () => {
    const payload = { title: 'TEST 10.93 server assigned thread IDs' }
    const before = await fixtureThreads().execute()
    const first = await postThread('owner', payload)
    const second = await postThread('owner', payload)

    expect(first.statusCode).toBe(201)
    expect(second.statusCode).toBe(201)
    const firstId = first.json().id
    const secondId = second.json().id
    expect(firstId).not.toBe(secondId)
    const after = await fixtureThreads().execute()
    expect(after).toHaveLength(before.length + 2)
    for (const id of [firstId, secondId]) {
      expect(after.find(thread => thread.id === id)).toMatchObject({
        tenant_id: tenant,
        owner_user_id: actors.owner.userId,
        title: payload.title,
      })
    }
  })
})
