import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { z } from 'zod'
import { requireAuth } from '../middleware/auth'
import {
  AtomicContextContractError,
  atomicContextResponseSchema,
  atomicContextResponseV2Schema,
  atomicContextSourceStateSchema,
  type AtomicContextReader,
} from '../services/atomic-units/AtomicContextService'
import {
  AtomicContextReadCapabilityHandler,
  AtomicContextReadDisabledError,
  createAtomicContextReadRoutingService,
} from '../services/atomic-units/AtomicContextReadCapability'
import { atomicContextReadProfileSchema } from '../services/atomic-units/AtomicContextProfileContract'
import type { AtomicUnitRolloutService } from '../services/atomic-units/AtomicUnitRolloutService'
import { getAtomicUnitProductionRuntime } from '../services/atomic-units/AtomicUnitProductionRuntime'

export {
  ATOMIC_CONTEXT_READ_CAPABILITY_ID,
  ATOMIC_CONTEXT_READ_CAPABILITY_VERSION,
} from '../services/atomic-units/AtomicContextReadCapability'

const paramsSchema = z.object({ objectRefId: z.string().uuid() }).strict()
const querySchema = z
  .object({
    tenant_id: z.string().uuid().optional(),
    limit: z.coerce.number().int().min(1).max(100).optional(),
    after: z
      .string()
      .regex(/^[a-f0-9]{64}$/i)
      .optional(),
    events_after: z.string().max(200).optional(),
    label_keys: z.union([z.string(), z.array(z.string())]).optional(),
    profile: atomicContextReadProfileSchema.optional(),
    source_state: atomicContextSourceStateSchema.optional(),
  })
  .strict()

export interface AtomicContextRoutesOptions {
  createService?: () => AtomicContextReader
  rollout?: Pick<AtomicUnitRolloutService, 'getEffectiveRollout'>
  handler?: Pick<AtomicContextReadCapabilityHandler, 'execute'>
}

export async function atomicContextRoutes(
  fastify: FastifyInstance,
  options: AtomicContextRoutesOptions = {}
) {
  const handler = createHandler(options)
  fastify.get(
    '/api/atomic-context/:objectRefId',
    { preHandler: [requireAuth] },
    async (request, reply) => {
      const tenantId = requireTenantId(request, reply)
      const userId = request.user?.id
      if (!tenantId || !userId) return

      let params: z.infer<typeof paramsSchema>
      let query: z.infer<typeof querySchema>
      let labelKeys: string[] | undefined
      try {
        params = paramsSchema.parse(request.params)
        query = querySchema.parse(request.query)
        labelKeys = parseLabelKeys(query.label_keys)
      } catch (error) {
        if (error instanceof z.ZodError || error instanceof RangeError) {
          return reply.status(400).send({
            error: { code: 'INVALID_REQUEST', message: 'Atomic context request is invalid' },
          })
        }
        throw error
      }

      try {
        const result = await handler.execute({
          tenant_id: tenantId,
          user_id: userId,
          object_ref_id: params.objectRefId,
          profile: query.profile ?? 'current',
          limit: query.limit ?? 50,
          after: query.after,
          events_after: query.events_after,
          label_keys: labelKeys,
          ...(query.source_state ? { source_state: query.source_state } : {}),
        })
        const context = result.context
        if (!context) {
          return reply.status(404).send({
            error: { code: 'NOT_FOUND', message: 'Atomic context not found' },
          })
        }
        return reply.send({
          status: 'ok',
          atomic_context:
            context.schema === 'sara.atomic-context-result.v2'
              ? atomicContextResponseV2Schema.parse(context)
              : atomicContextResponseSchema.parse(context),
        })
      } catch (error) {
        if (error instanceof AtomicContextReadDisabledError) {
          return reply.status(403).send({
            error: {
              code: error.code,
              message: 'Atomic context is not enabled for this tenant.',
              rollout: { state: error.state, stage: error.stage, reason: error.reason },
            },
          })
        }
        request.log.error({ error }, 'Atomic context read failed')
        const code =
          error instanceof AtomicContextContractError
            ? error.code
            : error instanceof z.ZodError
              ? 'ATOMIC_CONTEXT_CONTRACT_FAILED'
              : 'ATOMIC_CONTEXT_READ_FAILED'
        return reply.status(500).send({
          error: { code, message: 'Atomic context could not be read safely' },
        })
      }
    }
  )
}

function createHandler(
  options: AtomicContextRoutesOptions
): Pick<AtomicContextReadCapabilityHandler, 'execute'> {
  if (options.handler) return options.handler
  if (options.createService && options.rollout) {
    return new AtomicContextReadCapabilityHandler(
      options.createService(),
      createAtomicContextReadRoutingService(options.rollout)
    )
  }
  return getAtomicUnitProductionRuntime(undefined, undefined, { ignoreHistoryWindow: true }).contextRead
}

function requireTenantId(request: FastifyRequest, reply: FastifyReply): string | null {
  const tenantId = request.tenantId || request.user?.tenant_id
  if (!tenantId) {
    reply.status(401).send({ error: { code: 'AUTH_REQUIRED', message: 'Tenant scope missing' } })
    return null
  }
  return tenantId
}

function parseLabelKeys(input: string | string[] | undefined): string[] | undefined {
  if (input === undefined) return undefined
  const values = (Array.isArray(input) ? input : input.split(','))
    .map((value) => value.trim())
    .filter(Boolean)
  if (values.length === 0 || values.length > 25 || values.some((value) => value.length > 200)) {
    throw new RangeError('Atomic context label keys are invalid.')
  }
  return [...new Set(values)]
}
