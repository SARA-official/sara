import { ReadAdapterRequestError } from '../services/read-adapters/ReadAdapter'
import { z } from 'zod'
import { listEmailExtractionLimitations } from '../services/prepared-work/EmailExtractionLimitations'
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { requireAuth } from '../middleware/auth'
import { requireWorkspaceAiRuntimeRead } from '../middleware/settingsCapabilities'
import { processCatalogService } from '../services/ProcessCatalogService'
import { getRunInventoryService } from '../services/RunInventoryService'
import { ChatPromptPreviewError, ChatPromptPreviewService } from '../services/ChatPromptPreviewService'
import { BResultService } from '../services/BResultService'
import { getDatabase } from '../config/database'
import { OperationError } from '../utils/errors'

/**
 * Read-only catalogue of SARA's built-in processes for the page at `/automations`.
 *
 * Tenant and user come from the session only. Read selectors never supply actor scope. It carries the
 * same read guard as the workload settings it composes (`GET /api/ai-runtime/workloads`).
 */
export async function processCatalogRoutes(fastify: FastifyInstance): Promise<void> {
  fastify.get('/api/processes/result-delivery', {
    preHandler: [requireAuth, requireWorkspaceAiRuntimeRead],
  }, async (request, reply) => {
    const tenantId = request.tenantId || request.user?.tenant_id
    const userId = request.user?.id
    if (!tenantId || !userId) return reply.code(401).send({ error: 'Unauthorized' })
    const query = z.object({ pending: z.literal('true').optional(), cursor: z.string().uuid().optional() })
      .strict().refine(value => !value.cursor || value.pending === 'true').safeParse(request.query)
    if (!query.success) return reply.code(400).send({ error: 'Invalid result continuation' })
    reply.header('Cache-Control', 'private, no-store')
    try {
      const service = new BResultService(getDatabase()), scope = { tenantId, userId }
      const result = await service.getDeliveryStatus(scope)
      if (query.data.pending === 'true') result.pending_results = await service.readPendingResults(scope, query.data.cursor)
      return reply.send(result)
    } catch (error) {
      if (error instanceof OperationError) return reply.code(error.statusCode).send({ error: error.message, code: error.code })
      throw error
    }
  })
  fastify.get('/api/processes/chat-prompt-preview', {
    preHandler: [requireAuth, requireWorkspaceAiRuntimeRead],
  }, async (request, reply) => {
    const tenantId = request.tenantId || request.user?.tenant_id
    const userId = request.user?.id
    if (!tenantId || !userId) return reply.code(401).send({ error: 'Unauthorized' })
    const query = z.object({ run_id: z.string().uuid().optional(), cursor: z.string().uuid().optional() })
      .strict().safeParse(request.query)
    if (!query.success) return reply.code(400).send({ error: 'Invalid prompt preview selection' })
    reply.header('Cache-Control', 'private, no-store')
    try {
      return reply.send(await new ChatPromptPreviewService().read({ tenantId, userId,
        runId: query.data.run_id, cursor: query.data.cursor }))
    } catch (error) {
      if (error instanceof ChatPromptPreviewError) return reply.code(error.status).send({ error: error.reason })
      request.log.error({ code: 'CHAT_PROMPT_PREVIEW_READ_FAILED' }, 'Chat prompt preview could not be read')
      return reply.code(500).send({ error: 'Prompt preview could not be read' })
    }
  })
  fastify.get(
    '/api/processes/catalog',
    {
      preHandler: [requireAuth, requireWorkspaceAiRuntimeRead],
      schema: {
        tags: ['Processes'],
        summary: 'List built-in processes with their state and where each setting lives',
      },
    },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const userId = request.user?.id
      const tenantId = request.tenantId || request.user?.tenant_id

      if (!userId || !tenantId) {
        return reply.status(401).send({ error: 'Unauthorized' })
      }

      return reply.send(await processCatalogService.getCatalog({ tenantId, userId }))
    }
  )

  /**
   * Read-only run inventory for the same page: every AI run type and background process, with what
   * is configured, what the worker bound and what actually finished. Same read guard as the
   * catalogue above; tenant and user come from the session only. Tenant rows are read for the
   * session's tenant; the worker facts are the non-secret lists the worker recorded about itself.
   */
  fastify.get(
    '/api/processes/run-inventory',
    {
      preHandler: [requireAuth, requireWorkspaceAiRuntimeRead],
      schema: {
        tags: ['Processes'],
        summary: 'List AI run types and background processes with configured, bound and observed state',
      },
    },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const userId = request.user?.id
      const tenantId = request.tenantId || request.user?.tenant_id

      if (!userId || !tenantId) {
        return reply.status(401).send({ error: 'Unauthorized' })
      }

      reply.header('Cache-Control', 'private, no-store')
      return reply.send(await getRunInventoryService().getInventory({ tenantId, userId }))
    }
  )

  fastify.get('/api/processes/email-extraction-limitations', {
    preHandler: [requireAuth, requireWorkspaceAiRuntimeRead],
  }, async (request: FastifyRequest, reply: FastifyReply) => {
    const userId = request.user?.id
    const tenantId = request.tenantId || request.user?.tenant_id
    if (!userId || !tenantId) return reply.status(401).send({ error: 'Unauthorized' })
    reply.header('Cache-Control', 'private, no-store')
    const query = z.object({
      variant: z.string().min(1).max(200).optional(),
      cursor: z.string().min(1).max(4096).optional(),
    }).strict().safeParse(request.query)
    if (!query.success) {
      return reply.status(400).send({ error: 'Die angeforderte Fortsetzung ist ungültig.' })
    }
    try {
      return reply.send(await listEmailExtractionLimitations({ tenantId, userId,
        variant: query.data.variant,
        cursor: query.data.cursor,
      }))
    } catch (error) {
      if (error instanceof ReadAdapterRequestError) {
        return reply.status(400).send({ error: 'Die Fortsetzung ist nicht mehr gültig. Lade die Auftragsdetails erneut.' })
      }
      request.log.error({ code: 'EMAIL_EXTRACTION_LIMITATIONS_READ_FAILED' }, 'Mail extraction limitation details could not be read')
      return reply.status(500).send({ error: 'Die Grenzen der Wissensspeicherung konnten nicht geladen werden.' })
    }
  })

}
