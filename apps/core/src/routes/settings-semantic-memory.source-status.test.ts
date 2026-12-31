import Fastify, { type preHandlerHookHandler } from 'fastify'
import { describe, expect, it, vi } from 'vitest'

import {
  settingsSemanticMemoryRoutes,
  type SettingsSemanticMemoryCoverageReader,
  type SettingsSemanticMemoryRouteService,
} from './settings-semantic-memory'

const TENANT = '11111111-1111-4111-8111-111111111111'
const STATUS_PATH = '/api/settings/semantic-memory/source-status'

const unusedService: SettingsSemanticMemoryRouteService = {
  getEffective: vi.fn(),
  update: vi.fn(),
}

const allowRead: preHandlerHookHandler = async () => {}

async function buildServer(input: {
  coverage?: SettingsSemanticMemoryCoverageReader
  tenantId?: string | null
}) {
  const fastify = Fastify()
  fastify.addHook('onRequest', async (request) => {
    // Stands in for the auth middleware that establishes verified tenant context.
    request.tenantId = input.tenantId === undefined ? TENANT : (input.tenantId ?? undefined)
  })
  await fastify.register(settingsSemanticMemoryRoutes, {
    service: unusedService,
    ...(input.coverage ? { coverage: input.coverage } : {}),
    readGuard: allowRead,
    mutationGuard: allowRead,
    canManage: () => false,
  })
  return fastify
}

describe('Semantic Memory source status route', () => {
  it('serves the content-safe coverage snapshot for the active tenant', async () => {
    const readTenant = vi.fn().mockResolvedValue({
      forcePartial: true,
      stale: true,
      limitations: ['SOURCE_COVERAGE_EXPANDING', 'SOURCE_REPROCESS_REQUIRED'],
    })
    const fastify = await buildServer({ coverage: { readTenant } })

    const response = await fastify.inject({ method: 'GET', url: STATUS_PATH })

    expect(response.statusCode).toBe(200)
    expect(response.json()).toEqual({
      force_partial: true,
      stale: true,
      limitations: ['SOURCE_COVERAGE_EXPANDING', 'SOURCE_REPROCESS_REQUIRED'],
    })
    // Tenant scope comes from verified request context, never from the client.
    expect(readTenant).toHaveBeenCalledWith({ tenantId: TENANT })
    expect(response.headers['cache-control']).toBe('private, no-store')
    await fastify.close()
  })

  it('reports a fully covered tenant without inventing limitations', async () => {
    const fastify = await buildServer({
      coverage: {
        readTenant: async () => ({ forcePartial: false, stale: false, limitations: [] }),
      },
    })

    const response = await fastify.inject({ method: 'GET', url: STATUS_PATH })

    expect(response.json()).toEqual({ force_partial: false, stale: false, limitations: [] })
    await fastify.close()
  })

  it('fails closed instead of answering complete when the coverage read breaks', async () => {
    const fastify = await buildServer({
      coverage: {
        readTenant: async () => {
          throw new Error('coverage unavailable')
        },
      },
    })

    const response = await fastify.inject({ method: 'GET', url: STATUS_PATH })

    // The one untruthful answer a status surface must never give is a clean snapshot produced by
    // its own failure.
    expect(response.statusCode).toBe(503)
    expect(response.json()).toMatchObject({ code: 'SEMANTIC_SOURCE_COVERAGE_UNAVAILABLE' })
    await fastify.close()
  })

  it('requires an active tenant', async () => {
    const readTenant = vi.fn()
    const fastify = await buildServer({ coverage: { readTenant }, tenantId: null })

    const response = await fastify.inject({ method: 'GET', url: STATUS_PATH })

    expect(response.statusCode).toBe(400)
    expect(response.json()).toMatchObject({ code: 'ACTIVE_TENANT_REQUIRED' })
    expect(readTenant).not.toHaveBeenCalled()
    await fastify.close()
  })

  it('leaves the endpoint unregistered when no coverage owner is supplied', async () => {
    const fastify = await buildServer({})

    const response = await fastify.inject({ method: 'GET', url: STATUS_PATH })

    // Better a missing surface than one that answers without a coverage owner behind it.
    expect(response.statusCode).toBe(404)
    await fastify.close()
  })
})
