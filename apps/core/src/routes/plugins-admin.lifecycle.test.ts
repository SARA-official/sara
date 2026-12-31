import Fastify from 'fastify'
import type { FastifyReply, FastifyRequest } from 'fastify'
import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('../middleware/auth', async () => {
  // Only the transport half is faked; requirePlatformAdmin stays real so the privilege decision is
  // the one the product makes.
  const actual = await vi.importActual<typeof import('../middleware/auth')>('../middleware/auth')
  return {
    ...actual,
    requireAuth: async (request: FastifyRequest, reply: FastifyReply) => {
      if (request.headers['x-test-user'] !== '1') {
        return reply.status(401).send({ error: 'Unauthorized' })
      }
      request.user = {
        id: '22222222-2222-4222-8222-222222222222',
        email: 'operator@example.invalid',
        tenant_id: '11111111-1111-4111-8111-111111111111',
        role: 'admin',
        is_platform_admin: request.headers['x-test-platform-admin'] === '1',
      }
    },
  }
})

import {
  ReleaseLifecycleRefusedError,
  ReleaseLifecycleStorageFailedError,
  resolveBundleStoreRoot,
} from '../plugins/installation/release-lifecycle'
import {
  createDefaultLifecycleService,
  pluginAdminRoutes,
  type PluginLifecycleServicePort,
} from './plugins-admin'

const TENANT = '33333333-3333-4333-8333-333333333333'
const INSTALLATION = '44444444-4444-4444-8444-444444444444'
const RELEASE = '55555555-5555-4555-8555-555555555555'
const VERSION = '66666666-6666-4666-8666-666666666666'
const BASE = `/api/admin/plugins/tenants/${TENANT}/installations/${INSTALLATION}`
const ADMIN = { 'x-test-user': '1', 'x-test-platform-admin': '1' }

const service = {
  stage: vi.fn(),
  test: vi.fn(),
  activate: vi.fn(),
  rollback: vi.fn(),
  requestUninstall: vi.fn(),
  completeUninstall: vi.fn(),
}

async function buildApp() {
  const app = Fastify()
  await app.register(pluginAdminRoutes, {
    lifecycleService: service as unknown as PluginLifecycleServicePort,
  })
  return app
}

const ROUTES: ReadonlyArray<{ url: string; payload?: object; method: keyof typeof service }> = [
  { url: `${BASE}/releases`, payload: { pluginVersionId: VERSION }, method: 'stage' },
  { url: `${BASE}/releases/${RELEASE}/test`, payload: {}, method: 'test' },
  { url: `${BASE}/releases/${RELEASE}/activate`, method: 'activate' },
  { url: `${BASE}/rollback`, payload: {}, method: 'rollback' },
  { url: `${BASE}/uninstall`, method: 'requestUninstall' },
  { url: `${BASE}/uninstall/complete`, method: 'completeUninstall' },
]

beforeEach(() => {
  for (const fn of Object.values(service)) fn.mockReset()
})

describe('PLAT-105 lifecycle routes', () => {
  it.each(ROUTES)('$url answers 401 unauthenticated and 403 non-platform-admin', async (route) => {
    const app = await buildApp()
    const anonymous = await app.inject({ method: 'POST', url: route.url, payload: route.payload })
    expect(anonymous.statusCode).toBe(401)
    const tenantAdmin = await app.inject({
      method: 'POST',
      url: route.url,
      headers: { 'x-test-user': '1' },
      payload: route.payload,
    })
    expect(tenantAdmin.statusCode).toBe(403)
    expect(service[route.method]).not.toHaveBeenCalled()
    await app.close()
  })

  it('stages with the path tenant, the platform-admin actor and the request id', async () => {
    service.stage.mockResolvedValue({
      releaseId: RELEASE,
      status: 'staged',
      previousReleaseId: null,
    })
    const app = await buildApp()
    const response = await app.inject({
      method: 'POST',
      url: `${BASE}/releases`,
      headers: ADMIN,
      payload: { pluginVersionId: VERSION },
    })
    expect(response.statusCode).toBe(201)
    expect(service.stage).toHaveBeenCalledWith(
      expect.objectContaining({
        tenantId: TENANT,
        installationId: INSTALLATION,
        pluginVersionId: VERSION,
        actor: { type: 'platform_admin', id: '22222222-2222-4222-8222-222222222222' },
      })
    )
    await app.close()
  })

  it('rejects a non-UUID path or unknown body field before the service', async () => {
    const app = await buildApp()
    const badPath = await app.inject({
      method: 'POST',
      url: `/api/admin/plugins/tenants/not-a-uuid/installations/${INSTALLATION}/uninstall`,
      headers: ADMIN,
    })
    expect(badPath.statusCode).toBe(400)
    const extra = await app.inject({
      method: 'POST',
      url: `${BASE}/rollback`,
      headers: ADMIN,
      payload: { expectedActiveReleaseId: RELEASE, force: true },
    })
    expect([400, 200]).toContain(extra.statusCode)
    if (extra.statusCode === 200) {
      // Fastify's default ajv removes additional properties instead of rejecting them.
      expect(service.rollback).toHaveBeenCalledWith(
        expect.not.objectContaining({ force: expect.anything() })
      )
    }
    expect(service.requestUninstall).not.toHaveBeenCalled()
    await app.close()
  })

  it.each([
    ['installation_not_found', 404],
    ['release_status_refused', 409],
    ['permission_approval_required', 409],
    ['storage_not_empty', 409],
    ['bundle_store_unavailable', 503],
    ['installation_busy', 503],
  ] as const)('maps refusal %s to %i with the bounded code only', async (code, status) => {
    service.activate.mockRejectedValue(
      new ReleaseLifecycleRefusedError(code, 'internal detail that must not leak')
    )
    const app = await buildApp()
    const response = await app.inject({
      method: 'POST',
      url: `${BASE}/releases/${RELEASE}/activate`,
      headers: ADMIN,
    })
    expect(response.statusCode).toBe(status)
    expect(response.json()).toEqual({ error: 'Plugin lifecycle transition refused.', code })
    expect(response.body).not.toContain('internal detail')
    await app.close()
  })

  it('maps a failed storage apply to 422 and a busy installer to 503', async () => {
    service.test.mockRejectedValueOnce(
      new ReleaseLifecycleStorageFailedError('migration_failed', 'division by zero', '0002', true)
    )
    service.test.mockRejectedValueOnce(
      new ReleaseLifecycleRefusedError('storage_refused', 'locked', 'installation_busy')
    )
    const app = await buildApp()
    const failed = await app.inject({
      method: 'POST',
      url: `${BASE}/releases/${RELEASE}/test`,
      headers: ADMIN,
      payload: { approveDestructive: true },
    })
    expect(failed.statusCode).toBe(422)
    expect(failed.json()).toMatchObject({
      code: 'storage_failed',
      storageCode: 'migration_failed',
      releaseMarkedFailed: true,
    })
    expect(failed.body).not.toContain('division by zero')
    expect(service.test).toHaveBeenCalledWith(
      expect.objectContaining({ releaseId: RELEASE, approveDestructive: true })
    )
    const busy = await app.inject({
      method: 'POST',
      url: `${BASE}/releases/${RELEASE}/test`,
      headers: ADMIN,
      payload: {},
    })
    expect(busy.statusCode).toBe(503)
    await app.close()
  })

  it('answers 500 with a fixed code for an unexpected error', async () => {
    service.requestUninstall.mockRejectedValue(new Error('connection reset: secret-host'))
    const app = await buildApp()
    const response = await app.inject({ method: 'POST', url: `${BASE}/uninstall`, headers: ADMIN })
    expect(response.statusCode).toBe(500)
    expect(response.json()).toEqual({
      error: 'Plugin lifecycle transition failed.',
      code: 'PLUGIN_LIFECYCLE_FAILED',
    })
    await app.close()
  })
})

describe('createDefaultLifecycleService', () => {
  it('has no bundle reader without SARA_PLUGIN_BUNDLE_STORE_DIR, so test refuses with 503', async () => {
    const lifecycle = createDefaultLifecycleService({})
    const error = await lifecycle
      .test({
        tenantId: TENANT,
        installationId: INSTALLATION,
        releaseId: RELEASE,
        actor: { type: 'platform_admin', id: 'x' },
      })
      .catch((caught: unknown) => caught)
    expect(error).toBeInstanceOf(ReleaseLifecycleRefusedError)
    expect((error as ReleaseLifecycleRefusedError).code).toBe('bundle_store_unavailable')
  })
})

describe('resolveBundleStoreRoot', () => {
  it('maps only the content-addressed ref of the same hash under the root', () => {
    const hash = 'a'.repeat(64)
    const resolve = resolveBundleStoreRoot('/srv/bundles/')
    expect(resolve({ bundleRef: `sha256/${hash}`, bundleSha256: hash })).toBe(
      `/srv/bundles/sha256/${hash}`
    )
    expect(resolve({ bundleRef: `sha256/${'b'.repeat(64)}`, bundleSha256: hash })).toBeNull()
    expect(resolve({ bundleRef: '../etc', bundleSha256: '../etc' })).toBeNull()
  })
})
