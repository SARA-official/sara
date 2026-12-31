/**
 * Company suggestions from e-mail sender domains ("Domains, keine Firmen").
 *
 * Mounted under /api/companies. Every route is tenant-scoped through requireAuth + request.tenantId,
 * the same guard form as the company list routes.
 */
import type { FastifyInstance, FastifyReply } from 'fastify'
import { z } from 'zod'
import { requireAuth } from '../middleware/auth'
import { getRequestActorContext } from '../middleware/request-context'
import {
  COMPANY_DOMAIN_EXCLUSION_REASONS,
  companyDomainSuggestionService,
} from '../services/CompanyDomainSuggestionService'
import { TenantSettingMutationError } from '../services/TenantSettingsService'
import { OperationError } from '../utils/errors'

const listSchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  page_size: z.coerce.number().int().min(1).max(100).default(25),
  scope: z.enum(['replied', 'all']).default('replied'),
  list: z.enum(['candidates', 'excluded']).default('candidates'),
  reason: z.enum(COMPANY_DOMAIN_EXCLUSION_REASONS).optional(),
  refresh: z
    .union([z.boolean(), z.enum(['true', 'false'])])
    .transform((value) => value === true || value === 'true')
    .optional(),
})
const domainSchema = z.object({ domain: z.string().trim().min(3).max(253) })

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
  if (error instanceof TenantSettingMutationError) {
    return reply.status(409).send({ error: { message: error.message, code: error.code } })
  }
  throw error
}

export async function companyDomainSuggestionRoutes(fastify: FastifyInstance) {
  // Candidate sender domains (or, with list=excluded, the domains that are not offered and why).
  fastify.get('/domain-suggestions', { preHandler: [requireAuth] }, async (request, reply) => {
    try {
      const query = listSchema.parse(request.query)
      const tenantId = request.tenantId
      if (!tenantId) {
        return reply.status(401).send({ error: { message: 'Unauthorized', code: 'UNAUTHORIZED' } })
      }
      return await companyDomainSuggestionService.list({
        tenantId,
        page: query.page,
        pageSize: query.page_size,
        scope: query.scope,
        list: query.list,
        reason: query.reason ?? null,
        refresh: query.refresh,
      })
    } catch (error) {
      return sendError(reply, error)
    }
  })

  // Create the company for a domain and link its company-less contacts. Never starts Setup.
  fastify.post(
    '/domain-suggestions/accept',
    { preHandler: [requireAuth] },
    async (request, reply) => {
      try {
        const body = domainSchema.parse(request.body ?? {})
        const tenantId = request.tenantId
        if (!tenantId) {
          return reply
            .status(401)
            .send({ error: { message: 'Unauthorized', code: 'UNAUTHORIZED' } })
        }
        const result = await companyDomainSuggestionService.accept({
          tenantId,
          domain: body.domain,
          actorContext: getRequestActorContext(request, 'api'),
        })
        return reply.status(result.created ? 201 : 200).send(result)
      } catch (error) {
        return sendError(reply, error)
      }
    }
  )

  fastify.post(
    '/domain-suggestions/dismiss',
    { preHandler: [requireAuth] },
    async (request, reply) => {
      try {
        const body = domainSchema.parse(request.body ?? {})
        const tenantId = request.tenantId
        if (!tenantId) {
          return reply
            .status(401)
            .send({ error: { message: 'Unauthorized', code: 'UNAUTHORIZED' } })
        }
        return await companyDomainSuggestionService.dismiss({
          tenantId,
          domain: body.domain,
          userId: request.user?.id ?? null,
        })
      } catch (error) {
        return sendError(reply, error)
      }
    }
  )

  // Undo of a dismissal.
  fastify.post(
    '/domain-suggestions/restore',
    { preHandler: [requireAuth] },
    async (request, reply) => {
      try {
        const body = domainSchema.parse(request.body ?? {})
        const tenantId = request.tenantId
        if (!tenantId) {
          return reply
            .status(401)
            .send({ error: { message: 'Unauthorized', code: 'UNAUTHORIZED' } })
        }
        return await companyDomainSuggestionService.restore({
          tenantId,
          domain: body.domain,
          userId: request.user?.id ?? null,
        })
      } catch (error) {
        return sendError(reply, error)
      }
    }
  )
}
