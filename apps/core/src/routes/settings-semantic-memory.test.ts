import Fastify, { type FastifyReply, type FastifyRequest } from 'fastify'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { AuthUser } from '../middleware/auth'
import {
  SEMANTIC_SOURCE_ADMISSION_CONTROL_PLANE_PLAN,
  SEMANTIC_SOURCE_ADMISSION_CONTROL_PLANE_SCHEMA,
  type SemanticSourceAdmissionControlPlaneMutationResult,
  type SemanticSourceAdmissionControlPlaneRead,
  type SemanticSourceAdmissionControlPlaneRuleSummary,
} from '../services/semantic-memory/admission/SemanticSourceAdmissionControlPlaneService'
import {
  DEFAULT_SEMANTIC_MEMORY_SOURCE_SETTINGS,
  SEMANTIC_MEMORY_EFFECTIVE_SETTINGS_SCHEMA,
  SEMANTIC_MEMORY_SETTINGS_MUTATION_SCHEMA,
  SEMANTIC_MEMORY_SOURCES_SETTING_KEY,
  type SemanticMemoryEffectiveSettingsResponse,
} from '../settings/semantic-memory/contracts'
import {
  settingsSemanticMemoryRoutes,
  type SettingsSemanticMemoryAdmissionControlPlane,
  type SettingsSemanticMemoryRouteService,
} from './settings-semantic-memory'

type TestAuthRequest = FastifyRequest & {
  user?: AuthUser
  tenantId?: string
  tenantRole?: string
}

const response: SemanticMemoryEffectiveSettingsResponse = {
  schema: SEMANTIC_MEMORY_EFFECTIVE_SETTINGS_SCHEMA,
  key: SEMANTIC_MEMORY_SOURCES_SETTING_KEY,
  definition_version: 1,
  source: 'product_default',
  revision: null,
  editable: false,
  effective_settings: DEFAULT_SEMANTIC_MEMORY_SOURCE_SETTINGS,
  runtime_activation: { state: 'inactive', reason_code: 'release_gate_not_passed' },
  scope_modes: [
    {
      kind: 'tenant',
      status: 'effective',
      label: 'Tenant-wide',
      mutation_available: false,
      reason_code: 'tenant_scope_effective',
    },
    {
      kind: 'workspace',
      status: 'prepared_inactive',
      label: 'Workspace',
      mutation_available: false,
      reason_code: 'scope_mode_not_activated',
    },
    {
      kind: 'user',
      status: 'prepared_inactive',
      label: 'User',
      mutation_available: false,
      reason_code: 'scope_mode_not_activated',
    },
    {
      kind: 'user_workspace',
      status: 'prepared_inactive',
      label: 'User within workspace',
      mutation_available: false,
      reason_code: 'scope_mode_not_activated',
    },
  ],
}

const updatedResponse: SemanticMemoryEffectiveSettingsResponse = {
  ...response,
  source: 'tenant_override',
  revision: 1,
  editable: true,
  scope_modes: response.scope_modes.map((mode, index) =>
    index === 0 ? { ...mode, mutation_available: true } : mode
  ) as SemanticMemoryEffectiveSettingsResponse['scope_modes'],
}

const admissionRule: SemanticSourceAdmissionControlPlaneRuleSummary = {
  source_family: 'email_message',
  rule_id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
  rule_key: 'rule.sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
  operation_id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
  selector_hash: 'cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc',
  revision: 2,
  is_current: true,
  enabled: true,
}

const admissionReadResponse: SemanticSourceAdmissionControlPlaneRead = {
  schema: SEMANTIC_SOURCE_ADMISSION_CONTROL_PLANE_SCHEMA,
  plan: SEMANTIC_SOURCE_ADMISSION_CONTROL_PLANE_PLAN,
  rules: [admissionRule],
}

const admissionMutationResponse: SemanticSourceAdmissionControlPlaneMutationResult = {
  schema: SEMANTIC_SOURCE_ADMISSION_CONTROL_PLANE_SCHEMA,
  action: 'retire',
  exact_retry: false,
  rule: { ...admissionRule, revision: 3, enabled: false },
}

function authenticatedUser(tenantId?: string): AuthUser {
  return {
    id: 'user-1',
    email: 'user@example.invalid',
    tenant_id: tenantId,
    tenant_role: 'admin',
    role: 'admin',
  }
}

describe('settingsSemanticMemoryRoutes', () => {
  let app = Fastify()
  const service: SettingsSemanticMemoryRouteService = {
    getEffective: vi.fn(async () => response),
    update: vi.fn(async () => updatedResponse),
  }
  const admissionControlPlane: SettingsSemanticMemoryAdmissionControlPlane = {
    readCurrent: vi.fn(async () => admissionReadResponse),
    mutate: vi.fn(async () => admissionMutationResponse),
  }

  beforeEach(async () => {
    vi.clearAllMocks()
    app = Fastify()
    app.decorateRequest('user', undefined)
    app.decorateRequest('tenantId', undefined)
    const authenticate = async (request: FastifyRequest, _reply: FastifyReply) => {
      const authenticatedRequest = request as TestAuthRequest
      authenticatedRequest.user = authenticatedUser('tenant-1')
      authenticatedRequest.tenantId = 'tenant-1'
      authenticatedRequest.tenantRole = 'admin'
    }
    await app.register(settingsSemanticMemoryRoutes, {
      service,
      admissionControlPlane,
      readGuard: authenticate,
      mutationGuard: authenticate,
      canManage: () => false,
    })
  })

  afterEach(async () => {
    await app.close()
  })

  it('returns the tenant-scoped read-only contract with private no-store caching', async () => {
    const result = await app.inject({ method: 'GET', url: '/api/settings/semantic-memory' })

    expect(result.statusCode).toBe(200)
    expect(result.headers['cache-control']).toBe('private, no-store')
    expect(service.getEffective).toHaveBeenCalledWith('tenant-1', false)
    expect(result.json()).toEqual(response)
  })

  it('reads content-free source admission state through the authenticated tenant authority', async () => {
    const result = await app.inject({
      method: 'GET',
      url: '/api/settings/semantic-memory/source-admission',
    })

    expect(result.statusCode).toBe(200)
    expect(result.headers['cache-control']).toBe('private, no-store')
    expect(admissionControlPlane.readCurrent).toHaveBeenCalledWith({ tenantId: 'tenant-1' })
    expect(result.json()).toEqual(admissionReadResponse)
    expect(result.body).not.toContain('user-1')
    expect(result.body).not.toContain('example.invalid')
  })

  it('passes an append request untouched with server-owned tenant, actor and operation IDs', async () => {
    const request = {
      action: 'retire',
      rule_key: 'rule.sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      expected_revision: 2,
      reason: 'source_admission_rule_retire',
    }
    const result = await app.inject({
      method: 'POST',
      url: '/api/settings/semantic-memory/source-admission',
      headers: { 'idempotency-key': 'AAAAAAAA-AAAA-4AAA-8AAA-AAAAAAAAAAAA' },
      payload: request,
    })

    expect(result.statusCode).toBe(200)
    expect(result.headers['cache-control']).toBe('private, no-store')
    expect(admissionControlPlane.mutate).toHaveBeenCalledWith({
      tenantId: 'tenant-1',
      actorId: 'user-1',
      operationId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      requestId: expect.any(String),
      request,
    })
    expect(result.json()).toEqual(admissionMutationResponse)
    expect(result.body).not.toContain('tenant-1')
    expect(result.body).not.toContain('user-1')
  })

  it('requires a UUID operation header before calling source admission control', async () => {
    const result = await app.inject({
      method: 'POST',
      url: '/api/settings/semantic-memory/source-admission',
      headers: { 'idempotency-key': 'not-a-uuid' },
      payload: {
        action: 'retire',
        rule_key: 'rule.sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
        expected_revision: 2,
        reason: 'source_admission_rule_retire',
      },
    })

    expect(result.statusCode).toBe(400)
    expect(result.json()).toMatchObject({ code: 'IDEMPOTENCY_KEY_REQUIRED' })
    expect(admissionControlPlane.mutate).not.toHaveBeenCalled()
  })

  it('requires an authenticated actor before calling source admission control', async () => {
    const missingActorApp = Fastify()
    missingActorApp.decorateRequest('user', undefined)
    missingActorApp.decorateRequest('tenantId', undefined)
    await missingActorApp.register(settingsSemanticMemoryRoutes, {
      service,
      admissionControlPlane,
      readGuard: async () => undefined,
      mutationGuard: async (request) => {
        const authenticatedRequest = request as TestAuthRequest
        authenticatedRequest.tenantId = 'tenant-1'
      },
      canManage: () => false,
    })

    const result = await missingActorApp.inject({
      method: 'POST',
      url: '/api/settings/semantic-memory/source-admission',
      headers: { 'idempotency-key': 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb' },
      payload: { action: 'retire' },
    })
    await missingActorApp.close()

    expect(result.statusCode).toBe(401)
    expect(result.json()).toEqual({ error: 'Unauthorized - No token provided' })
    expect(admissionControlPlane.mutate).not.toHaveBeenCalled()
  })

  it.each([
    ['SEMANTIC_SOURCE_ADMISSION_CONTROL_INVALID', 400],
    ['SEMANTIC_SOURCE_ADMISSION_CONTROL_RULE_NOT_FOUND', 400],
    ['SEMANTIC_SOURCE_ADMISSION_CONTROL_RULE_NOT_RETIRABLE', 400],
    ['SEMANTIC_SOURCE_ADMISSION_CONTROL_STALE_REVISION', 409],
    ['SEMANTIC_SOURCE_ADMISSION_CONTROL_IDEMPOTENCY_CONFLICT', 409],
    ['SEMANTIC_SOURCE_ADMISSION_CONTROL_ACTIVE_SCOPE_CONFLICT', 409],
    ['SEMANTIC_SOURCE_ADMISSION_CONTROL_UNAVAILABLE', 503],
  ])('maps source admission error %s to stable status %i without details', async (code, status) => {
    vi.mocked(admissionControlPlane.mutate).mockRejectedValueOnce(
      Object.assign(new Error('party@example.invalid source payload'), { code })
    )
    const result = await app.inject({
      method: 'POST',
      url: '/api/settings/semantic-memory/source-admission',
      headers: { 'idempotency-key': 'cccccccc-cccc-4ccc-8ccc-cccccccccccc' },
      payload: { action: 'retire' },
    })

    expect(result.statusCode).toBe(status)
    expect(result.json()).toMatchObject({ code })
    expect(result.body).not.toContain('party@example.invalid')
    expect(result.body).not.toContain('source payload')
  })

  it('rejects missing active tenant context', async () => {
    const missingTenantApp = Fastify()
    missingTenantApp.decorateRequest('user', undefined)
    missingTenantApp.decorateRequest('tenantId', undefined)
    await missingTenantApp.register(settingsSemanticMemoryRoutes, {
      service,
      readGuard: async (request) => {
        const authenticatedRequest = request as TestAuthRequest
        authenticatedRequest.user = authenticatedUser()
      },
      mutationGuard: async () => undefined,
      canManage: () => false,
    })

    const result = await missingTenantApp.inject({
      method: 'GET',
      url: '/api/settings/semantic-memory',
    })
    await missingTenantApp.close()

    expect(result.statusCode).toBe(400)
    expect(result.json()).toEqual({
      error: 'Active tenant is required',
      code: 'ACTIVE_TENANT_REQUIRED',
    })
  })

  it('returns a stable content-free unavailable response when resolution fails', async () => {
    vi.mocked(service.getEffective).mockRejectedValueOnce(new Error('database secret detail'))

    const result = await app.inject({ method: 'GET', url: '/api/settings/semantic-memory' })

    expect(result.statusCode).toBe(503)
    expect(result.json()).toEqual({
      error: 'Semantic Memory settings are temporarily unavailable',
      code: 'SEMANTIC_MEMORY_SETTINGS_UNAVAILABLE',
    })
    expect(result.body).not.toContain('database secret detail')
  })

  it('requires a UUID idempotency key for mutation', async () => {
    const result = await app.inject({
      method: 'PUT',
      url: '/api/settings/semantic-memory',
      payload: {
        schema: SEMANTIC_MEMORY_SETTINGS_MUTATION_SCHEMA,
        expected_revision: 0,
        value: DEFAULT_SEMANTIC_MEMORY_SOURCE_SETTINGS,
      },
    })
    expect(result.statusCode).toBe(400)
    expect(result.json()).toMatchObject({ code: 'IDEMPOTENCY_KEY_REQUIRED' })
    expect(service.update).not.toHaveBeenCalled()
  })

  it('passes a validated server-owned tenant and actor to the canonical mutation owner', async () => {
    const result = await app.inject({
      method: 'PUT',
      url: '/api/settings/semantic-memory',
      headers: { 'idempotency-key': '11111111-1111-4111-8111-111111111111' },
      payload: {
        schema: SEMANTIC_MEMORY_SETTINGS_MUTATION_SCHEMA,
        expected_revision: 0,
        value: DEFAULT_SEMANTIC_MEMORY_SOURCE_SETTINGS,
      },
    })

    expect(result.statusCode).toBe(200)
    expect(result.headers['cache-control']).toBe('private, no-store')
    expect(service.update).toHaveBeenCalledWith({
      tenantId: 'tenant-1',
      actorId: 'user-1',
      requestId: expect.any(String),
      idempotencyKey: '11111111-1111-4111-8111-111111111111',
      mutation: {
        schema: SEMANTIC_MEMORY_SETTINGS_MUTATION_SCHEMA,
        expected_revision: 0,
        value: DEFAULT_SEMANTIC_MEMORY_SOURCE_SETTINGS,
      },
    })
  })

  it('returns a stable conflict without leaking service details', async () => {
    vi.mocked(service.update).mockRejectedValueOnce(
      Object.assign(new Error('database revision 4'), { code: 'STALE_SETTING_REVISION' })
    )
    const result = await app.inject({
      method: 'PUT',
      url: '/api/settings/semantic-memory',
      headers: { 'idempotency-key': '22222222-2222-4222-8222-222222222222' },
      payload: {
        schema: SEMANTIC_MEMORY_SETTINGS_MUTATION_SCHEMA,
        expected_revision: 0,
        value: DEFAULT_SEMANTIC_MEMORY_SOURCE_SETTINGS,
      },
    })

    expect(result.statusCode).toBe(409)
    expect(result.body).not.toContain('database revision 4')
  })

  it('does not call the mutation owner when the workspace capability guard denies access', async () => {
    const deniedApp = Fastify()
    deniedApp.decorateRequest('user', undefined)
    deniedApp.decorateRequest('tenantId', undefined)
    await deniedApp.register(settingsSemanticMemoryRoutes, {
      service,
      admissionControlPlane,
      readGuard: async () => undefined,
      mutationGuard: async (_request, reply) => {
        await reply.status(403).send({
          error: 'Workspace capability required',
          code: 'WORKSPACE_CAPABILITY_REQUIRED',
        })
      },
      canManage: () => false,
    })

    const result = await deniedApp.inject({
      method: 'PUT',
      url: '/api/settings/semantic-memory',
      headers: { 'idempotency-key': '33333333-3333-4333-8333-333333333333' },
      payload: {
        schema: SEMANTIC_MEMORY_SETTINGS_MUTATION_SCHEMA,
        expected_revision: 0,
        value: DEFAULT_SEMANTIC_MEMORY_SOURCE_SETTINGS,
      },
    })

    const admissionResult = await deniedApp.inject({
      method: 'POST',
      url: '/api/settings/semantic-memory/source-admission',
      headers: { 'idempotency-key': '44444444-4444-4444-8444-444444444444' },
      payload: { action: 'retire' },
    })
    await deniedApp.close()

    expect(result.statusCode).toBe(403)
    expect(service.update).not.toHaveBeenCalled()
    expect(admissionResult.statusCode).toBe(403)
    expect(admissionControlPlane.mutate).not.toHaveBeenCalled()
  })
})
