import Fastify from 'fastify'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const state = vi.hoisted(() => ({
  role: 'admin' as 'admin' | 'member' | 'anonymous',
  record: null as { value: Record<string, unknown>; revision: number } | null,
  getSetting: vi.fn(),
  getSettingRecord: vi.fn(),
  upsertSetting: vi.fn(),
}))
const USER = '11111111-1111-4111-8111-111111111111'
const TENANT = '22222222-2222-4222-8222-222222222222'
const FOREIGN_TENANT = '33333333-3333-4333-8333-333333333333'
const FLAGS = { enabled: true, dry_run: true, catalog_variant: false }
const DEFAULTS = { enabled: false, dry_run: true, catalog_variant: false }

// Authentication is the boundary fixture. Keep settingsCapabilities real so its admin/member
// decision is exercised by actual HTTP requests rather than granting the route in a mock.
vi.mock('../../middleware/auth', () => ({
  requireAuth: async (request: any, reply: any) => {
    if (state.role === 'anonymous') return reply.status(401).send({ error: 'Unauthorized' })
    request.user = { id: '11111111-1111-4111-8111-111111111111', email: 'admin@example.test',
      tenant_id: '33333333-3333-4333-8333-333333333333', tenant_role: state.role }
    request.tenantId = '22222222-2222-4222-8222-222222222222'
    request.tenantRole = state.role
  },
  requirePlatformAdmin: vi.fn(),
  setProtectedResponseNoStore: vi.fn(),
  isPlatformAdmin: () => false,
  isTenantAdmin: () => state.role === 'admin',
}))
vi.mock('../../services/TenantSettingsService', () => ({
  tenantSettingsService: { getSetting: state.getSetting, getSettingRecord: state.getSettingRecord,
    upsertSetting: state.upsertSetting },
  TenantSettingMutationError: class TenantSettingMutationError extends Error {
    constructor(message: string, public readonly code: string) { super(message); this.name = 'TenantSettingMutationError' }
  },
}))
vi.mock('../../services/AIModelRuntimeResolver', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/AIModelRuntimeResolver')>()
  return { ...actual, aiModelRuntimeResolver: { getReadiness: vi.fn().mockResolvedValue({ ready: true }) } }
})
vi.mock('../../ai-runtime/profiles', () => ({
  RuntimeProfileService: class { async listProfiles() { return [] } },
  RuntimeProfileValidationError: class extends Error {},
}))

import { TenantSettingMutationError } from '../../services/TenantSettingsService'
import { userRoutes } from '../user'

async function createServer() {
  const server = Fastify()
  await server.register(userRoutes, { prefix: '/api/user' })
  return server
}

describe('workspace memory-pass settings API', () => {
  let server: Awaited<ReturnType<typeof createServer>>
  beforeEach(async () => {
    state.role = 'admin'
    state.record = null
    state.getSetting.mockReset().mockImplementation(async (_tenant: string, key: string) =>
      key === 'ai_runtime' ? { knowledge_generation_enabled: true } : state.record?.value ?? null)
    state.getSettingRecord.mockReset().mockImplementation(async () => state.record)
    state.upsertSetting.mockReset().mockImplementation(async (input: { value: Record<string, unknown> }) => input.value)
    server = await createServer()
  })
  afterEach(async () => { await server.close() })

  it('returns disabled safe defaults and revision zero when no flag setting exists', async () => {
    const response = await server.inject({ method: 'GET', url: '/api/user/ai-runtime' })
    expect(response.statusCode).toBe(200)
    expect(response.json().data).toMatchObject({ memory_pass: DEFAULTS, memory_pass_revision: 0 })
    expect(state.getSettingRecord).toHaveBeenCalledWith(TENANT, 'chat.memory_pass')
    expect(state.upsertSetting).not.toHaveBeenCalled()
  })

  it('returns the persisted flags and revision under the authenticated selected tenant', async () => {
    state.record = { value: FLAGS, revision: 7 }
    const response = await server.inject({ method: 'GET', url: `/api/user/ai-runtime?tenant_id=${FOREIGN_TENANT}` })
    expect(response.statusCode).toBe(200)
    expect(response.json().data).toMatchObject({ memory_pass: FLAGS, memory_pass_revision: 7 })
    expect(state.getSettingRecord).toHaveBeenCalledWith(TENANT, 'chat.memory_pass')
  })

  it('lets an admin write only the separate flag setting with actor and revision', async () => {
    const response = await server.inject({ method: 'PATCH', url: `/api/user/ai-runtime?tenant_id=${FOREIGN_TENANT}`,
      payload: { memory_pass: FLAGS, memory_pass_expected_revision: 7 } })
    expect(response.statusCode).toBe(200)
    expect(response.json().data).toMatchObject({ memory_pass: FLAGS, memory_pass_revision: 8 })
    expect(state.upsertSetting).toHaveBeenCalledTimes(1)
    expect(state.upsertSetting).toHaveBeenCalledWith(expect.objectContaining({ tenantId: TENANT,
      key: 'chat.memory_pass', value: FLAGS, expectedRevision: 7, actorId: USER,
      reason: 'chat_memory_pass_update', requestId: expect.any(String) }))
    expect(state.getSetting).not.toHaveBeenCalledWith(expect.anything(), 'ai_runtime')
  })

  it.each(['member', 'anonymous'] as const)('denies %s before persistence', async (role) => {
    state.role = role
    const response = await server.inject({ method: 'PATCH', url: '/api/user/ai-runtime',
      payload: { memory_pass: FLAGS, memory_pass_expected_revision: 0 } })
    expect(response.statusCode).toBe(role === 'member' ? 403 : 401)
    if (role === 'member') expect(response.json().code).toBe('WORKSPACE_CAPABILITY_REQUIRED')
    expect(state.upsertSetting).not.toHaveBeenCalled()
  })

  it.each([
    { memory_pass: { ...FLAGS, enabled: 'true' }, memory_pass_expected_revision: 0 },
    { memory_pass: { enabled: true, dry_run: true }, memory_pass_expected_revision: 0 },
    { memory_pass: { ...FLAGS, arbitrary_flag: true }, memory_pass_expected_revision: 0 },
    { memory_pass: FLAGS },
    { memory_pass: FLAGS, memory_pass_expected_revision: -1 },
    { memory_pass: FLAGS, memory_pass_expected_revision: 0.5 },
    { memory_pass_expected_revision: 0 },
    { memory_pass: FLAGS, memory_pass_expected_revision: 0, knowledge_generation_enabled: false },
    { memory_pass: FLAGS, memory_pass_expected_revision: 0, chat_model_activation: {
      credential_id: FOREIGN_TENANT, model: 'example', enabled: true } },
  ])('rejects malformed or mixed settings before any write: %j', async (payload) => {
    const response = await server.inject({ method: 'PATCH', url: '/api/user/ai-runtime', payload })
    expect(response.statusCode).toBe(400)
    expect(state.upsertSetting).not.toHaveBeenCalled()
  })

  it('returns the dedicated conflict code for a stale settings revision', async () => {
    state.upsertSetting.mockRejectedValueOnce(new TenantSettingMutationError('Revision changed', 'STALE_SETTING_REVISION'))
    const response = await server.inject({ method: 'PATCH', url: '/api/user/ai-runtime',
      payload: { memory_pass: FLAGS, memory_pass_expected_revision: 3 } })
    expect(response.statusCode).toBe(409)
    expect(response.json().code).toBe('CHAT_MEMORY_PASS_REVISION_CONFLICT')
    expect(state.upsertSetting).toHaveBeenCalledTimes(1)
    expect(state.upsertSetting.mock.calls[0][0].key).toBe('chat.memory_pass')
  })

  it('keeps a normal runtime-settings patch on its existing setting', async () => {
    const response = await server.inject({ method: 'PATCH', url: '/api/user/ai-runtime',
      payload: { knowledge_generation_enabled: false } })
    expect(response.statusCode).toBe(200)
    expect(response.json().data.knowledge_generation_enabled).toBe(false)
    expect(state.upsertSetting).toHaveBeenCalledTimes(1)
    expect(state.upsertSetting).toHaveBeenCalledWith(expect.objectContaining({ tenantId: TENANT,
      key: 'ai_runtime', value: expect.objectContaining({ knowledge_generation_enabled: false }) }))
  })

  it('stores the tool surface for the authenticated tenant and returns its effective value', async () => {
    const response = await server.inject({ method: 'PATCH', url: `/api/user/ai-runtime?tenant_id=${FOREIGN_TENANT}`,
      payload: { chat_tool_surface: 'two_rail' } })
    expect(response.statusCode).toBe(200)
    expect(response.json().data.chat_tool_surface).toBe('two_rail')
    expect(state.upsertSetting).toHaveBeenCalledWith(expect.objectContaining({ tenantId: TENANT,
      actorId: USER, key: 'ai_runtime', value: expect.objectContaining({ chat_tool_surface: 'two_rail' }) }))
  })

  it.each(['member', 'anonymous'] as const)('denies a tool-surface change by %s before persistence', async role => {
    state.role = role
    const response = await server.inject({ method: 'PATCH', url: '/api/user/ai-runtime',
      payload: { chat_tool_surface: 'two_rail' } })
    expect(response.statusCode).toBe(role === 'member' ? 403 : 401)
    expect(state.upsertSetting).not.toHaveBeenCalled()
  })

})
