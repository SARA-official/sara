import Fastify from 'fastify'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  verify: vi.fn(),
  resolve: vi.fn(),
  list: vi.fn(),
  detail: vi.fn(),
  decideDeletion: vi.fn(),
  save: vi.fn(),
}))
vi.mock('../config/env', () => ({ env: { NODE_ENV: 'test' } }))
vi.mock('../security/SupabaseJwtVerifier', () => ({
  SupabaseJwtVerificationError: class extends Error {},
  verifySupabaseAccessToken: mocks.verify,
}))
vi.mock('../services/TenantAccessService', () => ({
  TenantAccessError: class extends Error {
    statusCode = 403
  },
  tenantAccessService: { resolveTenantContext: mocks.resolve },
}))
vi.mock('../coreengine', () => ({ coreEngine: {} }))
vi.mock('../services/workflow/RoutineService', () => ({
  routineService: { save: mocks.save, ensureStandardRoutines: vi.fn(), decideDeletion: mocks.decideDeletion },
}))
vi.mock('../services/AutomationService', () => ({
  automationService: { list: mocks.list, getById: mocks.detail },
  AUTOMATION_ACTION_TYPES: ['system'],
  AUTOMATION_DESTINATION_TYPES: ['none'],
  AUTOMATION_GUARD_TYPES: ['none'],
  AUTOMATION_TRIGGER_TYPES: ['schedule'],
}))
import { TenantAccessError } from '../services/TenantAccessService'
import { automationRoutes } from './automations'
const home = '00000000-0000-4000-8000-000000000001'
const member = '10000000-0000-4000-8000-000000000001'
const foreign = '20000000-0000-4000-8000-000000000001'
beforeEach(() => {
  vi.clearAllMocks()
  mocks.verify.mockResolvedValue({
    sub: home,
    email: 'synthetic@example.invalid',
    app_metadata: { tenant_id: home },
  })
  mocks.resolve.mockImplementation(async ({ requestedTenantId }) => {
    if (requestedTenantId === foreign) throw new TenantAccessError('Not a member')
    return {
      tenantId: requestedTenantId ?? home,
      tenantRole: 'user',
      memberships: [],
      isPlatformAdmin: false,
    }
  })
  mocks.list.mockResolvedValue([])
  mocks.detail.mockResolvedValue(null)
})

describe('automation reads with real auth normalization', () => {
  it('ignores forged query tenant and keeps authenticated scope', async () => {
    const app = Fastify()
    await app.register(automationRoutes)
    const response = await app.inject({
      url: `/?tenant_id=${foreign}`,
      headers: { authorization: 'Bearer synthetic' },
    })
    expect(response.statusCode).toBe(200)
    expect(mocks.list).toHaveBeenCalledTimes(1)
    expect(mocks.list).toHaveBeenCalledWith(home, undefined, home)
    await app.close()
  })
  it('honors a verified active member workspace despite a forged query', async () => {
    const app = Fastify()
    await app.register(automationRoutes)
    const response = await app.inject({
      url: `/?tenant_id=${foreign}`,
      headers: { authorization: 'Bearer synthetic', 'x-sara-tenant-id': member },
    })
    expect(response.statusCode).toBe(200)
    expect(mocks.resolve).toHaveBeenCalledWith(
      expect.objectContaining({ requestedTenantId: member })
    )
    expect(mocks.list).toHaveBeenCalledTimes(1)
    expect(mocks.list).toHaveBeenCalledWith(member, undefined, home)
    await app.close()
  })
  it('denies non-member workspace before reading either list or details', async () => {
    const app = Fastify()
    await app.register(automationRoutes)
    for (const url of ['/', `/${home}`]) {
      expect(
        (
          await app.inject({
            url,
            headers: { authorization: 'Bearer synthetic', 'x-sara-tenant-id': foreign },
          })
        ).statusCode
      ).toBe(403)
    }
    expect(mocks.list).not.toHaveBeenCalled()
    expect(mocks.detail).not.toHaveBeenCalled()
    await app.close()
  })
  it('denies unauthenticated access before reads', async () => {
    const app = Fastify()
    await app.register(automationRoutes)
    expect((await app.inject('/')).statusCode).toBe(401)
    expect(mocks.list).not.toHaveBeenCalled()
    await app.close()
  })
})


describe('routine deletion decision uses the existing authenticated routine update', () => {
  const id = '30000000-0000-4000-8000-000000000001'
  const requestId = '40000000-0000-4000-8000-000000000001'

  it('accepts owner settings but never a test class, invalid limit or foreign workspace', async () => {
    const app = Fastify()
    await app.register(automationRoutes)
    try {
      const patch = (payload: object, tenant = member) => app.inject({
        method: 'PATCH', url: `/${id}/routine`,
        headers: { authorization: 'Bearer synthetic', 'x-sara-tenant-id': tenant }, payload,
      })
      const fields = { routine_class: 'waechter', routine_daily_limit: 2 }
      expect((await patch(fields, foreign)).statusCode).toBe(403)
      for (const payload of [{ routine_class: 'test' }, { routine_daily_limit: 0 }, { routine_daily_limit: 1.5 }])
        expect((await patch(payload)).statusCode).toBe(400)
      expect(mocks.save).not.toHaveBeenCalled()
      mocks.save.mockResolvedValue({ id, ...fields })
      expect((await patch(fields)).statusCode).toBe(200)
      expect(mocks.save).toHaveBeenCalledWith(member, home, fields, id, undefined, { ownerForm: true })
      expect((await patch({ routine_daily_limit: null })).statusCode).toBe(200)
    } finally { await app.close() }
  })

  it('passes the verified active workspace and actual authenticated actor to the writer', async () => {
    const app = Fastify()
    await app.register(automationRoutes)
    try {
      mocks.decideDeletion.mockResolvedValue({ id, is_deleted: true })
      const response = await app.inject({
        method: 'PATCH', url: `/${id}/routine`,
        headers: { authorization: 'Bearer synthetic', 'x-sara-tenant-id': member },
        payload: { delete_request: { id: requestId, decision: 'accept' } },
      })
      expect(response.statusCode).toBe(200)
      expect(mocks.decideDeletion).toHaveBeenCalledWith({
        tenantId: member, userId: home, routineId: id, requestId, decision: 'accept',
      })
    } finally { await app.close() }
  })

  it('rejects a foreign tenant and a spoofed decision owner before handing off', async () => {
    const app = Fastify()
    await app.register(automationRoutes)
    try {
      const payload = { delete_request: { id: requestId, decision: 'reject' } }
      const inject = (tenantId: string, body: object) => app.inject({
        method: 'PATCH', url: `/${id}/routine`,
        headers: { authorization: 'Bearer synthetic', 'x-sara-tenant-id': tenantId },
        payload: body,
      })
      expect((await inject(foreign, payload)).statusCode).toBe(403)
      expect((await inject(home, { ...payload, user_id: member })).statusCode).toBe(400)
      expect(mocks.decideDeletion).not.toHaveBeenCalled()
    } finally { await app.close() }
  })
})
