import { randomUUID } from 'node:crypto'
import { sql } from 'kysely'
import { expect, it } from 'vitest'

const enabled = process.env.TEST_839_ATTACHMENT_IDENTITY === 'true'

it.skipIf(!enabled)('TEST Demo: repeated stable-part imports retain all identities, resolve aliases and preserve distinct parts', async () => {
  const target = new URL(process.env.DATABASE_URL!)
  expect(target.hostname).toBe('127.0.0.1')
  expect(target.port).toBe('55322')
  const tenantId = process.env.TEST_839_TENANT_ID!
  const userId = process.env.TEST_839_USER_ID!
  const messageId = process.env.TEST_839_MESSAGE_ID!
  expect(tenantId).toBeTruthy(); expect(userId).toBeTruthy(); expect(messageId).toBeTruthy()
  const { getDatabase } = await import('../config/database')
  const { runWithDatabaseTenantContext } = await import('./DatabaseTenantContext')
  const { upsertEmailAttachmentIdentity, resolveEmailAttachmentIdentity } = await import('./EmailAttachmentIdentityService')
  const db = getDatabase(), rollback = new Error('TEST_839_ROLLBACK')
  try {
    await expect(runWithDatabaseTenantContext({ tenantId, userId, tenantRole: 'admin', isPlatformAdmin: false },
      () => db.transaction().execute(async tx => {
        const message = await tx.selectFrom('email_message').select(['subject', 'source_provider', 'source_account_id', 'provider_message_id'])
          .where('tenant_id', '=', tenantId).where('user_id', '=', userId).where('id', '=', messageId).executeTakeFirstOrThrow()
        expect(message.subject).toContain('TEST 8.39')
        expect(message.source_provider).toBe('google')
        const part = `TEST-${randomUUID()}`
        const values = { tenant_id: tenantId, user_id: userId, email_message_id: messageId,
          source_provider: 'google' as const, source_account_id: message.source_account_id,
          source_object_id: `${message.provider_message_id}::${part}`, provider_part_id: part,
          filename: 'TEST-8.39-same-name.txt', mime_type: 'text/plain', size_bytes: 33,
          dam_ingest_status: 'pending' as const, dam_error: null, is_inline: false, content_id: null,
          disposition: 'attachment' as const, sync_state: 'active', raw: sql`'{}'::jsonb` }
        const ids = [randomUUID(), randomUUID(), randomUUID()]
        for (const [index, id] of ids.entries()) await tx.insertInto('email_attachment').values({ ...values, id,
          source_object_id: `${message.provider_message_id}::TEST-opaque-${id}`, created_at: new Date(1000 + index) } as never).execute()
        const first = await upsertEmailAttachmentIdentity(tx, values)
        const second = await upsertEmailAttachmentIdentity(tx, { ...values, raw: sql`'{"providerAttachmentId":"TEST-new-opaque-handle"}'::jsonb` })
        expect(first.id).toBe(ids[0]); expect(second.id).toBe(first.id)
        const retained = await tx.selectFrom('email_attachment').selectAll().where('id', 'in', ids).orderBy('created_at').execute()
        expect(retained).toHaveLength(3)
        expect(retained.every(row => row.sync_state === 'active')).toBe(true)
        expect(retained.filter(row => row.superseded_by_attachment_id === null)).toHaveLength(1)
        expect(retained.slice(1).every(row => row.superseded_by_attachment_id === first.id && row.superseded_at !== null && row.deleted_at === null)).toBe(true)
        expect((await resolveEmailAttachmentIdentity(tx, { tenantId, userId }, ids[2]))?.id).toBe(first.id)
        expect(await resolveEmailAttachmentIdentity(tx, { tenantId: randomUUID(), userId }, ids[2])).toBeNull()
        const separate = await upsertEmailAttachmentIdentity(tx, { ...values,
          provider_part_id: `${part}-other`, source_object_id: `${values.source_object_id}-other` })
        expect(ids).not.toContain(separate.id)
        expect((await resolveEmailAttachmentIdentity(tx, { tenantId, userId }, separate.id))?.id).toBe(separate.id)
        throw rollback
      }))).rejects.toBe(rollback)
  } finally { await db.destroy() }
})
