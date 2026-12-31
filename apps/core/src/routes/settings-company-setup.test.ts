import Fastify, { type FastifyReply, type FastifyRequest } from 'fastify'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { TenantSettingMutationError } from '../services/TenantSettingsService'
import {
  settingsCompanySetupRoutes,
  type CompanySetupSettingsRouteService,
} from './settings-company-setup'

const tenantA = '10000000-0000-4000-8000-000000000001'
const tenantB = '10000000-0000-4000-8000-000000000002'
const userId = '10000000-0000-4000-8000-000000000003'

vi.mock('../middleware/auth', () => ({
  requireAuth: async (request: FastifyRequest, reply: FastifyReply) => {
    if (request.headers['x-test-user'] !== '1')
      return reply.status(401).send({ error: 'Unauthorized' })
    const requested = request.headers['x-sara-tenant-id']
    if (requested && requested !== tenantA) return reply.status(403).send({ error: 'Forbidden' })
    request.tenantId = tenantA
    request.tenantRole = request.headers['x-test-admin'] === '1' ? 'admin' : 'user'
    request.user = {
      id: userId,
      tenant_id: tenantA,
      tenant_role: request.tenantRole,
      role: request.tenantRole,
    } as FastifyRequest['user']
  },
}))

vi.mock('../middleware/settingsCapabilities', () => ({
  requireWorkspaceSettingsRead: async () => undefined,
  requireWorkspaceSettingsAdmin: async (request: FastifyRequest, reply: FastifyReply) => {
    if (request.tenantRole !== 'admin') {
      return reply.status(403).send({ error: 'Workspace capability required' })
    }
  },
}))

const effective = {
  revision: 2,
  instruction: {
    effective_text: 'Research the company website.',
    is_default: false,
    editor_location: '/automations?process=company.setup' as const,
  },
  sources: { website: true, email: false, attachments_files: false, notes: false },
  writes: { fill_empty_directly: true, propose_changes: true },
}

describe('settingsCompanySetupRoutes', () => {
  let app = Fastify()
  const service: CompanySetupSettingsRouteService = {
    update: vi.fn(async () => effective),
  }

  beforeEach(async () => {
    vi.clearAllMocks()
    app = Fastify()
    await app.register(settingsCompanySetupRoutes, { service })
  })

  afterEach(async () => app.close())

  it('accepts the complete plain-string settings document for a tenant admin', async () => {
    const response = await app.inject({
      method: 'PUT',
      url: '/api/settings/company-setup',
      headers: { 'x-test-user': '1', 'x-test-admin': '1' },
      payload: {
        expected_revision: 1,
        operation: 'set',
        instruction: 'Research the company website.',
        sources: effective.sources,
        writes: effective.writes,
      },
    })
    expect(response.statusCode).toBe(200)
    expect(service.update).toHaveBeenCalledWith({
      tenantId: tenantA,
      userId,
      expectedRevision: 1,
      operation: 'set',
      instruction: 'Research the company website.',
      sources: effective.sources,
      writes: effective.writes,
    })
  })

  it('denies a non-admin and a forged tenant before the settings owner is called', async () => {
    const payload = { expected_revision: 2, operation: 'reset' }
    const nonAdmin = await app.inject({
      method: 'PUT',
      url: '/api/settings/company-setup',
      headers: { 'x-test-user': '1' },
      payload,
    })
    const foreign = await app.inject({
      method: 'PUT',
      url: '/api/settings/company-setup',
      headers: {
        'x-test-user': '1',
        'x-test-admin': '1',
        'x-sara-tenant-id': tenantB,
      },
      payload,
    })
    expect(nonAdmin.statusCode).toBe(403)
    expect(foreign.statusCode).toBe(403)
    expect(service.update).not.toHaveBeenCalled()
  })

  it('returns a stable revision conflict', async () => {
    vi.mocked(service.update).mockRejectedValueOnce(
      new TenantSettingMutationError('stale', 'STALE_SETTING_REVISION')
    )
    const response = await app.inject({
      method: 'PUT',
      url: '/api/settings/company-setup',
      headers: { 'x-test-user': '1', 'x-test-admin': '1' },
      payload: { expected_revision: 1, operation: 'reset' },
    })
    expect(response.statusCode).toBe(409)
    expect(response.json().code).toContain('REVISION')
  })
})
