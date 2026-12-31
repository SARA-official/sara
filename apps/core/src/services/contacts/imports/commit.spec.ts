import {
  DummyDriver,
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
  type CompiledQuery,
} from 'kysely'
import { describe, expect, it, vi } from 'vitest'
import type { Database } from '../../../config/database'

vi.mock('../../logging/AuditLogService', () => ({ auditLogService: { logMutation: vi.fn() } }))
vi.mock('../lifecycle/service', () => ({
  ContactLifecycleService: class {
    async deletedAddresses() {
      return new Map()
    }
  },
  deletedAddressMessage: () => 'deleted',
  deletedAddressReason: () => 'contact_in_trash',
}))
vi.mock('../../KnowledgeJobService', () => ({
  getKnowledgeJobService: () => ({ enqueueEntityRefresh: vi.fn(async () => {}) }),
}))
vi.mock('../../prepared-metadata', () => ({
  preparedObjectRegistrationService: { registerCompanyById: vi.fn() },
}))
const activity = vi.hoisted(() => ({ record: vi.fn(async () => {}) }))
vi.mock('./job-activity', () => ({ recordImportActivity: activity.record }))

import { CONFIRM_ROWS_PER_CALL, ContactFileImportService, pendingRows } from './service'

const tenant = '00000000-0000-4000-8000-000000000001'
const actor = '00000000-0000-4000-8000-000000000002'
const job = '00000000-0000-4000-8000-0000000000j1'
const requestId = 'request-1'

const original = {
  'Given Name': 'Ada',
  'Family Name': 'Lovelace',
  Prefix: 'Dr.',
  'E-mail 1': 'ADA@work.test',
  'E-mail 2': 'ada@home.test',
  Mobile: '+43 660 1',
  Company: 'Analytical Engines',
  Title: 'Countess',
}
const mapping = {
  'Given Name': 'first_name',
  'Family Name': 'last_name',
  Prefix: 'title_before',
  'E-mail 1': 'email',
  'E-mail 2': 'email',
  Mobile: 'phone',
  Company: 'organization',
  Title: 'role',
}
const jobRow = {
  id: job,
  tenant_id: tenant,
  actor_id: actor,
  filename: 'people.csv',
  format: 'csv',
  content_bytes: Buffer.from(
    `${Object.keys(original).join(',')}\n${Object.values(original).join(',')}\n`
  ),
  status: 'preview',
  mapping,
  preview: [
    {
      row: 2,
      original,
      fields: {
        first_name: 'Ada',
        last_name: 'Lovelace',
        title_before: 'Dr.',
        email: 'ada@work.test',
        email_2: 'ada@home.test',
        phone: '+43 660 1',
        organization: 'Analytical Engines',
        role: 'Countess',
      },
      duplicate_warning: null,
      company_match: 'new',
    },
  ],
  row_errors: [],
  outcomes: [],
  total_count: 1,
  completed_count: 0,
  confirmed_request_id: null,
}

function fakeDb(companyExists: boolean) {
  const statements: CompiledQuery[] = []
  let confirmed = false
  // The outcomes Core writes are kept, so the job the service reads back is the one it produced.
  let outcomes: Array<Record<string, unknown>> = []
  const driver = new DummyDriver()
  driver.acquireConnection = async () =>
    ({
      executeQuery: async (query: CompiledQuery) => {
        statements.push(query)
        const text = query.sql
        if (/update public\.contact_candidate_import_job\s+set confirmed_request_id/.test(text)) {
          confirmed = true
          return { rows: [{ ...jobRow, confirmed_request_id: requestId, status: 'running' }] }
        }
        if (/update public\.contact_candidate_import_job set outcomes/.test(text)) {
          outcomes = JSON.parse(String(query.parameters[0]))
          return { rows: [] }
        }
        if (/update public\.contact_candidate_import_job set\s+status = case/.test(text))
          return { rows: [{ status: 'partial' }] }
        if (/select \* from public\.contact_candidate_import_job/.test(text))
          return {
            rows: [
              confirmed
                ? { ...jobRow, confirmed_request_id: requestId, status: 'running', outcomes }
                : jobRow,
            ],
          }
        if (/^insert into "contact" /.test(text)) return { rows: [{ id: 'contact-1' }] }
        if (/select id from public\.contact_point/.test(text)) return { rows: [{ id: 'point-1' }] }
        if (/insert into public\.contact_channel_link/.test(text))
          return { rows: [{ id: 'link-1' }] }
        if (/select id from public\.company/.test(text))
          return { rows: companyExists ? [{ id: 'company-old' }] : [] }
        if (/^insert into "company" /.test(text)) return { rows: [{ id: 'company-new' }] }
        return { rows: [] }
      },
      // eslint-disable-next-line require-yield
      streamQuery: async function* () {
        throw new Error('not used')
      },
    }) as never
  const db = new Kysely<Database>({
    dialect: {
      createAdapter: () => new PostgresAdapter(),
      createDriver: () => driver,
      createIntrospector: (kysely) => new PostgresIntrospector(kysely),
      createQueryCompiler: () => new PostgresQueryCompiler(),
    },
  })
  const matching = (pattern: RegExp) => statements.filter((query) => pattern.test(query.sql))
  return { db, matching }
}

function valueOf(query: CompiledQuery, column: string): unknown {
  const columns = query.sql.match(/\(([^)]*)\) values/)![1]!.split(', ')
  return query.parameters[columns.indexOf(`"${column}"`)]
}

describe('committing a file import', () => {
  it('creates the contact with every mapped field, every channel, and its company', async () => {
    const { db, matching } = fakeDb(false)
    await new ContactFileImportService(db).confirm(tenant, actor, job, requestId)

    const [contact] = matching(/^insert into "contact" /)
    expect(valueOf(contact!, 'title_before')).toBe('Dr.')
    const rawContacts = valueOf(contact!, 'contacts')
    const contacts = typeof rawContacts === 'string' ? JSON.parse(rawContacts) : rawContacts
    expect(contacts).toMatchObject({
      email: 'ada@work.test',
      emails: [{ value: 'ada@home.test', label: null }],
      phone: '+43 660 1',
      organization: 'Analytical Engines',
      role: 'Countess',
    })

    // One canonical link per value; only the first of each kind is primary.
    const links = matching(/insert into public\.contact_channel_link/)
    expect(
      links.map((query) => [query.parameters[3], query.parameters[4], query.parameters[5]])
    ).toEqual([
      ['email', 'ada@work.test', true],
      ['email', 'ada@home.test', false],
      ['phone', '+43 660 1', true],
    ])

    // Every value is observed with the file column it came from.
    const observations = matching(/insert into public\.contact_field_observation/i)
    const observed = observations.map((query) => [query.parameters[5], query.parameters.at(-2)])
    expect(observed).toEqual(
      expect.arrayContaining([
        ['contacts.email', 'E-mail 1'],
        ['contacts.emails[0]', 'E-mail 2'],
        ['contacts.phone', 'Mobile'],
        ['title_before', 'Prefix'],
        ['contacts.organization', 'Company'],
        ['contacts.role', 'Title'],
      ])
    )

    // The company did not exist: it is created and linked as the primary employer.
    expect(matching(/^insert into "company" /)).toHaveLength(1)
    const [employment] = matching(/^insert into "contact_company" /)
    expect(valueOf(employment!, 'company_id')).toBe('company-new')
    expect(valueOf(employment!, 'role_title')).toBe('Countess')
    expect(valueOf(employment!, 'is_primary')).toBe(true)
  })

  it('links an existing company of that name instead of creating a second one', async () => {
    const { db, matching } = fakeDb(true)
    await new ContactFileImportService(db).confirm(tenant, actor, job, requestId)
    expect(matching(/^insert into "company" /)).toHaveLength(0)
    const [employment] = matching(/^insert into "contact_company" /)
    expect(valueOf(employment!, 'company_id')).toBe('company-old')
  })
})

describe('what the import reports about itself', () => {
  it('counts the companies it will create and the outcome it recorded', async () => {
    const { db } = fakeDb(false)
    const result = await new ContactFileImportService(db).confirm(tenant, actor, job, requestId)
    expect(result.importable).toBe(1)
    expect(result.companies).toEqual({ plan_new: 1, plan_existing: 0, created: 1, linked: 0 })
    expect(result.succeeded).toBe(1)
    expect(result.skipped).toBe(0)
    expect(result.filename).toBe('people.csv')
  })

  it('tells the shell activity registry that it started and how it ended', async () => {
    activity.record.mockClear()
    const { db } = fakeDb(true)
    await new ContactFileImportService(db).confirm(tenant, actor, job, requestId)
    expect(activity.record).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({ jobId: job, filename: 'people.csv', phase: 'running', total: 1 })
    )
    expect(activity.record).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        phase: 'finished',
        counts: { succeeded: 1, skipped: 0, failed: 0, companies_created: 0 },
      })
    )
  })
})

describe('how much one confirm call commits', () => {
  it('takes the rows that have no outcome yet, bounded, in file order', () => {
    const preview = [1, 2, 3, 4, 5].map((row) => ({ row }))
    expect(pendingRows(preview, [], 2)).toEqual([{ row: 1 }, { row: 2 }])
    // A second call continues where the first stopped: what is committed is never redone.
    expect(pendingRows(preview, [{ row: 1 }, { row: 2 }], 2)).toEqual([{ row: 3 }, { row: 4 }])
    expect(pendingRows(preview, [{ row: 1 }, { row: 2 }, { row: 3 }, { row: 4 }], 2)).toEqual([
      { row: 5 },
    ])
    expect(pendingRows(preview, preview, 2)).toEqual([])
  })

  it('never stalls on a limit of zero and keeps the default bounded', () => {
    const preview = [1, 2].map((row) => ({ row }))
    expect(pendingRows(preview, [], 0)).toEqual([{ row: 1 }])
    expect(CONFIRM_ROWS_PER_CALL).toBeGreaterThan(0)
    expect(pendingRows(preview, [])).toEqual(preview)
  })
})
