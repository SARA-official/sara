import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { sql } from 'kysely'
import { z, ZodError } from 'zod'

import { getDatabase } from '../config/database'
import { getRedisConnection } from '../config/redis'
import {
  PLATFORM_GATE_CODED_DENIAL,
  assertPlatformAdmin,
  isTenantAdmin,
  requireAuth,
} from '../middleware/auth'
import { createAtomicUnitGovernedActionCoordinator } from '../services/atomic-units/AtomicUnitGovernedActionFactory'
import type { AtomicUnitGovernedActionCoordinatorPort } from './atomic-unit-governed-actions'
import {
  AtomicUnitReviewActionTokenError,
  createAtomicUnitReviewCenterAtomicUnitsApi,
  type AtomicUnitReviewAllowedAction,
  type AtomicUnitReviewAssertion,
  type AtomicUnitReviewCenterAtomicUnitsApi,
  type AtomicUnitReviewPresentation,
  type AtomicUnitReviewRelationCandidate,
} from '../services/review-center/atomic-units'
import {
  ReviewCenterGovernanceError,
  type ReviewCenterGovernanceCapabilityDetail,
  type ReviewCenterGovernanceCatalog,
  type ReviewCenterGovernancePreview,
} from '../services/review-center/governance/types'
import { reviewCenterGovernanceService } from '../services/review-center/governance/HumanReviewGovernanceService'
import {
  getReviewCenterReferenceCodec,
  ReviewCenterReferenceError,
  type ReviewCenterReferenceCodec,
} from '../services/review-center/ReviewCenterReferenceCodec'
import {
  createQualityLifecycleService,
  type QualityLifecycleDetail,
} from '../services/review-center/quality'

const searchSchema = z
  .object({
    query: z.string().trim().max(500).default(''),
    cursor: z.string().trim().min(1).max(2_000).optional(),
    limit: z.coerce.number().int().min(1).max(50).default(25),
  })
  .strict()
const referenceParamsSchema = z.object({ reference: z.string().trim().min(20).max(4_000) }).strict()
const atomicPreviewSchema = z
  .object({
    action: z.enum([
      'confirm',
      'reject',
      'correct',
      'promote_scope',
      'invalidate',
      'retract',
      'forget',
    ]),
    targetReference: z.string().trim().min(20).max(4_000),
    correctionText: z.string().trim().min(1).max(4_000).nullable().optional(),
    proposedScope: z
      .record(z.string().min(1).max(80), z.string().min(1).max(240))
      .nullable()
      .optional(),
  })
  .strict()
const atomicConfirmSchema = z.object({ token: z.string().trim().min(20).max(500) }).strict()
const capabilityPreviewSchema = z
  .object({
    kind: z.enum([
      'stage_change',
      'emergency_disable',
      'emergency_restore',
      'fallback_retirement',
      'fallback_restore',
      'retire',
      'restore',
    ]),
    targetStage: z.enum(['shadow', 'canary', 'preferred', 'default']).optional(),
  })
  .strict()
  .superRefine((value, context) => {
    if (value.kind === 'stage_change' && value.targetStage === undefined) {
      context.addIssue({
        code: 'custom',
        path: ['targetStage'],
        message: 'A target stage is required for a stage change.',
      })
    }
    if (value.kind !== 'stage_change' && value.targetStage !== undefined) {
      context.addIssue({
        code: 'custom',
        path: ['targetStage'],
        message: 'A target stage is valid only for a stage change.',
      })
    }
  })
const capabilityConfirmSchema = z
  .object({
    token: z.string().uuid(),
    revision: z.string().regex(/^[a-f0-9]{64}$/),
    reason: z.string().trim().min(1).max(2_000),
  })
  .strict()

interface GovernanceApi {
  listCapabilities(input: { tenantId: string }): Promise<ReviewCenterGovernanceCatalog>
  getCapability(input: {
    tenantId: string
    capabilityId: string
    capabilityVersion: string
  }): Promise<ReviewCenterGovernanceCapabilityDetail>
  previewStageChange(input: {
    tenantId: string
    actorUserId: string
    capabilityId: string
    capabilityVersion: string
    targetStage: 'shadow' | 'canary' | 'preferred' | 'default'
  }): Promise<ReviewCenterGovernancePreview>
  previewEmergencyDisable(input: CapabilityActorInput): Promise<ReviewCenterGovernancePreview>
  previewEmergencyRestore(input: CapabilityActorInput): Promise<ReviewCenterGovernancePreview>
  previewFallbackRetirement(input: CapabilityActorInput): Promise<ReviewCenterGovernancePreview>
  previewFallbackRestore(input: CapabilityActorInput): Promise<ReviewCenterGovernancePreview>
  confirm(input: {
    tenantId: string
    actorUserId: string
    previewId: string
    previewHash: string
    reason: string
  }): Promise<unknown>
}

interface CapabilityActorInput {
  tenantId: string
  actorUserId: string
  capabilityId: string
  capabilityVersion: string
}

interface QualityApi {
  getDetailByIdentity(input: {
    tenantId: string
    capabilityId: string
    capabilityVersion: string
  }): Promise<QualityLifecycleDetail>
}

export interface ReviewerCandidate {
  id: string
  label: string
  email: string | null
  role: 'admin' | 'user' | 'viewer'
}

export interface ReviewerDirectory {
  list(input: { tenantId: string }): Promise<ReviewerCandidate[]>
}

const reviewerCandidateListSchema = z.array(
  z.object({
    id: z.string().uuid(),
    label: z.string().trim().min(1).max(200),
    email: z.string().email().max(320).nullable(),
    role: z.enum(['admin', 'user', 'viewer']),
  })
)

export interface ReviewCenterAdvancedRoutesOptions {
  authPreHandler?: typeof requireAuth
  atomicUnits?: AtomicUnitReviewCenterAtomicUnitsApi
  atomicCoordinator?: AtomicUnitGovernedActionCoordinatorPort
  governance?: GovernanceApi
  quality?: QualityApi
  references?: ReviewCenterReferenceCodec
  reviewerDirectory?: ReviewerDirectory
}

function decodeExactReference(
  codec: ReviewCenterReferenceCodec,
  input: {
    reference: string
    tenantId: string
    kind: 'capability' | 'atomic_object' | 'atomic_target'
    count: number
  }
): readonly string[] {
  const values = codec.decode(input)
  if (values.length !== input.count) throw new ReviewCenterReferenceError()
  return values
}

export async function reviewCenterAdvancedRoutes(
  fastify: FastifyInstance,
  options: ReviewCenterAdvancedRoutesOptions = {}
): Promise<void> {
  const authPreHandler = options.authPreHandler ?? requireAuth
  const atomicUnits =
    options.atomicUnits ??
    createAtomicUnitReviewCenterAtomicUnitsApi({ db: getDatabase(), redis: getRedisConnection() })
  const atomicCoordinator =
    options.atomicCoordinator ?? createAtomicUnitGovernedActionCoordinator(getDatabase())
  const governance = options.governance ?? reviewCenterGovernanceService
  const references = options.references ?? getReviewCenterReferenceCodec()
  const quality = options.quality ?? createQualityLifecycleService({})
  const reviewerDirectory = options.reviewerDirectory ?? { list: listTenantReviewerCandidates }

  fastify.get(
    '/api/admin/review-center/reviewer-candidates',
    { preHandler: [authPreHandler] },
    async (request, reply) => {
      if (!authorizePlatformAdmin(request, reply)) return
      try {
        const reviewers = await reviewerDirectory.list({ tenantId: request.tenantId! })
        return reply.send(reviewerCandidateListSchema.parse(reviewers))
      } catch (error) {
        return sendAdvancedError(request, reply, error, 'list eligible tenant reviewers')
      }
    }
  )

  fastify.get(
    '/api/review-center/quality',
    { preHandler: [authPreHandler] },
    async (request, reply) => {
      if (!authorizeTenantAdmin(request, reply)) return
      try {
        const catalog = await governance.listCapabilities({ tenantId: request.tenantId! })
        return reply.send({
          schema: 'sara.review-center.quality-list.v1',
          items: catalog.capabilities.map((detail) => ({
            reference: references.encode({
              tenantId: request.tenantId!,
              kind: 'capability',
              values: [detail.capability.id, detail.capability.version],
            }),
            label: detail.capability.exactVersionLabel,
            sourceLabel: detail.provider.label,
            status: evidenceStatus(detail),
          })),
          limitations: catalog.limitations,
        })
      } catch (error) {
        return sendAdvancedError(request, reply, error, 'list capability quality')
      }
    }
  )

  fastify.get(
    '/api/review-center/quality/:reference',
    { preHandler: [authPreHandler] },
    async (request, reply) => {
      if (!authorizeTenantAdmin(request, reply)) return
      try {
        const { reference } = referenceParamsSchema.parse(request.params)
        const [capabilityId, capabilityVersion] = decodeExactReference(references, {
          reference,
          tenantId: request.tenantId!,
          kind: 'capability',
          count: 2,
        })
        return reply.send(
          await quality.getDetailByIdentity({
            tenantId: request.tenantId!,
            capabilityId: capabilityId!,
            capabilityVersion: capabilityVersion!,
          })
        )
      } catch (error) {
        return sendAdvancedError(request, reply, error, 'load capability quality')
      }
    }
  )

  fastify.get(
    '/api/review-center/atomic-units',
    { preHandler: [authPreHandler] },
    async (request, reply) => {
      if (!authorizeTenantAdmin(request, reply)) return
      try {
        const query = searchSchema.parse(request.query)
        const result = await atomicUnits.search({
          tenantId: request.tenantId!,
          actorUserId: request.user!.id,
          query: query.query,
          cursor: query.cursor,
          limit: query.limit,
        })
        return reply.send({
          schema: 'sara.review-center.atomic-units.v1',
          items: result.items.map((item) => ({
            reference: references.encode({
              tenantId: request.tenantId!,
              kind: 'atomic_object',
              values: [item.technical.objectRefId],
            }),
            name: item.name,
            type: item.type,
            description: item.description,
            assertionCount: item.assertionCount,
            freshness: item.freshness,
            visibility: item.visibility,
            updatedAt: item.updatedAt,
          })),
          page: result.page,
          limitations: result.limitations,
        })
      } catch (error) {
        return sendAdvancedError(request, reply, error, 'search Atomic Units')
      }
    }
  )

  fastify.get(
    '/api/review-center/atomic-units/:reference',
    { preHandler: [authPreHandler] },
    async (request, reply) => {
      if (!authorizeTenantAdmin(request, reply)) return
      try {
        const { reference } = referenceParamsSchema.parse(request.params)
        const [objectRefId] = decodeExactReference(references, {
          reference,
          tenantId: request.tenantId!,
          kind: 'atomic_object',
          count: 1,
        })
        const presentation = await atomicUnits.present({
          tenantId: request.tenantId!,
          actorUserId: request.user!.id,
          objectRefId: objectRefId!,
          limit: 50,
        })
        if (!presentation) {
          return reply.status(404).send({
            error: {
              code: 'ATOMIC_UNIT_NOT_FOUND',
              message: 'The Atomic Unit object was not found.',
            },
          })
        }
        return reply.send(
          presentAtomicObject(presentation, reference, request.tenantId!, references)
        )
      } catch (error) {
        return sendAdvancedError(request, reply, error, 'load an Atomic Unit object')
      }
    }
  )

  fastify.post(
    '/api/review-center/atomic-units/actions/preview',
    { preHandler: [authPreHandler] },
    async (request, reply) => {
      if (!authorizeTenantAdmin(request, reply)) return
      try {
        const body = atomicPreviewSchema.parse(request.body)
        const [targetKind, targetId] = decodeExactReference(references, {
          reference: body.targetReference,
          tenantId: request.tenantId!,
          kind: 'atomic_target',
          count: 2,
        })
        if (targetKind !== 'unit' && targetKind !== 'relation_candidate') {
          throw new ReviewCenterReferenceError()
        }
        const result = await atomicUnits.prepareAction({
          tenantId: request.tenantId!,
          actorUserId: request.user!.id,
          action: body.action,
          target: { kind: targetKind, technical: { targetId: targetId! } },
          correctionText: body.correctionText,
          proposedScope: body.proposedScope,
        })
        if (result.status === 'unavailable') {
          return reply.status(409).send({
            error: { code: result.unavailable.code, message: result.unavailable.reason },
          })
        }
        return reply.send({
          schema: 'sara.review-center.governed-action-preview.v1',
          token: result.actionToken,
          title: `${result.preview.action.label}: ${result.preview.target.name}`,
          actionLabel: result.preview.action.label,
          summary: result.preview.effect,
          affectedScope: `${result.preview.target.type.label} in the selected workspace`,
          preconditions: [
            result.preview.policy.status.label,
            `Policy stage: ${result.preview.policy.stage.label}`,
            ...result.preview.warnings,
          ],
          blockedEvidence: result.preview.limitations.map((limitation) => ({
            label: limitation,
            impact: 'The authoritative owner will revalidate this limitation at confirmation.',
            nextAction: 'Resolve the limitation or request a new preview.',
          })),
          expiresAt: result.expiresAt,
          confirmationNoteRequired: false,
        })
      } catch (error) {
        return sendAdvancedError(request, reply, error, 'preview an Atomic Unit action')
      }
    }
  )

  fastify.post(
    '/api/review-center/atomic-units/actions/confirm',
    { preHandler: [authPreHandler] },
    async (request, reply) => {
      if (!authorizeTenantAdmin(request, reply)) return
      try {
        const body = atomicConfirmSchema.parse(request.body)
        const resolved = await atomicUnits.resolveActionToken({
          token: body.token,
          tenantId: request.tenantId!,
          actorUserId: request.user!.id,
        })
        const result = await atomicCoordinator.execute(resolved.input)
        return reply.send({
          schema: 'sara.review-center.governed-action-result.v1',
          status: result.state,
          actionLabel: humanize(result.action),
          auditRef: result.operationId,
          exactRetry: result.exactRetry,
        })
      } catch (error) {
        return sendAdvancedError(request, reply, error, 'confirm an Atomic Unit action')
      }
    }
  )

  fastify.get(
    '/api/admin/review-center/capabilities',
    { preHandler: [authPreHandler] },
    async (request, reply) => {
      if (!authorizePlatformAdmin(request, reply)) return
      try {
        const catalog = await governance.listCapabilities({ tenantId: request.tenantId! })
        return reply.send({
          schema: 'sara.review-center.capabilities.v1',
          items: catalog.capabilities.map((detail) =>
            presentCapabilityListItem(detail, request.tenantId!, references)
          ),
          limitations: catalog.limitations,
        })
      } catch (error) {
        return sendAdvancedError(request, reply, error, 'list capability governance')
      }
    }
  )

  fastify.get(
    '/api/admin/review-center/capabilities/:reference',
    { preHandler: [authPreHandler] },
    async (request, reply) => {
      if (!authorizePlatformAdmin(request, reply)) return
      try {
        const { reference } = referenceParamsSchema.parse(request.params)
        const [capabilityId, capabilityVersion] = decodeExactReference(references, {
          reference,
          tenantId: request.tenantId!,
          kind: 'capability',
          count: 2,
        })
        const detail = await governance.getCapability({
          tenantId: request.tenantId!,
          capabilityId: capabilityId!,
          capabilityVersion: capabilityVersion!,
        })
        return reply.send(presentCapabilityDetail(detail, reference))
      } catch (error) {
        return sendAdvancedError(request, reply, error, 'load capability governance')
      }
    }
  )

  fastify.post(
    '/api/admin/review-center/capabilities/:reference/preview',
    { preHandler: [authPreHandler] },
    async (request, reply) => {
      if (!authorizePlatformAdmin(request, reply)) return
      try {
        const { reference } = referenceParamsSchema.parse(request.params)
        const body = capabilityPreviewSchema.parse(request.body)
        const [capabilityId, capabilityVersion] = decodeExactReference(references, {
          reference,
          tenantId: request.tenantId!,
          kind: 'capability',
          count: 2,
        })
        const input = {
          tenantId: request.tenantId!,
          actorUserId: request.user!.id,
          capabilityId: capabilityId!,
          capabilityVersion: capabilityVersion!,
        }
        const preview =
          body.kind === 'stage_change'
            ? await governance.previewStageChange({ ...input, targetStage: body.targetStage! })
            : body.kind === 'emergency_disable'
              ? await governance.previewEmergencyDisable(input)
              : body.kind === 'emergency_restore'
                ? await governance.previewEmergencyRestore(input)
                : body.kind === 'fallback_restore' || body.kind === 'restore'
                  ? await governance.previewFallbackRestore(input)
                  : await governance.previewFallbackRetirement(input)
        return reply.send(presentCapabilityPreview(preview))
      } catch (error) {
        return sendAdvancedError(request, reply, error, 'preview capability governance')
      }
    }
  )

  fastify.post(
    '/api/admin/review-center/capabilities/confirm',
    { preHandler: [authPreHandler] },
    async (request, reply) => {
      if (!authorizePlatformAdmin(request, reply)) return
      try {
        const body = capabilityConfirmSchema.parse(request.body)
        const result = await governance.confirm({
          tenantId: request.tenantId!,
          actorUserId: request.user!.id,
          previewId: body.token,
          previewHash: body.revision,
          reason: body.reason,
        })
        return reply.send(result)
      } catch (error) {
        return sendAdvancedError(request, reply, error, 'confirm capability governance')
      }
    }
  )
}

function presentAtomicObject(
  presentation: AtomicUnitReviewPresentation,
  reference: string,
  tenantId: string,
  references: ReviewCenterReferenceCodec
) {
  return {
    schema: 'sara.review-center.atomic-unit.v1',
    reference,
    object: {
      name: presentation.object.name,
      type: presentation.object.type,
      description: presentation.object.description,
      assertionCount: presentation.object.assertionCount,
      freshness: presentation.object.freshness,
      visibility: presentation.object.visibility,
      updatedAt: presentation.object.updatedAt,
    },
    state: presentation.state,
    support: presentation.support,
    freshness: presentation.freshness,
    assertions: presentation.assertions.map((assertion) =>
      presentAssertion(assertion, tenantId, references)
    ),
    relationCandidates: presentation.relationCandidates.map((relation) =>
      presentRelation(relation, tenantId, references)
    ),
    coverage: presentation.coverage,
    visibility: presentation.visibility,
    limitations: presentation.limitations,
    technical: [
      { label: 'Protected object reference', value: reference },
      { label: 'Returned assertions', value: String(presentation.coverage.returnedAssertions) },
    ],
  }
}

function presentAssertion(
  assertion: AtomicUnitReviewAssertion,
  tenantId: string,
  references: ReviewCenterReferenceCodec
) {
  return {
    label: assertion.label,
    state: assertion.state,
    assertion: assertion.assertion,
    support: assertion.support,
    freshness: assertion.freshness,
    evidence: assertion.evidence.map(stripEvidenceTechnical),
    contradictions: assertion.contradictions.map((contradiction) => ({
      assertion: contradiction.assertion,
      support: contradiction.support,
      evidence: contradiction.evidence.map(stripEvidenceTechnical),
      limitations: contradiction.limitations,
    })),
    transitions: assertion.transitions.map(stripTransitionTechnical),
    visibility: assertion.visibility,
    limitations: assertion.limitations,
    actions: presentActions(
      assertion.allowedActions,
      assertion.technical.unitId
        ? references.encode({
            tenantId,
            kind: 'atomic_target',
            values: ['unit', assertion.technical.unitId],
          })
        : null
    ),
    technical: [
      { label: 'Head version', value: String(assertion.technical.headVersion) },
      { label: 'Head key hash', value: assertion.technical.headKeyHash },
      ...(assertion.technical.semanticFingerprint
        ? [{ label: 'Semantic fingerprint', value: assertion.technical.semanticFingerprint }]
        : []),
    ],
  }
}

function presentRelation(
  relation: AtomicUnitReviewRelationCandidate,
  tenantId: string,
  references: ReviewCenterReferenceCodec
) {
  const targetReference = references.encode({
    tenantId,
    kind: 'atomic_target',
    values: ['relation_candidate', relation.technical.candidateId],
  })
  return {
    relation: relation.relation,
    source: relation.source,
    target: relation.target,
    state: relation.state,
    support: relation.support,
    freshness: relation.freshness,
    evidence: relation.evidence.map(stripEvidenceTechnical),
    contradictions: relation.contradictions,
    transitions: relation.transitions.map(stripTransitionTechnical),
    visibility: relation.visibility,
    limitations: relation.limitations,
    actions: presentActions(relation.allowedActions, targetReference),
    technical: [
      { label: 'Revision', value: String(relation.technical.revision) },
      { label: 'Source hash', value: relation.technical.sourceHash },
    ],
  }
}

function presentActions(
  actions: readonly AtomicUnitReviewAllowedAction[],
  targetReference: string | null
) {
  return actions.map((action) => ({
    value: action.action.value,
    label: action.action.label,
    description: action.description,
    available: action.status === 'available' && targetReference !== null,
    unavailableReason:
      action.status === 'available' && targetReference === null
        ? 'The current assertion has no governed action target.'
        : action.unavailableReason,
    targetReference,
  }))
}

function stripEvidenceTechnical(evidence: AtomicUnitReviewAssertion['evidence'][number]) {
  return {
    label: evidence.label,
    source: evidence.source,
    role: evidence.role,
    observedAt: evidence.observedAt,
    visibility: evidence.visibility,
    trust: evidence.trust,
    locator: evidence.locator,
  }
}

function stripTransitionTechnical(transition: AtomicUnitReviewAssertion['transitions'][number]) {
  return {
    transition: transition.transition,
    from: transition.from,
    to: transition.to,
    reason: transition.reason,
    actor: transition.actor,
    effectiveAt: transition.effectiveAt,
  }
}

function presentCapabilityListItem(
  detail: ReviewCenterGovernanceCapabilityDetail,
  tenantId: string,
  references: ReviewCenterReferenceCodec
) {
  return {
    reference: references.encode({
      tenantId,
      kind: 'capability',
      values: [detail.capability.id, detail.capability.version],
    }),
    providerLabel: detail.provider.label,
    capabilityLabel: detail.capability.label,
    versionLabel: detail.capability.version,
    stage: {
      value: detail.rollout.stage ?? 'unconfigured',
      label: detail.rollout.stageLabel,
    },
    status: evidenceStatus(detail),
    emergencyDisabled: detail.rollout.emergencyDisabled,
    affectedScope: 'Selected workspace, exact capability version',
  }
}

function presentCapabilityDetail(
  detail: ReviewCenterGovernanceCapabilityDetail,
  reference: string
) {
  const status = evidenceStatus(detail)
  const representative = detail.evidence.artifacts.find(
    (artifact) => artifact.kind === 'representative_suite'
  )
  const canRequestRetirement = detail.fallback.registered && detail.fallback.lifecycle === 'active'
  return {
    schema: 'sara.review-center.capability.v1',
    reference,
    providerLabel: detail.provider.label,
    capabilityLabel: detail.capability.label,
    versionLabel: detail.capability.version,
    stage: { value: detail.rollout.stage ?? 'unconfigured', label: detail.rollout.stageLabel },
    status,
    emergencyDisabled: detail.rollout.emergencyDisabled,
    scorecard: {
      summary: detail.evidence.scorecard
        ? `${humanize(detail.evidence.scorecard.status)} scorecard with ${detail.evidence.scorecard.sampleSize} reviewed samples.`
        : 'No exact-version quality scorecard is available.',
      status,
      representativeEvidence: representative?.present ? 'Present' : 'Missing',
    },
    criticalFailures: detail.evidence.criticalFailures,
    affectedScope: 'Selected workspace, exact capability version',
    fallbackImpact: detail.fallback.registered
      ? `${detail.fallback.capabilityLabel} is ${humanize(detail.fallback.lifecycle)}.`
      : 'No capability-local fallback is registered.',
    rollbackPath: detail.rollout.decisionId
      ? 'A new governed preview can return this exact version to its prior stage.'
      : 'No prior governed rollout decision is available.',
    expiresAt: null,
    retirement: {
      available: canRequestRetirement,
      unavailableReason: canRequestRetirement
        ? null
        : detail.fallback.registered
          ? 'The registered fallback is not in an active lifecycle state.'
          : 'No registered fallback can be retired for this capability version.',
      lifecycle: detail.fallback.lifecycle,
      blockedEvidence: detail.evidence.missingEvidence.map((missing) => ({
        label: missing,
        impact:
          'The authoritative retirement preview will also require zero-reader and restore evidence.',
        nextAction: 'Generate and validate the missing canonical evidence.',
      })),
    },
    technical: [
      { label: 'Governance owner', value: detail.ownership?.governance ?? 'Not registered' },
      { label: 'Authorization owner', value: detail.ownership?.authorization ?? 'Not registered' },
      { label: 'Tenant consent', value: detail.tenantConnectionConsent.label },
    ],
  }
}

function presentCapabilityPreview(preview: ReviewCenterGovernancePreview) {
  return {
    schema: 'sara.review-center.capability-change-preview.v1',
    token: preview.identity.previewId,
    revision: preview.identity.previewHash,
    title: `${humanize(preview.kind)}: ${preview.capability.label}`,
    changeLabel: humanize(preview.kind),
    summary: preview.confirmation.available
      ? `Move from ${preview.currentState.rolloutStageLabel} to ${preview.targetState.rolloutStageLabel}.`
      : 'This change is blocked by current evidence or state.',
    affectedScope: preview.affectedScope.label,
    fallbackImpact: `${preview.fallbackImpact.label}: ${preview.fallbackImpact.detail}`,
    rollbackPath: `${preview.rollback.label}: ${preview.rollback.detail}`,
    expiresAt: preview.identity.expiresAt,
    blockedEvidence: preview.confirmation.blockers.map((blocker) => ({
      label: blocker,
      impact: 'Confirmation remains unavailable until the authoritative owner passes this check.',
      nextAction: 'Resolve the evidence or state blocker, then request a new preview.',
    })),
  }
}

function evidenceStatus(detail: ReviewCenterGovernanceCapabilityDetail) {
  if (detail.evidence.criticalFailures.length > 0) return { value: 'fail', label: 'Failed' }
  if (!detail.evidence.scorecard || detail.evidence.missingEvidence.length > 0) {
    return { value: 'blocked', label: 'Blocked by missing evidence' }
  }
  if (detail.evidence.scorecard.status === 'incomplete') {
    return { value: 'partial', label: 'Partial evidence' }
  }
  if (detail.evidence.scorecard.status === 'failed') return { value: 'fail', label: 'Failed' }
  return { value: 'pass', label: 'Passing' }
}

async function listTenantReviewerCandidates(input: {
  tenantId: string
}): Promise<ReviewerCandidate[]> {
  const db = getDatabase()
  const result = await sql<{
    id: string
    role: ReviewerCandidate['role']
    displayName: string | null
    fullName: string | null
    email: string | null
  }>`
    SELECT
      ur.user_id AS id,
      ur.role,
      up.display_name AS "displayName",
      up.full_name AS "fullName",
      up.email
    FROM user_roles ur
    LEFT JOIN user_profiles up ON up.user_id = ur.user_id
    WHERE ur.tenant_id = ${input.tenantId}
    ORDER BY up.display_name ASC, up.full_name ASC, up.email ASC
  `.execute(db)

  return result.rows.map((row) => {
    const email = cleanCandidateText(row.email)
    return {
      id: row.id,
      label:
        cleanCandidateText(row.displayName) ??
        cleanCandidateText(row.fullName) ??
        email ??
        'Unnamed tenant member',
      email,
      role: row.role,
    }
  })
}

function cleanCandidateText(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null
}

function authorizeTenantAdmin(request: FastifyRequest, reply: FastifyReply): boolean {
  if (!request.user || !request.tenantId) {
    void reply
      .status(401)
      .send({ error: { code: 'UNAUTHENTICATED', message: 'Authentication is required.' } })
    return false
  }
  if (!isTenantAdmin(request.user)) {
    void reply.status(403).send({
      error: { code: 'FORBIDDEN', message: 'Tenant administrator permission is required.' },
    })
    return false
  }
  return true
}

function authorizePlatformAdmin(request: FastifyRequest, reply: FastifyReply): boolean {
  // Composed, not duplicated: the tenant-admin gate still runs first, and only the platform
  // privilege decision itself is delegated to the single implementation in middleware/auth.
  if (!authorizeTenantAdmin(request, reply)) return false
  return assertPlatformAdmin(request, reply, { denial: PLATFORM_GATE_CODED_DENIAL })
}

function sendAdvancedError(
  request: FastifyRequest,
  reply: FastifyReply,
  error: unknown,
  operation: string
) {
  if (error instanceof ZodError || error instanceof ReviewCenterReferenceError) {
    return reply.status(400).send({
      error: {
        code: 'INVALID_REVIEW_CENTER_REQUEST',
        message: 'The Review Center request is invalid.',
      },
    })
  }
  if (error instanceof ReviewCenterGovernanceError) {
    return reply.status(error.statusCode).send({
      error: { code: error.code, message: error.message, context: error.context },
    })
  }
  if (error instanceof AtomicUnitReviewActionTokenError) {
    return reply
      .status(error.statusCode)
      .send({ error: { code: error.code, message: error.message } })
  }
  if (
    error &&
    typeof error === 'object' &&
    'statusCode' in error &&
    'code' in error &&
    typeof error.statusCode === 'number' &&
    typeof error.code === 'string'
  ) {
    return reply.status(error.statusCode).send({
      error: {
        code: error.code,
        message: error instanceof Error ? error.message : 'The governed action failed.',
      },
    })
  }
  request.log.error({ error, operation }, `Failed to ${operation}`)
  return reply.status(500).send({
    error: { code: 'REVIEW_CENTER_OPERATION_FAILED', message: `Unable to ${operation}.` },
  })
}

function humanize(value: string): string {
  return value.replace(/[._-]+/g, ' ').replace(/\b\w/g, (character) => character.toUpperCase())
}
