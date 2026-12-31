import { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { z } from 'zod'
import { isAdmin, requireAuth } from '../middleware/auth'
import { START_PRESET_KEYS, startService, type StartBlockKey } from '../services/StartService'
import { OperationError } from '../utils/errors'
import {briefingRoutes} from './briefing'

const startResumeSchema = z.object({
  route: z.string().min(1).nullable().optional(),
  entity_type: z.string().min(1).nullable().optional(),
  entity_id: z.string().min(1).nullable().optional(),
  action_state: z.string().min(1).nullable().optional(),
  timestamp: z.string().datetime().nullable().optional(),
  metadata: z.record(z.string(), z.unknown()).nullable().optional(),
})

const startLayoutBlockSchema = z.object({
  enabled: z.boolean().optional(),
  order: z.number().int().min(0).optional(),
  width: z.enum(['compact', 'standard', 'wide']).optional(),
  collapsed: z.boolean().optional(),
})

const startLayoutCreateSchema = z.object({
  scope: z.enum(['tenant', 'personal']),
  name: z.string().trim().min(1),
  description: z.string().trim().nullable().optional(),
  preset_key: z.enum(START_PRESET_KEYS).nullable().optional(),
  source_layout_id: z.string().trim().min(1).nullable().optional(),
  blocks: z.record(z.string(), startLayoutBlockSchema).optional(),
})

const startLayoutUpdateSchema = z.object({
  name: z.string().trim().min(1).optional(),
  description: z.string().trim().nullable().optional(),
  blocks: z.record(z.string(), startLayoutBlockSchema).optional(),
})

const startLayoutParamsSchema = z.object({
  layoutId: z.string().trim().min(1),
})

function hasTenantAdminPrivileges(request: FastifyRequest): boolean {
  return isAdmin(request.user)
}

function getTenantContext(request: FastifyRequest): { tenantId: string; userId: string } | null {
  const tenantId = request.user?.tenant_id || request.tenantId
  const userId = request.user?.id
  if (!tenantId || !userId) {
    return null
  }
  return { tenantId, userId }
}

type StartErrorParam = string | number | boolean | null

function sendStartError(
  request: FastifyRequest,
  reply: FastifyReply,
  input: {
    statusCode: number
    code: `START_${string}`
    message: string
    retryable: boolean
    field?: string
    params?: Record<string, StartErrorParam>
  }
) {
  return reply.status(input.statusCode).send({
    error: {
      code: input.code,
      message: input.message,
      ...(input.field ? { field: input.field } : {}),
      ...(input.params ? { params: input.params } : {}),
      retryable: input.retryable,
    },
    trace_id: request.id,
  })
}

function operationErrorCode(code: string): `START_${string}` {
  switch (code) {
    case 'FORBIDDEN':
      return 'START_FORBIDDEN'
    case 'NOT_FOUND':
      return 'START_NOT_FOUND'
    case 'VALIDATION_ERROR':
      return 'START_INVALID_REQUEST'
    case 'CONFLICT':
      return 'START_CONFLICT'
    default:
      return code.startsWith('START_') ? (code as `START_${string}`) : 'START_OPERATION_FAILED'
  }
}

function handleOperationError(
  request: FastifyRequest,
  reply: FastifyReply,
  error: unknown
): boolean {
  if (error instanceof OperationError) {
    sendStartError(request, reply, {
      statusCode: error.statusCode,
      code: operationErrorCode(error.code),
      message: error.message,
      retryable: error.statusCode >= 500,
    })
    return true
  }

  return false
}

function sendInvalidRequest(
  request: FastifyRequest,
  reply: FastifyReply,
  message: string,
  issues: z.ZodIssue[]
) {
  const firstPath = issues[0]?.path.map(String).join('.')
  return sendStartError(request, reply, {
    statusCode: 400,
    code: 'START_INVALID_REQUEST',
    message,
    retryable: false,
    ...(firstPath ? { field: firstPath } : {}),
    params: { issue_count: issues.length },
  })
}

function fallbackErrorCode(statusCode: number): `START_${string}` {
  if (statusCode === 400) return 'START_INVALID_REQUEST'
  if (statusCode === 401) return 'START_AUTH_REQUIRED'
  if (statusCode === 403) return 'START_FORBIDDEN'
  if (statusCode === 404) return 'START_NOT_FOUND'
  if (statusCode === 409) return 'START_CONFLICT'
  return 'START_REQUEST_FAILED'
}

/** Canonicalize authentication and framework failures emitted before a Start handler executes. */
async function canonicalizeStartError(
  request: FastifyRequest,
  reply: FastifyReply,
  payload: unknown
): Promise<unknown> {
  if (reply.statusCode < 400) return payload

  let body: unknown = payload
  if (typeof payload === 'string') {
    try {
      body = JSON.parse(payload)
    } catch {
      body = null
    }
  }

  if (body && typeof body === 'object' && !Array.isArray(body)) {
    const error = (body as Record<string, unknown>).error
    if (error && typeof error === 'object' && !Array.isArray(error)) {
      const record = error as Record<string, unknown>
      if (
        typeof record.code === 'string' &&
        record.code.startsWith('START_') &&
        typeof record.retryable === 'boolean'
      ) {
        return payload
      }
    }
  }

  const legacyError =
    body && typeof body === 'object' && !Array.isArray(body)
      ? (body as Record<string, unknown>).error
      : null
  const message =
    typeof legacyError === 'string'
      ? legacyError
      : reply.statusCode === 401
        ? 'Authentication is required'
        : 'The Start request could not be completed'

  reply.type('application/json')
  return JSON.stringify({
    error: {
      code: fallbackErrorCode(reply.statusCode),
      message,
      retryable: reply.statusCode >= 500,
    },
    trace_id: request.id,
  })
}

const startRouteOptions = {
  preHandler: [requireAuth],
  onSend: canonicalizeStartError,
}

export async function startRoutes(fastify: FastifyInstance): Promise<void> {
  await briefingRoutes(fastify)
  fastify.patch('/api/start/hints', startRouteOptions, async (request, reply) => {
    const scope = getTenantContext(request)
    if (!scope)
      return sendStartError(request, reply, {
        statusCode: 401,
        code: 'START_UNAUTHORIZED',
        message: 'Authentication is required',
        retryable: false,
      })
    const parsed = z
      .object({
        kind: z.enum(['holiday', 'overlap', 'mail', 'calendar_change']),
        enabled: z.boolean(),
      })
      .safeParse(request.body)
    if (!parsed.success)
      return sendStartError(request, reply, {
        statusCode: 400,
        code: 'START_INVALID_REQUEST',
        message: 'Invalid hint preference',
        retryable: false,
      })
    try {
      return await startService.setHintType(scope, parsed.data.kind, parsed.data.enabled)
    } catch (error) {
      if (handleOperationError(request, reply, error)) return reply
      throw error
    }
  })

  fastify.get('/api/start', startRouteOptions, async (request, reply) => {
    const context = getTenantContext(request)
    if (!context) {
      return sendStartError(request, reply, {
        statusCode: 401,
        code: 'START_AUTH_REQUIRED',
        message: 'Authentication is required',
        retryable: false,
      })
    }

    try {
      const overview = await startService.getOverview(context)
      return reply.send(overview)
    } catch (error) {
      if (handleOperationError(request, reply, error)) return
      request.log.error({ error }, 'Failed to load Start overview')
      return sendStartError(request, reply, {
        statusCode: 500,
        code: 'START_OVERVIEW_LOAD_FAILED',
        message: 'Failed to load Start overview',
        retryable: true,
      })
    }
  })

  fastify.get('/api/start/layouts', startRouteOptions, async (request, reply) => {
    const context = getTenantContext(request)
    if (!context) {
      return sendStartError(request, reply, {
        statusCode: 401,
        code: 'START_AUTH_REQUIRED',
        message: 'Authentication is required',
        retryable: false,
      })
    }

    try {
      const layouts = await startService.getLayouts(context)
      return reply.send(layouts)
    } catch (error) {
      if (handleOperationError(request, reply, error)) return
      request.log.error({ error }, 'Failed to load Start layouts')
      return sendStartError(request, reply, {
        statusCode: 500,
        code: 'START_LAYOUTS_LOAD_FAILED',
        message: 'Failed to load Start layouts',
        retryable: true,
      })
    }
  })

  fastify.post('/api/start/layouts', startRouteOptions, async (request, reply) => {
    const context = getTenantContext(request)
    if (!context) {
      return sendStartError(request, reply, {
        statusCode: 401,
        code: 'START_AUTH_REQUIRED',
        message: 'Authentication is required',
        retryable: false,
      })
    }

    const parsed = startLayoutCreateSchema.safeParse(request.body)
    if (!parsed.success) {
      return sendInvalidRequest(request, reply, 'Invalid Start layout payload', parsed.error.issues)
    }

    try {
      const created = await startService.createLayout({
        ...context,
        isTenantAdmin: hasTenantAdminPrivileges(request),
        scope: parsed.data.scope,
        name: parsed.data.name,
        description: parsed.data.description ?? null,
        presetKey: parsed.data.preset_key ?? null,
        sourceLayoutId: parsed.data.source_layout_id ?? null,
        blocks: parsed.data.blocks as Partial<Record<StartBlockKey, any>> | undefined,
      })
      return reply.status(201).send(created)
    } catch (error) {
      if (handleOperationError(request, reply, error)) return
      request.log.error({ error }, 'Failed to create Start layout')
      return sendStartError(request, reply, {
        statusCode: 500,
        code: 'START_LAYOUT_CREATE_FAILED',
        message: 'Failed to create Start layout',
        retryable: false,
      })
    }
  })

  fastify.patch('/api/start/layouts/:layoutId', startRouteOptions, async (request, reply) => {
    const context = getTenantContext(request)
    if (!context) {
      return sendStartError(request, reply, {
        statusCode: 401,
        code: 'START_AUTH_REQUIRED',
        message: 'Authentication is required',
        retryable: false,
      })
    }

    const params = startLayoutParamsSchema.safeParse(request.params)
    const body = startLayoutUpdateSchema.safeParse(request.body)
    if (!params.success) {
      return sendInvalidRequest(request, reply, 'Invalid layout id', params.error.issues)
    }
    if (!body.success) {
      return sendInvalidRequest(request, reply, 'Invalid Start layout payload', body.error.issues)
    }

    try {
      const updated = await startService.updateLayout({
        ...context,
        isTenantAdmin: hasTenantAdminPrivileges(request),
        layoutId: params.data.layoutId,
        name: body.data.name,
        description: body.data.description ?? undefined,
        blocks: body.data.blocks as Partial<Record<StartBlockKey, any>> | undefined,
      })
      return reply.send(updated)
    } catch (error) {
      if (handleOperationError(request, reply, error)) return
      request.log.error({ error }, 'Failed to update Start layout')
      return sendStartError(request, reply, {
        statusCode: 500,
        code: 'START_LAYOUT_UPDATE_FAILED',
        message: 'Failed to update Start layout',
        retryable: false,
      })
    }
  })

  fastify.delete('/api/start/layouts/:layoutId', startRouteOptions, async (request, reply) => {
    const context = getTenantContext(request)
    if (!context) {
      return sendStartError(request, reply, {
        statusCode: 401,
        code: 'START_AUTH_REQUIRED',
        message: 'Authentication is required',
        retryable: false,
      })
    }

    const params = startLayoutParamsSchema.safeParse(request.params)
    if (!params.success) {
      return sendInvalidRequest(request, reply, 'Invalid layout id', params.error.issues)
    }

    try {
      const deleted = await startService.deleteLayout({
        ...context,
        isTenantAdmin: hasTenantAdminPrivileges(request),
        layoutId: params.data.layoutId,
      })
      return reply.send(deleted)
    } catch (error) {
      if (handleOperationError(request, reply, error)) return
      request.log.error({ error }, 'Failed to delete Start layout')
      return sendStartError(request, reply, {
        statusCode: 500,
        code: 'START_LAYOUT_DELETE_FAILED',
        message: 'Failed to delete Start layout',
        retryable: false,
      })
    }
  })

  fastify.post(
    '/api/start/layouts/:layoutId/activate',
    startRouteOptions,
    async (request, reply) => {
      const context = getTenantContext(request)
      if (!context) {
        return sendStartError(request, reply, {
          statusCode: 401,
          code: 'START_AUTH_REQUIRED',
          message: 'Authentication is required',
          retryable: false,
        })
      }

      const params = startLayoutParamsSchema.safeParse(request.params)
      if (!params.success) {
        return sendInvalidRequest(request, reply, 'Invalid layout id', params.error.issues)
      }

      try {
        const updated = await startService.activateLayout({
          ...context,
          layoutId: params.data.layoutId,
        })
        return reply.send(updated)
      } catch (error) {
        if (handleOperationError(request, reply, error)) return
        request.log.error({ error }, 'Failed to activate Start layout')
        return sendStartError(request, reply, {
          statusCode: 500,
          code: 'START_LAYOUT_ACTIVATE_FAILED',
          message: 'Failed to activate Start layout',
          retryable: false,
        })
      }
    }
  )

  fastify.post(
    '/api/start/layouts/:layoutId/set-tenant-default',
    startRouteOptions,
    async (request, reply) => {
      const context = getTenantContext(request)
      if (!context) {
        return sendStartError(request, reply, {
          statusCode: 401,
          code: 'START_AUTH_REQUIRED',
          message: 'Authentication is required',
          retryable: false,
        })
      }

      const params = startLayoutParamsSchema.safeParse(request.params)
      if (!params.success) {
        return sendInvalidRequest(request, reply, 'Invalid layout id', params.error.issues)
      }

      try {
        const updated = await startService.setTenantDefault({
          ...context,
          isTenantAdmin: hasTenantAdminPrivileges(request),
          layoutId: params.data.layoutId,
        })
        return reply.send(updated)
      } catch (error) {
        if (handleOperationError(request, reply, error)) return
        request.log.error({ error }, 'Failed to set tenant default Start layout')
        return sendStartError(request, reply, {
          statusCode: 500,
          code: 'START_TENANT_DEFAULT_UPDATE_FAILED',
          message: 'Failed to set tenant default Start layout',
          retryable: false,
        })
      }
    }
  )

  fastify.post('/api/start/visit', startRouteOptions, async (request, reply) => {
    const context = getTenantContext(request)
    if (!context) {
      return sendStartError(request, reply, {
        statusCode: 401,
        code: 'START_AUTH_REQUIRED',
        message: 'Authentication is required',
        retryable: false,
      })
    }

    try {
      // Smoke/canary browsers mark their page loads; those are not the owner's visits.
      const synthetic = request.headers['x-sara-synthetic'] === '1'
      const result = await startService.touchLastVisit({ ...context, synthetic })
      return reply.send(result)
    } catch (error) {
      if (handleOperationError(request, reply, error)) return
      request.log.error({ error }, 'Failed to record Start visit')
      return sendStartError(request, reply, {
        statusCode: 500,
        code: 'START_VISIT_UPDATE_FAILED',
        message: 'Failed to record Start visit',
        retryable: false,
      })
    }
  })

  fastify.post('/api/start/resume', startRouteOptions, async (request, reply) => {
    const context = getTenantContext(request)
    if (!context) {
      return sendStartError(request, reply, {
        statusCode: 401,
        code: 'START_AUTH_REQUIRED',
        message: 'Authentication is required',
        retryable: false,
      })
    }

    const parsed = startResumeSchema.safeParse(request.body)
    if (!parsed.success) {
      return sendInvalidRequest(request, reply, 'Invalid Start resume payload', parsed.error.issues)
    }

    try {
      const state = await startService.recordResume({
        ...context,
        resume: parsed.data,
      })
      return reply.send(state)
    } catch (error) {
      if (handleOperationError(request, reply, error)) return
      request.log.error({ error }, 'Failed to record Start resume state')
      return sendStartError(request, reply, {
        statusCode: 500,
        code: 'START_RESUME_UPDATE_FAILED',
        message: 'Failed to record Start resume state',
        retryable: false,
      })
    }
  })
}
