vi.mock('../services/atomic-units/AtomicUnitProductionRuntime', () => ({
  getAtomicUnitProductionRuntime: () => {
    throw new Error('runtime not used by injected inspection tests')
  },
}))
import type { FastifyReply, FastifyRequest } from 'fastify'
import Fastify from 'fastify'
import { describe, expect, it, vi } from 'vitest'

import { AtomicContextReadDisabledError } from '../services/atomic-units/AtomicContextReadCapability'
import {
  MemoryInspectionSubjectNotFoundError,
  type MemoryInspectionObjectSnapshot,
  type MemoryInspectionOverviewRow,
  type MemoryInspectionUnitsResult,
} from '../services/atomic-units/AtomicUnitMemoryInspectionService'

vi.mock('../middleware/auth', () => ({
  requireAuth: async (request: FastifyRequest, _reply: FastifyReply) => {
    const tenantId = request.headers['x-test-tenant-id']
    if (typeof tenantId !== 'string' || !tenantId.trim()) return
    request.tenantId = tenantId
    request.user = {
      id: '10000000-0000-4000-8000-000000000002',
      email: 'test@example.invalid',
      tenant_id: tenantId,
    }
  },
}))

vi.mock('../services/atomic-units/AtomicUnitMemoryInspectionService', async (importOriginal) => {
  const original =
    await importOriginal<
      typeof import('../services/atomic-units/AtomicUnitMemoryInspectionService')
    >()
  return {
    ...original,
    createAtomicUnitMemoryInspectionService: () => {
      throw new Error('production runtime must not be composed in this test')
    },
  }
})

import { memoryInspectionRoutes, type MemoryInspectionRoutesOptions } from './memory-inspection'

const tenantId = '10000000-0000-4000-8000-000000000001'
const userId = '10000000-0000-4000-8000-000000000002'
const objectId = '40000000-0000-4000-8000-000000000001'

const cachedOverviewRow: MemoryInspectionOverviewRow = {
  object_type: 'email_thread',
  object_count: 12,
  unit_count: 46,
  latest_observed_at: '2026-08-30T10:00:00.000Z',
  wiki_available: false,
}

const objectPage: MemoryInspectionObjectSnapshot = {
  stale: false,
  computed_at: '2026-11-16T09:00:00.000Z',
  total: 1,
  limit: 50,
  offset: 0,
  objects: [
    {
      object_type: 'email_thread',
      object_id: objectId,
      object_ref_id: '50000000-0000-4000-8000-000000000001',
      display_name: 'Re: Website feedback',
      unit_count: 4,
      latest_observed_at: '2026-08-30T10:00:00.000Z',
      label_keys: ['email.pending_action', 'email.commitment'],
    },
  ],
}

const unitsResult: MemoryInspectionUnitsResult = {
  subject: {
    object_type: 'contact',
    object_id: objectId,
    object_ref_id: '50000000-0000-4000-8000-000000000001',
    display_name: 'Nora Sonntag',
    wiki_available: true,
  },
  context_status: 'success',
  freshness_state: 'current',
  units: [],
  excluded_count: 0,
  omitted_count: 0,
  limitations: [],
  continuation_ref: null,
}

async function app(service: MemoryInspectionRoutesOptions['service']) {
  const fastify = Fastify()
  await fastify.register(memoryInspectionRoutes, { service, authorize: async () => undefined })
  return fastify
}

describe('memoryInspectionRoutes', () => {
  it('serves the per-type cachedOverview for the authenticated tenant', async () => {
    const cachedOverview = vi.fn(async () => ({
      object_types: [cachedOverviewRow],
      stale: false,
      computed_at: '2026-11-03T11:00:00.000Z',
    }))
    const fastify = await app({
      cachedOverview,
      cachedObjects: vi.fn(),
      readObjectUnits: vi.fn(),
    })
    const response = await fastify.inject({
      method: 'GET',
      url: '/api/knowledge/memory/overview',
      headers: { 'x-test-tenant-id': tenantId },
    })
    expect(response.statusCode).toBe(200)
    expect(response.headers['server-timing']).toMatch(
      /memory_auth;dur=[\d.]+, memory_overview;dur=[\d.]+, total;dur=[\d.]+/
    )
    expect(response.json()).toEqual({
      status: 'ok',
      object_types: [cachedOverviewRow],
      stale: false,
      computed_at: '2026-11-03T11:00:00.000Z',
    })
    expect(cachedOverview).toHaveBeenCalledWith({ tenantId, userId })
  })

  it('serves a stale snapshot as 200 with no user-facing refresh error', async () => {
    const snapshot = { object_types: [cachedOverviewRow], stale: true, computed_at: null }
    const fastify = await app({
      cachedOverview: vi.fn(async () => snapshot),
      cachedObjects: vi.fn(),
      readObjectUnits: vi.fn(),
    })
    const response = await fastify.inject({
      method: 'GET',
      url: '/api/knowledge/memory/overview',
      headers: { 'x-test-tenant-id': tenantId },
    })
    expect(response.statusCode).toBe(200)
    expect(response.json()).toEqual({ status: 'ok', ...snapshot })
    expect(response.json().error).toBeUndefined()
  })

  it('rejects an unauthenticated read with 401 before touching the service', async () => {
    const cachedOverview = vi.fn()
    const fastify = await app({ cachedOverview, cachedObjects: vi.fn(), readObjectUnits: vi.fn() })
    const response = await fastify.inject({ method: 'GET', url: '/api/knowledge/memory/overview' })
    expect(response.statusCode).toBe(401)
    expect(cachedOverview).not.toHaveBeenCalled()
  })

  it('fails closed when fresh workspace membership is no longer valid', async () => {
    const cachedOverview = vi.fn()
    const fastify = Fastify()
    await fastify.register(memoryInspectionRoutes, {
      service: { cachedOverview, cachedObjects: vi.fn(), readObjectUnits: vi.fn() },
      authorize: async () => {
        throw new Error('membership revoked')
      },
    })
    const response = await fastify.inject({
      method: 'GET',
      url: '/api/knowledge/memory/overview',
      headers: { 'x-test-tenant-id': tenantId },
    })
    expect(response.statusCode).toBe(403)
    expect(response.json().error.code).toBe('MEMORY_ACCESS_DENIED')
    expect(cachedOverview).not.toHaveBeenCalled()
  })

  it('lists objects with units for one type, with bounded pagination', async () => {
    const cachedObjects = vi.fn(async () => objectPage)
    const fastify = await app({ cachedOverview: vi.fn(), cachedObjects, readObjectUnits: vi.fn() })
    const response = await fastify.inject({
      method: 'GET',
      url: '/api/knowledge/memory/objects/email_thread?limit=50&offset=0',
      headers: { 'x-test-tenant-id': tenantId },
    })
    expect(response.statusCode).toBe(200)
    expect(response.json()).toEqual({ status: 'ok', ...objectPage })
    expect(response.headers['server-timing']).toMatch(
      /memory_auth;dur=[\d.]+, memory_objects;dur=[\d.]+, total;dur=[\d.]+/
    )
    expect(cachedObjects).toHaveBeenCalledWith({
      tenantId,
      userId,
      objectType: 'email_thread',
      limit: 50,
      offset: 0,
    })
  })

  it('returns a cold object snapshot without treating stale as an error', async () => {
    const snapshot = { ...objectPage, objects: [], total: 0, stale: true, computed_at: null }
    const fastify = await app({
      cachedOverview: vi.fn(),
      cachedObjects: vi.fn(async () => snapshot),
      readObjectUnits: vi.fn(),
    })
    const response = await fastify.inject({
      method: 'GET',
      url: '/api/knowledge/memory/objects/contact',
      headers: { 'x-test-tenant-id': tenantId },
    })
    expect(response.statusCode).toBe(200)
    expect(response.json()).toEqual({ status: 'ok', ...snapshot })
    await fastify.close()
  })

  it('denies object snapshots before the cache read when auth or membership is missing', async () => {
    const cachedObjects = vi.fn()
    const fastify = Fastify()
    await fastify.register(memoryInspectionRoutes, {
      service: { cachedOverview: vi.fn(), cachedObjects, readObjectUnits: vi.fn() },
      authorize: async () => {
        throw new Error('membership revoked')
      },
    })
    const unauthenticated = await fastify.inject({
      method: 'GET',
      url: '/api/knowledge/memory/objects/contact',
    })
    expect(unauthenticated.statusCode).toBe(401)
    const denied = await fastify.inject({
      method: 'GET',
      url: '/api/knowledge/memory/objects/contact',
      headers: { 'x-test-tenant-id': tenantId },
    })
    expect(denied.statusCode).toBe(403)
    expect(denied.json().error.code).toBe('MEMORY_ACCESS_DENIED')
    expect(cachedObjects).not.toHaveBeenCalled()
    await fastify.close()
  })

  it('lists only the authenticated workspace subject for SARA memory', async () => {
    const cachedObjects = vi.fn(async () => objectPage)
    const fastify = await app({ cachedOverview: vi.fn(), cachedObjects, readObjectUnits: vi.fn() })
    const response = await fastify.inject({
      method: 'GET',
      url: '/api/knowledge/memory/objects/tenant?limit=50&offset=0',
      headers: { 'x-test-tenant-id': tenantId },
    })
    expect(response.statusCode).toBe(200)
    expect(cachedObjects).toHaveBeenCalledWith({
      tenantId,
      userId,
      objectType: 'tenant',
      limit: 50,
      offset: 0,
    })
  })

  it('rejects an unknown object type with 400', async () => {
    const fastify = await app({
      cachedOverview: vi.fn(),
      cachedObjects: vi.fn(),
      readObjectUnits: vi.fn(),
    })
    const response = await fastify.inject({
      method: 'GET',
      url: '/api/knowledge/memory/objects/password',
      headers: { 'x-test-tenant-id': tenantId },
    })
    expect(response.statusCode).toBe(400)
    expect(response.json().error.code).toBe('INVALID_REQUEST')
  })

  it('serves one object unit list through the service', async () => {
    const readObjectUnits = vi.fn(async () => unitsResult)
    const fastify = await app({ cachedOverview: vi.fn(), cachedObjects: vi.fn(), readObjectUnits })
    const response = await fastify.inject({
      method: 'GET',
      url: `/api/knowledge/memory/units/contact/${objectId}`,
      headers: { 'x-test-tenant-id': tenantId },
    })
    expect(response.statusCode).toBe(200)
    expect(response.json()).toMatchObject({
      status: 'ok',
      subject: { display_name: 'Nora Sonntag' },
    })
    expect(readObjectUnits).toHaveBeenCalledWith({
      tenantId,
      userId,
      objectType: 'contact',
      objectId,
      limit: 100,
      after: undefined,
    })
  })

  it('maps a missing subject to 404 and the rollout fence to 403 with its reason', async () => {
    const notFound = await app({
      cachedOverview: vi.fn(),
      cachedObjects: vi.fn(),
      readObjectUnits: vi.fn(async () => {
        throw new MemoryInspectionSubjectNotFoundError('SUBJECT_UNKNOWN')
      }),
    })
    const missing = await notFound.inject({
      method: 'GET',
      url: `/api/knowledge/memory/units/chat_thread/${objectId}`,
      headers: { 'x-test-tenant-id': tenantId },
    })
    expect(missing.statusCode).toBe(404)
    expect(missing.json().error.code).toBe('MEMORY_SUBJECT_NOT_FOUND')

    const denied = await app({
      cachedOverview: vi.fn(),
      cachedObjects: vi.fn(),
      readObjectUnits: vi.fn(async () => {
        throw new AtomicContextReadDisabledError('disabled', 'stage-0', 'decision_missing')
      }),
    })
    const forbidden = await denied.inject({
      method: 'GET',
      url: `/api/knowledge/memory/units/contact/${objectId}`,
      headers: { 'x-test-tenant-id': tenantId },
    })
    expect(forbidden.statusCode).toBe(403)
    expect(forbidden.json().error.rollout).toEqual({
      state: 'disabled',
      stage: 'stage-0',
      reason: 'decision_missing',
    })
  })

  it('answers 500 without detail when the service fails unexpectedly', async () => {
    const fastify = await app({
      cachedOverview: vi.fn(async () => {
        throw new Error('boom')
      }),
      cachedObjects: vi.fn(),
      readObjectUnits: vi.fn(),
    })
    const response = await fastify.inject({
      method: 'GET',
      url: '/api/knowledge/memory/overview',
      headers: { 'x-test-tenant-id': tenantId },
    })
    expect(response.statusCode).toBe(500)
    expect(response.json().error.code).toBe('MEMORY_READ_FAILED')
  })
})
