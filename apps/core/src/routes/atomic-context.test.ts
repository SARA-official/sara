import type { FastifyReply, FastifyRequest } from 'fastify'
import Fastify from 'fastify'
import { describe, expect, it, vi } from 'vitest'
import type {
  AtomicContextReader,
  AtomicContextResponse,
} from '../services/atomic-units/AtomicContextService'
import {
  ATOMIC_UNIT_EFFECTIVE_ROLLOUT_SCHEMA,
  type AtomicUnitEffectiveRollout,
} from '../services/atomic-units/AtomicUnitRolloutService'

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

import { atomicContextRoutes } from './atomic-context'

const tenantId = '10000000-0000-4000-8000-000000000001'
const objectRefId = '10000000-0000-4000-8000-000000000003'
const hash = (value: number) => value.toString(16).padStart(2, '0').repeat(32)

function response(): AtomicContextResponse {
  return {
    schema: 'sara.atomic-context-result.v1',
    status: 'unknown',
    subject_refs: [
      {
        object_ref_id: objectRefId,
        object_type: 'initiative',
        object_id: 'initiative-1',
      },
    ],
    units: [],
    contradictions: [],
    coverage: {
      status: 'unavailable',
      scanned_head_count: 0,
      returned_head_count: 0,
      current_unit_count: 0,
      contradiction_count: 0,
      evidence_ref_count: 0,
      omitted_head_count: 0,
      omitted_assertion_count: 0,
      continuation_available: false,
      scan_bound_reached: false,
      prepared_requirements: [],
      missing_sources: [],
      limitations: ['PREPARED_GENERATION_MISSING'],
    },
    freshness: {
      state: 'unknown',
      basis: 'source_version_and_prepared_generation',
      latest_head_updated_at: null,
      oldest_source_observed_at: null,
    },
    missing_source_state: 'none',
    omissions: {
      total_count: 0,
      policy_filtered_count: 0,
      missing_source_count: 0,
      lineage_bound_exceeded_count: 0,
      incomplete_head_count: 0,
      invalid_contradiction_count: 0,
      contract_rejected_count: 0,
      contract_rejected_head_count: 0,
      contract_rejected_assertion_count: 0,
      contested_assertion_count: 0,
    },
    omitted_count: 0,
    continuation_ref: null,
    unit_set_hash: hash(1),
    prepared_generation: {
      state: 'missing',
      generation_ref: hash(2),
      latest_generation_number: null,
      requirements: [],
      omitted_count: 0,
    },
    limitations: ['PREPARED_GENERATION_MISSING'],
  }
}

function reader(result: AtomicContextResponse | undefined): AtomicContextReader {
  return { read: vi.fn().mockResolvedValue(result) }
}

function effectiveRollout(
  overrides: Partial<AtomicUnitEffectiveRollout> = {}
): AtomicUnitEffectiveRollout {
  return {
    schema: ATOMIC_UNIT_EFFECTIVE_ROLLOUT_SCHEMA,
    tenant_id: tenantId,
    capability_id: 'atomic-context.read',
    capability_version: '1.0.0',
    stage: 'default',
    enabled: true,
    shadow_evaluation_enabled: true,
    fixture_evaluation_enabled: false,
    materialization_enabled: true,
    consumer_read_enabled: true,
    fallback_allowed: false,
    emergency_disabled: false,
    decision_id: 'decision-1',
    decision_revision: '1',
    scorecard_id: 'scorecard-1',
    scorecard_input_hash: 'hash-1',
    state: 'decision_applied',
    reason: 'Test rollout',
    ...overrides,
  }
}

function routeOptions(service: AtomicContextReader) {
  return {
    createService: () => service,
    rollout: {
      getEffectiveRollout: vi.fn(async (key: { capability_id: string }) =>
        effectiveRollout({ capability_id: key.capability_id })
      ),
    },
  }
}

describe('atomic context route', () => {
  it('requires an authenticated tenant and user', async () => {
    const service = reader(response())
    const app = Fastify()
    await app.register(atomicContextRoutes, routeOptions(service))

    const result = await app.inject({ method: 'GET', url: `/api/atomic-context/${objectRefId}` })

    expect(result.statusCode).toBe(401)
    expect(service.read).not.toHaveBeenCalled()
    await app.close()
  })

  it('forwards only bounded canonical selectors and returns the validated contract', async () => {
    const service = reader(response())
    const app = Fastify()
    await app.register(atomicContextRoutes, routeOptions(service))

    const result = await app.inject({
      method: 'GET',
      url: `/api/atomic-context/${objectRefId}?tenant_id=${tenantId}&limit=10&after=${hash(9)}&label_keys=alpha,beta,alpha`,
      headers: { 'x-test-tenant-id': tenantId },
    })

    expect(result.statusCode).toBe(200)
    expect(service.read).toHaveBeenCalledWith({
      tenant_id: tenantId,
      user_id: '10000000-0000-4000-8000-000000000002',
      object_ref_id: objectRefId,
      profile: 'current',
      limit: 10,
      after: hash(9),
      label_keys: ['alpha', 'beta'],
    })
    expect(result.json()).toMatchObject({
      status: 'ok',
      atomic_context: { schema: 'sara.atomic-context-result.v1' },
    })
    await app.close()
  })

  it('rejects malformed cursors and unknown query parameters before the service call', async () => {
    const service = reader(response())
    const app = Fastify()
    await app.register(atomicContextRoutes, routeOptions(service))

    const malformed = await app.inject({
      method: 'GET',
      url: `/api/atomic-context/${objectRefId}?after=not-a-hash`,
      headers: { 'x-test-tenant-id': tenantId },
    })
    const unknown = await app.inject({
      method: 'GET',
      url: `/api/atomic-context/${objectRefId}?raw_source=true`,
      headers: { 'x-test-tenant-id': tenantId },
    })

    expect(malformed.statusCode).toBe(400)
    expect(unknown.statusCode).toBe(400)
    expect(service.read).not.toHaveBeenCalled()
    await app.close()
  })

  it('returns the same not-found response for missing and policy-hidden objects', async () => {
    const service = reader(undefined)
    const app = Fastify()
    await app.register(atomicContextRoutes, routeOptions(service))

    const result = await app.inject({
      method: 'GET',
      url: `/api/atomic-context/${objectRefId}`,
      headers: { 'x-test-tenant-id': tenantId },
    })

    expect(result.statusCode).toBe(404)
    expect(result.json()).toEqual({
      error: { code: 'NOT_FOUND', message: 'Atomic context not found' },
    })
    await app.close()
  })

  it('returns a typed read failure when the context reader throws instead of reporting not found', async () => {
    const service = reader(response())
    vi.mocked(service.read).mockRejectedValue(new Error('backing view unavailable'))
    const app = Fastify()
    await app.register(atomicContextRoutes, routeOptions(service))

    const result = await app.inject({
      method: 'GET',
      url: `/api/atomic-context/${objectRefId}`,
      headers: { 'x-test-tenant-id': tenantId },
    })

    expect(result.statusCode).toBe(500)
    expect(result.json()).toEqual({
      error: {
        code: 'ATOMIC_CONTEXT_READ_FAILED',
        message: 'Atomic context could not be read safely',
      },
    })
    expect(result.json().error).not.toBeNull()
    await app.close()
  })

  it('fails closed when a reader violates the canonical response contract', async () => {
    const service = reader({
      ...response(),
      units: [{ raw_source_payload: 'must not escape' }],
    } as unknown as AtomicContextResponse)
    const app = Fastify()
    await app.register(atomicContextRoutes, routeOptions(service))

    const result = await app.inject({
      method: 'GET',
      url: `/api/atomic-context/${objectRefId}`,
      headers: { 'x-test-tenant-id': tenantId },
    })

    expect(result.statusCode).toBe(500)
    expect(result.json()).toEqual({
      error: {
        code: 'ATOMIC_CONTEXT_CONTRACT_FAILED',
        message: 'Atomic context could not be read safely',
      },
    })
    expect(result.body).not.toContain('raw_source_payload')
    await app.close()
  })

  it('fails closed before reading context when the exact capability is not enabled', async () => {
    const service = reader(response())
    const getEffectiveRollout = vi.fn(async (key) =>
      effectiveRollout({
        capability_id: key.capability_id,
        stage: 'disabled',
        enabled: false,
        shadow_evaluation_enabled: false,
        consumer_read_enabled: false,
        decision_id: null,
        decision_revision: null,
        scorecard_id: null,
        scorecard_input_hash: null,
        state: 'decision_missing',
        reason: 'No governed rollout decision exists.',
      })
    )
    const app = Fastify()
    await app.register(atomicContextRoutes, {
      createService: () => service,
      rollout: { getEffectiveRollout },
    })

    const result = await app.inject({
      method: 'GET',
      url: `/api/atomic-context/${objectRefId}`,
      headers: { 'x-test-tenant-id': tenantId },
    })

    expect(result.statusCode).toBe(403)
    expect(result.json()).toEqual({
      error: {
        code: 'ATOMIC_CONTEXT_DISABLED',
        message: 'Atomic context is not enabled for this tenant.',
        rollout: {
          state: 'decision_missing',
          stage: 'disabled',
          reason: 'No governed rollout decision exists.',
        },
      },
    })
    expect(getEffectiveRollout).toHaveBeenCalledWith({
      tenant_id: tenantId,
      capability_id: 'atomic-context.read.profile.current',
      capability_version: '1.0.0',
    })
    expect(service.read).not.toHaveBeenCalled()
    await app.close()
  })
})
