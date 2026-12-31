import type { FastifyInstance, FastifyPluginAsync, FastifyReply, FastifyRequest } from 'fastify'
import { z } from 'zod'
import { coreEngine, type CoreEngineResult } from '../coreengine'
import { requireAuth } from '../middleware/auth'
import { getRequestActorContext } from '../middleware/request-context'
import { taskBoardService, type TaskBoardOwnerType } from '../services/TaskBoardService'
import { isTestMarker } from '../services/lagebild/semantics'
import { OperationError } from '../utils/errors'

const ownerTypeSchema = z.enum(['none', 'initiative', 'goal'])
const uuidSchema = z.string().uuid()
const queryBooleanSchema = z.preprocess((value) => {
  if (typeof value !== 'string') return value
  const normalized = value.trim().toLowerCase()
  if (['true', '1', 'yes'].includes(normalized)) return true
  if (['false', '0', 'no'].includes(normalized)) return false
  return value
}, z.boolean())

const paramsSchema = z.object({ id: uuidSchema })
const listQuerySchema = z.object({ include_archived: queryBooleanSchema.optional() })
const createBoardSchema = z.object({
  name: z.string().trim().min(1),
  description: z.string().trim().optional().nullable(),
  owner_type: ownerTypeSchema.default('none'),
  initiative_id: uuidSchema.optional().nullable(),
  goal_id: uuidSchema.optional().nullable(),
})
const updateBoardSchema = z.object({
  name: z.string().trim().min(1).optional(),
  description: z.string().trim().optional().nullable(),
  owner_type: ownerTypeSchema.optional(),
  initiative_id: uuidSchema.optional().nullable(),
  goal_id: uuidSchema.optional().nullable(),
})

type AuthHandler = typeof requireAuth
type LegacyBoardServiceDependency = Pick<
  typeof taskBoardService,
  'list' | 'getByIdForTenant' | 'getOwnerOptions'
>
type CoreEngineDependency = Pick<typeof coreEngine, 'execute'>

export interface TaskBoardRouteDependencies {
  boardService: LegacyBoardServiceDependency
  coreEngine: CoreEngineDependency
  authenticate?: AuthHandler
}

function sendUnauthorized(reply: FastifyReply) {
  return reply.status(401).send({
    error: { message: 'Unauthorized', code: 'UNAUTHORIZED' },
  })
}

function coreErrorStatus(result: CoreEngineResult): number {
  const details = result.errors[0]?.details
  if (details instanceof OperationError) return details.statusCode
  if (result.status === 'denied') return 403
  if (result.errors[0]?.code === 'EXECUTION_ERROR') return 500
  if (result.status === 'queued') return 500
  if (
    result.status === 'success' &&
    (result.execution.status !== 'executed' || result.execution.mutation_count < 1)
  ) {
    return 500
  }
  return 400
}

function isExecutedBoardMutation(result: CoreEngineResult): boolean {
  return (
    result.status === 'success' &&
    result.execution.status === 'executed' &&
    result.execution.mutation_count > 0
  )
}

function sendCoreError(reply: FastifyReply, result: CoreEngineResult, fallback: string) {
  const error = result.errors[0]
  const details = error?.details
  if (error?.code === 'EXECUTION_ERROR' && !(details instanceof OperationError)) {
    const runtimeError = details as {
      message?: unknown
      code?: unknown
      statusCode?: unknown
    } | null
    return reply
      .status(typeof runtimeError?.statusCode === 'number' ? runtimeError.statusCode : 500)
      .send({
        error: {
          message:
            typeof runtimeError?.message === 'string'
              ? runtimeError.message
              : error.message || fallback,
          code:
            typeof runtimeError?.code === 'string' ? runtimeError.code : 'INTERNAL_SERVER_ERROR',
        },
      })
  }
  return reply.status(coreErrorStatus(result)).send({
    error: {
      message: error?.message || fallback,
      code:
        details instanceof OperationError ? details.code : error?.code || 'BOARD_MUTATION_ERROR',
    },
  })
}

function defaultScopeForOwner(input: {
  ownerType: TaskBoardOwnerType
  initiativeId?: string | null
  goalId?: string | null
}):
  | {
      ok: true
      scope: {
        scope_type: 'initiative' | 'goal'
        mode: 'include'
        scope_object_id: string
        include_descendants: false
        is_default_creation_context: true
        sort_order: 0
      } | null
    }
  | { ok: false; error: OperationError } {
  if (input.ownerType === 'none') return { ok: true, scope: null }
  if (input.ownerType === 'initiative' && !input.initiativeId) {
    return {
      ok: false,
      error: new OperationError(
        'initiative_id is required for initiative task boards',
        'VALIDATION_ERROR',
        400
      ),
    }
  }
  if (input.ownerType === 'goal' && !input.goalId) {
    return {
      ok: false,
      error: new OperationError(
        'goal_id is required for goal task boards',
        'VALIDATION_ERROR',
        400
      ),
    }
  }
  return {
    ok: true,
    scope: {
      scope_type: input.ownerType,
      mode: 'include',
      scope_object_id: input.ownerType === 'initiative' ? input.initiativeId! : input.goalId!,
      include_descendants: false,
      is_default_creation_context: true,
      sort_order: 0,
    },
  }
}

function sendOperationError(reply: FastifyReply, error: OperationError) {
  return reply.status(error.statusCode).send({
    error: { message: error.message, code: error.code },
  })
}

async function executeBoardIntent(
  request: FastifyRequest,
  dependencies: TaskBoardRouteDependencies,
  intent: Record<string, unknown>
): Promise<CoreEngineResult | null> {
  const tenantId = request.tenantId
  const userId = request.user?.id
  if (!tenantId || !userId) return null

  const actorContext = getRequestActorContext(request, 'api')
  return dependencies.coreEngine.execute(
    {
      source: 'ui',
      lane: 'execution',
      tenant_id: tenantId,
      actor: { type: 'user', id: userId },
      raw_intent: intent,
    },
    {
      traceId: actorContext.traceId,
      authenticatedTenantId: tenantId,
      actorContext,
    }
  )
}

function extractBoardId(result: CoreEngineResult): string | null {
  for (const item of result.data ?? []) {
    if (!item || typeof item !== 'object') continue
    const board = (item as { board?: { id?: unknown } }).board
    if (typeof board?.id === 'string') return board.id
  }
  return result.links.find((link) => link.type === 'board')?.id ?? null
}

export function taskBoardRoutesWithDependencies(
  dependencies: TaskBoardRouteDependencies
): FastifyPluginAsync {
  const authenticate = dependencies.authenticate ?? requireAuth

  return async function registerTaskBoardRoutes(fastify: FastifyInstance) {
    fastify.setErrorHandler((error, request, reply) => {
      if (error instanceof z.ZodError) {
        return reply.status(400).send({
          error: {
            code: 'TASK_BOARD_INVALID_REQUEST',
            message: 'Invalid task board request',
            retryable: false,
          },
          trace_id: request.id,
        })
      }
      throw error
    })

    fastify.get(
      '/',
      {
        preHandler: [authenticate],
        schema: {
          tags: ['task-boards'],
          description: 'List task boards for the authenticated tenant',
        },
      },
      async (request, reply) => {
        if (!request.tenantId) return sendUnauthorized(reply)
        const query = listQuerySchema.parse(request.query || {})
        const boards = await dependencies.boardService.list(request.tenantId, {
          includeArchived: query.include_archived,
        })
        return boards.map((board) => ({ ...board, is_test: board.is_test === true || isTestMarker(board.name) }))
      }
    )

    fastify.get(
      '/owner-options',
      {
        preHandler: [authenticate],
        schema: {
          tags: ['task-boards'],
          description: 'List initiative and goal owner candidates for task boards',
        },
      },
      async (request, reply) => {
        if (!request.tenantId) return sendUnauthorized(reply)
        return dependencies.boardService.getOwnerOptions(request.tenantId)
      }
    )

    fastify.get(
      '/:id',
      {
        preHandler: [authenticate],
        schema: {
          tags: ['task-boards'],
          description: 'Get one task board for the authenticated tenant',
        },
      },
      async (request, reply) => {
        if (!request.tenantId) return sendUnauthorized(reply)
        const { id } = paramsSchema.parse(request.params)
        const board = await dependencies.boardService.getByIdForTenant(id, request.tenantId, {
          includeArchived: true,
        })
        if (!board) {
          return reply.status(404).send({
            error: { message: 'Task board not found', code: 'NOT_FOUND' },
          })
        }
        return board
      }
    )

    fastify.post(
      '/',
      {
        preHandler: [authenticate],
        schema: { tags: ['task-boards'], description: 'Create a task board' },
      },
      async (request, reply) => {
        if (!request.tenantId || !request.user?.id) return sendUnauthorized(reply)
        const body = createBoardSchema.parse(request.body || {})
        const defaultScope = defaultScopeForOwner({
          ownerType: body.owner_type,
          initiativeId: body.initiative_id,
          goalId: body.goal_id,
        })
        if (!defaultScope.ok) return sendOperationError(reply, defaultScope.error)
        const result = await executeBoardIntent(request, dependencies, {
          intent: 'boards.create',
          payload: {
            name: body.name,
            description: body.description,
            scopes: defaultScope.scope ? [defaultScope.scope] : [],
          },
        })
        if (!result) return sendUnauthorized(reply)
        if (!isExecutedBoardMutation(result)) {
          return sendCoreError(reply, result, 'Failed to create task board')
        }
        const id = extractBoardId(result)
        const board = id
          ? await dependencies.boardService.getByIdForTenant(id, request.tenantId)
          : null
        if (!board) {
          return reply.status(500).send({
            error: {
              message: 'Task board was created but could not be loaded',
              code: 'INTERNAL_ERROR',
            },
          })
        }
        return reply.status(201).send(board)
      }
    )

    fastify.patch(
      '/:id',
      {
        preHandler: [authenticate],
        schema: { tags: ['task-boards'], description: 'Update a task board' },
      },
      async (request, reply) => {
        if (!request.tenantId || !request.user?.id) return sendUnauthorized(reply)
        const { id } = paramsSchema.parse(request.params)
        const body = updateBoardSchema.parse(request.body || {})
        const existing = await dependencies.boardService.getByIdForTenant(id, request.tenantId, {
          includeArchived: true,
        })
        if (!existing) {
          return reply.status(404).send({
            error: { message: 'Task board not found', code: 'NOT_FOUND' },
          })
        }

        const ownerWasProvided =
          body.owner_type !== undefined ||
          body.initiative_id !== undefined ||
          body.goal_id !== undefined
        const defaultScopeResult = ownerWasProvided
          ? defaultScopeForOwner({
              ownerType: body.owner_type ?? existing.owner_type,
              initiativeId:
                body.initiative_id !== undefined ? body.initiative_id : existing.initiative_id,
              goalId: body.goal_id !== undefined ? body.goal_id : existing.goal_id,
            })
          : undefined
        if (defaultScopeResult && !defaultScopeResult.ok) {
          return sendOperationError(reply, defaultScopeResult.error)
        }
        const payload: Record<string, unknown> = {
          board_id: id,
          name: body.name,
          description: body.description,
        }
        if (ownerWasProvided) payload.default_scope = defaultScopeResult?.scope ?? null

        const result = await executeBoardIntent(request, dependencies, {
          intent: 'boards.update',
          payload,
        })
        if (!result) return sendUnauthorized(reply)
        if (!isExecutedBoardMutation(result)) {
          return sendCoreError(reply, result, 'Failed to update task board')
        }
        const board = await dependencies.boardService.getByIdForTenant(id, request.tenantId)
        if (!board) {
          return reply.status(404).send({
            error: { message: 'Task board not found', code: 'NOT_FOUND' },
          })
        }
        return board
      }
    )

    fastify.post(
      '/:id/archive',
      {
        preHandler: [authenticate],
        schema: { tags: ['task-boards'], description: 'Archive a task board' },
      },
      async (request, reply) => {
        if (!request.tenantId || !request.user?.id) return sendUnauthorized(reply)
        const { id } = paramsSchema.parse(request.params)
        const result = await executeBoardIntent(request, dependencies, {
          intent: 'boards.archive',
          payload: { board_id: id },
        })
        if (!result) return sendUnauthorized(reply)
        if (!isExecutedBoardMutation(result)) {
          return sendCoreError(reply, result, 'Failed to archive task board')
        }
        const board = await dependencies.boardService.getByIdForTenant(id, request.tenantId, {
          includeArchived: true,
        })
        if (!board) {
          return reply.status(404).send({
            error: { message: 'Task board not found', code: 'NOT_FOUND' },
          })
        }
        return board
      }
    )
  }
}

export const taskBoardRoutes = taskBoardRoutesWithDependencies({
  boardService: taskBoardService,
  coreEngine,
})
