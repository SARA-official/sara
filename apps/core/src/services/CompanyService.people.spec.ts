import {
  DummyDriver,
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
  type CompiledQuery,
} from 'kysely'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Database } from '../config/database'
import { resetEmploymentSchemaCache } from './contacts/relations/employmentSchema'
import { ConflictError } from '../utils/errors'

const state = vi.hoisted(() => ({
  db: null as unknown,
  split: false,
  existing: [] as Array<{ id: string; is_current: boolean }>,
  missingContact: false,
  domainCandidates: [] as Array<{ id: string; contacts: { email: string } }>,
  currentLinks: [] as string[],
  demoted: [] as string[],
  removed: true,
  before: {
    id: 'row',
    contact_id: '',
    role_title: null as string | null,
    department: null as string | null,
    is_primary: false,
    is_company_primary_contact: false,
  },
}))

vi.mock('../config/database', () => ({ getDatabase: () => state.db }))
vi.mock('./logging/AuditLogService', () => ({ auditLogService: { logMutation: vi.fn() } }))
vi.mock('./KnowledgeJobService', () => ({
  getKnowledgeJobService: () => ({ enqueueEntityRefresh: vi.fn(async () => {}) }),
}))
vi.mock('./prepared-metadata', () => ({ preparedObjectRegistrationService: {} }))

import { CompanyService } from './CompanyService'
import { companyProfileService } from './CompanyProfileService'

const tenant = '00000000-0000-4000-8000-000000000001'
const company = '00000000-0000-4000-8000-0000000000c1'
const person = '00000000-0000-4000-8000-0000000000a1'

function fakeDb(readRows?: (query: CompiledQuery) => object[] | undefined) {
  const statements: CompiledQuery[] = []
  const driver = new DummyDriver()
  const events: string[] = []
  driver.beginTransaction = async () => {
    events.push('begin')
  }
  driver.commitTransaction = async () => {
    events.push('commit')
  }
  driver.rollbackTransaction = async () => {
    events.push('rollback')
  }
  driver.acquireConnection = async () =>
    ({
      executeQuery: async (query: CompiledQuery) => {
        statements.push(query)
        events.push(query.sql)
        const rows = readRows?.(query)
        if (rows !== undefined) return { rows }
        if (/from "company"/.test(query.sql))
          return { rows: [{ id: company, name: 'Fictional company', website: 'example.test' }] }
        if (/^select "id", "contacts" from "contact"/.test(query.sql))
          return { rows: state.domainCandidates }
        if (/^select "contact_id" from "contact_company"/.test(query.sql))
          return {
            rows: [...new Set([...state.demoted, ...state.currentLinks])].map((contact_id) => ({
              contact_id,
            })),
          }
        if (/from "contact"/.test(query.sql))
          return {
            rows: state.missingContact ? [] : [{ id: query.parameters[1], deleted_at: null }],
          }
        if (/^select \* from "contact_company"/.test(query.sql)) return { rows: [state.before] }
        if (/person_company_current_once_idx/.test(query.sql))
          return { rows: [{ ready: state.split }] }
        if (/^select "id", "is_current" from "contact_company"/.test(query.sql))
          return { rows: state.existing }
        if (/^insert into "contact_company"/.test(query.sql)) return { rows: [{ id: 'new' }] }
        if (/^update "contact_company"/.test(query.sql)) {
          if (query.sql.includes('returning "contact_id"'))
            return {
              rows: query.sql.includes('is_current" = $1')
                ? state.removed
                  ? [{ contact_id: person }]
                  : []
                : state.demoted.map((contact_id) => ({ contact_id })),
            }
          return { rows: [{ ...state.before, id: 'row' }] }
        }
        return { rows: [] }
      },
      // eslint-disable-next-line require-yield
      streamQuery: async function* () {
        throw new Error('not used')
      },
    }) as never
  state.db = new Kysely<Database>({
    dialect: {
      createAdapter: () => new PostgresAdapter(),
      createDriver: () => driver,
      createIntrospector: (kysely) => new PostgresIntrospector(kysely),
      createQueryCompiler: () => new PostgresQueryCompiler(),
    },
  })
  const matching = (pattern: RegExp) => statements.filter((query) => pattern.test(query.sql))
  return { statements, matching, events }
}

const service = new CompanyService()

describe('company details snapshot', () => {
  const emptyProfile = { addresses: [], phones: [], logo_asset_id: null, logo_asset: null }

  afterEach(() => vi.restoreAllMocks())

  it('reads company and both relations once and preserves the standalone response values', async () => {
    const companyRow = { id: company, tenant_id: tenant }
    const startedAt = new Date(2026, 10, 5)
    const projectTime = new Date('2026-11-08T12:34:56.123Z')
    const peopleRow = {
      contact_id: person,
      contact_company_id: person,
      tenant_id: tenant,
      first_name: 'Test',
      last_name: 'Contact',
      contacts: { email: 'person@example.test', role: 'Billing' },
      linkedin_url: null,
      role_title: null,
      department: null,
      is_primary: true,
      is_current: true,
      is_company_primary_contact: false,
      started_at: startedAt,
    }
    const projectRow = {
      id: '00000000-0000-4000-8000-0000000000b1',
      company_id: company,
      metadata: { retained: true },
      created_at: projectTime,
      updated_at: projectTime,
    }
    const db = fakeDb(({ sql }) => {
      if (sql.includes('"snapshot_people"')) {
        return [
          {
            ...companyRow,
            snapshot_people: [{ ...peopleRow, started_at: '2026-11-05' }],
            snapshot_projects: [
              {
                ...projectRow,
                created_at: '2026-11-08T12:34:56.123456+00:00',
                updated_at: '2026-11-08T13:34:56.123456+01:00',
              },
            ],
          },
        ]
      }
      if (sql.includes('from "contact_company"')) return [peopleRow]
      if (sql.includes('from "project"')) return [projectRow]
      return [companyRow]
    })
    const canonical = vi.spyOn(service, 'getCanonicalPlan').mockResolvedValue(null)
    vi.spyOn(companyProfileService, 'get').mockResolvedValue(emptyProfile)

    const details = await service.getDetails(company, tenant)
    expect(db.statements).toHaveLength(1)
    const [snapshot] = db.statements
    expect(snapshot!.parameters).toEqual([true, company, tenant])
    expect(snapshot!.sql).toContain('"contact_company"."company_id" = "company"."id"')
    expect(snapshot!.sql).toContain('"contact_company"."tenant_id" = "company"."tenant_id"')
    expect(snapshot!.sql).toContain('"project"."company_id" = "company"."id"')
    expect(snapshot!.sql).toContain('"project"."tenant_id" = "company"."tenant_id"')
    expect(snapshot!.sql).toContain('"deleted_at" is null')
    expect(canonical).toHaveBeenCalledWith(company, tenant, [projectRow])
    expect(details.company).toEqual(companyRow)
    expect(details.people[0]).toMatchObject({
      started_at: startedAt,
      is_primary: false,
      role_title: 'Billing',
      contact_company_id: person,
    })
    await expect(service.getPeople(company, tenant)).resolves.toEqual(details.people)
    await expect(service.getProjects(company, tenant)).resolves.toEqual(details.projects)
  })

  it('returns empty relations for an admitted company and stops after one read when absent', async () => {
    const canonical = vi.spyOn(service, 'getCanonicalPlan').mockResolvedValue(null)
    const profile = vi.spyOn(companyProfileService, 'get').mockResolvedValue(emptyProfile)
    fakeDb(() => [{ id: company, snapshot_people: [], snapshot_projects: [] }])
    await expect(service.getDetails(company, tenant)).resolves.toMatchObject({
      people: [],
      projects: [],
      analytics: { total_people: 0, total_projects: 0 },
    })
    canonical.mockClear()
    profile.mockClear()

    const db = fakeDb(() => [])
    await expect(service.getDetails(company, tenant)).rejects.toThrow('Company not found')
    expect(db.statements).toHaveLength(1)
    expect(canonical).not.toHaveBeenCalled()
    expect(profile).not.toHaveBeenCalled()
    await expect(service.getPeople(company, tenant)).rejects.toThrow('Company not found')
    await expect(service.getProjects(company, tenant)).rejects.toThrow('Company not found')
    expect(db.statements).toHaveLength(3)
  })
})

describe('company people: primary contact and employment history', () => {
  beforeEach(() => {
    resetEmploymentSchemaCache()
    state.split = false
    state.existing = []
    state.missingContact = false
    state.domainCandidates = []
    state.currentLinks = []
    state.demoted = []
    state.removed = true
    state.before = {
      id: 'row',
      contact_id: person,
      role_title: null,
      department: null,
      is_primary: false,
      is_company_primary_contact: false,
    }
  })

  it('before the split keeps the shared flag, cleared among current rows only', async () => {
    const db = fakeDb()
    await service.addContact(company, person, { tenant_id: tenant, is_primary: true })
    const [clear] = db.matching(/^update "contact_company"/)
    expect(clear!.sql).toMatch(/set "is_primary" = \$1/)
    expect(clear!.sql).toMatch(/"is_current" = \$/)
    const [insert] = db.matching(/^insert into "contact_company"/)
    expect(insert!.sql).not.toMatch(/is_company_primary_contact/)
    expect(insert!.parameters).toContain(true)
  })

  it('after the split sets the company primary contact and never a primary employer', async () => {
    state.split = true
    const db = fakeDb()
    await service.addContact(company, person, { tenant_id: tenant, is_primary: true })
    const [clear] = db.matching(/^update "contact_company"/)
    expect(clear!.sql).toMatch(/set "is_company_primary_contact" = \$1/)
    expect(clear!.sql).not.toMatch(/"is_primary"/)
    const [insert] = db.matching(/^insert into "contact_company"/)
    expect(insert!.sql).toMatch(/"is_primary", "is_company_primary_contact"/)
    const columns = insert!.sql.match(/\(([^)]*)\) values/)![1]!.split(', ')
    const value = (column: string) => insert!.parameters[columns.indexOf(`"${column}"`)]
    expect(value('is_primary')).toBe(false)
    expect(value('is_company_primary_contact')).toBe(true)
  })

  it('refuses a second current link, and a re-join only until history exists', async () => {
    state.existing = [{ id: 'current', is_current: true }]
    fakeDb()
    await expect(service.addContact(company, person, { tenant_id: tenant })).rejects.toBeInstanceOf(
      ConflictError
    )

    state.existing = [{ id: 'ended', is_current: false }]
    resetEmploymentSchemaCache()
    fakeDb()
    await expect(service.addContact(company, person, { tenant_id: tenant })).rejects.toThrow(
      /employment history/
    )

    state.split = true
    resetEmploymentSchemaCache()
    const db = fakeDb()
    await service.addContact(company, person, { tenant_id: tenant })
    expect(db.matching(/^insert into "contact_company"/)).toHaveLength(1)
  })

  it('ends only the current employment and clears every primary on it', async () => {
    state.split = true
    const db = fakeDb()
    await service.removeContact(company, person, tenant)
    const [end] = db.matching(/^update "contact_company"/)
    expect(end!.sql).toMatch(/"is_primary" = \$\d+, "is_company_primary_contact" = \$\d+/)
    expect(end!.sql).toMatch(/"is_current" = \$\d+ returning "contact_id"$/)
  })

  it('edits the current row, and "primary" means the company contact after the split', async () => {
    state.split = true
    const db = fakeDb()
    await service.updateContactAssociation(company, person, tenant, { is_primary: true })
    const updates = db.matching(/^update "contact_company"/)
    expect(updates).toHaveLength(2)
    expect(updates[1]!.sql).toMatch(/set "is_company_primary_contact" = \$1/)
    expect(updates[1]!.sql).toMatch(/"id" = \$\d+ and "tenant_id" = \$\d+ returning \*/)
  })
  it('atomically touches a newly affiliated contact once without clearing another primary', async () => {
    const db = fakeDb()
    await service.addContact(company, person, { tenant_id: tenant })
    expect(db.matching(/^update "contact_company"/)).toHaveLength(0)
    const touches = db.matching(/UPDATE public.contact SET updated_at/)
    expect(touches).toHaveLength(1)
    expect(touches[0]!.parameters).toEqual([tenant, person])
    expect(db.events).toContain('begin')
    expect(db.events.at(-1)).toBe('commit')
    expect(db.events.indexOf(touches[0]!.sql)).toBeGreaterThan(
      db.events.findIndex((sql) => sql.startsWith('insert into'))
    )
  })
  it('touches each effectively demoted parent once on explicit company-primary contact changes', async () => {
    state.split = true
    state.demoted = ['00000000-0000-4000-8000-0000000000a2']
    const db = fakeDb()
    await service.updateContactAssociation(company, person, tenant, { is_primary: true })
    expect(db.matching(/UPDATE public.contact SET updated_at/).map((q) => q.parameters[1])).toEqual(
      [person, ...state.demoted]
    )
    expect(db.matching(/^update "contact_company"/)[0]!.sql).toContain(
      '"is_company_primary_contact" ='
    )
  })
  it('does not touch contact versions for an unchanged edit or repeated removal', async () => {
    state.split = true
    state.before.is_company_primary_contact = true
    state.removed = false
    const db = fakeDb()
    await service.updateContactAssociation(company, person, tenant, { is_primary: true })
    await service.removeContact(company, person, tenant)
    expect(db.matching(/UPDATE public.contact SET updated_at/)).toHaveLength(0)
  })
  it('rejects a missing/foreign/deleted target before inserting and rolls back', async () => {
    state.missingContact = true
    const db = fakeDb()
    await expect(service.addContact(company, person, { tenant_id: tenant })).rejects.toThrow(
      'Contact not found'
    )
    expect(db.matching(/^insert into/)).toHaveLength(0)
    expect(db.events.at(-1)).toBe('rollback')
    expect(db.matching(/from "contact"/)[0]!.parameters).toEqual([tenant, person])
  })

  it('accepts uppercase UUID input and canonicalizes the lock identity', async () => {
    const db = fakeDb()
    await service.addContact(company, person.toUpperCase(), { tenant_id: tenant })
    expect(db.matching(/UPDATE public.contact SET updated_at/)[0]!.parameters).toEqual([
      tenant,
      person,
    ])
  })
  it('domain additions touch only newly linked active tenant contacts and replay is a no-op', async () => {
    state.domainCandidates = [{ id: person, contacts: { email: 'person@example.test' } }]
    const db = fakeDb()
    expect((await service.addContactsByDomain(company, tenant)).created_links).toBe(1)
    expect(db.matching(/UPDATE public.contact SET updated_at/)).toHaveLength(1)
    state.currentLinks = [person]
    expect((await service.addContactsByDomain(company, tenant)).created_links).toBe(0)
    expect(db.matching(/UPDATE public.contact SET updated_at/)).toHaveLength(1)
    state.currentLinks = []
    state.missingContact = true
    expect((await service.addContactsByDomain(company, tenant)).created_links).toBe(0)
    expect(db.matching(/UPDATE public.contact SET updated_at/)).toHaveLength(1)
  })
})
