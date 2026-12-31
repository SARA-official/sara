import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { Kysely, sql } from 'kysely'
import type { Database } from '../config/database'
import {
  cleanupTenant,
  createIntegrationAccount,
  createTestDb,
  ensureTenant,
  id,
} from '../tests/heartbeat/test-fixtures'
import {
  capabilityRequiresEmailSource,
  CapabilityDataSourceService,
  emailMessageToCapabilityItem,
} from './CapabilityDataSourceService'

const tenantId = id()
const userId = id()

let db: Kysely<Database>

function recordFrom(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

describe('CapabilityDataSourceService', () => {
  beforeAll(async () => {
    db = createTestDb()
    await ensureTenant(db, tenantId)
  })

  beforeEach(async () => {
    await db.deleteFrom('email_message').where('tenant_id', '=', tenantId).execute()
    await db.deleteFrom('integration_account').where('tenant_id', '=', tenantId).execute()
  })

  afterAll(async () => {
    await cleanupTenant(db, tenantId)
    await db.destroy()
  })

  it('detects email-message capability data-source requirements', () => {
    expect(
      capabilityRequiresEmailSource({
        required_data_sources: ['email_message'],
        execution_policy: {},
      })
    ).toBe(true)
    expect(
      capabilityRequiresEmailSource({
        required_data_sources: [],
        execution_policy: { capability_template: 'email_newsletter_discovery_v1' },
      })
    ).toBe(true)
    expect(
      capabilityRequiresEmailSource({
        required_data_sources: ['contact'],
        execution_policy: {},
      })
    ).toBe(false)
  })

  it('normalizes raw email rows into bounded capability input items', () => {
    const item = emailMessageToCapabilityItem({
      id: id(),
      thread_id: id(),
      source_provider: 'microsoft',
      source_account_id: id(),
      source_object_id: 'provider-message-1',
      provider_message_id: 'provider-message-1',
      provider_thread_id: 'provider-thread-1',
      internet_message_id: '<provider-message-1@example.com>',
      message_id_header: '<provider-message-1@example.com>',
      from_addr: null,
      from_email_norm: 'fixture225@example.invalid',
      from_name: 'Real Updates',
      subject: 'Real Weekly Newsletter',
      subject_raw: 'Real Weekly Newsletter',
      subject_normalized: 'real weekly newsletter',
      snippet: 'View in browser',
      body_text: null,
      body_clean_text:
        'Intro text. Manage preferences or unsubscribe from this newsletter whenever needed.',
      sent_at: new Date('2026-05-12T10:00:00.000Z'),
      received_at: new Date('2026-05-12T10:00:00.000Z'),
      direction: 'inbound',
      raw_headers: [{ name: 'List-Unsubscribe', value: '<mailto:fixture121@example.invalid>' }],
    })

    expect(item).toMatchObject({
      from_email: 'fixture225@example.invalid',
      sender: 'Real Updates <fixture225@example.invalid>',
      list_unsubscribe: '<mailto:fixture121@example.invalid>',
      headers: {
        'List-Unsubscribe': '<mailto:fixture121@example.invalid>',
      },
      source_ref: {
        type: 'email_message',
      },
    })
  })

  it('sanitizes invalid unicode while normalizing email preview text', () => {
    const item = emailMessageToCapabilityItem({
      id: id(),
      thread_id: id(),
      source_provider: 'microsoft',
      source_account_id: id(),
      source_object_id: 'provider-message-invalid-unicode',
      provider_message_id: 'provider-message-invalid-unicode',
      provider_thread_id: 'provider-thread-invalid-unicode',
      internet_message_id: '<provider-message-invalid-unicode@example.com>',
      message_id_header: '<provider-message-invalid-unicode@example.com>',
      from_addr: null,
      from_email_norm: 'fixture225@example.invalid',
      from_name: 'Real Updates',
      subject: 'Real Weekly Newsletter',
      subject_raw: 'Real Weekly Newsletter',
      subject_normalized: 'real weekly newsletter',
      snippet: null,
      body_text: null,
      body_clean_text: `Newsletter unsubscribe text ${String.fromCharCode(0xdc00)}`,
      sent_at: new Date('2026-05-12T10:00:00.000Z'),
      received_at: new Date('2026-05-12T10:00:00.000Z'),
      direction: 'inbound',
      raw_headers: [],
    })

    expect(String(item.body_preview)).toContain('\uFFFD')
    expect(JSON.stringify(item)).not.toContain('\\udc00')
  })

  it("hydrates capability input from the owner's own real email_message rows", async () => {
    const accountId = await createIntegrationAccount(db, {
      tenantId,
      userId,
      provider: 'microsoft',
    })
    const messageId = id()
    const rawHeaders = [
      { name: 'List-Unsubscribe', value: '<mailto:fixture43@example.invalid>' },
    ]
    await sql`
      INSERT INTO email_message (
        id, tenant_id, user_id, source_provider, source_account_id, source_object_id,
        from_email_norm, from_name, subject, snippet, body_clean_text, raw_headers,
        received_at, ingested_at, updated_at, sync_state, spam_state,
        ai_processing_state, feed_state
      ) VALUES (
        ${messageId}, ${tenantId}, ${userId}, 'microsoft', ${accountId},
        'message-real-newsletter', 'fixture51@example.invalid', 'Real Mail',
        'Real newsletter update', 'View in browser',
        'A real tenant email row with unsubscribe and newsletter language.',
        ${JSON.stringify(rawHeaders)}::jsonb, ${new Date('2026-05-12T10:00:00.000Z')},
        ${new Date('2026-05-12T10:00:01.000Z')}, ${new Date('2026-05-12T10:00:01.000Z')},
        'active', 'pending', 'pending', 'pending'
      )
    `.execute(db)

    const service = new CapabilityDataSourceService({ db })
    const result = await service.hydrateInputForSpec({
      tenantId,
      userId,
      spec: {
        required_data_sources: ['email_message'],
        execution_policy: { capability_template: 'email_newsletter_discovery_v1' },
      },
      inputPayload: { raw_request: 'Find newsletters in my emails.' },
      force: true,
      fallbackLimit: 10,
    })

    expect(result.hydrated).toBe(true)
    expect(result.provenance).toMatchObject({
      source: 'tenant_email_message',
      table: 'email_message',
      source_row_count: 1,
      synthetic_fixture: false,
      tenant_scoped: true,
      owner_user_scoped: true,
      owner_user_id: userId,
    })
    expect(result.inputPayload.real_data_source).toMatchObject({
      table: 'email_message',
      source_row_count: 1,
      sample_strategy: 'data_plan_predicate_scan',
      query_strategy: 'data_plan_predicate_scan:email_message:signals',
    })
    expect(recordFrom(result.inputPayload.real_data_source).signal_terms).toEqual([
      'list-unsubscribe',
      'list-id',
      'unsubscribe',
      'abmelden',
      'abbestellen',
      'newsletter',
      'digest',
      'mailing list',
      'manage preferences',
    ])
    expect(result.inputPayload.items).toEqual([
      expect.objectContaining({
        from_email: 'fixture51@example.invalid',
        subject: 'Real newsletter update',
      }),
    ])
  })
})
