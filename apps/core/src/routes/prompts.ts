/** Tenant-scoped prompt/personality administration routes. */

import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { z } from 'zod'
import { requireAuth } from '../middleware/auth'
import { requireWorkspaceSettingsAdmin } from '../middleware/settingsCapabilities'
import {
  getPromptService,
  PromptNotFoundError,
  type PromptService,
} from '../services/PromptService'

export interface PromptRoutesOptions {
  /** Tests may inject the tenant-scoped service. Production uses the singleton. */
  promptService?: PromptService
  /**
   * Production remains fail-closed until the reviewed tenant migration is
   * applied. Setting this false is intentionally available only to focused
   * route tests and the future coordinated activation change.
   */
  quarantined?: boolean
}

const idSchema = z.object({ id: z.string().uuid() })
const profileQuerySchema = z.object({ profile_id: z.string().uuid().optional() })

function tenantIdOrReply(request: FastifyRequest, reply: FastifyReply): string | null {
  const tenantId = request.tenantId || request.user?.tenant_id
  if (!tenantId) {
    reply.status(401).send({ error: 'Unauthorized - Tenant context required' })
    return null
  }
  return tenantId
}

function actorId(request: FastifyRequest): string | null {
  return request.user?.id || null
}

function sendRouteError(
  fastify: FastifyInstance,
  reply: FastifyReply,
  error: unknown,
  fallback: string
) {
  if (error instanceof z.ZodError) {
    return reply.status(400).send({ error: 'Invalid request data', details: error.issues })
  }
  if (error instanceof PromptNotFoundError) {
    return reply.status(404).send({ error: error.message })
  }
  fastify.log.error(error)
  return reply.status(500).send({ error: error instanceof Error ? error.message : fallback })
}

export async function promptsRoutes(
  fastify: FastifyInstance,
  options: PromptRoutesOptions = {}
): Promise<void> {
  const promptService = options.promptService ?? getPromptService()

  // Authentication precedes authorization, and both precede quarantine. This
  // preserves correct 401/403 behavior without exposing whether prompt state
  // exists. Platform admins retain the established implicit tenant authority.
  fastify.addHook('preHandler', requireAuth)
  fastify.addHook('preHandler', requireWorkspaceSettingsAdmin)
  if (options.quarantined !== false) {
    fastify.addHook('preHandler', async (_request, reply) =>
      reply.status(503).send({
        error: 'PROMPT_GOVERNANCE_UNAVAILABLE',
        message:
          'Prompt management is temporarily unavailable until tenant isolation is activated.',
      })
    )
  }

  fastify.get('/profiles', async (request, reply) => {
    const tenantId = tenantIdOrReply(request, reply)
    if (!tenantId) return
    try {
      return reply.send({ data: await promptService.getProfiles(tenantId) })
    } catch (error) {
      return sendRouteError(fastify, reply, error, 'Failed to fetch profiles')
    }
  })

  fastify.get<{ Params: { id: string } }>('/profiles/:id', async (request, reply) => {
    const tenantId = tenantIdOrReply(request, reply)
    if (!tenantId) return
    try {
      const { id } = idSchema.parse(request.params)
      const profile = await promptService.getProfile(tenantId, id)
      if (!profile) return reply.status(404).send({ error: 'Profile not found' })
      return reply.send({ data: profile })
    } catch (error) {
      return sendRouteError(fastify, reply, error, 'Failed to fetch profile')
    }
  })

  fastify.post('/profiles', async (request, reply) => {
    const tenantId = tenantIdOrReply(request, reply)
    if (!tenantId) return
    try {
      const body = z.object({ name: z.string().trim().min(1).max(255) }).parse(request.body)
      return reply.send({ data: await promptService.createProfile(tenantId, body) })
    } catch (error) {
      return sendRouteError(fastify, reply, error, 'Failed to create profile')
    }
  })

  fastify.patch<{ Params: { id: string } }>('/profiles/:id', async (request, reply) => {
    const tenantId = tenantIdOrReply(request, reply)
    if (!tenantId) return
    try {
      const { id } = idSchema.parse(request.params)
      const body = z
        .object({ name: z.string().trim().min(1).max(255) })
        .strict()
        .parse(request.body)
      return reply.send({ data: await promptService.updateProfile(tenantId, id, body) })
    } catch (error) {
      return sendRouteError(fastify, reply, error, 'Failed to update profile')
    }
  })

  fastify.delete<{ Params: { id: string } }>('/profiles/:id', async (request, reply) => {
    const tenantId = tenantIdOrReply(request, reply)
    if (!tenantId) return
    try {
      const { id } = idSchema.parse(request.params)
      await promptService.deleteProfile(tenantId, id)
      return reply.status(204).send()
    } catch (error) {
      return sendRouteError(fastify, reply, error, 'Failed to delete profile')
    }
  })

  fastify.post('/bootstrap', async (request, reply) => {
    const tenantId = tenantIdOrReply(request, reply)
    if (!tenantId) return
    try {
      return reply.send({ data: await promptService.bootstrapTenant(tenantId, actorId(request)) })
    } catch (error) {
      return sendRouteError(fastify, reply, error, 'Failed to bootstrap prompt state')
    }
  })

  fastify.get('/system', async (request, reply) => {
    const tenantId = tenantIdOrReply(request, reply)
    if (!tenantId) return
    try {
      const query = profileQuerySchema.parse(request.query || {})
      const prompt = await promptService.getActiveSystemPrompt(tenantId, query.profile_id)
      if (!prompt) return reply.status(404).send({ error: 'No active system prompt found' })
      return reply.send({ data: prompt })
    } catch (error) {
      return sendRouteError(fastify, reply, error, 'Failed to fetch active system prompt')
    }
  })

  fastify.get('/system/all', async (request, reply) => {
    const tenantId = tenantIdOrReply(request, reply)
    if (!tenantId) return
    try {
      const query = profileQuerySchema.parse(request.query || {})
      return reply.send({
        data: await promptService.getSystemPrompts(tenantId, query.profile_id),
      })
    } catch (error) {
      return sendRouteError(fastify, reply, error, 'Failed to fetch system prompts')
    }
  })

  fastify.post('/system', async (request, reply) => {
    const tenantId = tenantIdOrReply(request, reply)
    if (!tenantId) return
    try {
      const body = z
        .object({ content: z.string().min(1), profile_id: z.string().uuid().optional() })
        .strict()
        .parse(request.body)
      return reply.send({
        data: await promptService.createSystemPrompt(tenantId, {
          ...body,
          created_by: actorId(request),
        }),
      })
    } catch (error) {
      return sendRouteError(fastify, reply, error, 'Failed to create system prompt')
    }
  })

  fastify.patch<{ Params: { id: string } }>('/system/:id', async (request, reply) => {
    const tenantId = tenantIdOrReply(request, reply)
    if (!tenantId) return
    try {
      const { id } = idSchema.parse(request.params)
      const { content } = z
        .object({ content: z.string().min(1) })
        .strict()
        .parse(request.body)
      return reply.send({ data: await promptService.updateSystemPrompt(tenantId, id, content) })
    } catch (error) {
      return sendRouteError(fastify, reply, error, 'Failed to update system prompt')
    }
  })

  fastify.put<{ Params: { id: string } }>('/system/:id/activate', async (request, reply) => {
    const tenantId = tenantIdOrReply(request, reply)
    if (!tenantId) return
    try {
      const { id } = idSchema.parse(request.params)
      return reply.send({ data: await promptService.activateSystemPrompt(tenantId, id) })
    } catch (error) {
      return sendRouteError(fastify, reply, error, 'Failed to activate system prompt')
    }
  })

  fastify.delete<{ Params: { id: string } }>('/system/:id', async (request, reply) => {
    const tenantId = tenantIdOrReply(request, reply)
    if (!tenantId) return
    try {
      const { id } = idSchema.parse(request.params)
      await promptService.deleteSystemPrompt(tenantId, id)
      return reply.status(204).send()
    } catch (error) {
      return sendRouteError(fastify, reply, error, 'Failed to delete system prompt')
    }
  })

  fastify.get('/modes', async (request, reply) => {
    const tenantId = tenantIdOrReply(request, reply)
    if (!tenantId) return
    try {
      const query = profileQuerySchema.parse(request.query || {})
      return reply.send({ data: await promptService.getAIModes(tenantId, query.profile_id) })
    } catch (error) {
      return sendRouteError(fastify, reply, error, 'Failed to fetch AI modes')
    }
  })

  fastify.get<{ Params: { id: string } }>('/modes/:id', async (request, reply) => {
    const tenantId = tenantIdOrReply(request, reply)
    if (!tenantId) return
    try {
      const { id } = idSchema.parse(request.params)
      const mode = await promptService.getAIMode(tenantId, id)
      if (!mode) return reply.status(404).send({ error: 'AI mode not found' })
      return reply.send({ data: mode })
    } catch (error) {
      return sendRouteError(fastify, reply, error, 'Failed to fetch AI mode')
    }
  })

  fastify.get<{ Params: { id: string } }>('/modes/:id/versions', async (request, reply) => {
    const tenantId = tenantIdOrReply(request, reply)
    if (!tenantId) return
    try {
      const { id } = idSchema.parse(request.params)
      return reply.send({ data: await promptService.getAIModeVersions(tenantId, id) })
    } catch (error) {
      return sendRouteError(fastify, reply, error, 'Failed to fetch AI mode versions')
    }
  })

  fastify.post('/modes', async (request, reply) => {
    const tenantId = tenantIdOrReply(request, reply)
    if (!tenantId) return
    try {
      const body = z
        .object({
          key: z
            .string()
            .min(1)
            .max(100)
            .regex(/^[a-z0-9_-]+$/),
          label: z.string().trim().min(1).max(255),
          content: z.string().optional(),
          sort_order: z.number().int().optional(),
          profile_id: z.string().uuid().optional(),
        })
        .strict()
        .parse(request.body)
      return reply.send({
        data: await promptService.createAIMode(tenantId, {
          ...body,
          created_by: actorId(request),
        }),
      })
    } catch (error) {
      return sendRouteError(fastify, reply, error, 'Failed to create AI mode')
    }
  })

  fastify.patch<{ Params: { id: string } }>('/modes/:id', async (request, reply) => {
    const tenantId = tenantIdOrReply(request, reply)
    if (!tenantId) return
    try {
      const { id } = idSchema.parse(request.params)
      const body = z
        .object({
          key: z
            .string()
            .min(1)
            .max(100)
            .regex(/^[a-z0-9_-]+$/)
            .optional(),
          label: z.string().trim().min(1).max(255).optional(),
          content: z.string().optional(),
          sort_order: z.number().int().optional(),
          is_active: z.boolean().optional(),
        })
        .strict()
        .parse(request.body)
      return reply.send({
        data: await promptService.updateAIMode(tenantId, id, {
          ...body,
          updated_by: actorId(request),
        }),
      })
    } catch (error) {
      return sendRouteError(fastify, reply, error, 'Failed to update AI mode')
    }
  })

  fastify.delete<{ Params: { id: string } }>('/modes/:id', async (request, reply) => {
    const tenantId = tenantIdOrReply(request, reply)
    if (!tenantId) return
    try {
      const { id } = idSchema.parse(request.params)
      await promptService.deleteAIMode(tenantId, id)
      return reply.status(204).send()
    } catch (error) {
      return sendRouteError(fastify, reply, error, 'Failed to delete AI mode')
    }
  })
}
