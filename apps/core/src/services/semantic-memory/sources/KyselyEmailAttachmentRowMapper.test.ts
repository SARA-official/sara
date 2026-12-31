import { describe, expect, it, vi } from 'vitest'
import type { Kysely } from 'kysely'
import type { Database } from '../../../config/database'
import type { EmailAttachmentSemanticSourceRow } from './KyselyEmailAttachmentSemanticSourceQuery'
import { validateSource } from './EmailAttachmentSemanticSourceIdentity'

import { mapEmailAttachmentSemanticSourceRecord, normalizeEmailAttachmentByteSize } from './KyselyEmailAttachmentRowMapper'

describe('normalizeEmailAttachmentByteSize', () => {
  it.each([
    [31, 31],
    ['31', 31],
    [31n, 31],
    ['0', 0],
  ])('normalizes a lossless PostgreSQL BIGINT value %s', (value, expected) => {
    expect(normalizeEmailAttachmentByteSize(value)).toBe(expected)
  })

  it.each([null, -1, '-1', '1.5', '', '9007199254740992', 9_007_199_254_740_992n])(
    'rejects a malformed or unsafe attachment byte size %s',
    (value) => {
      expect(() => normalizeEmailAttachmentByteSize(value)).toThrow(
        'EMAIL_ATTACHMENT_SOURCE_INVALID'
      )
    }
  )
})


vi.mock('./KyselyEmailAttachmentEvidenceMapper', () => ({
  readContainerIds: async () => [],
  readMailboxOwnedEmailNorms: async () => ['owner@example.com'],
  readEvidenceLocators: async () => ({ state: 'complete', locators: [{
    kind: 'text_segment', tenantId: '11111111-1111-4111-8111-111111111111',
    assetVersionId: '44444444-4444-4444-8444-444444444444',
    segmentObjectId: '66666666-6666-4666-8666-666666666666',
    segmentIndex: 0, charStart: 0, charEnd: 10, textHash: 'b'.repeat(64),
  }] }),
}))

describe('attachment mapping with existing segments but no immutable version checksum', () => {
  it.each([[null, 'b'.repeat(64)], ['a'.repeat(64), 'b'.repeat(64)], [null, null]])('anchors text with optional checksum %s and required text hash %s', async (checksum, textHash) => {
    const builder = { select: () => builder, where: () => builder, orderBy: () => builder,
      executeTakeFirst: async () => ({ provider_attachment_id: 'provider-attachment' }) }
    const db = { selectFrom: () => builder } as unknown as Kysely<Database>
    const row = {
      id: '22222222-2222-4222-8222-222222222222',
      tenant_id: '11111111-1111-4111-8111-111111111111',
      source_account_id: '77777777-7777-4777-8777-777777777777',
      source_provider: 'microsoft', attachment_size_bytes: '129068', mime_type: 'application/pdf',
      discovery_cursor_at: new Date('2026-10-30T00:00Z'),
      message_id: '33333333-3333-4333-8333-333333333333',
      parent_object_id: '55555555-5555-4555-8555-555555555555',
      asset_id: '88888888-8888-4888-8888-888888888888',
      version_id: '44444444-4444-4444-8444-444444444444', version_number: 1,
      checksum, content_hash: textHash, text_source: 'pdf_native',
      coverage_status: 'complete_for_request', attachment_object_deleted_at: null,
      direction: 'inbound', sent_at: null, received_at: new Date('2026-10-01T00:00Z'),
      from_email_norm: 'sender@example.com', to_emails_norm: ['owner@example.com'],
    } as unknown as EmailAttachmentSemanticSourceRow
    const record = await mapEmailAttachmentSemanticSourceRecord(db, row)
    expect(() => validateSource(record)).not.toThrow()
    expect(record.evidenceLocators).toHaveLength(textHash === null ? 0 : 1)
    expect(record.sourceAvailability.state).toBe(textHash === null ? 'incomplete' : 'complete')
    if (textHash === null) expect(record.sourceHash).toBeNull()
    else expect(record.sourceHash).toMatch(/^[a-f0-9]{64}$/)
  })
})
