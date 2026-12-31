import type { PluginListResponse } from '@sara/contracts'
import Fastify, { type FastifyReply, type FastifyRequest } from 'fastify'
import { afterEach, describe, expect, it, vi } from 'vitest'

const auth = vi.hoisted(() => ({
  tenantId: '00000000-0000-4000-8000-000000000001' as string | undefined,
  authenticated: true,
}))

vi.mock('../middleware/auth', () => ({
  requireAuth: async (request: FastifyRequest, reply: FastifyReply) => {
    if (!auth.authenticated) return reply.status(401).send({ error: 'Unauthorized' })
    request.tenantId = auth.tenantId
  },
}))

import {
  InvalidPluginListCursorError,
  type PluginCatalogListingPort,
} from '../plugins/catalog/listing'
import { pluginRoutes, type PluginRoutesOptions } from './plugins'

function emptyResponse(limit = 50): PluginListResponse {
  return {
    schema: 'sara.plugins.list.v1',
    state: 'available',
    scope: { kind: 'tenant', tenant_id: '00000000-0000-4000-8000-000000000001' },
    items: [],
    page: { limit, next_cursor: null },
  }
}

const apps: Array<ReturnType<typeof Fastify>> = []

async function appWith(
  listing: PluginCatalogListingPort,
  logLines?: string[],
  navigation?: PluginRoutesOptions['navigation']
) {
  const app = Fastify(
    logLines
      ? {
          logger: {
            stream: { write: (line: string) => logLines.push(line) },
          },
        }
      : undefined
  )
  apps.push(app)
  await pluginRoutes(app, { listing, ...(navigation ? { navigation } : {}) })
  await app.ready()
  return app
}

afterEach(async () => {
  auth.tenantId = '00000000-0000-4000-8000-000000000001'
  auth.authenticated = true
  await Promise.all(apps.splice(0).map((app) => app.close()))
})

describe('GET /api/plugins', () => {
  it('uses only the authenticated request tenant and returns a measured empty result', async () => {
    const list = vi.fn().mockResolvedValue(emptyResponse())
    const app = await appWith({ list })

    const response = await app.inject({ method: 'GET', url: '/api/plugins' })

    expect(response.statusCode).toBe(200)
    expect(response.json()).toEqual(emptyResponse())
    expect(list).toHaveBeenCalledWith({
      tenantId: '00000000-0000-4000-8000-000000000001',
      limit: 50,
      cursor: undefined,
    })
  })

  it('rejects client tenant input and invalid limits without calling the listing', async () => {
    const list = vi.fn()
    const app = await appWith({ list })

    const tenant = await app.inject({ method: 'GET', url: '/api/plugins?tenant_id=other' })
    const limit = await app.inject({ method: 'GET', url: '/api/plugins?limit=101' })

    expect(tenant.statusCode).toBe(400)
    expect(limit.statusCode).toBe(400)
    expect(list).not.toHaveBeenCalled()
  })

  it('requires the active tenant selected by authentication', async () => {
    auth.tenantId = undefined
    const list = vi.fn()
    const app = await appWith({ list })

    const response = await app.inject({ method: 'GET', url: '/api/plugins' })

    expect(response.statusCode).toBe(400)
    expect(response.json()).toEqual({
      error: { code: 'ACTIVE_TENANT_REQUIRED', message: 'An active tenant is required.' },
    })
    expect(list).not.toHaveBeenCalled()
  })

  it('maps invalid opaque cursors to 400 and hides unexpected failures', async () => {
    const invalidApp = await appWith({
      list: vi.fn().mockRejectedValue(new InvalidPluginListCursorError()),
    })
    const invalid = await invalidApp.inject({ method: 'GET', url: '/api/plugins?cursor=bad' })
    expect(invalid.statusCode).toBe(400)

    const logLines: string[] = []
    const secret = 'api_key=private-plugin-key-123456'
    const failedApp = await appWith(
      { list: vi.fn().mockRejectedValue(new Error(secret)) },
      logLines
    )
    const failed = await failedApp.inject({ method: 'GET', url: '/api/plugins' })
    expect(failed.statusCode).toBe(500)
    expect(failed.json()).toEqual({
      error: { code: 'PLUGIN_LIST_FAILED', message: 'Unable to list plugins.' },
    })
    expect(failed.body).not.toContain(secret)
    expect(logLines.join('')).not.toContain(secret)
    expect(logLines.join('')).toContain('Error')
  })
})

describe('GET /api/plugins/installations/surfaces', () => {
  const entry = {
    installationId: '00000000-0000-4000-8000-0000000000aa',
    pluginName: 'SARA Dev Control',
    pluginSlug: 'dev-control',
    surface: {
      id: 'sessions',
      title: 'plugins.devControl.surfaces.sessions',
      entry: '/dev-control/sessions',
      kind: 'page',
    },
    surfaceGranted: true,
  }

  it('answers 401 without a session and never reads installations', async () => {
    auth.authenticated = false
    const listNavigationEntries = vi.fn()
    const app = await appWith({ list: vi.fn() }, undefined, { listNavigationEntries })

    const response = await app.inject({ method: 'GET', url: '/api/plugins/installations/surfaces' })

    expect(response.statusCode).toBe(401)
    expect(listNavigationEntries).not.toHaveBeenCalled()
  })

  it('reads only the session tenant, ignoring a tenant in the query', async () => {
    const listNavigationEntries = vi.fn().mockResolvedValue([entry])
    const app = await appWith({ list: vi.fn() }, undefined, { listNavigationEntries })

    const response = await app.inject({
      method: 'GET',
      url: '/api/plugins/installations/surfaces?tenantId=00000000-0000-4000-8000-000000000009',
    })

    expect(response.statusCode).toBe(200)
    expect(response.json()).toEqual({ entries: [entry] })
    expect(listNavigationEntries).toHaveBeenCalledWith({
      tenantId: '00000000-0000-4000-8000-000000000001',
    })
  })

  it('requires an active tenant and hides unexpected failures', async () => {
    auth.tenantId = undefined
    const listNavigationEntries = vi.fn()
    const app = await appWith({ list: vi.fn() }, undefined, { listNavigationEntries })
    const noTenant = await app.inject({ method: 'GET', url: '/api/plugins/installations/surfaces' })
    expect(noTenant.statusCode).toBe(400)
    expect(listNavigationEntries).not.toHaveBeenCalled()

    auth.tenantId = '00000000-0000-4000-8000-000000000001'
    listNavigationEntries.mockRejectedValue(new Error('connection refused at 10.0.0.1'))
    const failed = await app.inject({ method: 'GET', url: '/api/plugins/installations/surfaces' })
    expect(failed.statusCode).toBe(500)
    expect(failed.body).not.toContain('10.0.0.1')
  })
})
