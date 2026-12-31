import { diagnosticFields, runtimeRun, runtimeStep } from './run-diagnostics'
import { protectProactiveRuntimeRoutes } from '../services/ProactivePrivacy'
import type { FastifyInstance, FastifyRequest, FastifySchema } from 'fastify'
import { z } from 'zod'
import { requireAuth } from '../middleware/auth'
import {
  requireWorkspaceRuntimeDiagnostics,
  requireWorkspaceRuntimeProcess,
  workspaceCapabilityGranted,
} from '../middleware/settingsCapabilities'
import { COREENGINE_SUBPROCESS_HUMAN_CANCEL_INTENT } from '../coreengine/subprocessAuthority'
import { coreEngineSubprocessAuthority } from '../coreengine/subprocessPersistencePorts'
import { agentRuntimeService } from '../services/AgentRuntimeService'
import { agentSessionService } from '../services/AgentSessionService'
import { OperationError } from '../utils/errors'

/**
 * Operator "process this session now" entry point.
 *
 * `AgentSessionService.processSession` is a compatibility facade over the one canonical loop.
 * Rollout gates may control scheduling, but an operator request must never select a second loop or
 * a model-facing mutation path outside typed CoreEngine authority.
 */
export async function processAgentSessionNow(sessionId: string, tenantId: string) {
  return agentSessionService.processSession(sessionId, tenantId, 'manual')
}

const previewQuerySchema = z.object({
  sessionType: z.string().optional(),
  sourceEntityId: z.string().uuid().optional(),
  agentId: z.string().uuid().optional(),
  limit: z.coerce.number().int().min(1).max(200).optional(),
  cursor: z.string().optional(),
})

const promptPreviewQuerySchema = z
  .object({
    sessionId: z.string().uuid().optional(),
    agentId: z.string().uuid().optional(),
    hatId: z.string().uuid().optional(),
  })
  .refine((value) => Boolean(value.sessionId || value.agentId), {
    message: 'sessionId or agentId is required',
  })

const sessionParamsSchema = z.object({
  sessionId: z.string().uuid(),
})

const subprocessCancelParamsSchema = z.object({ subprocessId: z.string().uuid() })
const humanSubprocessCancelBodySchema = z
  .object({
    reason: z
      .string()
      .min(1)
      .max(512)
      .refine((value) => value.trim().length > 0)
      .optional(),
  })
  .strict()

const runQuerySchema = z.object({
  sessionId: z.string().uuid().optional(),
  source: z.string().trim().min(1).max(100).optional(),
  status: z.enum(['running', 'ended', 'failed', 'abandoned']).optional(),
  cursor: z.string().max(512).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(50),
})

const stepsQuerySchema = z.object({
  sessionId: z.string().uuid(),
  runId: z.string().uuid().optional(),
})

interface DocumentedRouteSchema extends FastifySchema {
  tags: string[]
  description: string
}

function systemRouteSchema(description: string): DocumentedRouteSchema {
  return {
    tags: ['system'],
    description,
  }
}

function workspaceOperator(request: FastifyRequest) {
  return !request.isPlatformAdmin && !request.user?.is_platform_admin &&
    (request.tenantRole ?? request.user?.tenant_role) === 'admin'
}

function diagnosticAccess(request: FastifyRequest, tenantId: string, sessionId: string) {
  if (!workspaceOperator(request)) return null
  return agentSessionService.diagnosticAccess(tenantId, sessionId, request.user!.id)
}

export async function agentRuntimeRoutes(fastify: FastifyInstance): Promise<void> {
  protectProactiveRuntimeRoutes(fastify)
  fastify.post(
    '/api/system/agent-runtime/sessions/:sessionId/cancel',
    {
      preHandler: [requireAuth],
      schema: systemRouteSchema('Cancel one agent session and fence its current run'),
    },
    async (request, reply) => {
      try {
        const tenantId = request.tenantId || request.user?.tenant_id
        const actorUserId = request.user?.id
        const { sessionId } = sessionParamsSchema.parse(request.params)
        if (!tenantId || !actorUserId) {
          return reply.status(401).send({ error: 'Unauthorized' })
        }

        return reply.send(
          await agentSessionService.cancelSession({
            tenantId,
            sessionId,
            actorUserId,
            tenantAdmin: workspaceCapabilityGranted(request, 'workspace.runtime_sessions.process'),
          })
        )
      } catch (error) {
        if (error instanceof OperationError) {
          return reply.status(error.statusCode).send({
            error: error.message,
            code: error.code,
          })
        }
        return reply.status(400).send({
          error: error instanceof Error ? error.message : 'Failed to cancel runtime session',
        })
      }
    }
  )

  fastify.post(
    '/api/system/agent-runtime/subprocesses/:subprocessId/cancel',
    {
      preHandler: [requireAuth],
      schema: systemRouteSchema(
        'Cancel one task-bound employee subprocess as its owner or tenant administrator'
      ),
    },
    async (request, reply) => {
      try {
        const tenantId = request.tenantId || request.user?.tenant_id
        const actorUserId = request.user?.id
        const { subprocessId } = subprocessCancelParamsSchema.parse(request.params)
        const body = humanSubprocessCancelBodySchema.parse(request.body || {})
        if (!tenantId || !actorUserId || request.user?.tenant_id !== tenantId) {
          return reply.status(401).send({ error: 'Unauthorized' })
        }

        const result = await coreEngineSubprocessAuthority.executeHumanCancel({
          type: COREENGINE_SUBPROCESS_HUMAN_CANCEL_INTENT,
          command: {
            tenantId,
            actorUserId,
            subprocessId,
            reason: body.reason ?? 'human_requested',
          },
        })
        if (result.status === 'rejected') {
          const statusCode =
            result.code === 'SUBPROCESS_FORBIDDEN'
              ? 403
              : result.code === 'SUBPROCESS_SCHEMA_UNAVAILABLE'
                ? 503
                : result.code === 'SUBPROCESS_CONTRACT_INVALID'
                  ? 400
                  : 409
          return reply.status(statusCode).send(result)
        }
        return reply.send(result)
      } catch (error) {
        if (error instanceof z.ZodError) {
          return reply.status(400).send({ error: error.issues[0]?.message ?? 'Invalid request' })
        }
        return reply.status(500).send({ error: 'Failed to cancel subprocess' })
      }
    }
  )

  fastify.get(
    '/api/system/agent-runtime/session-preview',
    {
      preHandler: [requireAuth, requireWorkspaceRuntimeDiagnostics],
      schema: systemRouteSchema('List and preview agent sessions'),
    },
    async (request, reply) => {
      try {
        const tenantId = request.tenantId || request.user?.tenant_id
        if (!tenantId) {
          return reply.status(401).send({ error: 'Unauthorized' })
        }
        const query = previewQuerySchema.parse(request.query || {})
        return reply.send(
          await agentSessionService.getSessionPreview({
            tenantId,
            userId: request.user?.id,
            isPlatformAdmin: Boolean(request.isPlatformAdmin || request.user?.is_platform_admin),
            sessionType: query.sessionType,
            sourceEntityId: query.sourceEntityId,
            agentId: query.agentId,
            limit: query.limit,
            cursor: query.cursor,
          })
        )
      } catch (error) {
        return reply.status(400).send({
          error: error instanceof Error ? error.message : 'Failed to load runtime session preview',
        })
      }
    }
  )

  fastify.get(
    '/api/system/agent-runtime/prompt-preview',
    {
      preHandler: [requireAuth, requireWorkspaceRuntimeDiagnostics],
      schema: systemRouteSchema('Get prompt preview for one agent session'),
    },
    async (request, reply) => {
      try {
        const tenantId = request.tenantId || request.user?.tenant_id
        if (!tenantId) {
          return reply.status(401).send({ error: 'Unauthorized' })
        }
        const query = promptPreviewQuerySchema.parse(request.query || {})
        if (query.sessionId) {
          const result = await agentSessionService.getPromptPreview(tenantId, query.sessionId)
          if (!result) {
            return reply.status(404).send({ error: 'Session not found' })
          }
          return reply.send(result)
        }
        if (!query.agentId) {
          return reply
            .status(400)
            .send({ error: 'agentId is required when sessionId is not provided' })
        }
        return reply.send(
          await agentRuntimeService.getResolvedPromptPreview(
            tenantId,
            query.agentId,
            query.hatId ?? null
          )
        )
      } catch (error) {
        return reply.status(400).send({
          error: error instanceof Error ? error.message : 'Failed to load runtime prompt preview',
        })
      }
    }
  )

  fastify.get(
    '/api/system/agent-runtime/tools',
    {
      preHandler: [requireAuth, requireWorkspaceRuntimeDiagnostics],
      schema: systemRouteSchema('Get scoped tool matrix for one agent session'),
    },
    async (request, reply) => {
      try {
        const tenantId = request.tenantId || request.user?.tenant_id
        const { sessionId } = sessionParamsSchema.parse(request.query || {})
        if (!tenantId) {
          return reply.status(401).send({ error: 'Unauthorized' })
        }
        const result = await agentSessionService.getTools(tenantId, sessionId)
        if (!result) {
          return reply.status(404).send({ error: 'Session not found' })
        }
        return reply.send(result)
      } catch (error) {
        return reply.status(400).send({
          error: error instanceof Error ? error.message : 'Failed to load runtime tools',
        })
      }
    }
  )

  fastify.get(
    '/api/system/agent-runtime/trace/:sessionId',
    {
      preHandler: [requireAuth, requireWorkspaceRuntimeDiagnostics],
      schema: systemRouteSchema('Get full trace for one agent session'),
    },
    async (request, reply) => {
      try {
        const tenantId = request.tenantId || request.user?.tenant_id
        const { sessionId } = sessionParamsSchema.parse(request.params)
        if (!tenantId) {
          return reply.status(401).send({ error: 'Unauthorized' })
        }
        const { contextBlockId } = z
          .object({ contextBlockId: z.string().uuid().optional() })
          .parse(request.query || {})
        if (contextBlockId) {
          const block = await agentSessionService.getTraceContextBlock(tenantId, sessionId, contextBlockId)
          if (!block) return reply.status(404).send({ error: 'Context block not found' })
          const access = await diagnosticAccess(request, tenantId, sessionId)
          if (access && !access.wholeSession) {
            return reply.send({ content_restricted: true, context_blocks: [{ id: block.id, content_restricted: true }] })
          }
          return reply.send({ context_blocks: [block] })
        }
        const result = await agentSessionService.getTrace(tenantId, sessionId)
        if (!result) {
          return reply.status(404).send({ error: 'Session not found' })
        }
        const access = await diagnosticAccess(request, tenantId, sessionId)
        if (access && !access.wholeSession) {
          return reply.send({
            content_restricted: true,
            session: diagnosticFields(result.session, ['id', 'tenant_id', 'session_type', 'source_entity_type',
              'source_entity_id', 'agent_id', 'model_id', 'status', 'decision_state', 'awaiting_input',
              'lock_status', 'active_run_id', 'next_recheck_at', 'cumulative_prompt_tokens',
              'cumulative_completion_tokens', 'consecutive_failures', 'created_at', 'updated_at']),
            events: result.events.map(event => diagnosticFields(event, ['id', 'event_type', 'status', 'created_at'])),
            asks: result.asks.map(ask => diagnosticFields(ask, ['id', 'status', 'created_at', 'resolved_at'])),
            context_blocks: result.context_blocks.map(block => diagnosticFields(block, ['id', 'block_type', 'created_at'])),
            context_blocks_total: result.context_blocks_total,
            runs: result.runs.map(run => runtimeRun(run, access)),
            steps: result.steps.map(step => runtimeStep(step, access)),
            usage_tree: result.usage_tree,
          })
        }
        return reply.send(result)
      } catch (error) {
        return reply.status(400).send({
          error: error instanceof Error ? error.message : 'Failed to load runtime trace',
        })
      }
    }
  )

  fastify.get(
    '/api/system/agent-runtime/runs',
    {
      preHandler: [requireAuth, requireWorkspaceRuntimeDiagnostics],
      schema: systemRouteSchema('List agent runs or get the run ledger for one session'),
    },
    async (request, reply) => {
      try {
        const tenantId = request.tenantId || request.user?.tenant_id
        const query = runQuerySchema.parse(request.query || {})
        if (!tenantId) {
          return reply.status(401).send({ error: 'Unauthorized' })
        }
        if (query.sessionId) {
          const result = await agentSessionService.getRuns(tenantId, query.sessionId)
          const access = await diagnosticAccess(request, tenantId, query.sessionId)
          return reply.send({ runs: result.map(run => runtimeRun(run, access)) })
        }
        return reply.send(
          await agentSessionService.listRuns({
            tenantId,
            ...((request.isPlatformAdmin || request.user?.is_platform_admin) && { isPlatformAdmin: true }),
            userId: request.user?.id,
            source: query.source,
            status: query.status,
            cursor: query.cursor,
            limit: query.limit,
          })
        )
      } catch (error) {
        return reply.status(400).send({
          error: error instanceof Error ? error.message : 'Failed to load runtime runs',
        })
      }
    }
  )

  fastify.get(
    '/api/system/agent-runtime/steps',
    {
      preHandler: [requireAuth, requireWorkspaceRuntimeDiagnostics],
      schema: systemRouteSchema('Get step ledger for one agent session'),
    },
    async (request, reply) => {
      try {
        const tenantId = request.tenantId || request.user?.tenant_id
        const { sessionId, runId } = stepsQuerySchema.parse(request.query || {})
        if (!tenantId) {
          return reply.status(401).send({ error: 'Unauthorized' })
        }
        const result = await agentSessionService.getSteps(tenantId, sessionId, runId)
        const access = await diagnosticAccess(request, tenantId, sessionId)
        return reply.send({ steps: result.map(step => runtimeStep(step, access)) })
      } catch (error) {
        return reply.status(400).send({
          error: error instanceof Error ? error.message : 'Failed to load runtime steps',
        })
      }
    }
  )

  fastify.get(
    '/api/system/agent-runtime/tool-registry',
    {
      preHandler: [requireAuth, requireWorkspaceRuntimeDiagnostics],
      schema: systemRouteSchema('Get DB-backed tool registry and session-specific injected tools'),
    },
    async (request, reply) => {
      try {
        const tenantId = request.tenantId || request.user?.tenant_id
        const { sessionId } = sessionParamsSchema.parse(request.query || {})
        if (!tenantId) {
          return reply.status(401).send({ error: 'Unauthorized' })
        }
        const result = await agentSessionService.getToolRegistry(tenantId, sessionId)
        if (!result) {
          return reply.status(404).send({ error: 'Session not found' })
        }
        const access = await diagnosticAccess(request, tenantId, sessionId)
        if (access && result.diagnostics.latest_run_id && !access.readableRuns.has(result.diagnostics.latest_run_id)) {
          return reply.send({ ...result, latest_run_tool_snapshot: null, content_restricted: true })
        }
        return reply.send(result)
      } catch (error) {
        return reply.status(400).send({
          error: error instanceof Error ? error.message : 'Failed to load runtime tool registry',
        })
      }
    }
  )

  fastify.get(
    '/api/system/agent-runtime/capabilities',
    {
      preHandler: [requireAuth, requireWorkspaceRuntimeDiagnostics],
      schema: systemRouteSchema('Get effective capabilities for one agent session'),
    },
    async (request, reply) => {
      try {
        const tenantId = request.tenantId || request.user?.tenant_id
        const { sessionId } = sessionParamsSchema.parse(request.query || {})
        if (!tenantId) {
          return reply.status(401).send({ error: 'Unauthorized' })
        }
        const result = await agentSessionService.getCapabilities(tenantId, sessionId)
        if (!result) {
          return reply.status(404).send({ error: 'Session not found' })
        }
        return reply.send(result)
      } catch (error) {
        return reply.status(400).send({
          error: error instanceof Error ? error.message : 'Failed to load runtime capabilities',
        })
      }
    }
  )

  fastify.post(
    '/api/system/agent-runtime/process/:sessionId',
    {
      preHandler: [requireAuth, requireWorkspaceRuntimeProcess],
      schema: systemRouteSchema('Manually process one agent session now'),
    },
    async (request, reply) => {
      try {
        const tenantId = request.tenantId || request.user?.tenant_id
        const { sessionId } = sessionParamsSchema.parse(request.params)
        if (!tenantId) {
          return reply.status(401).send({ error: 'Unauthorized' })
        }
        const result = await processAgentSessionNow(sessionId, tenantId)
        const access = await diagnosticAccess(request, tenantId, sessionId)
        if (access && !access.wholeSession && result) {
          return reply.send({ content_restricted: true, result: diagnosticFields(result,
            ['status', 'session_id', 'run_id', 'decision_state', 'stop_reason', 'model_id', 'duration_ms']) })
        }
        return reply.send({ result })
      } catch (error) {
        if (error instanceof OperationError) {
          return reply.status(error.statusCode).send({
            error: error.message,
            code: error.code,
          })
        }
        return reply.status(400).send({
          error: error instanceof Error ? error.message : 'Failed to process runtime session',
        })
      }
    }
  )
}
