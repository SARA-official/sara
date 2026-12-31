import Fastify, { type FastifyReply, type FastifyRequest } from 'fastify'
import { afterEach, describe, expect, it, vi } from 'vitest'

import type {
  AtomicUnitGovernedAction,
  AtomicUnitGovernedActionInput,
} from '../services/atomic-units/AtomicUnitGovernedActionCoordinator'
import { AtomicUnitGovernedActionError } from '../services/atomic-units/AtomicUnitGovernedActionCoordinator'
import { atomicUnitGovernedActionRoutes } from './atomic-unit-governed-actions'

const tenantId = '11111111-1111-4111-8111-111111111111'
const userId = '22222222-2222-4222-8222-222222222222'
const targetId = '33333333-3333-4333-8333-333333333333'
const actionId = '44444444-4444-4444-8444-444444444444'
const operationId = '55555555-5555-4555-8555-555555555555'
const servers: ReturnType<typeof Fastify>[] = []

afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.close()))
})

async function authenticated(request: FastifyRequest, _reply: FastifyReply): Promise<void> {
  request.tenantId = tenantId
  request.user = { id: userId, email: 'worker@example.test', tenant_id: tenantId }
}

function body(action: AtomicUnitGovernedAction) {
  const base = {
    scope: {
      consumer_id: 'route',
      object_family: 'contact',
      profile_id: 'default',
      label_key: 'contact.role',
      source_class: 'user',
      capability_id: 'atomic-unit-governed-actions',
      capability_version: '1',
    },
    target_kind: 'unit',
    target_id: targetId,
    request_id: `request-${action}`,
    reason_code: 'USER_REQUEST',
    expected_revision: null,
    expected_policy_revision: 'policy-revision',
    expected_head_versions: { ['a'.repeat(64)]: 1 },
    correction_text: null,
    proposed_scope: null,
    canonical_update: null,
  }
  if (action === 'confirm' || action === 'reject') {
    return {
      ...base,
      target_kind: 'candidate',
      expected_revision: 0,
      expected_policy_revision: null,
      expected_head_versions: {},
    }
  }
  if (action === 'correct') return { ...base, correction_text: '<script>untrusted</script>' }
  if (action === 'promote_scope') {
    return { ...base, proposed_scope: { object_family: 'company' } }
  }
  return base
}

async function serverWith(execute: (input: AtomicUnitGovernedActionInput) => Promise<unknown>) {
  const server = Fastify()
  servers.push(server)
  await server.register(atomicUnitGovernedActionRoutes, {
    authPreHandler: authenticated,
    operatorPreHandler: authenticated,
    createCoordinator: () => ({
      execute: async (input: AtomicUnitGovernedActionInput) => {
        await execute(input)
        return {
          schema: 'sara.atomic-unit-governed-action-result.v1',
          actionId,
          operationId,
          action: input.action,
          state: 'completed',
          semantic: { status: 'applied', staleReadsBlocked: false, details: {} },
          canonicalUpdateProposal: null,
          exactRetry: false,
        }
      },
      confirmAndExecute: async (input: AtomicUnitGovernedActionInput) => {
        await execute(input)
        return {
          schema: 'sara.atomic-unit-governed-action-result.v1',
          actionId,
          operationId,
          action: input.action,
          state: 'completed',
          semantic: { status: 'applied', staleReadsBlocked: false, details: {} },
          canonicalUpdateProposal: {
            proposalId: '66666666-6666-4666-8666-666666666666',
            status: 'executed',
            executionEvidence: {
              proposalId: '66666666-6666-4666-8666-666666666666',
              confirmationActionLogId: 'confirmation-action-log-1',
              confirmationTraceId: 'confirmation-trace-1',
              actionLogId: 'action-log-1',
              traceId: 'trace-1',
              mutationCount: 1,
              commandIntent: 'tasks.update',
            },
          },
          exactRetry: false,
        }
      },
    }),
    createRelationCandidates: () => ({ propose: vi.fn() }),
    createRetirement: () => ({ retire: vi.fn(), restore: vi.fn() }),
  })
  return server
}

describe('atomicUnitGovernedActionRoutes', () => {
  it('passes complete agent attribution only on corrections and preserves human corrections', async () => {
    const execute = vi.fn()
    const server = await serverWith(execute)
    const agentOrigin = { agent_label: 'TEST agent', approval_ref: 'TEST 1.21 S1' }
    const response = await server.inject({
      method: 'POST', url: '/api/atomic-units/governed-actions/correct',
      payload: { ...body('correct'), agent_origin: agentOrigin },
    })
    expect(response.statusCode).toBe(200)
    expect(execute).toHaveBeenLastCalledWith(expect.objectContaining({
      actorUserId: userId, tenantId, agentOrigin,
    }))
    const human = await server.inject({
      method: 'POST', url: '/api/atomic-units/governed-actions/correct', payload: body('correct'),
    })
    expect(human.statusCode).toBe(200)
    expect(execute.mock.lastCall?.[0]).not.toHaveProperty('agentOrigin')
  })

  it.each([
    ['correct', {}],
    ['correct', { agent_label: 'TEST agent' }],
    ['correct', { agent_label: 'TEST agent', approval_ref: ' ' }],
    ['correct', { agent_label: 'x'.repeat(161), approval_ref: 'TEST' }],
    ['correct', { agent_label: 'TEST', approval_ref: 'x'.repeat(201) }],
    ['correct', { agent_label: 'TEST', approval_ref: 'TEST', extra: true }],
    ['correct', null],
    ['retract', { agent_label: 'TEST', approval_ref: 'TEST' }],
  ] as const)('rejects invalid agent attribution for %s', async (action, agentOrigin) => {
    const execute = vi.fn()
    const server = await serverWith(execute)
    const response = await server.inject({
      method: 'POST', url: `/api/atomic-units/governed-actions/${action}`,
      payload: { ...body(action), agent_origin: agentOrigin },
    })
    expect(response.statusCode).toBe(400)
    expect(response.json().error.code).toBe('AU7_INVALID_REQUEST')
    expect(execute).not.toHaveBeenCalled()
  })

  it('records and reads only tenant-bound unverified AU8 snapshots through the operator surface', async () => {
    const recordUnverified = vi.fn().mockResolvedValue({
      snapshot: {
        id: targetId,
        retirementRevision: 3,
        sourceStatus: 'unknown',
        result: {
          ready: false,
          reasons: ['readiness_evidence_incomplete'],
          unknownChecks: ['backup_retention_below_35_days'],
        },
      },
      exactRetry: false,
    })
    const read = vi.fn().mockResolvedValue({
      currentRetirementRevision: 3,
      currentReadinessId: targetId,
      snapshots: [],
    })
    const server = Fastify()
    servers.push(server)
    await server.register(atomicUnitGovernedActionRoutes, {
      authPreHandler: authenticated,
      operatorPreHandler: authenticated,
      createCoordinator: () => ({ execute: vi.fn(), confirmAndExecute: vi.fn() }),
      createRelationCandidates: () => ({ propose: vi.fn() }),
      createRetirement: () => ({ retire: vi.fn(), restore: vi.fn() }),
      createReadiness: () => ({ recordUnverified, read }),
    })
    const scope = body('correct').scope
    const response = await server.inject({
      method: 'POST',
      url: '/api/atomic-units/legacy-retirement/readiness',
      payload: { scope, request_id: 'readiness-1', expected_revision: 3 },
    })
    expect(response.statusCode).toBe(200)
    expect(response.json().readiness.snapshot.result.ready).toBe(false)
    expect(recordUnverified).toHaveBeenCalledWith({
      scope: {
        tenantId,
        consumerId: scope.consumer_id,
        objectFamily: scope.object_family,
        profileId: scope.profile_id,
        labelKey: scope.label_key,
        sourceClass: scope.source_class,
        capabilityId: scope.capability_id,
        capabilityVersion: scope.capability_version,
      },
      requestId: 'readiness-1',
      expectedRevision: 3,
      actorId: userId,
    })
    const query = new URLSearchParams(scope).toString()
    const readResponse = await server.inject({
      method: 'GET',
      url: `/api/atomic-units/legacy-retirement/readiness?${query}`,
    })
    expect(readResponse.statusCode).toBe(200)
    expect(read).toHaveBeenCalledWith(expect.objectContaining({ tenantId }))

    const forged = await server.inject({
      method: 'POST',
      url: '/api/atomic-units/legacy-retirement/readiness',
      payload: {
        scope: { ...scope, tenant_id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' },
        request_id: 'forged',
        expected_revision: 3,
        backup_retention_days: 35,
        deletion_ledger_reapplied_before_traffic: true,
      },
    })
    expect(forged.statusCode).toBe(400)
    expect(recordUnverified).toHaveBeenCalledTimes(1)
  })

  it('denies AU8 recording when operator authorization rejects the request', async () => {
    const recordUnverified = vi.fn()
    const server = Fastify()
    servers.push(server)
    await server.register(atomicUnitGovernedActionRoutes, {
      authPreHandler: authenticated,
      operatorPreHandler: async (_request: FastifyRequest, reply: FastifyReply) => {
        await reply.status(403).send({ error: 'FORBIDDEN' })
      },
      createCoordinator: () => ({ execute: vi.fn(), confirmAndExecute: vi.fn() }),
      createRelationCandidates: () => ({ propose: vi.fn() }),
      createRetirement: () => ({ retire: vi.fn(), restore: vi.fn() }),
      createReadiness: () => ({ recordUnverified, read: vi.fn() }),
    })
    const response = await server.inject({
      method: 'POST',
      url: '/api/atomic-units/legacy-retirement/readiness',
      payload: { scope: body('correct').scope, request_id: 'denied', expected_revision: 3 },
    })
    expect(response.statusCode).toBe(403)
    expect(recordUnverified).not.toHaveBeenCalled()
  })

  it('injects authenticated tenant scope for all seven fixed semantic action routes', async () => {
    const seen: AtomicUnitGovernedActionInput[] = []
    const server = await serverWith(async (input) => {
      seen.push(input)
    })
    const actions: AtomicUnitGovernedAction[] = [
      'confirm',
      'reject',
      'correct',
      'promote_scope',
      'invalidate',
      'retract',
      'forget',
    ]

    for (const action of actions) {
      const response = await server.inject({
        method: 'POST',
        url: `/api/atomic-units/governed-actions/${action}`,
        payload: body(action),
      })
      expect(response.statusCode, response.body).toBe(200)
    }
    expect(seen.map((item) => item.action)).toEqual(actions)
    expect(
      seen.every((item) => item.tenantId === tenantId && item.scope.tenantId === tenantId)
    ).toBe(true)
    expect(seen.every((item) => item.actorUserId === userId)).toBe(true)
  })

  it('accepts confirm on a unit only with the same fences the other unit actions carry', async () => {
    const seen: AtomicUnitGovernedActionInput[] = []
    const server = await serverWith(async (input) => {
      seen.push(input)
    })
    const unitConfirm = {
      ...body('invalidate'),
      request_id: 'request-unit-confirm',
      reason_code: 'USER_CONFIRM',
    }

    // The wiki item actions (design section E) confirm one Atomic Unit, not a candidate.
    const accepted = await server.inject({
      method: 'POST',
      url: '/api/atomic-units/governed-actions/confirm',
      payload: unitConfirm,
    })
    expect(accepted.statusCode, accepted.body).toBe(200)
    expect(seen[0]).toMatchObject({
      action: 'confirm',
      targetKind: 'unit',
      expectedPolicyRevision: 'policy-revision',
    })

    // Dropping either fence is still refused, and a candidate confirm still needs its revision.
    for (const payload of [
      { ...unitConfirm, expected_policy_revision: null },
      { ...unitConfirm, expected_head_versions: {} },
      { ...body('confirm'), expected_revision: null },
      { ...unitConfirm, target_kind: 'legacy_family' },
    ]) {
      const refused = await server.inject({
        method: 'POST',
        url: '/api/atomic-units/governed-actions/confirm',
        payload,
      })
      expect(refused.statusCode, JSON.stringify(payload)).toBe(400)
    }
    expect(seen).toHaveLength(1)
  })

  it('rejects unauthenticated and client-supplied tenant scope', async () => {
    const server = Fastify()
    servers.push(server)
    await server.register(atomicUnitGovernedActionRoutes, {
      authPreHandler: async () => undefined,
      operatorPreHandler: async () => undefined,
      createCoordinator: () => ({ execute: vi.fn(), confirmAndExecute: vi.fn() }),
      createRelationCandidates: () => ({ propose: vi.fn() }),
      createRetirement: () => ({ retire: vi.fn(), restore: vi.fn() }),
    })
    const unauthenticated = await server.inject({
      method: 'POST',
      url: '/api/atomic-units/governed-actions/confirm',
      payload: body('confirm'),
    })
    expect(unauthenticated.statusCode).toBe(401)

    const authenticatedServer = await serverWith(async () => undefined)
    const spoofed = await authenticatedServer.inject({
      method: 'POST',
      url: '/api/atomic-units/governed-actions/confirm',
      payload: { ...body('confirm'), tenant_id: '99999999-9999-4999-8999-999999999999' },
    })
    expect(spoofed.statusCode).toBe(400)
  })

  it('maps stale preconditions to a bounded conflict response', async () => {
    const server = await serverWith(async () => {
      throw new AtomicUnitGovernedActionError('AU7_STALE_PRECONDITION', 'sensitive detail', 409)
    })
    const response = await server.inject({
      method: 'POST',
      url: '/api/atomic-units/governed-actions/invalidate',
      payload: body('invalidate'),
    })
    expect(response.statusCode).toBe(409)
    expect(response.json()).toEqual({
      error: {
        code: 'AU7_STALE_PRECONDITION',
        message: 'The governed action could not be completed.',
      },
    })
  })

  it('rejects scope promotion without target-specific revision fences', async () => {
    const server = await serverWith(async () => undefined)
    const response = await server.inject({
      method: 'POST',
      url: '/api/atomic-units/governed-actions/promote_scope',
      payload: {
        ...body('promote_scope'),
        expected_policy_revision: null,
        expected_head_versions: {},
      },
    })

    expect(response.statusCode).toBe(400)
  })

  it('returns proposal_pending_confirmation until the confirmation endpoint completes execution', async () => {
    const execute = vi.fn(async (input: AtomicUnitGovernedActionInput) => ({
      schema: 'sara.atomic-unit-governed-action-result.v1' as const,
      actionId,
      operationId,
      action: input.action,
      state: 'proposal_pending_confirmation' as const,
      semantic: { status: 'unit_correct', staleReadsBlocked: true, details: {} },
      canonicalUpdateProposal: {
        proposalId: '66666666-6666-4666-8666-666666666666',
        status: 'pending_confirmation' as const,
      },
      exactRetry: false,
    }))
    const confirmAndExecute = vi.fn(async (input: AtomicUnitGovernedActionInput) => ({
      schema: 'sara.atomic-unit-governed-action-result.v1' as const,
      actionId,
      operationId,
      action: input.action,
      state: 'completed' as const,
      semantic: { status: 'unit_correct', staleReadsBlocked: true, details: {} },
      canonicalUpdateProposal: {
        proposalId: '66666666-6666-4666-8666-666666666666',
        status: 'executed' as const,
        executionEvidence: {
          proposalId: '66666666-6666-4666-8666-666666666666',
          confirmationActionLogId: 'confirmation-action-log-1',
          confirmationTraceId: 'confirmation-trace-1',
          actionLogId: 'action-log-1',
          traceId: 'trace-1',
          mutationCount: 1,
          commandIntent: 'tasks.update',
        },
      },
      exactRetry: false,
    }))
    const server = Fastify()
    servers.push(server)
    await server.register(atomicUnitGovernedActionRoutes, {
      authPreHandler: authenticated,
      operatorPreHandler: authenticated,
      createCoordinator: () => ({ execute, confirmAndExecute }),
      createRelationCandidates: () => ({ propose: vi.fn() }),
      createRetirement: () => ({ retire: vi.fn(), restore: vi.fn() }),
    })
    const payload = {
      ...body('correct'),
      canonical_update: {
        interaction_id: '77777777-7777-4777-8777-777777777777',
        agent_id: '88888888-8888-4888-8888-888888888888',
        command: {
          intent: 'tasks.update',
          payload: { task_id: '99999999-9999-4999-8999-999999999999', title: 'Corrected' },
        },
      },
    }

    const proposed = await server.inject({
      method: 'POST',
      url: '/api/atomic-units/governed-actions/correct',
      payload,
    })
    expect(proposed.statusCode).toBe(202)
    expect(proposed.json().status).toBe('proposal_pending_confirmation')
    expect(confirmAndExecute).not.toHaveBeenCalled()

    const executed = await server.inject({
      method: 'POST',
      url: '/api/atomic-units/governed-actions/correct/confirm-execute',
      payload,
    })
    expect(executed.statusCode).toBe(200)
    expect(executed.json()).toMatchObject({
      status: 'ok',
      governed_action: {
        state: 'completed',
        canonicalUpdateProposal: { status: 'executed' },
      },
    })
    expect(confirmAndExecute).toHaveBeenCalledOnce()
  })

  it('returns 202 pending review without claiming a completed semantic transition', async () => {
    const execute = vi.fn(async (input: AtomicUnitGovernedActionInput) => ({
      schema: 'sara.atomic-unit-governed-action-result.v1' as const,
      actionId,
      operationId,
      action: input.action,
      state: 'candidate_pending_review' as const,
      semantic: {
        status: 'scope_promotion_candidate_pending_review',
        staleReadsBlocked: false,
        details: {
          lifecyclePending: true,
          scopePromotionCompleted: false,
          canonicalCandidateId: '66666666-6666-4666-8666-666666666666',
        },
      },
      canonicalUpdateProposal: null,
      exactRetry: false,
    }))
    const server = Fastify()
    servers.push(server)
    await server.register(atomicUnitGovernedActionRoutes, {
      authPreHandler: authenticated,
      operatorPreHandler: authenticated,
      createCoordinator: () => ({ execute, confirmAndExecute: vi.fn() }),
      createRelationCandidates: () => ({ propose: vi.fn() }),
      createRetirement: () => ({ retire: vi.fn(), restore: vi.fn() }),
    })

    const response = await server.inject({
      method: 'POST',
      url: '/api/atomic-units/governed-actions/promote_scope',
      payload: body('promote_scope'),
    })

    expect(response.statusCode).toBe(202)
    expect(response.json()).toMatchObject({
      status: 'candidate_pending_review',
      governed_action: {
        state: 'candidate_pending_review',
        semantic: { details: { scopePromotionCompleted: false } },
      },
    })
    expect(response.json().status).not.toBe('ok')
  })

  it('injects tenant scope into Memory Firewall-backed relation candidate persistence', async () => {
    const propose = vi.fn(async () => ({
      schema: 'sara.atomic-unit-relation-candidate-result.v1' as const,
      status: 'candidate_only' as const,
      candidateId: '66666666-6666-4666-8666-666666666666',
      canonicalCandidateId: '66666666-6666-4666-8666-666666666666',
      auditId: '77777777-7777-4777-8777-777777777777',
      resolvedTargetObjectRefId: targetId,
      disposition: 'review',
      reason: 'policy_review',
      canonicalRelationshipCreated: false as const,
    }))
    const server = Fastify()
    servers.push(server)
    await server.register(atomicUnitGovernedActionRoutes, {
      authPreHandler: authenticated,
      operatorPreHandler: authenticated,
      createCoordinator: () => ({ execute: vi.fn(), confirmAndExecute: vi.fn() }),
      createRelationCandidates: () => ({ propose }),
      createRetirement: () => ({ retire: vi.fn(), restore: vi.fn() }),
    })
    const response = await server.inject({
      method: 'POST',
      url: '/api/atomic-units/relation-candidates',
      payload: {
        producer: 'user',
        source_object_ref_id: targetId,
        relation_type: 'responsible_for',
        relation_label: 'Responsible for',
        target: {
          object_type: 'contact',
          contextual_candidate_refs: [targetId],
        },
        evidence_refs: [`object_ref:${targetId}`],
        evidence_fences: [
          {
            object_ref_id: targetId,
            source_version: '1',
            source_hash: 'a'.repeat(64),
            policy_version: 1,
            deleted: false,
            no_ai_usage: false,
          },
        ],
      },
    })

    expect(response.statusCode, response.body).toBe(201)
    expect(response.json().relation_candidate.canonicalRelationshipCreated).toBe(false)
    expect(response.json().relation_candidate).toMatchObject({
      candidateId: '66666666-6666-4666-8666-666666666666',
      canonicalCandidateId: '66666666-6666-4666-8666-666666666666',
      auditId: '77777777-7777-4777-8777-777777777777',
    })
    expect(propose).toHaveBeenCalledWith(
      expect.objectContaining({
        tenantId,
        evidenceFences: [expect.objectContaining({ tenantId })],
      })
    )
  })

  it('runs the relationship Unit producer on the existing route with server tenant and exact scope', async () => {
    const propose = vi.fn()
    const proposeFromRelationshipUnits = vi.fn(async () => ({
      schema: 'sara.atomic-unit-relationship-producer-summary.v1' as const,
      scanned: 1,
      proposed: 0,
      abstainedByReason: { target_descriptor_unavailable: 1 },
      nextCursor: null,
      complete: false,
      coverage: 'unknown' as const,
    }))
    const server = Fastify()
    servers.push(server)
    await server.register(atomicUnitGovernedActionRoutes, {
      authPreHandler: authenticated,
      operatorPreHandler: authenticated,
      createCoordinator: () => ({ execute: vi.fn(), confirmAndExecute: vi.fn() }),
      createRelationCandidates: () => ({ propose, proposeFromRelationshipUnits }),
      createRetirement: () => ({ retire: vi.fn(), restore: vi.fn() }),
    })
    const requestedScope = {
      consumer_id: 'atomic-unit-relation-candidate',
      object_family: 'contact',
      profile_id: 'contact-to-contact-relation-v1',
      label_key: 'contact.responsible_for',
      source_class: 'user_created',
      capability_id: 'atomic-units.relation-candidate',
      capability_version: '1.0.0',
    }
    const response = await server.inject({
      method: 'POST',
      url: '/api/atomic-units/relation-candidates',
      payload: { producer: 'relationship_units', scope: requestedScope, page_size: 50 },
    })
    expect(response.statusCode, response.body).toBe(200)
    expect(response.json()).toMatchObject({
      status: 'coverage_unknown',
      summary: { scanned: 1, coverage: 'unknown' },
    })
    expect(proposeFromRelationshipUnits).toHaveBeenCalledWith({
      tenantId,
      scope: {
        tenantId,
        consumerId: requestedScope.consumer_id,
        objectFamily: requestedScope.object_family,
        profileId: requestedScope.profile_id,
        labelKey: requestedScope.label_key,
        sourceClass: requestedScope.source_class,
        capabilityId: requestedScope.capability_id,
        capabilityVersion: requestedScope.capability_version,
      },
      pageSize: 50,
    })
    expect(propose).not.toHaveBeenCalled()
  })

  it('rejects client-supplied relation rollout dimensions before service invocation', async () => {
    const propose = vi.fn()
    const server = Fastify()
    servers.push(server)
    await server.register(atomicUnitGovernedActionRoutes, {
      authPreHandler: authenticated,
      operatorPreHandler: authenticated,
      createCoordinator: () => ({ execute: vi.fn(), confirmAndExecute: vi.fn() }),
      createRelationCandidates: () => ({ propose }),
      createRetirement: () => ({ retire: vi.fn(), restore: vi.fn() }),
    })

    const response = await server.inject({
      method: 'POST',
      url: '/api/atomic-units/relation-candidates',
      payload: {
        scope: {
          ...body('correct').scope,
          object_family: 'contact',
          capability_version: 'forged-enabled-version',
        },
        producer: 'user',
        source_object_ref_id: targetId,
        relation_type: 'responsible_for',
        relation_label: 'Responsible for',
        target: { object_type: 'initiative', contextual_candidate_refs: [targetId] },
        evidence_refs: [`object_ref:${targetId}`],
        evidence_fences: [
          {
            object_ref_id: targetId,
            source_version: '1',
            source_hash: 'a'.repeat(64),
            policy_version: 1,
            deleted: false,
            no_ai_usage: false,
          },
        ],
      },
    })

    expect(response.statusCode).toBe(400)
    expect(propose).not.toHaveBeenCalled()
  })

  it('exposes operator-only logical retire and restore without physical cleanup', async () => {
    const retire = vi.fn(async () => retirementResult('logically_retired', 1))
    const restore = vi.fn(async () => retirementResult('restored', 2))
    const server = Fastify()
    servers.push(server)
    await server.register(atomicUnitGovernedActionRoutes, {
      authPreHandler: authenticated,
      operatorPreHandler: authenticated,
      createCoordinator: () => ({ execute: vi.fn(), confirmAndExecute: vi.fn() }),
      createRelationCandidates: () => ({ propose: vi.fn() }),
      createRetirement: () => ({ retire, restore }),
    })
    const retireResponse = await server.inject({
      method: 'POST',
      url: '/api/atomic-units/legacy-retirement/retire',
      payload: retirementBody(true),
    })
    const restoreResponse = await server.inject({
      method: 'POST',
      url: '/api/atomic-units/legacy-retirement/restore',
      payload: { ...retirementBody(false), expected_revision: 1 },
    })

    expect(retireResponse.statusCode, retireResponse.body).toBe(200)
    expect(restoreResponse.statusCode, restoreResponse.body).toBe(200)
    expect(retire).toHaveBeenCalledWith(
      expect.objectContaining({
        scope: expect.objectContaining({ tenantId }),
        actorId: userId,
        evidenceRefs: c15EvidenceRefs(),
      })
    )
    expect(restore).toHaveBeenCalledWith(
      expect.objectContaining({ scope: expect.objectContaining({ tenantId }), actorId: userId })
    )
    expect(retireResponse.json().legacy_retirement.record.physicalDeletionPerformed).toBe(false)
  })

  it('blocks logical retirement before service invocation when operator authorization fails', async () => {
    const retire = vi.fn()
    const server = Fastify()
    servers.push(server)
    await server.register(atomicUnitGovernedActionRoutes, {
      authPreHandler: authenticated,
      operatorPreHandler: async (_request: FastifyRequest, reply: FastifyReply): Promise<void> => {
        await reply.status(403).send({ error: 'operator required' })
      },
      createCoordinator: () => ({ execute: vi.fn(), confirmAndExecute: vi.fn() }),
      createRelationCandidates: () => ({ propose: vi.fn() }),
      createRetirement: () => ({ retire, restore: vi.fn() }),
    })

    const response = await server.inject({
      method: 'POST',
      url: '/api/atomic-units/legacy-retirement/retire',
      payload: retirementBody(true),
    })
    expect(response.statusCode).toBe(403)
    expect(retire).not.toHaveBeenCalled()
  })

  it('rejects caller-supplied C15 summaries and timestamps instead of forwarding them as evidence', async () => {
    const retire = vi.fn()
    const server = Fastify()
    servers.push(server)
    await server.register(atomicUnitGovernedActionRoutes, {
      authPreHandler: authenticated,
      operatorPreHandler: authenticated,
      createCoordinator: () => ({ execute: vi.fn(), confirmAndExecute: vi.fn() }),
      createRelationCandidates: () => ({ propose: vi.fn() }),
      createRetirement: () => ({ retire, restore: vi.fn() }),
    })

    const response = await server.inject({
      method: 'POST',
      url: '/api/atomic-units/legacy-retirement/retire',
      payload: {
        ...retirementBody(true),
        inventory: [
          {
            kind: 'direct_reader',
            evidence_ref: 'forged',
            verified_at: '2999-01-01T00:00:00.000Z',
          },
        ],
      },
    })

    expect(response.statusCode).toBe(400)
    expect(retire).not.toHaveBeenCalled()
  })
})

function retirementBody(includeInventory: boolean) {
  const common = {
    scope: body('correct').scope,
    request_id: includeInventory ? 'retire-request' : 'restore-request',
    expected_revision: 0,
    reason_code: includeInventory ? 'C15_ZERO_READERS_VERIFIED' : 'EMERGENCY_RESTORE',
  }
  if (!includeInventory) return common
  return {
    ...common,
    evidence_refs: c15EvidenceRefs(),
  }
}

function c15EvidenceRefs() {
  return Array.from(
    { length: 7 },
    (_, index) => `70000000-0000-4000-8000-${String(index + 1).padStart(12, '0')}`
  )
}

function retirementResult(state: 'logically_retired' | 'restored', revision: number) {
  return {
    record: {
      schema: 'sara.atomic-unit-legacy-retirement.v1' as const,
      scope: {
        tenantId,
        consumerId: 'route',
        objectFamily: 'contact',
        profileId: 'default',
        labelKey: 'contact.role',
        sourceClass: 'user',
        capabilityId: 'atomic-unit-governed-actions',
        capabilityVersion: '1',
      },
      state,
      revision,
      operationId,
      inventoryHash: 'a'.repeat(64),
      inventory: [],
      fallbackAvailable: true as const,
      physicalDeletionPerformed: false as const,
      reasonCode: 'TEST',
      actorId: userId,
      retiredAt: new Date('2026-07-14T00:00:00.000Z'),
      restoredAt: state === 'restored' ? new Date('2026-07-14T01:00:00.000Z') : null,
      createdAt: new Date('2026-07-14T00:00:00.000Z'),
    },
    exactRetry: false,
  }
}
