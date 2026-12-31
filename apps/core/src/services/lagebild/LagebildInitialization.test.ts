import { Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler } from 'kysely'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { runWithDatabaseTenantContext, getDatabaseTenantContext } from '../DatabaseTenantContext'
import { LAGEBILD_BUILD_SECTIONS } from './types'
const mocks = vi.hoisted(() => ({ fresh: vi.fn() }))
vi.mock('../TenantAccessService', async (importOriginal) => ({
  ...await importOriginal<typeof import('../TenantAccessService')>(),
  TenantAccessService: class {
    resolveTenantContextFresh = mocks.fresh
  },
  TenantAccessError: class extends Error {
    constructor(
      message: string,
      public statusCode = 403
    ) {
      super(message)
    }
  },
}))
const off = vi.hoisted(() => new Set<string>())
vi.mock('./TodayPreparation', () => ({
  openTodayPreparationRound: async () => ({ keep: async (scopes: Array<{ userId: string }>) => scopes.filter(scope => !off.has(scope.userId)) }),
}))
vi.mock('../read-adapters/CanonicalTaskReadGateway', () => ({ CanonicalTaskReadGateway: class {} }))
vi.mock('../atomic-units/KnowledgePreferenceService', () => ({
  KnowledgePreferenceService: class {},
}))
vi.mock('../EmailGateEmailsService', () => ({ EmailGateEmailsService: class {} }))
import { TenantAccessError } from '../TenantAccessService'
import { NotificationService } from '../NotificationService'
import { LagebildService } from './LagebildService'
const A = '11111111-1111-4111-8111-111111111111',
  B = '22222222-2222-4222-8222-222222222222',
  U = 'cccccccc-cccc-4ccc-8ccc-ccccccccccc3'
const gate = { tenantAllowlist: new Set([A]), allowAllTenants: false }
function fixture(candidates = [{ tenant_id: A, user_id: U }]) {
  const queries: any[] = [],
    inserts: any[] = [],
    saved = new Map<string, any>()
  const driver = {
    init: async () => {},
    destroy: async () => {},
    beginTransaction: async () => {},
    commitTransaction: async () => {},
    rollbackTransaction: async () => {},
    releaseConnection: async () => {},
    acquireConnection: async () => ({
      executeQuery: async (q: any) => {
        queries.push(q)
        if (q.sql.startsWith('insert into')) {
          const context = getDatabaseTenantContext()
          inserts.push({ context, query: q })
          const rows = []
          for (let i = 0; i < q.parameters.length; i += 3) {
            const [tenant, user, section] = q.parameters.slice(i, i + 3),
              key = [tenant, user, section].join(':')
            if (!saved.has(key)) {
              saved.set(key, { tenant, user, section, payload: null, dirty_version: 1 })
              rows.push({ id: key })
            }
          }
          return { rows }
        }
        return { rows: candidates }
      },
      streamQuery: async function* () {
        throw Error('unused')
      },
    }),
  }
  const db = new Kysely<any>({
    dialect: {
      createDriver: () => driver,
      createAdapter: () => new PostgresAdapter(),
      createQueryCompiler: () => new PostgresQueryCompiler(),
      createIntrospector: (d) => new PostgresIntrospector(d),
    },
  })
  return { service: new LagebildService(db), db, queries, inserts, saved }
}
beforeEach(() => {
  mocks.fresh.mockReset()
  mocks.fresh.mockImplementation(async ({ requestedTenantId }: any) => ({
    tenantId: requestedTenantId,
    tenantRole: 'platform_admin',
    isPlatformAdmin: true,
    memberships: [{ tenant_id: requestedTenantId, role: 'user', tenant_name: null }],
  }))
})
describe('Lagebild canonical initialization', () => {
  it('fails closed without an admitted tenant or explicit all-tenant gate', async () => {
    const f = fixture()
    expect(
      await f.service.rolloutAllUsers({ tenantAllowlist: new Set(), allowAllTenants: false })
    ).toEqual({ initialized: 0, insertedSections: 0, skippedMemberships: 0 })
    expect(f.queries).toHaveLength(0)
    expect(mocks.fresh).not.toHaveBeenCalled()
    await f.db.destroy()
  })
  it('filters discovery by the gate and never authorizes or inserts an unselected tenant', async () => {
    const f = fixture([
      { tenant_id: A, user_id: U },
      { tenant_id: B, user_id: U },
    ])
    const out = await f.service.rolloutAllUsers(gate)
    expect(out.insertedSections).toBe(11)
    expect(mocks.fresh).toHaveBeenCalledTimes(1)
    expect(mocks.fresh).toHaveBeenCalledWith({ requestedTenantId: A, userId: U })
    expect(f.queries[0].parameters).toContainEqual([A])
    expect(f.queries[0].sql).toContain('saved.section=needed.section')
    expect(f.inserts[0].context).toEqual({
      tenantId: A,
      userId: U,
      tenantRole: 'user',
      isPlatformAdmin: false,
    })
    expect(f.inserts[0].query.sql).toContain(
      'on conflict ("tenant_id", "user_id", "section") do nothing'
    )
    expect([...f.saved.values()].map((x) => x.section)).toEqual([...LAGEBILD_BUILD_SECTIONS])
    await f.db.destroy()
  })
  it('starts nothing for somebody Heute is not prepared for, before asking for his rights', async () => {
    const f = fixture()
    off.add(U)
    try {
      expect(await f.service.rolloutAllUsers(gate)).toEqual({ initialized: 0, insertedSections: 0, skippedMemberships: 0 })
      expect(mocks.fresh).not.toHaveBeenCalled()
    } finally { off.clear(); await f.db.destroy() }
  })
  it('fills only missing rows and preserves existing payload, lease and dirty version on repeat', async () => {
    const f = fixture()
    const key = [A, U, 'calendar'].join(':'),
      existing = { payload: { items: ['retained'] }, dirty_version: 88, lease_until: 'future' }
    f.saved.set(key, existing)
    expect((await f.service.rolloutAllUsers(gate)).insertedSections).toBe(10)
    expect((await f.service.rolloutAllUsers(gate)).insertedSections).toBe(0)
    expect(f.saved.get(key)).toBe(existing)
    expect(f.saved.size).toBe(11)
    expect(f.inserts.every((x) => !x.query.sql.includes('do update'))).toBe(true)
    await f.db.destroy()
  })
  it('skips a revoked membership without blocking a remaining authorized user', async () => {
    const f = fixture([
      { tenant_id: A, user_id: 'revoked' },
      { tenant_id: A, user_id: U },
    ])
    mocks.fresh.mockImplementation(async ({ userId, requestedTenantId }: any) => {
      if (userId === 'revoked') throw new TenantAccessError('revoked', 403)
      return { memberships: [{ tenant_id: requestedTenantId, role: 'viewer' }] }
    })
    const out = await f.service.rolloutAllUsers(gate)
    expect(out).toEqual({ initialized: 1, insertedSections: 11, skippedMemberships: 1 })
    expect(f.inserts).toHaveLength(1)
    expect(f.inserts[0].context).toMatchObject({
      userId: U,
      tenantRole: 'viewer',
      isPlatformAdmin: false,
    })
    await f.db.destroy()
  })
  it('does not treat a platform-admin override as a tenant membership', async () => {
    const f = fixture()
    mocks.fresh.mockResolvedValue({
      tenantId: A,
      tenantRole: 'platform_admin',
      isPlatformAdmin: true,
      memberships: [],
    })
    expect((await f.service.rolloutAllUsers(gate)).skippedMemberships).toBe(1)
    expect(f.inserts).toHaveLength(0)
    await f.db.destroy()
  })
  it('propagates authorization infrastructure failure instead of reporting a successful empty init', async () => {
    const f = fixture()
    mocks.fresh.mockRejectedValue(new Error('authorization unavailable'))
    await expect(f.service.rolloutAllUsers(gate)).rejects.toThrow('authorization unavailable')
    expect(f.inserts).toHaveLength(0)
    await f.db.destroy()
  })
})

// The new carrier uses the existing authenticated dirty/build path, not a GET-time initializer.
describe('10.78 Today in the Lagebild lifecycle', () => {
  it('invalidates the saved today row along with a source, preserving both actor fences', async () => {
    const f = fixture()
    await runWithDatabaseTenantContext({tenantId:A,userId:U,tenantRole:'user',isPlatformAdmin:false},
      () => f.service.markDirty({tenantId:A,userId:U}, ['tasks']))
    expect(f.queries[0].sql).toContain('update "lagebild_section"')
    expect(f.queries[0].parameters).toEqual([A,U,'tasks','today'])
    expect(f.queries[0].sql).toContain('dirty_version + 1')
    await expect(runWithDatabaseTenantContext({tenantId:A,userId:U,tenantRole:'user',isPlatformAdmin:false},
      () => f.service.markDirty({tenantId:B,userId:U}, ['today']))).rejects.toThrow('LAGEBILD_USER_CONTEXT_REQUIRED')
    expect(f.queries).toHaveLength(1)
    await f.db.destroy()
  })
  it('builds today via the saved-section composer, without invoking source readers', async () => {
    const f = fixture()
    const issueRead = vi.spyOn(NotificationService.prototype, 'readOpenIntegrationIssues').mockResolvedValue([])
    const questionRead = vi.spyOn(NotificationService.prototype, 'readOpenTaskNeedsYou').mockResolvedValue([])
    const payload = await runWithDatabaseTenantContext({tenantId:A,userId:U,tenantRole:'user',isPlatformAdmin:false},
      () => (f.service as any).buildSection({tenantId:A,userId:U}, 'today', new Date('2026-11-09T12:00:00Z'), '2026-11-09', 'Europe/Vienna'))
    issueRead.mockRestore();questionRead.mockRestore()
    expect(payload.today.page.items).toEqual([])
    expect(f.queries).toHaveLength(1)
    expect(f.queries[0].sql).toContain('from "lagebild_section"')
    expect(f.queries[0].parameters.slice(0,2)).toEqual([A,U])
    expect(f.queries[0].parameters).not.toContain('today')
    await f.db.destroy()
  })
})
