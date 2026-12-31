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
  role: 'user' as string | null,
  lockedRole: 'user' as string | null,
  readable: true,
  nativeReadable: true,
  currentUnit: true,
  currentTarget: true,
  linkExists: false,
  existing: [] as Array<{ object_type: string; object_id: string }>,
  subjectType: 'chat_thread',
  subjectId: 'thread-1',
  resolvedType: null as string | null,
  resolvedId: null as string | null,
  statements: [] as CompiledQuery[],
  read: vi.fn(),
  contact: vi.fn(),
  company: vi.fn(),
}))
vi.mock('../../../config/database', () => ({ getDatabase: () => state.db }))
vi.mock('../../atomic-units/AtomicUnitStore', () => ({
  TENANT_WORKSPACE_KEY: '00000000-0000-0000-0000-000000000000',
}))
vi.mock('../../atomic-units/KnowledgeRetractionService', () => ({
  KnowledgeRetractionService: class {
    readReceiptUnit = state.read
  },
}))
vi.mock('../../retrieval/ContactReadGatewayService', () => ({
  ContactReadGatewayService: class {
    detail = state.contact
  },
}))
vi.mock('../../retrieval/CompanyReadGatewayService', () => ({
  CompanyReadGatewayService: class {
    detail = state.company
  },
}))
vi.mock('../../TenantAccessService', () => ({
  TenantAccessService: class {
    async listMemberships() {
      return state.role ? [{ tenant_id: tenant, role: state.role }] : []
    }
  },
}))
vi.mock('../identity/access', () => ({
  canWriteContacts: ({ tenantRole }: { tenantRole: string }) =>
    ['user', 'admin'].includes(tenantRole),
}))
vi.mock('../../../connectors/ConnectorSourceAuthorization', async () => {
  const { sql } = await import('kysely')
  return { connectorContactAiVisibilityPredicate: () => sql<boolean>`connector_policy_ok()` }
})
import { attachPublicResearchKnowledge } from './PublicResearchKnowledgeAttachment'
const tenant = '00000000-0000-4000-8000-000000000001'
const user = '00000000-0000-4000-8000-000000000002'
const unit = '00000000-0000-4000-8000-000000000003'
const target = '00000000-0000-4000-8000-000000000004'
const ref = '00000000-0000-4000-8000-000000000005'
const workspace = '00000000-0000-0000-0000-000000000000'
function install() {
  const driver = new DummyDriver()
  driver.acquireConnection = async () =>
    ({
      executeQuery: async (query: CompiledQuery) => {
        state.statements.push(query)
        if (query.sql.includes('SELECT role FROM public.user_roles'))
          return { rows: state.lockedRole ? [{ role: state.lockedRole }] : [] }
        if (query.sql.includes('SELECT unit.workspace_key'))
          return {
            rows: state.currentUnit
              ? [
                  {
                    workspace_key: workspace,
                    subject_type: state.subjectType,
                    subject_id: state.subjectId,
                    resolved_type: state.resolvedType,
                    resolved_id: state.resolvedId,
                  },
                ]
              : [],
          }
        if (query.sql.includes('SELECT ref.id FROM public.object_ref ref'))
          return { rows: state.currentTarget ? [{ id: ref }] : [] }
        if (query.sql.includes('SELECT ref.object_type, ref.object_id'))
          return { rows: state.existing }
        if (query.sql.startsWith('insert into "atomic_unit_object_link"')) {
          const rows = state.linkExists ? [] : [{ id: 'link-1' }]
          state.linkExists = true
          return { rows }
        }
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
      createIntrospector: (db) => new PostgresIntrospector(db),
      createQueryCompiler: () => new PostgresQueryCompiler(),
    },
  })
  state.db = db
  return db
}
const input = () => ({
  tenantId: tenant,
  userId: user,
  unitId: unit,
  kind: 'contact' as const,
  objectId: target,
})
beforeEach(() => {
  vi.clearAllMocks()
  state.role = 'user'
  state.lockedRole = 'user'
  state.readable = true
  state.nativeReadable = true
  state.currentUnit = true
  state.currentTarget = true
  state.linkExists = false
  state.existing = []
  state.subjectType = 'chat_thread'
  state.subjectId = 'thread-1'
  state.resolvedType = null
  state.resolvedId = null
  state.statements = []
  state.read.mockImplementation(async () => (state.readable ? { unit_id: unit } : null))
  state.contact.mockImplementation(async () => ({
    contacts: state.nativeReadable ? [{ ref: `person:${target}` }] : [],
  }))
  state.company.mockImplementation(async () => ({
    companies: state.nativeReadable ? [{ ref: `company:${target}` }] : [],
  }))
  install()
})
describe('authorized assignment of an existing canonical research fact', () => {
  it('reuses the exact unit and existing object-link store idempotently, without another atomic-unit write', async () => {
    expect(await attachPublicResearchKnowledge(input())).toEqual({
      unitId: unit,
      status: 'attached',
      objectRefId: ref,
    })
    expect(await attachPublicResearchKnowledge(input())).toEqual({
      unitId: unit,
      status: 'existing',
      objectRefId: ref,
    })
    expect(state.read).toHaveBeenCalledWith({ tenantId: tenant, userId: user, unitId: unit })
    const writes = state.statements.filter((query) => /^insert|^update|^delete/iu.test(query.sql))
    expect(writes).toHaveLength(2)
    for (const query of writes) {
      expect(query.sql).toMatch(/^insert into "atomic_unit_object_link"/u)
      expect(query.sql).toContain('on conflict do nothing')
      expect(query.parameters).toEqual(
        expect.arrayContaining([tenant, workspace, unit, ref, 'about', 'chat'])
      )
    }
  })
  it('links a company through the same existing unit and company reader', async () => {
    expect(await attachPublicResearchKnowledge({ ...input(), kind: 'company' })).toMatchObject({
      status: 'attached',
    })
    expect(state.company).toHaveBeenCalledWith({ tenantId: tenant, companyId: target })
    expect(state.contact).not.toHaveBeenCalled()
  })
  it.each(['viewer', 'platform_admin', null])(
    'refuses a principal without a current writing membership (%s)',
    async (role) => {
      state.role = role
      expect(await attachPublicResearchKnowledge(input())).toMatchObject({
        status: 'skipped',
        reason: 'writer_forbidden',
      })
      expect(state.read).not.toHaveBeenCalled()
      expect(state.statements).toHaveLength(0)
    }
  )
  it.each(['viewer', null])(
    'refuses a membership revoked after the initial authorization (%s)',
    async (role) => {
      state.lockedRole = role
      expect(await attachPublicResearchKnowledge(input())).toMatchObject({
        status: 'skipped',
        reason: 'writer_forbidden',
      })
      const membership = state.statements.find((query) =>
        query.sql.includes('SELECT role FROM public.user_roles')
      )!
      expect(membership.sql).toContain('FOR SHARE')
      expect(membership.parameters).toEqual([tenant, user])
      expect(state.statements.some((query) => query.sql.startsWith('insert'))).toBe(false)
    }
  )

  it('requires the current authorized AU4 receipt and current native target', async () => {
    state.readable = false
    expect(await attachPublicResearchKnowledge(input())).toMatchObject({
      status: 'skipped',
      reason: 'canonical_unit_unavailable',
    })
    state.readable = true
    state.nativeReadable = false
    expect(await attachPublicResearchKnowledge(input())).toMatchObject({
      status: 'skipped',
      reason: 'target_unavailable',
    })
    expect(state.statements.some((query) => query.sql.startsWith('insert'))).toBe(false)
  })
  it('rechecks deletion, NoAI, restricted visibility and connector policy before linking', async () => {
    state.currentTarget = false
    expect(await attachPublicResearchKnowledge(input())).toMatchObject({
      status: 'skipped',
      reason: 'target_unavailable',
    })
    const targetRead = state.statements.find((query) => query.sql.includes('SELECT ref.id'))!
    expect(targetRead.sql).toContain('ref.no_ai_usage = false')
    expect(targetRead.sql).toContain('ref.deleted_at IS NULL')
    expect(targetRead.sql).toContain("ref.visibility_scope NOT IN ('restricted','audit_only')")
    expect(targetRead.sql).toContain('target.deleted_at IS NULL')
    expect(targetRead.sql).toContain('connector_policy_ok()')
    expect(targetRead.parameters).toContain(tenant)
    expect(targetRead.parameters).toContain(target)
    expect(state.statements.some((query) => query.sql.startsWith('insert'))).toBe(false)
  })
  it('rejects a canonical unit that became trashed, retired or invisible after the authorized read', async () => {
    state.currentUnit = false
    expect(await attachPublicResearchKnowledge(input())).toMatchObject({
      status: 'skipped',
      reason: 'canonical_unit_unavailable',
    })
    const unitRead = state.statements.find((query) =>
      query.sql.includes('SELECT unit.workspace_key')
    )!
    expect(unitRead.sql).toContain('atomic_unit_visible_v1')
    expect(unitRead.sql).toContain('public.atomic_unit_trash')
    expect(unitRead.sql).toContain("'superseded','invalidated','expired','archived'")
    expect(state.statements.some((query) => query.sql.startsWith('insert'))).toBe(false)
  })
  it.each(['physical', 'qualifier', 'about-link'])(
    'refuses a different resolved CRM subject (%s)',
    async (origin) => {
      if (origin === 'physical') {
        state.subjectType = 'contact'
        state.subjectId = 'other-contact'
      } else if (origin === 'qualifier') {
        state.resolvedType = 'company'
        state.resolvedId = 'other-company'
      } else state.existing = [{ object_type: 'contact', object_id: 'other-contact' }]
      expect(await attachPublicResearchKnowledge(input())).toMatchObject({
        status: 'skipped',
        reason: 'resolved_subject_conflict',
      })
      expect(state.statements.some((query) => query.sql.startsWith('insert'))).toBe(false)
    }
  )
  it('allows an already matching explicit CRM subject', async () => {
    state.subjectType = 'contact'
    state.subjectId = target
    state.resolvedType = 'contact'
    state.resolvedId = target
    expect(await attachPublicResearchKnowledge(input())).toMatchObject({ status: 'attached' })
  })
  it('returns only a named attachment error on infrastructure failure', async () => {
    state.read.mockRejectedValue(new Error('private underlying detail'))
    expect(await attachPublicResearchKnowledge(input())).toEqual({
      unitId: unit,
      status: 'error',
      reason: 'knowledge_attachment_failed',
    })
  })
})
