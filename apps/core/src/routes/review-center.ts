import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { z, ZodError } from 'zod'

import {
  PLATFORM_GATE_CODED_DENIAL,
  assertPlatformAdmin,
  isPlatformAdmin,
  isTenantAdmin,
  requireAuth,
} from '../middleware/auth'
import {
  reviewBatchRegistrationInputSchema,
  reviewBatchRegistrationResultSchema,
  reviewBulkConfirmInputSchema,
  reviewBulkPreviewInputSchema,
  reviewDraftInputSchema,
  reviewFinalizeInputSchema,
  reviewMaterializeInputSchema,
  reviewMaterializeResultSchema,
  platformReviewMutationReasonSchema,
  reviewerKeyEnrollmentInputSchema,
  reviewerKeyRevocationInputSchema,
  reviewerKeyMetadataSchema,
  reviewQueueQuerySchema,
} from '../services/review-center/contracts'
import { ReviewCenterPersistenceError } from '../services/review-center/ReviewCenterRepository'
import {
  ReviewCenterError,
  reviewCenterReviewerKeyService,
  reviewCenterService,
  type ReviewCenterService,
} from '../services/review-center/ReviewCenterService'
import {
  reviewCenterOverviewService,
  type ReviewCenterOverviewService,
} from '../services/review-center/ReviewCenterOverviewService'
import {
  ReviewCenterSigningError,
  type ReviewCenterReviewerKeyService,
} from '../services/review-center/ReviewCenterSigner'

const itemParamsSchema = z.object({ itemId: z.string().uuid() }).strict()
const keyParamsSchema = z.object({ keyEnvelopeId: z.string().uuid() }).strict()
const handoffProcessInputSchema = z
  .object({ limit: z.coerce.number().int().min(1).max(25).default(10) })
  .strict()
const adminTenantParamsSchema = z.object({ tenantId: z.string().uuid() }).strict()
const platformMaterializeInputSchema = reviewMaterializeInputSchema
  .extend({ reason: platformReviewMutationReasonSchema })
  .strict()
const platformHandoffProcessInputSchema = handoffProcessInputSchema
  .extend({ reason: platformReviewMutationReasonSchema })
  .strict()
const platformBatchRegistrationInputSchema = reviewBatchRegistrationInputSchema
  .extend({ reason: platformReviewMutationReasonSchema })
  .strict()

export interface ReviewCenterOverviewReader {
  getOverview: ReviewCenterOverviewService['getOverview']
}

export interface ReviewCenterActionService {
  listQueue: ReviewCenterService['listQueue']
  getItem: ReviewCenterService['getItem']
  saveDraft: ReviewCenterService['saveDraft']
  finalizeItem: ReviewCenterService['finalizeItem']
  previewBulk: ReviewCenterService['previewBulk']
  confirmBulk: ReviewCenterService['confirmBulk']
  materializeAvailable: ReviewCenterService['materializeAvailable']
  getEvaluationHandoffSummary: ReviewCenterService['getEvaluationHandoffSummary']
  processEvaluationHandoffs: ReviewCenterService['processEvaluationHandoffs']
  registerBatch: ReviewCenterService['registerBatch']
}

export interface ReviewCenterKeyManager {
  list: ReviewCenterReviewerKeyService['list']
  enroll: ReviewCenterReviewerKeyService['enroll']
  revoke: ReviewCenterReviewerKeyService['revoke']
}

export interface ReviewCenterRoutesOptions {
  authPreHandler?: typeof requireAuth
  overviewService?: ReviewCenterOverviewReader
  actionService?: ReviewCenterActionService
  keyService?: ReviewCenterKeyManager
}

export async function reviewCenterRoutes(
  fastify: FastifyInstance,
  options: ReviewCenterRoutesOptions = {}
): Promise<void> {
  const authPreHandler = options.authPreHandler ?? requireAuth
  const overviewService = options.overviewService ?? reviewCenterOverviewService
  const actionService = options.actionService ?? reviewCenterService
  const keyService = options.keyService ?? reviewCenterReviewerKeyService
  const tenantAdminPreHandler = [authPreHandler]

  fastify.get(
    '/api/review-center/overview',
    { preHandler: tenantAdminPreHandler },
    async (request, reply) => {
      if (!authorizeTenantAdmin(request, reply)) return
      try {
        return reply.send(await overviewService.getOverview({ tenantId: request.tenantId! }))
      } catch (error) {
        return sendRouteError(request, reply, error, 'load the Human Review Center overview')
      }
    }
  )

  fastify.get(
    '/api/review-center/queue',
    { preHandler: tenantAdminPreHandler },
    async (request, reply) => {
      if (!authorizeTenantAdmin(request, reply)) return
      try {
        const query = reviewQueueQuerySchema.parse(request.query)
        return reply.send(await actionService.listQueue({ tenantId: request.tenantId!, query }))
      } catch (error) {
        return sendRouteError(request, reply, error, 'load the Human Review Center queue')
      }
    }
  )

  fastify.get(
    '/api/review-center/items/:itemId',
    { preHandler: tenantAdminPreHandler },
    async (request, reply) => {
      if (!authorizeTenantAdmin(request, reply)) return
      try {
        const { itemId } = itemParamsSchema.parse(request.params)
        return reply.send(
          await actionService.getItem({
            tenantId: request.tenantId!,
            itemId,
            reviewerUserId: request.user!.id,
          })
        )
      } catch (error) {
        return sendRouteError(request, reply, error, 'load a Human Review Center item')
      }
    }
  )

  fastify.put(
    '/api/review-center/items/:itemId/draft',
    { preHandler: tenantAdminPreHandler },
    async (request, reply) => {
      if (!authorizeTenantAdmin(request, reply)) return
      try {
        const { itemId } = itemParamsSchema.parse(request.params)
        const body = reviewDraftInputSchema.parse(request.body)
        return reply.send(
          await actionService.saveDraft({
            tenantId: request.tenantId!,
            reviewerUserId: request.user!.id,
            itemId,
            expectedRevision: body.revision,
            decision: body.decision,
            notes: body.notes,
            changes: body.changes,
            correction: body.correction,
            observation: body.observation,
          })
        )
      } catch (error) {
        return sendRouteError(request, reply, error, 'save a Human Review Center draft')
      }
    }
  )

  fastify.post(
    '/api/review-center/items/:itemId/finalize',
    { preHandler: tenantAdminPreHandler },
    async (request, reply) => {
      if (!authorizeTenantAdmin(request, reply)) return
      try {
        const { itemId } = itemParamsSchema.parse(request.params)
        const body = reviewFinalizeInputSchema.parse(request.body)
        return reply.send(
          await actionService.finalizeItem({
            tenantId: request.tenantId!,
            reviewerUserId: request.user!.id,
            itemId,
            expectedRevision: body.revision,
            idempotencyKey: body.idempotencyKey,
            decision: body.decision,
            notes: body.notes,
            changes: body.changes,
            correction: body.correction,
            observation: body.observation,
          })
        )
      } catch (error) {
        return sendRouteError(request, reply, error, 'finalize a Human Review Center item')
      }
    }
  )

  fastify.post(
    '/api/review-center/bulk/preview',
    { preHandler: tenantAdminPreHandler },
    async (request, reply) => {
      if (!authorizeTenantAdmin(request, reply)) return
      try {
        const payload = reviewBulkPreviewInputSchema.parse(request.body)
        return reply.send(
          await actionService.previewBulk({
            tenantId: request.tenantId!,
            reviewerUserId: request.user!.id,
            payload,
          })
        )
      } catch (error) {
        return sendRouteError(request, reply, error, 'preview Human Review Center bulk action')
      }
    }
  )

  fastify.post(
    '/api/review-center/bulk/confirm',
    { preHandler: tenantAdminPreHandler },
    async (request, reply) => {
      if (!authorizeTenantAdmin(request, reply)) return
      try {
        const body = reviewBulkConfirmInputSchema.parse(request.body)
        return reply.send(
          await actionService.confirmBulk({
            tenantId: request.tenantId!,
            reviewerUserId: request.user!.id,
            previewId: body.previewId,
            revision: body.revision,
            idempotencyKey: body.idempotencyKey,
          })
        )
      } catch (error) {
        return sendRouteError(request, reply, error, 'confirm Human Review Center bulk action')
      }
    }
  )

  fastify.post(
    '/api/review-center/materialize',
    { preHandler: tenantAdminPreHandler },
    async (request, reply) => {
      if (!authorizeWorkspaceMutation(request, reply)) return
      try {
        const body = reviewMaterializeInputSchema.parse(request.body ?? {})
        const result = await actionService.materializeAvailable({
          tenantId: request.tenantId!,
          actorUserId: request.user!.id,
          limit: body.limit,
        })
        return reply.send(reviewMaterializeResultSchema.parse(result))
      } catch (error) {
        return sendRouteError(request, reply, error, 'discover Human Review Center work')
      }
    }
  )

  fastify.get(
    '/api/review-center/evaluation-handoffs',
    { preHandler: tenantAdminPreHandler },
    async (request, reply) => {
      if (!authorizeTenantAdmin(request, reply)) return
      try {
        return reply.send(
          await actionService.getEvaluationHandoffSummary({ tenantId: request.tenantId! })
        )
      } catch (error) {
        return sendRouteError(request, reply, error, 'load evaluation handoff status')
      }
    }
  )

  fastify.post(
    '/api/review-center/evaluation-handoffs/process',
    { preHandler: tenantAdminPreHandler },
    async (request, reply) => {
      if (!authorizeWorkspaceMutation(request, reply)) return
      try {
        const body = handoffProcessInputSchema.parse(request.body ?? {})
        return reply.send(
          await actionService.processEvaluationHandoffs({
            tenantId: request.tenantId!,
            limit: body.limit,
          })
        )
      } catch (error) {
        return sendRouteError(request, reply, error, 'retry evaluation handoffs')
      }
    }
  )

  fastify.post(
    '/api/review-center/batches/register',
    { preHandler: tenantAdminPreHandler },
    async (request, reply) => {
      if (!authorizePlatformAdmin(request, reply)) return
      return reply.status(410).send({
        error: {
          code: 'REVIEW_ADMIN_ENDPOINT_MOVED',
          message: 'Use the explicit platform Review Center tenant endpoint.',
        },
      })
    }
  )

  fastify.post(
    '/api/admin/review-center/tenants/:tenantId/materialize',
    { preHandler: tenantAdminPreHandler },
    async (request, reply) => {
      if (!authorizePlatformAdmin(request, reply)) return
      try {
        const { tenantId } = requireExplicitPlatformTarget(request)
        const body = platformMaterializeInputSchema.parse(request.body ?? {})
        const result = await actionService.materializeAvailable({
          tenantId,
          actorUserId: request.user!.id,
          limit: body.limit,
          platformAudit: platformMutationAudit(
            request,
            tenantId,
            body.reason,
            'review_center.materialize'
          ),
        })
        return reply.send(reviewMaterializeResultSchema.parse(result))
      } catch (error) {
        return sendRouteError(request, reply, error, 'discover platform-targeted review work')
      }
    }
  )

  fastify.post(
    '/api/admin/review-center/tenants/:tenantId/evaluation-handoffs/process',
    { preHandler: tenantAdminPreHandler },
    async (request, reply) => {
      if (!authorizePlatformAdmin(request, reply)) return
      try {
        const { tenantId } = requireExplicitPlatformTarget(request)
        const body = platformHandoffProcessInputSchema.parse(request.body ?? {})
        return reply.send(
          await actionService.processEvaluationHandoffs({
            tenantId,
            limit: body.limit,
            platformAudit: platformMutationAudit(
              request,
              tenantId,
              body.reason,
              'review_center.evaluation_handoffs.process'
            ),
          })
        )
      } catch (error) {
        return sendRouteError(
          request,
          reply,
          error,
          'process platform-targeted evaluation handoffs'
        )
      }
    }
  )

  fastify.post(
    '/api/admin/review-center/tenants/:tenantId/batches/register',
    { preHandler: tenantAdminPreHandler },
    async (request, reply) => {
      if (!authorizePlatformAdmin(request, reply)) return
      try {
        const { tenantId } = requireExplicitPlatformTarget(request)
        const body = platformBatchRegistrationInputSchema.parse(request.body)
        const batch = await actionService.registerBatch({
          tenantId,
          createdBy: request.user!.id,
          packetSourceRef: body.packetSourceRef,
          reviewerPacketSourceRef: body.reviewerPacketSourceRef,
          policySourceRef: body.policySourceRef,
          platformAudit: platformMutationAudit(
            request,
            tenantId,
            body.reason,
            'review_center.batch.register'
          ),
        })
        return reply.status(201).send(
          reviewBatchRegistrationResultSchema.parse({
            batchId: batch.id,
            status: batch.status,
            revision: batch.revision,
          })
        )
      } catch (error) {
        return sendRouteError(request, reply, error, 'register a platform-targeted review batch')
      }
    }
  )

  // Reviewer signing keys are a platform-operator surface that has always lived on a tenant path.
  // A path-based extraction would have missed them entirely, so they move under the platform path
  // now, ahead of the split, and the tenant paths stay as deprecation-marked aliases.
  const listReviewerKeys = async (request: FastifyRequest, reply: FastifyReply) => {
    if (!authorizePlatformAdmin(request, reply)) return
    try {
      const keys = await keyService.list({ tenantId: request.tenantId! })
      return reply.send(z.array(reviewerKeyMetadataSchema).parse(keys))
    } catch (error) {
      return sendRouteError(request, reply, error, 'list reviewer signing keys')
    }
  }

  const enrollReviewerKey = async (request: FastifyRequest, reply: FastifyReply) => {
    if (!authorizePlatformAdmin(request, reply)) return
    try {
      const body = reviewerKeyEnrollmentInputSchema.parse(request.body)
      const key = await keyService.enroll({
        tenantId: request.tenantId!,
        reviewerUserId: body.reviewerUserId,
        actorUserId: request.user!.id,
        rotateExisting: body.rotateExisting,
        reason: body.reason,
      })
      return reply.status(201).send(reviewerKeyMetadataSchema.parse(key))
    } catch (error) {
      return sendRouteError(request, reply, error, 'enroll a reviewer signing key')
    }
  }

  const revokeReviewerKey = async (request: FastifyRequest, reply: FastifyReply) => {
    if (!authorizePlatformAdmin(request, reply)) return
    try {
      const { keyEnvelopeId } = keyParamsSchema.parse(request.params)
      const body = reviewerKeyRevocationInputSchema.parse(request.body)
      const key = await keyService.revoke({
        tenantId: request.tenantId!,
        keyEnvelopeId,
        actorUserId: request.user!.id,
        reason: body.reason,
      })
      return reply.send(reviewerKeyMetadataSchema.parse(key))
    } catch (error) {
      return sendRouteError(request, reply, error, 'revoke a reviewer signing key')
    }
  }

  // Canonical platform paths.
  fastify.get(
    '/api/admin/review-center/reviewer-keys',
    { preHandler: tenantAdminPreHandler },
    listReviewerKeys
  )
  fastify.post(
    '/api/admin/review-center/reviewer-keys/enroll',
    { preHandler: tenantAdminPreHandler },
    enrollReviewerKey
  )
  fastify.post(
    '/api/admin/review-center/reviewer-keys/:keyEnvelopeId/revoke',
    { preHandler: tenantAdminPreHandler },
    revokeReviewerKey
  )

  // Deprecated tenant-path aliases. Identical behaviour, but every call is marked and logged so
  // the remaining callers are visible before Phase 6 removes these paths.
  fastify.get(
    '/api/review-center/reviewer-keys',
    { preHandler: tenantAdminPreHandler },
    async (request, reply) => {
      markDeprecatedReviewerKeyAlias(request, reply, '/api/admin/review-center/reviewer-keys')
      return listReviewerKeys(request, reply)
    }
  )
  fastify.post(
    '/api/review-center/reviewer-keys/enroll',
    { preHandler: tenantAdminPreHandler },
    async (request, reply) => {
      markDeprecatedReviewerKeyAlias(
        request,
        reply,
        '/api/admin/review-center/reviewer-keys/enroll'
      )
      return enrollReviewerKey(request, reply)
    }
  )
  fastify.post(
    '/api/review-center/reviewer-keys/:keyEnvelopeId/revoke',
    { preHandler: tenantAdminPreHandler },
    async (request, reply) => {
      markDeprecatedReviewerKeyAlias(
        request,
        reply,
        '/api/admin/review-center/reviewer-keys/:keyEnvelopeId/revoke'
      )
      return revokeReviewerKey(request, reply)
    }
  )
}

function authorizeTenantAdmin(request: FastifyRequest, reply: FastifyReply): boolean {
  if (!request.user || !request.tenantId) {
    void reply.status(401).send({
      error: { code: 'UNAUTHENTICATED', message: 'Authentication is required.' },
    })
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

/**
 * Marks a call to a superseded reviewer-key path.
 *
 * `Deprecation` and `Link; rel="successor-version"` follow the HTTP deprecation convention, so a
 * client can detect the move without parsing a body. The log line is the operational half: Phase 6
 * removes these paths, and the decision of when needs evidence about who still calls them, which
 * response headers alone do not provide.
 */
function markDeprecatedReviewerKeyAlias(
  request: FastifyRequest,
  reply: FastifyReply,
  successorPath: string
): void {
  reply.header('Deprecation', 'true')
  reply.header('Link', `<${successorPath}>; rel="successor-version"`)
  request.log.warn(
    {
      event: 'review_center.reviewer_keys.deprecated_path',
      path: request.routeOptions?.url ?? request.url,
      successorPath,
    },
    'Reviewer signing key called through a deprecated tenant path'
  )
}

function authorizePlatformAdmin(request: FastifyRequest, reply: FastifyReply): boolean {
  // Composed, not duplicated: the tenant-admin gate still runs first, and only the platform
  // privilege decision itself is delegated to the single implementation in middleware/auth.
  if (!authorizeTenantAdmin(request, reply)) return false
  return assertPlatformAdmin(request, reply, { denial: PLATFORM_GATE_CODED_DENIAL })
}

function authorizeWorkspaceMutation(request: FastifyRequest, reply: FastifyReply): boolean {
  if (!authorizeTenantAdmin(request, reply)) return false
  if (isPlatformAdmin(request.user)) {
    void reply.status(409).send({
      error: {
        code: 'PLATFORM_REVIEW_ENDPOINT_REQUIRED',
        message: 'Platform Review Center mutations require an explicit Admin tenant endpoint.',
      },
    })
    return false
  }
  return true
}

function requireExplicitPlatformTarget(request: FastifyRequest): { tenantId: string } {
  const { tenantId } = adminTenantParamsSchema.parse(request.params)
  const rawHeader = request.headers['x-sara-tenant-id']
  const headerTenantId = Array.isArray(rawHeader) ? rawHeader[0]?.trim() : rawHeader?.trim()
  if (!headerTenantId || headerTenantId !== tenantId || request.tenantId !== tenantId) {
    throw new ReviewCenterError(
      'REVIEW_TARGET_MISMATCH',
      'The Admin route, verified target header, and authenticated tenant context must match.',
      400
    )
  }
  return { tenantId }
}

function platformMutationAudit(
  request: FastifyRequest,
  targetTenantId: string,
  reason: string,
  operation:
    | 'review_center.materialize'
    | 'review_center.batch.register'
    | 'review_center.evaluation_handoffs.process'
) {
  return {
    actorUserId: request.user!.id,
    targetTenantId,
    requestId: request.requestCorrelationId ?? request.id,
    reason,
    operation,
  }
}

function sendRouteError(
  request: FastifyRequest,
  reply: FastifyReply,
  error: unknown,
  operation: string
) {
  if (error instanceof ZodError) {
    return reply.status(400).send({
      error: {
        code: 'INVALID_REVIEW_CENTER_REQUEST',
        message: 'The Review Center request is invalid.',
        context: { issues: error.issues },
      },
    })
  }
  if (error instanceof ReviewCenterError) {
    return reply.status(error.statusCode).send({
      error: { code: error.code, message: error.message, context: error.context },
    })
  }
  if (error instanceof ReviewCenterPersistenceError) {
    const status = error.code.endsWith('NOT_FOUND') ? 404 : 409
    return reply.status(status).send({ error: { code: error.code, message: error.message } })
  }
  if (error instanceof ReviewCenterSigningError) {
    const status = error.code === 'REVIEWER_TENANT_MEMBERSHIP_REQUIRED' ? 422 : 409
    return reply.status(status).send({ error: { code: error.code, message: error.message } })
  }
  request.log.error({ error }, `Failed to ${operation}`)
  return reply.status(500).send({
    error: {
      code: 'REVIEW_CENTER_OPERATION_FAILED',
      message: 'The Human Review Center operation could not be completed.',
    },
  })
}
