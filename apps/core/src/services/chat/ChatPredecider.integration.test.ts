import { randomUUID } from 'node:crypto'
import { sql, type Kysely } from 'kysely'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Database } from '../../config/database'
import { createTenantContextTestDb, createTestDb, ensureTenant } from '../../tests/heartbeat/test-fixtures'
import { runWithDatabaseTenantContext } from '../DatabaseTenantContext'
import { tryGenerateLeanChatReply } from './ChatPredecider'

const provider = vi.hoisted(() => ({ native: vi.fn(), main: vi.fn() }))

vi.mock('../../ai-runtime/gateway/AIModelGateway', () => ({
  AIModelGateway: class MockAIModelGateway {
    evaluateNativeIntent = provider.native
    generate = provider.main
  },
}))
vi.mock('../../ai-employees/canonical/chatBehavior', () => ({
  loadChatBehavior: async () => ({ instruction: { effective_text: 'Use the owner voice.' } }),
}))

interface Fixture {
  tenantId: string
  otherTenantId: string
  ownerId: string
  outsiderId: string
  threadId: string
  messageIds: string[]
  currentMessageId: string
  now: Date
}

describe('ChatPredecider isolated Schema V1 SQL privacy boundary', () => {
  let adminDb: Kysely<Database>
  let appDb: Kysely<Database>
  let fixture: Fixture
  const fixtures: Fixture[] = []

  async function seedUser(userId: string, tenantId: string, label: string) {
    await adminDb.transaction().execute(async trx => {
      await sql`SELECT set_config('app.tenant_id', ${tenantId}, true), set_config('app.user_id', ${userId}, true)`.execute(trx)
      const email = `chat-predecider-${label}-${userId}@example.test`
      await sql`
        INSERT INTO auth.users (
          id, aud, role, email, encrypted_password, raw_app_meta_data, raw_user_meta_data, created_at, updated_at
        ) VALUES (
          ${userId}, 'authenticated', 'authenticated', ${email}, '',
          ${JSON.stringify({ tenant_id: tenantId })}::jsonb,
          ${JSON.stringify({ tenant_id: tenantId, full_name: label })}::jsonb, NOW(), NOW()
        )
      `.execute(trx)
      await trx.insertInto('user_profiles').values({
        id: userId, user_id: userId, email, full_name: label, tenant_id: tenantId, role: 'user',
      } as never).onConflict(oc => oc.column('user_id').doUpdateSet({
        tenant_id: tenantId, email, full_name: label, role: 'user', updated_at: new Date(),
      })).execute()
      await trx.insertInto('user_roles').values({
        id: randomUUID(), user_id: userId, tenant_id: tenantId, role: 'user', assigned_by: null,
      } as never).execute()
    })
  }

  beforeAll(() => {
    adminDb = createTestDb()
    appDb = createTenantContextTestDb()
  })

  beforeEach(async () => {
    vi.clearAllMocks()
    provider.native.mockResolvedValue({ status: 'completed', trace_id: 'native-test', answers: {
      execution_path: { type: 'choice', choice: 'needs_full_loop', confidence: 0.99 },
    } })
    provider.main.mockRejectedValue(new Error('MAIN must not run in this SQL/privacy probe'))

    const tenantId = randomUUID()
    const otherTenantId = randomUUID()
    const ownerId = randomUUID()
    const outsiderId = randomUUID()
    const threadId = randomUUID()
    const now = new Date()
    const messageIds = [randomUUID(), randomUUID(), randomUUID()]
    const currentMessageId = randomUUID()
    fixture = { tenantId, otherTenantId, ownerId, outsiderId, threadId, messageIds, currentMessageId, now }
    fixtures.push(fixture)

    await ensureTenant(adminDb, tenantId)
    await ensureTenant(adminDb, otherTenantId)
    await seedUser(ownerId, tenantId, 'Owner')
    await seedUser(outsiderId, tenantId, 'Outsider')
    await adminDb.insertInto('chat_threads').values({
      id: threadId, tenant_id: tenantId, owner_user_id: ownerId, visibility: 'private',
      context_type: 'none', title: 'ChatPredecider privacy fixture', is_archived: false,
      created_at: now, updated_at: now,
    } as never).execute()

    const messages = [
      { id: messageIds[0]!, role: 'user', content: 'The first private-history marker.' },
      { id: messageIds[1]!, role: 'assistant', content: 'The second private-history marker.' },
      { id: messageIds[2]!, role: 'user', content: 'The third private-history marker.' },
      { id: currentMessageId, role: 'user', content: 'Please check one of my connected records.' },
    ]
    for (let index = 0; index < messages.length; index += 1) {
      const message = messages[index]!
      await adminDb.insertInto('chat_messages').values({
        ...message, thread_id: threadId, reasoning_content: null, used_snippets: sql`'[]'::jsonb`, sources: sql`'[]'::jsonb`,
        created_at: new Date(now.getTime() - (messages.length - index) * 1000), ai_context_enabled: true,
      } as never).execute()
    }
  })

  afterAll(async () => {
    for (const seeded of fixtures) {
      await adminDb.transaction().execute(async trx => {
        await sql`SELECT set_config('app.tenant_id', ${seeded.tenantId}, true)`.execute(trx)
        await trx.deleteFrom('object_ref').where('tenant_id', '=', seeded.tenantId).execute()
        await trx.deleteFrom('chat_messages').where('thread_id', '=', seeded.threadId).execute()
        await trx.deleteFrom('chat_threads').where('id', '=', seeded.threadId).execute()
        await trx.deleteFrom('user_roles').where('tenant_id', '=', seeded.tenantId).execute()
        await trx.deleteFrom('user_profiles').where('tenant_id', '=', seeded.tenantId).execute()
        await sql`DELETE FROM auth.users WHERE id IN (${seeded.ownerId}::uuid, ${seeded.outsiderId}::uuid)`.execute(trx)
        await trx.deleteFrom('tenant').where('id', 'in', [seeded.tenantId, seeded.otherTenantId]).execute()
      })
    }
    await Promise.all([appDb.destroy(), adminDb.destroy()])
  })

  function input(overrides: Partial<Parameters<typeof tryGenerateLeanChatReply>[1]> = {}) {
    return {
      tenantId: fixture.tenantId, threadId: fixture.threadId, turnId: randomUUID(),
      userMessageId: fixture.currentMessageId, userId: fixture.ownerId, agentId: randomUUID(),
      sessionId: randomUUID(), turnCreatedAt: fixture.now,
      ownerSystemPromptPrefix: 'Pinned owner-authored instructions.',
      ...overrides,
    }
  }

  it('sends the complete authorized history to one native decision using real Kysely/Postgres reads', async () => {
    const result = await runWithDatabaseTenantContext({ tenantId: fixture.tenantId, userId: fixture.ownerId }, () =>
      tryGenerateLeanChatReply(appDb, input()))

    expect(result).toEqual({ kind: 'needs_data' })
    expect(provider.native).toHaveBeenCalledOnce()
    expect(provider.main).not.toHaveBeenCalled()
    expect(provider.native.mock.calls[0]![0].state).toMatchObject({
      current_request: 'Please check one of my connected records.',
      conversation: [
        { role: 'user', content: 'The first private-history marker.' },
        { role: 'assistant', content: 'The second private-history marker.' },
        { role: 'user', content: 'The third private-history marker.' },
      ],
    })
  })

  it('never dispatches when prior history has no-AI or deletion metadata', async () => {
    for (const privacy of [{ no_ai_usage: true, deleted_at: null }, { no_ai_usage: false, deleted_at: fixture.now }]) {
      await adminDb.insertInto('object_ref').values({
        id: randomUUID(), tenant_id: fixture.tenantId, object_type: 'chat_message', object_id: fixture.messageIds[1]!,
        source_kind: 'agent_created', source_provider: 'sara-chat', owner_user_id: fixture.ownerId,
        source_hash: 'a'.repeat(64), visibility_scope: 'scope', privacy_flags: { chat_visibility: 'private' },
        no_ai_usage: privacy.no_ai_usage, deleted_at: privacy.deleted_at,
      } as never).execute()

      const result = await runWithDatabaseTenantContext({ tenantId: fixture.tenantId, userId: fixture.ownerId }, () =>
        tryGenerateLeanChatReply(appDb, input()))
      expect(result).toEqual({ kind: 'needs_data' })
      expect(provider.native).not.toHaveBeenCalled()
      expect(provider.main).not.toHaveBeenCalled()
      await adminDb.deleteFrom('object_ref').where('object_id', '=', fixture.messageIds[1]!).execute()
    }
  })

  it('does not expose a private thread or a different tenant thread to a native request', async () => {
    const privateResult = await runWithDatabaseTenantContext({ tenantId: fixture.tenantId, userId: fixture.outsiderId }, () =>
      tryGenerateLeanChatReply(appDb, input({ userId: fixture.outsiderId })))
    expect(privateResult).toEqual({ kind: 'needs_data' })
    expect(provider.native).not.toHaveBeenCalled()

    const wrongTenantResult = await runWithDatabaseTenantContext({ tenantId: fixture.otherTenantId, userId: fixture.ownerId }, () =>
      tryGenerateLeanChatReply(appDb, input({ tenantId: fixture.otherTenantId })))
    expect(wrongTenantResult).toEqual({ kind: 'unavailable' })
    expect(provider.native).not.toHaveBeenCalled()
    expect(provider.main).not.toHaveBeenCalled()
  })
})
