import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { z } from 'zod'
import {
  WORK_CAPTURE_MAX_TEXT_BYTES,
  WorkCaptureCreateRequestSchema,
  WorkCaptureDispositionRequestSchema,
  WorkCaptureHandoverRequestSchema,
  WorkCaptureMakePresentationRequestSchema,
  WorkCaptureShareAttachmentsRequestSchema,
  WorkCaptureHandoverUndoRequestSchema,
  WorkCaptureGetQuerySchema,
  WorkCaptureListQuerySchema,
  WorkCaptureTriageDeferRequestSchema,
  WorkCaptureTriageRequestSchema,
} from '@sara/contracts'
import { requireAuth } from '../middleware/auth'
import { getRequestActorContext } from '../middleware/request-context'
import {
  CaptureInTrashConflictError,
  CaptureRetainedConflictError,
  CaptureTrashExpiredConflictError,
  workCaptureService,
} from '../services/WorkCaptureService'
import type { WorkCaptureIdentity } from '../services/WorkCaptureService'
import { AudioPresentationError } from '../services/audio-presentation/AudioPresentationService'
import { NotFoundError, OperationError } from '../utils/errors'

import { withRequestRunTestProvenance } from './runTestProvenance'

const CaptureParamsSchema = z.strictObject({ id: z.string().uuid() })
const EmptyBodySchema = z.strictObject({})

function identityFromRequest(request: FastifyRequest): WorkCaptureIdentity | null {
  if (!request.tenantId || !request.user?.id) return null
  return { tenantId: request.tenantId, ownerUserId: request.user.id }
}

function sendCaptureError(
  error: unknown,
  operation: string,
  request: FastifyRequest,
  reply: FastifyReply
) {
  if (error instanceof CaptureInTrashConflictError) {
    return reply.code(409).send({
      error: {
        code: 'CAPTURE_IN_TRASH',
        message: 'Capture is in the trash.',
        details: error.details,
      },
    })
  }
  if (error instanceof CaptureTrashExpiredConflictError) {
    return reply.code(409).send({
      error: {
        code: 'CAPTURE_TRASH_EXPIRED',
        message: 'The capture restore period has ended.',
        details: error.details,
      },
    })
  }
  if (error instanceof CaptureRetainedConflictError) {
    return reply.code(409).send({
      error: {
        code: 'CAPTURE_RETAINED',
        message: 'This capture is retained because another item still references an attachment.',
        details: error.details,
      },
    })
  }
  if (error instanceof NotFoundError) {
    return reply.code(404).send({ error: { code: 'NOT_FOUND', message: 'Capture not found.' } })
  }
  // "Präsentation erstellen": the job service's own refusal (no consent, not audio, unknown
  // template …) keeps its code and sentence; the web names the reason from the code.
  if (error instanceof AudioPresentationError) {
    return reply.code(error.statusCode).send({
      error: { code: error.code, message: error.message, details: error.details },
    })
  }
  if (error instanceof OperationError) {
    const messageByCode: Record<string, string> = {
      VALIDATION_ERROR: 'The capture request is invalid.',
      CAPTURE_RECIPIENT_UNAVAILABLE: 'The selected recipient is unavailable in this workspace.',
      CAPTURE_PROJECT_UNAVAILABLE: 'The selected project is unavailable in this workspace.',
      CAPTURE_TRANSCRIPT_UNAVAILABLE:
        'A stored transcript is incomplete or invalid; handover was not performed.',
      CAPTURE_HANDOVER_CONFLICT: 'The capture handover changed or is no longer current.',
      CAPTURE_HANDOVER_UNDO_EXPIRED: 'The handover Undo period has ended.',
      CAPTURE_HANDOVER_NOT_FOUND: 'The handover receipt was not found.',
      CAPTURE_TEXT_REQUIRED:
        'Add a caption or authorize a complete stored voice transcript before choosing a destination.',
      CAPTURE_MEDIA_INCOMPLETE:
        'Every capture attachment must finish uploading before analysis or disposition.',
      POLICY_VIOLATION: 'The operation is not permitted.',
      CONFLICT: 'The capture conflicts with its current state.',
      ROUTINE_DRAFT_STALE: 'The routine draft or its target changed, or the target is no longer available for SARA changes.',
    }
    const message = messageByCode[error.code] ?? 'The capture operation could not be completed.'
    const reasons: Record<string, readonly string[]> = {
      CAPTURE_MEDIA_INCOMPLETE: ['pending', 'attention_required'],
      CAPTURE_TEXT_REQUIRED: [
        'voice_slot_transcript_unavailable',
        'caption_or_readable_transcript_required',
      ],
      CAPTURE_RECIPIENT_UNAVAILABLE: [
        'agent_not_active_in_tenant',
        'person_not_assignable_in_tenant',
      ],
    }
    const reason = error.params?.reason
    const details =
      typeof reason === 'string' && reasons[error.code]?.includes(reason)
        ? {
            reason,
            ...(error.code === 'CAPTURE_TEXT_REQUIRED' &&
            z.string().uuid().safeParse(error.params?.slot_id).success
              ? { slot_id: error.params?.slot_id }
              : {}),
          }
        : undefined
    return reply.code(error.statusCode).send({
      error: {
        code: error.code,
        message,
        ...(details ? { details } : {}),
      },
    })
  }

  request.log.error(
    {
      operation,
      error_name: error instanceof Error ? error.name : 'unknown',
    },
    'Work capture request failed'
  )
  return reply
    .code(500)
    .send({ error: { code: 'INTERNAL_SERVER_ERROR', message: 'Capture operation failed.' } })
}

export async function workCaptureRoutes(fastify: FastifyInstance): Promise<void> {
  const service = workCaptureService
  fastify.post(
    '/api/work/captures',
    {
      preHandler: [requireAuth],
      bodyLimit: WORK_CAPTURE_MAX_TEXT_BYTES * 6 + 1024,
    },
    async (request, reply) => {
      const identity = identityFromRequest(request)
      if (!identity) return reply.code(401).send({ error: { code: 'UNAUTHORIZED' } })
      const parsed = WorkCaptureCreateRequestSchema.safeParse(request.body)
      if (!parsed.success) {
        return reply
          .code(400)
          .send({ error: { code: 'VALIDATION_ERROR', message: 'Invalid capture request.' } })
      }

      try {
        const result = await service.create(
          identity,
          parsed.data,
          getRequestActorContext(request, 'api')
        )
        return reply.code(result.created ? 201 : 200).send({ capture: result.capture })
      } catch (error) {
        return sendCaptureError(error, 'create', request, reply)
      }
    }
  )

  fastify.get('/api/work/captures', { preHandler: [requireAuth] }, async (request, reply) => {
    const identity = identityFromRequest(request)
    if (!identity) return reply.code(401).send({ error: { code: 'UNAUTHORIZED' } })
    const parsed = WorkCaptureListQuerySchema.safeParse(request.query)
    if (!parsed.success) {
      return reply
        .code(400)
        .send({ error: { code: 'VALIDATION_ERROR', message: 'Invalid capture query.' } })
    }

    try {
      return await service.list(identity, parsed.data)
    } catch (error) {
      return sendCaptureError(error, 'list', request, reply)
    }
  })

  fastify.get('/api/work/captures/:id', { preHandler: [requireAuth] }, async (request, reply) => {
    const identity = identityFromRequest(request)
    if (!identity) return reply.code(401).send({ error: { code: 'UNAUTHORIZED' } })
    const params = CaptureParamsSchema.safeParse(request.params)
    const query = WorkCaptureGetQuerySchema.safeParse(request.query)
    if (!params.success || !query.success) {
      return reply
        .code(400)
        .send({ error: { code: 'VALIDATION_ERROR', message: 'Invalid capture query.' } })
    }

    try {
      const capture = await service.getById(identity, params.data.id, query.data.include_deleted)
      return { capture }
    } catch (error) {
      return sendCaptureError(error, 'get', request, reply)
    }
  })

  fastify.post(
    '/api/work/captures/:id/analyze',
    { preHandler: [requireAuth] },
    async (request, reply) => {
      const identity = identityFromRequest(request)
      if (!identity) return reply.code(401).send({ error: { code: 'UNAUTHORIZED' } })
      const params = CaptureParamsSchema.safeParse(request.params)
      const body = WorkCaptureTriageRequestSchema.safeParse(request.body)
      if (!params.success || !body.success) {
        return reply
          .code(400)
          .send({ error: { code: 'VALIDATION_ERROR', message: 'Invalid analysis request.' } })
      }
      try {
        const capture = await withRequestRunTestProvenance(request, () => service.analyze(
          identity,
          params.data.id,
          body.data,
          getRequestActorContext(request, 'api')
        ))
        return { capture }
      } catch (error) {
        return sendCaptureError(error, 'analyze', request, reply)
      }
    }
  )

  fastify.post(
    '/api/work/captures/:id/triage/not-now',
    { preHandler: [requireAuth] },
    async (request, reply) => {
      const identity = identityFromRequest(request)
      if (!identity) return reply.code(401).send({ error: { code: 'UNAUTHORIZED' } })
      const params = CaptureParamsSchema.safeParse(request.params)
      const body = WorkCaptureTriageDeferRequestSchema.safeParse(request.body)
      if (!params.success || !body.success) {
        return reply
          .code(400)
          .send({ error: { code: 'VALIDATION_ERROR', message: 'Invalid decision request.' } })
      }
      try {
        const capture = await service.deferTriage(
          identity,
          params.data.id,
          body.data.expected_request_id,
          getRequestActorContext(request, 'api')
        )
        return { capture }
      } catch (error) {
        return sendCaptureError(error, 'not_now', request, reply)
      }
    }
  )

  fastify.post(
    '/api/work/captures/:id/disposition',
    { preHandler: [requireAuth] },
    async (request, reply) => {
      const identity = identityFromRequest(request)
      if (!identity) return reply.code(401).send({ error: { code: 'UNAUTHORIZED' } })
      const params = CaptureParamsSchema.safeParse(request.params)
      const body = z
        .union([
          WorkCaptureDispositionRequestSchema,
          WorkCaptureHandoverRequestSchema,
          WorkCaptureShareAttachmentsRequestSchema,
          WorkCaptureMakePresentationRequestSchema,
        ])
        .safeParse(request.body)
      if (!params.success || !body.success) {
        return reply
          .code(400)
          .send({ error: { code: 'VALIDATION_ERROR', message: 'Invalid disposition request.' } })
      }

      try {
        return await withRequestRunTestProvenance(request, async () => {
          if (body.data.action === 'make_presentation') {
            // Not a disposition (the capture stays); it lives here because this is the capture's
            // one action endpoint. A queued job is accepted asynchronously; needs_choice creates
            // no job and is an ordinary answer that the caller can resolve on this same endpoint.
            const result = await service.makePresentation(
              identity,
              params.data.id,
              body.data,
              getRequestActorContext(request, 'api')
            )
            return reply.code(result.presentation.status === 'needs_choice' ? 200 : 202).send(result)
          }
          if (body.data.action === 'share_attachments') {
            return await service.shareAttachments(
              identity,
              params.data.id,
              body.data,
              getRequestActorContext(request, 'api')
            )
          }
          if (body.data.action === 'hand_over') {
            return await service.handOver(
              identity,
              params.data.id,
              body.data,
              getRequestActorContext(request, 'api')
            )
          }
          return await service.dispose(
            identity,
            params.data.id,
            body.data.action,
            body.data.expected_triage_request_id,
            getRequestActorContext(request, 'api'),
            body.data.routine_draft
          )
        })
      } catch (error) {
        return sendCaptureError(error, 'disposition', request, reply)
      }
    }
  )

  fastify.post(
    '/api/work/captures/:id/handover/undo',
    { preHandler: [requireAuth] },
    async (request, reply) => {
      const identity = identityFromRequest(request)
      if (!identity) return reply.code(401).send({ error: { code: 'UNAUTHORIZED' } })
      const params = CaptureParamsSchema.safeParse(request.params)
      const body = WorkCaptureHandoverUndoRequestSchema.safeParse(request.body)
      if (!params.success || !body.success)
        return reply
          .code(400)
          .send({ error: { code: 'VALIDATION_ERROR', message: 'Invalid handover Undo request.' } })
      try {
        return await service.undoHandover(
          identity,
          params.data.id,
          body.data.request_id,
          getRequestActorContext(request, 'api')
        )
      } catch (error) {
        return sendCaptureError(error, 'handover_undo', request, reply)
      }
    }
  )

  for (const operation of ['archive', 'unarchive'] as const) {
    fastify.post(
      `/api/work/captures/:id/${operation}`,
      { preHandler: [requireAuth] },
      async (request, reply) => {
        const identity = identityFromRequest(request)
        if (!identity) return reply.code(401).send({ error: { code: 'UNAUTHORIZED' } })
        const params = CaptureParamsSchema.safeParse(request.params)
        const body = EmptyBodySchema.safeParse(request.body ?? {})
        if (!params.success || !body.success) {
          return reply.code(400).send({
            error: { code: 'VALIDATION_ERROR', message: 'Invalid archive request.' },
          })
        }
        try {
          const capture = await service.setArchived(
            identity,
            params.data.id,
            operation === 'archive',
            getRequestActorContext(request, 'api')
          )
          return { capture }
        } catch (error) {
          return sendCaptureError(error, operation, request, reply)
        }
      }
    )
  }

  fastify.delete(
    '/api/work/captures/:id',
    { preHandler: [requireAuth] },
    async (request, reply) => {
      const identity = identityFromRequest(request)
      if (!identity) return reply.code(401).send({ error: { code: 'UNAUTHORIZED' } })
      const params = CaptureParamsSchema.safeParse(request.params)
      const body = EmptyBodySchema.safeParse(request.body ?? {})
      if (!params.success || !body.success) {
        return reply
          .code(400)
          .send({ error: { code: 'VALIDATION_ERROR', message: 'Invalid trash request.' } })
      }

      try {
        const capture = await service.trash(
          identity,
          params.data.id,
          getRequestActorContext(request, 'api')
        )
        return { capture }
      } catch (error) {
        return sendCaptureError(error, 'trash', request, reply)
      }
    }
  )

  fastify.post(
    '/api/work/captures/:id/restore',
    { preHandler: [requireAuth] },
    async (request, reply) => {
      const identity = identityFromRequest(request)
      if (!identity) return reply.code(401).send({ error: { code: 'UNAUTHORIZED' } })
      const params = CaptureParamsSchema.safeParse(request.params)
      const body = EmptyBodySchema.safeParse(request.body ?? {})
      if (!params.success || !body.success) {
        return reply
          .code(400)
          .send({ error: { code: 'VALIDATION_ERROR', message: 'Invalid restore request.' } })
      }

      try {
        const capture = await service.restore(
          identity,
          params.data.id,
          getRequestActorContext(request, 'api')
        )
        return { capture }
      } catch (error) {
        return sendCaptureError(error, 'restore', request, reply)
      }
    }
  )
}
