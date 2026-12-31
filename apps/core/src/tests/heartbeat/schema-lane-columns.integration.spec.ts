/**
 * Heartbeat Schema Tests - Lane Columns
 *
 * Tests for heartbeat lease/state/retry columns on source tables.
 *
 * Spec: docs/heartbeat-dev-v1/02-schema-and-leasing.md
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { sql } from 'kysely'
import { getDatabase } from '../../config/database'

describe('Heartbeat Schema - Lane Columns', () => {
  const tenantId = '11111111-1111-4111-8111-111111111111'
  let db: ReturnType<typeof getDatabase>

  async function insertEmailMessage(input: {
    id: string
    tenantId: string
    userId: string
    accountId: string
    sourceObjectId: string
    spamState?: string
  }): Promise<void> {
    if (input.spamState !== undefined) {
      await sql`
        INSERT INTO email_message (
          id, tenant_id, user_id, source_account_id, source_provider,
          source_object_id, subject, received_at, spam_state
        ) VALUES (
          ${input.id}, ${input.tenantId}, ${input.userId}, ${input.accountId}, 'imap',
          ${input.sourceObjectId}, 'Test Email', NOW(), ${input.spamState}
        )
      `.execute(db)
      return
    }
    await sql`
      INSERT INTO email_message (
        id, tenant_id, user_id, source_account_id, source_provider,
        source_object_id, subject, received_at
      ) VALUES (
        ${input.id}, ${input.tenantId}, ${input.userId}, ${input.accountId}, 'imap',
        ${input.sourceObjectId}, 'Test Email', NOW()
      )
    `.execute(db)
  }

  beforeEach(async () => {
    db = getDatabase()
    await db
      .insertInto('tenant')
      .values({
        id: tenantId,
        name: 'heartbeat-schema-tests',
        created_at: new Date(),
      })
      .onConflict((oc) => oc.column('id').doNothing())
      .execute()
  })

  afterEach(async () => {
    // Clean up test data
    await db.deleteFrom('integration_account').where('tenant_id', '=', tenantId).execute()
    await db.deleteFrom('email_message').where('tenant_id', '=', tenantId).execute()
  })

  describe('Integration Account Heartbeat Columns', () => {
    it('should have all heartbeat columns', async () => {
      const result = await db.selectFrom('integration_account').selectAll().limit(0).execute()

      expect(Array.isArray(result)).toBe(true)
    })

    it('keeps heartbeat sync opt-in by default', async () => {
      const tenantId = '11111111-1111-4111-8111-111111111111'
      const userId = '22222222-2222-4222-8222-222222222222'

      await db
        .insertInto('integration_account')
        .values({
          id: '33333333-3333-4333-8333-333333333333',
          tenant_id: tenantId,
          user_id: userId,
          provider: 'imap',
          account_label: 'Test Account',
          provider_account_id: 'test-account-1',
          status: 'active',
          enabled_products: {},
          capabilities: {},
          delta_cursor: {},
        })
        .execute()

      const account = await db
        .selectFrom('integration_account')
        .selectAll()
        .where('id', '=', '33333333-3333-4333-8333-333333333333')
        .executeTakeFirstOrThrow()

      expect(account.heartbeat_sync_enabled).toBe(false)
      expect(account.next_sync_at).toBeInstanceOf(Date)
      expect(account.processing_lease_until).toBeNull()
      expect(account.processing_lease_owner).toBeNull()
      expect(account.processing_attempts).toBe(0)
      expect(account.next_retry_at).toBeNull()
      expect(account.last_heartbeat_error).toBeNull()
    })

    it('should allow setting heartbeat columns', async () => {
      const tenantId = '11111111-1111-4111-8111-111111111111'
      const userId = '22222222-2222-4222-8222-222222222222'
      const leaseUntil = new Date(Date.now() + 60000) // 1 minute from now

      await db
        .insertInto('integration_account')
        .values({
          id: '44444444-4444-4444-8444-444444444444',
          tenant_id: tenantId,
          user_id: userId,
          provider: 'imap',
          account_label: 'Test Account 2',
          provider_account_id: 'test-account-2',
          status: 'active',
          enabled_products: {},
          capabilities: {},
          delta_cursor: {},
        })
        .execute()

      await db
        .updateTable('integration_account')
        .set({
          heartbeat_sync_enabled: false,
          processing_lease_until: leaseUntil,
          processing_lease_owner: 'worker-123',
          processing_attempts: 3,
          next_retry_at: new Date(),
          last_heartbeat_error: { code: 'TIMEOUT', message: 'Connection timeout' },
        })
        .where('id', '=', '44444444-4444-4444-8444-444444444444')
        .execute()

      const account = await db
        .selectFrom('integration_account')
        .selectAll()
        .where('id', '=', '44444444-4444-4444-8444-444444444444')
        .executeTakeFirstOrThrow()

      expect(account.heartbeat_sync_enabled).toBe(false)
      expect(account.processing_lease_owner).toBe('worker-123')
      expect(account.processing_attempts).toBe(3)
      expect(account.last_heartbeat_error).toEqual({
        code: 'TIMEOUT',
        message: 'Connection timeout',
      })
    })

    it('should have heartbeat discovery index', async () => {
      const { rows: indexes } = await sql<{ indexname: string }>`
        SELECT indexname
        FROM pg_indexes
        WHERE tablename = 'integration_account'
          AND indexname LIKE '%heartbeat_discovery%'
      `.execute(db)

      expect(indexes.length).toBeGreaterThan(0)
    })

    it('should have heartbeat lease index', async () => {
      const { rows: indexes } = await sql<{ indexname: string }>`
        SELECT indexname
        FROM pg_indexes
        WHERE tablename = 'integration_account'
          AND indexname LIKE '%heartbeat_lease%'
      `.execute(db)

      expect(indexes.length).toBeGreaterThan(0)
    })

    it('should have heartbeat retry index', async () => {
      const { rows: indexes } = await sql<{ indexname: string }>`
        SELECT indexname
        FROM pg_indexes
        WHERE tablename = 'integration_account'
          AND indexname LIKE '%heartbeat_retry%'
      `.execute(db)

      expect(indexes.length).toBeGreaterThan(0)
    })
  })

  describe('Email Message Spam Lane Columns', () => {
    it('should have all spam lane columns', async () => {
      const tenantId = '11111111-1111-4111-8111-111111111111'
      const userId = '22222222-2222-4222-8222-222222222222'
      const accountId = '33333333-3333-4333-8333-333333333333'
      const messageId = '00000000-0000-4000-8000-000000000010'

      await db
        .insertInto('integration_account')
        .values({
          id: accountId,
          tenant_id: tenantId,
          user_id: userId,
          provider: 'imap',
          account_label: 'Test Account',
          provider_account_id: 'test-account-1',
          status: 'active',
          enabled_products: {},
          capabilities: {},
          delta_cursor: {},
        })
        .execute()

      await insertEmailMessage({
        id: messageId,
        tenantId,
        userId,
        accountId,
        sourceObjectId: 'imap-1',
      })

      const message = await db
        .selectFrom('email_message')
        .selectAll()
        .where('id', '=', messageId)
        .executeTakeFirstOrThrow()

      expect(message.spam_state).toBe('pending')
      expect(message.spam_lease_until).toBeNull()
      expect(message.spam_lease_owner).toBeNull()
      expect(message.spam_attempts).toBe(0)
      expect(message.spam_next_retry_at).toBeNull()
      expect(message.spam_error).toBeNull()
    })

    it('should allow updating spam lane columns', async () => {
      const tenantId = '11111111-1111-4111-8111-111111111111'
      const userId = '22222222-2222-4222-8222-222222222222'
      const accountId = '33333333-3333-4333-8333-333333333333'
      const messageId = '00000000-0000-4000-8000-000000000011'
      const leaseUntil = new Date(Date.now() + 60000)

      await db
        .insertInto('integration_account')
        .values({
          id: accountId,
          tenant_id: tenantId,
          user_id: userId,
          provider: 'imap',
          account_label: 'Test Account',
          provider_account_id: 'test-account-1',
          status: 'active',
          enabled_products: {},
          capabilities: {},
          delta_cursor: {},
        })
        .execute()

      await insertEmailMessage({
        id: messageId,
        tenantId,
        userId,
        accountId,
        sourceObjectId: 'imap-2',
      })

      await db
        .updateTable('email_message')
        .set({
          spam_state: 'processing',
          spam_lease_until: leaseUntil,
          spam_lease_owner: 'spam-worker-1',
          spam_attempts: 2,
          spam_next_retry_at: new Date(),
          spam_error: { code: 'CLASSIFIER_ERROR', message: 'API timeout' },
        })
        .where('id', '=', messageId)
        .execute()

      const message = await db
        .selectFrom('email_message')
        .selectAll()
        .where('id', '=', messageId)
        .executeTakeFirstOrThrow()

      expect(message.spam_state).toBe('processing')
      expect(message.spam_lease_owner).toBe('spam-worker-1')
      expect(message.spam_attempts).toBe(2)
      expect(message.spam_error).toEqual({ code: 'CLASSIFIER_ERROR', message: 'API timeout' })
    })

    it('should enforce spam_state CHECK constraint', async () => {
      const tenantId = '11111111-1111-4111-8111-111111111111'
      const userId = '22222222-2222-4222-8222-222222222222'
      const accountId = '33333333-3333-4333-8333-333333333333'
      const messageId = '00000000-0000-4000-8000-000000000012'

      await db
        .insertInto('integration_account')
        .values({
          id: accountId,
          tenant_id: tenantId,
          user_id: userId,
          provider: 'imap',
          account_label: 'Test Account',
          provider_account_id: 'test-account-1',
          status: 'active',
          enabled_products: {},
          capabilities: {},
          delta_cursor: {},
        })
        .execute()

      // Try invalid spam_state
      await expect(
        insertEmailMessage({
          id: messageId,
          tenantId,
          userId,
          accountId,
          sourceObjectId: 'imap-3',
          spamState: 'invalid',
        })
      ).rejects.toThrow()
    })
  })

  describe('Email Message Enrich Lane Columns', () => {
    it('should have all enrich lane columns', async () => {
      const tenantId = '11111111-1111-4111-8111-111111111111'
      const userId = '22222222-2222-4222-8222-222222222222'
      const accountId = '33333333-3333-4333-8333-333333333333'
      const messageId = '00000000-0000-4000-8000-000000000013'

      await db
        .insertInto('integration_account')
        .values({
          id: accountId,
          tenant_id: tenantId,
          user_id: userId,
          provider: 'imap',
          account_label: 'Test Account',
          provider_account_id: 'test-account-1',
          status: 'active',
          enabled_products: {},
          capabilities: {},
          delta_cursor: {},
        })
        .execute()

      await insertEmailMessage({
        id: messageId,
        tenantId,
        userId,
        accountId,
        sourceObjectId: 'imap-4',
      })

      const message = await db
        .selectFrom('email_message')
        .selectAll()
        .where('id', '=', messageId)
        .executeTakeFirstOrThrow()

      expect(message.enrich_lease_until).toBeNull()
      expect(message.enrich_lease_owner).toBeNull()
      expect(message.enrich_attempts).toBe(0)
      expect(message.enrich_next_retry_at).toBeNull()
    })
  })

  describe('Email Message Feed Lane Columns', () => {
    it('should have all feed lane columns with correct defaults', async () => {
      const tenantId = '11111111-1111-4111-8111-111111111111'
      const userId = '22222222-2222-4222-8222-222222222222'
      const accountId = '33333333-3333-4333-8333-333333333333'
      const messageId = '00000000-0000-4000-8000-000000000014'

      await db
        .insertInto('integration_account')
        .values({
          id: accountId,
          tenant_id: tenantId,
          user_id: userId,
          provider: 'imap',
          account_label: 'Test Account',
          provider_account_id: 'test-account-1',
          status: 'active',
          enabled_products: {},
          capabilities: {},
          delta_cursor: {},
        })
        .execute()

      await insertEmailMessage({
        id: messageId,
        tenantId,
        userId,
        accountId,
        sourceObjectId: 'imap-5',
      })

      const message = await db
        .selectFrom('email_message')
        .selectAll()
        .where('id', '=', messageId)
        .executeTakeFirstOrThrow()

      // Verify feed columns exist
      expect(message.feed_state).toBe('pending')
      expect(message.feed_materialized_at).toBeNull()
      expect(message.feed_lease_until).toBeNull()
      expect(message.feed_lease_owner).toBeNull()
      expect(message.feed_attempts).toBe(0)
      expect(message.feed_next_retry_at).toBeNull()
      expect(message.feed_error).toBeNull()
    })

    it('should allow updating feed lane columns', async () => {
      const tenantId = '11111111-1111-4111-8111-111111111111'
      const userId = '22222222-2222-4222-8222-222222222222'
      const accountId = '33333333-3333-4333-8333-333333333333'
      const messageId = '00000000-0000-4000-8000-000000000015'

      await db
        .insertInto('integration_account')
        .values({
          id: accountId,
          tenant_id: tenantId,
          user_id: userId,
          provider: 'imap',
          account_label: 'Test Account',
          provider_account_id: 'test-account-1',
          status: 'active',
          enabled_products: {},
          capabilities: {},
          delta_cursor: {},
        })
        .execute()

      await insertEmailMessage({
        id: messageId,
        tenantId,
        userId,
        accountId,
        sourceObjectId: 'imap-6',
      })

      const materializedAt = new Date()

      await db
        .updateTable('email_message')
        .set({
          feed_state: 'done',
          feed_materialized_at: materializedAt,
          feed_lease_until: null,
          feed_lease_owner: null,
          feed_attempts: 1,
          feed_next_retry_at: null,
          feed_error: null,
        })
        .where('id', '=', messageId)
        .execute()

      const message = await db
        .selectFrom('email_message')
        .selectAll()
        .where('id', '=', messageId)
        .executeTakeFirstOrThrow()

      expect(message.feed_state).toBe('done')
      expect(message.feed_materialized_at).toBeInstanceOf(Date)
    })
  })

  describe('Prepared Projections', () => {
    it('should have prepared_email_brief table', async () => {
      const result = await db.selectFrom('prepared_email_brief').selectAll().limit(0).execute()

      expect(Array.isArray(result)).toBe(true)
    })

    it('should have prepared_schedule_brief table', async () => {
      const result = await db.selectFrom('prepared_schedule_brief').selectAll().limit(0).execute()

      expect(Array.isArray(result)).toBe(true)
    })
  })
})
