import {
  DummyDriver,
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
  type CompiledQuery,
} from 'kysely'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { Database } from '../../../config/database'

const state = vi.hoisted(() => ({
  db: null as unknown,
  companies: [] as Record<string, any>[],
  references: [] as Record<string, any>[],
  assets: new Set<string>(),
  setting: null as boolean | { enabled?: boolean } | null,
  transactionSetting: undefined as boolean | undefined,
  role: 'user' as string | null,
  deletedAddress: false,
  emailSuppressed: false,
  sourceAllowed: true,
  sourceReason: undefined as string | undefined,
  sourceCheck: vi.fn(
    async (): Promise<{ allowed: boolean; reason?: string }> => ({
      allowed: state.sourceAllowed,
      reason: state.sourceReason,
    })
  ),
  statements: [] as CompiledQuery[],
  audit: vi.fn(async () => {}),
  prepare: vi.fn(async () => ({ noteId: '00000000-0000-4000-8000-000000000099' })),
  createNote: vi.fn(async () => ({ id: '00000000-0000-4000-8000-000000000099' })),
  afterNote: vi.fn(async () => {}),
  cleanup: vi.fn(async () => {}),
  getRefresh: vi.fn(),
  refresh: vi.fn(async () => {}),
  register: vi.fn(async (tenantId: string, id: string) => {
    state.references.push({
      tenant_id: tenantId,
      object_type: 'company',
      object_id: id,
      no_ai_usage: false,
      deleted_at: null,
    })
  }),
}))
vi.mock('../../../config/database', () => ({
  getDatabase: () =>
    new Proxy(
      {},
      {
        get: (_target, property) => {
          const db = state.db as Record<PropertyKey, any>
          return typeof db[property] === 'function' ? db[property].bind(db) : db[property]
        },
      }
    ),
}))
vi.mock('../../contacts/auto-create/AutoContactSourcePolicy', () => ({
  checkAutoContactExternalSource: state.sourceCheck,
}))
vi.mock('../../TenantSettingsService', () => ({
  tenantSettingsService: { getSetting: async () => state.setting },
  TenantSettingsService: class { async getSetting() { return state.transactionSetting ?? state.setting } },
}))
vi.mock('../../TenantAccessService', () => ({
  TenantAccessService: class {
    async listMemberships() {
      return state.role ? [{ tenant_id: tenant, role: state.role }] : []
    }
  },
}))
vi.mock('../../contacts/identity/access', () => ({
  canWriteContacts: ({ tenantRole }: { tenantRole: string }) =>
    ['admin', 'user'].includes(tenantRole),
}))
vi.mock('../../contacts/lifecycle/service', () => ({
  ContactLifecycleService: class {
    async deletedAddresses(_tenant: string, emails: string[]) {
      return state.deletedAddress ? new Map([[emails[0], {}]]) : new Map()
    }
  },
}))
vi.mock('../../logging/AuditLogService', () => ({ auditLogService: { logMutation: state.audit } }))
vi.mock('../../KnowledgeJobService', () => ({ getKnowledgeJobService: state.getRefresh }))
vi.mock('../../prepared-metadata', () => ({
  preparedObjectRegistrationService: { registerCompanyById: state.register },
}))
vi.mock('../../contacts/relations/employmentSchema', () => ({ employmentHistoryReady: vi.fn() }))
vi.mock('../../contacts/relations/ContactRelationWriteService', () => ({
  touchContactsForCompanyLinkChanges: vi.fn(),
}))
vi.mock('../../CompanyProfileService', () => ({ companyProfileService: {} }))
vi.mock('../../NoteService', () => ({
  noteService: {
    prepareCreate: state.prepare,
    createWithinTransaction: state.createNote,
    afterCreateCommitted: state.afterNote,
    cleanupFailedCreate: state.cleanup,
  },
}))

import { companyService } from '../../CompanyService'

import {
  createAutomaticCompany,
  normalizeAutomaticCompanyWebsite,
  type AutomaticCompanyInput,
} from './AutoCompanyCreator'

const tenant = '00000000-0000-4000-8000-000000000001'
const user = '00000000-0000-4000-8000-000000000002'
const id = '00000000-0000-4000-8000-000000000003'
const input = (changes: Partial<AutomaticCompanyInput> = {}): AutomaticCompanyInput => ({
  tenantId: tenant,
  userId: user,
  agentId: null,
  source: {
    kind: 'research',
    id: 'result-1',
    runId: 'run-1',
    sourceUrl: 'https://example.test/about',
    sourceRef: 'asset:source-1',
  },
  name: 'Example Company',
  website: 'https://example.test',
  ...changes,
})
function seed(changes: Record<string, unknown> = {}) {
  const company = {
    id,
    tenant_id: tenant,
    name: 'User name',
    website: 'https://example.test/',
    industry: null,
    size: 'User size',
    contacts: {},
    metadata: { source: 'manual' },
    is_active: true,
    deleted_at: null,
    created_at: new Date(),
    updated_at: new Date(),
    master_plan_note_id: 'note-existing',
    ...changes,
  }
  state.companies.push(company)
  state.references.push({
    tenant_id: tenant,
    object_type: 'company',
    object_id: id,
    no_ai_usage: false,
    deleted_at: null,
  })
  return company
}
function inserted(query: CompiledQuery) {
  const columns = query.sql
    .match(/\(([^)]+)\) values/)![1]!
    .split(', ')
    .map((column) => column.replaceAll('"', ''))
  return Object.fromEntries(columns.map((column, index) => [column, query.parameters[index]]))
}
function fakeDb() {
  const driver = new DummyDriver()
  driver.acquireConnection = async () =>
    ({
      executeQuery: async (query: CompiledQuery) => {
        state.statements.push(query)
        const statement = query.sql
        if (statement.startsWith('insert into "company"')) {
          const company = { is_active: true, ...inserted(query), deleted_at: null }
          state.companies.push(company)
          return { rows: [company] }
        }
        if (statement.startsWith('update "company"')) {
          const index = state.companies.findIndex(
            (company) =>
              company.id === query.parameters.at(-2) || company.id === query.parameters.at(-1)
          )
          const changes = Object.fromEntries(
            [...statement.matchAll(/"(\w+)" = \$(\d+)/g)]
              .filter((match) => statement.indexOf(match[0]) < statement.indexOf(' where '))
              .map((match) => [match[1], query.parameters[Number(match[2]) - 1]])
          )
          const company = { ...state.companies[index], ...changes }
          state.companies[index] = company
          return { rows: [company] }
        }
        if (statement.includes('from "company"')) {
          return {
            rows: state.companies.filter(
              (company) =>
                company.tenant_id === query.parameters[0] &&
                company.name === query.parameters[1] &&
                !company.deleted_at
            ),
          }
        }
        if (statement.includes('SELECT * FROM public.company')) {
          if (statement.includes("contacts->>'email'"))
            return {
              rows: state.companies
                .filter(
                  (company) =>
                    company.tenant_id === query.parameters[0] &&
                    company.contacts?.email === query.parameters[1]
                )
                .slice(0, 1),
            }
          const hosts = query.parameters[1] as string[]
          return {
            rows: state.companies.filter(
              (company) =>
                company.tenant_id === query.parameters[0] &&
                hosts.includes(new URL(normalizeAutomaticCompanyWebsite(company.website)!).host)
            ),
          }
        }
        if (statement.includes('from "object_ref"')) {
          const blockedOnly = statement.includes('"no_ai_usage"')
          return {
            rows: state.references.filter(
              (reference) =>
                reference.tenant_id === query.parameters[0] &&
                reference.object_type === query.parameters[1] &&
                reference.object_id === query.parameters[2] &&
                (blockedOnly
                  ? reference.deleted_at || reference.no_ai_usage || ['restricted', 'audit_only'].includes(reference.visibility_scope)
                  : !reference.deleted_at)
            ),
          }
        }
        if (statement.includes('from "assets"'))
          return {
            rows: state.assets.has(String(query.parameters[1]))
              ? [{ id: query.parameters[1] }]
              : [],
          }
        if (statement.includes('AS blocked')) return { rows: [{ blocked: state.emailSuppressed }] }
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
      createIntrospector: (db) => new PostgresIntrospector(db),
      createQueryCompiler: () => new PostgresQueryCompiler(),
    },
  })
}

beforeEach(() => {
  vi.clearAllMocks()
  state.companies = []
  state.references = []
  state.assets.clear()
  state.setting = null
  state.transactionSetting = undefined
  state.role = 'user'
  state.deletedAddress = false
  state.emailSuppressed = false
  state.statements = []
  state.sourceAllowed = true
  state.sourceReason = undefined
  state.getRefresh.mockReturnValue({ enqueueEntityRefresh: state.refresh })
  fakeDb()
})

describe('automatic company creation through the canonical company service', () => {
  it('rechecks OFF at canonical transaction admission after an initial ON read', async () => {
    state.setting = { enabled: true }
    state.transactionSetting = false
    const result = await createAutomaticCompany(input())
    expect(result.status).toBe('disabled')
    expect(state.companies).toHaveLength(0)
    expect(state.audit).not.toHaveBeenCalled()
    expect(state.statements.some(query => query.sql.includes('pg_advisory_xact_lock_shared'))).toBe(true)
  })

  it('creates an inactive company with a governed empty master plan and source provenance, without AI/full enrichment', async () => {
    const result = await createAutomaticCompany(
      input({ industry: 'Research', contacts: { email: 'Info@Example.test' } })
    )
    expect(result).toMatchObject({ status: 'created', isActive: false })
    expect(state.companies[0]).toMatchObject({
      is_active: false,
      master_plan_note_id: '00000000-0000-4000-8000-000000000099',
      metadata: {
        source: 'research',
        created_by_agent_id: null,
        automatic_fields: { industry: { value: 'Research' } },
      },
    })
    expect(state.sourceCheck).toHaveBeenCalledWith(expect.anything(), {
      tenantId: tenant,
      userId: user,
      source: input().source,
    })
    expect(state.prepare).toHaveBeenCalledWith(
      expect.objectContaining({ initialMarkdown: '', ownerId: user }),
      expect.anything()
    )
    expect(state.createNote).toHaveBeenCalledTimes(1)
    expect(state.afterNote).not.toHaveBeenCalled()
    expect(state.getRefresh).not.toHaveBeenCalled()
    expect(state.register).toHaveBeenCalledWith(tenant, result.companyId, {
      fullEnrichmentEligible: false,
    })
    expect(state.audit).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ tenantId: tenant }),
      expect.objectContaining({ action: 'create' })
    )
    const insertion = state.statements.findIndex((query) =>
      query.sql.startsWith('insert into "company"')
    )
    expect(
      state.statements
        .slice(0, insertion)
        .some((query) => query.sql.includes('pg_advisory_xact_lock'))
    ).toBe(true)
  })

  it('preserves the manual create master-plan and postcommit registration signatures', async () => {
    const company = await companyService.create(
      { tenant_id: tenant, name: 'Manual company', website: 'https://manual.test' },
      { traceId: 'manual', actorType: 'user', actorId: user, source: 'api' }
    )
    expect(company.is_active).toBe(true)
    expect(state.sourceCheck).not.toHaveBeenCalled()
    expect(state.afterNote).toHaveBeenCalledWith(tenant, '00000000-0000-4000-8000-000000000099')
    expect(state.getRefresh).toHaveBeenCalledTimes(1)
    expect(state.register).toHaveBeenCalledWith(tenant, company.id)
  })

  it('matches normalized exact URLs across research runs, fills empties and preserves user fields/activity/enrichment policy', async () => {
    seed({ website: 'HTTPS://EXAMPLE.TEST:443', contacts: { phone: 'USER' } })
    const result = await createAutomaticCompany(
      input({
        industry: 'Research',
        size: 'AUTO',
        contacts: { phone: 'AUTO' },
        source: { ...input().source, runId: 'run-2' },
      })
    )
    expect(result).toMatchObject({ status: 'matched', companyId: id, isActive: true })
    expect(state.companies).toHaveLength(1)
    expect(state.companies[0]).toMatchObject({
      name: 'User name',
      website: 'HTTPS://EXAMPLE.TEST:443',
      industry: 'Research',
      size: 'User size',
      contacts: { phone: 'USER' },
      metadata: { source: 'manual' },
    })
    expect(state.prepare).not.toHaveBeenCalled()
    expect(state.register).not.toHaveBeenCalled()
    await createAutomaticCompany(input({ source: { ...input().source, runId: 'run-3' } }))
    expect(state.companies).toHaveLength(1)
    expect(state.companies[0]!.metadata.automatic_sources).toHaveLength(2)
  })

  it('fills a sourced address into an empty address list and keeps private admission quotes out of CRM metadata', async () => {
    seed({ website: 'https://example.test', contacts: { addresses: [] } })
    const source = { ...input().source, kind: 'document' as const,
      evidenceQuote: 'PRIVATE ADMISSION QUOTE', sourceHash: 'a'.repeat(64) }
    const result = await createAutomaticCompany(input({ source, contacts: { addresses: ['TEST 1.78 street'] } }))
    expect(result.status).toBe('matched')
    expect(state.companies[0]!.contacts.addresses).toEqual(['TEST 1.78 street'])
    expect(JSON.stringify(state.companies)).not.toContain(source.evidenceQuote)
    expect(state.sourceCheck).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ source }))
  })

  it('uses an exact email match before website identity', async () => {
    seed({ website: 'https://old.test/', contacts: { email: 'info@example.test' } })
    expect(
      await createAutomaticCompany(input({ contacts: { email: 'INFO@example.test' } }))
    ).toMatchObject({ status: 'matched', companyId: id })
    expect(state.companies[0]!.website).toBe('https://old.test/')
  })

  it('never reuses a same-name company on another URL, while preserving the manual name conflict', async () => {
    seed({ name: 'Example Company', website: 'https://different.test/' })
    expect(await createAutomaticCompany(input())).toMatchObject({
      status: 'suppressed',
      reason: 'company_name_exists',
    })
    expect(state.companies).toHaveLength(1)
    expect(state.prepare).not.toHaveBeenCalled()
  })

  it('keeps complete path/query case in URL identity', async () => {
    seed({ website: 'https://example.test/Case?person=A' })
    expect(
      await createAutomaticCompany(input({ website: 'https://example.test/case?person=A' }))
    ).toMatchObject({ status: 'created' })
    expect(state.companies).toHaveLength(2)
    expect(normalizeAutomaticCompanyWebsite('ftp://example.test')).toBeNull()
  })

  it.each([false, { enabled: false }])('honors disabled automation (%j)', async (setting) => {
    state.setting = setting
    expect(await createAutomaticCompany(input())).toEqual({ status: 'disabled', companyId: null })
    expect(state.companies).toHaveLength(0)
  })

  it.each(['viewer', 'platform_admin', null])(
    'requires a current writer membership (%s)',
    async (role) => {
      state.role = role
      expect(await createAutomaticCompany(input())).toMatchObject({
        status: 'suppressed',
        reason: 'writer_forbidden',
      })
      expect(state.companies).toHaveLength(0)
    }
  )

  it('respects deleted and no-AI company matches', async () => {
    const company = seed({ deleted_at: new Date() })
    expect(await createAutomaticCompany(input())).toMatchObject({
      status: 'suppressed',
      reason: 'company_in_trash',
    })
    company.deleted_at = null
    state.references[0]!.no_ai_usage = true
    expect(await createAutomaticCompany(input())).toMatchObject({
      status: 'suppressed',
      reason: 'company_source_blocked',
    })
    state.references[0]!.no_ai_usage = false
    for (const visibility of ['restricted', 'audit_only']) {
      state.references[0]!.visibility_scope = visibility
      expect(await createAutomaticCompany(input())).toMatchObject({ status: 'suppressed', reason: 'company_source_blocked' })
    }
    expect(state.audit).not.toHaveBeenCalled()
  })

  it('enforces the shared source policy inside the write transaction and deleted-address suppression', async () => {
    const source = {
      kind: 'document' as const,
      id: 'finding-1',
      runId: 'run-1',
      assetId: 'asset-1',
      sourceRef: 'asset:asset-1',
    }
    state.sourceAllowed = false
    state.sourceReason = 'source_blocked'
    expect(await createAutomaticCompany(input({ source }))).toMatchObject({
      status: 'suppressed',
      reason: 'source_blocked',
    })
    expect(state.sourceCheck).toHaveBeenCalledWith(expect.anything(), {
      tenantId: tenant,
      userId: user,
      source,
    })
    expect(state.statements.some((query) => query.sql.startsWith('insert into "company"'))).toBe(
      false
    )
    state.sourceAllowed = true
    state.deletedAddress = true
    expect(
      await createAutomaticCompany(input({ contacts: { email: 'deleted@example.test' } }))
    ).toMatchObject({ status: 'suppressed', reason: 'address_suppressed' })
    expect(state.companies).toHaveLength(0)
  })
})
