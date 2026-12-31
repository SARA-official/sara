import Fastify, { type FastifyRequest } from 'fastify'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const state = vi.hoisted(() => ({
  tenantId: 'tenant-session' as string | null,
  userId: 'actor-session' as string | null,
  admin: false,
  setEntry: vi.fn(async () => ({ addresses: [], test_sender_addresses: [] })),
}))
vi.mock('../middleware/auth', () => ({
  requireAuth: async (request: FastifyRequest) => {
    request.tenantId = state.tenantId ?? undefined
    request.user = state.userId ? { id: state.userId } as FastifyRequest['user'] : undefined
  },
  isTenantAdmin: () => state.admin,
  isPlatformAdmin: () => false,
}))
vi.mock('../services/OwnIdentityService', () => ({
  OWN_IDENTITY_LABEL_MAX_LENGTH: 80,
  ownIdentityService: { setEntry: state.setEntry },
}))
vi.mock('../services/TenantSettingsService', () => ({
  TenantSettingMutationError: class extends Error {},
}))
import { ownIdentityRoutes } from './own-identity'

describe('own address role authority', () => {
  let app: ReturnType<typeof Fastify>
  beforeEach(async () => {
    vi.clearAllMocks()
    state.tenantId = 'tenant-session'; state.userId = 'actor-session'; state.admin = false
    app = Fastify()
    app.decorateRequest('user', undefined)
    app.decorateRequest('tenantId', undefined)
    await app.register(ownIdentityRoutes)
  })
  afterEach(async () => { await app.close() })

  it('sets an exact test sender only for the session tenant and actor', async () => {
    const result = await app.inject({ method: 'POST', url: '/entries', payload: {
      kind: 'address', value: 'fixture432@example.invalid', state: 'test_sender',
      tenantId: 'foreign-tenant', userId: 'foreign-actor',
    } })
    expect(result.statusCode).toBe(200)
    expect(state.setEntry).toHaveBeenCalledWith({
      tenantId: 'tenant-session', userId: 'actor-session', kind: 'address',
      value: 'fixture432@example.invalid', state: 'test_sender', label: null,
    })
  })

  it('keeps domain edits admin-only', async () => {
    const result = await app.inject({ method: 'POST', url: '/entries', payload: {
      kind: 'domain', value: 'brand.at', state: 'own',
    } })
    expect(result.statusCode).toBe(403)
    expect(state.setEntry).not.toHaveBeenCalled()
  })

  it.each(['tenantId', 'userId'] as const)('rejects missing session %s', async key => {
    state[key] = null
    const result = await app.inject({ method: 'POST', url: '/entries', payload: {
      kind: 'address', value: 'fixture432@example.invalid', state: 'test_sender',
    } })
    expect(result.statusCode).toBe(401)
    expect(state.setEntry).not.toHaveBeenCalled()
  })
})
