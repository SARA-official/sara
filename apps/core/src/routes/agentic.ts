import { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { requireAuth, requireTenantAdmin } from '../middleware/auth'
import { workspaceCapabilityGranted } from '../middleware/settingsCapabilities'
import { agenticEngineService } from '../services/AgenticEngineService'
import { otherAgentRunDiagnostics } from '../services/agentRunDiagnostics'
import { capabilityEngineService } from '../capabilities'

const runParamsSchema = z.object({
  id: z.string().uuid(),
})

const recoverStaleSchema = z.object({
  older_than_ms: z.coerce.number().int().min(30_000).max(86_400_000).optional(),
  limit: z.coerce.number().int().min(1).max(1000).optional(),
})

export async function agenticRoutes(fastify: FastifyInstance) {
  fastify.get(
    '/preflight',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['agents'],
        description: 'Get agentic execution preflight status for tenant',
      },
    },
    async (request, reply) => {
      const tenantId = request.tenantId || request.user?.tenant_id
      if (!tenantId) {
        return reply.status(400).send({
          error: { code: 'MISSING_TENANT', message: 'tenant_id is required' },
        })
      }
      return reply.send(await agenticEngineService.getExecutionPreflight(tenantId))
    }
  )

  fastify.get(
    '/runs/:id/detail',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['agents'],
        description: 'Get composed run detail (run + steps + todos + events + action logs)',
      },
    },
    async (request, reply) => {
      const tenantId = request.tenantId || request.user?.tenant_id
      const userId = request.user?.id
      if (!tenantId || !userId) {
        return reply.status(400).send({
          error: { code: 'MISSING_TENANT', message: 'tenant_id is required' },
        })
      }
      const { id } = runParamsSchema.parse(request.params)
      if (request.tenantRole === 'admin') {
        const run = await otherAgentRunDiagnostics(tenantId, id, userId)
        if (run) return reply.send({ run, steps: [], todos: [], events: [], action_logs: [] })
      }
      await capabilityEngineService.repairStaleBuildRun({ tenantId, runId: id })
      const detail = await agenticEngineService.getRunDetail(tenantId, id, userId)
      if (!detail) {
        return reply.status(404).send({
          error: { code: 'NOT_FOUND', message: 'Run not found' },
        })
      }
      return reply.send(detail)
    }
  )

  fastify.post(
    '/runs/:id/process',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['agents'],
        description: 'Force one processing pass for run (debug/ops)',
      },
    },
    async (request, reply) => {
      const tenantId = request.tenantId || request.user?.tenant_id
      const userId = request.user?.id
      if (!tenantId || !userId) {
        return reply.status(400).send({
          error: { code: 'MISSING_TENANT', message: 'tenant_id is required' },
        })
      }
      const { id } = runParamsSchema.parse(request.params)
      // A capability run's step builds and sandbox-tests generated code against real mailbox rows;
      // advancing one takes the same Labs gate as starting it.
      const current = await agenticEngineService.getRun(tenantId, id)
      if (!current || current.run.created_by !== userId) {
        return reply.status(404).send({ error: { code: 'NOT_FOUND', message: 'Run not found' } })
      }
      if (
        current.run.run_type.startsWith('capability_') &&
        !workspaceCapabilityGranted(request, 'workspace.labs.access')
      ) {
        return reply.status(403).send({
          error: 'Workspace capability required',
          code: 'WORKSPACE_CAPABILITY_REQUIRED',
          capability: 'workspace.labs.access',
        })
      }
      return reply.send(await agenticEngineService.processRunStep({ tenantId, runId: id }))
    }
  )

  fastify.post(
    '/recover-stale',
    {
      preHandler: [requireAuth, requireTenantAdmin],
      schema: {
        tags: ['agents'],
        description: 'Requeue stale planning/running runs for recovery (tenant admin only)',
      },
    },
    async (request, reply) => {
      const tenantId = request.tenantId || request.user?.tenant_id
      if (!tenantId) {
        return reply.status(400).send({
          error: { code: 'MISSING_TENANT', message: 'tenant_id is required' },
        })
      }
      const query = recoverStaleSchema.parse(request.query || {})
      return reply.send(
        await agenticEngineService.requeueStaleRuns({
          tenantId,
          olderThanMs: query.older_than_ms,
          limit: query.limit,
        })
      )
    }
  )

  fastify.get(
    '/process-queue',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['agents'],
        description: 'List triage queue records for tenant',
      },
    },
    async (request, reply) => {
      const tenantId = request.tenantId || request.user?.tenant_id
      if (!tenantId) {
        return reply.status(400).send({
          error: { code: 'MISSING_TENANT', message: 'tenant_id is required' },
        })
      }
      return reply.send(await agenticEngineService.listProcessQueue(tenantId))
    }
  )
}
