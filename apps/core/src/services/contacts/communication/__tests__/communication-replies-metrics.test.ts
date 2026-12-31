import { beforeEach, describe, expect, it } from 'vitest'
import {
  DummyDriver,
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
  type CompiledQuery,
} from 'kysely'
import {
  ContactsV2CommunicationMetricsResponseSchema,
  ContactsV2CommunicationResponseSchema,
} from '@sara/contracts'
import type { Database } from '../../../../config/database'
import { testFastifyRequest } from '../../read/test-helpers'
import { clearMailCoverageMemo } from '../../read/scope/MailCoverage'
import {
  ContactCommunicationReadService,
  exchangeRatioBps,
  latencyFigure,
  replyContext,
  REPLY_LATENCY_MIN_SAMPLE,
  type ReplyMessageRow,
  type ReplySenderRow,
} from '../ContactCommunicationReadService'
import {
  mapCommunicationMetricsResponse,
  mapCommunicationResponse,
} from '../mapCommunicationResponse'

const tenant = '00000000-0000-4000-8000-000000000001'
const alice = '00000000-0000-4000-8000-000000000011'
const contactId = '00000000-0000-4000-8000-000000000101'
const accountA = '00000000-0000-4000-8000-000000000201'
const threadA = '00000000-0000-4000-8000-000000000401'
const messageA = '00000000-0000-4000-8000-000000000501'
const messageB = '00000000-0000-4000-8000-000000000502'
const now = new Date('2030-01-01T00:00:00.000Z')
/** The earliest message the mailbox has stored: the start of its complete window (decision D2). */
const mailWindowStart = new Date('2028-01-01T00:00:00.000Z')
const secret = Buffer.alloc(32, 7)
const contact = ['anna@invalid.test', 'anna.private@invalid.test']

function message(overrides: Partial<ReplyMessageRow> = {}): ReplyMessageRow {
  return {
    id: messageA,
    thread_id: threadA,
    source_account_id: accountA,
    subject_raw: 'Offer',
    from_email_norm: 'anna@invalid.test',
    reply_to_addrs: [],
    to_addrs: [{ email: 'me@invalid.test', name: 'Me' }],
    to_emails_norm: ['me@invalid.test'],
    cc_addrs: [],
    cc_emails_norm: [],
    bcc_addrs: [],
    bcc_emails_norm: [],
    ...overrides,
  }
}

function sender(overrides: Partial<ReplySenderRow> = {}): ReplySenderRow {
  return {
    id: accountA,
    provider: 'google',
    account_email: 'me@invalid.test',
    status: 'active',
    enabled_products: { mail: true },
    capabilities: { mail: { send: true } },
    ...overrides,
  }
}

describe('reply context', () => {
  it('answers a message from the contact to its Reply-To, else its sender, from the receiving mailbox', () => {
    expect(replyContext(message(), sender(), contact)).toEqual({
      message_id: messageA,
      thread_id: threadA,
      subject: 'Offer',
      to: ['anna@invalid.test'],
      account_id: accountA,
      available: true,
      reason_code: null,
    })
    expect(
      replyContext(
        message({ reply_to_addrs: [{ email: 'Assistant@Invalid.test' }] }),
        sender(),
        contact
      ).to
    ).toEqual(['assistant@invalid.test'])
  })

  it('follows up a message from us to the contact addresses on it, never to anyone else', () => {
    const outbound = message({
      from_email_norm: 'me@invalid.test',
      to_addrs: [{ email: 'anna@invalid.test' }, { email: 'boss@invalid.test' }],
      to_emails_norm: ['anna@invalid.test', 'boss@invalid.test'],
      cc_addrs: ['anna.private@invalid.test'],
    })
    expect(replyContext(outbound, sender(), contact).to).toEqual([
      'anna@invalid.test',
      'anna.private@invalid.test',
    ])
  })

  it('says why a message cannot be answered from SARA instead of offering a dead reply', () => {
    expect(replyContext(message({ thread_id: null }), sender(), contact)).toMatchObject({
      available: false,
      reason_code: 'no_thread',
    })
    expect(replyContext(message(), undefined, contact).reason_code).toBe('sender_not_found')
    expect(replyContext(message(), sender({ provider: 'imap' }), contact).reason_code).toBe(
      'sender_unsupported'
    )
    expect(replyContext(message(), sender({ status: 'error' }), contact).reason_code).toBe(
      'sender_reauth_required'
    )
    expect(
      replyContext(message(), sender({ enabled_products: { mail: false } }), contact).reason_code
    ).toBe('sender_mail_disabled')
    expect(
      replyContext(
        message({ from_email_norm: 'me@invalid.test', to_addrs: [], to_emails_norm: [] }),
        sender(),
        contact
      )
    ).toMatchObject({ available: false, reason_code: 'no_recipient', to: [] })
  })
})

describe('traffic metrics arithmetic', () => {
  it('splits direct mail into basis points that add up to 10000, and never invents a split', () => {
    expect(exchangeRatioBps(1, 2)).toEqual({ inbound: 3333, outbound: 6667 })
    expect(exchangeRatioBps(7, 0)).toEqual({ inbound: 10_000, outbound: 0 })
    expect(exchangeRatioBps(0, 0)).toBeNull()
  })

  it('claims a median only from enough attributable pairs and carries partial coverage', () => {
    expect(latencyFigure(REPLY_LATENCY_MIN_SAMPLE - 1, 600, 'complete')).toEqual({
      state: 'insufficient_sample',
      median_seconds: null,
      sample_size: REPLY_LATENCY_MIN_SAMPLE - 1,
      reason_code: null,
    })
    expect(latencyFigure(0, null, 'partial')).toMatchObject({
      state: 'insufficient_sample',
      sample_size: 0,
      reason_code: 'source_sync_incomplete',
    })
    expect(latencyFigure(5, 3600.4, 'partial')).toEqual({
      state: 'measured',
      median_seconds: 3600,
      sample_size: 5,
      reason_code: 'source_sync_incomplete',
    })
  })
})

beforeEach(() => clearMailCoverageMemo())

/** A Postgres-compiling Kysely whose answers are chosen per statement by `answer`. */
function recordingDatabase(answer: (sql: string) => readonly unknown[] | null) {
  const statements: CompiledQuery[] = []
  const driver = new DummyDriver()
  driver.acquireConnection = async () =>
    ({
      executeQuery: async (query: CompiledQuery) => {
        statements.push(query)
        if (query.sql.includes('from "contact"'))
          return {
            rows: [
              {
                id: contactId,
                tenant_id: tenant,
                contacts: { email: contact[0], emails: [contact[1]] },
                updated_at: now,
              },
            ],
          }
        if (query.sql.includes('from "integration_account"'))
          return {
            rows: [
              {
                id: accountA,
                tenant_id: tenant,
                user_id: alice,
                status: 'active',
                provider: 'google',
                updated_at: now,
                last_full_sync_at: now,
                last_delta_sync_at: now,
              },
            ],
          }
        // The scope read also resolves the mail window (decision D2): this mailbox is syncing and
        // its earliest stored message is `mailWindowStart`, so its numbers are exact from there.
        if (query.sql.includes('as earliest'))
          return {
            rows: answer(query.sql) ?? [{ source_account_id: accountA, earliest: mailWindowStart }],
          }
        return { rows: answer(query.sql) ?? [] }
      },
      // eslint-disable-next-line require-yield
      streamQuery: async function* () {
        throw new Error('streaming is not used')
      },
    }) as never
  return {
    db: new Kysely<Database>({
      dialect: {
        createAdapter: () => new PostgresAdapter(),
        createDriver: () => driver,
        createIntrospector: (db) => new PostgresIntrospector(db),
        createQueryCompiler: () => new PostgresQueryCompiler(),
      },
    }),
    statements,
  }
}

describe('communication collections with replies and drilldowns', () => {
  it('reads each message page with its reply context from the same mailbox rule as the send check', async () => {
    const { db, statements } = recordingDatabase((sql) => {
      if (sql.includes('as source_count'))
        return [{ total: '2', source_count: '2', revision_updated_at: now }]
      if (sql.includes('from records'))
        return [
          {
            id: messageA,
            occurred_at: now,
            subject: 'Offer',
            direction: 'inbound',
            message_count_in_scope: 1,
            message_count_total: null,
            latest_message_id: messageA,
            updated_at: now,
          },
          {
            id: messageB,
            occurred_at: new Date('2029-12-31T00:00:00.000Z'),
            subject: 'Old',
            direction: 'outbound',
            message_count_in_scope: 1,
            message_count_total: null,
            latest_message_id: messageB,
            updated_at: now,
          },
        ]
      if (sql.includes('from email_message em') && sql.includes('reply_to_addrs'))
        return [message(), message({ id: messageB, thread_id: null })]
      if (sql.includes('from integration_account')) return [sender()]
      return null
    })
    const result = await new ContactCommunicationReadService(db, secret).read(
      testFastifyRequest(tenant, alice),
      contactId,
      { section: 'messages', limit: 25 }
    )
    expect(result.data?.items.map((item) => item.reply?.reason_code ?? null)).toEqual([
      null,
      'no_thread',
    ])
    expect(result.data?.items[0]).toMatchObject({
      latest_message_id: messageA,
      reply: { available: true, to: ['anna@invalid.test'], account_id: accountA },
    })
    const replyRead = statements.find((statement) => statement.sql.includes('reply_to_addrs'))
    expect(replyRead?.sql).toContain('em.user_id')
    expect(replyRead?.parameters).toEqual(
      expect.arrayContaining([tenant, alice, messageA, messageB])
    )
    const wire = mapCommunicationResponse(result, 'request-a', now.toISOString())
    expect(ContactsV2CommunicationResponseSchema.parse(wire).data?.items[0]).toMatchObject({
      evidence_href: `/emails?message=${messageA}`,
      evidence_kind: 'message',
      reply: { message_id: messageA, thread_id: threadA, available: true },
    })
  })

  it('opens a conversation, work context or group at its newest scoped email; only answerable rows carry a reply', async () => {
    const rows = (sql: string) => {
      if (sql.includes('as source_count'))
        return [{ total: '1', source_count: '3', revision_updated_at: now }]
      if (sql.includes('from records'))
        return [
          {
            id: threadA,
            occurred_at: now,
            subject: 'Project',
            direction: null,
            message_count_in_scope: 3,
            message_count_total: 5,
            latest_message_id: messageB,
            updated_at: now,
          },
        ]
      if (sql.includes('reply_to_addrs')) return [message({ id: messageB })]
      if (sql.includes('from integration_account')) return [sender()]
      return null
    }
    const threads = recordingDatabase(rows)
    const threadRead = await new ContactCommunicationReadService(threads.db, secret).read(
      testFastifyRequest(tenant, alice),
      contactId,
      { section: 'threads', limit: 25 }
    )
    expect(threads.statements.some((statement) => statement.sql.includes('array_agg(b.id'))).toBe(
      true
    )
    const thread = mapCommunicationResponse(threadRead, 'request-t', now.toISOString()).data!
      .items[0]!
    expect(thread).toMatchObject({
      evidence_href: `/emails?message=${messageB}`,
      evidence_kind: 'latest_message',
      reply: { message_id: messageB, available: true },
    })

    const workstreams = recordingDatabase(rows)
    const workRead = await new ContactCommunicationReadService(workstreams.db, secret).read(
      testFastifyRequest(tenant, alice),
      contactId,
      { section: 'workstreams', limit: 25 }
    )
    expect(
      workstreams.statements.some((statement) => statement.sql.includes('reply_to_addrs'))
    ).toBe(false)
    // Work contexts join their listed threads once (hash join), not a containment test per message.
    const workSql = workstreams.statements.find((statement) =>
      statement.sql.includes('communication_workstream')
    )!.sql
    expect(workSql).toContain('jsonb_array_elements_text')
    expect(workSql).not.toContain('@>')
    const work = mapCommunicationResponse(workRead, 'request-w', now.toISOString()).data!.items[0]!
    expect(work.evidence_kind).toBe('latest_message')
    expect(work).not.toHaveProperty('reply')
  })
})

describe('connections from the scoped messages', () => {
  it('lists the other contacts on the same scoped emails, never the contact or the principal, and opens each', async () => {
    const other = '00000000-0000-4000-8000-000000000102'
    const { db, statements } = recordingDatabase((sql) => {
      if (sql.includes('lower(btrim(account_email))')) return [{ address: 'me@invalid.test' }]
      if (sql.includes('as source_count'))
        return [{ total: '1', source_count: '4', revision_updated_at: now }]
      if (sql.includes('from records'))
        return [
          {
            id: other,
            occurred_at: now,
            subject: 'Bob Builder',
            direction: null,
            message_count_in_scope: 3,
            message_count_total: null,
            latest_message_id: messageA,
            updated_at: now,
          },
        ]
      return null
    })
    const result = await new ContactCommunicationReadService(db, secret).read(
      testFastifyRequest(tenant, alice),
      contactId,
      { section: 'connections', limit: 25 }
    )
    expect(result.coverage.quality).toBe('complete')
    const read = statements.find(
      (statement) =>
        statement.sql.includes('from records') &&
        statement.sql.includes('order by occurred_at desc')
    )!
    // Same scoped base as every other collection, resolved through canonical address links only.
    expect(read.sql).toContain('em.source_account_id')
    expect(read.sql).toContain('join contact_point cp')
    expect(read.sql).toContain('join contact_channel_link l')
    expect(read.sql).toContain('contact_merge_redirect')
    expect(read.sql).not.toContain('participant_graph_edge')
    expect(read.parameters).toEqual(
      expect.arrayContaining(['me@invalid.test', contact[0], contact[1], contactId])
    )
    const wire = ContactsV2CommunicationResponseSchema.parse(
      mapCommunicationResponse(result, 'request-c', now.toISOString())
    )
    expect(wire.data?.items[0]).toMatchObject({
      id: other,
      subject: 'Bob Builder',
      message_count_in_scope: 3,
      evidence_href: `/contacts/${other}`,
      evidence_kind: 'contact',
    })
    expect(wire.data?.items[0]).not.toHaveProperty('reply')
  })
})

describe('communication metrics', () => {
  it("computes the split and reply latency under the collections' scope and parses as the contract", async () => {
    const { db, statements } = recordingDatabase((sql) => {
      if (sql.includes("count(*) filter (where direction = 'inbound')"))
        return [{ inbound: '3', outbound: '1' }]
      if (sql.includes('percentile_cont'))
        return [
          { side: 'yours', sample: '4', median: 5400 },
          { side: 'theirs', sample: '1', median: 120 },
        ]
      return null
    })
    const result = await new ContactCommunicationReadService(db, secret).metrics(
      testFastifyRequest(tenant, alice),
      contactId,
      { from: '2029-01-01T00:00:00Z', to: '2030-01-01T00:00:00Z' }
    )
    expect(result.data).toEqual({
      contact_id: contactId,
      exchange: {
        state: 'measured',
        inbound: { value: 3, relation: 'exact' },
        outbound: { value: 1, relation: 'exact' },
        ratio_bps: { inbound: 7500, outbound: 2500 },
      },
      reply_latency: {
        definition: 'header_reply_pairs_v1',
        unit: 'seconds',
        min_sample: REPLY_LATENCY_MIN_SAMPLE,
        yours: { state: 'measured', median_seconds: 5400, sample_size: 4, reason_code: null },
        theirs: {
          state: 'insufficient_sample',
          median_seconds: null,
          sample_size: 1,
          reason_code: null,
        },
      },
    })
    const latency = statements.find((statement) => statement.sql.includes('percentile_cont'))!
    // Replies are scoped messages; parents are named by header, in the same user's mailboxes.
    expect(latency.sql).toContain('em.user_id')
    expect(latency.sql).toContain('in_reply_to')
    expect(latency.sql).toContain('parent.internet_message_id = r.parent_ref')
    expect(latency.sql).toContain('parent.user_id')
    expect(latency.sql).toContain('coalesce(em.sent_at, em.received_at) <')
    expect(latency.parameters).toEqual(expect.arrayContaining([tenant, alice, accountA]))
    const wire = mapCommunicationMetricsResponse(result, 'request-m', now.toISOString())
    expect(
      ContactsV2CommunicationMetricsResponseSchema.parse(wire).data?.exchange.ratio_bps
    ).toEqual({ inbound: 7500, outbound: 2500 })
    expect(wire.coverage).toMatchObject({ quality: 'complete', from: '2029-01-01T00:00:00.000Z' })
  })

  it('says "no exchange" for zero direct mail and returns no figures for an unknown source', async () => {
    const quiet = recordingDatabase((sql) =>
      sql.includes("filter (where direction = 'inbound')")
        ? [{ inbound: '0', outbound: '0' }]
        : null
    )
    const none = await new ContactCommunicationReadService(quiet.db, secret).metrics(
      testFastifyRequest(tenant, alice),
      contactId,
      {}
    )
    expect(none.data?.exchange).toEqual({
      state: 'no_exchange',
      inbound: { value: 0, relation: 'exact' },
      outbound: { value: 0, relation: 'exact' },
      ratio_bps: null,
    })
    const unknown = await new ContactCommunicationReadService(quiet.db, secret).metrics(
      testFastifyRequest(tenant, alice),
      contactId,
      { accountIds: [] }
    )
    expect(unknown.data).toBeNull()
    expect(unknown.coverage).toMatchObject({ quality: 'unknown', reason_codes: ['source_unknown'] })
    expect(
      ContactsV2CommunicationMetricsResponseSchema.parse(
        mapCommunicationMetricsResponse(unknown, 'request-u', now.toISOString())
      ).data
    ).toBeNull()
  })
})
