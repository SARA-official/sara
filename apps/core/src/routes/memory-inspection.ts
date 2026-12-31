import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { z } from 'zod'

import { requireAuth } from '../middleware/auth'
import { TenantAccessService } from '../services/TenantAccessService'
import { AtomicContextReadDisabledError } from '../services/atomic-units/AtomicContextReadCapability'
import {
  MEMORY_INSPECTION_OBJECT_TYPES,
  MemoryInspectionSubjectNotFoundError,
  createAtomicUnitMemoryInspectionService,
  type AtomicUnitMemoryInspectionService,
} from '../services/atomic-units/AtomicUnitMemoryInspectionService'

/**
 * Read-only routes behind the Settings "Memory" inspection surface (decided 2026-09-02):
 * browse which objects hold Atomic Units per object type, and read one object's unit list through
 * the AU4 read capability. Tenant-scoped through the authenticated session exactly like the
 * sibling `/api/knowledge/wiki` and `/api/atomic-context` routes; the atomic-context rollout
 * fence answers 403 with its reason, never silently. Source data stays read-only; overview refresh writes only its derived actor cache.
 */
const objectTypeSchema = z.enum(MEMORY_INSPECTION_OBJECT_TYPES)

const listParamsSchema = z.object({ objectType: objectTypeSchema }).strict()
const listQuerySchema = z
  .object({
    limit: z.coerce.number().int().min(1).max(100).optional(),
    offset: z.coerce.number().int().min(0).max(100_000).optional(),
  })
  .strict()

const unitsParamsSchema = z
  .object({ objectType: objectTypeSchema, objectId: z.string().min(1).max(500) })
  .strict()
const unitsQuerySchema = z
  .object({
    limit: z.coerce.number().int().min(1).max(100).optional(),
    after: z
      .string()
      .regex(/^[a-f0-9]{64}$/i)
      .optional(),
  })
  .strict()

export interface MemoryInspectionRoutesOptions {
  service?: Pick<
    AtomicUnitMemoryInspectionService,
    'cachedOverview' | 'cachedObjects' | 'readObjectUnits'
  >
  authorize?: (input: { tenantId: string; userId: string }) => Promise<void>
}

export async function memoryInspectionRoutes(
  fastify: FastifyInstance,
  options: MemoryInspectionRoutesOptions = {}
) {
  const service = () => options.service ?? createAtomicUnitMemoryInspectionService()

  fastify.get(
    '/api/knowledge/memory/overview',
    { preHandler: [requireAuth] },
    async (request, reply) => {
      const started = performance.now()
      const tenantId = requireTenantId(request, reply)
      const userId = request.user?.id
      if (!tenantId || !userId) return
      if (!(await requireFreshMemoryAccess(request, reply, options, tenantId, userId))) return
      const authorized = performance.now()
      try {
        const snapshot = await service().cachedOverview({ tenantId, userId })
        const finished = performance.now()
        reply.header(
          'Server-Timing',
          `memory_auth;dur=${(authorized - started).toFixed(1)}, memory_overview;dur=${(finished - authorized).toFixed(1)}, total;dur=${reply.elapsedTime.toFixed(1)}`
        )
        return reply.send({ status: 'ok', ...snapshot })
      } catch (error) {
        request.log.error({ error }, 'Memory inspection overview failed')
        return reply
          .status(500)
          .send(errorBody('MEMORY_READ_FAILED', 'Memory overview could not be read safely'))
      }
    }
  )

  fastify.get(
    '/api/knowledge/memory/objects/:objectType',
    { preHandler: [requireAuth] },
    async (request, reply) => {
      const started = performance.now()
      const tenantId = requireTenantId(request, reply)
      const userId = request.user?.id
      if (!tenantId || !userId) return
      if (!(await requireFreshMemoryAccess(request, reply, options, tenantId, userId))) return

      const authorized = performance.now()
      let params: z.infer<typeof listParamsSchema>
      let query: z.infer<typeof listQuerySchema>
      try {
        params = listParamsSchema.parse(request.params)
        query = listQuerySchema.parse(request.query)
      } catch (error) {
        if (error instanceof z.ZodError) {
          return reply
            .status(400)
            .send(errorBody('INVALID_REQUEST', 'Memory object listing request is invalid'))
        }
        throw error
      }

      try {
        const page = await service().cachedObjects({
          tenantId,
          userId,
          objectType: params.objectType,
          limit: query.limit ?? 50,
          offset: query.offset ?? 0,
        })
        const finished = performance.now()
        reply.header(
          'Server-Timing',
          `memory_auth;dur=${(authorized - started).toFixed(1)}, memory_objects;dur=${(finished - authorized).toFixed(1)}, total;dur=${reply.elapsedTime.toFixed(1)}`
        )
        return reply.send({ status: 'ok', ...page })
      } catch (error) {
        request.log.error({ error }, 'Memory inspection object listing failed')
        return reply
          .status(500)
          .send(errorBody('MEMORY_READ_FAILED', 'Memory objects could not be listed safely'))
      }
    }
  )

  fastify.get(
    '/api/knowledge/memory/units/:objectType/:objectId',
    { preHandler: [requireAuth] },
    async (request, reply) => {
      const tenantId = requireTenantId(request, reply)
      const userId = request.user?.id
      if (!tenantId || !userId) return
      if (!(await requireFreshMemoryAccess(request, reply, options, tenantId, userId))) return

      let params: z.infer<typeof unitsParamsSchema>
      let query: z.infer<typeof unitsQuerySchema>
      try {
        params = unitsParamsSchema.parse(request.params)
        query = unitsQuerySchema.parse(request.query)
      } catch (error) {
        if (error instanceof z.ZodError) {
          return reply
            .status(400)
            .send(errorBody('INVALID_REQUEST', 'Memory unit request is invalid'))
        }
        throw error
      }

      try {
        const result = await service().readObjectUnits({
          tenantId,
          userId,
          objectType: params.objectType,
          objectId: params.objectId,
          limit: query.limit ?? 100,
          after: query.after,
        })
        return reply.send({ status: 'ok', ...result })
      } catch (error) {
        if (error instanceof MemoryInspectionSubjectNotFoundError) {
          return reply
            .status(404)
            .send(errorBody('MEMORY_SUBJECT_NOT_FOUND', `No readable subject (${error.reason})`))
        }
        if (error instanceof AtomicContextReadDisabledError) {
          return reply.status(403).send({
            status: 'error',
            error: {
              code: 'ATOMIC_CONTEXT_DISABLED',
              message: `Atomic context reads are not enabled for this tenant (${error.state}, ${error.stage}): ${error.reason}`,
              rollout: { state: error.state, stage: error.stage, reason: error.reason },
            },
          })
        }
        request.log.error({ error }, 'Memory inspection unit read failed')
        return reply
          .status(500)
          .send(errorBody('MEMORY_READ_FAILED', 'Memory units could not be read safely'))
      }
    }
  )
}

async function requireFreshMemoryAccess(
  request: FastifyRequest,
  reply: FastifyReply,
  options: MemoryInspectionRoutesOptions,
  tenantId: string,
  userId: string
): Promise<boolean> {
  try {
    if (options.authorize) {
      await options.authorize({ tenantId, userId })
    } else {
      const context = await new TenantAccessService().resolveTenantContextFresh({
        userId,
        requestedTenantId: tenantId,
      })
      if (
        context.tenantId !== tenantId ||
        !context.memberships.some((membership) => membership.tenant_id === tenantId)
      ) {
        throw new Error('current tenant membership missing')
      }
    }
    return true
  } catch (error) {
    request.log.warn({ error }, 'Memory inspection fresh membership check failed')
    reply
      .status(403)
      .send(errorBody('MEMORY_ACCESS_DENIED', 'Current workspace membership is required'))
    return false
  }
}

function errorBody(code: string, message: string) {
  return { status: 'error' as const, error: { code, message } }
}

function requireTenantId(request: FastifyRequest, reply: FastifyReply): string | null {
  const tenantId = request.tenantId || request.user?.tenant_id
  if (!tenantId) {
    reply.status(401).send(errorBody('AUTH_REQUIRED', 'Tenant scope missing'))
    return null
  }
  return tenantId
}
