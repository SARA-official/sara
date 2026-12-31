import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { requireAuth } from '../middleware/auth'
import {
  requireWorkspacePromptManage,
  requireWorkspacePromptPublish,
  requireWorkspacePromptRead,
} from '../middleware/settingsCapabilities'
import { taskPromptService } from '../services/TaskPromptService'

const previewProtocolSchema = z.object({
  protocol: z
    .enum(['plan', 'research', 'analysis', 'draft', 'execution', 'coordination'])
    .optional(),
})

const upsertBodySchema = z.object({
  name: z.string().min(1).optional(),
  description: z.string().nullable().optional(),
  global_prompt: z.string().optional(),
  overlay_prompt: z.string().nullable().optional(),
  protocol_policy_json: z.record(z.string(), z.unknown()).optional(),
  tool_policy_json: z.record(z.string(), z.unknown()).optional(),
  context_policy_json: z.record(z.string(), z.unknown()).optional(),
})

const getTaskPromptSchema = {
  tags: ['system'],
  description: 'Get the tenant-wide global task prompt state and manifest',
}

const updateTaskPromptSchema = {
  tags: ['system'],
  description: 'Update the tenant-wide global task prompt draft',
}

const publishTaskPromptSchema = {
  tags: ['system'],
  description: 'Publish the tenant-wide global task prompt draft',
}

export async function taskPromptRoutes(fastify: FastifyInstance): Promise<void> {
  fastify.get(
    '/api/system/task-prompt',
    {
      preHandler: [requireAuth, requireWorkspacePromptRead],
      schema: getTaskPromptSchema,
    },
    async (request, reply) => {
      try {
        const tenantId = request.tenantId || request.user?.tenant_id
        if (!tenantId) {
          return reply.status(401).send({ error: 'Unauthorized' })
        }
        const query = previewProtocolSchema.parse(request.query || {})
        return reply.send(await taskPromptService.getState(tenantId, query.protocol ?? undefined))
      } catch (error) {
        return reply.status(400).send({
          error: error instanceof Error ? error.message : 'Failed to load task prompt state',
        })
      }
    }
  )

  fastify.put(
    '/api/system/task-prompt',
    {
      preHandler: [requireAuth, requireWorkspacePromptManage],
      schema: updateTaskPromptSchema,
    },
    async (request, reply) => {
      try {
        const tenantId = request.tenantId || request.user?.tenant_id
        const userProfileId = request.user?.id || null
        if (!tenantId) {
          return reply.status(401).send({ error: 'Unauthorized' })
        }
        const body = upsertBodySchema.parse(request.body || {})
        return reply.send({
          draft_revision: await taskPromptService.upsertDraft(tenantId, userProfileId, body),
          state: await taskPromptService.getState(tenantId),
        })
      } catch (error) {
        return reply.status(400).send({
          error: error instanceof Error ? error.message : 'Failed to save task prompt draft',
        })
      }
    }
  )

  fastify.post(
    '/api/system/task-prompt/publish',
    {
      preHandler: [requireAuth, requireWorkspacePromptPublish],
      schema: publishTaskPromptSchema,
    },
    async (request, reply) => {
      try {
        const tenantId = request.tenantId || request.user?.tenant_id
        const userProfileId = request.user?.id || null
        if (!tenantId) {
          return reply.status(401).send({ error: 'Unauthorized' })
        }
        return reply.send({
          ...(await taskPromptService.publishDraft(tenantId, userProfileId)),
          state: await taskPromptService.getState(tenantId),
        })
      } catch (error) {
        return reply.status(400).send({
          error: error instanceof Error ? error.message : 'Failed to publish task prompt draft',
        })
      }
    }
  )
}
