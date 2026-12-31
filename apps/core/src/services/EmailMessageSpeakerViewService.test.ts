import { describe, expect, it, vi } from 'vitest'
import { segmentEmail } from './EmailThreadSegmenter'
import {
  DummyDriver,
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
  type CompiledQuery,
} from 'kysely'
import type { Database } from '../config/database'
import {
  emailSpeakerOriginalsBatchSql,
  emailSpeakerOriginalsSql,
  emailSpeakerSourceHashSql,
  emailSpeakerViewInsertSql,
  EmailMessageSpeakerViewService,
  normalizeEmailSpeakerMessageId,
  type EmailSpeakerOriginalLookup,
  type EmailSpeakerView,
} from './EmailMessageSpeakerViewService'

// The canonical contact service is a separate dependency; this test controls its returned channels.
vi.mock('./ContactService', () => ({
  contactService: { findByEmails: vi.fn() },
  extractLabeledEmails: (channels: unknown[]) => [
    { value: channels[0] === 'primary@reply.invalid' ? 'ben@reply.invalid' : 'alice@work.invalid' },
  ],
}))

const tenantId = '00000000-0000-4000-8000-000000000011'
const userId = '00000000-0000-4000-8000-000000000012'
const accountId = '00000000-0000-4000-8000-000000000013'
const lookup: EmailSpeakerOriginalLookup = {
  tenantId,
  userId,
  sourceAccountId: accountId,
  provider: 'microsoft',
  sourceObjectId: 'incoming',
  threadId: '00000000-0000-4000-8000-000000000014',
  inReplyTo: '<PARENT@work.invalid>',
  references: ['<OTHER@work.invalid>'],
  sentAt: new Date('2026-11-03T08:00:00Z'),
  receivedAt: null,
}
function database(rows: unknown[] = []) {
  const queries: CompiledQuery[] = []
  const driver = new DummyDriver()
  driver.acquireConnection = async () =>
    ({
      executeQuery: async (query: CompiledQuery) => {
        queries.push(query)
        return { rows }
      },
      streamQuery: async function* () {
        throw Error('unused')
      },
    }) as never
  const db = new Kysely<Database>({
    dialect: {
      createAdapter: () => new PostgresAdapter(),
      createDriver: () => driver,
      createIntrospector: (d) => new PostgresIntrospector(d),
      createQueryCompiler: () => new PostgresQueryCompiler(),
    },
  })
  return { db, queries }
}

describe('EmailMessageSpeakerViewService', () => {
  it('loads all admitted linked and same-thread history with real tenant/user/mailbox scope', () => {
    const { db } = database()
    const query = emailSpeakerOriginalsSql(lookup, ['alice@work.invalid']).compile(db)
    expect(query.sql).toContain('em.tenant_id = $')
    expect(query.sql).toContain('em.user_id = $')
    expect(query.sql).toContain('em.source_account_id = $')
    expect(query.sql).toContain('em.source_provider = $')
    expect(query.sql).toContain('/* speaker_originals_v2 */')
    expect(query.sql).toContain('AND em.id IN (')
    expect(query.sql).toContain('c.thread_id = $')
    expect(query.sql.match(/SELECT c\.id FROM public\.email_message c/g)).toHaveLength(3)
    expect(query.sql.match(/WHERE c\.tenant_id = \$/g)).toHaveLength(3)
    expect(query.sql.match(/UNION/g)).toHaveLength(2)
    expect(query.sql).toContain("lower(btrim(c.message_id_header, ' <>')) = ANY(")
    expect(query.sql).toContain("lower(btrim(c.internet_message_id, ' <>')) = ANY(")
    expect(query.sql).toContain('mr.no_ai_usage = TRUE')
    expect(query.sql).toContain('deleted_mailbox.deleted_at IS NOT NULL')
    expect(query.sql).toContain("blocked_thread.object_type='email_thread'")
    expect(query.sql).toContain('deleted_thread.deleted_at IS NOT NULL')
    expect(query.sql).toContain('"status" = \'active\'')
    expect(query.sql).toContain('email_message_effective_kind_v1')
    expect(query.sql).not.toContain('LIMIT')
    expect(query.parameters).toContain(tenantId)
    expect(query.parameters).toContain(userId)
    expect(query.parameters).toContain(accountId)
    expect(query.parameters).toContainEqual(['parent@work.invalid', 'other@work.invalid'])
  })

  it('opts only the existing backfill service into revoked source reads and persistence', async () => {
    const { db, queries } = database()
    const service = new EmailMessageSpeakerViewService({ use: 'processing',
      db, use: 'processing', includeRevoked: true, getAddressRoles: async () => new Map(),
    })
    const view = {
      segments_version: 3, segments_hash: '1'.repeat(64), source_kind: 'html',
      view_text: '', view_hash: '2'.repeat(64), segments: [],
    } as EmailSpeakerView
    await service.loadOriginals(lookup)
    await service.readCurrent({ ...lookup, emailId: lookup.threadId!, segmentsVersion: 3 })
    await service.persistCurrentSource({ ...lookup, emailId: lookup.threadId!, sourceHash: '3'.repeat(64), view })
    expect(queries).toHaveLength(3)
    for (const query of queries) {
      expect(query.sql).toContain("backfilled.status IN ('active', 'revoked')")
      expect(query.sql).toContain("? 'mail_archive'")
      expect(query.sql).toContain('deleted_mailbox.deleted_at IS NOT NULL')
      expect(query.sql).toContain('blocked_thread.no_ai_usage')
      expect(JSON.stringify(query.parameters)).toContain(tenantId)
      expect(JSON.stringify(query.parameters)).toContain(userId)
      expect(JSON.stringify(query.parameters)).toContain(accountId)
    }
  })

  it('binds all parse source fields using one PostgreSQL serialization', () => {
    const { db } = database()
    const query = emailSpeakerSourceHashSql('em').compile(db)
    for (const field of [
      'body_html',
      'body_text',
      'from_email_norm',
      'from_name',
      'from_addr',
      'sent_at',
      'received_at',
      'ingested_at',
      'in_reply_to',
      'references',
      'message_id_header',
    ])
      expect(query.sql).toContain(`"em"."${field}"`)
    expect(query.sql).toContain('jsonb_build_array(')
    expect(query.sql).toContain('sha256(convert_to(')
    expect(normalizeEmailSpeakerMessageId(' <UPPER@work.invalid> ')).toBe('upper@work.invalid')
  })

  it('retains duplicate RFC IDs only once, but keeps all earlier authors for novelty evidence', async () => {
    const { db } = database([
      {
        id: 'new-copy',
        message_id_header: '<own@work.invalid>',
        from_email_norm: 'alice@work.invalid',
        from_name: 'Alice',
        sent_at: '2026-11-02T10:00:00Z',
        body_html: null,
        body_text: 'Original',
      },
      {
        id: 'old-copy',
        message_id_header: '<own@work.invalid>',
        from_email_norm: 'alice@work.invalid',
        from_name: 'Alice',
        sent_at: '2026-11-02T09:00:00Z',
        body_html: null,
        body_text: 'Original',
      },
      {
        id: 'contact-history',
        message_id_header: '<reply@reply.invalid>',
        from_email_norm: 'ben@reply.invalid',
        from_name: 'Ben',
        sent_at: '2026-11-02T08:00:00Z',
        body_html: null,
        body_text: 'Earlier reply',
      },
    ])
    const service = new EmailMessageSpeakerViewService({ use: 'processing',
      db,
      getAddressRoles: async () =>
        new Map([
          ['alice@work.invalid', 'own'],
          ['test@work.invalid', 'test_sender'],
        ]),
    })
    const result = await service.loadOriginals(lookup)
    expect(result.originals.map((row) => row.id)).toEqual(['new-copy', 'contact-history'])
  })

  it('distributes shuffled shared originals in each target’s rank order and deduplicates per target', async () => {
    const shared = {
      id: 'shared',
      message_id_header: '<shared@reply.invalid>',
      from_email_norm: 'alice@work.invalid',
      from_name: null,
      body_html: null,
      body_text: 'Original',
      sent_at: '2026-11-02T09:00:00Z',
    }
    const duplicate = { ...shared, id: 'duplicate' }
    const related = { ...shared, id: 'related', message_id_header: '<parent@work.invalid>' }
    const { db, queries } = database([
      { ...duplicate, target_ranks: [[0, 3], [1, 1]] },
      { ...shared, target_ranks: [[0, 2], [1, 2]] },
      { ...related, target_ranks: [[0, 1]] },
    ])
    const addressRoles = new Map([[' Alice@work.invalid ', 'own'], ['test@work.invalid', 'test_sender']] as const)
    const getAddressRoles = vi.fn(async () => addressRoles)
    const service = new EmailMessageSpeakerViewService({ use: 'processing', db, getAddressRoles, includeRevoked: true })
    const result = await service.loadOriginalsBatch(lookup, [
      lookup,
      { ...lookup, sourceObjectId: 'other', provider: 'mail_import' },
      { ...lookup, sourceObjectId: 'undated', sentAt: null },
    ])

    expect(result.addressRoles).toBe(addressRoles)
    expect(result.originalsByTarget.map((originals) => originals.map((row) => row.id))).toEqual([
      ['related', 'shared'], ['duplicate'], [],
    ])
    expect(getAddressRoles).toHaveBeenCalledOnce()
    expect(getAddressRoles).toHaveBeenCalledWith(tenantId, userId)
    expect(queries).toHaveLength(1)
    expect(queries[0].parameters).toContainEqual(['alice@work.invalid'])
    expect(queries[0].sql).toContain("backfilled.status IN ('active', 'revoked')")
  })

  it('reads both header indexes and pending rows before applying each target’s time and source key', () => {
    const { db } = database()
    const query = emailSpeakerOriginalsBatchSql(lookup, [
      { ...lookup, references: ['parent@work.invalid', '<OTHER@work.invalid>'] },
    ], [], 'processing').compile(db)
    expect(query.sql).toContain('SELECT DISTINCT provider, thread_id')
    expect(query.sql).toContain('array_agg(DISTINCT id)')
    expect(query.sql).toContain('c.speaker_header_id_norm = ANY(key.ids)')
    expect(query.sql).toContain('c.speaker_internet_id_norm = ANY(key.ids)')
    expect(query.sql).toContain("THEN lower(btrim(c.message_id_header, ' <>'))")
    expect(query.sql).toContain("THEN lower(btrim(c.internet_message_id, ' <>'))")
    expect(query.sql).toContain('c.source_provider = key.provider')
    expect(query.sql).toContain('c.source_account_id = $')
    expect(query.sql).toContain('em.source_object_id <> target.source_object_id AND em.original_time <= target.boundary')
    expect(query.sql).toContain('PARTITION BY target.position')
    expect(query.sql).toContain('mr.no_ai_usage = TRUE')
    expect(query.sql).toContain('"status" = \'active\'')
    expect(query.sql).not.toContain('LIMIT')
    expect(JSON.parse(query.parameters[0] as string)).toMatchObject([
      { position: 0, header_ids: ['parent@work.invalid', 'other@work.invalid'] },
    ])
  })

  it('binds a complete generation fingerprint and refuses text mutation on identical generation identity', () => {
    const { db } = database()
    const view = {
      view_text: 'Hello',
      view_hash: 'a'.repeat(64),
      segments_hash: 'b'.repeat(64),
      segments_version: 2,
      source_kind: 'text',
      segments: [],
    } as EmailSpeakerView
    const query = emailSpeakerViewInsertSql(view).compile(db)
    expect(query.sql).toContain('source_hash,segments_version,segments_hash) DO UPDATE')
    expect(query.sql).toContain('stored.view_text = excluded.view_text')
    expect(query.sql).toContain('THEN stored.view_hash ELSE NULL END')
    expect(query.parameters).toContain(view.segments_hash)
  })

  it('stale-source persistence is an insert-only snapshot-guarded statement', async () => {
    const { db, queries } = database()
    const service = new EmailMessageSpeakerViewService({ db })
    const view = {
      view_text: 'Hello',
      view_hash: 'a'.repeat(64),
      segments_hash: 'b'.repeat(64),
      segments_version: 2,
      source_kind: 'text',
      segments: [],
    } as EmailSpeakerView
    expect(
      await service.persistCurrentSource({
        tenantId,
        userId,
        sourceAccountId: accountId,
        emailId: lookup.threadId!,
        sourceHash: 'c'.repeat(64),
        view,
      })
    ).toBeNull()
    expect(queries).toHaveLength(1)
    expect(queries[0].sql).toContain('saved_speaker_segments')
    expect(queries[0].sql).not.toMatch(/UPDATE\s+(?:public\.)?email_message\b/i)
    expect(queries[0].parameters).toContain('c'.repeat(64))
    expect(queries[0].parameters).toContain(accountId)
  })

  it('rechecks every batched original against current authority in the same writer statement', async () => {
    const { db, queries } = database()
    const service = new EmailMessageSpeakerViewService({ db })
    const originalIds = [lookup.threadId!]
    const view = {
      view_text: 'Hello',
      view_hash: 'a'.repeat(64),
      segments_hash: 'b'.repeat(64),
      segments_version: 2,
      source_kind: 'text',
      segments: [],
    } as EmailSpeakerView
    await expect(service.persistCurrentSource({
      ...lookup, emailId: accountId, sourceHash: 'c'.repeat(64), view, originalIds,
    })).resolves.toBeNull()
    expect(queries).toHaveLength(1)
    expect(queries[0].parameters).toContainEqual(originalIds)
    expect(queries[0].sql).toContain('WHERE original.id = expected.id AND original.tenant_id = em.tenant_id')
    expect(queries[0].sql).toContain('original.user_id = em.user_id AND original.source_account_id = em.source_account_id')
    expect(queries[0].sql).toContain('original.source_provider = em.source_provider')
    expect(queries[0].sql).toContain('mr.object_id = "original"."id"')
    expect(queries[0].sql).toContain('blocked_thread.object_id="original"."thread_id"')
  })
  it('looks up unique segment authors once through the existing tenant contact search', async () => {
    const findByEmails = vi.fn().mockResolvedValue([
      {
        id: '00000000-0000-4000-8000-000000000099',
        tenant_id: tenantId,
        contacts: {
          email: 'primary@reply.invalid',
          emails: [{ value: 'ben@reply.invalid', label: 'Work' }],
        },
      },
      {
        id: '00000000-0000-4000-8000-000000000098',
        tenant_id: 'foreign',
        contacts: { email: 'alice@work.invalid' },
      },
    ])
    const service = new EmailMessageSpeakerViewService({ findByEmails })
    const segmented = segmentEmail({
      bodyHtml:
        '<div>Hello.</div><div>Regards</div><div><a href="https://booking.invalid/bookwithme/fictional">Book</a></div><blockquote>From: Alice &lt;alice@work.invalid&gt;<br>Earlier words.</blockquote>',
      from: { email: 'ben@reply.invalid', name: 'Ben' },
    })
    const result = await service.project(
      tenantId,
      segmented,
      new Map([['alice@work.invalid', 'own']])
    )
    expect(findByEmails).toHaveBeenCalledTimes(1)
    expect(findByEmails.mock.calls[0][0]).toBe(tenantId)
    expect(new Set(findByEmails.mock.calls[0][1]).size).toBe(findByEmails.mock.calls[0][1].length)
    expect(
      result.segments
        .filter((s) => s.author.email === 'ben@reply.invalid')
        .every((s) => s.author.contact_ref === '00000000-0000-4000-8000-000000000099')
    ).toBe(true)
    const booking = result.segments.flatMap((s) => s.links).find((link) => link.kind === 'booking')
    expect(booking?.owner).toMatchObject({
      email: 'ben@reply.invalid',
      role: 'counterpart',
      contact_ref: '00000000-0000-4000-8000-000000000099',
    })
    expect(
      result.segments
        .filter((s) => s.author.email === 'alice@work.invalid')
        .every((s) => s.author.role === 'me' && s.author.contact_ref === null)
    ).toBe(true)
  })

  it('does not infer earlier originals without any chronological boundary', async () => {
    const { db, queries } = database()
    const service = new EmailMessageSpeakerViewService({ use: 'processing',
      db,
      getAddressRoles: async () => new Map([['alice@work.invalid', 'own']]),
    })
    expect(
      (await service.loadOriginals({ ...lookup, sentAt: null, receivedAt: null })).originals
    ).toEqual([])
    expect(queries).toHaveLength(0)
  })
})
