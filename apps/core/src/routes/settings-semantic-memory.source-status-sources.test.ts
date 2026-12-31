import Fastify, { type preHandlerHookHandler } from 'fastify'
import { describe, expect, it, vi } from 'vitest'

import { semanticMemorySourceStatusListResponseSchema } from '@sara/contracts'
import { requireWorkspaceSettingsRead } from '../middleware/settingsCapabilities'
import {
  settingsSemanticMemoryRoutes,
  type SettingsSemanticMemoryCoverageReader,
  type SettingsSemanticMemoryRouteService,
} from './settings-semantic-memory'

/**
 * The per-family source-status endpoint (`AU5 C13-b1`).
 *
 * The web client for this path shipped with C6 and has been answering 404 ever since. These tests
 * pin the two things that matter about closing that gap: the response parses as the contract the
 * client already validates against, and a broken read never comes back looking clean.
 */

const TENANT = '11111111-1111-4111-8111-111111111111'
const SOURCES_PATH = '/api/settings/semantic-memory/source-status/sources'

const unusedService: SettingsSemanticMemoryRouteService = {
  getEffective: vi.fn(),
  update: vi.fn(),
}

const allowRead: preHandlerHookHandler = async () => {}

const aggregateOnly: SettingsSemanticMemoryCoverageReader = {
  readTenant: vi.fn(async () => ({ forcePartial: false, stale: false, limitations: [] })),
}

function coverageWith(
  readTenantSources: NonNullable<SettingsSemanticMemoryCoverageReader['readTenantSources']>
): SettingsSemanticMemoryCoverageReader {
  return { ...aggregateOnly, readTenantSources }
}

async function buildServer(input: {
  coverage?: SettingsSemanticMemoryCoverageReader
  tenantId?: string | null
}) {
  const fastify = Fastify()
  fastify.addHook('onRequest', async (request) => {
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

describe('Semantic Memory per-family source status route', () => {
  it('serves an envelope the shipped client contract accepts', async () => {
    const fastify = await buildServer({
      coverage: coverageWith(async () => [
        {
          sourceFamily: 'email_message',
          adapterState: 'registered',
          admissionEnabled: true,
          coverageState: 'scanning',
          controlState: 'active',
          limitationCodes: ['SOURCE_COVERAGE_SCANNING'],
          historyStartAt: '2026-08-01T00:00:00.000Z',
          historyEndAt: null,
          updatedAt: '2026-09-06T04:00:00.000Z',
          admissionRevision: 3,
        },
        {
          sourceFamily: 'email_attachment',
          adapterState: 'registered',
          admissionEnabled: false,
          coverageState: 'idle',
          controlState: 'active',
          limitationCodes: [],
          historyStartAt: null,
          historyEndAt: null,
          updatedAt: null,
          admissionRevision: null,
        },
      ]),
    })

    const response = await fastify.inject({ method: 'GET', url: SOURCES_PATH })
    expect(response.statusCode).toBe(200)
    const parsed = semanticMemorySourceStatusListResponseSchema.parse(response.json())
    expect(parsed.schema).toBe('sara.semantic-memory-source-status-list.v1')
    expect(parsed.sources.map((source) => source.source_family)).toEqual([
      'email_message',
      'email_attachment',
    ])
    expect(parsed.sources[0]?.admission_revision).toBe(3)
    expect(parsed.sources[1]?.updated_at).toBeNull()
    await fastify.close()
  })

  it('carries no count, hash, or source identifier beyond the family constant', async () => {
    const fastify = await buildServer({
      coverage: coverageWith(async () => [
        {
          sourceFamily: 'chat',
          adapterState: 'existing_compatibility',
          admissionEnabled: true,
          coverageState: 'current',
          controlState: 'active',
          limitationCodes: [],
          historyStartAt: null,
          historyEndAt: null,
          updatedAt: '2026-09-06T04:00:00.000Z',
          admissionRevision: 1,
        },
      ]),
    })

    const response = await fastify.inject({ method: 'GET', url: SOURCES_PATH })
    const body = response.body
    for (const forbidden of ['count', 'hash', 'digest', 'object_ref', 'account_id', 'tenant_id']) {
      expect(body).not.toContain(forbidden)
    }
    expect(response.headers['cache-control']).toBe('private, no-store')
    await fastify.close()
  })

  it('answers 503 rather than an empty list when the read breaks', async () => {
    const fastify = await buildServer({
      coverage: coverageWith(async () => {
        throw new Error('checkpoint read failed')
      }),
    })

    const response = await fastify.inject({ method: 'GET', url: SOURCES_PATH })
    expect(response.statusCode).toBe(503)
    expect(response.json()).toMatchObject({ code: 'SEMANTIC_SOURCE_COVERAGE_UNAVAILABLE' })
    await fastify.close()
  })

  it('requires an active tenant', async () => {
    const fastify = await buildServer({
      tenantId: null,
      coverage: coverageWith(async () => []),
    })

    const response = await fastify.inject({ method: 'GET', url: SOURCES_PATH })
    expect(response.statusCode).toBe(400)
    expect(response.json()).toMatchObject({ code: 'ACTIVE_TENANT_REQUIRED' })
    await fastify.close()
  })

  it('answers an ordinary member 403 through the real capability guard', async () => {
    /*
     * The route is registered with `requireWorkspaceSettingsRead` in server.ts:556. Every other
     * case here stubs the guard open, so this is the one test that proves the real one denies.
     *
     * `user` is the ordinary tenant role: `TenantRole` is `admin | user | viewer | platform_admin`
     * (`services/TenantAccessService.ts:5`) and the guard grants only `role === 'admin'`
     * (`middleware/settingsCapabilities.ts:35`), so `user` is exactly the member it must refuse.
     */
    const fastify = Fastify()
    fastify.addHook('onRequest', async (request) => {
      request.tenantId = TENANT
      request.tenantRole = 'user'
      request.isPlatformAdmin = false
      request.user = {
        id: 'member-a',
        email: 'member-a@example.test',
        tenant_id: TENANT,
        tenant_role: 'user',
        role: 'user',
        is_platform_admin: false,
      }
    })
    await fastify.register(settingsSemanticMemoryRoutes, {
      service: unusedService,
      coverage: coverageWith(async () => []),
      readGuard: requireWorkspaceSettingsRead,
      mutationGuard: requireWorkspaceSettingsRead,
      canManage: () => false,
    })

    const response = await fastify.inject({ method: 'GET', url: SOURCES_PATH })
    expect(response.statusCode).toBe(403)
    expect(response.json()).toMatchObject({
      code: 'WORKSPACE_CAPABILITY_REQUIRED',
      capability: 'workspace.ai_runtime.read',
    })
    await fastify.close()
  })

  it('lets a workspace admin through the real capability guard', async () => {
    const fastify = Fastify()
    fastify.addHook('onRequest', async (request) => {
      request.tenantId = TENANT
      request.tenantRole = 'admin'
      request.isPlatformAdmin = false
      request.user = {
        id: 'admin-a',
        email: 'admin-a@example.test',
        tenant_id: TENANT,
        tenant_role: 'admin',
        role: 'admin',
        is_platform_admin: false,
      }
    })
    await fastify.register(settingsSemanticMemoryRoutes, {
      service: unusedService,
      coverage: coverageWith(async () => []),
      readGuard: requireWorkspaceSettingsRead,
      mutationGuard: requireWorkspaceSettingsRead,
      canManage: () => true,
    })

    const response = await fastify.inject({ method: 'GET', url: SOURCES_PATH })
    expect(response.statusCode).toBe(200)
    expect(response.json()).toMatchObject({ sources: [] })
    await fastify.close()
  })

  it('stays unregistered when the injected reader cannot answer per family', async () => {
    const fastify = await buildServer({ coverage: aggregateOnly })
    const response = await fastify.inject({ method: 'GET', url: SOURCES_PATH })
    // Unregistered beats an untruthful empty list: the client renders 404 as "not wired here".
    expect(response.statusCode).toBe(404)
    await fastify.close()
  })
})
