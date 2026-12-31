import Fastify from 'fastify'
import type { FastifyReply, FastifyRequest } from 'fastify'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { PromptService } from '../services/PromptService'

const tenantA = '10000000-0000-4000-8000-000000000001'
const tenantB = '10000000-0000-4000-8000-000000000002'
const userId = '10000000-0000-4000-8000-000000000003'

vi.mock('../middleware/auth', () => ({
  requireAuth: async (request: FastifyRequest, reply: FastifyReply) => {
    if (request.headers['x-test-user'] !== '1') {
      return reply.status(401).send({ error: 'Unauthorized' })
    }
    if (request.headers['x-test-no-tenant'] === '1') {
      return reply.status(401).send({ error: 'Tenant context required' })
    }

    const platformAdmin = request.headers['x-test-platform-admin'] === '1'
    const requestedTenant = request.headers['x-sara-tenant-id']
    if (!platformAdmin && requestedTenant && requestedTenant !== tenantA) {
      return reply.status(403).send({ error: 'Tenant membership required' })
    }

    const tenantId =
      platformAdmin && typeof requestedTenant === 'string' ? requestedTenant : tenantA
    const tenantRole = request.headers['x-test-admin'] === '1' ? 'admin' : 'user'
    request.tenantId = tenantId
    request.tenantRole = tenantRole
    request.isPlatformAdmin = platformAdmin
    request.user = {
      id: userId,
      email: 'operator@example.invalid',
      tenant_id: tenantId,
      tenant_role: tenantRole,
      role: tenantRole,
      is_platform_admin: platformAdmin,
    }
  },
}))

vi.mock('../middleware/settingsCapabilities', () => ({
  requireWorkspaceSettingsAdmin: async (request: FastifyRequest, reply: FastifyReply) => {
    if (
      request.user?.is_platform_admin !== true &&
      request.user?.tenant_role !== 'admin' &&
      request.user?.role !== 'admin'
    ) {
      return reply.status(403).send({ error: 'Tenant admin role required' })
    }
  },
}))

import { promptsRoutes } from './prompts'

function serviceFixture() {
  const calls = {
    getProfiles: vi.fn().mockResolvedValue([]),
    getProfile: vi.fn().mockResolvedValue(null),
    createProfile: vi.fn().mockImplementation(async (tenantId, input) => ({
      id: '20000000-0000-4000-8000-000000000001',
      tenant_id: tenantId,
      name: input.name,
      is_default: false,
    })),
    updateProfile: vi.fn(),
    deleteProfile: vi.fn(),
    bootstrapTenant: vi.fn(),
    getActiveSystemPrompt: vi.fn(),
    getSystemPrompts: vi.fn().mockResolvedValue([]),
    createSystemPrompt: vi.fn(),
    updateSystemPrompt: vi.fn(),
    activateSystemPrompt: vi.fn(),
    deleteSystemPrompt: vi.fn(),
    getAIModes: vi.fn().mockResolvedValue([]),
    getAIMode: vi.fn(),
    getAIModeVersions: vi.fn().mockResolvedValue([]),
    createAIMode: vi.fn(),
    updateAIMode: vi.fn(),
    deleteAIMode: vi.fn(),
  }
  return { calls, service: calls as unknown as PromptService }
}

async function buildApp(options: { quarantined: boolean }) {
  const fixture = serviceFixture()
  const app = Fastify()
  await app.register(promptsRoutes, {
    promptService: fixture.service,
    quarantined: options.quarantined,
  })
  return { app, ...fixture }
}

function expectNoServiceCalls(calls: Record<string, ReturnType<typeof vi.fn>>) {
  for (const call of Object.values(calls)) expect(call).not.toHaveBeenCalled()
}

describe('prompt governance route containment', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('rejects an absent actor before revealing quarantine state', async () => {
    const { app, calls } = await buildApp({ quarantined: true })
    const response = await app.inject({ method: 'GET', url: '/profiles' })

    expect(response.statusCode).toBe(401)
    expectNoServiceCalls(calls)
    await app.close()
  })

  it('rejects authenticated ordinary members before quarantine or service access', async () => {
    const { app, calls } = await buildApp({ quarantined: true })
    const response = await app.inject({
      method: 'POST',
      url: '/profiles',
      headers: { 'x-test-user': '1' },
      payload: { name: 'Unauthorized' },
    })

    expect(response.statusCode).toBe(403)
    expectNoServiceCalls(calls)
    await app.close()
  })

  it('rejects authenticated actors without tenant context', async () => {
    const { app, calls } = await buildApp({ quarantined: true })
    const response = await app.inject({
      method: 'GET',
      url: '/profiles',
      headers: { 'x-test-user': '1', 'x-test-admin': '1', 'x-test-no-tenant': '1' },
    })

    expect(response.statusCode).toBe(401)
    expectNoServiceCalls(calls)
    await app.close()
  })

  it('rejects a forged active-tenant selection before service access', async () => {
    const { app, calls } = await buildApp({ quarantined: true })
    const response = await app.inject({
      method: 'GET',
      url: '/profiles',
      headers: {
        'x-test-user': '1',
        'x-test-admin': '1',
        'x-sara-tenant-id': tenantB,
      },
    })

    expect(response.statusCode).toBe(403)
    expectNoServiceCalls(calls)
    await app.close()
  })

  it('keeps tenant and platform admins fail-closed until migration activation', async () => {
    for (const headers of [
      { 'x-test-user': '1', 'x-test-admin': '1' },
      {
        'x-test-user': '1',
        'x-test-platform-admin': '1',
        'x-sara-tenant-id': tenantB,
      },
    ]) {
      const { app, calls } = await buildApp({ quarantined: true })
      const response = await app.inject({ method: 'GET', url: '/profiles', headers })

      expect(response.statusCode).toBe(503)
      expect(response.json()).toMatchObject({ error: 'PROMPT_GOVERNANCE_UNAVAILABLE' })
      expectNoServiceCalls(calls)
      await app.close()
    }
  })
})

describe('tenant-aware prompt handlers behind quarantine', () => {
  it('serves the system prompt and AI modes after governance activation', async () => {
    const { app, calls } = await buildApp({ quarantined: false })
    calls.getActiveSystemPrompt.mockResolvedValue({
      id: '20000000-0000-4000-8000-000000000003',
      tenant_id: tenantA,
      profile_id: '20000000-0000-4000-8000-000000000004',
      content: 'Tenant A system prompt',
      version: 1,
      is_active: true,
    })

    const headers = { 'x-test-user': '1', 'x-test-admin': '1' }
    const [systemResponse, modesResponse] = await Promise.all([
      app.inject({ method: 'GET', url: '/system', headers }),
      app.inject({ method: 'GET', url: '/modes', headers }),
    ])

    expect(systemResponse.statusCode).toBe(200)
    expect(modesResponse.statusCode).toBe(200)
    expect(calls.getActiveSystemPrompt).toHaveBeenCalledWith(tenantA, undefined)
    expect(calls.getAIModes).toHaveBeenCalledWith(tenantA, undefined)
    await app.close()
  })

  it('reports missing bootstrap state without mutating it during a GET', async () => {
    const { app, calls } = await buildApp({ quarantined: false })
    calls.getActiveSystemPrompt.mockResolvedValue(null)

    const response = await app.inject({
      method: 'GET',
      url: '/system',
      headers: { 'x-test-user': '1', 'x-test-admin': '1' },
    })

    expect(response.statusCode).toBe(404)
    expect(calls.getActiveSystemPrompt).toHaveBeenCalledWith(tenantA, undefined)
    expect(calls.bootstrapTenant).not.toHaveBeenCalled()
    await app.close()
  })

  it('uses verified request scope and never a forged tenant_id body field', async () => {
    const { app, calls } = await buildApp({ quarantined: false })
    const response = await app.inject({
      method: 'POST',
      url: '/profiles',
      headers: { 'x-test-user': '1', 'x-test-admin': '1' },
      payload: { name: 'Tenant A profile', tenant_id: tenantB },
    })

    expect(response.statusCode).toBe(200)
    expect(calls.createProfile).toHaveBeenCalledWith(tenantA, { name: 'Tenant A profile' })
    expect(response.json().data.tenant_id).toBe(tenantA)
    await app.close()
  })

  it('passes verified tenant scope when resolving an object id', async () => {
    const { app, calls } = await buildApp({ quarantined: false })
    const foreignId = '20000000-0000-4000-8000-000000000002'
    const response = await app.inject({
      method: 'GET',
      url: `/profiles/${foreignId}`,
      headers: { 'x-test-user': '1', 'x-test-admin': '1' },
    })

    expect(response.statusCode).toBe(404)
    expect(calls.getProfile).toHaveBeenCalledWith(tenantA, foreignId)
    await app.close()
  })
})
