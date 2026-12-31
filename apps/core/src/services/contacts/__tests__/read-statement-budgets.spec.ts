/**
 * W09-A1-T01 / C072 — how many SQL statements one contacts read costs.
 *
 * Latency hides an N+1; a count does not. Every read here runs against a driver that records the
 * compiled statements and answers them from fixtures, and `measureDbStatements` — the counter the
 * shared Kysely instance already carries in production — reports the number. Two things are
 * asserted for each read:
 *
 *  1. the count stays within the budget in `scripts/contacts-perf-budgets.ts`, and
 *  2. the count does not change when the page grows from one row to a full page.
 *
 * (2) is the property the plan asks for in `20-backend/16-workers-performance.md`: "Für
 * Listengröße 50/100 bleibt die Zahl der SQL-Abfragen konstant (Ziel höchstens 8), nicht linear
 * pro Kontakt". A read that fans out per row fails (2) on the first run after the regression, with
 * the two numbers side by side, instead of becoming a slow page somebody notices later.
 *
 * The numbers in the budget table were produced by this file, not estimated. When a change makes a
 * read cost more, the honest fix is to make it cost less; raising the budget is a decision that
 * belongs in the commit message.
 *
 * What this file cannot do: say how long a read takes. Timings need real data and a real planner
 * and live in `scripts/contacts-perf-rig.ts`, which runs on an isolated Schema V1 database.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { FastifyRequest } from 'fastify'

const bus = vi.hoisted(() => {
  // AssetService pulls in the env loader, which exits the process on a missing DATABASE_URL.
  // Nothing in this file opens a connection; the value only has to parse.
  process.env.DATABASE_URL ??= 'postgres://test:test@127.0.0.1:5432/test'
  return {
    statements: [] as Array<{ sql: string; parameters: readonly unknown[] }>,
    respond: (_sql: string, _parameters: readonly unknown[]) => [] as unknown[],
  }
})

/**
 * One Kysely instance for the whole file, carrying the production statement-counter plugin, and
 * handed to every reader — including the ones that reach for `getDatabase()` at module load, which
 * is why the module is mocked rather than the individual services.
 */
vi.mock('../../../config/database-runtime', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../config/database-runtime')>()
  const kysely = await import('kysely')
  const counter = await import('../../../config/db-statement-counter')
  const connection = {
    async executeQuery(compiled: { sql: string; parameters: readonly unknown[] }) {
      bus.statements.push({ sql: compiled.sql, parameters: compiled.parameters })
      const rows = bus.respond(compiled.sql, compiled.parameters)
      return { rows, numAffectedRows: BigInt(rows.length) }
    },
    // eslint-disable-next-line require-yield
    async *streamQuery() {
      throw new Error('No contacts read streams; a streaming read would need its own budget.')
    },
  }
  const driver = {
    init: async () => undefined,
    acquireConnection: async () => connection,
    beginTransaction: async () => undefined,
    commitTransaction: async () => undefined,
    rollbackTransaction: async () => undefined,
    releaseConnection: async () => undefined,
    destroy: async () => undefined,
  }
  const db = new kysely.Kysely({
    dialect: {
      createAdapter: () => new kysely.PostgresAdapter(),
      createDriver: () => driver as never,
      createIntrospector: (instance: never) => new kysely.PostgresIntrospector(instance),
      createQueryCompiler: () => new kysely.PostgresQueryCompiler(),
    },
    plugins: [counter.dbStatementCounterPlugin],
  })
  return { ...actual, getDatabase: () => db }
})

import type { Kysely } from 'kysely'
import type { Database } from '../../../config/database'
import { getDatabase } from '../../../config/database'
import { measureDbStatements } from '../../../config/db-statement-counter'
import {
  CONTACT_READ_BUDGETS,
  CONTACT_READ_BUDGET_BY_ID,
  type ContactReadBudget,
} from '../../../scripts/contacts-perf-budgets'
import { clearMailCoverageMemo } from '../read/scope/MailCoverage'
import { ContactListReadService } from '../read/list/ContactListReadService'
import { ContactCommunicationReadService } from '../communication/ContactCommunicationReadService'
import { ContactCommunicationMetricsService } from '../read/metrics/communicationMetrics'
import { ContactOverviewReader } from '../read/overview/overview-reader'
import { ContactRelationshipsReadService } from '../relations/ContactRelationshipsReadService'
import {
  ContactDocumentsReadService,
  ContactEmailDocumentsReader,
} from '../relations/ContactDocumentsReadService'
import { ContactTimelineReader } from '../activity/timeline-reader'
import { ContactCalendarReader } from '../activity/calendar-reader'
import { ContactLinkedNotesReader } from '../activity/linked-notes-reader'
import { ContactLinkedRecordsReader } from '../activity/linked-records-reader'
import { ContactClosedTasksReader } from '../activity/closed-tasks-reader'
import { ContactHistoryReadService } from '../provenance/ContactHistoryReadService'
import { contactsIdentityService } from '../identity/service'
import { contactDetailAccess } from '../identity/access'
import { contactCandidateService } from '../candidates/service'

const tenant = '00000000-0000-4000-8000-000000000001'
const alice = '00000000-0000-4000-8000-000000000002'
const accountA = '00000000-0000-4000-8000-000000000003'
const contactId = '00000000-0000-4000-8000-000000000004'
const pointId = '00000000-0000-4000-8000-000000000005'
const labelId = '00000000-0000-4000-8000-000000000006'
const now = new Date('2026-09-20T12:00:00.000Z')
const request = {
  id: 'request-1',
  tenantId: tenant,
  tenantRole: 'user',
  user: { id: alice, tenant_role: 'user' },
} as unknown as FastifyRequest
const rowId = (n: number) => `00000000-0000-4000-8000-${String(n + 1000).padStart(12, '0')}`

const account = {
  id: accountA,
  tenant_id: tenant,
  user_id: alice,
  provider: 'google',
  status: 'active',
  account_email: 'me@invalid.test',
  updated_at: now,
  last_full_sync_at: now,
  last_delta_sync_at: now,
  enabled_products: { mail: true },
  capabilities: {},
}

type Rule = [match: (sql: string) => boolean, rows: (size: number) => unknown[]]

/**
 * What every scoped read needs before it can do its own work: the contact, the principal's
 * mailboxes, the canonical channel links behind them and the mail window they cover.
 */
function scopeRules(): Rule[] {
  return [
    [
      (sql) => sql.includes('to_regclass'),
      () => [{ ready: true, relation: 'r', run_relation: 'r' }],
    ],
    [
      (sql) => /from "contact"/i.test(sql) && sql.includes('"contacts"'),
      () => [
        {
          id: contactId,
          tenant_id: tenant,
          contacts: { email: 'ada@invalid.test' },
          updated_at: now,
        },
      ],
    ],
    [(sql) => /from "integration_account"/i.test(sql), () => [account]],
    [
      (sql) => sql.includes('integration_account') && sql.includes('account_email'),
      () => [{ address: 'me@invalid.test' }],
    ],
    [(sql) => /from "contact_channel_link"/i.test(sql), () => [{ contact_point_id: pointId }]],
    [
      (sql) => /from "contact_point"/i.test(sql),
      () => [{ id: pointId, value_norm: 'ada@invalid.test' }],
    ],
    [
      (sql) => sql.includes('as earliest'),
      () => [{ source_account_id: accountA, earliest: new Date('2024-01-01T00:00:00.000Z') }],
    ],
  ]
}

/**
 * Installs the fixtures for one measurement. `size` is the page the database hands back, so the
 * same scenario can be run at one row and at a full page and the two counts compared.
 */
function fixtures(extra: Rule[], size: number) {
  const rules = [...extra, ...scopeRules()]
  bus.statements = []
  bus.respond = (sql) => rules.find(([match]) => match(sql))?.[1](size) ?? []
}

/** Runs one read inside a measurement scope and returns how many statements it cost. */
async function statementsOf(read: () => Promise<unknown>): Promise<number> {
  // The mail-window memo is per process: a warm memo would hide one statement and make the
  // budget depend on test order. Every measurement here is the cold, worst case.
  clearMailCoverageMemo()
  const { snapshot } = await measureDbStatements(read)
  return snapshot.total
}

function budget(id: string): ContactReadBudget {
  const entry = CONTACT_READ_BUDGET_BY_ID.get(id)
  if (!entry) throw new Error(`No budget is declared for "${id}"`)
  return entry
}

/**
 * The one assertion shape used everywhere: a read costs no more than its budget, and costs the
 * same whether the database hands back one row or a full page. The request itself is unchanged
 * between the two runs — only the number of rows differs — so a difference can only come from
 * per-row work. `expect` prints both numbers on failure, which is the point of counting rather
 * than timing.
 */
async function expectWithinBudget(
  id: string,
  read: (rows: number) => Promise<unknown>,
  fullPage: number
): Promise<number> {
  const one = await statementsOf(() => read(1))
  const full = await statementsOf(() => read(fullPage))
  expect({ id, rows: 1, statements: one }).toEqual({ id, rows: 1, statements: full })
  expect(full).toBeLessThanOrEqual(budget(id).statements)
  return full
}

const db = () => getDatabase() as Kysely<Database>

const listService = () =>
  new ContactListReadService(db(), { now: () => now, cursorSecret: Buffer.alloc(32, 7) })

function listHeadRow(total: number, index: number) {
  return {
    id: rowId(index),
    total: String(total),
    max_total_count: 3,
    max_updated_at: now,
    max_last_contact_at: now,
    projection_digest: '0:0',
    all_count: String(total),
    favourite_count: '0',
    labelled_count: '0',
    frequent_count: '0',
    gone_quiet_count: '0',
    last_from_contact_count: '0',
    last_from_us_count: '0',
    never_answered_count: '0',
    waiting_on_us_count: '0',
    waiting_on_them_count: '0',
    waiting_assessed_count: '0',
    open_work_facet_count: '0',
    groups: [],
    ordinal: index + 1,
    display_name: `Contact ${index}`,
    first_name: 'Contact',
    last_name: String(index),
    record_version: 1,
    updated_at: now,
    label_ids: [],
    is_favourite: false,
  }
}

const listRules: Rule[] = [
  [
    (sql) => sql.includes('facet_summary'),
    (size) => Array.from({ length: Math.max(size, 1) }, (_, index) => listHeadRow(size, index)),
  ],
  [
    (sql) => sql.includes('facet_values'),
    (size) =>
      Array.from({ length: Math.min(size, 20) }, (_, index) => ({
        key: `key-${index}`,
        label: `Label ${index}`,
        count: '1',
        total: String(size),
      })),
  ],
  [
    (sql) => sql.includes('from filtered order by id'),
    (size) => Array.from({ length: size }, (_, index) => ({ id: rowId(index) })),
  ],
  [(sql) => sql.includes('as assessed'), (size) => [{ assessed: String(size) }]],
]

const communicationRules: Rule[] = [
  [
    (sql) => sql.includes('source_count'),
    () => [{ total: '120', revision_updated_at: now, source_count: '120' }],
  ],
  [
    (sql) => sql.includes('message_count_in_scope'),
    (size) =>
      Array.from({ length: size }, (_, index) => ({
        id: rowId(index),
        occurred_at: new Date(now.getTime() - index * 60_000),
        subject: `Subject ${index}`,
        direction: 'inbound',
        message_count_in_scope: '1',
        message_count_total: '1',
        latest_message_id: rowId(index),
        updated_at: now,
      })),
  ],
  [
    (sql) => sql.includes('reply_to_addrs'),
    (size) =>
      Array.from({ length: size }, (_, index) => ({
        id: rowId(index),
        thread_id: rowId(index),
        source_account_id: accountA,
        subject_raw: `Subject ${index}`,
        from_email_norm: 'ada@invalid.test',
        reply_to_addrs: null,
        to_addrs: null,
        to_emails_norm: ['me@invalid.test'],
        cc_addrs: null,
        cc_emails_norm: null,
        bcc_addrs: null,
        bcc_emails_norm: null,
      })),
  ],
]

/**
 * Page rows for the reads whose cost could, in principle, depend on how many rows come back. A
 * read measured against an empty page proves nothing about an N+1: the loop that would issue the
 * extra statements never runs. Every fixture below hands back exactly the number of rows the
 * measurement asks for, so the one-row and the full-page run differ in the only way that matters.
 */
const page = {
  relationships: (rows: number): Rule[] => [
    [(sql) => sql.includes('AS total FROM links'), () => [{ total: String(rows) }]],
    [
      (sql) => sql.includes('ORDER BY sort_at DESC'),
      () =>
        Array.from({ length: rows }, (_, index) => ({
          relation_id: rowId(index),
          source_system: 'person',
          authority: 'explicit',
          direction: 'outgoing',
          target_type: 'contact',
          target_id: rowId(500 + index),
          target_name: `Related ${index}`,
          role: 'introduced_by',
          weight: 0.5,
          influence: null,
          notes: null,
          valid_from: null,
          valid_to: null,
          is_current: null,
          is_primary: null,
          confidence: null,
          evidence_id: null,
          sort_at: new Date(now.getTime() - index * 60_000),
          version: '20260920120000000000',
          department: null,
          link_email: null,
          link_phone: null,
          started_on: null,
          ended_on: null,
        })),
    ],
    [(sql) => sql.includes('SELECT deleted_at FROM contact'), () => [{ deleted_at: null }]],
  ],
  emailDocuments: (rows: number): Rule[] => [
    [(sql) => sql.includes('AS listed'), () => [{ listed: String(rows), inline: '0' }]],
    [
      (sql) => sql.includes('ORDER BY occurred_at DESC, id DESC LIMIT'),
      () =>
        Array.from({ length: rows }, (_, index) => ({
          id: rowId(index),
          filename: `file-${index}.pdf`,
          mime_type: 'application/pdf',
          size_bytes: '1024',
          is_inline: false,
          dam_status: 'pending',
          asset_id: null,
          message_id: rowId(600 + index),
          subject: `Subject ${index}`,
          occurred_at: new Date(now.getTime() - index * 60_000),
          direction: 'inbound',
          sort_key: '2026-09-20T12:00:00.000000Z',
        })),
    ],
  ],
  timeline: (rows: number): Rule[] => [
    [(sql) => sql.includes('AS total FROM items'), () => [{ total: String(rows) }]],
    [(sql) => sql.includes('AS total FROM timeline_event'), () => [{ total: '0' }]],
    [
      (sql) => sql.includes('AS sort_key FROM items'),
      () =>
        Array.from({ length: rows }, (_, index) => ({
          id: rowId(index),
          source: 'timeline_event',
          type: 'task.created',
          occurred_at: new Date(now.getTime() - index * 60_000),
          title: `Event ${index}`,
          status: 'backlog',
          direction: null,
          task_id: null,
          sort_key: `2026-09-20T12:00:00.0000${String(index).padStart(2, '0')}Z`,
        })),
    ],
  ],
  calendar: (rows: number): Rule[] => [
    [(sql) => sql.includes('FROM external_container'), () => [{ provider: 'google' }]],
    [(sql) => sql.includes('AS total FROM calendar_event'), () => [{ total: String(rows) }]],
    [
      (sql) => sql.includes('AS attendee_count'),
      () =>
        Array.from({ length: rows }, (_, index) => ({
          id: rowId(index),
          title: `Meeting ${index}`,
          starts_at: new Date(now.getTime() - index * 3_600_000),
          sort_key: `2026-09-20T12:00:00.0000${String(index).padStart(2, '0')}Z`,
          start_day: null,
          ends_at: null,
          all_day: false,
          location: null,
          status: 'confirmed',
          provider: 'google',
          organizer: index === 0,
          response_status: 'accepted',
          attendee_count: '2',
        })),
    ],
  ],
  linkedNotes: (rows: number): Rule[] => [
    [(sql) => sql.includes('AS total FROM notes'), () => [{ total: String(rows) }]],
    [
      (sql) => sql.includes('ORDER BY n.updated_at DESC'),
      () =>
        Array.from({ length: rows }, (_, index) => ({
          id: rowId(index),
          title: `Note ${index}`,
          status: 'active',
          pinned: false,
          owner_id: alice,
          owner_name: 'Alice',
          version: 1,
          link_types: ['contact'],
          created_at: now,
          updated_at: new Date(now.getTime() - index * 60_000),
          sort_key: '2026-09-20T12:00:00.000000Z',
        })),
    ],
  ],
  linkedRecords: (rows: number): Rule[] => [
    [(sql) => sql.includes('AS total FROM shown'), () => [{ total: String(rows) }]],
    [(sql) => sql.includes('GROUP BY target_type'), () => []],
    [
      (sql) => sql.includes('ORDER BY created_at DESC, id DESC LIMIT'),
      () =>
        Array.from({ length: rows }, (_, index) => ({
          id: rowId(index),
          relationship_type: 'mentions',
          label: null,
          direction: 'outgoing',
          target_type: 'task',
          target_id: rowId(800 + index),
          target_name: `Task ${index}`,
          source_method: null,
          confidence: null,
          confidence_score: null,
          valid_from: null,
          valid_to: null,
          evidence_count: '1',
          created_at: new Date(now.getTime() - index * 60_000),
          sort_key: '2026-09-20T12:00:00.000000Z',
        })),
    ],
  ],
  closedTasks: (rows: number): Rule[] => [
    [(sql) => sql.includes('AS total FROM task'), () => [{ total: String(rows) }]],
    [
      (sql) => sql.includes('ORDER BY closed_at DESC'),
      () =>
        Array.from({ length: rows }, (_, index) => ({
          id: rowId(index),
          title: `Task ${index}`,
          status: 'done',
          completed_at: new Date(now.getTime() - index * 60_000),
          updated_at: now,
          closed_at: new Date(now.getTime() - index * 60_000),
          sort_key: `2026-09-20T12:00:00.0000${String(index).padStart(2, '0')}Z`,
        })),
    ],
  ],
  history: (rows: number): Rule[] => [
    [(sql) => sql.includes('AS total FROM history'), () => [{ total: String(rows) }]],
    [
      (sql) => sql.includes('SELECT * FROM history'),
      () =>
        Array.from({ length: rows }, (_, index) => ({
          id: rowId(index),
          kind: 'observation',
          occurred_at: new Date(now.getTime() - index * 60_000),
          field_path: 'contacts.email',
          source_type: 'import',
          source_ref: null,
          source_version: null,
          presence: 'present',
          value_raw: null,
          authority: null,
          confirmation: null,
          extraction_locator: null,
          valid_at: null,
          summary: null,
          next_action: null,
          related_contact_id: null,
        })),
    ],
  ],
  unmatched: (rows: number): Rule[] => [
    [
      (sql) => sql.includes('count(*) OVER()::text AS total_count'),
      () =>
        Array.from({ length: rows }, (_, index) => ({
          id: rowId(index),
          email_norm: `candidate-${index}@invalid.test`,
          display_name: `Candidate ${index}`,
          first_name: null,
          last_name: null,
          source_json: {},
          status: 'pending',
          thread_count: 2,
          review_version: null,
          disposition: null,
          classification: null,
          contact_id: null,
          total_count: String(rows),
        })),
    ],
    [
      (sql) => sql.includes('AS thread_count'),
      () => [
        {
          source_account_id: accountA,
          source_provider: 'google',
          thread_count: 2,
          message_count: 5,
          sync_states: ['synced'],
        },
      ],
    ],
  ],
}

const detailRules: Rule[] = [
  [
    (sql) => sql.includes('contact_merge_redirect') && sql.includes('p.contacts'),
    () => [
      {
        id: contactId,
        contacts: { email: 'ada@invalid.test' },
        metadata: {},
        record_version: 2,
        deleted_at: null,
        target_id: null,
        merged_into: null,
      },
    ],
  ],
  [
    (sql) => sql.includes('contact_identity_v2'),
    () => [
      {
        id: contactId,
        tenant_id: tenant,
        title_before: null,
        first_name: 'Ada',
        last_name: 'Lovelace',
        title_after: null,
        gender: null,
        formality: null,
        nickname: null,
        avatar_url: null,
        avatar_storage_bucket: null,
        avatar_storage_path: null,
        avatar_content_type: null,
        avatar_uploaded_at: null,
        contacts: { email: 'ada@invalid.test' },
        notes: null,
        metadata: {},
        linkedin_url: null,
        preferred_language: null,
        tags: {},
        created_at: now,
        updated_at: now,
        record_version: 2,
        deleted_at: null,
        deleted_by: null,
        purge_at: null,
        restorable: false,
        db_now: now,
      },
    ],
  ],
]

beforeEach(() => {
  clearMailCoverageMemo()
  bus.statements = []
  bus.respond = () => []
})

describe('W09-A1-T01 the list read is constant in the page size', () => {
  it('costs at most the plan’s 8 statements at page size 50 and again at 100', async () => {
    const at50 = await statementsOf(() => {
      fixtures(listRules, 50)
      return listService().read(request, { page_size: 50 })
    })
    const at100 = await statementsOf(() => {
      fixtures(listRules, 100)
      return listService().read(request, { page_size: 100 })
    })
    // Same request as `at50`, but the database hands back a single row: a per-row statement
    // would show up as a difference here and nowhere else.
    const oneRow = await statementsOf(() => {
      fixtures(listRules, 1)
      return listService().read(request, { page_size: 50 })
    })
    // The plan states the target as a number, so the test states it as a number too.
    expect({ oneRow, at50, at100 }).toEqual({ oneRow: 8, at50: 8, at100: 8 })
    expect(at100).toBeLessThanOrEqual(budget('list.page').statements)
  })

  it('adds one statement for a label filter, whatever the page number', async () => {
    const rules: Rule[] = [
      [(sql) => sql.includes('select id from public.contact_label\n'), () => [{ id: labelId }]],
      ...listRules,
    ]
    const deepPage = await statementsOf(() => {
      fixtures(rules, 100)
      return listService().read(request, {
        page: 20,
        page_size: 100,
        search: 'ada',
        view: 'label',
        label_ids: [labelId],
      })
    })
    const firstPage = await statementsOf(() => {
      fixtures(rules, 100)
      return listService().read(request, {
        page: 1,
        page_size: 100,
        search: 'ada',
        view: 'label',
        label_ids: [labelId],
      })
    })
    expect({ page1: firstPage, page20: deepPage }).toEqual({ page1: 9, page20: 9 })
    expect(deepPage).toBeLessThanOrEqual(budget('list.page.filtered').statements)
  })

  it('answers the facet catalogue within its budget', async () => {
    const statements = await expectWithinBudget(
      'list.facets',
      (rows) => {
        fixtures(listRules, rows)
        return listService().readFacets(request, { facet: 'label' })
      },
      50
    )
    expect(statements).toBe(6)
  })

  it('selects a whole view of 10,000 contacts for the same cost as a view of one', async () => {
    const service = () =>
      listService() as unknown as {
        selectionTargets: (request: FastifyRequest, input: unknown) => Promise<unknown>
      }
    const statements = await expectWithinBudget(
      'list.selection',
      (rows) => {
        fixtures(listRules, rows)
        return service().selectionTargets(request, { view: 'all' })
      },
      10_000
    )
    expect(statements).toBe(8)
  })
})

describe('W09-A1-T01 the detail reads stay within their budgets', () => {
  it('reads one contact’s identity in 13 statements', async () => {
    const statements = await statementsOf(() => {
      fixtures(detailRules, 1)
      return contactsIdentityService.getDetails(
        contactId,
        tenant,
        alice,
        'request-1',
        contactDetailAccess(request)
      )
    })
    expect(statements).toBe(budget('detail.identity').statements)
  })

  it('reads the overview within its budget, resolving the authorized scope exactly once', async () => {
    const statements = await statementsOf(() => {
      fixtures([], 1)
      // The object-wiki projection is a separate store with its own budget; stubbing it keeps
      // this number about the contacts readers.
      return new ContactOverviewReader({
        db: db(),
        wiki: {
          read: async () => ({
            source: 'object_wiki' as const,
            quality: 'unknown' as const,
            reasonCodes: ['wiki_not_measured_here'],
            generatedAt: null,
            sourceWatermark: null,
            projectionVersion: null,
            data: null,
          }),
        },
      }).read(request, contactId, 'request-1')
    })
    expect(statements).toBeLessThanOrEqual(budget('detail.overview').statements)
    // It used to be three -- the overview, the attention reader and the traffic reader each
    // resolved their own scope, so one request read the contact row three times (measured by
    // lane G-1). The read now resolves it once and hands it down; this assertion is what keeps
    // a fourth reader from quietly bringing the repetition back.
    const contactReads = bus.statements.filter(
      (statement) => /from "contact"/i.test(statement.sql) && statement.sql.includes('"contacts"')
    ).length
    expect(contactReads).toBe(1)
  })
})

describe('W09-A1-T01 the communication reads are constant in the page size', () => {
  const service = () => new ContactCommunicationReadService(db(), Buffer.alloc(32, 7))

  it('builds the reply contexts for a whole page in two statements, not two per row', async () => {
    for (const section of ['messages', 'threads'] as const) {
      const statements = await expectWithinBudget(
        'communication.page',
        (rows) => {
          fixtures(communicationRules, rows)
          return service().read(request, contactId, { section, limit: 25 } as never)
        },
        25
      )
      expect({ section, statements }).toEqual({ section, statements: 8 })
    }
  })

  it('does not build reply contexts for derived collections', async () => {
    for (const section of ['workstreams', 'cohorts'] as const) {
      const statements = await expectWithinBudget(
        'communication.derived',
        (rows) => {
          fixtures(communicationRules, rows)
          return service().read(request, contactId, { section, limit: 25 } as never)
        },
        25
      )
      expect({ section, statements }).toEqual({ section, statements: 6 })
    }
  })

  it('reads the principal’s own addresses once for the connections section', async () => {
    const statements = await expectWithinBudget(
      'communication.connections',
      (rows) => {
        fixtures(communicationRules, rows)
        return service().read(request, contactId, { section: 'connections', limit: 25 } as never)
      },
      25
    )
    expect(statements).toBe(7)
  })

  it('computes the traffic metrics in one statement over the scoped messages', async () => {
    const statements = await statementsOf(() => {
      fixtures([], 25)
      return new ContactCommunicationMetricsService(db()).read(request, contactId, now)
    })
    expect(statements).toBeLessThanOrEqual(budget('communication.metrics').statements)
  })
})

describe('W09-A1-T01 the relation and activity reads are constant in the page size', () => {
  it('reads relationships within budget', async () => {
    const statements = await expectWithinBudget(
      'relations.relationships',
      (rows) => {
        fixtures(page.relationships(rows), rows)
        return new ContactRelationshipsReadService(db()).read(request, contactId, { limit: 30 })
      },
      30
    )
    expect(statements).toBe(8)
  })

  it('reads email attachments within budget', async () => {
    const statements = await expectWithinBudget(
      'relations.email_documents',
      (rows) => {
        fixtures(page.emailDocuments(rows), rows)
        return new ContactEmailDocumentsReader(db()).read(request, contactId, {
          limit: 25,
        } as never)
      },
      25
    )
    expect(statements).toBe(6)
  })

  /**
   * The one contacts read whose cost grows with the data. The asset store answers one entity at a
   * time, so every initiative the contact is linked to is another round trip. The test pins the
   * slope at exactly one statement per initiative: a change that turned it into two, or that made
   * the per-source cost depend on the page, fails here.
   */
  it('pays one extra statement per linked initiative, and no more', async () => {
    const withInitiatives = async (count: number) =>
      statementsOf(() => {
        fixtures(
          [
            [
              (sql) => /from "initiative_stakeholder"/i.test(sql),
              () => Array.from({ length: count }, (_, index) => ({ id: rowId(700 + index) })),
            ],
          ],
          25
        )
        return new ContactDocumentsReadService(db()).read(request, contactId, { limit: 25 })
      })
    const none = await withInitiatives(0)
    const three = await withInitiatives(3)
    const budgeted = budget('relations.documents')
    expect(none).toBeLessThanOrEqual(budgeted.statements)
    expect(three).toBe(none + 3 * budgeted.statementsPerExtraSource)
  })

  const activityReads: Array<[string, (rows: number) => Rule[], () => Promise<unknown>]> = [
    [
      'activity.timeline',
      page.timeline,
      () => new ContactTimelineReader(db()).read(request, contactId, { limit: 25 }),
    ],
    [
      'activity.calendar',
      page.calendar,
      () =>
        new ContactCalendarReader(db()).read(request, contactId, {
          when: 'past',
          limit: 25,
        } as never),
    ],
    [
      'activity.linked_notes',
      page.linkedNotes,
      () => new ContactLinkedNotesReader(db()).read(request, contactId, { limit: 25 }),
    ],
    [
      'activity.linked_records',
      page.linkedRecords,
      () => new ContactLinkedRecordsReader(db()).read(request, contactId, { limit: 25 }),
    ],
    [
      'activity.closed_tasks',
      page.closedTasks,
      () => new ContactClosedTasksReader(db()).read(request, contactId, { limit: 25 }),
    ],
    [
      'detail.history',
      page.history,
      () => new ContactHistoryReadService(db()).read(request, contactId, { limit: 30 }),
    ],
  ]

  it.each(activityReads)('reads %s within budget at any page size', async (id, rules, read) => {
    const statements = await expectWithinBudget(
      id,
      (rows) => {
        fixtures(rules(rows), rows)
        return read()
      },
      25
    )
    expect(statements).toBeLessThanOrEqual(budget(id).statements)
  })
})

describe('W09-A1-T01 the review queue reads a page and its total', () => {
  const listUnmatched = (rows: number) => {
    fixtures(page.unmatched(rows), rows)
    return contactCandidateService.list({
      tenantId: tenant,
      actorId: alice,
      status: 'pending',
      page: 1,
      pageSize: 50,
    })
  }

  /**
   * This used to be the one measured N+1 in the contacts reads: the page in one statement, then
   * the evidence sources of every row on it, one statement each over a three-table join — 51
   * round trips for a page of 50. The sources are now read for the whole page at once, so the
   * cost no longer depends on how many rows the page has.
   */
  it('costs the same whether the page holds one candidate or fifty', async () => {
    const budgeted = budget('review.unmatched')
    expect(budgeted.statementsPerExtraSource).toBe(0)
    const one = await statementsOf(() => listUnmatched(1))
    const fifty = await statementsOf(() => listUnmatched(50))
    expect(one).toBe(budgeted.statements)
    expect(fifty).toBe(budgeted.statements)
    // An empty queue costs the page plus the separate total, and asks for no sources at all.
    const empty = await statementsOf(() => listUnmatched(0))
    expect(empty).toBe(budgeted.statements)
  })
})

describe('the budget table itself', () => {
  it('declares one entry per id, with a scenario and a measurable number', () => {
    const ids = CONTACT_READ_BUDGETS.map((entry) => entry.id)
    expect(new Set(ids).size).toBe(ids.length)
    for (const entry of CONTACT_READ_BUDGETS) {
      expect(entry.statements).toBeGreaterThan(0)
      expect(entry.statementsPerExtraSource).toBeGreaterThanOrEqual(0)
      // A number without the fixture it was measured under is not a budget.
      expect(entry.scenario.length).toBeGreaterThan(10)
      expect(entry.note.length).toBeGreaterThan(10)
      if (entry.p95Ms !== null) expect(entry.p95Ms).toBeGreaterThan(0)
    }
  })

  it('keeps every read this file measures inside the table', () => {
    // A new contacts read that nobody budgets is the failure mode this guards: add the entry,
    // measure it here, and the rig picks it up on its next run.
    const measured = [
      'list.page',
      'list.page.filtered',
      'list.facets',
      'list.selection',
      'detail.identity',
      'detail.overview',
      'communication.page',
      'communication.derived',
      'communication.connections',
      'communication.metrics',
      'relations.relationships',
      'relations.documents',
      'relations.email_documents',
      'activity.timeline',
      'activity.calendar',
      'activity.linked_notes',
      'activity.linked_records',
      'activity.closed_tasks',
      'detail.history',
      'review.unmatched',
    ]
    expect(CONTACT_READ_BUDGETS.map((entry) => entry.id).sort()).toEqual(measured.sort())
  })
})
