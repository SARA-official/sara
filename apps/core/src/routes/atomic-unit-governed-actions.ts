import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { z } from 'zod'

import { getDatabase } from '../config/database'
import { requireAdminHook, requireAuth } from '../middleware/auth'
import {
  AtomicUnitAu7GovernanceError,
  KyselyAtomicUnitAu7GovernanceGate,
} from '../services/atomic-units/AtomicUnitAu7Governance'
import { KyselyAtomicUnitLegacyRetirementStore } from '../services/atomic-units/AtomicUnitAu7Persistence'
import {
  KyselyAtomicUnitAu8ReadinessStore,
  type AtomicUnitAu8ReadinessPort,
} from '../services/atomic-units/AtomicUnitAu8ReadinessPersistence'
import {
  ATOMIC_UNIT_GOVERNED_ACTIONS,
  AtomicUnitAgentOriginSchema,
  AtomicUnitGovernedActionError,
  type AtomicUnitGovernedAction,
  type AtomicUnitGovernedActionInput,
  type AtomicUnitGovernedActionResult,
} from '../services/atomic-units/AtomicUnitGovernedActionCoordinator'
import { createAtomicUnitGovernedActionCoordinator } from '../services/atomic-units/AtomicUnitGovernedActionFactory'
import {
  AtomicUnitLegacyRetirementService,
  type AtomicUnitLegacyRetirementResult,
} from '../services/atomic-units/AtomicUnitLegacyRetirementService'
import {
  DurableAtomicUnitLegacyRetirementEvidenceVerifier,
  FileAtomicUnitC15TrustRegistryProvider,
  KyselyAtomicUnitC15EvidenceStore,
} from '../services/atomic-units/AtomicUnitLegacyRetirementEvidence'
import {
  createAtomicUnitRelationCandidateService,
  type AtomicUnitRelationCandidateInput,
  type AtomicUnitRelationCandidateResult,
  type AtomicUnitRelationshipProducerSummary,
} from '../services/atomic-units/AtomicUnitRelationCandidateService'

const scopeSchema = z
  .object({
    consumer_id: z.string().trim().min(1).max(160),
    object_family: z.string().trim().min(1).max(160),
    profile_id: z.string().trim().min(1).max(160),
    label_key: z.string().trim().min(1).max(200),
    source_class: z.string().trim().min(1).max(160),
    capability_id: z.string().trim().min(1).max(160),
    capability_version: z.string().trim().min(1).max(80),
  })
  .strict()

const canonicalUpdateSchema = z
  .object({
    interaction_id: z.string().uuid(),
    agent_id: z.string().uuid(),
    command: z
      .object({
        intent: z.string().trim().min(1).max(160),
        payload: z.record(z.string(), z.unknown()),
      })
      .strict(),
  })
  .strict()
  .refine((value) => JSON.stringify(value.command).length <= 32_768, 'Command is too large.')

const bodySchema = z
  .object({
    scope: scopeSchema,
    target_kind: z.enum(['candidate', 'unit', 'legacy_family']),
    target_id: z.string().uuid(),
    request_id: z.string().trim().min(1).max(200),
    reason_code: z.string().regex(/^[A-Z0-9_]{1,80}$/),
    expected_revision: z.number().int().nonnegative().nullable().default(null),
    expected_policy_revision: z.string().trim().min(1).max(200).nullable().default(null),
    expected_head_versions: z
      .record(z.string().regex(/^[a-f0-9]{64}$/), z.number().int().positive())
      .default({})
      .refine((value) => Object.keys(value).length <= 32, 'Too many head preconditions.'),
    correction_text: z.string().max(4_000).nullable().default(null),
    agent_origin: AtomicUnitAgentOriginSchema.optional(),
    proposed_scope: z
      .record(z.string().min(1).max(80), z.string().min(1).max(240))
      .nullable()
      .default(null),
    canonical_update: canonicalUpdateSchema.nullable().default(null),
  })
  .strict()

export interface AtomicUnitGovernedActionCoordinatorPort {
  execute(input: AtomicUnitGovernedActionInput): Promise<AtomicUnitGovernedActionResult>
  confirmAndExecute(input: AtomicUnitGovernedActionInput): Promise<AtomicUnitGovernedActionResult>
}

export interface AtomicUnitRelationCandidateRoutePort {
  propose(input: AtomicUnitRelationCandidateInput): Promise<AtomicUnitRelationCandidateResult>
  proposeFromRelationshipUnits?(input: {
    tenantId: string
    scope: AtomicUnitGovernedActionInput['scope']
    cursor?: string
    pageSize: number
  }): Promise<AtomicUnitRelationshipProducerSummary>
}

export interface AtomicUnitLegacyRetirementRoutePort {
  retire(input: {
    readonly scope: AtomicUnitGovernedActionInput['scope']
    readonly requestId: string
    readonly expectedRevision: number
    readonly evidenceRefs: readonly string[]
    readonly actorId: string
    readonly reasonCode: string
  }): Promise<AtomicUnitLegacyRetirementResult>
  restore(input: {
    readonly scope: AtomicUnitGovernedActionInput['scope']
    readonly requestId: string
    readonly expectedRevision: number
    readonly actorId: string
    readonly reasonCode: string
  }): Promise<AtomicUnitLegacyRetirementResult>
}

export interface AtomicUnitGovernedActionRoutesOptions {
  authPreHandler?: typeof requireAuth
  operatorPreHandler?: typeof requireAdminHook
  createCoordinator?: () => AtomicUnitGovernedActionCoordinatorPort
  createRelationCandidates?: () => AtomicUnitRelationCandidateRoutePort
  createRetirement?: () => AtomicUnitLegacyRetirementRoutePort
  createReadiness?: () => AtomicUnitAu8ReadinessPort
}

export async function atomicUnitGovernedActionRoutes(
  fastify: FastifyInstance,
  options: AtomicUnitGovernedActionRoutesOptions = {}
): Promise<void> {
  const authPreHandler = options.authPreHandler ?? requireAuth
  const operatorPreHandler = options.operatorPreHandler ?? requireAdminHook
  const coordinator = (options.createCoordinator ?? createAtomicUnitGovernedActionCoordinator)()
  const relationCandidates = (options.createRelationCandidates ?? createRelationCandidates)()
  const retirement = (options.createRetirement ?? createRetirement)()
  const readiness = options.createReadiness?.()
  for (const action of ATOMIC_UNIT_GOVERNED_ACTIONS) {
    fastify.post(
      `/api/atomic-units/governed-actions/${action}`,
      { preHandler: [authPreHandler] },
      async (request, reply) => handleAction(request, reply, coordinator, action)
    )
  }
  for (const action of ['correct', 'promote_scope'] as const) {
    fastify.post(
      `/api/atomic-units/governed-actions/${action}/confirm-execute`,
      { preHandler: [authPreHandler] },
      async (request, reply) => handleAction(request, reply, coordinator, action, true)
    )
  }
  fastify.post(
    '/api/atomic-units/relation-candidates',
    { preHandler: [authPreHandler] },
    async (request, reply) => handleRelationCandidate(request, reply, relationCandidates)
  )
  fastify.post(
    '/api/atomic-units/legacy-retirement/retire',
    { preHandler: [operatorPreHandler] },
    async (request, reply) => handleRetirement(request, reply, retirement, 'retire')
  )
  fastify.post(
    '/api/atomic-units/legacy-retirement/restore',
    { preHandler: [operatorPreHandler] },
    async (request, reply) => handleRetirement(request, reply, retirement, 'restore')
  )
  fastify.post(
    '/api/atomic-units/legacy-retirement/readiness',
    { preHandler: [operatorPreHandler] },
    async (request, reply) => handleReadinessRecord(request, reply, readiness ?? createReadiness())
  )
  fastify.get(
    '/api/atomic-units/legacy-retirement/readiness',
    { preHandler: [operatorPreHandler] },
    async (request, reply) => handleReadinessRead(request, reply, readiness ?? createReadiness())
  )
}

async function handleAction(
  request: FastifyRequest,
  reply: FastifyReply,
  coordinator: AtomicUnitGovernedActionCoordinatorPort,
  action: AtomicUnitGovernedAction,
  confirmAndExecute = false
) {
  try {
    const tenantId = request.tenantId
    const actorUserId = request.user?.id
    if (!tenantId || !actorUserId) return reply.status(401).send(errorBody('UNAUTHENTICATED'))
    const body = bodySchema.parse(request.body)
    validateActionShape(action, body)
    const input: AtomicUnitGovernedActionInput = {
      action,
      tenantId,
      actorUserId,
      ...(body.agent_origin ? { agentOrigin: body.agent_origin } : {}),
      scope: {
        tenantId,
        consumerId: body.scope.consumer_id,
        objectFamily: body.scope.object_family,
        profileId: body.scope.profile_id,
        labelKey: body.scope.label_key,
        sourceClass: body.scope.source_class,
        capabilityId: body.scope.capability_id,
        capabilityVersion: body.scope.capability_version,
      },
      targetKind: body.target_kind,
      targetId: body.target_id,
      requestId: body.request_id,
      reasonCode: body.reason_code,
      expectedRevision: body.expected_revision,
      expectedPolicyRevision: body.expected_policy_revision,
      expectedHeadVersions: body.expected_head_versions,
      correctionText: body.correction_text,
      proposedScope: body.proposed_scope,
      canonicalUpdate: body.canonical_update
        ? {
            interactionId: body.canonical_update.interaction_id,
            agentId: body.canonical_update.agent_id,
            command: body.canonical_update.command,
          }
        : null,
    }
    const result = confirmAndExecute
      ? await coordinator.confirmAndExecute(input)
      : await coordinator.execute(input)
    if (result.state === 'proposal_pending_confirmation') {
      return reply
        .status(202)
        .send({ status: 'proposal_pending_confirmation', governed_action: result })
    }
    if (result.state === 'candidate_pending_review') {
      return reply.status(202).send({ status: 'candidate_pending_review', governed_action: result })
    }
    return reply.send({ status: 'ok', governed_action: result })
  } catch (error) {
    if (error instanceof z.ZodError) {
      return reply.status(400).send(errorBody('AU7_INVALID_REQUEST'))
    }
    if (error instanceof AtomicUnitGovernedActionError) {
      return reply.status(error.statusCode).send(errorBody(error.code))
    }
    if (error instanceof AtomicUnitAu7GovernanceError) {
      return reply.status(403).send(errorBody(error.code))
    }
    request.log.error({ error }, 'Atomic Unit governed action failed')
    return reply.status(500).send(errorBody('AU7_ACTION_FAILED'))
  }
}

function validateActionShape(
  action: AtomicUnitGovernedAction,
  body: z.infer<typeof bodySchema>
): void {
  if (
    action === 'reject' &&
    (body.target_kind !== 'candidate' || body.expected_revision === null)
  ) {
    throw invalidShape()
  }
  // Confirm reaches two target kinds. A canonical candidate is revision-fenced, as before. Since
  // the wiki item actions (design section E) it also reaches one Atomic Unit, and there it carries
  // exactly the fences the other unit actions carry: the policy revision over the unit's
  // derivation sources and at least one head precondition. A legacy family is still not a target.
  if (action === 'confirm') {
    if (body.target_kind === 'legacy_family') throw invalidShape()
    if (body.target_kind === 'candidate' && body.expected_revision === null) throw invalidShape()
    if (
      body.target_kind === 'unit' &&
      (!body.expected_policy_revision || Object.keys(body.expected_head_versions).length === 0)
    ) {
      throw invalidShape()
    }
  }
  if (
    ['correct', 'invalidate', 'retract', 'forget'].includes(action) &&
    (body.target_kind !== 'unit' ||
      !body.expected_policy_revision ||
      Object.keys(body.expected_head_versions).length === 0)
  ) {
    throw invalidShape()
  }
  if (action === 'correct' && !body.correction_text) throw invalidShape()
  if (body.agent_origin && action !== 'correct') throw invalidShape()
  if (
    action === 'promote_scope' &&
    (body.target_kind === 'legacy_family' ||
      !body.proposed_scope ||
      (body.target_kind === 'candidate' && body.expected_revision === null) ||
      (body.target_kind === 'unit' &&
        (!body.expected_policy_revision || Object.keys(body.expected_head_versions).length === 0)))
  ) {
    throw invalidShape()
  }
  if (body.canonical_update && action !== 'correct' && action !== 'promote_scope') {
    throw invalidShape()
  }
}

function invalidShape(): z.ZodError {
  return new z.ZodError([
    { code: 'custom', path: [], message: 'Action preconditions are invalid.' },
  ])
}

function errorBody(code: string) {
  return { error: { code, message: 'The governed action could not be completed.' } }
}

const relationCandidateBodySchema = z
  .object({
    producer: z.literal('user'),
    source_object_ref_id: z.string().uuid(),
    relation_type: z.string().trim().min(1).max(160),
    relation_label: z.string().trim().min(1).max(240),
    target: z
      .object({
        object_type: z.string().trim().min(1).max(160),
        label: z.string().trim().min(1).max(240).nullable().default(null),
        source_provider: z.string().trim().min(1).max(160).nullable().default(null),
        source_external_id: z.string().trim().min(1).max(500).nullable().default(null),
        structured_signals: z
          .array(
            z
              .object({
                key: z.string().trim().min(1).max(160),
                value: z.string().trim().min(1).max(1_000),
                weight: z.number().positive().max(10).optional(),
              })
              .strict()
          )
          .max(32)
          .default([]),
        contextual_candidate_refs: z.array(z.string().uuid()).max(100).default([]),
      })
      .strict(),
    evidence_refs: z.array(z.string().trim().min(1).max(500)).min(1).max(100),
    evidence_fences: z
      .array(
        z
          .object({
            object_ref_id: z.string().uuid(),
            source_version: z.string().trim().min(1).max(160),
            source_hash: z.string().regex(/^[a-f0-9]{64}$/),
            policy_version: z.number().int().nonnegative(),
            deleted: z.boolean(),
            no_ai_usage: z.boolean(),
          })
          .strict()
      )
      .min(1)
      .max(100),
    confidence_score: z.number().min(0).max(1).nullable().default(null),
    reasoning_summary: z.string().max(2_000).nullable().default(null),
  })
  .strict()

const relationshipUnitProducerBodySchema = z
  .object({
    producer: z.literal('relationship_units'),
    scope: scopeSchema,
    cursor: z.string().min(1).max(512).nullable().default(null),
    page_size: z.number().int().min(1).max(100).default(100),
  })
  .strict()

async function handleRelationCandidate(
  request: FastifyRequest,
  reply: FastifyReply,
  service: AtomicUnitRelationCandidateRoutePort
) {
  try {
    const tenantId = request.tenantId
    if (!tenantId || !request.user?.id) return reply.status(401).send(errorBody('UNAUTHENTICATED'))
    const body = z
      .union([relationshipUnitProducerBodySchema, relationCandidateBodySchema])
      .parse(request.body)
    if (body.producer === 'relationship_units') {
      if (!service.proposeFromRelationshipUnits)
        throw new Error('Relationship Unit producer is unavailable.')
      const summary = await service.proposeFromRelationshipUnits({
        tenantId,
        scope: routeScope(body.scope, tenantId),
        ...(body.cursor ? { cursor: body.cursor } : {}),
        pageSize: body.page_size,
      })
      return reply.status(200).send({
        status:
          summary.coverage === 'unknown'
            ? 'coverage_unknown'
            : summary.complete
              ? 'complete'
              : 'partial',
        summary,
      })
    }
    const result = await service.propose({
      tenantId,
      producer: body.producer,
      sourceObjectRefId: body.source_object_ref_id,
      relationType: body.relation_type,
      relationLabel: body.relation_label,
      target: {
        objectType: body.target.object_type,
        label: body.target.label,
        sourceProvider: body.target.source_provider,
        sourceExternalId: body.target.source_external_id,
        structuredSignals: body.target.structured_signals,
        contextualCandidateRefs: body.target.contextual_candidate_refs,
      },
      evidenceRefs: body.evidence_refs,
      evidenceFences: body.evidence_fences.map((fence) => ({
        tenantId,
        objectRefId: fence.object_ref_id,
        sourceVersion: fence.source_version,
        sourceHash: fence.source_hash,
        policyVersion: fence.policy_version,
        deleted: fence.deleted,
        noAiUsage: fence.no_ai_usage,
      })),
      confidenceScore: body.confidence_score,
      reasoningSummary: body.reasoning_summary,
    })
    return reply
      .status(result.status === 'candidate_only' ? 201 : 200)
      .send({ status: result.status, relation_candidate: result })
  } catch (error) {
    return handleBoundedError(request, reply, error, 'AU7_RELATION_CANDIDATE_FAILED')
  }
}

const retirementBodySchema = z
  .object({
    scope: scopeSchema,
    request_id: z.string().trim().min(1).max(200),
    expected_revision: z.number().int().nonnegative(),
    reason_code: z.string().regex(/^[A-Z0-9_]{1,80}$/),
    evidence_refs: z.array(z.string().uuid()).length(7).optional(),
  })
  .strict()

async function handleRetirement(
  request: FastifyRequest,
  reply: FastifyReply,
  service: AtomicUnitLegacyRetirementRoutePort,
  action: 'retire' | 'restore'
) {
  try {
    const tenantId = request.tenantId
    const actorId = request.user?.id
    if (!tenantId || !actorId) return reply.status(401).send(errorBody('UNAUTHENTICATED'))
    const body = retirementBodySchema.parse(request.body)
    if (action === 'retire' && !body.evidence_refs) throw invalidShape()
    if (action === 'restore' && body.evidence_refs) throw invalidShape()
    const common = {
      scope: routeScope(body.scope, tenantId),
      requestId: body.request_id,
      expectedRevision: body.expected_revision,
      actorId,
      reasonCode: body.reason_code,
    }
    const result =
      action === 'retire'
        ? await service.retire({
            ...common,
            evidenceRefs: body.evidence_refs!,
          })
        : await service.restore(common)
    return reply.send({ status: 'ok', legacy_retirement: result })
  } catch (error) {
    return handleBoundedError(request, reply, error, 'AU7_LEGACY_RETIREMENT_FAILED')
  }
}

const readinessBodySchema = z
  .object({
    scope: scopeSchema,
    request_id: z.string().trim().min(1).max(200),
    expected_revision: z.number().int().positive(),
  })
  .strict()

async function handleReadinessRecord(
  request: FastifyRequest,
  reply: FastifyReply,
  service: AtomicUnitAu8ReadinessPort
) {
  try {
    const tenantId = request.tenantId
    const actorId = request.user?.id
    if (!tenantId || !actorId) return reply.status(401).send(errorBody('UNAUTHENTICATED'))
    const body = readinessBodySchema.parse(request.body)
    const result = await service.recordUnverified({
      scope: routeScope(body.scope, tenantId),
      requestId: body.request_id,
      expectedRevision: body.expected_revision,
      actorId,
    })
    return reply.send({ status: 'ok', readiness: result })
  } catch (error) {
    return handleBoundedError(request, reply, error, 'AU8_READINESS_RECORD_FAILED')
  }
}

async function handleReadinessRead(
  request: FastifyRequest,
  reply: FastifyReply,
  service: AtomicUnitAu8ReadinessPort
) {
  try {
    const tenantId = request.tenantId
    if (!tenantId || !request.user?.id) return reply.status(401).send(errorBody('UNAUTHENTICATED'))
    const scope = scopeSchema.parse(request.query)
    const result = await service.read(routeScope(scope, tenantId))
    return reply.send({ status: 'ok', readiness: result })
  } catch (error) {
    return handleBoundedError(request, reply, error, 'AU8_READINESS_READ_FAILED')
  }
}

function routeScope(scope: z.infer<typeof scopeSchema>, tenantId: string) {
  return {
    tenantId,
    consumerId: scope.consumer_id,
    objectFamily: scope.object_family,
    profileId: scope.profile_id,
    labelKey: scope.label_key,
    sourceClass: scope.source_class,
    capabilityId: scope.capability_id,
    capabilityVersion: scope.capability_version,
  }
}

function createRelationCandidates(): AtomicUnitRelationCandidateRoutePort {
  return createAtomicUnitRelationCandidateService(getDatabase())
}

function createRetirement(): AtomicUnitLegacyRetirementRoutePort {
  const db = getDatabase()
  return new AtomicUnitLegacyRetirementService(
    new KyselyAtomicUnitAu7GovernanceGate(db),
    new KyselyAtomicUnitLegacyRetirementStore(db),
    new DurableAtomicUnitLegacyRetirementEvidenceVerifier(
      new KyselyAtomicUnitC15EvidenceStore(db),
      new FileAtomicUnitC15TrustRegistryProvider()
    )
  )
}

function createReadiness(): AtomicUnitAu8ReadinessPort {
  const db = getDatabase()
  return new KyselyAtomicUnitAu8ReadinessStore(db, new KyselyAtomicUnitLegacyRetirementStore(db))
}

function handleBoundedError(
  request: FastifyRequest,
  reply: FastifyReply,
  error: unknown,
  fallbackCode: string
) {
  if (error instanceof z.ZodError) return reply.status(400).send(errorBody('AU7_INVALID_REQUEST'))
  if (error instanceof AtomicUnitAu7GovernanceError) {
    return reply.status(403).send(errorBody(error.code))
  }
  if (error instanceof AtomicUnitGovernedActionError) {
    return reply.status(error.statusCode).send(errorBody(error.code))
  }
  request.log.error({ error }, fallbackCode)
  return reply.status(409).send(errorBody(fallbackCode))
}
