import { randomUUID } from 'node:crypto'
import Fastify, { type FastifyInstance, type InjectOptions } from 'fastify'
import { SignJWT } from 'jose'
import { sql, type Kysely } from 'kysely'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

vi.hoisted(() => {
  // Synthetic JWT settings, used only by the isolated integration runner.
  process.env.SUPABASE_JWT_SECRET = globalThis.crypto.randomUUID()
  process.env.SUPABASE_JWT_ISSUER = 'https://chat-shared-writes.test.invalid/auth/v1'
  process.env.SARA_AUTH_LEGACY_HS256_ENABLED = 'true'
})

import { closeDatabase, getDatabase, type Database } from '../../config/database'
import { env } from '../../config/env'
import { registerDatabaseTenantRouteScope } from '../../middleware/database-tenant-route-scope'
import { registerRequestContextHooks } from '../../middleware/request-context'
import { messageRoutes } from '../../routes/chat/messages'
import { threadRoutes } from '../../routes/chat/threads'
import { createTenantContextTestDb, createTestDb, ensureTenant } from '../../tests/heartbeat/test-fixtures'
import { ChatNoteService } from '../atomic-units/ChatNoteService'

const tenant = randomUUID()
const foreignTenant = randomUUID()
const owner = randomUUID()
const member = randomUUID()
const tenantAdmin = randomUUID()
const foreignMember = randomUUID()
const agent = randomUUID()
const shared = randomUUID()
const retiredProactive = randomUUID()
const memberMessage = randomUUID()
const legacyMessage = randomUUID()
const assistantMessage = randomUUID()
const expiredMessage = randomUUID()
const proactiveMessage = randomUUID()
const rollbackTrigger = `chat_shared_writes_${shared.replaceAll('-', '')}`

let admin: Kysely<Database>
let app: FastifyInstance
const authorization = new Map<string, Record<string, string>>()
const threadUrl = `/api/chat/threads/${shared}`
const messageUrl = (id: string) => `/api/chat/messages/${id}`

async function request(actor: string, method: InjectOptions['method'], url: string, payload?: object) {
  return app.inject({ method, url, headers: authorization.get(actor), ...(payload ? { payload } : {}) })
}

async function state() {
  const [threads, messages, sources, notebook, actions, audit, revisions] = await Promise.all([
    admin.selectFrom('chat_threads').selectAll().where('tenant_id', '=', tenant).orderBy('id').execute(),
    admin.selectFrom('chat_messages').selectAll().where('thread_id', 'in', [shared, retiredProactive]).orderBy('id').execute(),
    admin.selectFrom('object_ref').selectAll().where('tenant_id', '=', tenant).orderBy('id').execute(),
    admin.selectFrom('atomic_unit').selectAll().where('tenant_id', '=', tenant).orderBy('id').execute(),
    admin.selectFrom('atomic_unit_governed_action').selectAll().where('tenant_id', '=', tenant).orderBy('id').execute(),
    admin.selectFrom('audit_activity').selectAll().where('tenant_id', '=', tenant).orderBy('id').execute(),
    admin.selectFrom('audit_revisions').selectAll().where('tenant_id', '=', tenant).orderBy('id').execute(),
  ])
  return { threads, messages, sources, notebook, actions, audit, revisions }
}

beforeAll(async () => {
  admin = createTestDb()
  const runtime = createTenantContextTestDb()
  try {
    for (const db of [runtime, getDatabase()]) {
      const identity = await sql<{ role: string; bypass: boolean }>`
        SELECT current_user AS role, rolbypassrls AS bypass
        FROM pg_roles WHERE rolname = current_user`.execute(db)
      expect(identity.rows).toEqual([{ role: 'sara_app', bypass: false }])
    }
  } finally {
    await runtime.destroy()
  }
  await ensureTenant(admin, tenant)
  await ensureTenant(admin, foreignTenant)
  for (const [userId, tenantId, role] of [
    [owner, tenant, 'user'],
    [member, tenant, 'user'],
    [tenantAdmin, tenant, 'admin'],
    [foreignMember, foreignTenant, 'user'],
  ] as const) {
    const email = `chat-shared-writes-${userId}@test.invalid`
    await sql`INSERT INTO auth.users
        (id, aud, role, email, raw_app_meta_data, raw_user_meta_data, created_at, updated_at)
      VALUES (${userId}, 'authenticated', 'authenticated', ${email}, '{}'::jsonb, '{}'::jsonb, now(), now())`
      .execute(admin)
    await sql`INSERT INTO public.user_profiles (id, user_id, email, tenant_id, role)
      VALUES (${userId}, ${userId}, ${email}, ${tenantId}, ${role})`.execute(admin)
    await sql`INSERT INTO public.user_roles (user_id, tenant_id, role)
      VALUES (${userId}, ${tenantId}, ${role})`.execute(admin)
    const token = await new SignJWT({ email, role: 'authenticated', app_metadata: { tenant_id: tenantId } })
      .setProtectedHeader({ alg: 'HS256' }).setSubject(userId).setAudience('authenticated')
      .setIssuer(env.SUPABASE_JWT_ISSUER!).setExpirationTime('5m')
      .sign(new TextEncoder().encode(env.SUPABASE_JWT_SECRET!))
    authorization.set(userId, { authorization: `Bearer ${token}`, 'x-sara-tenant-id': tenantId })
  }
  await sql`INSERT INTO public.agent (id, tenant_id, name, display_name, role, agent_key)
    VALUES (${agent}, ${tenant}, 'TEST 1.100', 'TEST 1.100', 'executive', 'test-1100')`.execute(admin)
  // A processing fixture skips the ordinary GET's optional context-prewarm enqueue.
  await sql`INSERT INTO public.chat_threads
      (id, tenant_id, owner_user_id, visibility, title, agent_status, assigned_agent_id, is_archived)
    VALUES (${shared}, ${tenant}, ${owner}, 'tenant', 'TEST 1.100 shared writes', 'processing', null, false),
      (${retiredProactive}, ${tenant}, ${owner}, 'private', 'TEST 1.100 retired Proactive', 'idle', ${agent}, true)`
    .execute(admin)
  await sql`INSERT INTO public.user_settings (tenant_id, user_id, key, value)
    VALUES (${tenant}, ${owner}, 'sara.proactive',
      ${JSON.stringify({ thread_id: randomUUID(), agent_id: agent })}::jsonb)`.execute(admin)
  await sql`INSERT INTO public.chat_messages (id, thread_id, role, content, message_params)
    VALUES (${memberMessage}, ${shared}, 'user', 'TEST 1.100 proven contribution', '{}'::jsonb),
      (${legacyMessage}, ${shared}, 'user', 'TEST 1.100 legacy contribution',
        ${JSON.stringify({ user_id: member })}::jsonb),
      (${assistantMessage}, ${shared}, 'assistant', 'TEST 1.100 assistant reply', '{}'::jsonb),
      (${expiredMessage}, ${shared}, 'user', 'TEST 1.100 expired contribution', '{}'::jsonb),
      (${proactiveMessage}, ${retiredProactive}, 'user', 'TEST 1.100 retired contribution', '{}'::jsonb)`
    .execute(admin)
  await sql`UPDATE public.chat_messages SET deleted_at = now() - interval '31 days',
      purge_at = now() - interval '1 day', deleted_by = ${member}, deletion_reason = 'TEST 1.100 expired'
    WHERE id = ${expiredMessage}`.execute(admin)
  await sql`INSERT INTO public.chat_turn
      (tenant_id, thread_id, user_message_id, final_message_id, requested_by_user_id, agent_id)
    VALUES (${tenant}, ${shared}, ${memberMessage}, ${assistantMessage}, ${member}, ${agent}),
      (${tenant}, ${shared}, ${expiredMessage}, null, ${member}, ${agent})`.execute(admin)
  await admin.insertInto('object_ref').values([memberMessage, assistantMessage].map(objectId => ({
    tenant_id: tenant, object_type: 'chat_message', object_id: objectId, source_hash: 'a'.repeat(64),
    privacy_flags: { ai_context_enabled: true },
  }))).execute()

  app = Fastify()
  registerRequestContextHooks(app)
  registerDatabaseTenantRouteScope(app)
  await app.register(threadRoutes, { prefix: '/api/chat/threads' })
  await app.register(messageRoutes, { prefix: '/api/chat' })
  await app.ready()
})

// The integration runner owns the isolated database. Remove only this fixture's rows.
afterAll(async () => {
  await app?.close()
  await closeDatabase()
  if (!admin) return
  try {
    await admin.deleteFrom('chat_threads').where('tenant_id', '=', tenant).execute()
    await admin.deleteFrom('user_settings').where('tenant_id', '=', tenant).execute()
    await admin.deleteFrom('object_ref').where('tenant_id', '=', tenant).execute()
    await admin.deleteFrom('audit_revisions').where('tenant_id', '=', tenant).execute()
    await admin.deleteFrom('audit_activity').where('tenant_id', '=', tenant).execute()
    await admin.deleteFrom('agent').where('tenant_id', '=', tenant).execute()
    await admin.deleteFrom('user_roles').where('tenant_id', 'in', [tenant, foreignTenant]).execute()
    await admin.deleteFrom('user_profiles').where('tenant_id', 'in', [tenant, foreignTenant]).execute()
    await admin.deleteFrom('tenant').where('id', 'in', [tenant, foreignTenant]).execute()
    await sql`DELETE FROM auth.users WHERE id in (${sql.join([owner, member, tenantAdmin, foreignMember])})`.execute(admin)
  } finally {
    await admin.destroy()
  }
})

describe('shared Chat mutation authorization through the authenticated HTTP routes', () => {
  it('keeps shared reads available and gives denied writes no effect, including for tenant admins', async () => {
    for (const actor of [owner, member, tenantAdmin]) {
      expect((await request(actor, 'GET', threadUrl)).statusCode).toBe(200)
    }
    expect((await request(foreignMember, 'GET', threadUrl)).statusCode).toBe(404)

    const before = await state()
    const notebook = vi.spyOn(ChatNoteService.prototype, 'deleteWithThread')
    try {
      for (const actor of [member, tenantAdmin, foreignMember]) {
        expect((await request(actor, 'PATCH', threadUrl, { title: 'TEST 1.100 denied' })).statusCode).toBe(404)
        expect((await request(actor, 'DELETE', threadUrl)).statusCode).toBe(404)
        expect((await request(actor, 'DELETE', messageUrl(assistantMessage))).statusCode).toBe(404)
        expect((await request(actor, 'PATCH', `${messageUrl(memberMessage)}/context`, {
          ai_context_enabled: false,
        })).statusCode).toBe(404)
      }
      for (const actor of [tenantAdmin, foreignMember]) {
        expect((await request(actor, 'POST', `${messageUrl(expiredMessage)}/restore`)).statusCode).toBe(404)
      }
      expect((await request(member, 'DELETE', messageUrl(legacyMessage))).statusCode).toBe(404)
      expect((await request(owner, 'PATCH', threadUrl, {
        visibility: 'private', title: 'TEST 1.100 rejected together',
      })).statusCode).toBe(400)
      expect((await request(owner, 'PATCH', threadUrl, { visibility: null })).statusCode).toBe(400)
      expect((await request(owner, 'PATCH', `/api/chat/threads/${retiredProactive}`, {
        title: 'TEST 1.100 fixed thread',
      })).statusCode).toBe(409)
      expect((await request(owner, 'DELETE', `/api/chat/threads/${retiredProactive}`)).statusCode).toBe(409)
      expect((await request(owner, 'DELETE', messageUrl(proactiveMessage))).statusCode).toBe(409)
      expect(notebook).not.toHaveBeenCalled()
      expect(await state()).toEqual(before)
    } finally {
      notebook.mockRestore()
    }
  })

  it('allows the documented owner patch and context switch and the contributor lifecycle within the existing deadline', async () => {
    const patch = await request(owner, 'PATCH', threadUrl, {
      title: 'TEST 1.100 owner patch', current_mode: 'brainstorm', detected_entities: [], ai_settings: null,
      tenant_id: foreignTenant, ignored_extension: true,
    })
    expect(patch.statusCode).toBe(200)
    expect(patch.json()).toMatchObject({ title: 'TEST 1.100 owner patch', current_mode: 'brainstorm', ai_settings: null })
    expect((await request(owner, 'PATCH', `${messageUrl(memberMessage)}/context`, {
      ai_context_enabled: false,
    })).statusCode).toBe(200)
    expect((await request(member, 'DELETE', messageUrl(memberMessage))).statusCode).toBe(204)
    const beforeRestore = await state()
    const deleted = beforeRestore.messages.find(row => row.id === memberMessage)!
    const source = beforeRestore.sources.find(row => row.object_id === memberMessage)!
    expect(deleted).toMatchObject({ deleted_by: member, ai_context_enabled: false })
    expect(deleted.purge_at!.getTime() - deleted.deleted_at!.getTime()).toBe(30 * 86_400_000)
    expect(source).toMatchObject({ deleted_at: deleted.deleted_at, privacy_flags: { ai_context_enabled: false } })
    expect((await request(tenantAdmin, 'POST', `${messageUrl(memberMessage)}/restore`)).statusCode).toBe(404)
    expect((await request(member, 'POST', `${messageUrl(expiredMessage)}/restore`)).statusCode).toBe(409)
    expect(await state()).toEqual(beforeRestore)
    expect((await request(member, 'POST', `${messageUrl(memberMessage)}/restore`)).statusCode).toBe(204)
    const restored = await state()
    expect(restored.messages.find(row => row.id === memberMessage)).toMatchObject({ deleted_at: null, purge_at: null })
    expect(restored.sources.find(row => row.object_id === memberMessage)?.deleted_at).toBeNull()
    expect(restored.audit.map(({ action, actor_id }) => [action, actor_id])).toEqual(
      expect.arrayContaining([['soft_delete', member], ['restore', member]])
    )
  })

  it('rolls back before returning a failed thread DELETE and deletes the thread and sources on success', async () => {
    const before = await state()
    const trigger = sql.id(rollbackTrigger)
    await sql`CREATE FUNCTION public.${trigger}() RETURNS trigger LANGUAGE plpgsql
      AS $$ BEGIN RAISE EXCEPTION 'TEST 1.100 forced final DELETE failure'; END; $$`.execute(admin)
    try {
      await sql`CREATE TRIGGER ${trigger} BEFORE DELETE ON public.chat_threads FOR EACH ROW
        WHEN (OLD.id = ${sql.lit(shared)}::uuid) EXECUTE FUNCTION public.${trigger}()`.execute(admin)
      const reply = await request(owner, 'DELETE', threadUrl)
      expect(reply.statusCode).toBe(500)
      expect(reply.json().error.message).toContain('TEST 1.100 forced final DELETE failure')
      expect(await state()).toEqual(before)
    } finally {
      await sql`DROP TRIGGER IF EXISTS ${trigger} ON public.chat_threads`.execute(admin)
      await sql`DROP FUNCTION public.${trigger}()`.execute(admin)
    }
    expect((await request(owner, 'DELETE', threadUrl)).statusCode).toBe(204)
    const after = await state()
    expect(after.threads.some(row => row.id === shared)).toBe(false)
    expect(after.messages.some(row => row.thread_id === shared)).toBe(false)
    expect(after.sources).toHaveLength(2)
    expect(after.sources.every(row => row.deleted_at !== null)).toBe(true)
  })
})
