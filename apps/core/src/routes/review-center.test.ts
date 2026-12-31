import Fastify, { type FastifyReply, type FastifyRequest } from 'fastify'
import { describe, expect, it, vi } from 'vitest'

import type { AuthUser } from '../middleware/auth'
import type { ReviewCenterOverview } from '../services/review-center/contracts'
import { ReviewCenterSigningError } from '../services/review-center/ReviewCenterSigner'
import {
  reviewCenterRoutes,
  type ReviewCenterActionService,
  type ReviewCenterKeyManager,
} from './review-center'

const TENANT_A = '11111111-1111-4111-8111-111111111111'
const TENANT_B = '22222222-2222-4222-8222-222222222222'

function overview(): ReviewCenterOverview {
  return {
    schema: 'sara.review-center.overview.v1',
    generatedAt: '2026-07-15T10:00:00.000Z',
    status: 'blocked',
    statusLabel: 'Review evidence unavailable',
    counts: {
      reviewBatches: 0,
      reviewItemsAwaitingDecision: 0,
      qualitySummaries: 0,
      qualityPassing: 0,
      qualityNeedingAttention: 0,
      qualityBlocked: 0,
      activeEvaluations: 0,
      evaluationArtifacts: 0,
      capabilitiesAvailable: 0,
      capabilitiesEmergencyDisabled: 0,
    },
    qualitySummaries: [],
    limitations: ['Human review batches are not available in this read-only foundation.'],
    nextActions: [
      {
        kind: 'review_limitations',
        label: 'Review limitations',
        description: 'Resolve missing evidence through the canonical evaluation workflow.',
      },
    ],
  }
}

async function testAuth(request: FastifyRequest, reply: FastifyReply): Promise<void> {
  const role = request.headers['x-test-role']
  if (typeof role !== 'string') {
    await reply.status(401).send({ error: 'Unauthorized' })
    return
  }

  const isPlatformAdmin = role === 'platform-admin'
  const tenantRole = role === 'tenant-admin' ? 'admin' : 'user'
  const resolvedTenantId =
    isPlatformAdmin && typeof request.headers['x-sara-tenant-id'] === 'string'
      ? request.headers['x-sara-tenant-id']
      : TENANT_A
  const user: AuthUser = {
    id: '33333333-3333-4333-8333-333333333333',
    email: 'reviewer@example.invalid',
    tenant_id: resolvedTenantId,
    tenant_role: tenantRole,
    role: tenantRole,
    is_platform_admin: isPlatformAdmin,
  }

  request.user = user
  request.tenantId = resolvedTenantId
  request.tenantRole = tenantRole
  request.isPlatformAdmin = isPlatformAdmin
}

function actionService(): ReviewCenterActionService {
  return {
    listQueue: vi.fn(async () => ({ ok: true }) as never),
    getItem: vi.fn(async () => ({ ok: true }) as never),
    saveDraft: vi.fn(async () => ({ ok: true }) as never),
    finalizeItem: vi.fn(async () => ({ ok: true }) as never),
    previewBulk: vi.fn(async () => ({ ok: true }) as never),
    confirmBulk: vi.fn(async () => ({ ok: true }) as never),
    materializeAvailable: vi.fn(async () => ({
      discoveredCount: 0,
      registeredCount: 0,
      alreadyPresentCount: 0,
      failedCount: 0,
      failures: [],
      limitations: ['AU3/M11 discovery is not available.'],
    })),
    getEvaluationHandoffSummary: vi.fn(async () => ({
      schema: 'sara.review-center.evaluation-handoff-summary.v1' as const,
      counts: {
        total: 0,
        pending: 0,
        processing: 0,
        materialized: 0,
        blocked: 0,
        error: 0,
      },
      issues: [],
    })),
    processEvaluationHandoffs: vi.fn(async () => ({
      processedCount: 0,
      materializedCount: 0,
      blockedCount: 0,
      errorCount: 0,
      summary: {
        schema: 'sara.review-center.evaluation-handoff-summary.v1' as const,
        counts: {
          total: 0,
          pending: 0,
          processing: 0,
          materialized: 0,
          blocked: 0,
          error: 0,
        },
        issues: [],
      },
    })),
    registerBatch: vi.fn(
      async () =>
        ({
          id: '44444444-4444-4444-8444-444444444444',
          status: 'open',
          revision: 1,
        }) as never
    ),
  }
}

function keyService(): ReviewCenterKeyManager {
  const metadata = {
    id: '55555555-5555-4555-8555-555555555555',
    reviewerUserId: '66666666-6666-4666-8666-666666666666',
    keyId: 'reviewer-key-v1',
    keyVersion: 1,
    algorithm: 'ed25519' as const,
    publicKeyFingerprint: 'a'.repeat(64),
    createdAt: '2026-07-15T10:00:00.000Z',
    revokedAt: null,
    revocationReason: null,
  }
  return {
    list: vi.fn(async () => [metadata]),
    enroll: vi.fn(async () => metadata),
    revoke: vi.fn(async () => ({
      ...metadata,
      revokedAt: '2026-07-15T11:00:00.000Z',
      revocationReason: 'Rotation complete.',
    })),
  }
}

async function buildApp(
  getOverview = vi.fn(async () => overview()),
  actions = actionService(),
  keys = keyService()
) {
  const app = Fastify()
  await app.register(reviewCenterRoutes, {
    authPreHandler: testAuth,
    overviewService: { getOverview },
    actionService: actions,
    keyService: keys,
  })
  return { app, getOverview, actions, keys }
}

describe('reviewCenterRoutes', () => {
  it('allows a tenant administrator to read the resolved tenant overview', async () => {
    const { app, getOverview } = await buildApp()

    const response = await app.inject({
      method: 'GET',
      url: '/api/review-center/overview',
      headers: { 'x-test-role': 'tenant-admin' },
    })

    expect(response.statusCode).toBe(200)
    expect(getOverview).toHaveBeenCalledWith({ tenantId: TENANT_A })
    await app.close()
  })

  it('uses the middleware-resolved cross-tenant scope for a platform administrator', async () => {
    const { app, getOverview } = await buildApp()

    const response = await app.inject({
      method: 'GET',
      url: '/api/review-center/overview',
      headers: {
        'x-test-role': 'platform-admin',
        'x-sara-tenant-id': TENANT_B,
      },
    })

    expect(response.statusCode).toBe(200)
    expect(getOverview).toHaveBeenCalledWith({ tenantId: TENANT_B })
    await app.close()
  })

  it('fails closed for a normal tenant member', async () => {
    const { app, getOverview } = await buildApp()

    const response = await app.inject({
      method: 'GET',
      url: '/api/review-center/overview',
      headers: { 'x-test-role': 'member' },
    })

    expect(response.statusCode).toBe(403)
    expect(getOverview).not.toHaveBeenCalled()
    await app.close()
  })

  it('requires authentication before reading tenant-scoped data', async () => {
    const { app, getOverview } = await buildApp()

    const response = await app.inject({
      method: 'GET',
      url: '/api/review-center/overview',
    })

    expect(response.statusCode).toBe(401)
    expect(getOverview).not.toHaveBeenCalled()
    await app.close()
  })

  it('wires the tenant-scoped queue, item, draft, finalize, and bulk contracts', async () => {
    const { app, actions } = await buildApp()
    const itemId = '77777777-7777-4777-8777-777777777777'
    const previewId = '88888888-8888-4888-8888-888888888888'
    const headers = { 'x-test-role': 'tenant-admin' }
    const calls = [
      app.inject({ method: 'GET', url: '/api/review-center/queue?limit=25', headers }),
      app.inject({ method: 'GET', url: `/api/review-center/items/${itemId}`, headers }),
      app.inject({
        method: 'PUT',
        url: `/api/review-center/items/${itemId}/draft`,
        headers,
        payload: { decision: 'incorrect', notes: '', changes: '', revision: '1.aaaaaaaaaaaa' },
      }),
      app.inject({
        method: 'POST',
        url: `/api/review-center/items/${itemId}/finalize`,
        headers,
        payload: {
          decision: 'incorrect',
          notes: '',
          changes: '',
          revision: '1.aaaaaaaaaaaa',
          idempotencyKey: 'finalize-route-1',
        },
      }),
      app.inject({
        method: 'POST',
        url: '/api/review-center/bulk/preview',
        headers,
        payload: { itemIds: [itemId], decision: 'incorrect', notes: '', changes: '' },
      }),
      app.inject({
        method: 'POST',
        url: '/api/review-center/bulk/confirm',
        headers,
        payload: {
          previewId,
          revision: '1.bbbbbbbbbbbb',
          idempotencyKey: 'bulk-route-1',
        },
      }),
    ]

    const responses = await Promise.all(calls)

    expect(responses.map((response) => response.statusCode)).toEqual([200, 200, 200, 200, 200, 200])
    expect(actions.confirmBulk).toHaveBeenCalledWith(
      expect.objectContaining({ previewId, revision: '1.bbbbbbbbbbbb' })
    )
    await app.close()
  })

  it('restricts registration and reviewer-key management to platform administrators', async () => {
    const { app, actions, keys } = await buildApp()
    const refs = {
      packetSourceRef: 'tool-broker-artifact:99999999-9999-4999-8999-999999999999',
      reviewerPacketSourceRef: 'tool-broker-artifact:99999999-9999-4999-8999-999999999999',
      policySourceRef: 'tool-broker-artifact:99999999-9999-4999-8999-999999999999',
    }
    const denied = await app.inject({
      method: 'POST',
      url: '/api/review-center/batches/register',
      headers: { 'x-test-role': 'tenant-admin' },
      payload: refs,
    })
    const registered = await app.inject({
      method: 'POST',
      url: `/api/admin/review-center/tenants/${TENANT_B}/batches/register`,
      headers: { 'x-test-role': 'platform-admin', 'x-sara-tenant-id': TENANT_B },
      payload: { ...refs, reason: 'Register validated review evidence.' },
    })
    const enrolled = await app.inject({
      method: 'POST',
      url: '/api/review-center/reviewer-keys/enroll',
      headers: { 'x-test-role': 'platform-admin', 'x-sara-tenant-id': TENANT_B },
      payload: {
        reviewerUserId: '66666666-6666-4666-8666-666666666666',
        rotateExisting: false,
      },
    })
    const listed = await app.inject({
      method: 'GET',
      url: '/api/review-center/reviewer-keys',
      headers: { 'x-test-role': 'platform-admin', 'x-sara-tenant-id': TENANT_B },
    })
    const revoked = await app.inject({
      method: 'POST',
      url: '/api/review-center/reviewer-keys/55555555-5555-4555-8555-555555555555/revoke',
      headers: { 'x-test-role': 'platform-admin', 'x-sara-tenant-id': TENANT_B },
      payload: { reason: 'Rotation complete.' },
    })

    expect(denied.statusCode).toBe(403)
    expect(registered.statusCode).toBe(201)
    expect(actions.registerBatch).toHaveBeenCalledWith(
      expect.objectContaining({
        tenantId: TENANT_B,
        platformAudit: expect.objectContaining({
          actorUserId: '33333333-3333-4333-8333-333333333333',
          targetTenantId: TENANT_B,
          operation: 'review_center.batch.register',
          reason: 'Register validated review evidence.',
        }),
      })
    )
    expect(enrolled.statusCode).toBe(201)
    expect(listed.statusCode).toBe(200)
    expect(revoked.statusCode).toBe(200)
    expect(keys.enroll).toHaveBeenCalledWith(expect.objectContaining({ tenantId: TENANT_B }))
    expect(keys.list).toHaveBeenCalledWith({ tenantId: TENANT_B })
    expect(keys.revoke).toHaveBeenCalledWith(expect.objectContaining({ tenantId: TENANT_B }))
    expect(`${enrolled.body}${listed.body}${revoked.body}`).not.toMatch(/private|encrypted|pem/i)
    await app.close()
  })

  it('fails closed for unauthenticated and non-admin action requests', async () => {
    const { app, actions } = await buildApp()
    const unauthenticated = await app.inject({
      method: 'GET',
      url: '/api/review-center/queue',
    })
    const member = await app.inject({
      method: 'POST',
      url: '/api/review-center/materialize',
      headers: { 'x-test-role': 'member' },
      payload: { limit: 10 },
    })

    expect(unauthenticated.statusCode).toBe(401)
    expect(member.statusCode).toBe(403)
    expect(actions.listQueue).not.toHaveBeenCalled()
    expect(actions.materializeAvailable).not.toHaveBeenCalled()
    await app.close()
  })

  it('keeps every reviewer-key and explicit batch endpoint platform-only', async () => {
    const { app, actions, keys } = await buildApp()
    const headers = { 'x-test-role': 'tenant-admin' }
    const sourceRef = 'tool-broker-artifact:99999999-9999-4999-8999-999999999999'
    const responses = await Promise.all([
      app.inject({ method: 'GET', url: '/api/review-center/reviewer-keys', headers }),
      app.inject({
        method: 'POST',
        url: '/api/review-center/reviewer-keys/enroll',
        headers,
        payload: {
          reviewerUserId: '66666666-6666-4666-8666-666666666666',
          rotateExisting: false,
        },
      }),
      app.inject({
        method: 'POST',
        url: '/api/review-center/reviewer-keys/55555555-5555-4555-8555-555555555555/revoke',
        headers,
        payload: { reason: 'No longer authorized.' },
      }),
      app.inject({
        method: 'POST',
        url: '/api/review-center/batches/register',
        headers,
        payload: {
          packetSourceRef: sourceRef,
          reviewerPacketSourceRef: sourceRef,
          policySourceRef: sourceRef,
        },
      }),
    ])

    expect(responses.map((response) => response.statusCode)).toEqual([403, 403, 403, 403])
    expect(keys.list).not.toHaveBeenCalled()
    expect(keys.enroll).not.toHaveBeenCalled()
    expect(keys.revoke).not.toHaveBeenCalled()
    expect(actions.registerBatch).not.toHaveBeenCalled()
    await app.close()
  })

  it('uses only the authenticated tenant scope for queue and materialization actions', async () => {
    const { app, actions } = await buildApp()
    const tenantHeaders = {
      'x-test-role': 'tenant-admin',
      'x-sara-tenant-id': TENANT_B,
    }
    const platformHeaders = {
      'x-test-role': 'platform-admin',
      'x-sara-tenant-id': TENANT_B,
    }

    expect(
      (await app.inject({ method: 'GET', url: '/api/review-center/queue', headers: tenantHeaders }))
        .statusCode
    ).toBe(200)
    expect(
      (
        await app.inject({
          method: 'POST',
          url: `/api/admin/review-center/tenants/${TENANT_B}/materialize`,
          headers: platformHeaders,
          payload: { limit: 10, reason: 'Discover validated review evidence.' },
        })
      ).statusCode
    ).toBe(200)
    expect(actions.listQueue).toHaveBeenCalledWith(expect.objectContaining({ tenantId: TENANT_A }))
    expect(actions.materializeAvailable).toHaveBeenCalledWith(
      expect.objectContaining({
        tenantId: TENANT_B,
        limit: 10,
        platformAudit: expect.objectContaining({
          actorUserId: '33333333-3333-4333-8333-333333333333',
          targetTenantId: TENANT_B,
          operation: 'review_center.materialize',
          reason: 'Discover validated review evidence.',
        }),
      })
    )
    await app.close()
  })

  it('rejects platform mutations on workspace endpoints without calling services', async () => {
    const { app, actions } = await buildApp()
    const headers = { 'x-test-role': 'platform-admin', 'x-sara-tenant-id': TENANT_B }

    const materialize = await app.inject({
      method: 'POST',
      url: '/api/review-center/materialize',
      headers,
      payload: { limit: 10 },
    })
    const handoff = await app.inject({
      method: 'POST',
      url: '/api/review-center/evaluation-handoffs/process',
      headers,
      payload: { limit: 5 },
    })
    const legacyBatch = await app.inject({
      method: 'POST',
      url: '/api/review-center/batches/register',
      headers,
      payload: {
        packetSourceRef: 'tool-broker-artifact:99999999-9999-4999-8999-999999999999',
        reviewerPacketSourceRef: 'tool-broker-artifact:99999999-9999-4999-8999-999999999999',
        policySourceRef: 'tool-broker-artifact:99999999-9999-4999-8999-999999999999',
      },
    })

    expect(materialize.statusCode).toBe(409)
    expect(handoff.statusCode).toBe(409)
    expect(legacyBatch.statusCode).toBe(410)
    expect(actions.materializeAvailable).not.toHaveBeenCalled()
    expect(actions.processEvaluationHandoffs).not.toHaveBeenCalled()
    expect(actions.registerBatch).not.toHaveBeenCalled()
    await app.close()
  })

  it('fails closed for forged, missing-reason, and non-platform Admin mutation requests', async () => {
    const { app, actions } = await buildApp()
    const platformHeaders = {
      'x-test-role': 'platform-admin',
      'x-sara-tenant-id': TENANT_B,
    }
    const forged = await app.inject({
      method: 'POST',
      url: `/api/admin/review-center/tenants/${TENANT_A}/materialize`,
      headers: platformHeaders,
      payload: { limit: 10, reason: 'Attempt a mismatched target.' },
    })
    const missingReason = await app.inject({
      method: 'POST',
      url: `/api/admin/review-center/tenants/${TENANT_B}/materialize`,
      headers: platformHeaders,
      payload: { limit: 10 },
    })
    const tenantAdmin = await app.inject({
      method: 'POST',
      url: `/api/admin/review-center/tenants/${TENANT_A}/materialize`,
      headers: { 'x-test-role': 'tenant-admin', 'x-sara-tenant-id': TENANT_A },
      payload: { limit: 10, reason: 'Tenant admins cannot enter the platform boundary.' },
    })

    expect(forged.statusCode).toBe(400)
    expect(forged.json()).toMatchObject({ error: { code: 'REVIEW_TARGET_MISMATCH' } })
    expect(missingReason.statusCode).toBe(400)
    expect(tenantAdmin.statusCode).toBe(403)
    expect(actions.materializeAvailable).not.toHaveBeenCalled()
    await app.close()
  })

  it('passes exact platform handoff actor, target, request, operation, and reason evidence', async () => {
    const { app, actions } = await buildApp()
    const response = await app.inject({
      method: 'POST',
      url: `/api/admin/review-center/tenants/${TENANT_B}/evaluation-handoffs/process`,
      headers: { 'x-test-role': 'platform-admin', 'x-sara-tenant-id': TENANT_B },
      payload: { limit: 5, reason: 'Retry incomplete canonical handoffs.' },
    })

    expect(response.statusCode).toBe(200)
    expect(actions.processEvaluationHandoffs).toHaveBeenCalledWith({
      tenantId: TENANT_B,
      limit: 5,
      platformAudit: expect.objectContaining({
        actorUserId: '33333333-3333-4333-8333-333333333333',
        targetTenantId: TENANT_B,
        operation: 'review_center.evaluation_handoffs.process',
        reason: 'Retry incomplete canonical handoffs.',
        requestId: expect.any(String),
      }),
    })
    await app.close()
  })

  it('shows and retries durable evaluation handoffs within the authenticated tenant', async () => {
    const { app, actions } = await buildApp()
    const headers = { 'x-test-role': 'tenant-admin' }

    const status = await app.inject({
      method: 'GET',
      url: '/api/review-center/evaluation-handoffs',
      headers,
    })
    const processed = await app.inject({
      method: 'POST',
      url: '/api/review-center/evaluation-handoffs/process',
      headers,
      payload: { limit: 5 },
    })

    expect(status.statusCode).toBe(200)
    expect(processed.statusCode).toBe(200)
    expect(actions.getEvaluationHandoffSummary).toHaveBeenCalledWith({ tenantId: TENANT_A })
    expect(actions.processEvaluationHandoffs).toHaveBeenCalledWith({
      tenantId: TENANT_A,
      limit: 5,
    })
    await app.close()
  })

  it('returns the stable reviewer-membership enrollment error instead of a generic 500', async () => {
    const keys = keyService()
    ;(keys.enroll as ReturnType<typeof vi.fn>).mockRejectedValue(
      new ReviewCenterSigningError(
        'REVIEWER_TENANT_MEMBERSHIP_REQUIRED',
        'The reviewer must belong to the selected tenant.'
      )
    )
    const { app } = await buildApp(
      vi.fn(async () => overview()),
      actionService(),
      keys
    )

    const response = await app.inject({
      method: 'POST',
      url: '/api/review-center/reviewer-keys/enroll',
      headers: { 'x-test-role': 'platform-admin', 'x-sara-tenant-id': TENANT_B },
      payload: {
        reviewerUserId: '66666666-6666-4666-8666-666666666666',
        rotateExisting: false,
      },
    })

    expect(response.statusCode).toBe(422)
    expect(response.json()).toMatchObject({
      error: { code: 'REVIEWER_TENANT_MEMBERSHIP_REQUIRED' },
    })
    await app.close()
  })

  it('serves reviewer keys on the platform path and marks the tenant path deprecated', async () => {
    const { app } = await buildApp()
    const headers = { 'x-test-role': 'platform-admin', 'x-sara-tenant-id': TENANT_B }

    const canonical = await app.inject({
      method: 'GET',
      url: '/api/admin/review-center/reviewer-keys',
      headers,
    })
    expect(canonical.statusCode).toBe(200)
    // The canonical path carries no deprecation signal.
    expect(canonical.headers.deprecation).toBeUndefined()

    const alias = await app.inject({
      method: 'GET',
      url: '/api/review-center/reviewer-keys',
      headers,
    })
    expect(alias.statusCode).toBe(200)
    expect(alias.headers.deprecation).toBe('true')
    expect(alias.headers.link).toBe(
      '</api/admin/review-center/reviewer-keys>; rel="successor-version"'
    )
    // Same answer on both paths: the alias is a marker, not a different behaviour.
    expect(alias.json()).toEqual(canonical.json())

    await app.close()
  })

  it('keeps the platform gate on the relocated paths', async () => {
    const { app } = await buildApp()
    const headers = { 'x-test-role': 'tenant-admin', 'x-sara-tenant-id': TENANT_B }

    const canonical = await app.inject({
      method: 'GET',
      url: '/api/admin/review-center/reviewer-keys',
      headers,
    })
    const alias = await app.inject({
      method: 'GET',
      url: '/api/review-center/reviewer-keys',
      headers,
    })

    expect(canonical.statusCode).toBe(403)
    expect(alias.statusCode).toBe(403)

    await app.close()
  })
})
