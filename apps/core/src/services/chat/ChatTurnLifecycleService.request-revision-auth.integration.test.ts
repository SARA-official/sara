import { randomUUID } from 'node:crypto'
import type { Selectable } from 'kysely'
import type { ChatTurnTable } from '../../config/database'
import { env } from '../../config/env'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createTestDb, createTenantContextTestDb } from '../../tests/heartbeat/test-fixtures'
import { runWithDatabaseTenantContext } from '../DatabaseTenantContext'
import { TenantApiKeyService } from '../TenantApiKeyService'
import { ChatTurnLifecycleService } from './ChatTurnLifecycleService'
type ChatTurnRecord = Selectable<ChatTurnTable>

// The canonical integration guard and these fixtures bind the isolated Schema V1 database.
// This exercises existing services, not proposed memo code. No provider/decryption is invoked.
const admin = createTestDb()
const runtime = createTenantContextTestDb()
const tenantId = '11111111-1111-4111-8111-111111111111'
const userId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb2'
const agentId = '11111111-bbbb-4111-8111-111111111111'
const threadId = randomUUID(), messageId = randomUUID(), sessionId = randomUUID(), turnId = randomUUID()
const keyId = randomUUID()
const asRequest = <T>(work: () => T) => runWithDatabaseTenantContext({
  tenantId, userId, tenantRole: 'admin', isPlatformAdmin: false,
}, work)
let originalRole: string | undefined
let createdMembership = false
let turn: ChatTurnRecord
const lifecycle = new ChatTurnLifecycleService(runtime, null, { register: async () => undefined } as never, null, false)
// Documented service seam: call the actual fresh source query, with all its existing predicates.
const source = () => (lifecycle as unknown as {
  feedbackSource(turn: ChatTurnRecord): Promise<{ content: string | null } | null>
}).feedbackSource(turn)
const keys = new TenantApiKeyService(runtime)

beforeAll(async () => {
  expect(env.CAPABILITY_GRAPH_SNAPSHOT_VERIFICATION_TTL_MS, 'credential cache must be enabled for this freshness proof').toBeGreaterThan(0)
  expect(runtime.isTransaction).toBe(false)
  const role = await admin.selectFrom('user_roles').select('role')
    .where('tenant_id', '=', tenantId).where('user_id', '=', userId).executeTakeFirst()
  // The canonical template seeds the profile, not a user_roles membership.
  if (!role) {
    await admin.insertInto('user_roles').values({ tenant_id: tenantId, user_id: userId,
      role: 'admin' } as never).execute()
    createdMembership = true
  }
  originalRole = role?.role ?? 'admin'
  expect(['admin', 'user']).toContain(originalRole)
  expect(await admin.selectFrom('user_profiles').select('id').where('tenant_id', '=', tenantId)
    .where('user_id', '=', userId).executeTakeFirst()).toBeTruthy()
  expect(await admin.selectFrom('agent').select('id').where('tenant_id', '=', tenantId)
    .where('id', '=', agentId).executeTakeFirst()).toBeTruthy()
  // Never replace a fixture credential, even in the isolated database.
  expect(await admin.selectFrom('tenant_api_keys').select('id').where('tenant_id', '=', tenantId)
    .where('provider_name', '=', 'openai').executeTakeFirst()).toBeUndefined()
  await admin.insertInto('chat_threads').values({ id: threadId, tenant_id: tenantId,
    owner_user_id: userId, visibility: 'private', title: 'Request revision authorization fixture' } as never).execute()
  await admin.insertInto('chat_messages').values({ id: messageId, thread_id: threadId, role: 'user',
    content: 'Synthetic current source; no provider requested.', ai_context_enabled: true } as never).execute()
  await admin.insertInto('agent_session').values({ id: sessionId, tenant_id: tenantId,
    session_type: 'chat', source_entity_type: 'chat_thread', source_entity_id: threadId,
    agent_id: agentId, agent_loop_version: 'canonical', status: 'active' } as never).execute()
  turn = await admin.insertInto('chat_turn').values({ id: turnId, tenant_id: tenantId,
    thread_id: threadId, user_message_id: messageId, requested_by_user_id: userId,
    agent_id: agentId, agent_loop_version: 'canonical', agent_session_id: sessionId,
    status: 'running' } as never).returningAll().executeTakeFirstOrThrow() as ChatTurnRecord
  await admin.insertInto('tenant_api_keys').values({ id: keyId, tenant_id: tenantId,
    provider: 'openai', provider_type: 'openai', provider_name: 'openai', base_url: null,
    key_encrypted: 'synthetic-ciphertext-before', key_iv: 'synthetic-iv', key_salt: 'synthetic-salt',
    key_tag: 'synthetic-tag', is_active: true } as never).execute()
})

afterAll(async () => {
  try {
    if (originalRole !== undefined) await admin.updateTable('user_roles').set({ role: originalRole })
      .where('tenant_id', '=', tenantId).where('user_id', '=', userId).execute()
    await admin.deleteFrom('tenant_api_keys').where('tenant_id', '=', tenantId).where('id', '=', keyId).execute()
    await admin.deleteFrom('chat_turn').where('tenant_id', '=', tenantId).where('id', '=', turnId).execute()
    await admin.deleteFrom('agent_session').where('tenant_id', '=', tenantId).where('id', '=', sessionId).execute()
    await admin.deleteFrom('chat_messages').where('id', '=', messageId).execute()
    await admin.deleteFrom('chat_threads').where('tenant_id', '=', tenantId).where('id', '=', threadId).execute()
    if (createdMembership) await admin.deleteFrom('user_roles').where('tenant_id', '=', tenantId)
      .where('user_id', '=', userId).execute()
  } finally { await Promise.all([admin.destroy(), runtime.destroy()]) }
})

describe('request-local revision baseline against actual authorization and credential services', () => {
  it('denies revoked admin/user membership within the same ALS request and the next, then allows restoration', async () => {
    // Remove the eligible role without deleting the seeded membership row: physical deletion
    // cascades to unrelated fixtures. The production guard admits only admin/user, never viewer.
    try {
      await asRequest(async () => {
        expect((await source())?.content).toBe('Synthetic current source; no provider requested.')
        await admin.updateTable('user_roles').set({ role: 'viewer' }).where('tenant_id', '=', tenantId)
          .where('user_id', '=', userId).execute()
        expect(await source()).toBeNull()
      })
      await asRequest(async () => { expect(await source()).toBeNull() })
    } finally {
      await admin.updateTable('user_roles').set({ role: originalRole! }).where('tenant_id', '=', tenantId)
        .where('user_id', '=', userId).execute()
    }
    await asRequest(async () => { expect((await source())?.content).toBe('Synthetic current source; no provider requested.') })
    expect((await admin.selectFrom('user_roles').select('role').where('tenant_id', '=', tenantId)
      .where('user_id', '=', userId).executeTakeFirstOrThrow()).role).toBe(originalRole)
  })

  it('observes actual rotated, disabled and deleted key rows in the same ALS request and the next', async () => {
    await asRequest(async () => {
      expect(await keys.findActiveKeyForProvider(tenantId, 'openai')).toMatchObject({
        id: keyId, key_encrypted: 'synthetic-ciphertext-before', is_active: true,
      })
      await admin.updateTable('tenant_api_keys').set({ key_encrypted: 'synthetic-ciphertext-after',
        key_tag: 'synthetic-rotated-tag' }).where('tenant_id', '=', tenantId).where('id', '=', keyId).execute()
      expect(await keys.findActiveKeyForProvider(tenantId, 'openai')).toMatchObject({
        id: keyId, key_encrypted: 'synthetic-ciphertext-after', key_tag: 'synthetic-rotated-tag',
      })
    })
    await asRequest(async () => {
      expect((await keys.findActiveKeyForProvider(tenantId, 'openai'))?.key_encrypted).toBe('synthetic-ciphertext-after')
      await admin.updateTable('tenant_api_keys').set({ is_active: false }).where('tenant_id', '=', tenantId)
        .where('id', '=', keyId).execute()
      expect(await keys.findActiveKeyForProvider(tenantId, 'openai')).toBeNull()
    })
    await asRequest(async () => {
      expect(await keys.findActiveKeyForProvider(tenantId, 'openai')).toBeNull()
      await admin.updateTable('tenant_api_keys').set({ is_active: true }).where('tenant_id', '=', tenantId)
        .where('id', '=', keyId).execute()
      expect((await keys.findActiveKeyForProvider(tenantId, 'openai'))?.id).toBe(keyId)
      await admin.deleteFrom('tenant_api_keys').where('tenant_id', '=', tenantId).where('id', '=', keyId).execute()
      expect(await keys.findActiveKeyForProvider(tenantId, 'openai')).toBeNull()
    })
    await asRequest(async () => { expect(await keys.findActiveKeyForProvider(tenantId, 'openai')).toBeNull() })
  })
})
