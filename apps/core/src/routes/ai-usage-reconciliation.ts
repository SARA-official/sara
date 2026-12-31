import type {
  FastifyInstance,
  FastifyPluginAsync,
  FastifyReply,
  FastifyRequest,
  preHandlerHookHandler,
} from 'fastify'
import type {} from '@fastify/swagger'
import type { AIUsageReconciliationImporter } from '../ai-runtime/usage/reconciliation/AIUsageReconciliationImporter'
import {
  AIUsageReconciliationImportError,
  parseAIUsageReconciliationImport,
} from '../ai-runtime/usage/reconciliation/contracts'
import type {} from '../middleware/request-context'
import { requirePlatformAdmin } from '../middleware/auth'

const capturedTargets = new WeakMap<FastifyRequest, { present: boolean; value: unknown }>()

export interface AIUsageReconciliationRouteOptions {
  importer: Pick<AIUsageReconciliationImporter, 'importBatch'>
  platformWriteGuard: preHandlerHookHandler
}

async function captureImportTarget(request: FastifyRequest): Promise<void> {
  const body =
    request.body && typeof request.body === 'object' && !Array.isArray(request.body)
      ? (request.body as Record<string, unknown>)
      : null
  capturedTargets.set(request, {
    present: Boolean(body && Object.prototype.hasOwnProperty.call(body, 'tenant_id')),
    value: body?.tenant_id,
  })
}

function originalTargetBody(request: FastifyRequest): unknown {
  if (!request.body || typeof request.body !== 'object' || Array.isArray(request.body)) {
    return request.body
  }
  const body = { ...(request.body as Record<string, unknown>) }
  const captured = capturedTargets.get(request)
  if (captured?.present) body.tenant_id = captured.value
  else delete body.tenant_id
  return body
}

function sendImportError(reply: FastifyReply, error: AIUsageReconciliationImportError) {
  return reply.status(error.statusCode).send({ error: error.message, code: error.code })
}

export const aiUsageReconciliationRoutes: FastifyPluginAsync<
  AIUsageReconciliationRouteOptions
> = async (fastify: FastifyInstance, options): Promise<void> => {
  const platformWriteGuard = options.platformWriteGuard ?? requirePlatformAdmin

  fastify.post(
    '/api/admin/usage/ai/reconciliation/import',
    {
      bodyLimit: 512 * 1024,
      preHandler: [captureImportTarget, platformWriteGuard],
      schema: {
        tags: ['Admin', 'Usage', 'AI'],
        summary: 'Import normalized provider usage reconciliation evidence',
      },
    },
    async (request, reply) => {
      reply.header('cache-control', 'private, no-store')
      try {
        const input = parseAIUsageReconciliationImport(originalTargetBody(request))
        const actorId = request.user?.id
        const isPlatformAdmin = Boolean(request.isPlatformAdmin ?? request.user?.is_platform_admin)
        if (!actorId || !isPlatformAdmin) {
          throw new AIUsageReconciliationImportError(
            'AI_RECONCILIATION_PLATFORM_ADMIN_REQUIRED',
            'Platform administrator authorization is required',
            403
          )
        }

        const result = await options.importer.importBatch(input, {
          actorId,
          targetTenantId: input.tenantId,
          isPlatformAdmin,
          requestId: request.requestCorrelationId ?? null,
          correlationId: request.traceId ?? null,
        })
        return reply.send(result)
      } catch (error) {
        if (error instanceof AIUsageReconciliationImportError) {
          return sendImportError(reply, error)
        }
        request.log.error({ error }, 'AI usage reconciliation import failed')
        return reply.status(500).send({
          error: 'AI usage reconciliation import failed',
          code: 'AI_RECONCILIATION_IMPORT_FAILED',
        })
      }
    }
  )
}
