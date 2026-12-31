import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { z, ZodError } from 'zod'

import { requireAuth } from '../middleware/auth'
import {
  TeamReadModelError,
  type TeamReadAuthorizationContext,
  type TeamReadModelService,
  type TaskResponsibilityReadModelService,
} from '../coordination/read-model'

const runtimeId = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/)
const pageQuery = z
  .object({
    limit: z.coerce.number().int().min(1).max(100).default(50),
    cursor: z.string().min(1).max(512).optional(),
  })
  .strict()
const employeeParams = z.object({ agentId: runtimeId }).strict()
const taskParams = z.object({ taskId: runtimeId }).strict()
const taskResponsibilityParams = z.object({ taskId: z.string().uuid() }).strict()
const emptyQuery = z.object({}).strict()
const subprocessParams = z.object({ subprocessId: runtimeId }).strict()
const claimQuery = pageQuery.extend({ agent_id: runtimeId }).strict()

function authorizationContext(request: FastifyRequest): TeamReadAuthorizationContext | null {
  if (!request.tenantId || !request.user?.id) return null
  return { tenantId: request.tenantId, actorId: request.user.id }
}

function errorStatus(error: TeamReadModelError): number {
  switch (error.code) {
    case 'READ_MODEL_UNAUTHORIZED':
      return 403
    case 'READ_MODEL_NOT_FOUND':
      return 404
    case 'READ_MODEL_INVALID_QUERY':
      return 400
    default:
      return 500
  }
}

async function sendReadError(reply: FastifyReply, error: unknown): Promise<unknown> {
  if (error instanceof ZodError) {
    return reply.status(400).send({ error: 'Invalid request', code: 'READ_MODEL_INVALID_QUERY' })
  }
  if (error instanceof TeamReadModelError) {
    const status = errorStatus(error)
    return reply.status(status).send({
      error: status === 500 ? 'Read model unavailable' : error.message,
      code: error.code,
    })
  }
  throw error
}

/**
 * Each agent-coordination read-model subject below is its own Fastify plugin
 * function, registered independently, so each subject can be scheduled and enabled on its own
 * timeline instead of as one all-or-nothing module. They share the request parsing, auth-context,
 * and error-mapping helpers above, but nothing about their registration is bundled.
 *
 * `server.ts` is the source of truth for which subjects are actually reachable in production; see
 * `subprocessReadModelRoutes`, `employeeMailboxReadModelRoutes`, and
 * `taskResponsibilityReadModelRoutes`, and `taskSessionEvidenceReadModelRoutes` for the currently
 * registered subjects. The mandate route reads only the persisted responsibility row; the
 * AgentSession evidence route is expressly partial. The full liveness route remains unregistered
 * until its canonical Task snapshot source exists. `teamOverviewReadModelRoutes`,
 * `taskCoordinationReadModelRoutes`, and `claimExplanationReadModelRoutes` must stay out of
 * `server.ts` until their own canonical store adapters exist and are verified -- see
 * `../coordination/read-model/readModel.source-contract.test.ts`, which asserts exactly that.
 */

export interface TeamOverviewReadModelRoutesOptions {
  /** No default exists: a canonical persistence adapter and server registration are later seams. */
  readonly service: Pick<TeamReadModelService, 'overview'>
  readonly authPreHandler?: typeof requireAuth
}

export async function teamOverviewReadModelRoutes(
  fastify: FastifyInstance,
  options: TeamOverviewReadModelRoutesOptions
): Promise<void> {
  const authPreHandler = options.authPreHandler ?? requireAuth

  fastify.get(
    '/api/system/agent-runtime/team/overview',
    { preHandler: [authPreHandler] },
    async (request, reply) => {
      const context = authorizationContext(request)
      if (!context) return reply.status(401).send({ error: 'Unauthorized' })
      try {
        const query = pageQuery.parse(request.query ?? {})
        return reply.send(await options.service.overview(context, query))
      } catch (error) {
        return sendReadError(reply, error)
      }
    }
  )
}

export interface EmployeeMailboxReadModelRoutesOptions {
  /** Productive composition supplies the canonical persistent mailbox adapter from `server.ts`. */
  readonly service: Pick<TeamReadModelService, 'mailbox'>
  readonly authPreHandler?: typeof requireAuth
}

export async function employeeMailboxReadModelRoutes(
  fastify: FastifyInstance,
  options: EmployeeMailboxReadModelRoutesOptions
): Promise<void> {
  const authPreHandler = options.authPreHandler ?? requireAuth

  fastify.get(
    '/api/system/agent-runtime/employees/:agentId/mailbox',
    { preHandler: [authPreHandler] },
    async (request, reply) => {
      const context = authorizationContext(request)
      if (!context) return reply.status(401).send({ error: 'Unauthorized' })
      try {
        const { agentId } = employeeParams.parse(request.params)
        const query = pageQuery.parse(request.query ?? {})
        return reply.send(await options.service.mailbox(context, agentId, query))
      } catch (error) {
        return sendReadError(reply, error)
      }
    }
  )
}

export interface TaskCoordinationReadModelRoutesOptions {
  /** No default exists: a canonical persistence adapter and server registration are later seams. */
  readonly service: Pick<TeamReadModelService, 'taskCoordination'>
  readonly authPreHandler?: typeof requireAuth
}

export async function taskCoordinationReadModelRoutes(
  fastify: FastifyInstance,
  options: TaskCoordinationReadModelRoutesOptions
): Promise<void> {
  const authPreHandler = options.authPreHandler ?? requireAuth

  fastify.get(
    '/api/system/agent-runtime/tasks/:taskId/coordination',
    { preHandler: [authPreHandler] },
    async (request, reply) => {
      const context = authorizationContext(request)
      if (!context) return reply.status(401).send({ error: 'Unauthorized' })
      try {
        const { taskId } = taskParams.parse(request.params)
        return reply.send(await options.service.taskCoordination(context, taskId))
      } catch (error) {
        return sendReadError(reply, error)
      }
    }
  )
}

export interface TaskResponsibilityReadModelRoutesOptions {
  readonly service: Pick<TaskResponsibilityReadModelService, 'read' | 'readSessionEvidence'>
  readonly authPreHandler?: typeof requireAuth
}

/** Canonical explicit mandate read; this route does not claim a full coordination snapshot. */
export async function taskResponsibilityReadModelRoutes(
  fastify: FastifyInstance,
  options: TaskResponsibilityReadModelRoutesOptions
): Promise<void> {
  const authPreHandler = options.authPreHandler ?? requireAuth

  fastify.get(
    '/api/system/agent-runtime/tasks/:taskId/responsibility',
    { preHandler: [authPreHandler] },
    async (request, reply) => {
      const context = authorizationContext(request)
      if (!context) return reply.status(401).send({ error: 'Unauthorized' })
      try {
        const { taskId } = taskResponsibilityParams.parse(request.params)
        emptyQuery.parse(request.query ?? {})
        return reply.send(await options.service.read(context, taskId))
      } catch (error) {
        return sendReadError(reply, error)
      }
    }
  )
}

/** Partial AgentSession-only Task evidence; never claims a global liveness verdict. */
export async function taskSessionEvidenceReadModelRoutes(
  fastify: FastifyInstance,
  options: TaskResponsibilityReadModelRoutesOptions
): Promise<void> {
  const authPreHandler = options.authPreHandler ?? requireAuth
  fastify.get(
    '/api/system/agent-runtime/tasks/:taskId/responsibility/agent-session-evidence',
    { preHandler: [authPreHandler] },
    async (request, reply) => {
      const context = authorizationContext(request)
      if (!context) return reply.status(401).send({ error: 'Unauthorized' })
      try {
        const { taskId } = taskResponsibilityParams.parse(request.params)
        emptyQuery.parse(request.query ?? {})
        return reply.send(await options.service.readSessionEvidence(context, taskId))
      } catch (error) {
        return sendReadError(reply, error)
      }
    }
  )
}

export interface SubprocessReadModelRoutesOptions {
  readonly service: Pick<TeamReadModelService, 'subprocess'>
  readonly authPreHandler?: typeof requireAuth
}

/**
 * One of the subjects with a real, registered production backend today -- see `server.ts`. It
 * stays in this file alongside its independently registered and unregistered siblings;
 * registration is independent per plugin even though the source file is not.
 */
export async function subprocessReadModelRoutes(
  fastify: FastifyInstance,
  options: SubprocessReadModelRoutesOptions
): Promise<void> {
  const authPreHandler = options.authPreHandler ?? requireAuth

  fastify.get(
    '/api/system/agent-runtime/subprocesses/:subprocessId',
    { preHandler: [authPreHandler] },
    async (request, reply) => {
      const context = authorizationContext(request)
      if (!context) return reply.status(401).send({ error: 'Unauthorized' })
      try {
        const { subprocessId } = subprocessParams.parse(request.params)
        return reply.send(await options.service.subprocess(context, subprocessId))
      } catch (error) {
        return sendReadError(reply, error)
      }
    }
  )
}

export interface ClaimExplanationReadModelRoutesOptions {
  /** No default exists: a canonical persistence adapter and server registration are later seams. */
  readonly service: Pick<TeamReadModelService, 'claimExplanation'>
  readonly authPreHandler?: typeof requireAuth
}

export async function claimExplanationReadModelRoutes(
  fastify: FastifyInstance,
  options: ClaimExplanationReadModelRoutesOptions
): Promise<void> {
  const authPreHandler = options.authPreHandler ?? requireAuth

  fastify.get(
    '/api/system/agent-runtime/claims/explain',
    { preHandler: [authPreHandler] },
    async (request, reply) => {
      const context = authorizationContext(request)
      if (!context) return reply.status(401).send({ error: 'Unauthorized' })
      try {
        const { agent_id: employeeId, ...query } = claimQuery.parse(request.query ?? {})
        return reply.send(await options.service.claimExplanation(context, employeeId, query))
      } catch (error) {
        return sendReadError(reply, error)
      }
    }
  )
}
