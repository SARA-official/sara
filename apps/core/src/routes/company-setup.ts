import type { FastifyInstance, FastifyReply } from 'fastify'
import { z } from 'zod'
import { requireAuth } from '../middleware/auth'
import { getRequestActorContext } from '../middleware/request-context'
import { companySetupService } from '../services/CompanySetupService'
import { OperationError } from '../utils/errors'

const paramsSchema = z.object({ id: z.string().uuid() })
const suggestionParamsSchema = paramsSchema.extend({ suggestionId: z.string().uuid() })
const startSchema = z.object({
  lookback: z.enum(['3_months', '6_months', '12_months', 'all', 'custom']),
  custom_start_date: z.string().date().nullable().optional(),
})
const listSchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  page_size: z.coerce.number().int().min(1).max(25).default(25),
})
const decisionSchema = z.object({ decision: z.enum(['accept', 'reject']) })
const runParamsSchema = paramsSchema.extend({ taskId: z.string().uuid() })
const runFieldParamsSchema = runParamsSchema.extend({
  field: z.enum(['name', 'website', 'industry', 'size', 'address', 'phone', 'logo']),
})

function sendError(reply: FastifyReply, error: unknown) {
  if (error instanceof z.ZodError) {
    return reply.status(400).send({
      error: { message: error.issues[0]?.message ?? 'Invalid request', code: 'VALIDATION_ERROR' },
    })
  }
  if (error instanceof OperationError) {
    return reply.status(error.statusCode).send({
      error: { message: error.message, code: error.code, ...(error.params ?? {}) },
    })
  }
  throw error
}

export async function companySetupRoutes(fastify: FastifyInstance) {
  fastify.post('/:id/setup', { preHandler: [requireAuth] }, async (request, reply) => {
    try {
      const { id } = paramsSchema.parse(request.params)
      const body = startSchema.parse(request.body ?? {})
      if (!request.tenantId) {
        return reply.status(401).send({ error: { message: 'Unauthorized', code: 'UNAUTHORIZED' } })
      }
      return await companySetupService.start(
        request.tenantId,
        id,
        request.user.id,
        { kind: body.lookback, startDate: body.custom_start_date },
        getRequestActorContext(request, 'api')
      )
    } catch (error) {
      return sendError(reply, error)
    }
  })

  fastify.get('/:id/setup', { preHandler: [requireAuth] }, async (request, reply) => {
    try {
      const { id } = paramsSchema.parse(request.params)
      if (!request.tenantId) {
        return reply.status(401).send({ error: { message: 'Unauthorized', code: 'UNAUTHORIZED' } })
      }
      return await companySetupService.get(request.tenantId, id)
    } catch (error) {
      return sendError(reply, error)
    }
  })

  fastify.get('/:id/setup/suggestions', { preHandler: [requireAuth] }, async (request, reply) => {
    try {
      const { id } = paramsSchema.parse(request.params)
      const query = listSchema.parse(request.query)
      if (!request.tenantId) {
        return reply.status(401).send({ error: { message: 'Unauthorized', code: 'UNAUTHORIZED' } })
      }
      return await companySetupService.listSuggestions(
        request.tenantId,
        id,
        request.user.id,
        query.page,
        query.page_size
      )
    } catch (error) {
      return sendError(reply, error)
    }
  })

  fastify.post(
    '/:id/setup/suggestions/:suggestionId/decision',
    { preHandler: [requireAuth] },
    async (request, reply) => {
      try {
        const { id, suggestionId } = suggestionParamsSchema.parse(request.params)
        const body = decisionSchema.parse(request.body ?? {})
        if (!request.tenantId) {
          return reply
            .status(401)
            .send({ error: { message: 'Unauthorized', code: 'UNAUTHORIZED' } })
        }
        return await companySetupService.decideSuggestion(
          request.tenantId,
          id,
          suggestionId,
          body.decision,
          request.user.id,
          getRequestActorContext(request, 'api')
        )
      } catch (error) {
        return sendError(reply, error)
      }
    }
  )

  // Undo one field a Setup run filled directly. 409 COMPANY_SETUP_UNDO_STALE when the field no
  // longer holds what Setup wrote.
  fastify.post(
    '/:id/setup/runs/:taskId/filled-fields/:field/undo',
    { preHandler: [requireAuth] },
    async (request, reply) => {
      try {
        const { id, taskId, field } = runFieldParamsSchema.parse(request.params)
        if (!request.tenantId) {
          return reply
            .status(401)
            .send({ error: { message: 'Unauthorized', code: 'UNAUTHORIZED' } })
        }
        const result = await companySetupService.undoFilledFields(
          request.tenantId,
          id,
          taskId,
          field,
          request.user.id,
          getRequestActorContext(request, 'api')
        )
        const entry = result.filled_fields.find((item) => item.field === field)
        return { field, undone_at: entry?.undone_at ?? null, filled_fields: result.filled_fields }
      } catch (error) {
        return sendError(reply, error)
      }
    }
  )

  // Undo every field a Setup run filled directly; fields that changed since are reported, not failed.
  fastify.post(
    '/:id/setup/runs/:taskId/undo',
    { preHandler: [requireAuth] },
    async (request, reply) => {
      try {
        const { id, taskId } = runParamsSchema.parse(request.params)
        if (!request.tenantId) {
          return reply
            .status(401)
            .send({ error: { message: 'Unauthorized', code: 'UNAUTHORIZED' } })
        }
        return await companySetupService.undoFilledFields(
          request.tenantId,
          id,
          taskId,
          null,
          request.user.id,
          getRequestActorContext(request, 'api')
        )
      } catch (error) {
        return sendError(reply, error)
      }
    }
  )

  // "Abbrechen": stops a running Setup through the Task stop path. Idempotent: an already
  // terminal run answers 200 with its current state and `cancelled: false`.
  fastify.post(
    '/:id/setup/runs/:taskId/cancel',
    { preHandler: [requireAuth] },
    async (request, reply) => {
      try {
        const { id, taskId } = runParamsSchema.parse(request.params)
        if (!request.tenantId) {
          return reply
            .status(401)
            .send({ error: { message: 'Unauthorized', code: 'UNAUTHORIZED' } })
        }
        return await companySetupService.cancel(
          request.tenantId,
          id,
          taskId,
          request.user.id,
          request.tenantRole === 'admin',
          getRequestActorContext(request, 'api')
        )
      } catch (error) {
        return sendError(reply, error)
      }
    }
  )
}
