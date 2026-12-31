import type { FastifyInstance, FastifyPluginAsync, FastifyReply, FastifyRequest } from 'fastify'
import { z } from 'zod'
import { coreEngine, type CoreEngineResult } from '../coreengine'
import { requireAuth, isTenantAdmin } from '../middleware/auth'
import { getRequestActorContext } from '../middleware/request-context'
import { entitySchemaService } from '../services/EntitySchemaService'
import { entityValueService } from '../services/EntityValueService'
import { boardQueryService, type BoardQueryResultResponse } from '../services/BoardQueryService'
import { assetService } from '../services/AssetService'
import { taskService } from '../services/TaskService'
import { OperationError } from '../utils/errors'
import {
  BOARD_ENTITY_FIELD_TYPES_V1,
  BoardFieldValueInputSchema,
  BoardQuerySchema,
  BoardStableKeySchema,
  boardEntitySchemaReadLoaded,
  boardEntitySchemaReadUnavailable,
  boardQueryResultReadLoaded,
} from '@sara/contracts'

const uuid = z.string().uuid()
const idempotencyKeySchema = z.string().trim().min(8).max(80)
const typeParams = z.object({ typeKey: BoardStableKeySchema }).strict()
const typeIdParams = z.object({ typeId: uuid }).strict()
const fieldParams = z.object({ fieldId: uuid }).strict()
const recordParams = z.object({ recordId: uuid }).strict()
const recordBoardParams = recordParams.extend({ boardId: uuid })
const recordBoardMembershipSchema = z
  .object({ effect: z.enum(['include', 'exclude']).default('include') })
  .strict()
const relationParams = z.object({ recordId: uuid, fieldId: uuid }).strict()
const typeCreateSchema = z
  .object({
    key: BoardStableKeySchema,
    name_singular: z.string().trim().min(1),
    name_plural: z.string().trim().min(1),
    description: z.string().trim().nullable().optional(),
    icon: z.string().trim().nullable().optional(),
    color: z.string().trim().nullable().optional(),
    title_field: z
      .object({ key: BoardStableKeySchema.optional(), name: z.string().trim().min(1).optional() })
      .strict()
      .optional(),
    expected_schema_version: z.literal(0),
    confirmed: z.literal(true),
  })
  .strict()
const typeUpdateSchema = z
  .object({
    name_singular: z.string().trim().min(1).optional(),
    name_plural: z.string().trim().min(1).optional(),
    description: z.string().trim().nullable().optional(),
    icon: z.string().trim().nullable().optional(),
    color: z.string().trim().nullable().optional(),
    title_field_id: uuid.nullable().optional(),
    expected_schema_version: z.number().int().positive(),
    confirmed: z.literal(true),
  })
  .strict()
const typeArchiveSchema = z
  .object({ expected_schema_version: z.number().int().positive(), confirmed: z.literal(true) })
  .strict()
const fieldOptionSchema = z
  .object({
    key: BoardStableKeySchema,
    label: z.string().trim().min(1),
    color: z.string().trim().nullable().optional(),
    sort_order: z.number().int().min(0).optional(),
    is_default: z.boolean().optional(),
  })
  .strict()
const fieldCreateSchema = z
  .object({
    key: BoardStableKeySchema,
    name: z.string().trim().min(1),
    description: z.string().trim().nullable().optional(),
    field_type: z.enum(BOARD_ENTITY_FIELD_TYPES_V1),
    scope: z.literal('object').optional(),
    is_required: z.boolean().optional(),
    is_unique: z.boolean().optional(),
    default_value: z.unknown().optional(),
    validation_json: z.record(z.string(), z.unknown()).optional(),
    config_json: z.record(z.string(), z.unknown()).optional(),
    sort_order: z.number().int().min(0).optional(),
    options: z.array(fieldOptionSchema).max(500).optional(),
    expected_schema_version: z.number().int().positive(),
    confirmed: z.literal(true),
  })
  .strict()
const fieldUpdateSchema = z
  .object({
    name: z.string().trim().min(1).optional(),
    description: z.string().trim().nullable().optional(),
    is_required: z.boolean().optional(),
    is_unique: z.boolean().optional(),
    default_value: z.unknown().optional(),
    validation_json: z.record(z.string(), z.unknown()).optional(),
    config_json: z.record(z.string(), z.unknown()).optional(),
    sort_order: z.number().int().min(0).optional(),
    expected_schema_version: z.number().int().positive(),
    confirmed: z.literal(true),
  })
  .strict()
const fieldArchiveSchema = z
  .object({ expected_schema_version: z.number().int().positive(), confirmed: z.literal(true) })
  .strict()
const fieldOptionsSchema = z
  .object({
    expected_schema_version: z.number().int().positive(),
    options: z.array(fieldOptionSchema).max(500),
    confirmed: z.literal(true),
  })
  .strict()
const queryBodySchema = z
  .object({
    query: BoardQuerySchema,
    limit: z.number().int().positive().optional(),
    cursor: z.string().min(1).max(8_192).nullable().optional(),
  })
  .strict()
const recordCreateSchema = z
  .object({
    title: z.string().trim().min(1),
    canonical_key: BoardStableKeySchema.nullable().optional(),
    expected_schema_version: z.number().int().positive(),
    initial_values: z
      .array(
        z
          .object({
            field: z.object({ scope: z.literal('object'), field_id: uuid }).strict(),
            value: BoardFieldValueInputSchema,
          })
          .strict()
      )
      .max(500)
      .optional(),
    initial_relations: z
      .array(
        z
          .object({
            field: z.object({ scope: z.literal('object'), field_id: uuid }).strict(),
            target_object_ref_ids: z.array(uuid).max(500),
          })
          .strict()
      )
      .max(500)
      .optional(),
  })
  .strict()
const recordUpdateSchema = z
  .object({
    expected_record_version: z.string().regex(/^[1-9][0-9]{0,17}$/),
    title: z.string().trim().min(1).optional(),
    canonical_key: BoardStableKeySchema.nullable().optional(),
  })
  .strict()
const recordVersionSchema = z
  .object({ expected_record_version: z.string().regex(/^[1-9][0-9]{0,17}$/) })
  .strict()
const objectValueSetSchema = z
  .object({
    expected_schema_version: z.number().int().positive(),
    expected: z
      .object({ value_id: uuid, value_revision: z.string().regex(/^[1-9][0-9]{0,17}$/) })
      .strict()
      .nullable(),
    value: BoardFieldValueInputSchema.nullable(),
  })
  .strict()
const relationSetSchema = z
  .object({
    target_object_ref_ids: z.array(uuid).max(1000),
    expected_target_object_ref_ids: z.array(uuid).max(1000),
  })
  .strict()
const relationSearchSchema = z
  .object({
    q: z.string().trim().min(1).max(120),
    limit: z.coerce.number().int().min(1).max(50).optional(),
  })
  .strict()
const commentCreateSchema = z
  .object({
    body: z.string().trim().min(1),
    parent_comment_id: uuid.nullable().optional(),
    mentions: z
      .array(
        z
          .object({
            user_profile_id: uuid.nullable().optional(),
            agent_id: uuid.nullable().optional(),
          })
          .strict()
          .refine((mention) => Boolean(mention.user_profile_id) !== Boolean(mention.agent_id))
      )
      .max(100)
      .optional(),
  })
  .strict()
const recordReadQuery = z
  .object({
    include_archived: z
      .preprocess(
        (value) => (value === 'true' ? true : value === 'false' ? false : value),
        z.boolean()
      )
      .optional(),
    include_history: z
      .preprocess(
        (value) => (value === 'true' ? true : value === 'false' ? false : value),
        z.boolean()
      )
      .optional(),
    history_cursor: z.string().max(80).optional(),
  })
  .strict()
const assetSetSchema = z.object({ asset_id: uuid, operation: z.enum(['link', 'unlink']) }).strict()

function sendUnauthorized(reply: FastifyReply) {
  return reply.status(401).send({ error: { message: 'Unauthorized', code: 'UNAUTHORIZED' } })
}

function parse<T>(reply: FastifyReply, schema: z.ZodType<T>, value: unknown): T | null {
  const result = schema.safeParse(value)
  if (result.success) return result.data
  reply
    .status(400)
    .send({ error: { message: 'Invalid request parameters', code: 'VALIDATION_ERROR' } })
  return null
}

function requesterKind(request: FastifyRequest): 'human' | 'agent' | 'system' {
  if (
    request.source === 'chat' ||
    request.source === 'agent' ||
    request.actorTypeHeader === 'ai_employee'
  )
    return 'agent'
  if (request.actorTypeHeader === 'system') return 'system'
  return 'human'
}

function sendOperationError(reply: FastifyReply, error: OperationError) {
  return reply
    .status(error.statusCode)
    .send({ error: { message: error.message, code: error.code } })
}

async function readRecordRefForBoardMembership(
  reply: FastifyReply,
  tenantId: string,
  recordId: string,
  principalId: string
): Promise<string | null> {
  try {
    const detail = await entityValueService.readObjectRecord({
      tenantId,
      recordId,
      requesterKind: 'human',
      principalId,
    })
    if (detail.object_ref_id && detail.record.archived_at === null) return detail.object_ref_id
    throw new OperationError('Object record not found', 'NOT_FOUND', 404)
  } catch (error) {
    if (!(error instanceof OperationError)) throw error
    sendOperationError(reply, error)
    return null
  }
}

function statusForFailure(result: CoreEngineResult): number {
  const details = result.errors[0]?.details as { code?: unknown; statusCode?: unknown } | undefined
  if (details && typeof details.statusCode === 'number') return details.statusCode
  if (result.status === 'denied') return 403
  return result.status === 'success' ? 500 : 400
}

async function runIntent(request: FastifyRequest, intent: Record<string, unknown>, key?: string) {
  if (!request.tenantId || !request.user?.id) return null
  const actorContext = getRequestActorContext(request, 'api')
  return coreEngine.execute(
    {
      source: 'ui',
      lane: 'execution',
      tenant_id: request.tenantId,
      actor: { type: 'user', id: request.user.id },
      raw_intent: intent,
      ...(key ? { idempotency_key: key } : {}),
    },
    { traceId: actorContext.traceId, authenticatedTenantId: request.tenantId, actorContext }
  )
}

function sendIntentOutput(
  reply: FastifyReply,
  result: CoreEngineResult,
  intent: string,
  statusCode: number
) {
  if (result.status !== 'success' || result.execution.status !== 'executed') {
    const failure = result.errors[0]
    const details = failure?.details as { code?: unknown; statusCode?: unknown } | undefined
    return reply.status(statusForFailure(result)).send({
      error: {
        message: failure?.message ?? `Failed to execute ${intent}`,
        code:
          typeof details?.code === 'string' ? details.code : (failure?.code ?? 'MUTATION_FAILED'),
      },
      trace_id: result.trace_id,
    })
  }
  const output = result.data?.find(
    (entry) =>
      entry &&
      typeof entry === 'object' &&
      (entry as { type?: unknown }).type === `${intent}.result`
  )
  if (!output || typeof output !== 'object') {
    return reply.status(500).send({
      error: { message: 'Mutation result missing', code: 'RESULT_MISSING' },
      trace_id: result.trace_id,
    })
  }
  return reply
    .status(statusCode)
    .send(Object.fromEntries(Object.entries(output).filter(([key]) => key !== 'type')))
}

function requestIdempotencyKey(
  request: FastifyRequest,
  reply: FastifyReply
): string | null | undefined {
  const header = request.headers['idempotency-key']
  if (header === undefined) return undefined
  return parse(reply, idempotencyKeySchema, header)
}

async function loadObjectTypeId(
  tenantId: string,
  typeKey: string
): Promise<{ id: string; schema_version: number } | null> {
  const schema = await entitySchemaService.readSchema({ tenantId, boardId: null })
  const type = schema.entity_types.find(
    (candidate) =>
      candidate.entity_type.key === typeKey &&
      candidate.entity_type.entity_kind === 'custom' &&
      candidate.entity_type.status === 'active'
  )
  return type ? { id: type.entity_type.id, schema_version: type.entity_type.schema_version } : null
}

export const objectsRoutes: FastifyPluginAsync = async (fastify: FastifyInstance) => {
  fastify.get(
    '/types',
    { preHandler: [requireAuth], schema: { tags: ['objects'] } },
    async (request, reply) => {
      if (!request.tenantId) return sendUnauthorized(reply)
      try {
        return boardEntitySchemaReadLoaded(
          await entitySchemaService.readSchema({ tenantId: request.tenantId, boardId: null })
        )
      } catch (error) {
        return boardEntitySchemaReadUnavailable(entitySchemaService.rolloutMode, {
          reason: 'dependency_failed',
          detail: error instanceof Error ? `${error.name}: ${error.message}` : String(error),
          code: error instanceof OperationError ? error.code : null,
        })
      }
    }
  )

  fastify.post(
    '/types',
    { preHandler: [requireAuth], schema: { tags: ['objects'] } },
    async (request, reply) => {
      if (!request.tenantId || !request.user?.id) return sendUnauthorized(reply)
      if (!isTenantAdmin(request.user) || requesterKind(request) !== 'human')
        return reply.status(403).send({
          error: {
            message: 'Only a tenant administrator may author object types',
            code: 'POLICY_VIOLATION',
          },
        })
      const body = parse(reply, typeCreateSchema, request.body ?? {})
      if (!body) return reply
      const key = requestIdempotencyKey(request, reply)
      if (key === null) return reply
      const result = await runIntent(
        request,
        { intent: 'boards.entity_types.create', payload: body },
        key ? `boards.entity_types.create:${request.user.id}:${key}` : undefined
      )
      if (!result) return sendUnauthorized(reply)
      return sendIntentOutput(reply, result, 'boards.entity_types.create', 201)
    }
  )

  fastify.patch(
    '/types/:typeId',
    { preHandler: [requireAuth], schema: { tags: ['objects'] } },
    async (request, reply) => {
      if (!request.tenantId || !request.user?.id) return sendUnauthorized(reply)
      if (!isTenantAdmin(request.user) || requesterKind(request) !== 'human')
        return reply.status(403).send({
          error: {
            message: 'Only a tenant administrator may author object types',
            code: 'POLICY_VIOLATION',
          },
        })
      const params = parse(reply, typeIdParams, request.params)
      const body = parse(reply, typeUpdateSchema, request.body ?? {})
      if (!params || !body) return reply
      const key = requestIdempotencyKey(request, reply)
      if (key === null) return reply
      const payload = { ...body, entity_type_id: params.typeId }
      const result = await runIntent(
        request,
        { intent: 'boards.entity_types.update', payload },
        key ? `boards.entity_types.update:${request.user.id}:${params.typeId}:${key}` : undefined
      )
      if (!result) return sendUnauthorized(reply)
      return sendIntentOutput(reply, result, 'boards.entity_types.update', 200)
    }
  )

  fastify.post(
    '/types/:typeId/archive',
    { preHandler: [requireAuth], schema: { tags: ['objects'] } },
    async (request, reply) => {
      if (!request.tenantId || !request.user?.id) return sendUnauthorized(reply)
      if (!isTenantAdmin(request.user) || requesterKind(request) !== 'human')
        return reply.status(403).send({
          error: {
            message: 'Only a tenant administrator may author object types',
            code: 'POLICY_VIOLATION',
          },
        })
      const params = parse(reply, typeIdParams, request.params)
      const body = parse(reply, typeArchiveSchema, request.body ?? {})
      if (!params || !body) return reply
      const key = requestIdempotencyKey(request, reply)
      if (key === null) return reply
      const payload = { ...body, entity_type_id: params.typeId }
      const result = await runIntent(
        request,
        { intent: 'boards.entity_types.archive', payload },
        key ? `boards.entity_types.archive:${request.user.id}:${params.typeId}:${key}` : undefined
      )
      if (!result) return sendUnauthorized(reply)
      return sendIntentOutput(reply, result, 'boards.entity_types.archive', 200)
    }
  )

  fastify.post(
    '/types/:typeId/fields',
    { preHandler: [requireAuth], schema: { tags: ['objects'] } },
    async (request, reply) => {
      if (!request.tenantId || !request.user?.id) return sendUnauthorized(reply)
      if (!isTenantAdmin(request.user) || requesterKind(request) !== 'human')
        return reply.status(403).send({
          error: {
            message: 'Only a tenant administrator may author object fields',
            code: 'POLICY_VIOLATION',
          },
        })
      const params = parse(reply, typeIdParams, request.params)
      const body = parse(reply, fieldCreateSchema, request.body ?? {})
      if (!params || !body) return reply
      const key = requestIdempotencyKey(request, reply)
      if (key === null) return reply
      const { scope: _scope, ...definition } = body
      const payload = {
        ...definition,
        entity_type_id: params.typeId,
        board_id: null,
        scope: 'object' as const,
      }
      const result = await runIntent(
        request,
        { intent: 'boards.fields.create', payload },
        key ? `boards.fields.create:${request.user.id}:${params.typeId}:${key}` : undefined
      )
      if (!result) return sendUnauthorized(reply)
      return sendIntentOutput(reply, result, 'boards.fields.create', 201)
    }
  )

  fastify.patch(
    '/fields/:fieldId',
    { preHandler: [requireAuth], schema: { tags: ['objects'] } },
    async (request, reply) => {
      if (!request.tenantId || !request.user?.id) return sendUnauthorized(reply)
      if (!isTenantAdmin(request.user) || requesterKind(request) !== 'human')
        return reply.status(403).send({
          error: {
            message: 'Only a tenant administrator may author object fields',
            code: 'POLICY_VIOLATION',
          },
        })
      const params = parse(reply, fieldParams, request.params)
      const body = parse(reply, fieldUpdateSchema, request.body ?? {})
      if (!params || !body) return reply
      const key = requestIdempotencyKey(request, reply)
      if (key === null) return reply
      const payload = { ...body, field_id: params.fieldId }
      const result = await runIntent(
        request,
        { intent: 'boards.fields.update', payload },
        key ? `boards.fields.update:${request.user.id}:${params.fieldId}:${key}` : undefined
      )
      if (!result) return sendUnauthorized(reply)
      return sendIntentOutput(reply, result, 'boards.fields.update', 200)
    }
  )

  fastify.post(
    '/fields/:fieldId/archive',
    { preHandler: [requireAuth], schema: { tags: ['objects'] } },
    async (request, reply) => {
      if (!request.tenantId || !request.user?.id) return sendUnauthorized(reply)
      if (!isTenantAdmin(request.user) || requesterKind(request) !== 'human')
        return reply.status(403).send({
          error: {
            message: 'Only a tenant administrator may author object fields',
            code: 'POLICY_VIOLATION',
          },
        })
      const params = parse(reply, fieldParams, request.params)
      const body = parse(reply, fieldArchiveSchema, request.body ?? {})
      if (!params || !body) return reply
      const key = requestIdempotencyKey(request, reply)
      if (key === null) return reply
      const payload = { ...body, field_id: params.fieldId }
      const result = await runIntent(
        request,
        { intent: 'boards.fields.archive', payload },
        key ? `boards.fields.archive:${request.user.id}:${params.fieldId}:${key}` : undefined
      )
      if (!result) return sendUnauthorized(reply)
      return sendIntentOutput(reply, result, 'boards.fields.archive', 200)
    }
  )

  fastify.put(
    '/fields/:fieldId/options',
    { preHandler: [requireAuth], schema: { tags: ['objects'] } },
    async (request, reply) => {
      if (!request.tenantId || !request.user?.id) return sendUnauthorized(reply)
      if (!isTenantAdmin(request.user) || requesterKind(request) !== 'human')
        return reply.status(403).send({
          error: {
            message: 'Only a tenant administrator may author object fields',
            code: 'POLICY_VIOLATION',
          },
        })
      const params = parse(reply, fieldParams, request.params)
      const body = parse(reply, fieldOptionsSchema, request.body ?? {})
      if (!params || !body) return reply
      const key = requestIdempotencyKey(request, reply)
      if (key === null) return reply
      const payload = { ...body, field_id: params.fieldId }
      const result = await runIntent(
        request,
        { intent: 'boards.field_options.replace', payload },
        key ? `boards.field_options.replace:${request.user.id}:${params.fieldId}:${key}` : undefined
      )
      if (!result) return sendUnauthorized(reply)
      return sendIntentOutput(reply, result, 'boards.field_options.replace', 200)
    }
  )

  fastify.post(
    '/types/:typeKey/query',
    { preHandler: [requireAuth], schema: { tags: ['objects'] } },
    async (request, reply) => {
      const tenantId = request.tenantId
      const user = request.user
      const role = request.tenantRole
      if (!tenantId || !user?.id || role === undefined) return sendUnauthorized(reply)
      const params = parse(reply, typeParams, request.params)
      const body = parse(reply, queryBodySchema, request.body ?? {})
      if (!params || !body) return reply
      if (
        body.query.scope.entity_type_key !== params.typeKey ||
        body.query.scope.board_id !== null
      ) {
        return reply.status(400).send({
          error: {
            message: 'Object queries require this type key and board_id:null',
            code: 'VALIDATION_ERROR',
          },
        })
      }
      if (body.query.projection?.fields.some((field) => field.scope !== 'object')) {
        return reply.status(400).send({
          error: {
            message: 'Board-membership fields are not available in an object query',
            code: 'UNKNOWN_FIELD',
          },
        })
      }
      try {
        const result: BoardQueryResultResponse = await boardQueryService.runQuery({
          tenantId,
          principal: {
            id: user.id,
            tenantRole: role,
            isPlatformAdmin: request.isPlatformAdmin === true,
            requesterKind: requesterKind(request),
          },
          query: body.query,
          page: { limit: body.limit, cursor: body.cursor ?? null },
        })
        return boardQueryResultReadLoaded(result)
      } catch (error) {
        if (error instanceof OperationError) return sendOperationError(reply, error)
        throw error
      }
    }
  )

  fastify.post(
    '/types/:typeKey/records',
    { preHandler: [requireAuth], schema: { tags: ['objects'] } },
    async (request, reply) => {
      if (!request.tenantId || !request.user?.id) return sendUnauthorized(reply)
      const params = parse(reply, typeParams, request.params)
      const body = parse(reply, recordCreateSchema, request.body ?? {})
      if (!params || !body) return reply
      const type = await loadObjectTypeId(request.tenantId, params.typeKey)
      if (!type)
        return reply
          .status(404)
          .send({ error: { message: 'Object type not found', code: 'NOT_FOUND' } })
      if (type.schema_version !== body.expected_schema_version)
        return reply.status(409).send({
          error: { message: 'Object schema changed; reload before creating', code: 'CONFLICT' },
        })
      const key = requestIdempotencyKey(request, reply)
      if (key === null) return reply
      const payload = { ...body, entity_type_id: type.id }
      const result = await runIntent(
        request,
        { intent: 'boards.records.create', payload },
        key ? `boards.records.create:${request.user.id}:${params.typeKey}:${key}` : undefined
      )
      if (!result) return sendUnauthorized(reply)
      return sendIntentOutput(reply, result, 'boards.records.create', 201)
    }
  )

  fastify.post(
    '/records/:recordId/boards/:boardId',
    { preHandler: [requireAuth], schema: { tags: ['objects'] } },
    async (request, reply) => {
      if (!request.tenantId || !request.user?.id || requesterKind(request) !== 'human') {
        return reply.status(403).send({
          error: {
            message: 'Only a human user may add an object record to a Board',
            code: 'POLICY_VIOLATION',
          },
        })
      }
      const params = parse(reply, recordBoardParams, request.params)
      if (!params) return reply
      const body = parse(
        reply,
        recordBoardMembershipSchema,
        request.body === undefined ? {} : request.body
      )
      if (!body) return reply
      const objectRefId = await readRecordRefForBoardMembership(
        reply,
        request.tenantId,
        params.recordId,
        request.user.id
      )
      if (!objectRefId) return reply
      const result = await runIntent(request, {
        intent: 'boards.memberships.explicit.set',
        payload: {
          object_ref_id: objectRefId,
          record_id: params.recordId,
          board_id: params.boardId,
          effect: body.effect,
        },
      })
      if (!result) return sendUnauthorized(reply)
      return sendIntentOutput(reply, result, 'boards.memberships.explicit.set', 200)
    }
  )

  fastify.delete(
    '/records/:recordId/boards/:boardId',
    { preHandler: [requireAuth], schema: { tags: ['objects'] } },
    async (request, reply) => {
      if (!request.tenantId || !request.user?.id || requesterKind(request) !== 'human') {
        return reply.status(403).send({
          error: {
            message: 'Only a human user may clear an object record Board membership',
            code: 'POLICY_VIOLATION',
          },
        })
      }
      const params = parse(reply, recordBoardParams, request.params)
      if (!params) return reply
      const objectRefId = await readRecordRefForBoardMembership(
        reply,
        request.tenantId,
        params.recordId,
        request.user.id
      )
      if (!objectRefId) return reply
      const result = await runIntent(request, {
        intent: 'boards.memberships.explicit.clear',
        payload: {
          object_ref_id: objectRefId,
          record_id: params.recordId,
          board_id: params.boardId,
        },
      })
      if (!result) return sendUnauthorized(reply)
      return sendIntentOutput(reply, result, 'boards.memberships.explicit.clear', 200)
    }
  )

  fastify.get(
    '/records/:recordId',
    { preHandler: [requireAuth], schema: { tags: ['objects'] } },
    async (request, reply) => {
      if (!request.tenantId) return sendUnauthorized(reply)
      const params = parse(reply, recordParams, request.params)
      const query = parse(reply, recordReadQuery, request.query ?? {})
      if (!params || !query) return reply
      try {
        return await entityValueService.readObjectRecord({
          tenantId: request.tenantId,
          recordId: params.recordId,
          includeArchived: query.include_archived === true,
          includeHistory: query.include_history === true,
          historyCursor: query.history_cursor,
          requesterKind: requesterKind(request),
          principalId: request.user?.id,
        })
      } catch (error) {
        if (error instanceof OperationError) return sendOperationError(reply, error)
        throw error
      }
    }
  )

  fastify.patch(
    '/records/:recordId',
    { preHandler: [requireAuth], schema: { tags: ['objects'] } },
    async (request, reply) => {
      if (!request.tenantId || !request.user?.id) return sendUnauthorized(reply)
      const params = parse(reply, recordParams, request.params)
      const body = parse(reply, recordUpdateSchema, request.body ?? {})
      if (!params || !body) return reply
      const key = requestIdempotencyKey(request, reply)
      if (key === null) return reply
      const payload = { ...body, record_id: params.recordId }
      const result = await runIntent(
        request,
        { intent: 'boards.records.update', payload },
        key ? `boards.records.update:${request.user.id}:${params.recordId}:${key}` : undefined
      )
      if (!result) return sendUnauthorized(reply)
      return sendIntentOutput(reply, result, 'boards.records.update', 200)
    }
  )

  for (const operation of ['archive', 'restore'] as const) {
    const intent = `boards.records.${operation}`
    fastify.post(
      `/records/:recordId/${operation}`,
      { preHandler: [requireAuth], schema: { tags: ['objects'] } },
      async (request, reply) => {
        if (!request.tenantId || !request.user?.id) return sendUnauthorized(reply)
        const params = parse(reply, recordParams, request.params)
        const body = parse(reply, recordVersionSchema, request.body ?? {})
        if (!params || !body) return reply
        const key = requestIdempotencyKey(request, reply)
        if (key === null) return reply
        const payload = { ...body, record_id: params.recordId }
        const result = await runIntent(
          request,
          { intent, payload },
          key ? `${intent}:${request.user.id}:${params.recordId}:${key}` : undefined
        )
        if (!result) return sendUnauthorized(reply)
        return sendIntentOutput(reply, result, intent, 200)
      }
    )
  }

  fastify.put(
    '/records/:recordId/values/:fieldId',
    { preHandler: [requireAuth], schema: { tags: ['objects'] } },
    async (request, reply) => {
      if (!request.tenantId || !request.user?.id) return sendUnauthorized(reply)
      const params = parse(
        reply,
        z.object({ recordId: uuid, fieldId: uuid }).strict(),
        request.params
      )
      const body = parse(reply, objectValueSetSchema, request.body ?? {})
      if (!params || !body) return reply
      let detail
      try {
        detail = await entityValueService.readObjectRecord({
          tenantId: request.tenantId,
          recordId: params.recordId,
          requesterKind: 'human',
          principalId: request.user.id,
        })
      } catch (error) {
        if (error instanceof OperationError) return sendOperationError(reply, error)
        throw error
      }
      if (!detail.object_ref_id || detail.record.archived_at !== null)
        return reply
          .status(404)
          .send({ error: { message: 'Object record not found', code: 'NOT_FOUND' } })
      const key = requestIdempotencyKey(request, reply)
      if (key === null) return reply
      const payload = {
        object_ref_id: detail.object_ref_id,
        field_id: params.fieldId,
        expected: body.expected,
        expected_schema_version: body.expected_schema_version,
        value: body.value,
      }
      const result = await runIntent(
        request,
        { intent: 'boards.values.set', payload },
        key
          ? `boards.values.set:${request.user.id}:${params.recordId}:${params.fieldId}:${key}`
          : undefined
      )
      if (!result) return sendUnauthorized(reply)
      return sendIntentOutput(reply, result, 'boards.values.set', 200)
    }
  )

  fastify.get(
    '/records/:recordId/relations/:fieldId/targets',
    { preHandler: [requireAuth], schema: { tags: ['objects'] } },
    async (request, reply) => {
      if (!request.tenantId) return sendUnauthorized(reply)
      const params = parse(reply, relationParams, request.params)
      const query = parse(reply, relationSearchSchema, request.query ?? {})
      if (!params || !query) return reply
      try {
        const detail = await entityValueService.readObjectRecord({
          tenantId: request.tenantId,
          recordId: params.recordId,
          requesterKind: requesterKind(request),
          principalId: request.user?.id,
        })
        if (
          !detail.object_ref_id ||
          !detail.relation_targets?.some((field) => field.field_id === params.fieldId)
        )
          return reply
            .status(404)
            .send({ error: { message: 'Relation field not found', code: 'NOT_FOUND' } })
        return {
          targets: await entityValueService.searchRelationTargets({
            tenantId: request.tenantId,
            fieldId: params.fieldId,
            sourceObjectRefId: detail.object_ref_id,
            query: query.q,
            limit: query.limit ?? 20,
          }),
        }
      } catch (error) {
        if (error instanceof OperationError) return sendOperationError(reply, error)
        throw error
      }
    }
  )

  fastify.put(
    '/records/:recordId/relations/:fieldId',
    { preHandler: [requireAuth], schema: { tags: ['objects'] } },
    async (request, reply) => {
      if (!request.tenantId || !request.user?.id) return sendUnauthorized(reply)
      const params = parse(reply, relationParams, request.params)
      const body = parse(reply, relationSetSchema, request.body ?? {})
      if (!params || !body) return reply
      let detail
      try {
        detail = await entityValueService.readObjectRecord({
          tenantId: request.tenantId,
          recordId: params.recordId,
          requesterKind: 'human',
          principalId: request.user.id,
        })
      } catch (error) {
        if (error instanceof OperationError) return sendOperationError(reply, error)
        throw error
      }
      const current = detail.relation_targets?.find((field) => field.field_id === params.fieldId)
      if (!detail.object_ref_id || !current)
        return reply
          .status(404)
          .send({ error: { message: 'Relation field not found', code: 'NOT_FOUND' } })
      const currentTargetIds = current.targets.map((target) => target.object_ref_id)
      if (
        currentTargetIds.length !== body.expected_target_object_ref_ids.length ||
        currentTargetIds.some((id) => !body.expected_target_object_ref_ids.includes(id))
      )
        return reply.status(409).send({
          error: {
            message: 'Relation changed; reload before writing',
            code: 'BOARD_RELATION_CONFLICT',
          },
        })
      const key = requestIdempotencyKey(request, reply)
      if (key === null) return reply
      const payload = {
        source_object_ref_id: detail.object_ref_id,
        field_id: params.fieldId,
        target_object_ref_ids: body.target_object_ref_ids,
        expected_target_object_ref_ids: body.expected_target_object_ref_ids,
      }
      const result = await runIntent(
        request,
        { intent: 'boards.relations.set', payload },
        key
          ? `boards.relations.set:${request.user.id}:${params.recordId}:${params.fieldId}:${key}`
          : undefined
      )
      if (!result) return sendUnauthorized(reply)
      return sendIntentOutput(reply, result, 'boards.relations.set', 200)
    }
  )

  fastify.get(
    '/records/:recordId/comments',
    { preHandler: [requireAuth], schema: { tags: ['objects'] } },
    async (request, reply) => {
      if (!request.tenantId || !request.user?.id || requesterKind(request) !== 'human')
        return sendUnauthorized(reply)
      const params = parse(reply, recordParams, request.params)
      if (!params) return reply
      try {
        await entityValueService.readObjectRecord({
          tenantId: request.tenantId,
          recordId: params.recordId,
          requesterKind: 'human',
          principalId: request.user.id,
        })
        return {
          comments: await taskService.listBoardRecordComments(params.recordId, request.tenantId),
        }
      } catch (error) {
        if (error instanceof OperationError) return sendOperationError(reply, error)
        throw error
      }
    }
  )

  fastify.post(
    '/records/:recordId/comments',
    { preHandler: [requireAuth], schema: { tags: ['objects'] } },
    async (request, reply) => {
      if (!request.tenantId || !request.user?.id || requesterKind(request) !== 'human')
        return reply.status(403).send({
          error: {
            message: 'Only a human user may comment on object records',
            code: 'POLICY_VIOLATION',
          },
        })
      const params = parse(reply, recordParams, request.params)
      const body = parse(reply, commentCreateSchema, request.body ?? {})
      if (!params || !body) return reply
      const mentions = [
        ...(body.mentions ?? []).map((mention) => ({
          user_profile_id: mention.user_profile_id ?? null,
          agent_id: mention.agent_id ?? null,
        })),
        ...(await taskService.resolveCommentMentionsFromBody(request.tenantId, body.body)).map(
          (mention) => ({ user_profile_id: mention.userProfileId, agent_id: mention.agentId })
        ),
      ].filter(
        (mention, index, list) =>
          list.findIndex(
            (candidate) =>
              candidate.user_profile_id === mention.user_profile_id &&
              candidate.agent_id === mention.agent_id
          ) === index
      )
      try {
        await entityValueService.readObjectRecord({
          tenantId: request.tenantId,
          recordId: params.recordId,
          requesterKind: 'human',
          principalId: request.user.id,
        })
      } catch (error) {
        if (error instanceof OperationError) return sendOperationError(reply, error)
        throw error
      }
      const key = requestIdempotencyKey(request, reply)
      if (key === null) return reply
      const payload = {
        record_id: params.recordId,
        body: body.body,
        parent_comment_id: body.parent_comment_id ?? null,
        mentions,
      }
      const result = await runIntent(
        request,
        { intent: 'boards.records.comments.create', payload },
        key
          ? `boards.records.comments.create:${request.user.id}:${params.recordId}:${key}`
          : undefined
      )
      if (!result) return sendUnauthorized(reply)
      return sendIntentOutput(reply, result, 'boards.records.comments.create', 201)
    }
  )

  fastify.get(
    '/records/:recordId/assets',
    { preHandler: [requireAuth], schema: { tags: ['objects'] } },
    async (request, reply) => {
      if (!request.tenantId || !request.user?.id || requesterKind(request) !== 'human')
        return reply.status(403).send({
          error: {
            message: 'Only a human user may read object record assets',
            code: 'POLICY_VIOLATION',
          },
        })
      const params = parse(reply, recordParams, request.params)
      if (!params) return reply
      try {
        await entityValueService.readObjectRecord({
          tenantId: request.tenantId,
          recordId: params.recordId,
          requesterKind: 'human',
          principalId: request.user.id,
        })
        const access = await assetService.mailboxAccessForUser(request.tenantId, request.user.id)
        const linked = await assetService.list({
          tenant_id: request.tenantId,
          entity_type: 'custom_entity_record',
          entity_id: params.recordId,
          limit: 100,
          mailbox_access: access,
        })
        return { assets: linked.items, next_cursor: linked.next_cursor }
      } catch (error) {
        if (error instanceof OperationError) return sendOperationError(reply, error)
        throw error
      }
    }
  )

  fastify.post(
    '/records/:recordId/assets',
    { preHandler: [requireAuth], schema: { tags: ['objects'] } },
    async (request, reply) => {
      if (!request.tenantId || !request.user?.id || requesterKind(request) !== 'human')
        return reply.status(403).send({
          error: {
            message: 'Only a human user may change object record assets',
            code: 'POLICY_VIOLATION',
          },
        })
      const params = parse(reply, recordParams, request.params)
      const body = parse(reply, assetSetSchema, request.body ?? {})
      if (!params || !body) return reply
      try {
        await entityValueService.readObjectRecord({
          tenantId: request.tenantId,
          recordId: params.recordId,
          requesterKind: 'human',
          principalId: request.user.id,
        })
      } catch (error) {
        if (error instanceof OperationError) return sendOperationError(reply, error)
        throw error
      }
      const result = await runIntent(request, {
        intent: 'boards.records.assets.set',
        payload: { record_id: params.recordId, asset_id: body.asset_id, operation: body.operation },
      })
      if (!result) return sendUnauthorized(reply)
      return sendIntentOutput(reply, result, 'boards.records.assets.set', 200)
    }
  )
}
