/**
 * Work Item Routes
 *
 * REST API endpoints for AI agent work item management.
 * Links all agent actions to trackable work items to prevent runaway agents.
 *
 * Reference: docs/milestones/18-ai-employees.md
 */

import { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { workItemService } from '../services/WorkItemService'
import { approvalService } from '../services/ApprovalService'
import { requireAuth } from '../middleware/auth'
import { OperationError } from '../utils/errors'
import { getRequestActorContext } from '../middleware/request-context'
import { coreEngine, type CoreEngineResult } from '../coreengine'

// Custom UUID validator
const relaxedUuid = (message: string = 'Invalid ID format') =>
  z
    .string()
    .regex(/^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/, message)

// Validation schemas
const createWorkItemSchema = z.object({
  project_id: relaxedUuid('Invalid project ID format'),
  assigned_agent_id: relaxedUuid('Invalid agent ID format'),
  source_thread_id: relaxedUuid('Invalid thread ID format').optional(),
  required_skills: z.array(z.string()).optional(),
  required_tools: z.array(z.string()).optional(),
})

const startWorkItemSchema = z.object({
  work_item_id: relaxedUuid('Invalid work item ID format'),
})

const blockWorkItemSchema = z.object({
  work_item_id: relaxedUuid('Invalid work item ID format'),
  reason: z.string().min(1, 'Reason is required'),
})

const completeWorkItemSchema = z.object({
  work_item_id: relaxedUuid('Invalid work item ID format'),
  final_post_id: relaxedUuid('Invalid post ID format'),
})

const createApprovalRequestSchema = z.object({
  work_item_id: relaxedUuid('Invalid work item ID format'),
  requested_by_agent_id: relaxedUuid('Invalid agent ID format'),
  reason: z.string().min(1, 'Reason is required'),
})

const approveRequestSchema = z.object({
  approver_id: relaxedUuid('Invalid approver ID format'),
})

const rejectRequestSchema = z.object({
  approver_id: relaxedUuid('Invalid approver ID format'),
  reason: z.string().min(1, 'Reason is required'),
})

const paramsSchema = z.object({
  id: relaxedUuid('Invalid work item ID format'),
})

const listQuerySchema = z.object({
  agent_id: z.string().uuid().optional(),
  project_id: z.string().uuid().optional(),
  status: z.enum(['open', 'in_progress', 'blocked', 'done']).optional(),
})

export async function workItemRoutes(fastify: FastifyInstance) {
  const extractEntityId = (result: CoreEngineResult, entityType: string): string | null => {
    return (
      result.links.find((link) => link.type === entityType)?.id ||
      result.system_actions.find((action) => action.entity_type === entityType)?.entity_id ||
      null
    )
  }

  // List all work items
  fastify.get(
    '/',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['work-items'],
        description: 'List all work items with optional filters',
        querystring: {
          type: 'object',
          properties: {
            agent_id: { type: 'string', format: 'uuid' },
            project_id: { type: 'string', format: 'uuid' },
            status: { type: 'string', enum: ['open', 'in_progress', 'blocked', 'done'] },
          },
        },
      },
    },
    async (request, reply) => {
      const query = listQuerySchema.parse(request.query)

      // Get work items - for now we'll use the service methods available
      // If agent_id is specified, get active items for that agent
      if (query.agent_id) {
        const items = await workItemService.getActiveForAgent(query.agent_id)
        // Filter by status if specified
        const filtered = query.status ? items.filter((item) => item.status === query.status) : items
        return filtered
      }

      // Otherwise return empty array (would need a listAll method in service)
      return []
    }
  )

  // Get work item by ID
  fastify.get(
    '/:id',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['work-items'],
        description: 'Get work item by ID',
        params: {
          type: 'object',
          properties: {
            id: { type: 'string', format: 'uuid' },
          },
          required: ['id'],
        },
      },
    },
    async (request, reply) => {
      const { id } = paramsSchema.parse(request.params)
      const item = await workItemService.getById(id)

      if (!item) {
        return reply.status(404).send({
          error: {
            message: 'Work item not found',
            code: 'NOT_FOUND',
          },
        })
      }

      return item
    }
  )

  // Create work item
  fastify.post(
    '/',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['work-items'],
        description: 'Create a new work item',
        body: {
          type: 'object',
          required: ['project_id', 'assigned_agent_id'],
          properties: {
            project_id: { type: 'string', format: 'uuid' },
            assigned_agent_id: { type: 'string', format: 'uuid' },
            source_thread_id: { type: 'string', format: 'uuid' },
            required_skills: { type: 'array', items: { type: 'string' } },
            required_tools: { type: 'array', items: { type: 'string' } },
          },
        },
      },
    },
    async (request, reply) => {
      const data = createWorkItemSchema.parse(request.body)
      const tenantId = request.tenantId
      const userId = request.user?.id
      if (!tenantId) {
        return reply.status(400).send({ error: 'tenant_id is required' })
      }
      if (!userId) {
        return reply.status(401).send({ error: 'Unauthorized' })
      }

      const actorContext = getRequestActorContext(request, 'api')
      const result = await coreEngine.execute(
        {
          source: 'ui',
          lane: 'execution',
          tenant_id: tenantId,
          actor: {
            type: 'user',
            id: userId,
          },
          raw_intent: {
            intent: 'work_items.create',
            payload: {
              project_id: data.project_id,
              assigned_agent_id: data.assigned_agent_id,
              source_thread_id: data.source_thread_id,
              required_skills: data.required_skills || [],
              required_tools: data.required_tools || [],
            },
          },
        },
        {
          traceId: actorContext.traceId,
          authenticatedTenantId: request.tenantId,
          actorContext,
        }
      )

      if (result.execution.status === 'error') {
        return reply.status(400).send({
          error: {
            message: result.errors[0]?.message || 'Failed to create work item',
            code: result.errors[0]?.code || 'CREATE_ERROR',
          },
          trace_id: result.trace_id,
        })
      }

      const id = extractEntityId(result, 'work_item')
      const item = id ? await workItemService.getById(id) : null
      return reply.status(201).send(item)
    }
  )

  // Start work item
  fastify.post(
    '/:id/start',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['work-items'],
        description: 'Mark work item as in progress',
        params: {
          type: 'object',
          properties: {
            id: { type: 'string', format: 'uuid' },
          },
          required: ['id'],
        },
      },
    },
    async (request, reply) => {
      const { id } = paramsSchema.parse(request.params)
      const tenantId = request.tenantId
      const userId = request.user?.id
      if (!tenantId) {
        return reply.status(400).send({ error: 'tenant_id is required' })
      }
      if (!userId) {
        return reply.status(401).send({ error: 'Unauthorized' })
      }
      const actorContext = getRequestActorContext(request, 'api')
      const result = await coreEngine.execute(
        {
          source: 'ui',
          lane: 'execution',
          tenant_id: tenantId,
          actor: {
            type: 'user',
            id: userId,
          },
          raw_intent: {
            intent: 'work_items.start',
            payload: { work_item_id: id },
          },
        },
        {
          traceId: actorContext.traceId,
          authenticatedTenantId: request.tenantId,
          actorContext,
        }
      )
      if (result.execution.status === 'error') {
        return reply.status(400).send({
          error: {
            message: result.errors[0]?.message || 'Failed to start work item',
            code: result.errors[0]?.code || 'START_ERROR',
          },
          trace_id: result.trace_id,
        })
      }
      const item = await workItemService.getById(id)
      return item
    }
  )

  // Block work item
  fastify.post(
    '/:id/block',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['work-items'],
        description: 'Mark work item as blocked',
        params: {
          type: 'object',
          properties: {
            id: { type: 'string', format: 'uuid' },
          },
          required: ['id'],
        },
        body: {
          type: 'object',
          required: ['reason'],
          properties: {
            reason: { type: 'string' },
          },
        },
      },
    },
    async (request, reply) => {
      const { id } = paramsSchema.parse(request.params)
      const { reason } = z
        .object({
          reason: z.string().min(1, 'Reason is required'),
        })
        .parse(request.body)
      const tenantId = request.tenantId
      const userId = request.user?.id
      if (!tenantId) {
        return reply.status(400).send({ error: 'tenant_id is required' })
      }
      if (!userId) {
        return reply.status(401).send({ error: 'Unauthorized' })
      }
      const actorContext = getRequestActorContext(request, 'api')
      const result = await coreEngine.execute(
        {
          source: 'ui',
          lane: 'execution',
          tenant_id: tenantId,
          actor: {
            type: 'user',
            id: userId,
          },
          raw_intent: {
            intent: 'work_items.block',
            payload: { work_item_id: id, reason },
          },
        },
        {
          traceId: actorContext.traceId,
          authenticatedTenantId: request.tenantId,
          actorContext,
        }
      )
      if (result.execution.status === 'error') {
        return reply.status(400).send({
          error: {
            message: result.errors[0]?.message || 'Failed to block work item',
            code: result.errors[0]?.code || 'BLOCK_ERROR',
          },
          trace_id: result.trace_id,
        })
      }
      const item = await workItemService.getById(id)
      return item
    }
  )

  // Complete work item
  fastify.post(
    '/:id/complete',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['work-items'],
        description: 'Mark work item as complete',
        params: {
          type: 'object',
          properties: {
            id: { type: 'string', format: 'uuid' },
          },
          required: ['id'],
        },
        body: {
          type: 'object',
          required: ['final_post_id'],
          properties: {
            final_post_id: { type: 'string', format: 'uuid' },
          },
        },
      },
    },
    async (request, reply) => {
      const { id } = paramsSchema.parse(request.params)
      const { final_post_id } = z
        .object({
          final_post_id: z.string().uuid('Invalid post ID format'),
        })
        .parse(request.body)
      const tenantId = request.tenantId
      const userId = request.user?.id
      if (!tenantId) {
        return reply.status(400).send({ error: 'tenant_id is required' })
      }
      if (!userId) {
        return reply.status(401).send({ error: 'Unauthorized' })
      }
      const actorContext = getRequestActorContext(request, 'api')
      const result = await coreEngine.execute(
        {
          source: 'ui',
          lane: 'execution',
          tenant_id: tenantId,
          actor: {
            type: 'user',
            id: userId,
          },
          raw_intent: {
            intent: 'work_items.complete',
            payload: { work_item_id: id, final_post_id },
          },
        },
        {
          traceId: actorContext.traceId,
          authenticatedTenantId: request.tenantId,
          actorContext,
        }
      )
      if (result.execution.status === 'error') {
        return reply.status(400).send({
          error: {
            message: result.errors[0]?.message || 'Failed to complete work item',
            code: result.errors[0]?.code || 'COMPLETE_ERROR',
          },
          trace_id: result.trace_id,
        })
      }
      const item = await workItemService.getById(id)
      return item
    }
  )

  // Get active work items for an agent
  fastify.get(
    '/agent/:agentId/active',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['work-items'],
        description: 'Get active work items for an agent',
        params: {
          type: 'object',
          properties: {
            agentId: { type: 'string', format: 'uuid' },
          },
          required: ['agentId'],
        },
      },
    },
    async (request, reply) => {
      const { agentId } = z
        .object({
          agentId: z.string().uuid('Invalid agent ID format'),
        })
        .parse(request.params)
      const items = await workItemService.getActiveForAgent(agentId)
      return items
    }
  )

  // Check if agent can accept new work
  fastify.get(
    '/agent/:agentId/can-accept-work',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['work-items'],
        description: 'Check if agent can accept new work',
        params: {
          type: 'object',
          properties: {
            agentId: { type: 'string', format: 'uuid' },
          },
          required: ['agentId'],
        },
        querystring: {
          type: 'object',
          properties: {
            max_concurrent: { type: 'number', default: 5 },
          },
        },
      },
    },
    async (request, reply) => {
      const { agentId } = z
        .object({
          agentId: z.string().uuid('Invalid agent ID format'),
        })
        .parse(request.params)
      const { max_concurrent = 5 } = z
        .object({
          max_concurrent: z.number().optional(),
        })
        .parse(request.query)
      const canAccept = await workItemService.canAcceptNewWork(agentId, max_concurrent)
      return { canAccept, maxConcurrent: max_concurrent }
    }
  )

  // ============================================================
  // Approval Request Routes
  // ============================================================

  // Get pending approval requests
  fastify.get(
    '/approvals/pending',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['work-items'],
        description: 'Get pending approval requests',
        querystring: {
          type: 'object',
          properties: {
            approver_id: { type: 'string', format: 'uuid' },
          },
        },
      },
    },
    async (request, reply) => {
      const { approver_id } = z
        .object({
          approver_id: z.string().uuid().optional(),
        })
        .parse(request.query)

      if (!approver_id) {
        return reply.status(400).send({
          error: 'approver_id is required',
        })
      }

      const requests = await approvalService.getPendingForUser(approver_id)
      return requests
    }
  )

  // Get approval request by ID
  fastify.get(
    '/approvals/:approvalId',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['work-items'],
        description: 'Get approval request by ID',
        params: {
          type: 'object',
          properties: {
            approvalId: { type: 'string', format: 'uuid' },
          },
          required: ['approvalId'],
        },
      },
    },
    async (request, reply) => {
      const { approvalId } = z
        .object({
          approvalId: z.string().uuid('Invalid approval ID format'),
        })
        .parse(request.params)
      const approval = await approvalService.getById(approvalId)

      if (!approval) {
        return reply.status(404).send({
          error: {
            message: 'Approval request not found',
            code: 'NOT_FOUND',
          },
        })
      }

      return approval
    }
  )

  // Create approval request
  fastify.post(
    '/approvals',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['work-items'],
        description: 'Create a new approval request',
        body: {
          type: 'object',
          required: ['work_item_id', 'requested_by_agent_id', 'reason'],
          properties: {
            work_item_id: { type: 'string', format: 'uuid' },
            requested_by_agent_id: { type: 'string', format: 'uuid' },
            reason: { type: 'string' },
          },
        },
      },
    },
    async (request, reply) => {
      const data = createApprovalRequestSchema.parse(request.body)
      const tenantId = request.tenantId
      const userId = request.user?.id
      if (!tenantId) {
        return reply.status(400).send({ error: 'tenant_id is required' })
      }
      if (!userId) {
        return reply.status(401).send({ error: 'Unauthorized' })
      }
      const actorContext = getRequestActorContext(request, 'api')
      const result = await coreEngine.execute(
        {
          source: 'ui',
          lane: 'execution',
          tenant_id: tenantId,
          actor: {
            type: 'user',
            id: userId,
          },
          raw_intent: {
            intent: 'approvals.create',
            payload: {
              work_item_id: data.work_item_id,
              requested_by_agent_id: data.requested_by_agent_id,
              reason: data.reason,
            },
          },
        },
        {
          traceId: actorContext.traceId,
          authenticatedTenantId: request.tenantId,
          actorContext,
        }
      )
      if (result.execution.status === 'error') {
        return reply.status(400).send({
          error: {
            message: result.errors[0]?.message || 'Failed to create approval request',
            code: result.errors[0]?.code || 'CREATE_ERROR',
          },
          trace_id: result.trace_id,
        })
      }
      const approvalId = extractEntityId(result, 'approval_request')
      const approvalRequest = approvalId ? await approvalService.getById(approvalId) : null
      return reply.status(201).send(approvalRequest)
    }
  )

  // Approve request
  fastify.post(
    '/approvals/:approvalId/approve',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['work-items'],
        description: 'Approve an approval request',
        params: {
          type: 'object',
          properties: {
            approvalId: { type: 'string', format: 'uuid' },
          },
          required: ['approvalId'],
        },
        body: {
          type: 'object',
          required: ['approver_id'],
          properties: {
            approver_id: { type: 'string', format: 'uuid' },
          },
        },
      },
    },
    async (request, reply) => {
      const { approvalId } = z
        .object({
          approvalId: z.string().uuid('Invalid approval ID format'),
        })
        .parse(request.params)
      const { approver_id } = z
        .object({
          approver_id: z.string().uuid('Invalid approver ID format'),
        })
        .parse(request.body)

      try {
        const tenantId = request.tenantId
        const userId = request.user?.id
        if (!tenantId) {
          return reply.status(400).send({ error: 'tenant_id is required' })
        }
        if (!userId) {
          return reply.status(401).send({ error: 'Unauthorized' })
        }

        const actorContext = getRequestActorContext(request, 'api')
        const result = await coreEngine.execute(
          {
            source: 'ui',
            lane: 'execution',
            tenant_id: tenantId,
            actor: {
              type: 'user',
              id: userId,
            },
            raw_intent: {
              intent: 'approvals.approve',
              payload: {
                approval_id: approvalId,
                approver_id,
              },
            },
          },
          {
            traceId: actorContext.traceId,
            authenticatedTenantId: request.tenantId,
            actorContext,
          }
        )
        if (result.execution.status === 'error') {
          return reply.status(400).send({
            error: {
              message: result.errors[0]?.message || 'Failed to approve request',
              code: result.errors[0]?.code || 'APPROVAL_ERROR',
            },
            trace_id: result.trace_id,
          })
        }
        const updated = await approvalService.getById(approvalId)
        return updated
      } catch (error: any) {
        return reply.status(400).send({
          error: {
            message: error.message,
            code: 'APPROVAL_ERROR',
          },
        })
      }
    }
  )

  // Reject request
  fastify.post(
    '/approvals/:approvalId/reject',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['work-items'],
        description: 'Reject an approval request',
        params: {
          type: 'object',
          properties: {
            approvalId: { type: 'string', format: 'uuid' },
          },
          required: ['approvalId'],
        },
        body: {
          type: 'object',
          required: ['approver_id', 'reason'],
          properties: {
            approver_id: { type: 'string', format: 'uuid' },
            reason: { type: 'string' },
          },
        },
      },
    },
    async (request, reply) => {
      const { approvalId } = z
        .object({
          approvalId: z.string().uuid('Invalid approval ID format'),
        })
        .parse(request.params)
      const { approver_id, reason } = rejectRequestSchema.parse(request.body)

      try {
        const tenantId = request.tenantId
        const userId = request.user?.id
        if (!tenantId) {
          return reply.status(400).send({ error: 'tenant_id is required' })
        }
        if (!userId) {
          return reply.status(401).send({ error: 'Unauthorized' })
        }

        const actorContext = getRequestActorContext(request, 'api')
        const result = await coreEngine.execute(
          {
            source: 'ui',
            lane: 'execution',
            tenant_id: tenantId,
            actor: {
              type: 'user',
              id: userId,
            },
            raw_intent: {
              intent: 'approvals.reject',
              payload: {
                approval_id: approvalId,
                approver_id,
                reason,
              },
            },
          },
          {
            traceId: actorContext.traceId,
            authenticatedTenantId: request.tenantId,
            actorContext,
          }
        )
        if (result.execution.status === 'error') {
          return reply.status(400).send({
            error: {
              message: result.errors[0]?.message || 'Failed to reject request',
              code: result.errors[0]?.code || 'APPROVAL_ERROR',
            },
            trace_id: result.trace_id,
          })
        }
        const updated = await approvalService.getById(approvalId)
        return updated
      } catch (error: any) {
        return reply.status(400).send({
          error: {
            message: error.message,
            code: 'APPROVAL_ERROR',
          },
        })
      }
    }
  )
}
