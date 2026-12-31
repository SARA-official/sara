import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { requireAuth } from '../middleware/auth'
import { OperationError, WorkflowGraphStaleWriteError } from '../utils/errors'
import { workflowBuilderService } from '../services/WorkflowBuilderService'
import { getDatabase } from '../config/database'

const uuidSchema = z
  .string()
  .regex(/^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/)

const automationParamsSchema = z.object({
  id: uuidSchema,
})

const runParamsSchema = z.object({
  id: uuidSchema,
})

const workflowGraphNodeSchema = z
  .object({
    id: z.string().min(1),
    type: z.string().min(1),
    label: z.string().optional().nullable(),
    position: z.object({ x: z.number(), y: z.number() }).optional().nullable(),
    data: z.record(z.string(), z.unknown()).optional().nullable(),
  })
  .passthrough()

const workflowGraphEdgeSchema = z
  .object({
    id: z.string().min(1),
    source: z.string().min(1),
    target: z.string().min(1),
    sourceHandle: z.string().optional().nullable(),
    targetHandle: z.string().optional().nullable(),
    data: z.record(z.string(), z.unknown()).optional().nullable(),
  })
  .passthrough()

const graphBodySchema = z.object({
  graph: z.object({
    nodes: z.array(workflowGraphNodeSchema).default([]),
    edges: z.array(workflowGraphEdgeSchema).default([]),
    viewport: z.record(z.string(), z.unknown()).optional().nullable(),
    metadata: z.record(z.string(), z.unknown()).optional().nullable(),
  }),
  // ACT-09: the graph_version this client last read via GET /api/automations/:id/graph. null
  // asserts "no graph has been saved yet". Omitted (older clients) falls back to a narrower,
  // same-request read-then-write in the service -- see WorkflowBuilderService.saveGraph().
  expected_graph_version: z.number().int().nullable().optional(),
})

const publishBodySchema = z
  .object({
    is_enabled: z.boolean().optional(),
    dry_run_only: z.boolean().optional(),
    enable_writes: z.boolean().optional(),
  })
  .default({})

const writeProtectBodySchema = z.object({
  enabled: z.boolean(),
})

const runBodySchema = z
  .object({
    dry_run_override: z.boolean().optional(),
    trigger: z.enum(['manual', 'schedule', 'event', 'resume']).optional(),
    trigger_context: z.record(z.string(), z.unknown()).optional(),
  })
  .default({})

function handleServiceError(reply: any, error: unknown) {
  if (error instanceof WorkflowGraphStaleWriteError) {
    return reply.status(error.statusCode).send({
      error: {
        code: error.code,
        message: error.message,
        current_graph_version: error.currentGraphVersion,
        current_graph_hash: error.currentGraphHash,
      },
    })
  }
  if (error instanceof OperationError) {
    return reply.status(error.statusCode).send({
      error: {
        code: error.code,
        message: error.message,
      },
    })
  }
  return reply.status(400).send({
    error: {
      code: 'WORKFLOW_ERROR',
      message: error instanceof Error ? error.message : String(error),
    },
  })
}

export async function workflowBuilderRoutes(fastify: FastifyInstance): Promise<void> {
  const db = getDatabase()

  fastify.get(
    '/api/workflow/nodes',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['automations'],
        description: 'List workflow builder node definitions',
      },
    },
    async (request, reply) => {
      const tenantId = request.user?.tenant_id || request.tenantId
      if (!tenantId) return reply.status(401).send({ error: 'Unauthorized' })

      const nodes = await workflowBuilderService.getNodeRegistry(tenantId)
      return reply.send({ nodes })
    }
  )

  fastify.post(
    '/api/workflow/templates/hat-onboarding-research-v2/ensure',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['automations'],
        description: 'Ensure canonical Hat-Onboarding-Research-v2 workflow exists and is runnable',
      },
    },
    async (request, reply) => {
      const tenantId = request.user?.tenant_id || request.tenantId
      const userId = request.user?.id
      if (!tenantId || !userId) return reply.status(401).send({ error: 'Unauthorized' })

      try {
        const result = await workflowBuilderService.ensureHatOnboardingResearchV2Template({
          tenantId,
          userId,
        })
        return reply.send({
          success: true,
          ...result,
        })
      } catch (error) {
        return handleServiceError(reply, error)
      }
    }
  )

  fastify.post(
    '/api/workflow/templates/hat-sent-mail-onboarding-v1/ensure',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['automations'],
        description: 'Ensure canonical Hat-Sent-Mail-Onboarding-v1 workflow exists and is runnable',
      },
    },
    async (request, reply) => {
      const tenantId = request.user?.tenant_id || request.tenantId
      const userId = request.user?.id
      if (!tenantId || !userId) return reply.status(401).send({ error: 'Unauthorized' })

      try {
        const result = await workflowBuilderService.ensureHatSentMailOnboardingV1Template({
          tenantId,
          userId,
        })
        return reply.send({
          success: true,
          ...result,
        })
      } catch (error) {
        return handleServiceError(reply, error)
      }
    }
  )

  fastify.post(
    '/api/workflow/templates/hat-sent-contact-intelligence-v1/ensure',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['automations'],
        description:
          'Ensure canonical Hat-Sent-Contact-Intelligence-v1 workflow exists and is runnable',
      },
    },
    async (request, reply) => {
      const tenantId = request.user?.tenant_id || request.tenantId
      const userId = request.user?.id
      if (!tenantId || !userId) return reply.status(401).send({ error: 'Unauthorized' })

      try {
        const result = await workflowBuilderService.ensureHatSentContactIntelligenceV1Template({
          tenantId,
          userId,
        })
        return reply.send({
          success: true,
          ...result,
        })
      } catch (error) {
        return handleServiceError(reply, error)
      }
    }
  )

  fastify.get(
    '/api/tools/catalog',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['tools'],
        description: 'List active tool catalog entries for workflow action nodes',
      },
    },
    async (request, reply) => {
      const tenantId = request.user?.tenant_id || request.tenantId
      if (!tenantId) return reply.status(401).send({ error: 'Unauthorized' })

      const rows = await db
        .selectFrom('tool_catalog')
        .select([
          'tool_key',
          'display_name',
          'description',
          'category',
          'risk_level',
          'schema_json',
          'schema_hash',
          'requires',
        ])
        .where('status', '=', 'active')
        .orderBy('tool_key', 'asc')
        .execute()
      return reply.send({ tools: rows })
    }
  )

  fastify.get(
    '/api/automations/:id/graph',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['automations'],
        description: 'Load workflow graph for automation',
      },
    },
    async (request, reply) => {
      const tenantId = request.user?.tenant_id || request.tenantId
      if (!tenantId) return reply.status(401).send({ error: 'Unauthorized' })

      const { id } = automationParamsSchema.parse(request.params)
      try {
        const result = await workflowBuilderService.getGraph(tenantId, id, request.user?.id ?? null)
        return reply.send(result)
      } catch (error) {
        return handleServiceError(reply, error)
      }
    }
  )

  fastify.put(
    '/api/automations/:id/graph',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['automations'],
        description: 'Save workflow graph for automation',
      },
    },
    async (request, reply) => {
      const tenantId = request.user?.tenant_id || request.tenantId
      const userId = request.user?.id
      if (!tenantId || !userId) return reply.status(401).send({ error: 'Unauthorized' })

      const { id } = automationParamsSchema.parse(request.params)
      const body = graphBodySchema.parse(request.body || {})
      try {
        const result = await workflowBuilderService.saveGraph({
          userId,
          tenantId,
          automationId: id,
          graph: body.graph,
          expectedGraphVersion: body.expected_graph_version,
        })
        return reply.send({ success: true, ...result })
      } catch (error) {
        return handleServiceError(reply, error)
      }
    }
  )

  fastify.post(
    '/api/automations/:id/compile',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['automations'],
        description: 'Validate and compile graph into compiled IR + automation_* mirror rows',
      },
    },
    async (request, reply) => {
      const tenantId = request.user?.tenant_id || request.tenantId
      const userId = request.user?.id
      if (!tenantId || !userId) return reply.status(401).send({ error: 'Unauthorized' })

      const { id } = automationParamsSchema.parse(request.params)
      try {
        const result = await workflowBuilderService.compileGraph({
          tenantId,
          automationId: id,
          userId,
        })
        return reply.send({ success: true, ...result })
      } catch (error) {
        return handleServiceError(reply, error)
      }
    }
  )

  fastify.post(
    '/api/automations/:id/publish',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['automations'],
        description: 'Publish workflow settings to automation flags',
      },
    },
    async (request, reply) => {
      const tenantId = request.user?.tenant_id || request.tenantId
      const userId = request.user?.id
      if (!tenantId || !userId) return reply.status(401).send({ error: 'Unauthorized' })

      const { id } = automationParamsSchema.parse(request.params)
      const body = publishBodySchema.parse(request.body || {})
      try {
        const result = await workflowBuilderService.publish({
          tenantId,
          automationId: id,
          userId,
          ...body,
        })
        return reply.send({ success: true, ...result })
      } catch (error) {
        return handleServiceError(reply, error)
      }
    }
  )

  fastify.post(
    '/api/automations/:id/write-protect',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['automations'],
        description: 'Toggle workflow write-protection (lock graph/compile/publish mutations)',
      },
    },
    async (request, reply) => {
      const tenantId = request.user?.tenant_id || request.tenantId
      const userId = request.user?.id
      if (!tenantId || !userId) return reply.status(401).send({ error: 'Unauthorized' })

      const { id } = automationParamsSchema.parse(request.params)
      const body = writeProtectBodySchema.parse(request.body || {})
      try {
        const result = await workflowBuilderService.setWriteProtect({
          tenantId,
          automationId: id,
          userId,
          enabled: body.enabled,
        })
        return reply.send({ success: true, ...result })
      } catch (error) {
        return handleServiceError(reply, error)
      }
    }
  )

  fastify.post(
    '/api/automations/:id/run',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['automations'],
        description: 'Queue compiled workflow run now',
      },
    },
    async (request, reply) => {
      const tenantId = request.user?.tenant_id || request.tenantId
      const userId = request.user?.id
      if (!tenantId || !userId) return reply.status(401).send({ error: 'Unauthorized' })

      const { id } = automationParamsSchema.parse(request.params)
      const body = runBodySchema.parse(request.body || {})
      try {
        const result = await workflowBuilderService.run({
          tenantId,
          automationId: id,
          userId,
          dry_run_override: body.dry_run_override,
          trigger: body.trigger,
          trigger_context: body.trigger_context,
        })
        return reply.send(result)
      } catch (error) {
        return handleServiceError(reply, error)
      }
    }
  )

  fastify.post(
    '/api/automations/runs/:id/cancel',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['automations'],
        description: 'Cancel an own queued workflow run, retaining its history',
      },
    },
    async (request, reply) => {
      const tenantId = request.user?.tenant_id || request.tenantId
      const userId = request.user?.id
      if (!tenantId || !userId) return reply.status(401).send({ error: 'Unauthorized' })
      const { id } = runParamsSchema.parse(request.params)
      try {
        const result = await workflowBuilderService.cancelQueuedRun({ tenantId, runId: id, userId })
        return reply.send(result)
      } catch (error) {
        return handleServiceError(reply, error)
      }
    }
  )

  const getRunDetailsHandler = async (request: any, reply: any) => {
    const tenantId = request.user?.tenant_id || request.tenantId
    const userId = request.user?.id
    if (!tenantId || !userId) return reply.status(401).send({ error: 'Unauthorized' })

    const { id } = runParamsSchema.parse(request.params)
    try {
      const result = await workflowBuilderService.getRunDetails({
        tenantId,
        runId: id,
        userId,
      })
      return reply.send(result)
    } catch (error) {
      return handleServiceError(reply, error)
    }
  }

  fastify.get(
    '/api/automation-runs/:id',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['automations'],
        description: 'Get workflow run details including run items, proposals, action logs, trace',
      },
    },
    getRunDetailsHandler
  )

  fastify.get(
    '/api/automations/runs/:id',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['automations'],
        description: 'Get workflow run details',
      },
    },
    getRunDetailsHandler
  )

  fastify.get(
    '/api/automations/runs/:id/trace',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['automations'],
        description: 'Get workflow run trace events',
      },
    },
    async (request, reply) => {
      const tenantId = request.user?.tenant_id || request.tenantId
      const userId = request.user?.id
      if (!tenantId || !userId) return reply.status(401).send({ error: 'Unauthorized' })

      const { id } = runParamsSchema.parse(request.params)
      try {
        const result = await workflowBuilderService.getRunTrace({
          tenantId,
          runId: id,
          userId,
        })
        return reply.send(result)
      } catch (error) {
        return handleServiceError(reply, error)
      }
    }
  )
}
