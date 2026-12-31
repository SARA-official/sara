import { beforeEach, describe, expect, it, vi } from 'vitest'
import Fastify from 'fastify'
import type { FastifyReply, FastifyRequest } from 'fastify'

const poolMocks = vi.hoisted(() => ({ db: {}, getStrict: vi.fn() }))
vi.mock('../config/platform-admin-pool', async () => {
  const actual = await vi.importActual<typeof import('../config/platform-admin-pool')>(
    '../config/platform-admin-pool'
  )
  return { ...actual, getPlatformAdminDatabaseStrict: poolMocks.getStrict }
})
import { PlatformAdminPoolUnavailableError } from '../config/platform-admin-pool'

const serviceMocks = vi.hoisted(() => ({
  getWorkerRuntimeSettings: vi.fn(),
  updateWorkerRuntimeSettings: vi.fn(),
  normalizeWorkerRuntimePatch: vi.fn((value: unknown) => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      throw new Error('invalid payload')
    }
    const payload = value as Record<string, unknown>
    if ('UNKNOWN_SETTING' in payload) {
      throw new Error('unknown setting')
    }
    if (
      Array.isArray(payload.SARA_WORKER_ENABLED_QUEUES) &&
      payload.SARA_WORKER_ENABLED_QUEUES.length === 0
    ) {
      throw new Error('empty queue gate')
    }
    return payload
  }),
}))

const canaryMocks = vi.hoisted(() => ({
  getAdminState: vi.fn(),
  applyOperation: vi.fn(),
}))

vi.mock('../services/PlatformRuntimeSettingsService', () => ({
  normalizeWorkerRuntimePatch: serviceMocks.normalizeWorkerRuntimePatch,
  PlatformRuntimeSettingsService: vi.fn(function () {
    return {
      getWorkerRuntimeSettings: serviceMocks.getWorkerRuntimeSettings,
      updateWorkerRuntimeSettings: serviceMocks.updateWorkerRuntimeSettings,
    }
  }),
}))

vi.mock('../settings/HeartbeatEmailCanarySettingsService', () => ({
  HeartbeatEmailCanarySettingsService: vi.fn(function () {
    return {
      getAdminState: canaryMocks.getAdminState,
      applyOperation: canaryMocks.applyOperation,
    }
  }),
}))

vi.mock('../middleware/auth', async () => {
  // Only the transport half is faked. isPlatformAdmin and assertPlatformAdmin stay real, so this
  // route test exercises the same privilege decision production makes -- the previous mock
  // asserted `role === 'platform_admin'`, which is not the rule the product uses.
  const actual = await vi.importActual<typeof import('../middleware/auth')>('../middleware/auth')
  return {
    ...actual,
    requireAuth: async (request: FastifyRequest, reply: FastifyReply) => {
      const userHeader = request.headers['x-test-user']
      if (userHeader !== '1') {
        return reply.status(401).send({ error: 'Unauthorized' })
      }

      const tenantId = '11111111-1111-4111-8111-111111111111'
      request.tenantId = tenantId
      request.user = {
        id: '22222222-2222-4222-8222-222222222222',
        email: 'operator@example.invalid',
        tenant_id: tenantId,
        is_platform_admin: request.headers['x-test-platform-admin'] === '1',
      }
    },
  }
})

import { adminRuntimeSettingsRoutes } from './admin-runtime-settings'

async function buildApp() {
  const app = Fastify()
  await app.register(adminRuntimeSettingsRoutes)
  return app
}

function runtimeSettingsPayload() {
  return {
    key: 'worker_runtime',
    version: 1,
    revision: 4,
    settings: {
      SARA_WORKER_ENABLED_QUEUES: ['heartbeat_tick', 'connector'],
      DAM_JOB_RUNNER_ENABLED: false,
    },
    effective_settings: {
      SARA_WORKER_ENABLED_QUEUES: ['heartbeat_tick', 'connector'],
      HEARTBEAT_ENABLED_LANES: ['connector.fetch'],
      DAM_JOB_RUNNER_ENABLED: false,
    },
    effective_env: {
      SARA_WORKER_ENABLED_QUEUES: 'heartbeat_tick,connector',
      HEARTBEAT_ENABLED_LANES: 'connector.fetch',
      DAM_JOB_RUNNER_ENABLED: 'false',
    },
    fields: [],
    updated_at: '2026-07-04T10:00:00.000Z',
    runtime: {
      worker: null,
      core: null,
    },
  }
}

function canaryStatePayload() {
  return {
    key: 'heartbeat.email_canary',
    version: 1,
    revision: 1,
    status: 'prepared',
    rollout_id: '33333333-3333-4333-8333-333333333333',
    target_tenant_id: '11111111-1111-4111-8111-111111111111',
    selection_policy: 'newest_spam_pending_v1',
    stage_ceiling: 'spam',
    cohort: {
      count: 1,
      hash: `sha256:${'a'.repeat(64)}`,
      message_ids: ['44444444-4444-4444-8444-444444444444'],
    },
    prepared_at: '2026-08-23T20:00:00.000Z',
    activated_at: null,
    expires_at: '2026-08-23T22:00:00.000Z',
    killed_at: null,
    updated_at: '2026-08-23T20:00:00.000Z',
    invalid_reason: null,
  }
}

describe('admin runtime settings routes', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    poolMocks.getStrict.mockReturnValue({ db: poolMocks.db, mode: 'role' })
    serviceMocks.getWorkerRuntimeSettings.mockResolvedValue(runtimeSettingsPayload())
    serviceMocks.updateWorkerRuntimeSettings.mockImplementation(async ({ patch }) => ({
      ...runtimeSettingsPayload(),
      settings: patch,
    }))
    canaryMocks.getAdminState.mockResolvedValue(canaryStatePayload())
    canaryMocks.applyOperation.mockResolvedValue(canaryStatePayload())
  })

  it('rejects unauthenticated requests', async () => {
    const app = await buildApp()

    const response = await app.inject({
      method: 'GET',
      url: '/api/admin/runtime-settings/worker',
    })

    expect(response.statusCode).toBe(401)
    expect(serviceMocks.getWorkerRuntimeSettings).not.toHaveBeenCalled()
    await app.close()
  })

  it('rejects non-platform admins', async () => {
    const app = await buildApp()

    const response = await app.inject({
      method: 'GET',
      url: '/api/admin/runtime-settings/worker',
      headers: { 'x-test-user': '1' },
    })

    expect(response.statusCode).toBe(403)
    expect(serviceMocks.getWorkerRuntimeSettings).not.toHaveBeenCalled()
    await app.close()
  })

  it('rejects runtime mutations from tenant admins', async () => {
    const app = await buildApp()

    const response = await app.inject({
      method: 'PATCH',
      url: '/api/admin/runtime-settings/worker',
      headers: { 'x-test-user': '1' },
      payload: {
        values: { DAM_JOB_RUNNER_ENABLED: false },
        expected_revision: 4,
        reason: 'Tenant admin must not change platform runtime',
      },
    })

    expect(response.statusCode).toBe(403)
    expect(serviceMocks.updateWorkerRuntimeSettings).not.toHaveBeenCalled()
    await app.close()
  })

  it('returns runtime settings for platform admins without secret material', async () => {
    const app = await buildApp()

    const response = await app.inject({
      method: 'GET',
      url: '/api/admin/runtime-settings/worker',
      headers: { 'x-test-user': '1', 'x-test-platform-admin': '1' },
    })
    const body = response.json()

    expect(response.statusCode).toBe(200)
    expect(body).toMatchObject({
      key: 'worker_runtime',
      version: 1,
      settings: {
        SARA_WORKER_ENABLED_QUEUES: ['heartbeat_tick', 'connector'],
        DAM_JOB_RUNNER_ENABLED: false,
      },
    })
    expect(JSON.stringify(body).toLowerCase()).not.toContain('refresh_token')
    expect(JSON.stringify(body).toLowerCase()).not.toContain('password')
    expect(JSON.stringify(body).toLowerCase()).not.toContain('client_secret')
    await app.close()
  })

  it('validates patches before calling the update service', async () => {
    const app = await buildApp()

    const response = await app.inject({
      method: 'PATCH',
      url: '/api/admin/runtime-settings/worker',
      headers: { 'x-test-user': '1', 'x-test-platform-admin': '1' },
      payload: {
        values: { SARA_WORKER_ENABLED_QUEUES: [] },
        expected_revision: 4,
        reason: 'Test invalid queues',
      },
    })

    expect(response.statusCode).toBe(400)
    expect(serviceMocks.updateWorkerRuntimeSettings).not.toHaveBeenCalled()
    await app.close()
  })

  it('updates runtime settings with the authenticated platform-admin actor id', async () => {
    const app = await buildApp()
    const patch = {
      SARA_WORKER_ENABLED_QUEUES: ['heartbeat_tick', 'connector'],
      DAM_JOB_RUNNER_ENABLED: null,
    }

    const response = await app.inject({
      method: 'PATCH',
      url: '/api/admin/runtime-settings/worker',
      headers: { 'x-test-user': '1', 'x-test-platform-admin': '1' },
      payload: {
        values: patch,
        expected_revision: 4,
        reason: 'Adjust platform worker queues',
      },
    })

    expect(response.statusCode).toBe(200)
    expect(response.json().settings).toEqual(patch)
    expect(serviceMocks.updateWorkerRuntimeSettings).toHaveBeenCalledWith({
      patch,
      actorId: '22222222-2222-4222-8222-222222222222',
      expectedRevision: 4,
      reason: 'Adjust platform worker queues',
      requestId: expect.any(String),
    })
    await app.close()
  })

  it('requires a reason and expected revision for runtime mutations', async () => {
    const app = await buildApp()
    const response = await app.inject({
      method: 'PATCH',
      url: '/api/admin/runtime-settings/worker',
      headers: { 'x-test-user': '1', 'x-test-platform-admin': '1' },
      payload: { values: { DAM_JOB_RUNNER_ENABLED: false } },
    })

    expect(response.statusCode).toBe(400)
    expect(serviceMocks.updateWorkerRuntimeSettings).not.toHaveBeenCalled()
    await app.close()
  })

  it('maps stale revisions to conflict', async () => {
    serviceMocks.updateWorkerRuntimeSettings.mockRejectedValueOnce(
      Object.assign(new Error('Setting revision changed'), { code: 'STALE_SETTING_REVISION' })
    )
    const app = await buildApp()
    const response = await app.inject({
      method: 'PATCH',
      url: '/api/admin/runtime-settings/worker',
      headers: { 'x-test-user': '1', 'x-test-platform-admin': '1' },
      payload: {
        values: { DAM_JOB_RUNNER_ENABLED: false },
        expected_revision: 3,
        reason: 'Disable runner during incident',
      },
    })

    expect(response.statusCode).toBe(409)
    expect(response.json()).toMatchObject({ code: 'STALE_SETTING_REVISION' })
    await app.close()
  })

  it('requires a platform admin to read the Heartbeat email canary', async () => {
    const app = await buildApp()

    const response = await app.inject({
      method: 'GET',
      url: '/api/admin/runtime-settings/heartbeat-email-canary',
      headers: { 'x-test-user': '1' },
    })

    expect(response.statusCode).toBe(403)
    expect(canaryMocks.getAdminState).not.toHaveBeenCalled()
    await app.close()
  })

  it('returns exact cohort membership only from the platform-admin canary endpoint', async () => {
    const app = await buildApp()

    const response = await app.inject({
      method: 'GET',
      url: '/api/admin/runtime-settings/heartbeat-email-canary',
      headers: { 'x-test-user': '1', 'x-test-platform-admin': '1' },
    })

    expect(response.statusCode).toBe(200)
    expect(response.json()).toEqual(canaryStatePayload())
    expect(canaryMocks.getAdminState).toHaveBeenCalledTimes(1)
    await app.close()
  })

  it('strictly validates bounded prepare operations before calling the canary service', async () => {
    const app = await buildApp()

    const response = await app.inject({
      method: 'PATCH',
      url: '/api/admin/runtime-settings/heartbeat-email-canary',
      headers: { 'x-test-user': '1', 'x-test-platform-admin': '1' },
      payload: {
        operation: 'prepare',
        operation_id: '33333333-3333-4333-8333-333333333333',
        target_tenant_id: '11111111-1111-4111-8111-111111111111',
        cohort_size: 51,
        expected_revision: 0,
        reason: 'This cohort exceeds the hard maximum',
        unexpected_authority: true,
      },
    })

    expect(response.statusCode).toBe(400)
    expect(canaryMocks.applyOperation).not.toHaveBeenCalled()
    await app.close()
  })

  it('applies a canary operation with authenticated actor and request identity', async () => {
    const app = await buildApp()
    const operation = {
      operation: 'prepare',
      operation_id: '33333333-3333-4333-8333-333333333333',
      target_tenant_id: '11111111-1111-4111-8111-111111111111',
      expected_revision: 0,
      reason: 'Prepare the bounded inbound email cohort',
    }

    const response = await app.inject({
      method: 'PATCH',
      url: '/api/admin/runtime-settings/heartbeat-email-canary',
      headers: { 'x-test-user': '1', 'x-test-platform-admin': '1' },
      payload: operation,
    })

    expect(response.statusCode).toBe(200)
    expect(canaryMocks.applyOperation).toHaveBeenCalledWith({
      operation: {
        ...operation,
        cohort_size: 25,
        ttl_seconds: 7200,
      },
      actorId: '22222222-2222-4222-8222-222222222222',
      requestId: expect.any(String),
    })
    await app.close()
  })

  it('maps stale revisions and terminal canary controls to conflict', async () => {
    canaryMocks.applyOperation.mockRejectedValueOnce(
      Object.assign(new Error('The canary was killed'), {
        code: 'HEARTBEAT_EMAIL_CANARY_KILLED',
      })
    )
    const app = await buildApp()

    const response = await app.inject({
      method: 'PATCH',
      url: '/api/admin/runtime-settings/heartbeat-email-canary',
      headers: { 'x-test-user': '1', 'x-test-platform-admin': '1' },
      payload: {
        operation: 'activate',
        operation_id: '55555555-5555-4555-8555-555555555555',
        expected_revision: 2,
        reason: 'Killed rollout cannot reactivate',
      },
    })

    expect(response.statusCode).toBe(409)
    expect(response.json()).toMatchObject({ code: 'HEARTBEAT_EMAIL_CANARY_KILLED' })
    await app.close()
  })
})

it('returns a visible 503 when the strict administrator pool is unavailable', async () => {
  poolMocks.getStrict.mockImplementation(() => {
    throw new PlatformAdminPoolUnavailableError()
  })
  const app = await buildApp()
  try {
    const response = await app.inject({
      method: 'GET',
      url: '/api/admin/runtime-settings/worker',
      headers: { 'x-test-user': '1', 'x-test-platform-admin': '1' },
    })
    expect(response.statusCode).toBe(503)
    expect(response.json()).toMatchObject({
      code: 'PLATFORM_ADMIN_POOL_UNAVAILABLE',
      error: expect.stringContaining('PLATFORM_ADMIN_DATABASE_URL'),
    })
  } finally {
    await app.close()
  }
})
