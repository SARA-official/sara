import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { randomUUID } from 'node:crypto'
import { sql, type Transaction } from 'kysely'
import type { Database } from '../../../config/database'
import { createTestDb, createTenantContextTestDb, createIntegrationAccount, createEmailMessage, ensureTenant } from '../../../tests/heartbeat/test-fixtures'
import { runWithDatabaseTenantContext } from '../../DatabaseTenantContext'
const ports = vi.hoisted(() => ({ provider: vi.fn(), readiness: vi.fn() }))
vi.mock('../../IntegrationAccountService', () => ({ integrationAccountService: { getMailDraftAccountReadiness: ports.readiness } }))
vi.mock('../../ProactivePolicy', () => ({ readProactiveOperationBindings: async (_db: unknown, input: {userId: string}) => [{ userId: input.userId }] }))
import { OutboundDraftService } from './OutboundDraftService'
const admin = createTestDb(), db = createTenantContextTestDb()
const tenantId = randomUUID(), userId = randomUUID(), otherUser = randomUUID()
const actor = { tenantId, userId }
let accountId: string
const scope = { tenantId, userId, tenantRole: 'user', isPlatformAdmin: false }
const asHuman = <T>(run: () => T) => runWithDatabaseTenantContext(scope, run)
const asB = <T>(run: () => T) => runWithDatabaseTenantContext({ ...scope, canonicalAgentOperation: {
  tenantId, userId, agentId: randomUUID(), sessionId: randomUUID(), runId: randomUUID(),
  threadId: null, turnId: null, leaseOwner: 'TEST 9.8 isolated', leaseGeneration: 1,
} }, run)
function signal<T = void>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(done => { resolve = done })
  return { promise, resolve }
}
type ThreadLock = (tx: Transaction<Database>, owner: {tenantId: string; userId: string}, threadId: string | null) => Promise<void>
function service() {
  const owner = new OutboundDraftService({
    resolveDefaultAccount: async () => ({ state: 'unset', account: null }),
    resolveStoredMailAccount: async () => ({ state: 'unset', account: null }),
  } as never, { createMailboxDraft: ports.provider, deleteMailboxDraft: vi.fn() })
  // Keep the actual transaction, thread lock, existence check and INSERT. These independent
  // ports have no bearing on thread ownership and must not contact a provider during this test.
  Object.assign(owner, { db, receipt: async () => null, saveReceipt: async () => undefined,
    sender: async () => ({ id: accountId, provider: 'google', account_email: 'test@example.com' }),
    assertAttachmentsAvailable: async () => undefined })
  return owner
}
async function thread() {
  const threadId = randomUUID()
  await asHuman(() => db.insertInto('email_thread').values({ id: threadId, tenant_id: tenantId, user_id: userId,
    source_provider: 'google', source_account_id: accountId, source_object_id: `TEST 9.8 ${threadId}`,
    last_message_at: new Date(),
  } as never).execute())
  const messageId = await asHuman(() => createEmailMessage(db, { tenantId, userId, accountId }))
  await asHuman(() => db.updateTable('email_message').set({ thread_id: threadId, from_email_norm: 'test@example.com' })
    .where('id', '=', messageId).execute())
  return { threadId, messageId }
}
beforeAll(async () => {
  await ensureTenant(admin, tenantId)
  for (const user of [userId, otherUser]) {
    await sql`INSERT INTO auth.users(id,aud,role,email,encrypted_password,raw_app_meta_data,raw_user_meta_data,created_at,updated_at)
      VALUES(${user}::uuid,'authenticated','authenticated',${`test-98-${user}@example.invalid`},'',
        ${JSON.stringify({ tenant_id: tenantId })}::jsonb,'{}'::jsonb,now(),now())`.execute(admin)
    await sql`INSERT INTO user_roles(id,user_id,tenant_id,role,assigned_by,assigned_at)
      VALUES(${randomUUID()}::uuid,${user}::uuid,${tenantId}::uuid,'user',NULL,now())`.execute(admin)
  }
  accountId = await asHuman(() => createIntegrationAccount(db, { tenantId, userId, provider: 'google' }))
  ports.readiness.mockImplementation(async () => [{ account: { id: accountId, provider: 'google', account_email: 'test@example.com' }, eligible: true, reason: null }])
})
afterAll(async () => { await Promise.all([admin.destroy(), db.destroy()]) })
describe('9.8 canonical thread lock under concurrent creators (isolated Schema V1)', () => {
  it('waits for a human reply-only create, then refuses B without a second INSERT', async () => {
    const { threadId, messageId } = await thread()
    const human = service(), background = service()
    const locked = signal(), release = signal(), bPid = signal<number>()
    const humanLock = (human as any).lockDraftThread.bind(human) as ThreadLock
    const backgroundLock = (background as any).lockDraftThread.bind(background) as ThreadLock
    vi.spyOn(human as any, 'lockDraftThread').mockImplementation(async (tx: Transaction<Database>, owner: typeof actor, ref: string | null) => {
      await humanLock(tx, owner, ref); locked.resolve(); await release.promise
    })
    vi.spyOn(background as any, 'lockDraftThread').mockImplementation(async (tx: Transaction<Database>, owner: typeof actor, ref: string | null) => {
      bPid.resolve((await sql<{pid: number}>`SELECT pg_backend_pid() AS pid`.execute(tx)).rows[0]!.pid)
      await backgroundLock(tx, owner, ref)
    })
    const payload = { source_account_id: accountId, reply_message_id: messageId,
      to_addrs: [{ email: 'test@example.com' }], subject: 'TEST 9.8', body_text: 'A test draft, never sent.' }
    const humanResult = asHuman(() => human.create(actor, { ...payload, request_id: randomUUID() }))
    await locked.promise
    const bResult = asB(() => background.create(actor, { ...payload, request_id: randomUUID() }))
      .then(value => ({ value }), error => ({ error }))
    const pid = await bPid.promise
    try {
      let blocked = false
      const deadline = Date.now() + 5000
      while (Date.now() < deadline) {
        const current = await sql<{wait_event_type: string | null}>`SELECT wait_event_type FROM pg_stat_activity WHERE pid=${pid}`.execute(admin)
        if (current.rows[0]?.wait_event_type === 'Lock') { blocked = true; break }
        await new Promise(done => setTimeout(done, 20))
      }
      expect(blocked).toBe(true)
    } finally { release.resolve() }
    const saved = await humanResult, refused = await bResult
    expect(saved.thread_id).toBe(threadId)
    expect(refused).toMatchObject({ error: { code: 'PROACTIVE_THREAD_DRAFT_EXISTS', details: { existing_draft_id: saved.id, thread_id: threadId } } })
    const count = await asHuman(() => db.selectFrom('outbound_draft').select(sql<number>`count(*)::int`.as('n'))
      .where('tenant_id', '=', tenantId).where('user_id', '=', userId).where('thread_id', '=', threadId).executeTakeFirst())
    expect(count?.n).toBe(1)
    expect(ports.provider).not.toHaveBeenCalled()
  })
  it('recognizes a legacy own draft with a NULL thread through its reply message before any mailbox provider call', async () => {
    const { threadId, messageId } = await thread(), existingId = randomUUID()
    await asHuman(() => sql`INSERT INTO outbound_draft(id,tenant_id,user_id,source_account_id,reply_message_id,thread_id,subject)
      VALUES(${existingId}::uuid,${tenantId}::uuid,${userId}::uuid,${accountId}::uuid,${messageId},NULL,'TEST 9.8 legacy')`.execute(db))
    await expect(asB(() => service().createInMailbox(actor, { request_id: randomUUID(), reply_message_id: messageId,
      body_text: 'A test reply, never sent.' }))).rejects.toMatchObject({ code: 'PROACTIVE_THREAD_DRAFT_EXISTS',
      details: { existing_draft_id: existingId, thread_id: threadId } })
    expect(ports.provider).not.toHaveBeenCalled()
  })
  it('does not lock or write another user’s thread under the same tenant', async () => {
    const { threadId } = await thread()
    await expect(runWithDatabaseTenantContext({ ...scope, userId: otherUser }, () => service().create({ tenantId, userId: otherUser }, {
      request_id: randomUUID(), source_account_id: accountId, thread_id: threadId,
    }))).rejects.toMatchObject({ code: 'REPLY_TARGET_UNAVAILABLE' })
    expect(ports.provider).not.toHaveBeenCalled()
  })
})
