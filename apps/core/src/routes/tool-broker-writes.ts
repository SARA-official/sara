import { canReadRunContent } from './run-diagnostics'
import { randomUUID } from 'node:crypto'
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { z } from 'zod'
import { env } from '../config/env'
import {
  coreEngine,
  type CoreEngineCommand,
  type CoreEngineRequestContext,
  type CoreEngineResult,
} from '../coreengine'
import { requireAuth } from '../middleware/auth'
import { ToolBrokerWriteProposalService } from '../toolbroker/writes/ToolBrokerWriteProposalService'
import { ToolBrokerWriteError } from '../toolbroker/writes/errors'

const proposalParamsSchema = z.object({ id: z.string().uuid() }).strict()
const emptyBodySchema = z.object({}).strict().default({})
const proposalHashSchema = z.string().regex(/^[a-f0-9]{64}$/)
const confirmBodySchema = z.object({ expected_proposal_hash: proposalHashSchema }).strict()
const executeBodySchema = z
  .object({
    expected_proposal_hash: proposalHashSchema,
    expected_command_id: z.string().uuid(),
  })
  .strict()

type PublicWriteBundle = Awaited<ReturnType<ToolBrokerWriteProposalService['get']>>

export interface ToolBrokerWriteProposalPort {
  get(tenantId: string, proposalId: string): Promise<PublicWriteBundle>
  confirm(input: {
    tenantId: string
    proposalId: string
    confirmedBy: { type: 'human'; id: string }
    expectedProposalHash: string
  }): Promise<PublicWriteBundle>
  cancel(input: {
    tenantId: string
    proposalId: string
    cancelledBy: { type: 'human'; id: string }
  }): Promise<PublicWriteBundle>
}

export interface ControlledWriteCoreEnginePort {
  execute(
    command: CoreEngineCommand,
    requestContext?: CoreEngineRequestContext
  ): Promise<CoreEngineResult>
}

export interface ToolBrokerWriteRoutesOptions {
  authPreHandler?: typeof requireAuth
  createProposalService?: () => ToolBrokerWriteProposalPort
  createCoreEngine?: () => ControlledWriteCoreEnginePort
  isEnabledForTenant?: (tenantId: string) => boolean
}

const terminalProposalStatuses = new Set([
  'succeeded',
  'failed',
  'ambiguous',
  'cancelled',
  'expired',
  'stale',
])

export function isToolBrokerControlledWriteApiEnabledForTenant(
  _tenantId: string,
  rollout: { enabled: boolean } = {
    enabled: env.TOOL_BROKER_CONTROLLED_WRITES_API_ENABLED,
  }
): boolean {
  return rollout.enabled
}

function isProposalAccessAllowed(request: FastifyRequest, bundle: PublicWriteBundle): boolean {
  const role = request.tenantRole ?? request.user?.tenant_role ?? request.user?.role ?? null
  if (request.isPlatformAdmin || request.user?.is_platform_admin || role === 'admin') return true
  return bundle.proposal.origin.requested_by_user_id === request.user?.id
}

function isProposalMutationAllowed(request: FastifyRequest, bundle: PublicWriteBundle): boolean {
  return bundle.proposal.origin.requested_by_user_id === request.user?.id
}

function safeProposalResponse(bundle: PublicWriteBundle) {
  const proposal = bundle.proposal
  return {
    status: 'ok',
    write_proposal: {
      schema: 'sara.chat.controlled-write-proposal.v1',
      id: proposal.id,
      status: proposal.status,
      risk: proposal.risk,
      capability: {
        id: proposal.capability.id,
        version: proposal.capability.version,
      },
      target: {
        provider_key: proposal.target.provider_key,
        resource_key: proposal.target.resource_key,
        action_key: proposal.target.action_key,
      },
      preview: proposal.preview,
      proposal_hash: proposal.proposal_hash,
      command_id: bundle.command_id,
      expires_at: proposal.expires_at,
      confirmed_at: proposal.confirmed_at,
      cancelled_at: proposal.cancelled_at,
      created_at: proposal.created_at,
      updated_at: proposal.updated_at,
    },
  }
}

function sendError(reply: FastifyReply, error: unknown) {
  if (error instanceof z.ZodError) {
    return reply.status(400).send({
      error: { code: 'INVALID_REQUEST', message: 'The controlled write request is invalid.' },
    })
  }
  if (error instanceof ToolBrokerWriteError) {
    const statusCode =
      error.code === 'WRITE_PROPOSAL_NOT_FOUND'
        ? 404
        : error.code === 'WRITE_EXECUTION_DISABLED'
          ? 404
          : error.code === 'WRITE_EXECUTION_IN_PROGRESS'
            ? 409
            : 409
    return reply.status(statusCode).send({
      error: { code: error.code, message: boundedWriteErrorMessage(error.code, error.details) },
    })
  }
  return reply.status(500).send({
    error: {
      code: 'CONTROLLED_WRITE_FAILED',
      message: 'The controlled write request could not be completed safely.',
    },
  })
}

function boundedWriteErrorMessage(code: string, details: Record<string, unknown> = {}): string {
  if (code === 'WRITE_REVALIDATION_FAILED') {
    const issues = Array.isArray(details.issues) ? details.issues : []
    if (
      issues.some(
        (issue) =>
          issue &&
          typeof issue === 'object' &&
          (issue as Record<string, unknown>).code === 'TARGET_RECORD_CHANGED'
      )
    ) {
      return 'The target record changed after this proposal was captured. Refresh it before confirming.'
    }
  }
  const messages: Record<string, string> = {
    WRITE_PROPOSAL_NOT_FOUND: 'The write proposal was not found.',
    WRITE_PROPOSAL_EXPIRED: 'The write proposal has expired.',
    WRITE_PROPOSAL_CANCELLED: 'The write proposal was cancelled.',
    WRITE_PROPOSAL_STALE: 'The write proposal is stale.',
    WRITE_CONFIRMATION_REQUIRED: 'The write proposal requires confirmation.',
    WRITE_HUMAN_CONFIRMATION_REQUIRED: 'A human must confirm the write proposal.',
    WRITE_PREIMAGE_REQUIRED: 'A fresh target record snapshot is required before confirmation.',
    WRITE_IDEMPOTENCY_CONFLICT: 'The write proposal conflicts with an existing request.',
    WRITE_EXECUTION_IN_PROGRESS: 'The controlled write is already executing.',
    WRITE_EXECUTION_TERMINAL: 'The controlled write is already terminal.',
    WRITE_EXECUTION_DISABLED: 'Controlled writes are not available.',
    WRITE_REVALIDATION_FAILED: 'The write proposal could not be revalidated.',
    WRITE_PROVIDER_OUTCOME_AMBIGUOUS: 'The provider outcome is unknown.',
  }
  return messages[code] ?? 'The controlled write request was rejected safely.'
}

function requireRequestContext(
  request: FastifyRequest,
  reply: FastifyReply
): { tenantId: string; userId: string } | null {
  const tenantId = request.tenantId ?? request.user?.tenant_id
  const userId = request.user?.id
  if (!tenantId || !userId) {
    reply.status(401).send({
      error: { code: 'AUTH_REQUIRED', message: 'Authenticated tenant scope is required.' },
    })
    return null
  }
  return { tenantId, userId }
}

function immutableActiveHatId(bundle: PublicWriteBundle): string | null {
  const origin = bundle.proposal.origin as Record<string, unknown>
  return typeof origin.active_hat_id === 'string' ? origin.active_hat_id : null
}

function sendStateMismatch(
  reply: FastifyReply,
  code: 'WRITE_PROPOSAL_HASH_MISMATCH' | 'WRITE_COMMAND_MISMATCH' | 'WRITE_CONTEXT_MISSING',
  message: string
) {
  return reply.status(409).send({ error: { code, message } })
}

export async function toolBrokerWriteRoutes(
  fastify: FastifyInstance,
  options: ToolBrokerWriteRoutesOptions = {}
): Promise<void> {
  const authPreHandler = options.authPreHandler ?? requireAuth
  const isEnabledForTenant =
    options.isEnabledForTenant ?? isToolBrokerControlledWriteApiEnabledForTenant
  const createProposalService =
    options.createProposalService ?? (() => new ToolBrokerWriteProposalService())
  const createCoreEngine = options.createCoreEngine ?? (() => coreEngine)

  async function loadAuthorized(
    request: FastifyRequest,
    reply: FastifyReply,
    tenantId: string,
    proposalId: string
  ): Promise<{ service: ToolBrokerWriteProposalPort; bundle: PublicWriteBundle } | null> {
    const service = createProposalService()
    const bundle = await service.get(tenantId, proposalId)
    if (!isProposalAccessAllowed(request, bundle)) {
      reply.status(404).send({
        error: { code: 'WRITE_PROPOSAL_NOT_FOUND', message: 'The write proposal was not found.' },
      })
      return null
    }
    return { service, bundle }
  }

  async function handle(
    request: FastifyRequest,
    reply: FastifyReply,
    operation: (
      context: { tenantId: string; userId: string; proposalId: string },
      loaded: { service: ToolBrokerWriteProposalPort; bundle: PublicWriteBundle }
    ) => Promise<unknown>,
    behavior: { requesterOnly?: boolean } = {}
  ) {
    const context = requireRequestContext(request, reply)
    if (!context) return
    if (!isEnabledForTenant(context.tenantId)) {
      return reply.status(404).send({
        error: {
          code: 'CONTROLLED_WRITES_NOT_AVAILABLE',
          message: 'Controlled writes are not available for this tenant.',
        },
      })
    }
    try {
      const { id: proposalId } = proposalParamsSchema.parse(request.params)
      const loaded = await loadAuthorized(request, reply, context.tenantId, proposalId)
      if (!loaded) return
      if (behavior.requesterOnly && !isProposalMutationAllowed(request, loaded.bundle)) {
        return reply.status(404).send({
          error: { code: 'WRITE_PROPOSAL_NOT_FOUND', message: 'The write proposal was not found.' },
        })
      }
      return await operation({ ...context, proposalId }, loaded)
    } catch (error) {
      request.log.error({ error }, 'Controlled Tool Broker write request failed')
      return sendError(reply, error)
    }
  }

  async function executeConfirmed(
    context: { tenantId: string; userId: string; proposalId: string },
    loaded: { service: ToolBrokerWriteProposalPort; bundle: PublicWriteBundle },
    body: z.infer<typeof executeBodySchema>,
    reply: FastifyReply
  ) {
    if (body.expected_proposal_hash !== loaded.bundle.proposal.proposal_hash) {
      return sendStateMismatch(
        reply,
        'WRITE_PROPOSAL_HASH_MISMATCH',
        'The write proposal changed after it was displayed.'
      )
    }
    if (body.expected_command_id !== loaded.bundle.command_id) {
      return sendStateMismatch(
        reply,
        'WRITE_COMMAND_MISMATCH',
        'The write command changed after confirmation.'
      )
    }
    if (terminalProposalStatuses.has(loaded.bundle.proposal.status)) {
      return reply.send(safeProposalResponse(loaded.bundle))
    }
    const activeHatId = immutableActiveHatId(loaded.bundle)
    if (!activeHatId) {
      return sendStateMismatch(
        reply,
        'WRITE_CONTEXT_MISSING',
        'The confirmed proposal has no immutable execution context.'
      )
    }

    const traceId = randomUUID()
    const result = await createCoreEngine().execute(
      {
        source: 'ui',
        lane: 'execution',
        tenant_id: context.tenantId,
        principal_type: 'human',
        principal_id: context.userId,
        active_hat_id: activeHatId,
        idempotency_key: `tool-broker-write:${context.proposalId}:${body.expected_command_id}`,
        raw_intent: {
          intent: 'proposals.execute',
          payload: {
            proposal_id: context.proposalId,
            execution_kind: 'tool_broker_controlled_write',
            expected_proposal_hash: body.expected_proposal_hash,
            expected_command_id: body.expected_command_id,
          },
        },
      },
      {
        traceId,
        authenticatedTenantId: context.tenantId,
      }
    )
    if (result.status !== 'success') {
      return reply.status(409).send({
        error: {
          code: 'WRITE_COREENGINE_REJECTED',
          message: 'CoreEngine rejected the controlled write safely.',
        },
      })
    }
    return reply.send(
      safeProposalResponse(await loaded.service.get(context.tenantId, context.proposalId))
    )
  }

  fastify.get(
    '/api/tool-broker/write-proposals/:id',
    { preHandler: [authPreHandler] },
    async (request, reply) =>
      handle(request, reply, async (_context, loaded) => {
        const { proposal } = loaded.bundle
        if (canReadRunContent(request, proposal.origin.requested_by_user_id)) {
          return reply.send(safeProposalResponse(loaded.bundle))
        }
        return reply.send({
          status: 'ok',
          write_proposal: {
            schema: 'sara.chat.controlled-write-proposal.v1',
            id: proposal.id, status: proposal.status, risk: proposal.risk, content_restricted: true,
            expires_at: proposal.expires_at, confirmed_at: proposal.confirmed_at,
            cancelled_at: proposal.cancelled_at, created_at: proposal.created_at, updated_at: proposal.updated_at,
          },
        })
      })
  )

  fastify.post(
    '/api/tool-broker/write-proposals/:id/confirm',
    { preHandler: [authPreHandler] },
    async (request, reply) =>
      handle(
        request,
        reply,
        async (context, loaded) => {
          const body = confirmBodySchema.parse(request.body)
          if (body.expected_proposal_hash !== loaded.bundle.proposal.proposal_hash) {
            return sendStateMismatch(
              reply,
              'WRITE_PROPOSAL_HASH_MISMATCH',
              'The write proposal changed after it was displayed.'
            )
          }
          const confirmed = await loaded.service.confirm({
            tenantId: context.tenantId,
            proposalId: context.proposalId,
            confirmedBy: { type: 'human', id: context.userId },
            expectedProposalHash: body.expected_proposal_hash,
          })
          if (!confirmed.command_id) {
            return sendStateMismatch(
              reply,
              'WRITE_COMMAND_MISMATCH',
              'The confirmed proposal has no executable command.'
            )
          }
          // A human approval completes the same guarded execution path as /execute.
          // Replays retain its stable command idempotency key and durable dispatch claim.
          return executeConfirmed(context, { ...loaded, bundle: confirmed }, {
            expected_proposal_hash: body.expected_proposal_hash,
            expected_command_id: confirmed.command_id,
          }, reply)
        },
        { requesterOnly: true }
      )
  )

  fastify.post(
    '/api/tool-broker/write-proposals/:id/cancel',
    { preHandler: [authPreHandler] },
    async (request, reply) =>
      handle(
        request,
        reply,
        async (context, loaded) => {
          emptyBodySchema.parse(request.body ?? {})
          const cancelled = await loaded.service.cancel({
            tenantId: context.tenantId,
            proposalId: context.proposalId,
            cancelledBy: { type: 'human', id: context.userId },
          })
          return reply.send(safeProposalResponse(cancelled))
        },
        { requesterOnly: true }
      )
  )

  fastify.post(
    '/api/tool-broker/write-proposals/:id/execute',
    { preHandler: [authPreHandler] },
    async (request, reply) =>
      handle(
        request,
        reply,
        async (context, loaded) => {
          const body = executeBodySchema.parse(request.body)
          return executeConfirmed(context, loaded, body, reply)
        },
        { requesterOnly: true }
      )
  )
}
