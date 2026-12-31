// Notices about a model on the operator's own server, against the real tables: closing them, their language, hiding them.
import { randomUUID } from 'node:crypto'
import { sql } from 'kysely'
import { afterAll, beforeAll, expect, it, vi } from 'vitest'
import { KyselyProviderAttemptLedger } from '../../ai-runtime/usage/providerAttempt'
import { describeLocalModelIncident, localModelNotice, type LocalModelIncident } from '../../ai-runtime/usage/localModelProblem'
import { closeDatabase, getDatabase } from '../../config/database'
import { areMailsOpenToAi } from '../../db/repositories/emailMessage'
import { runWithDatabaseTenantContext } from '../../services/DatabaseTenantContext'
import { readChatMessageIds } from '../../services/chat/chatMessageContext'
import { NotificationService } from '../../services/NotificationService'
import { createTestDb, ensureTenant } from '../heartbeat/test-fixtures'
import { buildConversationalTelegramReply } from '../../routes/integrations-telegram'
import { chatService } from '../../services/ChatService'
import { persistentAIWorkloadResolver } from '../../ai-runtime/workloads'
import * as ai from '../../services/AIService'

const db = createTestDb(), tenantId = randomUUID(), english = randomUUID(), german = randomUUID(), credentialId = randomUUID()
const inTenant = <T>(work: () => Promise<T>) => runWithDatabaseTenantContext(
  { tenantId, userId: english, tenantRole: 'admin', isPlatformAdmin: false }, work)

beforeAll(async () => {
  await ensureTenant(db as never, tenantId)
  await db.transaction().execute(async trx => {
    await sql`SELECT set_config('app.tenant_id', ${tenantId}, true), set_config('app.is_platform_admin', 'true', true)`.execute(trx)
    for (const [id, language] of [[english, 'en'], [german, 'de']]) {
      await sql`INSERT INTO auth.users(id, email) VALUES (${id}::uuid, ${id + '@test.example.com'}) ON CONFLICT DO NOTHING`.execute(trx)
      await sql`INSERT INTO user_profiles(id, user_id, email, full_name, tenant_id, role, language)
        VALUES (${id}::uuid, ${id}::uuid, ${id + '@test.example.com'}, 'Test', ${tenantId}::uuid, 'admin', ${language}) ON CONFLICT DO NOTHING`.execute(trx)
      await sql`UPDATE user_profiles SET tenant_id = ${tenantId}::uuid, language = ${language}, role = 'admin', is_active = true WHERE user_id = ${id}::uuid`.execute(trx)
    }
    await sql`INSERT INTO tenant_api_keys(id, tenant_id, provider, provider_type, provider_name, auth_mode, base_url, is_active)
      VALUES (${credentialId}::uuid, ${tenantId}::uuid, 'openai', 'openai', 'foss-local', 'none', 'http://127.0.0.1:1/v1', true)`.execute(trx)
  })
}, 60_000)
afterAll(async () => { await db.destroy(); await closeDatabase() })

const incident: LocalModelIncident = { problem: 'release_ended', model: 'qwen3:8b', workload: 'email.triage' }
const tell = (about = incident, closes = true) => inTenant(() => new NotificationService(getDatabase()).notifyProviderKeyIssue({
  tenantId, actorUserId: null, credentialId, dedupeKey: 'x', severity: 'error',
  metadata: { provider: closes ? 'openai' : 'local model', model: about.model, workload: about.workload,
    reason: localModelNotice(about)!.key, local_model: true, observed_at: new Date().toISOString() },
  text: ({ language }) => describeLocalModelIncident({ ...about, locale: language }) }))
const notices = (userId: string) => inTenant(async () => (await sql<{ title: string; body: string; resolved_at: Date | null; dismissed_at: Date | null }>`
  SELECT title, body, resolved_at, dismissed_at FROM user_notification WHERE tenant_id = ${tenantId}::uuid AND user_id = ${userId}::uuid
  ORDER BY created_at`.execute(getDatabase())).rows)

it('closes in the language of each reader once the server has answered again', async () => {
  expect(await tell()).toBe(2)
  await inTenant(async () => {
    const ledger = new KyselyProviderAttemptLedger(getDatabase()), attemptId = randomUUID(), startedAt = new Date(Date.now() + 50)
    await ledger.start({ attemptId, idempotencyKey: attemptId, tenantId, actorKind: 'service', servicePrincipal: 'test',
      logicalRequestId: attemptId, retryNumber: 0, workload: 'email.triage', runtimeKey: 'email.triage', lane: 'test', provider: 'openai',
      resolvedProvider: 'openai', requestedModel: 'qwen3:8b', resolvedModel: 'qwen3:8b', credentialId, protocol: 'openai_chat_completions',
      endpointFingerprint: '0'.repeat(64), streamRequested: false, startedAt })
    await ledger.finish({ attemptId, tenantId, terminalStatus: 'succeeded', endedAt: new Date(Date.now() + 60), latencyMs: 1, httpStatus: 200 })
    await new NotificationService(getDatabase()).resolveRecoveredProviderIssues(tenantId)
  })
  expect(await notices(english)).toMatchObject([{ title: 'The local model answers again', body: 'A later request to your model server succeeded.', resolved_at: expect.any(Date) }])
  expect(await notices(german)).toMatchObject([{ title: 'Das lokale Modell antwortet wieder', resolved_at: expect.any(Date) }])
})

it('a hidden notice comes back when the same fault happens again, and only then', async () => {
  const about: LocalModelIncident = { problem: 'tools', model: 'qwen3:8b', workload: 'chat.memory_pass' }
  expect(await tell(about, false)).toBe(2)
  expect(await tell(about, false)).toBe(0)
  await inTenant(() => sql`UPDATE user_notification SET dismissed_at = now(), read_at = now() WHERE tenant_id = ${tenantId}::uuid
    AND user_id = ${english}::uuid AND resolved_at IS NULL`.execute(getDatabase()))
  await inTenant(() => new NotificationService(getDatabase()).resolveRecoveredProviderIssues(tenantId))
  expect((await notices(english)).at(-1)).toMatchObject({ dismissed_at: expect.any(Date) })
  expect(await tell(about, false)).toBe(1)
  expect((await notices(english)).at(-1)).toMatchObject({ title: 'Notes from the chat: qwen3:8b cannot call tools', dismissed_at: null, resolved_at: null })
})

it('a mail counts as closed to AI as soon as it or its thread is', async () => {
  const id = randomUUID(), account = randomUUID()
  await db.transaction().execute(async trx => {
    await sql`SELECT set_config('app.tenant_id', ${tenantId}, true), set_config('app.is_platform_admin', 'true', true)`.execute(trx)
    await sql`INSERT INTO integration_account(id, tenant_id, user_id, provider, account_label, provider_account_id, status)
      VALUES (${account}::uuid, ${tenantId}::uuid, ${english}::uuid, 'imap', 'TEST', ${account}, 'active')`.execute(trx)
    await sql`INSERT INTO email_message(id, tenant_id, user_id, source_provider, source_account_id, source_object_id, from_addr, to_addrs, subject)
      VALUES (${id}::uuid, ${tenantId}::uuid, ${english}::uuid, 'imap', ${account}::uuid, ${id}, '{}'::jsonb, '[]'::jsonb, 'TEST')`.execute(trx)
    await sql`INSERT INTO object_ref(tenant_id, object_type, object_id, source_hash) VALUES (${tenantId}::uuid, 'email_message', ${id}::uuid, 'x')
      ON CONFLICT DO NOTHING`.execute(trx)
  })
  const open = () => inTenant(() => areMailsOpenToAi({ tenantId }, [id, id]))
  expect(await open()).toBe(true)
  await inTenant(() => sql`UPDATE object_ref SET no_ai_usage = true WHERE tenant_id = ${tenantId}::uuid AND object_id = ${id}::uuid`.execute(getDatabase()))
  expect(await open()).toBe(false)
})

async function chatWithRestrictedMessages() {
  const thread = randomUUID(), open = randomUUID(), hidden = randomUUID(), deleted = randomUUID(), replaced = randomUUID(), closed = randomUUID()
  await db.transaction().execute(async trx => {
    await sql`SELECT set_config('app.tenant_id', ${tenantId}, true), set_config('app.is_platform_admin', 'true', true)`.execute(trx)
    await sql`INSERT INTO chat_threads(id, tenant_id, owner_user_id, visibility) VALUES (${thread}::uuid, ${tenantId}::uuid, ${english}::uuid, 'private')`.execute(trx)
    for (const id of [open, hidden, deleted, replaced, closed])
      await sql`INSERT INTO chat_messages(id, thread_id, role, content) VALUES (${id}::uuid, ${thread}::uuid, 'user', 'TEST')`.execute(trx)
    await sql`UPDATE chat_messages SET ai_context_enabled = false WHERE id = ${hidden}::uuid`.execute(trx)
    await sql`UPDATE chat_messages SET deleted_at = now() WHERE id = ${deleted}::uuid`.execute(trx)
    await sql`UPDATE chat_messages SET superseded_by_message_id = ${open}::uuid WHERE id = ${replaced}::uuid`.execute(trx)
    await sql`INSERT INTO object_ref(tenant_id, object_type, object_id, source_hash, owner_user_id, no_ai_usage)
      VALUES (${tenantId}::uuid, 'chat_message', ${closed}::uuid, 'x', ${english}::uuid, true)
      ON CONFLICT (tenant_id, object_type, object_id) DO UPDATE SET no_ai_usage = true`.execute(trx)
  })
  return { thread, open, hidden, deleted, replaced, closed }
}

it('SARA reads of a chat what is neither hidden from her, deleted, replaced nor closed to AI', async () => {
  const { thread, open } = await chatWithRestrictedMessages()
  expect([...await inTenant(() => readChatMessageIds(getDatabase(), { tenantId, userId: english, threadId: thread }))]).toEqual([open])
})

it('Telegram omits hidden, replaced and NoAI messages and stops if the sent message is then hidden', async () => {
  const { thread, open, hidden, replaced, closed } = await chatWithRestrictedMessages()
  const completion = vi.fn().mockResolvedValue({ content: 'TEST' })
  try {
    vi.spyOn(chatService, 'listMessages').mockResolvedValueOnce(
      [open, hidden, replaced, closed].map(id => ({ id, role: 'user', content: id })) as never)
    const workloads: { resolve(input: { workload: 'telegram.conversation'; tenantId: string; userId: string }): Promise<unknown> } =
      persistentAIWorkloadResolver
    vi.spyOn(workloads, 'resolve').mockResolvedValueOnce({ execution: {}, metadata: { runtime_key: 'telegram.conversation' } })
    const create = vi.spyOn(ai, 'createProfiledAIService').mockResolvedValueOnce({ chatCompletion: completion } as never)
    await inTenant(async () => {
      await buildConversationalTelegramReply({ tenantId, userId: english, threadId: thread })
      expect(completion).toHaveBeenCalledOnce()
      expect(completion.mock.calls[0]![0]).toEqual([{ role: 'user', content: open }])
      const recheck = create.mock.calls[0]![0].recheckSource!
      await expect(recheck()).resolves.toBeUndefined()
      await sql`UPDATE chat_messages SET ai_context_enabled = false WHERE id = ${open}::uuid`.execute(getDatabase())
      await expect(recheck()).rejects.toThrow('CHAT_SOURCE_WITHDRAWN')
    })
  } finally { vi.restoreAllMocks() }
})
