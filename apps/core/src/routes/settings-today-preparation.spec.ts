import Fastify from 'fastify'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const service = vi.hoisted(() => ({ read: vi.fn(), update: vi.fn() }))
vi.mock('../services/lagebild/TodayPreparation', () => ({ todayPreparationSettingsService: service }))
// The request arrives signed in (see `call`); who may do what stays the real check.
vi.mock('../middleware/auth', async original => ({ ...await original<object>(), requireAuth: async () => {} }))
import { runWithDatabaseTenantContext } from '../services/DatabaseTenantContext'
import { TenantSettingMutationError } from '../services/TenantSettingsService'
import { settingsTodayPreparationRoutes } from './settings-today-preparation'

const tenantId = '00000000-0000-4000-8000-000000000001', owner = '11111111-1111-4111-8111-111111111111'
const url = '/api/settings/today-preparation', change = { new_members: false, expected_revision: 0 }
const person = { userId: owner, guest: null, ended: false }

/** `login` is who signed in for this request; an AI employee or background work has none. */
async function call(method: 'GET' | 'PATCH', payload?: object, { role = 'admin', login = person as unknown } = {}) {
  const server = Fastify()
  server.addHook('onRequest', (request, _reply, done) => {
    request.user = { id: owner, tenant_role: role } as never
    request.tenantId = tenantId
    request.tenantRole = role as never
    runWithDatabaseTenantContext({ tenantId, userId: owner, tenantRole: role, isPlatformAdmin: false, login } as never, done as never)
  })
  await server.register(settingsTodayPreparationRoutes)
  try { return await server.inject({ method, url, ...(payload && { payload }) }) } finally { await server.close() }
}

describe('for whom Heute is prepared: who may see and change it', () => {
  beforeEach(() => { service.read.mockReset().mockResolvedValue({ members: [] }); service.update.mockReset().mockResolvedValue({ members: [] }) })

  it('is read and changed by an administrator, in his own workspace only', async () => {
    expect((await call('GET')).statusCode).toBe(200)
    expect(service.read).toHaveBeenCalledWith(tenantId)
    expect((await call('PATCH', change)).statusCode).toBe(200)
    expect(service.update).toHaveBeenCalledWith(tenantId, owner, change, expect.objectContaining({ actorId: owner }))
    expect((await call('PATCH', { ...change, tenant_id: 'other' })).statusCode).toBe(400)
  })
  it.each(['user', 'viewer'])('is refused for a member with the role %s', async role => {
    expect((await call('GET', undefined, { role })).statusCode).toBe(403)
    expect((await call('PATCH', change, { role })).statusCode).toBe(403)
    expect(service.read).not.toHaveBeenCalled()
    expect(service.update).not.toHaveBeenCalled()
  })
  it('is refused without the person himself: background work or an AI employee under his name', async () => {
    const answer = await call('PATCH', change, { login: null })
    expect(answer.statusCode).toBe(403)
    expect(service.update).not.toHaveBeenCalled()
  })
  it('tells an administrator who saw an older state', async () => {
    service.update.mockRejectedValue(new TenantSettingMutationError('changed', 'STALE_SETTING_REVISION'))
    expect((await call('PATCH', change)).statusCode).toBe(409)
  })
})
