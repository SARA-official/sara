import {
  ContactsV2ListMailPageResponseSchema,
  ContactsV2ListOverviewResponseSchema,
  ContactsV2ListQuerySchema,
} from '@sara/contracts'
import {
  DummyDriver,
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
  sql,
  type CompiledQuery,
} from 'kysely'
import { Client } from 'pg'
import { describe, expect, it, vi } from 'vitest'
import type { Database } from '../../../../config/database'
import { groupKeyForDisplayName, labelForGroup } from '../facets/ContactFacetService'
import { accountWindowRows, combineMailCoverage, type MailAccountCoverage } from '../scope/MailCoverage'
import { testFastifyRequest } from '../test-helpers'
import {
  ContactListReadService,
  contactListMailMetricDiagnostics,
  contactMailWindow,
  mailMetricCtes,
  viewCountQuality,
} from './ContactListReadService'
import {
  ContactListCursorError,
  contactListQueryFingerprint,
  decodeContactListCursor,
  encodeContactListCursor,
} from './cursor'

const id = '00000000-0000-4000-8000-000000000123'
const secret = Buffer.from('contacts-list-test-secret-material-32-bytes-long')

describe('W03-A1 contact list read helpers', () => {
  it('W03-A1-T01 binds a continuation to the whole filtered scope, not the loaded page', () => {
    const fingerprint = contactListQueryFingerprint({
      tenant: 'tenant-a',
      search: 'Ada',
      view: 'all',
    })
    const cursor = encodeContactListCursor(
      {
        fingerprint,
        revision: 'revision-a',
        sort: 'name',
        order: 'asc',
        key: 'ada lovelace',
        id,
      },
      secret,
      Date.parse('2026-09-17T10:00:00.000Z')
    )
    expect(
      decodeContactListCursor(
        cursor,
        {
          fingerprint,
          revision: 'revision-a',
          sort: 'name',
          order: 'asc',
        },
        secret,
        Date.parse('2026-09-17T10:01:00.000Z')
      )
    ).toEqual({ key: 'ada lovelace', id })
  })

  it('W03-A1-T02 rejects a cursor when the filtered dataset revision changed', () => {
    const fingerprint = contactListQueryFingerprint({ tenant: 'tenant-a', search: '' })
    const cursor = encodeContactListCursor(
      {
        fingerprint,
        revision: 'revision-before',
        sort: 'updated',
        order: 'desc',
        key: '2026-09-17T09:00:00.000Z',
        id,
      },
      secret
    )
    expect(() =>
      decodeContactListCursor(
        cursor,
        {
          fingerprint,
          revision: 'revision-after',
          sort: 'updated',
          order: 'desc',
        },
        secret
      )
    ).toThrowError(new ContactListCursorError('stale_cursor'))
  })

  it('W03-A1-T03 preserves deterministic grouping for equal and non-letter names', () => {
    expect(groupKeyForDisplayName('Ada Lovelace')).toBe('A')
    expect(groupKeyForDisplayName('Änne Example')).toBe('#')
    expect(labelForGroup('#')).toBe('#')
  })
})


describe('1.78 activity cursor isolation', () => {
  it('rejects an active cursor when switching to inactive or all', () => {
    const binding = (activity: string) => ({
      fingerprint: contactListQueryFingerprint({ tenant: 'tenant-a', activity }),
      revision: 'same-revision', sort: 'name' as const, order: 'asc' as const,
    })
    const cursor = encodeContactListCursor({ ...binding('active'), key: 'a', id }, secret)
    for (const activity of ['inactive', 'all']) {
      expect(() => decodeContactListCursor(cursor, binding(activity), secret))
        .toThrowError(new ContactListCursorError('invalid_cursor'))
    }
  })
})

it('Keeps list structure while deferring mail and runs a full read for mail sorting', async () => {
  const tenant = '00000000-0000-4000-8000-000000000001'
  const principal = '00000000-0000-4000-8000-000000000002'
  const account = '00000000-0000-4000-8000-000000000003'
  const now = new Date('2026-11-17T00:00:00Z')
  const since = new Date('2026-01-01T00:00:00Z')
  const pageSize = 25
  const rows = Array.from({ length: pageSize + 1 }, (_, index) => ({
    id: `00000000-0000-4000-8000-${String(index + 10).padStart(12, '0')}`,
    is_active: index !== 0,
    display_name: 'Ada',
    initials: 'A',
    object_ref_id: null,
    primary_channel: null,
    primary_email: null,
    primary_phone: null,
    company_name: null,
    job_title: null,
    is_self: false,
    label_ids: [],
    is_favourite: index === 0,
    waiting_quality: 'unknown',
    open_work_count: 0,
    updated_at: now,
    record_version: 1,
    sort_key: 'ada',
    group_key: 'A',
    group_label: 'A',
    ordinal: index + 1,
    total: '26',
    all_count: '26',
    favourite_count: '1',
    labelled_count: '2',
    waiting_on_us_count: '1',
    waiting_on_them_count: '3',
    waiting_assessed_count: '26',
    open_work_facet_count: '3',
    groups: [{ group_key: 'A', group_label: 'A', count: '26' }],
  }))
  const statements: string[] = []
  const driver = new DummyDriver()
  driver.acquireConnection = async () => ({
    executeQuery: async (query: CompiledQuery) => {
      statements.push(query.sql)
      if (query.sql.includes("to_regclass('public.contact_favourite')"))
        return { rows: [{ ready: true }] }
      if (query.sql.includes('from "integration_account"'))
        return { rows: [{ id: account, provider: 'google', updated_at: now,
          last_full_sync_at: now, last_delta_sync_at: now }] }
      if (query.sql.includes('as earliest'))
        return { rows: [{ source_account_id: account, earliest: since }] }
      if (query.sql.includes("to_regclass('public.contact_waiting_assessment')"))
        return { rows: [{ relation: 'contact_waiting_assessment', run_relation: null }] }
      if (!query.sql.includes('facet_summary')) return { rows: [] }

      const deferred = query.sql.includes('select null::uuid as person_id')
      return {
        rows: rows.map((row) => ({
          ...row,
          mail_quality: deferred ? 'unknown' : 'complete',
          mail_complete_count: deferred ? '0' : '26',
          mail_known_count: deferred ? '0' : '26',
          quiet_assessable_count: deferred ? '0' : '26',
          last_from_contact_count: deferred ? '0' : '26',
          inbound_count: deferred ? null : 1,
          outbound_count: deferred ? null : 0,
          total_count: deferred ? null : row.ordinal === 26 ? 10 : 1,
          max_total_count: deferred ? null : 10,
          last_sender: deferred ? null : 'inbound',
          last_contact_at: deferred ? null : since,
        })),
      }
    },
  }) as never
  const db = new Kysely<Database>({
    dialect: {
      createAdapter: () => new PostgresAdapter(),
      createDriver: () => driver,
      createIntrospector: (instance) => new PostgresIntrospector(instance),
      createQueryCompiler: () => new PostgresQueryCompiler(),
    },
  })

  const cursorClock = vi.spyOn(Date, 'now').mockReturnValue(now.getTime())
  vi.stubEnv('CONTACTS_MAIL_METRIC_CACHE', 'on')
  try {
    const reader = new ContactListReadService(db, { now: () => now, cursorSecret: secret })
    const query = { activity: 'all', sort: 'name', group: 'alphabetical' }
    const deferredRequest = testFastifyRequest(tenant, principal)
    const deferred = ContactsV2ListOverviewResponseSchema.parse(await reader.read(
      deferredRequest, { ...query, mail_metrics: 'deferred' }
    ))
    expect(contactListMailMetricDiagnostics(deferredRequest)).toBeNull()
    expect(statements.some((statement) => statement.includes('email_message'))).toBe(false)
    expect(deferred.coverage.reason_codes).toContain('communication_metrics_pending')
    expect(deferred.data?.adjustments).toContain('communication_metrics_pending')
    expect(deferred.data?.items).toHaveLength(pageSize)
    expect(deferred.data?.items.every((item) => item.relationship === null)).toBe(true)
    expect(deferred.data?.page_info).toMatchObject({ has_more: true, next_cursor: null })
    expect(ContactsV2ListOverviewResponseSchema.safeParse({
      ...deferred,
      data: { ...deferred.data, adjustments: [] },
    }).success).toBe(false)

    const full = ContactsV2ListOverviewResponseSchema.parse(await reader.read(
      testFastifyRequest(tenant, principal), query
    ))
    expect(deferred.data?.items.map((item) => item.id)).toEqual(full.data?.items.map((item) => item.id))
    expect(deferred.data?.count).toEqual({ value: 26, relation: 'exact' })
    expect(deferred.data?.count).toEqual(full.data?.count)
    const mailKeys = ['frequent', 'gone_quiet', 'last_from_contact', 'last_from_us', 'never_answered_recorded']
    const structure = (response: typeof full) =>
      response.facets.rail.filter(({ key }) => !mailKeys.includes(key))
    expect(structure(deferred)).toEqual(structure(full))
    expect(deferred.groups).toEqual(full.groups)
    expect(deferred.facets.groups).toEqual(full.facets.groups)
    expect(deferred.facets.rail.filter(({ key }) => mailKeys.includes(key)).map(({ count }) => count))
      .toEqual(mailKeys.map(() => ({ value: null, relation: 'unknown' })))

    const firstPageIds = deferred.data!.items.map(({ id }) => id)
    const mailPage = ContactsV2ListMailPageResponseSchema.parse(await reader.readContactMailPage(
      testFastifyRequest(tenant, principal),
      ContactsV2ListQuerySchema.parse({ ...query, mail_metrics: 'deferred' }),
      firstPageIds
    ))
    expect(mailPage.scope).toEqual(deferred.scope)
    expect(mailPage.rail).toEqual(full.facets.rail)
    expect(mailPage.page_info).toEqual(full.data?.page_info)
    expect(mailPage.max_total_count).toBe(10)
    expect(mailPage.items.map(({ id }) => id)).toEqual(firstPageIds)
    expect(mailPage.items[0]?.traffic).toEqual(full.data?.items[0]?.traffic)
    expect(statements.some((statement) => statement.includes('contact_list_mail_v1'))).toBe(true)

    const lastContactSort = { ...query, sort: 'last_contact' }
    const sortedRequest = testFastifyRequest(tenant, principal)
    expect(await reader.read(sortedRequest, { ...lastContactSort, mail_metrics: 'deferred' }))
      .toEqual(await reader.read(testFastifyRequest(tenant, principal), lastContactSort))
    expect(contactListMailMetricDiagnostics(sortedRequest)).not.toBeNull()
  } finally {
    vi.unstubAllEnvs()
    cursorClock.mockRestore()
    await db.destroy()
  }
})

it('List-mail applies the overview scope before matching mail and returning rows', async () => {
  const tenant = '00000000-0000-4000-8000-000000000001'
  const principal = '00000000-0000-4000-8000-000000000002'
  const foreign = '00000000-0000-4000-8000-000000000124'
  const hidden = '00000000-0000-4000-8000-000000000125'
  const unknown = '00000000-0000-4000-8000-000000000126'
  const requested = [id, foreign, hidden, unknown]
  const driver = new DummyDriver()
  driver.acquireConnection = async () => ({
    executeQuery: async (query: CompiledQuery) => {
      if (!query.sql.includes('contact_list_mail_v1')) return { rows: [] }

      // Assert the tenant, lifecycle, activity and ID predicates on both reads of contact:
      // one admits addresses to the mail pass and the other admits rows to the response.
      const gates = [...query.sql.matchAll(
        /"p"\."tenant_id" = \$(\d+)::uuid[\s\S]*?"p"\."deleted_at" is null[\s\S]*?public\.contact_merge_redirect[\s\S]*?"p"\."is_active" = \$(\d+)\s+and p\.id = any\(\$(\d+)::uuid\[\]\)/g
      )]
      expect(gates).toHaveLength(2)
      for (const [, tenantParam, activityParam, idsParam] of gates) {
        expect(query.parameters[Number(tenantParam) - 1]).toBe(tenant)
        expect(query.parameters[Number(activityParam) - 1]).toBe(true)
        expect(query.parameters[Number(idsParam) - 1]).toEqual(requested)
      }
      expect(query.sql).not.toContain('candidate as materialized')
      return { rows: [{
        id, mail_quality: 'unknown', last_contact_at: null, last_sender: null,
        inbound_count: null, outbound_count: null, total_count: null, cc_count: null, bulk_count: null,
      }] }
    },
  }) as never
  const db = new Kysely<Database>({
    dialect: {
      createAdapter: () => new PostgresAdapter(),
      createDriver: () => driver,
      createIntrospector: (instance) => new PostgresIntrospector(instance),
      createQueryCompiler: () => new PostgresQueryCompiler(),
    },
  })
  try {
    const reader = new ContactListReadService(db, { cursorSecret: secret })
    const result = await reader.readContactMailProjection(testFastifyRequest(tenant, principal), requested)
    expect(result.items.map((row) => row.id)).toEqual([id])
    expect(result.items[0]?.traffic.total).toEqual({ value: null, relation: 'unknown' })
  } finally {
    await db.destroy()
  }
})

// The existing isolated PostgreSQL fixture transport; no table writes or shared DB allocation.
const sqlTestUrl = process.env.SARA_MAILBOX_GRANT_SQL_TEST_URL
it.skipIf(!sqlTestUrl)('Counts direct, copied and bulk mail separately in the actual SQL', async () => {
  const url = new URL(sqlTestUrl!)
  if (url.hostname !== '127.0.0.1' || url.port !== '25432' ||
      !/^\/sara_test_(?:base|run_[a-z0-9_]+)$/.test(url.pathname)) {
    throw new Error('Only the existing isolated PostgreSQL test instance is permitted')
  }
  const client = new Client({ connectionString: sqlTestUrl, options: '-c default_transaction_read_only=on' })
  const db = new Kysely({
    dialect: {
      createAdapter: () => new PostgresAdapter(),
      createDriver: () => new DummyDriver(),
      createIntrospector: (instance) => new PostgresIntrospector(instance),
      createQueryCompiler: () => new PostgresQueryCompiler(),
    },
  })
  const tenantId = '00000000-0000-4000-8000-000000000001'
  const principalId = '00000000-0000-4000-8000-000000000002'
  const accountId = '00000000-0000-4000-8000-000000000003'
  const own = 'sara.test_user+test123@gmail.com'
  const contact = 'sara.test_user+test124@gmail.com'
  const third = 'sara.test_user+test125@gmail.com'
  const now = new Date('2026-11-17T00:00:00Z')
  const messages = [
    { from_email_norm: contact },
    { from_email_norm: contact, raw_headers: null },
    { from_email_norm: own, to_addrs: [{ email: contact }], cc_emails_norm: [contact] },
    { from_email_norm: own, bcc_emails_norm: [contact] },
    { from_email_norm: contact, raw_headers: [{ name: 'LiSt-UnSuBsCrIbE', value: 'test' }] },
    { from_email_norm: own, to_emails_norm: [contact], message_kind: 'draft' },
    { from_email_norm: third, to_emails_norm: [contact] },
  ].map((message, index) => ({
    id: `00000000-0000-4000-8000-${String(index + 10).padStart(12, '0')}`,
    tenant_id: tenantId, user_id: principalId, source_account_id: accountId,
    internet_message_id: `test-${index}`, sent_at: `2026-11-${String(index + 1).padStart(2, '0')}T00:00:00Z`,
    to_addrs: [], to_emails_norm: [], cc_addrs: [], cc_emails_norm: [], bcc_addrs: [], bcc_emails_norm: [],
    message_kind: 'email', raw_headers: {}, ...message,
  }))
  const query = sql`with
    contact as (select ${id}::uuid as id, ${tenantId}::uuid as tenant_id,
      jsonb_build_object('email', ${contact}::text) as contacts),
    fixture_links as (select null::uuid as tenant_id, null::uuid as person_id,
      null::uuid as contact_point_id, null::text as type where false),
    fixture_points as (select null::uuid as tenant_id, null::uuid as id, null::text as value_norm where false),
    email_message as (select * from jsonb_to_recordset(${JSON.stringify(messages)}::jsonb) as message(
      id uuid, tenant_id uuid, user_id uuid, source_account_id uuid, internet_message_id text,
      sent_at timestamptz, received_at timestamptz, deleted_at timestamptz, from_email_norm text,
      to_addrs jsonb, to_emails_norm jsonb, cc_addrs jsonb, cc_emails_norm jsonb,
      bcc_addrs jsonb, bcc_emails_norm jsonb, message_kind text, raw_headers jsonb)),
    ${mailMetricCtes({ tenantId, principalId, perspective: 'personal', accountIds: [accountId],
      permissionRevision: 'fixture', fingerprint: 'fixture' }, sql`true`, [{
      id: accountId, provider: 'google', updated_at: now, last_full_sync_at: now, last_delta_sync_at: now,
    }], [own])}
    select * from mail_metric`.compile(db)
  try {
    await client.connect()
    const identity = await client.query('select identity from public.sara_test_server_identity where singleton')
    expect(identity.rows[0]?.identity).toBe('sara-local-postgres-test-v1')
    const result = await client.query(query.sql
      .replaceAll('public.contact_channel_link', 'fixture_links')
      .replaceAll('public.contact_point', 'fixture_points'), [...query.parameters])
    expect(result.rows).toHaveLength(1)
    expect(result.rows[0]).toMatchObject({
      inbound_count: 2, outbound_count: 1, total_count: 3, cc_count: 1, bulk_count: 1,
      account_ids: [accountId], last_sender: 'outbound',
      last_contact_at: new Date('2026-11-03T00:00:00Z'),
    })
  } finally {
    await client.end()
    await db.destroy()
  }
})


it.skipIf(!sqlTestUrl)('Derives contact windows from participating accounts, outside the mail cache', async () => {
  const url = new URL(sqlTestUrl!)
  if (url.hostname !== '127.0.0.1' || url.port !== '25432' ||
      !/^\/sara_test_(?:base|run_[a-z0-9_]+)$/.test(url.pathname)) {
    throw new Error('Only the existing isolated PostgreSQL test instance is permitted')
  }
  const client = new Client({ connectionString: sqlTestUrl, options: '-c default_transaction_read_only=on' })
  const db = new Kysely({
    dialect: {
      createAdapter: () => new PostgresAdapter(),
      createDriver: () => new DummyDriver(),
      createIntrospector: (instance) => new PostgresIntrospector(instance),
      createQueryCompiler: () => new PostgresQueryCompiler(),
    },
  })
  const accounts: MailAccountCoverage[] = [1, 2, 3, 4].map((index) => ({
    accountId: `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`,
    provider: 'imap', quality: index === 4 ? 'unknown' : 'complete_since',
    since: index === 4 ? null : `2024-0${index}-01T00:00:00.000Z`,
    lastSyncAt: index === 4 ? null : '2026-11-17T00:00:00.000Z',
  }))
  const contacts = [
    { label: 'fresh_only', account_ids: [accounts[0].accountId] },
    { label: 'fresh_and_never_synced', account_ids: [accounts[0].accountId, accounts[3].accountId] },
    { label: 'no_mail', account_ids: [] },
  ]
  const query = () => sql`with account_window as (
      select * from jsonb_to_recordset(${JSON.stringify(accountWindowRows(combineMailCoverage(accounts)))}::jsonb)
        as account(account_id uuid, quality text, since timestamptz)
    ), metrics as (
      select * from jsonb_to_recordset(${JSON.stringify(contacts)}::jsonb)
        as contact(label text, account_ids uuid[])
    ) select metrics.label, contact_window.* from metrics
      cross join lateral (${contactMailWindow(sql`metrics.account_ids`)}) contact_window
      order by metrics.label`.compile(db)
  try {
    await client.connect()
    const identity = await client.query('select identity from public.sara_test_server_identity where singleton')
    expect(identity.rows[0]?.identity).toBe('sara-local-postgres-test-v1')
    const before = query()
    const result = await client.query(before.sql, [...before.parameters])
    expect(result.rows).toEqual([
      { label: 'fresh_and_never_synced', mail_quality: 'partial', window_since: null },
      { label: 'fresh_only', mail_quality: 'complete', window_since: new Date('2024-01-01T00:00:00Z') },
      { label: 'no_mail', mail_quality: 'complete', window_since: new Date('2024-03-01T00:00:00Z') },
    ])
    // Same cached account IDs, newer sync state: the formerly unknown mailbox now contributes.
    accounts[3] = { ...accounts[3], quality: 'complete_since', since: '2024-04-01T00:00:00.000Z',
      lastSyncAt: '2026-11-17T00:00:00.000Z' }
    const after = query()
    const refreshed = await client.query(after.sql, [...after.parameters])
    expect(refreshed.rows[0]).toEqual({ label: 'fresh_and_never_synced', mail_quality: 'complete',
      window_since: new Date('2024-04-01T00:00:00Z') })
  } finally {
    await client.end()
    await db.destroy()
  }
})

it('Reports rail and view counts as unknown, lower bound or exact from contact windows', () => {
  const summary = { all_count: 3, mail_complete_count: 2, mail_known_count: 3, quiet_assessable_count: 2 }
  expect(viewCountQuality('gone_quiet', summary, false, 0)).toBe('partial')
  expect(viewCountQuality('gone_quiet', { ...summary, quiet_assessable_count: 0 }, false, 0)).toBe('unknown')
  expect(viewCountQuality('gone_quiet', { ...summary, quiet_assessable_count: 3 }, false, 0)).toBe('complete')
  expect(viewCountQuality('frequent', summary, false, 0)).toBe('partial')
  expect(viewCountQuality('all', summary, false, 0)).toBe('complete')
})
