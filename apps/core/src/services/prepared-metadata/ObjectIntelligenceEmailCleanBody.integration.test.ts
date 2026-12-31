import { createHash, randomUUID } from 'node:crypto'

import { sql, type Kysely } from 'kysely'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import type { Database } from '../../config/database'
import {
  cleanupTenant,
  createIntegrationAccount,
  createTestDb,
  ensureTenant,
} from '../../tests/heartbeat/test-fixtures'
import { AssetDocumentObjectIntelligenceWriteService } from './ObjectIntelligenceServices'
import { PreparedObjectMetadataService } from './PreparedObjectMetadataService'

const managedV2 =
  process.env.SARA_INTEGRATION_TESTS === '1' &&
  process.env.SARA_TEST_DATABASE_IDENTITY === 'sara-local-postgres-test-v1'
    ? describe.sequential
    : describe.skip

const tenantId = randomUUID()
const userId = randomUUID()
const accountId = randomUUID()
const threadId = randomUUID()
const messageId = randomUUID()
const now = new Date('2026-08-14T08:00:00.000Z')

function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex')
}

managedV2('email clean-body prepared metadata', () => {
  let db: Kysely<Database>

  beforeAll(async () => {
    db = createTestDb()
    await ensureTenant(db, tenantId)
    await createIntegrationAccount(db, {
      tenantId,
      userId,
      accountId,
      provider: 'google',
    })
    await db
      .insertInto('email_thread')
      .values({
        id: threadId,
        tenant_id: tenantId,
        user_id: userId,
        source_provider: 'google',
        source_account_id: accountId,
        source_object_id: `thread-${threadId}`,
        provider_thread_id: `provider-thread-${threadId}`,
        subject_norm: 'clean body offsets',
        subject_canonical: 'Clean body offsets',
        last_message_at: now,
        thread_kind: 'single_message',
        message_count: 1,
        inbound_count: 1,
        outbound_count: 0,
        external_domains: sql`'["example.test"]'::jsonb`,
        participant_count: 2,
        thread_confidence: 'provider',
        thread_status: 'active',
        thread_reasoning_json: sql`'{}'::jsonb`,
        last_direction: 'inbound',
        waiting_on: 'us',
        thread_state: 'waiting_on_us',
        ingested_at: now,
        created_at: now,
        updated_at: now,
        sync_state: 'active',
        raw: sql`'{}'::jsonb`,
        ai_processing_state: 'pending',
      } as never)
      .execute()
  })

  afterAll(async () => {
    await cleanupTenant(db, tenantId)
    await db.destroy()
  })

  it('preserves exact clean-body whitespace and replaces segments only for a valid body hash', async () => {
    const cleanBody = `${'A'.repeat(1498)}  \n\tSecond paragraph  with   spacing.\n`
    await db
      .insertInto('email_message')
      .values({
        id: messageId,
        tenant_id: tenantId,
        user_id: userId,
        thread_id: threadId,
        source_provider: 'google',
        source_account_id: accountId,
        source_object_id: `message-${messageId}`,
        provider_message_id: `provider-message-${messageId}`,
        from_addr: sql`'{"email":"sender@example.test"}'::jsonb`,
        from_email_norm: 'sender@example.test',
        to_addrs: sql`'[{"email":"owner@example.test"}]'::jsonb`,
        to_emails_norm: sql`'["owner@example.test"]'::jsonb`,
        cc_addrs: sql`'[]'::jsonb`,
        cc_emails_norm: sql`'[]'::jsonb`,
        bcc_addrs: sql`'[]'::jsonb`,
        bcc_emails_norm: sql`'[]'::jsonb`,
        subject: 'Clean body offsets',
        snippet: 'A normalized preview',
        body_text: 'Raw fallback must remain non-extractable',
        body_clean_text: cleanBody,
        body_hash: sha256(cleanBody),
        received_at: now,
        sent_at: now,
        direction: 'inbound',
        raw_headers: sql`'{}'::jsonb`,
        ingested_at: now,
        updated_at: now,
        sync_state: 'active',
        raw: sql`'{}'::jsonb`,
        spam_state: 'done',
        ai_processing_state: 'pending',
      } as never)
      .execute()

    const ref = await new PreparedObjectMetadataService(db).registerObjectRef({
      tenantId,
      objectType: 'email_message',
      objectId: messageId,
      sourceKind: 'provider_synced',
      sourceProvider: 'google',
      sourceAccountId: accountId,
      ownerUserId: userId,
      sourcePayload: { body_hash: sha256(cleanBody), updated_at: now.toISOString() },
    })
    const job = {
      tenant_id: tenantId,
      workspace_id: null,
      object_ref_id: ref.id,
      object_type: 'email_message',
      object_id: messageId,
      source_hash: ref.source_hash,
      source_kind: 'provider_synced',
    }
    const writer = new AssetDocumentObjectIntelligenceWriteService(db)

    await writer.syncObject(job)
    await writer.syncObject(job)

    const cleanSegments = await db
      .selectFrom('source_text_segment')
      .select(['segment_index', 'start_char', 'end_char', 'text', 'text_hash'])
      .where('tenant_id', '=', tenantId)
      .where('source_text_id', '=', messageId)
      .where('source_text_table', '=', 'email_message_clean_body')
      .orderBy('segment_index', 'asc')
      .execute()
    expect(cleanSegments).toHaveLength(2)
    expect(cleanSegments.map((segment) => segment.text).join('')).toBe(cleanBody)
    expect(cleanSegments).toEqual(
      cleanSegments.map((segment, index) => ({
        ...segment,
        segment_index: index,
        start_char: index === 0 ? 0 : cleanSegments[index - 1]!.end_char,
        end_char: (index === 0 ? 0 : cleanSegments[index - 1]!.end_char!) + segment.text.length,
        text_hash: sha256(segment.text),
      }))
    )
    await expect(
      db
        .selectFrom('source_text_segment')
        .select(({ fn }) => fn.countAll<string>().as('count'))
        .where('tenant_id', '=', tenantId)
        .where('source_text_id', '=', messageId)
        .where('source_text_table', '=', 'email_message')
        .executeTakeFirstOrThrow()
    ).resolves.toEqual({ count: '2' })

    await db
      .updateTable('email_message')
      .set({ body_clean_text: 'Changed without matching hash', updated_at: new Date() })
      .where('tenant_id', '=', tenantId)
      .where('id', '=', messageId)
      .execute()
    await writer.syncObject(job)

    await expect(
      db
        .selectFrom('source_text_segment')
        .select(({ fn }) => fn.countAll<string>().as('count'))
        .where('tenant_id', '=', tenantId)
        .where('source_text_id', '=', messageId)
        .where('source_text_table', '=', 'email_message_clean_body')
        .executeTakeFirstOrThrow()
    ).resolves.toEqual({ count: '0' })
  })
})
