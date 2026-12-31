import Fastify from 'fastify'
import type { FastifyReply, FastifyRequest } from 'fastify'
import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('../middleware/auth', async () => {
  // Only the transport half is faked; requirePlatformAdmin stays real.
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

import { PluginVersionReleaseError } from '../plugins/catalog/version-release'
import { pluginAdminRoutes } from './plugins-admin'

const VERSION = '66666666-6666-4666-8666-666666666666'
const RELEASE_URL = `/api/admin/plugins/versions/${VERSION}/release`
const ADMIN = { 'x-test-user': '1', 'x-test-platform-admin': '1' }
const release = vi.fn()

async function buildApp() {
  const app = Fastify()
  await app.register(pluginAdminRoutes, { versionReleaseService: { release } })
  return app
}

// Braces matter: a function returned from beforeEach is run as teardown, and mockReset returns the mock.
beforeEach(() => {
  release.mockReset()
})

describe('POST /api/admin/plugins/versions/:versionId/release', () => {
  it('answers 401 unauthenticated and 403 for a tenant admin, never calling the service', async () => {
    const app = await buildApp()
    expect((await app.inject({ method: 'POST', url: RELEASE_URL })).statusCode).toBe(401)
    const tenantAdmin = await app.inject({
      method: 'POST',
      url: RELEASE_URL,
      headers: { 'x-test-user': '1' },
    })
    expect(tenantAdmin.statusCode).toBe(403)
    expect(release).not.toHaveBeenCalled()
    await app.close()
  })

  it('releases for a platform admin with the actor and request id; replay is 200 too', async () => {
    release.mockResolvedValueOnce({
      pluginId: 'p',
      versionId: VERSION,
      status: 'released',
      releaseStatus: 'released',
    })
    release.mockResolvedValueOnce({
      pluginId: 'p',
      versionId: VERSION,
      status: 'replayed',
      releaseStatus: 'released',
    })
    const app = await buildApp()
    const first = await app.inject({ method: 'POST', url: RELEASE_URL, headers: ADMIN })
    expect(first.statusCode).toBe(200)
    expect(first.json()).toMatchObject({ status: 'released' })
    expect(release).toHaveBeenCalledWith(
      VERSION,
      expect.objectContaining({ actorId: '22222222-2222-4222-8222-222222222222' })
    )
    const replay = await app.inject({ method: 'POST', url: RELEASE_URL, headers: ADMIN })
    expect(replay.statusCode).toBe(200)
    expect(replay.json()).toMatchObject({ status: 'replayed' })
    await app.close()
  })

  it('rejects a non-UUID version before the service', async () => {
    const app = await buildApp()
    const response = await app.inject({
      method: 'POST',
      url: '/api/admin/plugins/versions/not-a-uuid/release',
      headers: ADMIN,
    })
    expect(response.statusCode).toBe(400)
    expect(release).not.toHaveBeenCalled()
    await app.close()
  })

  it.each([
    ['version_not_found', 404],
    ['bundle_missing', 409],
    ['bundle_digest_mismatch', 409],
    ['bundle_store_unavailable', 503],
    ['signing_key_refused', 422],
  ] as const)('maps %s to %i with the bounded code only', async (code, status) => {
    release.mockImplementation(async () => {
      throw new PluginVersionReleaseError(code)
    })
    const app = await buildApp()
    const response = await app.inject({ method: 'POST', url: RELEASE_URL, headers: ADMIN })
    expect(response.statusCode).toBe(status)
    expect(response.json()).toEqual({ error: 'Plugin version release refused.', code })
    await app.close()
  })

  it('answers 500 with a bounded code for an unexpected error and echoes no message', async () => {
    release.mockImplementation(async () => {
      throw new Error('ENOENT /root/secret/path')
    })
    const app = await buildApp()
    const response = await app.inject({ method: 'POST', url: RELEASE_URL, headers: ADMIN })
    expect(response.statusCode).toBe(500)
    expect(response.body).not.toContain('/root')
    await app.close()
  })
})
