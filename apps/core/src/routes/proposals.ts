/**
 * Proposal Routes
 *
 * REST API endpoints for AI-generated proposal management.
 */

import { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { buildProposalReviewPredictionCapture, proposalService } from '../services/ProposalService'
import { enqueueProposalReviewPrediction } from '../queues'
import {
  proposalGovernanceService,
  PROPOSAL_FEATURE_KEYS,
} from '../services/ProposalGovernanceService'
import { requireAuth } from '../middleware/auth'
import { OperationError } from '../utils/errors'
import { getRequestActorContext } from '../middleware/request-context'
import { coreEngine, type CoreEngineResult } from '../coreengine'
import { registerContactWireAliases } from './contactWireAliases'

const PROPOSAL_STATUSES = [
  'draft',
  'proposed',
  'accepted',
  'rejected',
  'executed',
  'cancelled',
] as const

// Custom UUID validator
const relaxedUuid = (message: string = 'Invalid ID format') =>
  z
    .string()
    .regex(/^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/, message)

// Validation schemas
const createProposalSchema = z
  .object({
    interaction_id: relaxedUuid('Invalid interaction ID format').optional().nullable(),
    agent_id: relaxedUuid('Invalid agent ID format'),
    contact_id: relaxedUuid('Invalid person ID format').optional().nullable(),
    project_id: relaxedUuid('Invalid project ID format').optional().nullable(),
    company_id: relaxedUuid('Invalid company ID format').optional().nullable(),
    hat_id: relaxedUuid('Invalid hat ID format').optional().nullable(),
    type: z.string().min(1, 'Type is required'),
    status: z.enum(PROPOSAL_STATUSES).optional(),
    title: z.string().min(1).optional().nullable(),
    summary: z.string().optional().nullable(),
    original_text: z.string().min(1, 'Original text is required'),
    actions: z.array(z.any()).optional(),
    plan: z.record(z.string(), z.any()).optional(),
    source_automation_run_id: relaxedUuid('Invalid automation run ID').optional().nullable(),
    auto_execute: z.boolean().optional(),
    tenant_id: relaxedUuid('Invalid tenant ID format').optional(),
    source_feature: z.enum(PROPOSAL_FEATURE_KEYS).optional().nullable(),
    source_route: z.string().min(1).optional().nullable(),
    source_entity_type: z.string().min(1).optional().nullable(),
    source_entity_id: z.string().min(1).optional().nullable(),
    performance_metrics: z.record(z.string(), z.any()).optional(),
  })
  .refine((data) => Boolean(data.interaction_id || data.company_id), {
    message: 'An interaction or company is required',
    path: ['interaction_id'],
  })

const updateProposalSchema = z.object({
  title: z.string().min(1).optional(),
  summary: z.string().nullable().optional(),
  final_text: z.string().optional(),
  was_edited: z.boolean().optional(),
  feedback_notes: z.string().nullable().optional(),
  status: z.enum(PROPOSAL_STATUSES).optional(),
  hat_id: relaxedUuid('Invalid hat ID format').optional(),
  actions: z.array(z.any()).optional(),
  plan: z.record(z.string(), z.any()).optional(),
  auto_execute: z.boolean().optional(),
})

const paramsSchema = z.object({
  id: relaxedUuid('Invalid proposal ID format'),
})

const listQuerySchema = z.object({
  tenant_id: relaxedUuid('Invalid tenant ID format').optional(),
  contact_id: relaxedUuid('Invalid person ID format').optional(),
  project_id: relaxedUuid('Invalid project ID format').optional(),
  hat_id: relaxedUuid('Invalid hat ID format').optional(),
  status: z.enum(PROPOSAL_STATUSES).optional(),
  type: z.string().optional(),
  agent_id: relaxedUuid('Invalid agent ID format').optional(),
  q: z.string().optional(),
  from: z.string().datetime().optional(),
  to: z.string().datetime().optional(),
  cursor: z.string().optional(),
  company_id: relaxedUuid('Invalid company ID format').optional(),
  page: z.coerce.number().int().positive().optional(),
  page_size: z.coerce.number().int().min(1).max(100).optional(),
})

const reasonSchema = z.object({ reason: z.string().optional() })
const feedbackSchema = z.object({ feedback: z.string().min(1, 'Feedback is required') })

function getProposalActionExecutionFailure(result: CoreEngineResult): {
  statusCode: number
  body: {
    error: { message: string; code: string }
    trace_id: string
    core: {
      status: CoreEngineResult['status']
      gate: CoreEngineResult['gate']
      policy_reason: string | null
      execution_status: CoreEngineResult['execution']['status']
      mutation_count: number
    }
  }
} | null {
  if (
    result.status === 'success' &&
    result.execution.status === 'executed' &&
    result.execution.mutation_count > 0
  ) {
    return null
  }

  const firstError = result.errors[0]
  const needsInput = result.status === 'needs_input' || result.execution.status === 'noop'
  const queued = result.status === 'queued' || result.execution.status === 'queued'
  const code =
    firstError?.code ||
    (needsInput
      ? 'PROPOSAL_ACTION_CONFIRMATION_REQUIRED'
      : queued
        ? 'PROPOSAL_ACTION_QUEUED'
        : 'PROPOSAL_ACTION_NOT_EXECUTED')
  const message = firstError?.message || result.assistant_text || 'Proposal action did not execute.'
  const statusCode = result.status === 'denied' ? 403 : needsInput || queued ? 409 : 400
  const policyReason =
    result.plan &&
    typeof result.plan === 'object' &&
    'policy_reason' in result.plan &&
    typeof result.plan.policy_reason === 'string'
      ? result.plan.policy_reason
      : null

  return {
    statusCode,
    body: {
      error: { message, code },
      trace_id: result.trace_id,
      core: {
        status: result.status,
        gate: result.gate,
        policy_reason: policyReason,
        execution_status: result.execution.status,
        mutation_count: result.execution.mutation_count,
      },
    },
  }
}

function proposalStateMismatch(input: {
  expectedStatuses: Array<'accepted' | 'rejected' | 'executed' | 'cancelled'>
  actualStatus: string
  traceId: string
}) {
  const expectedStatus = input.expectedStatuses.join(' or ')
  return {
    error: {
      message: `Proposal action completed without reaching ${expectedStatus}.`,
      code: 'PROPOSAL_STATE_MISMATCH',
    },
    trace_id: input.traceId,
    expected_statuses: input.expectedStatuses,
    actual_status: input.actualStatus,
  }
}

export async function proposalRoutes(fastify: FastifyInstance) {
  registerContactWireAliases(fastify, { requests: false })
  const extractProposalId = (
    result: CoreEngineResult,
    actionType?:
      | 'proposal.created'
      | 'proposal.accepted'
      | 'proposal.rejected'
      | 'proposal.executed'
  ): string | null => {
    const fromLinks = result.links.find((link) => link.type === 'proposal')?.id
    if (fromLinks) {
      return fromLinks
    }

    const fromActions = result.system_actions.find((action) => {
      if (action.entity_type !== 'proposal') {
        return false
      }
      if (!actionType) {
        return true
      }
      return action.type === actionType
    })

    return fromActions?.entity_id || null
  }

  // List all proposals
  fastify.get(
    '/',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['proposals'],
        description: 'List all proposals with optional filters',
      },
    },
    async (request, reply) => {
      const query = listQuerySchema.parse(request.query)
      const tenantId = request.tenantId

      if (!tenantId) {
        return reply.status(400).send({
          error: 'tenant_id is required (either from query string or auth token)',
        })
      }

      if (query.company_id) {
        const unsupportedFilter = [
          query.contact_id,
          query.project_id,
          query.hat_id,
          query.status,
          query.type,
          query.agent_id,
          query.q,
          query.from,
          query.to,
          query.cursor,
        ].some((value) => value !== undefined)
        if (unsupportedFilter) {
          return reply.status(400).send({
            error: {
              message: 'Company proposal pages do not support additional proposal filters',
              code: 'UNSUPPORTED_FILTER_COMBINATION',
            },
          })
        }
        return proposalService.listCompanyPage({
          tenantId,
          userId: request.user?.id,
          companyId: query.company_id,
          page: query.page,
          pageSize: query.page_size,
        })
      }

      if (query.page !== undefined || query.page_size !== undefined) {
        return reply.status(400).send({
          error: {
            message: 'Proposal page parameters require a company filter',
            code: 'COMPANY_FILTER_REQUIRED',
          },
        })
      }

      const proposals = await proposalService.list({
        tenantId,
        userId: request.user?.id,
        contactId: query.contact_id,
        projectId: query.project_id,
        hatId: query.hat_id,
        status: query.status,
        type: query.type,
        agentId: query.agent_id,
        q: query.q,
        from: query.from ? new Date(query.from) : undefined,
        to: query.to ? new Date(query.to) : undefined,
        cursor: query.cursor,
      })

      return proposals
    }
  )

  // Get proposal by ID
  fastify.get(
    '/:id',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['proposals'],
        description: 'Get proposal by ID',
      },
    },
    async (request, reply) => {
      const { id } = paramsSchema.parse(request.params)
      const tenantId = request.tenantId
      if (!tenantId) {
        return reply.status(401).send({
          error: {
            message: 'Unauthorized',
            code: 'UNAUTHORIZED',
          },
        })
      }
      const proposal = await proposalService.getByIdForTenant(id, tenantId, request.user?.id)

      if (!proposal) {
        return reply.status(404).send({
          error: {
            message: 'Proposal not found',
            code: 'NOT_FOUND',
          },
        })
      }

      const userId = request.user?.id
      if (userId && proposal.status === 'proposed') {
        try {
          const snapshot = await proposalService.getReviewSnapshotForTenant(id, tenantId, userId)
          if (snapshot?.proposal.status === 'proposed') {
            const capture = buildProposalReviewPredictionCapture({
              tenantId,
              userId,
              proposal: snapshot.proposal,
              revisionToken: snapshot.revisionToken,
            })
            await enqueueProposalReviewPrediction({
              tenantId: capture.tenantId,
              userId: capture.userId,
              proposalId: capture.proposalId,
              expectedRevision: capture.expectedRevision,
              expectedSourceHash: capture.expectedSourceHash,
            })
          }
        } catch (error) {
          // Proposal reading and choice stay available when an optional prediction cannot queue.
          console.warn('proposal_review_prediction_enqueue_degraded', {
            marker: 'proposal_review_prediction_enqueue_degraded',
            proposalId: id,
            tenantId,
            error: error instanceof Error ? error.message : String(error),
          })
        }
      }

      return proposal
    }
  )

  // Create proposal
  fastify.post(
    '/',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['proposals'],
        description: 'Create a new proposal',
      },
    },
    async (request, reply) => {
      const data = createProposalSchema.parse(request.body)
      const userId = request.user?.id
      const tenantId = request.tenantId
      if (!tenantId || !userId) {
        return reply.status(401).send({
          error: {
            message: 'Unauthorized',
            code: 'UNAUTHORIZED',
          },
        })
      }

      try {
        const actorContext = getRequestActorContext(request, 'api')

        await proposalGovernanceService.assertCanCreate({
          tenantId,
          userId,
          agentId: data.agent_id,
          proposalType: data.type,
          contactId: data.contact_id,
          projectId: data.project_id,
          sourceFeature: data.source_feature,
          sourceRoute: data.source_route,
          sourceEntityType: data.source_entity_type,
          sourceEntityId: data.source_entity_id,
        })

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
              intent: 'proposals.create',
              payload: {
                interaction_id: data.interaction_id,
                agent_id: data.agent_id,
                contact_id: data.contact_id ?? null,
                project_id: data.project_id ?? null,
                company_id: data.company_id ?? null,
                hat_id: data.hat_id ?? null,
                type: data.type,
                title: data.title ?? null,
                summary: data.summary ?? null,
                original_text: data.original_text,
                actions: data.actions,
                plan: data.plan,
                source_feature: data.source_feature,
                source_route: data.source_route,
                source_entity_type: data.source_entity_type,
                source_entity_id: data.source_entity_id,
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
              message: result.errors[0]?.message || 'Failed to create proposal',
              code: result.errors[0]?.code || 'CREATE_ERROR',
            },
            trace_id: result.trace_id,
          })
        }

        const proposalId = extractProposalId(result, 'proposal.created')
        if (!proposalId) {
          return reply.status(500).send({
            error: {
              message: 'Proposal creation completed but result did not include proposal id',
              code: 'MISSING_ENTITY_ID',
            },
            trace_id: result.trace_id,
          })
        }

        const proposal = await proposalService.getByIdForTenant(proposalId, tenantId, userId)
        if (!proposal) {
          return reply.status(404).send({
            error: {
              message: 'Created proposal not found',
              code: 'NOT_FOUND',
            },
            trace_id: result.trace_id,
          })
        }

        return reply.status(201).send(proposal)
      } catch (error: any) {
        if (error instanceof OperationError) {
          return reply.status(error.statusCode).send({
            error: {
              message: error.message,
              code: error.code,
            },
          })
        }

        return reply.status(400).send({
          error: {
            message: error.message || 'Failed to create proposal',
            code: 'CREATE_ERROR',
          },
        })
      }
    }
  )

  // Update proposal
  fastify.patch(
    '/:id',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['proposals'],
        description: 'Update proposal',
      },
    },
    async (request, reply) => {
      const { id } = paramsSchema.parse(request.params)
      const data = updateProposalSchema.parse(request.body)
      const userId = request.user?.id
      const tenantId = request.tenantId

      if (!tenantId) {
        return reply
          .status(400)
          .send({ error: { message: 'tenant_id is required', code: 'MISSING_TENANT' } })
      }
      if (!userId) {
        return reply.status(401).send({ error: { message: 'Unauthorized', code: 'UNAUTHORIZED' } })
      }

      try {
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
              intent: 'proposals.update',
              payload: {
                proposal_id: id,
                title: data.title,
                summary: data.summary,
                final_text: data.final_text,
                was_edited: data.was_edited,
                feedback_notes: data.feedback_notes,
                status: data.status,
                hat_id: data.hat_id,
                actions: data.actions,
                plan: data.plan,
                auto_execute: data.auto_execute,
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
              message: result.errors[0]?.message || 'Failed to update proposal',
              code: result.errors[0]?.code || 'UPDATE_ERROR',
            },
            trace_id: result.trace_id,
          })
        }

        const proposal = await proposalService.getByIdForTenant(id, tenantId, request.user?.id)
        if (!proposal) {
          return reply.status(404).send({
            error: {
              message: 'Proposal not found',
              code: 'NOT_FOUND',
            },
          })
        }
        return proposal
      } catch (error: any) {
        if (error instanceof OperationError) {
          return reply.status(error.statusCode).send({
            error: {
              message: error.message,
              code: error.code,
            },
          })
        }

        return reply.status(400).send({
          error: {
            message: error.message || 'Failed to update proposal',
            code: 'UPDATE_ERROR',
          },
        })
      }
    }
  )

  // Accept proposal
  fastify.post(
    '/:id/accept',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['proposals'],
        description: 'Accept a proposal',
      },
    },
    async (request, reply) => {
      const { id } = paramsSchema.parse(request.params)
      const userId = request.user?.id
      const tenantId = request.tenantId
      if (!tenantId) {
        return reply
          .status(400)
          .send({ error: { message: 'tenant_id is required', code: 'MISSING_TENANT' } })
      }
      if (!userId) {
        return reply.status(401).send({ error: { message: 'Unauthorized', code: 'UNAUTHORIZED' } })
      }

      try {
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
              intent: 'proposals.accept',
              payload: {
                proposal_id: id,
              },
            },
          },
          {
            traceId: actorContext.traceId,
            authenticatedTenantId: request.tenantId,
            actorContext,
          }
        )

        const executionFailure = getProposalActionExecutionFailure(result)
        if (executionFailure) {
          return reply.status(executionFailure.statusCode).send(executionFailure.body)
        }

        const proposalId = extractProposalId(result, 'proposal.accepted') || id
        const proposal = await proposalService.getByIdForTenant(proposalId, tenantId, userId)
        if (!proposal) {
          return reply
            .status(404)
            .send({ error: { message: 'Proposal not found', code: 'NOT_FOUND' } })
        }
        if (proposal.status !== 'accepted' && proposal.status !== 'executed') {
          return reply.status(409).send(
            proposalStateMismatch({
              expectedStatuses: ['accepted', 'executed'],
              actualStatus: proposal.status,
              traceId: result.trace_id,
            })
          )
        }
        return proposal
      } catch (error: any) {
        if (error instanceof OperationError) {
          return reply.status(error.statusCode).send({
            error: { message: error.message, code: error.code },
          })
        }
        return reply.status(400).send({
          error: { message: error.message || 'Failed to accept proposal', code: 'ACCEPT_ERROR' },
        })
      }
    }
  )

  // Reject proposal
  fastify.post(
    '/:id/reject',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['proposals'],
        description: 'Reject a proposal',
      },
    },
    async (request, reply) => {
      const { id } = paramsSchema.parse(request.params)
      const { reason } = reasonSchema.parse(request.body || {})
      const userId = request.user?.id
      const tenantId = request.tenantId
      if (!tenantId) {
        return reply
          .status(400)
          .send({ error: { message: 'tenant_id is required', code: 'MISSING_TENANT' } })
      }
      if (!userId) {
        return reply.status(401).send({ error: { message: 'Unauthorized', code: 'UNAUTHORIZED' } })
      }

      try {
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
              intent: 'proposals.reject',
              payload: {
                proposal_id: id,
                reason: reason ?? null,
              },
            },
          },
          {
            traceId: actorContext.traceId,
            authenticatedTenantId: request.tenantId,
            actorContext,
          }
        )

        const executionFailure = getProposalActionExecutionFailure(result)
        if (executionFailure) {
          return reply.status(executionFailure.statusCode).send(executionFailure.body)
        }

        const proposalId = extractProposalId(result, 'proposal.rejected') || id
        const proposal = await proposalService.getByIdForTenant(proposalId, tenantId, userId)
        if (!proposal) {
          return reply
            .status(404)
            .send({ error: { message: 'Proposal not found', code: 'NOT_FOUND' } })
        }
        if (proposal.status !== 'rejected') {
          return reply.status(409).send(
            proposalStateMismatch({
              expectedStatuses: ['rejected'],
              actualStatus: proposal.status,
              traceId: result.trace_id,
            })
          )
        }
        return proposal
      } catch (error: any) {
        if (error instanceof OperationError) {
          return reply.status(error.statusCode).send({
            error: { message: error.message, code: error.code },
          })
        }
        return reply.status(400).send({
          error: { message: error.message || 'Failed to reject proposal', code: 'REJECT_ERROR' },
        })
      }
    }
  )

  // Cancel proposal
  fastify.post(
    '/:id/cancel',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['proposals'],
        description: 'Cancel a proposal',
      },
    },
    async (request, reply) => {
      const { id } = paramsSchema.parse(request.params)
      const { reason } = reasonSchema.parse(request.body || {})
      const userId = request.user?.id
      const tenantId = request.tenantId
      if (!tenantId) {
        return reply
          .status(400)
          .send({ error: { message: 'tenant_id is required', code: 'MISSING_TENANT' } })
      }
      if (!userId) {
        return reply.status(401).send({ error: { message: 'Unauthorized', code: 'UNAUTHORIZED' } })
      }

      try {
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
              intent: 'proposals.cancel',
              payload: {
                proposal_id: id,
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
        const executionFailure = getProposalActionExecutionFailure(result)
        if (executionFailure) {
          return reply.status(executionFailure.statusCode).send(executionFailure.body)
        }

        const proposal = await proposalService.getByIdForTenant(id, tenantId, request.user?.id)
        if (!proposal) {
          return reply
            .status(404)
            .send({ error: { message: 'Proposal not found', code: 'NOT_FOUND' } })
        }
        if (proposal.status !== 'cancelled') {
          return reply.status(409).send(
            proposalStateMismatch({
              expectedStatuses: ['cancelled'],
              actualStatus: proposal.status,
              traceId: result.trace_id,
            })
          )
        }
        return proposal
      } catch (error: any) {
        if (error instanceof OperationError) {
          return reply.status(error.statusCode).send({
            error: { message: error.message, code: error.code },
          })
        }
        return reply.status(400).send({
          error: { message: error.message || 'Failed to cancel proposal', code: 'CANCEL_ERROR' },
        })
      }
    }
  )

  // Execute proposal
  fastify.post(
    '/:id/execute',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['proposals'],
        description: 'Execute a proposal',
      },
    },
    async (request, reply) => {
      const { id } = paramsSchema.parse(request.params)
      const userId = request.user?.id
      const tenantId = request.tenantId
      if (!tenantId) {
        return reply
          .status(400)
          .send({ error: { message: 'tenant_id is required', code: 'MISSING_TENANT' } })
      }
      if (!userId) {
        return reply.status(401).send({ error: { message: 'Unauthorized', code: 'UNAUTHORIZED' } })
      }

      try {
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
              intent: 'proposals.execute',
              payload: {
                proposal_id: id,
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
              message: result.errors[0]?.message || 'Failed to execute proposal',
              code: result.errors[0]?.code || 'EXECUTE_ERROR',
            },
            trace_id: result.trace_id,
          })
        }

        const proposalId = extractProposalId(result, 'proposal.executed') || id
        const proposal = await proposalService.getByIdForTenant(proposalId, tenantId, userId)
        if (!proposal) {
          return reply
            .status(404)
            .send({ error: { message: 'Proposal not found', code: 'NOT_FOUND' } })
        }
        return proposal
      } catch (error: any) {
        if (error instanceof OperationError) {
          return reply.status(error.statusCode).send({
            error: { message: error.message, code: error.code },
          })
        }
        return reply.status(400).send({
          error: { message: error.message || 'Failed to execute proposal', code: 'EXECUTE_ERROR' },
        })
      }
    }
  )

  // Backward-compatible alias: request-revision -> reject
  fastify.post(
    '/:id/request-revision',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['proposals'],
        description: 'Deprecated alias for reject',
      },
    },
    async (request, reply) => {
      const { id } = paramsSchema.parse(request.params)
      const { feedback } = feedbackSchema.parse(request.body)
      try {
        const actorContext = getRequestActorContext(request, 'api')
        const tenantId = request.tenantId
        const userId = request.user?.id
        if (!tenantId) {
          return reply
            .status(400)
            .send({ error: { message: 'tenant_id is required', code: 'MISSING_TENANT' } })
        }
        if (!userId) {
          return reply
            .status(401)
            .send({ error: { message: 'Unauthorized', code: 'UNAUTHORIZED' } })
        }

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
              intent: 'proposals.reject',
              payload: {
                proposal_id: id,
                reason: feedback,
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
              message: result.errors[0]?.message || 'Failed to request revision',
              code: result.errors[0]?.code || 'REVISION_ERROR',
            },
            trace_id: result.trace_id,
          })
        }

        const proposal = await proposalService.getByIdForTenant(id, tenantId, request.user?.id)
        if (!proposal) {
          return reply
            .status(404)
            .send({ error: { message: 'Proposal not found', code: 'NOT_FOUND' } })
        }
        return proposal
      } catch (error: any) {
        if (error instanceof OperationError) {
          return reply.status(error.statusCode).send({
            error: { message: error.message, code: error.code },
          })
        }
        return reply.status(400).send({
          error: {
            message: error.message || 'Failed to request revision',
            code: 'REVISION_ERROR',
          },
        })
      }
    }
  )

  // Backward-compatible alias: send -> execute
  fastify.post(
    '/:id/send',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['proposals'],
        description: 'Deprecated alias for execute',
      },
    },
    async (request, reply) => {
      const { id } = paramsSchema.parse(request.params)

      try {
        const actorContext = getRequestActorContext(request, 'api')
        const tenantId = request.tenantId
        const userId = request.user?.id
        if (!tenantId) {
          return reply
            .status(400)
            .send({ error: { message: 'tenant_id is required', code: 'MISSING_TENANT' } })
        }
        if (!userId) {
          return reply
            .status(401)
            .send({ error: { message: 'Unauthorized', code: 'UNAUTHORIZED' } })
        }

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
              intent: 'proposals.execute',
              payload: {
                proposal_id: id,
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
              message: result.errors[0]?.message || 'Failed to send proposal',
              code: result.errors[0]?.code || 'SEND_ERROR',
            },
            trace_id: result.trace_id,
          })
        }

        const proposal = await proposalService.getByIdForTenant(id, tenantId, request.user?.id)
        if (!proposal) {
          return reply
            .status(404)
            .send({ error: { message: 'Proposal not found', code: 'NOT_FOUND' } })
        }
        return proposal
      } catch (error: any) {
        if (error instanceof OperationError) {
          return reply.status(error.statusCode).send({
            error: { message: error.message, code: error.code },
          })
        }
        return reply.status(400).send({
          error: {
            message: error.message || 'Failed to send proposal',
            code: 'SEND_ERROR',
          },
        })
      }
    }
  )

  // Add feedback
  fastify.post(
    '/:id/feedback',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['proposals'],
        description: 'Add feedback to a proposal',
      },
    },
    async (request, reply) => {
      const { id } = paramsSchema.parse(request.params)
      const { feedback } = feedbackSchema.parse(request.body)

      try {
        const tenantId = request.tenantId
        const userId = request.user?.id
        if (!tenantId) {
          return reply
            .status(400)
            .send({ error: { message: 'tenant_id is required', code: 'MISSING_TENANT' } })
        }
        if (!userId) {
          return reply
            .status(401)
            .send({ error: { message: 'Unauthorized', code: 'UNAUTHORIZED' } })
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
              intent: 'proposals.feedback',
              payload: {
                proposal_id: id,
                feedback,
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
              message: result.errors[0]?.message || 'Failed to add feedback',
              code: result.errors[0]?.code || 'FEEDBACK_ERROR',
            },
            trace_id: result.trace_id,
          })
        }

        const proposal = await proposalService.getByIdForTenant(id, tenantId, request.user?.id)
        if (!proposal) {
          return reply.status(404).send({
            error: {
              message: 'Proposal not found',
              code: 'NOT_FOUND',
            },
          })
        }
        return proposal
      } catch (error: any) {
        if (error instanceof OperationError) {
          return reply.status(error.statusCode).send({
            error: { message: error.message, code: error.code },
          })
        }
        return reply.status(400).send({
          error: {
            message: error.message || 'Failed to add feedback',
            code: 'FEEDBACK_ERROR',
          },
        })
      }
    }
  )

  // Delete proposal
  fastify.delete(
    '/:id',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['proposals'],
        description: 'Delete a proposal',
      },
    },
    async (request, reply) => {
      const { id } = paramsSchema.parse(request.params)
      const tenantId = request.tenantId
      const userId = request.user?.id
      if (!tenantId) {
        return reply
          .status(400)
          .send({ error: { message: 'tenant_id is required', code: 'MISSING_TENANT' } })
      }
      if (!userId) {
        return reply.status(401).send({ error: { message: 'Unauthorized', code: 'UNAUTHORIZED' } })
      }

      try {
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
              intent: 'proposals.delete',
              payload: {
                proposal_id: id,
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
              message: result.errors[0]?.message || 'Failed to delete proposal',
              code: result.errors[0]?.code || 'DELETE_ERROR',
            },
            trace_id: result.trace_id,
          })
        }
        return reply.status(204).send()
      } catch (error: any) {
        return reply.status(400).send({
          error: {
            message: error.message || 'Failed to delete proposal',
            code: 'DELETE_ERROR',
          },
        })
      }
    }
  )
}
