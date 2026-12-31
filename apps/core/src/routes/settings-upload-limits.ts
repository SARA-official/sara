import type {
  FastifyInstance,
  FastifyPluginAsync,
  FastifyReply,
  FastifyRequest,
  preHandlerHookHandler,
} from 'fastify'
import {
  ChatUploadLimitPolicyError,
  validateChatUploadLimitPatch,
  type ChatUploadLimitPatch,
  type EffectiveChatUploadLimits,
} from '../settings/upload-limits'
import { uploadResourceLifecycleService } from '../services/UploadResourceLifecycleService'
import { requirePlatformAdmin } from '../middleware/auth'
import {
  requireWorkspaceLimitsManage,
  requireWorkspaceLimitsRead,
} from '../middleware/settingsCapabilities'

export interface ChatUploadLimitsRouteService {
  getTenantPolicy(input: {
    tenantId: string
    editable: boolean
  }): Promise<EffectiveChatUploadLimits>
  updateTenantPolicy(input: {
    tenantId: string
    actorId: string
    requestId: string
    patch: ChatUploadLimitPatch
  }): Promise<EffectiveChatUploadLimits>
  getPlatformPolicy(input: { editable: boolean }): Promise<EffectiveChatUploadLimits>
  updatePlatformPolicy(input: {
    actorId: string
    requestId: string
    patch: ChatUploadLimitPatch
  }): Promise<EffectiveChatUploadLimits>
}

export interface SettingsUploadLimitsRouteOptions {
  service: ChatUploadLimitsRouteService
  guards: {
    tenantRead: preHandlerHookHandler
    tenantManage: preHandlerHookHandler
    platformRead: preHandlerHookHandler
    platformManage: preHandlerHookHandler
  }
  usageService?: Pick<typeof uploadResourceLifecycleService, 'getTenantUsage'>
}

const patchBodySchema = {
  type: 'object',
  additionalProperties: false,
  required: ['expected_revision', 'reason', 'values'],
  properties: {
    expected_revision: { type: 'integer', minimum: 0 },
    reason: { type: 'string', minLength: 3, maxLength: 500 },
    layer: { type: 'string', enum: ['defaults', 'maximums'] },
    values: {
      type: 'object',
      additionalProperties: false,
      minProperties: 1,
      properties: {
        maxFilesPerMessage: { anyOf: [{ type: 'integer', minimum: 1 }, { type: 'null' }] },
        maxAggregateBytes: { anyOf: [{ type: 'integer', minimum: 1 }, { type: 'null' }] },
        maxFileBytes: { anyOf: [{ type: 'integer', minimum: 1 }, { type: 'null' }] },
      },
    },
  },
} as const

function principal(
  request: FastifyRequest,
  reply: FastifyReply
): {
  actorId: string
  tenantId: string | null
} | null {
  const actorId = request.user?.id
  if (!actorId) {
    reply.status(401).send({ error: 'Unauthorized', code: 'UNAUTHORIZED' })
    return null
  }
  return {
    actorId,
    tenantId: request.tenantId ?? request.user?.tenant_id ?? null,
  }
}

function sendRouteError(
  request: FastifyRequest,
  reply: FastifyReply,
  error: unknown
): FastifyReply {
  const code =
    error && typeof error === 'object' && 'code' in error
      ? String((error as { code?: unknown }).code)
      : null
  if (code === 'STALE_SETTING_REVISION' || code === 'STALE_REVISION') {
    return reply.status(409).send({ error: 'Setting revision is stale', code })
  }
  if (error instanceof ChatUploadLimitPolicyError || code === 'INVALID_SETTING_RELATIONSHIP') {
    return reply.status(400).send({
      error: error instanceof Error ? error.message : 'Invalid upload limit policy',
      code: code ?? 'INVALID_UPLOAD_LIMIT_POLICY',
    })
  }
  request.log.error({ error }, 'Upload limits request failed')
  return reply.status(500).send({ error: 'Upload limits request failed' })
}

/**
 * Isolated route plugin. Authorization and persistence are mandatory injected dependencies so this
 * module cannot accidentally expose a second, weaker settings path while the canonical registry,
 * capabilities and stores remain coordinator-owned.
 */
export const settingsUploadLimitsRoutes: FastifyPluginAsync<
  SettingsUploadLimitsRouteOptions
> = async (fastify: FastifyInstance, options): Promise<void> => {
  const { service, guards } = options
  const usageService = options.usageService ?? uploadResourceLifecycleService
  const tenantRead = guards.tenantRead ?? requireWorkspaceLimitsRead
  const tenantManage = guards.tenantManage ?? requireWorkspaceLimitsManage
  const platformRead = guards.platformRead ?? requirePlatformAdmin
  const platformManage = guards.platformManage ?? requirePlatformAdmin

  fastify.get(
    '/api/settings/limits/chat-upload',
    {
      preHandler: [tenantRead],
      schema: { tags: ['Settings', 'Limits'], summary: 'Get effective chat upload limits' },
    },
    async (request, reply) => {
      const context = principal(request, reply)
      if (!context) return
      if (!context.tenantId) {
        return reply.status(400).send({
          error: 'Active tenant is required',
          code: 'ACTIVE_TENANT_REQUIRED',
        })
      }
      try {
        return reply.send(
          await service.getTenantPolicy({ tenantId: context.tenantId, editable: false })
        )
      } catch (error) {
        return sendRouteError(request, reply, error)
      }
    }
  )

  fastify.patch(
    '/api/settings/limits/chat-upload',
    {
      preHandler: [tenantManage],
      schema: {
        tags: ['Settings', 'Limits'],
        summary: 'Update tenant chat upload limit overrides',
        body: patchBodySchema,
      },
    },
    async (request, reply) => {
      const context = principal(request, reply)
      if (!context) return
      if (!context.tenantId) {
        return reply.status(400).send({
          error: 'Active tenant is required',
          code: 'ACTIVE_TENANT_REQUIRED',
        })
      }
      try {
        return reply.send(
          await service.updateTenantPolicy({
            tenantId: context.tenantId,
            actorId: context.actorId,
            requestId: request.id,
            patch: validateChatUploadLimitPatch(request.body),
          })
        )
      } catch (error) {
        return sendRouteError(request, reply, error)
      }
    }
  )

  fastify.get(
    '/api/settings/limits/upload-usage',
    {
      preHandler: [tenantRead],
      schema: { tags: ['Settings', 'Limits'], summary: 'Get tenant upload quota usage' },
    },
    async (request, reply) => {
      const context = principal(request, reply)
      if (!context) return
      if (!context.tenantId) {
        return reply.status(400).send({
          error: 'Active tenant is required',
          code: 'ACTIVE_TENANT_REQUIRED',
        })
      }
      try {
        return reply.send(await usageService.getTenantUsage(context.tenantId))
      } catch (error) {
        return sendRouteError(request, reply, error)
      }
    }
  )

  fastify.get(
    '/api/admin/settings/limits/chat-upload',
    {
      preHandler: [platformRead],
      schema: { tags: ['Admin', 'Limits'], summary: 'Get platform chat upload limit policy' },
    },
    async (request, reply) => {
      const context = principal(request, reply)
      if (!context) return
      try {
        return reply.send(await service.getPlatformPolicy({ editable: false }))
      } catch (error) {
        return sendRouteError(request, reply, error)
      }
    }
  )

  fastify.patch(
    '/api/admin/settings/limits/chat-upload',
    {
      preHandler: [platformManage],
      schema: {
        tags: ['Admin', 'Limits'],
        summary: 'Update platform chat upload limit policy',
        body: patchBodySchema,
      },
    },
    async (request, reply) => {
      const context = principal(request, reply)
      if (!context) return
      try {
        return reply.send(
          await service.updatePlatformPolicy({
            actorId: context.actorId,
            requestId: request.id,
            patch: validateChatUploadLimitPatch(request.body),
          })
        )
      } catch (error) {
        return sendRouteError(request, reply, error)
      }
    }
  )
}
