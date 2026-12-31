import { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { z } from 'zod'
import { getDatabase } from '../config/database'
import { ConnectionRepository } from '../connectors/ConnectionRepository'
import { requireAuth } from '../middleware/auth'
import { requireWorkspaceIntegrationCredentials } from '../middleware/settingsCapabilities'
import { requestConnectionUseAuthorizer, requestConnectorContext } from './connections'
import { integrationAccountService } from '../services/IntegrationAccountService'
import { universalConnectorService } from '../services/uconnector/UniversalConnectorService'
import { OwnStepRefusedError } from '../services/GuestAccessService'
import { redactSensitiveErrorMessage, redactSensitiveForLog } from '../services/logging/SensitiveLogRedaction'
import { universalConnectorSetupAssistantService } from '../services/uconnector/UniversalConnectorSetupAssistantService'
import {
  UconnectorWriteAuthorizationError,
  uconnectorWriteAuthorizationService,
} from './UconnectorWriteAuthorizationService'

const authModeSchema = z.enum(['api_key_header', 'api_key_query', 'bearer', 'none'])
const statusSchema = z.enum(['draft', 'connected', 'error', 'paused'])
const JSON_IMPORT_BODY_LIMIT_BYTES = 30 * 1024 * 1024

const connectionCreateSchema = z.object({
  display_name: z.string().trim().min(1).max(160),
  base_url: z.string().trim().url(),
  auth_mode: authModeSchema,
  auth_header_name: z.string().trim().max(120).nullable().optional(),
  auth_query_param_name: z.string().trim().max(120).nullable().optional(),
  auth_value_template: z.string().trim().max(200).nullable().optional(),
  api_key: z.string().trim().min(1).nullable().optional(),
  openapi_url: z.string().trim().url().nullable().optional(),
  postman_url: z.string().trim().url().nullable().optional(),
  docs_url: z.string().trim().url().nullable().optional(),
  mcp_url: z.string().trim().url().nullable().optional(),
  hat_ids: z.array(z.string().uuid()).optional(),
})

const connectionUpdateSchema = connectionCreateSchema
  .partial()
  .extend({
    status: statusSchema.optional(),
    reads_enabled: z.boolean().optional(),
    expected_read_authorization_revision: z.number().int().min(0).optional(),
    writes_enabled: z.boolean().optional(),
    expected_write_authorization_revision: z.number().int().min(0).optional(),
  })
  .superRefine((value, context) => {
    if (value.reads_enabled !== undefined && value.expected_read_authorization_revision === undefined) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['expected_read_authorization_revision'],
        message: 'An exact expected read authorization revision is required.',
      })
    }
    if (
      value.writes_enabled !== undefined &&
      value.expected_write_authorization_revision === undefined
    ) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['expected_write_authorization_revision'],
        message: 'An exact expected write authorization revision is required.',
      })
    }
  })

const paramsSchema = z.object({
  id: z.string().uuid(),
})

const resourceParamsSchema = z.object({
  id: z.string().uuid(),
  resourceKey: z.string().trim().min(1),
})

const writeRequestParamsSchema = z.object({
  writeRequestId: z.string().uuid(),
})

const recordParamsSchema = z.object({
  recordId: z.string().uuid(),
})

const operationParamsSchema = resourceParamsSchema.extend({
  operationRole: z.enum(['create', 'update', 'comment', 'delete']),
})

const previewQuerySchema = z.object({
  resource: z.string().trim().min(1),
  limit: z.coerce.number().int().min(1).max(50).optional(),
})

const governedWriteOperationRoleSchema = z.enum(['create', 'update', 'comment', 'delete'])
const legacyWriteOperationRoleSchema = z.enum(['create', 'update', 'comment'])
const httpMethodSchema = z.enum(['GET', 'POST', 'PUT', 'PATCH', 'DELETE'])

const operationBindingSchema = z.object({
  method: httpMethodSchema,
  path_template: z.string().trim().min(1).max(500),
  response_root_path: z.string().trim().max(160).nullable().optional(),
})

const fieldMapSchema = z.object({
  field_key: z.string().trim().min(1).max(120),
  external_path: z.string().trim().min(1).max(240),
  display_name: z.string().trim().max(160).nullable().optional(),
  value_type: z
    .enum([
      'string',
      'number',
      'boolean',
      'date',
      'datetime',
      'currency',
      'array',
      'object',
      'json',
    ])
    .optional(),
  direction: z.enum(['read', 'write', 'both']).optional(),
  required_for_write: z.boolean().optional(),
})

const syncProfileSchema = z.object({
  date_start_param: z.string().trim().max(120).nullable().optional(),
  date_end_param: z.string().trim().max(120).nullable().optional(),
  page_param: z.string().trim().max(120).nullable().optional(),
  page_size_param: z.string().trim().max(120).nullable().optional(),
  page_size: z.number().int().min(1).max(500).nullable().optional(),
  response_root_path: z.string().trim().max(160).nullable().optional(),
  max_pages: z.number().int().min(1).max(500).nullable().optional(),
  config_json: z
    .object({
      pagination_mode: z.enum(['none', 'page', 'offset', 'cursor', 'next_url']).optional(),
      page_start: z.number().int().nullable().optional(),
      page_step: z.number().int().min(1).nullable().optional(),
      offset_param: z.string().trim().max(120).nullable().optional(),
      offset_start: z.number().int().min(0).nullable().optional(),
      offset_step: z.number().int().min(1).nullable().optional(),
      cursor_param: z.string().trim().max(120).nullable().optional(),
      cursor_start: z.string().trim().max(500).nullable().optional(),
      cursor_response_path: z.string().trim().max(240).nullable().optional(),
      next_cursor_path: z.string().trim().max(240).nullable().optional(),
      next_url_path: z.string().trim().max(240).nullable().optional(),
      remote_estimated_count: z.number().int().min(0).nullable().optional(),
      remote_count_source: z.string().trim().max(160).nullable().optional(),
    })
    .passthrough()
    .nullable()
    .optional(),
})

const activateResourceSchema = z.object({
  external_id_path: z.string().trim().min(1).max(240),
  display_path: z.string().trim().max(240).nullable().optional(),
  date_filter_path: z.string().trim().max(240).nullable().optional(),
  object_type: z.string().trim().max(180).nullable().optional(),
  operations: z
    .object({
      list: operationBindingSchema.nullable().optional(),
      get: operationBindingSchema.nullable().optional(),
      create: operationBindingSchema.nullable().optional(),
      update: operationBindingSchema.nullable().optional(),
      comment: operationBindingSchema.nullable().optional(),
      delete: operationBindingSchema.nullable().optional(),
    })
    .optional(),
  field_maps: z.array(fieldMapSchema).max(120).optional(),
  sync_profile: syncProfileSchema.nullable().optional(),
})

const syncResourceSchema = z.object({
  window_start: z.string().trim().nullable().optional(),
  window_end: z.string().trim().nullable().optional(),
  max_pages: z.number().int().min(1).max(500).nullable().optional(),
  page_size: z.number().int().min(1).max(500).nullable().optional(),
  resume_run_id: z.string().uuid().optional(),
})

const syncRunParamsSchema = z.object({
  syncRunId: z.string().uuid(),
})

const recordsListQuerySchema = z.object({
  search: z.string().trim().max(160).nullable().optional(),
  limit: z.coerce.number().int().min(1).max(500).optional(),
  offset: z.coerce.number().int().min(0).optional(),
})

const writeRequestCreateSchema = z.object({
  operation_role: legacyWriteOperationRoleSchema,
  record_id: z.string().uuid().nullable().optional(),
  target_external_id: z.string().trim().max(240).nullable().optional(),
  idempotency_key: z.string().trim().max(160).nullable().optional(),
  payload_json: z.record(z.string(), z.any()),
})

const recordQueryFilterSchema = z.object({
  field_key: z.string().trim().min(1).max(120),
  operator: z.enum(['eq', 'contains', 'gt', 'gte', 'lt', 'lte', 'is_empty', 'not_empty']),
  value: z.union([z.string(), z.number(), z.boolean()]).nullable().optional(),
})

const recordsPostQuerySchema = z.object({
  search: z.string().trim().max(160).nullable().optional(),
  filters: z.array(recordQueryFilterSchema).max(20).optional(),
  sort: z
    .object({
      field_key: z.string().trim().min(1).max(120).nullable().optional(),
      direction: z.enum(['asc', 'desc']).optional(),
    })
    .nullable()
    .optional(),
  limit: z.number().int().min(1).max(500).nullable().optional(),
  offset: z.number().int().min(0).nullable().optional(),
})

const writeRequestPreviewSchema = z.object({
  record_id: z.string().uuid().nullable().optional(),
  target_external_id: z.string().trim().max(240).nullable().optional(),
  payload_json: z.record(z.string(), z.any()),
})

const writeProposalSchema = z
  .object({
    operation_role: governedWriteOperationRoleSchema,
    intent: z.string().trim().min(1).max(2000),
    record_id: z.string().uuid().nullable().optional(),
    target_external_id: z.string().trim().max(240).nullable().optional(),
    known_fields: z.record(z.string(), z.any()).nullable().optional(),
  })
  .superRefine((value, ctx) => {
    if (value.operation_role === 'delete' && !value.record_id && !value.target_external_id) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['target_external_id'],
        message: 'Deletion requires an exact record id or external target id.',
      })
    }
  })

const setupRunCreateSchema = z.object({
  connection_id: z.string().uuid().nullable().optional(),
  display_name: z.string().trim().min(1).max(160),
  base_url: z.string().trim().url(),
  api_key: z.string().trim().min(1).nullable().optional(),
  auth_mode: authModeSchema.optional(),
  auth_header_name: z.string().trim().max(120).nullable().optional(),
  auth_query_param_name: z.string().trim().max(120).nullable().optional(),
  auth_value_template: z.string().trim().max(200).nullable().optional(),
  target_use_case: z.string().trim().max(500).nullable().optional(),
  openapi_url: z.string().trim().url().nullable().optional(),
  postman_url: z.string().trim().url().nullable().optional(),
  docs_url: z.string().trim().url().nullable().optional(),
  mcp_url: z.string().trim().url().nullable().optional(),
  hat_ids: z.array(z.string().uuid()).optional(),
  static_headers_json: z
    .record(z.string(), z.union([z.string(), z.number(), z.boolean()]))
    .nullable()
    .optional(),
}).superRefine((value, context) => {
  if (value.auth_mode === 'none' && value.api_key) {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['api_key'],
      message: 'A keyless connection must not include an API key.',
      params: { code: 'KEYLESS_CONNECTION_REJECTS_KEY' },
    })
  }
  if (value.auth_mode !== 'none' && !value.connection_id && !value.api_key) {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['api_key'],
      message: 'An API key is required for a new connection.',
    })
  }
})

const resourceListQuerySchema = z.object({
  include_superseded: z.enum(['true', 'false']).optional(),
})

const setupRunParamsSchema = z.object({
  setupRunId: z.string().uuid(),
})

const setupRunApplySchema = z.object({
  selected_resource_keys: z.array(z.string().trim().min(1)).nullable().optional(),
})

const recipeImportSchema = z.object({
  recipe: z.record(z.string(), z.any()),
  display_name: z.string().trim().min(1).max(160).nullable().optional(),
  base_url: z.string().trim().url().nullable().optional(),
  api_key: z.string().trim().min(1).nullable().optional(),
  hat_ids: z.array(z.string().uuid()).optional(),
  apply_resource_keys: z.array(z.string().trim().min(1)).nullable().optional(),
})

const connectionBundleImportSchema = z.object({
  schema: z.literal('sara.uconnector.bundle.v1'),
  exported_at: z.string().optional(),
  connections: z.array(z.any()),
})
const legacyLifecycleBodySchema = z.object({
  expected_config_revision: z.number().int().positive().max(Number.MAX_SAFE_INTEGER).optional(),
}).strict()

function getTenantAndActor(request: FastifyRequest): { tenantId: string; actorId: string | null } {
  const tenantId = request.tenantId || request.user?.tenant_id
  if (!tenantId) {
    throw new Error('Active tenant is required')
  }
  return {
    tenantId,
    actorId: request.user?.id ?? null,
  }
}

async function deletedLegacyConnectionIds(tenantId: string, connectionId?: string): Promise<Set<string>> {
  let query = (getDatabase() as any)
    .selectFrom('uconnector_connection as legacy')
    .innerJoin('integration_account as account', (join: any) => join
      .onRef('account.id', '=', 'legacy.canonical_account_id')
      .onRef('account.tenant_id', '=', 'legacy.tenant_id'))
    .select('legacy.id')
    .where('legacy.tenant_id', '=', tenantId)
    .where('account.tenant_id', '=', tenantId)
    .where('account.deleted_at', 'is not', null)
  if (connectionId) query = query.where('legacy.id', '=', connectionId)
  const rows = await query.execute()
  return new Set(rows.map((row: { id: string }) => row.id))
}

async function setupRunConnectionIsVisible(tenantId: string, setupRunId: string): Promise<boolean> {
  const run = await (getDatabase() as any)
    .selectFrom('uconnector_setup_run')
    .select('connection_id')
    .where('tenant_id', '=', tenantId)
    .where('id', '=', setupRunId)
    .executeTakeFirst()
  if (!run) return true

  try {
    await universalConnectorService.getConnection(tenantId, run.connection_id)
    return true
  } catch (error) {
    if (error instanceof Error && error.message === 'Connection not found') return false
    throw error
  }
}

function sendLifecycleError(reply: FastifyReply, error: unknown): FastifyReply {
  const code = (error as { code?: unknown })?.code
  if (code === 'CONNECTION_RESTORE_WINDOW_EXPIRED') {
    return reply.status(410).send({ error: 'The connection restore period has expired.', code })
  }
  if (code === 'CONNECTION_REVISION_CONFLICT') {
    return reply.status(409).send({ error: 'Connection configuration changed; reload and try again.', code })
  }
  if (code === 'CONNECTION_NOT_FOUND' || (error as { statusCode?: unknown })?.statusCode === 404) {
    return reply.status(404).send({ error: 'Connection not found.' })
  }
  return reply.status(503).send({ error: 'Connections are temporarily unavailable.' })
}

function sendError(reply: FastifyReply, error: unknown): FastifyReply {
  const permissionCode = (error as { code?: string })?.code
  if (permissionCode === 'CONNECTION_KEYLESS_WRITES_DISABLED') {
    return reply.status(400).send({ error: (error as Error).message, code: permissionCode })
  }
  if (permissionCode === 'CONNECTION_READ_ACCESS_DISABLED') {
    return reply.status(403).send({ error: (error as Error).message, code: permissionCode })
  }
  if (permissionCode === 'READ_AUTHORIZATION_REVISION_CONFLICT') {
    return reply.status(409).send({ error: (error as Error).message, code: permissionCode })
  }
  if (permissionCode === 'CONNECTION_NOT_FOUND') {
    return reply.status(404).send({ error: 'Connection not found.', code: permissionCode })
  }
  if (error instanceof UconnectorWriteAuthorizationError || error instanceof OwnStepRefusedError) {
    return reply.status(error.statusCode).send({ error: error.message, code: error.code })
  }
  const rawMessage = error instanceof Error ? redactSensitiveErrorMessage(error) : 'Request failed'
  const message = rawMessage.length > 700 ? `${rawMessage.slice(0, 700)}...` : rawMessage
  const code = (error as { code?: unknown })?.code
  if (typeof code === 'string' && [
    'CONNECTION_REVISION_CONFLICT',
    'DISCOVERY_PROPOSAL_STALE',
    'RESOURCE_DISCOVERY_SUPERSEDED',
    'RESOURCE_OPERATION_SUPERSEDED',
    'DISCOVERY_CONFIGURATION_CHANGED',
    'DISCOVERY_SUPERSEDED',
    'OPERATION_EFFECT_REVISION_CONFLICT',
  ].includes(code)) {
    return reply.status(409).send({ error: message, code })
  }
  // Validation and "no usable credential yet" outcomes are client-visible states, never a 500.
  if (error instanceof z.ZodError) {
    if (error.issues.some((issue) =>
      issue.code === 'custom' && issue.params?.code === 'KEYLESS_CONNECTION_REJECTS_KEY'
    )) {
      return reply.status(400).send({
        error: 'A keyless connection must not include an API key.',
        code: 'KEYLESS_CONNECTION_REJECTS_KEY',
      })
    }
    return reply.status(400).send({ error: message, code: 'INVALID_REQUEST' })
  }
  const verificationFailure = /^Protected read verification failed: ([A-Z][A-Z0-9_]+)/.exec(rawMessage)
  if (verificationFailure) {
    return reply.status(422).send({
      error: `The connection could not be verified with a protected read (${verificationFailure[1]}). Check the credential and the base URL, then test the connection again.`,
      code: verificationFailure[1],
    })
  }
  if (/api key is required|requires an api key/i.test(rawMessage)) {
    return reply.status(400).send({ error: message, code: 'CREDENTIALS_REQUIRED' })
  }
  const status = /not found|not activated/i.test(message)
    ? 404
    : /required|invalid|must|blocked|support|secret|credential|too|present/i.test(message)
      ? 400
      : 500
  return reply.status(status).send({ error: message })
}

export async function uconnectorRoutes(fastify: FastifyInstance): Promise<void> {
  fastify.get('/api/uconnector/export', { preHandler: [requireAuth] }, async (request, reply) => {
    try {
      const { tenantId } = getTenantAndActor(request)
      return reply.send(await universalConnectorService.exportConnectionBundle(tenantId))
    } catch (error) {
      request.log.error({ err: redactSensitiveForLog(error) }, 'Failed to export uConnector bundle')
      return sendError(reply, error)
    }
  })

  fastify.post(
    '/api/uconnector/import',
    {
      preHandler: [requireAuth, requireWorkspaceIntegrationCredentials],
      bodyLimit: JSON_IMPORT_BODY_LIMIT_BYTES,
    },
    async (request, reply) => {
      try {
        const { tenantId, actorId } = getTenantAndActor(request)
        const body = connectionBundleImportSchema.parse(request.body)
        return reply
          .status(201)
          .send(await universalConnectorService.importConnectionBundle(tenantId, actorId, body))
      } catch (error) {
        request.log.error({ err: redactSensitiveForLog(error) }, 'Failed to import uConnector bundle')
        return sendError(reply, error)
      }
    }
  )

  fastify.post(
    '/api/uconnector/recipes/import',
    {
      preHandler: [requireAuth, requireWorkspaceIntegrationCredentials],
      bodyLimit: JSON_IMPORT_BODY_LIMIT_BYTES,
    },
    async (request, reply) => {
      try {
        const { tenantId, actorId } = getTenantAndActor(request)
        const body = recipeImportSchema.parse(request.body)
        return reply
          .status(201)
          .send(await universalConnectorSetupAssistantService.importRecipe(tenantId, actorId, body))
      } catch (error) {
        request.log.error({ err: redactSensitiveForLog(error) }, 'Failed to import uConnector recipe')
        return sendError(reply, error)
      }
    }
  )

  fastify.post(
    '/api/uconnector/setup-runs',
    { preHandler: [requireAuth, requireWorkspaceIntegrationCredentials] },
    async (request, reply) => {
      try {
        const { tenantId, actorId } = getTenantAndActor(request)
        const body = setupRunCreateSchema.parse(request.body)
        return reply
          .status(201)
          .send(
            await universalConnectorSetupAssistantService.createSetupRun(tenantId, actorId, body)
          )
      } catch (error) {
        request.log.error({ err: redactSensitiveForLog(error) }, 'Failed to create uConnector setup run')
        return sendError(reply, error)
      }
    }
  )

  fastify.get(
    '/api/uconnector/setup-runs/:setupRunId',
    { preHandler: [requireAuth] },
    async (request, reply) => {
      try {
        const { tenantId } = getTenantAndActor(request)
        const { setupRunId } = setupRunParamsSchema.parse(request.params)
        if (!(await setupRunConnectionIsVisible(tenantId, setupRunId))) {
          return reply.status(404).send({ error: 'Setup run not found.' })
        }
        return reply.send({
          run: await universalConnectorSetupAssistantService.getSetupRun(tenantId, setupRunId),
        })
      } catch (error) {
        request.log.error({ err: redactSensitiveForLog(error) }, 'Failed to get uConnector setup run')
        return sendError(reply, error)
      }
    }
  )

  fastify.post(
    '/api/uconnector/setup-runs/:setupRunId/run',
    { preHandler: [requireAuth, requireWorkspaceIntegrationCredentials] },
    async (request, reply) => {
      try {
        const { tenantId, actorId } = getTenantAndActor(request)
        const { setupRunId } = setupRunParamsSchema.parse(request.params)
        if (!(await setupRunConnectionIsVisible(tenantId, setupRunId))) {
          return reply.status(404).send({ error: 'Setup run not found.' })
        }
        return reply.send({
          run: await universalConnectorSetupAssistantService.runSetupRun(
            tenantId,
            actorId,
            setupRunId
          ),
        })
      } catch (error) {
        request.log.error({ err: redactSensitiveForLog(error) }, 'Failed to run uConnector setup assistant')
        return sendError(reply, error)
      }
    }
  )

  fastify.post(
    '/api/uconnector/setup-runs/:setupRunId/apply',
    { preHandler: [requireAuth, requireWorkspaceIntegrationCredentials] },
    async (request, reply) => {
      try {
        const { tenantId, actorId } = getTenantAndActor(request)
        const { setupRunId } = setupRunParamsSchema.parse(request.params)
        const body = setupRunApplySchema.parse(request.body ?? {})
        if (!(await setupRunConnectionIsVisible(tenantId, setupRunId))) {
          return reply.status(404).send({ error: 'Setup run not found.' })
        }
        return reply.send(
          await universalConnectorSetupAssistantService.applySetupRun(
            tenantId,
            actorId,
            setupRunId,
            body
          )
        )
      } catch (error) {
        request.log.error({ err: redactSensitiveForLog(error) }, 'Failed to apply uConnector setup proposal')
        return sendError(reply, error)
      }
    }
  )

  fastify.get(
    '/api/uconnector/setup-runs/:setupRunId/export/recipe',
    { preHandler: [requireAuth] },
    async (request, reply) => {
      try {
        const { tenantId } = getTenantAndActor(request)
        const { setupRunId } = setupRunParamsSchema.parse(request.params)
        if (!(await setupRunConnectionIsVisible(tenantId, setupRunId))) {
          return reply.status(404).send({ error: 'Setup run not found.' })
        }
        return reply.send(
          await universalConnectorSetupAssistantService.exportRecipe(tenantId, setupRunId)
        )
      } catch (error) {
        request.log.error({ err: redactSensitiveForLog(error) }, 'Failed to export uConnector recipe')
        return sendError(reply, error)
      }
    }
  )

  fastify.get(
    '/api/uconnector/setup-runs/:setupRunId/export/trace.jsonl',
    { preHandler: [requireAuth] },
    async (request, reply) => {
      try {
        const { tenantId } = getTenantAndActor(request)
        const { setupRunId } = setupRunParamsSchema.parse(request.params)
        if (!(await setupRunConnectionIsVisible(tenantId, setupRunId))) {
          return reply.status(404).send({ error: 'Setup run not found.' })
        }
        const text = await universalConnectorSetupAssistantService.exportTraceJsonl(
          tenantId,
          setupRunId
        )
        return reply.type('application/x-ndjson').send(text)
      } catch (error) {
        request.log.error({ err: redactSensitiveForLog(error) }, 'Failed to export uConnector trace')
        return sendError(reply, error)
      }
    }
  )

  fastify.get(
    '/api/uconnector/connections/:id/setup-runs',
    { preHandler: [requireAuth] },
    async (request, reply) => {
      try {
        const { tenantId } = getTenantAndActor(request)
        const { id } = paramsSchema.parse(request.params)
        try {
          await universalConnectorService.getConnection(tenantId, id)
        } catch (error) {
          if (error instanceof Error && error.message === 'Connection not found') {
            return reply.status(404).send({ error: 'Connection not found.' })
          }
          throw error
        }
        return reply.send({
          runs: await universalConnectorSetupAssistantService.listSetupRunsForConnection(
            tenantId,
            id
          ),
        })
      } catch (error) {
        request.log.error({ err: redactSensitiveForLog(error) }, 'Failed to list uConnector setup runs')
        return sendError(reply, error)
      }
    }
  )

  fastify.get(
    '/api/uconnector/providers',
    { preHandler: [requireAuth] },
    async (_request, reply) => {
      return reply.send(await universalConnectorService.getProviders())
    }
  )

  fastify.get(
    '/api/uconnector/connections',
    { preHandler: [requireAuth] },
    async (request, reply) => {
      try {
        const { tenantId } = getTenantAndActor(request)
        const deletedIds = await deletedLegacyConnectionIds(tenantId)
        return reply.send({
          connections: (await universalConnectorService.listConnections(tenantId))
            .filter((connection) => !deletedIds.has(connection.id)),
          mcp_setup_available: true,
        })
      } catch (error) {
        request.log.error({ err: redactSensitiveForLog(error) }, 'Failed to list uConnector connections')
        return sendError(reply, error)
      }
    }
  )

  fastify.post(
    '/api/uconnector/connections',
    { preHandler: [requireAuth, requireWorkspaceIntegrationCredentials] },
    async (request, reply) => {
      try {
        const { tenantId, actorId } = getTenantAndActor(request)
        const body = connectionCreateSchema.parse(request.body)
        const connection = await universalConnectorService.createConnection(tenantId, actorId, body)
        return reply.status(201).send({ connection })
      } catch (error) {
        request.log.error({ err: redactSensitiveForLog(error) }, 'Failed to create uConnector connection')
        return sendError(reply, error)
      }
    }
  )

  fastify.get(
    '/api/uconnector/connections/:id',
    { preHandler: [requireAuth] },
    async (request, reply) => {
      try {
        const { tenantId } = getTenantAndActor(request)
        const { id } = paramsSchema.parse(request.params)
        if ((await deletedLegacyConnectionIds(tenantId, id)).has(id)) {
          return reply.status(404).send({ error: 'Connection not found.' })
        }
        return reply.send({
          connection: await universalConnectorService.getConnection(tenantId, id),
        })
      } catch (error) {
        request.log.error({ err: redactSensitiveForLog(error) }, 'Failed to get uConnector connection')
        return sendError(reply, error)
      }
    }
  )

  fastify.patch(
    '/api/uconnector/connections/:id',
    { preHandler: [requireAuth, requireWorkspaceIntegrationCredentials] },
    async (request, reply) => {
      try {
        const { tenantId, actorId } = getTenantAndActor(request)
        const { id } = paramsSchema.parse(request.params)
        const body = connectionUpdateSchema.parse(request.body)
        if (body.reads_enabled !== undefined) {
          const allowed = request.isPlatformAdmin === true || request.user?.is_platform_admin === true ||
            request.tenantRole === 'admin' || request.user?.tenant_role === 'admin' || request.user?.role === 'admin'
          if (!allowed) return reply.status(403).send({ error: 'Forbidden - tenant admin required' })
          const readKeys = new Set(['reads_enabled', 'expected_read_authorization_revision'])
          if (Object.keys(body).some((key) => !readKeys.has(key))) {
            return reply.status(400).send({ error: 'Read authorization changes cannot be mixed with connection updates.' })
          }
          const context = requestConnectorContext(request)
          if (!actorId || !context || context.tenant_id !== tenantId ||
              context.principal.kind !== 'human' || context.principal.id !== actorId ||
              context.principal.on_behalf_of_user_id !== null) {
            return reply.status(401).send({ error: 'Authenticated actor context is required.' })
          }
          const revision = await new ConnectionRepository(getDatabase() as any).compareAndSetLegacyReadAuthorization({
            context, tenantId, actorId, connectionId: id,
            enabled: body.reads_enabled, expectedRevision: body.expected_read_authorization_revision!,
          })
          if (revision === null) {
            return reply.status(409).send({
              error: 'Read authorization changed; reload the connection and try again.',
              code: 'READ_AUTHORIZATION_REVISION_CONFLICT',
            })
          }
          return reply.send({ connection: await universalConnectorService.getConnection(tenantId, id) })
        }
        if (body.writes_enabled !== undefined) {
          const allowed =
            request.isPlatformAdmin === true ||
            request.user?.is_platform_admin === true ||
            request.tenantRole === 'admin' ||
            request.user?.tenant_role === 'admin' ||
            request.user?.role === 'admin'
          if (!allowed) {
            return reply.status(403).send({ error: 'Forbidden - tenant admin required' })
          }
          const writeKeys = new Set(['writes_enabled', 'expected_write_authorization_revision'])
          if (Object.keys(body).some((key) => !writeKeys.has(key))) {
            return reply.status(400).send({
              error: 'Write authorization changes cannot be mixed with connection updates.',
            })
          }
          if (!actorId || body.expected_write_authorization_revision === undefined) {
            return reply
              .status(400)
              .send({ error: 'Authenticated actor and revision are required.' })
          }
          const context = requestConnectorContext(request)
          if (
            !context ||
            context.tenant_id !== tenantId ||
            context.principal.kind !== 'human' ||
            context.principal.id !== actorId ||
            context.principal.on_behalf_of_user_id !== null
          ) {
            return reply.status(401).send({ error: 'Authenticated actor context is required.' })
          }
          await uconnectorWriteAuthorizationService.compareAndSet({
            context,
            tenantId,
            actorId,
            connectionId: id,
            enabled: body.writes_enabled,
            expectedRevision: body.expected_write_authorization_revision,
          })
          return reply.send({
            connection: await universalConnectorService.getConnection(tenantId, id),
          })
        }
        const connection = await universalConnectorService.updateConnection(
          tenantId,
          actorId,
          id,
          body
        )
        return reply.send({ connection })
      } catch (error) {
        request.log.error({ err: redactSensitiveForLog(error) }, 'Failed to update uConnector connection')
        return sendError(reply, error)
      }
    }
  )

  fastify.delete(
    '/api/uconnector/connections/:id',
    { preHandler: [requireAuth, requireWorkspaceIntegrationCredentials] },
    async (request, reply) => {
      try {
        const { tenantId } = getTenantAndActor(request)
        const { id } = paramsSchema.parse(request.params)
        const body = legacyLifecycleBodySchema.parse(request.body ?? {})
        const context = requestConnectorContext(request)
        if (!context) return reply.status(401).send({ error: 'Unauthorized' })
        const legacy = await (getDatabase() as any)
          .selectFrom('uconnector_connection')
          .select(['id', 'canonical_account_id'])
          .where('tenant_id', '=', tenantId)
          .where('id', '=', id)
          .executeTakeFirst()
        if (!legacy) {
          return reply.status(404).send({ error: 'Connection not found.' })
        }
        let expectedConfigRevision = body.expected_config_revision ?? 1
        if (legacy.canonical_account_id) {
          const account = await (getDatabase() as any)
            .selectFrom('integration_account')
            .select(['provider', 'scope_type', 'user_id', 'config_revision'])
            .where('tenant_id', '=', tenantId)
            .where('id', '=', legacy.canonical_account_id)
            .executeTakeFirst()
          if (!account || account.provider !== null || account.scope_type !== 'tenant' || account.user_id !== null) {
            return reply.status(404).send({ error: 'Connection not found.' })
          }
          expectedConfigRevision = body.expected_config_revision ?? Number(account.config_revision)
        }
        const deleted = await (integrationAccountService as any).softDeleteGenericConnection({
          context,
          handle: { kind: 'legacy_uconnector', id },
          expectedConfigRevision,
        })
        return reply.send({
          connection: {
            id: deleted.id,
            connector_key: deleted.connector_key,
            scope_type: deleted.scope_type,
            lifecycle: deleted.status,
            config_revision: deleted.config_revision,
          },
          deletion: {
            deleted_at: deleted.deleted_at,
            deleted_by: deleted.deleted_by,
            purge_at: deleted.purge_at,
          },
        })
      } catch (error) {
        request.log.error({ err: redactSensitiveForLog(error) }, 'Failed to delete uConnector connection')
        return sendLifecycleError(reply, error)
      }
    }
  )

  fastify.post(
    '/api/uconnector/connections/:id/test',
    { preHandler: [requireAuth, requireWorkspaceIntegrationCredentials] },
    async (request, reply) => {
      try {
        const { tenantId } = getTenantAndActor(request)
        const { id } = paramsSchema.parse(request.params)
        const context = requestConnectorContext(request)
        if (!context) return reply.status(401).send({ error: 'Unauthorized' })
        return reply.send(await universalConnectorService.testConnection(
          tenantId,
          id,
          context,
          requestConnectionUseAuthorizer(request, { legacyConnectionId: id })
        ))
      } catch (error) {
        request.log.error({ err: redactSensitiveForLog(error) }, 'Failed to test uConnector connection')
        return sendError(reply, error)
      }
    }
  )

  fastify.post(
    '/api/uconnector/connections/:id/discover',
    { preHandler: [requireAuth, requireWorkspaceIntegrationCredentials] },
    async (request, reply) => {
      try {
        const { tenantId, actorId } = getTenantAndActor(request)
        const { id } = paramsSchema.parse(request.params)
        const context = requestConnectorContext(request)
        if (!context) return reply.status(401).send({ error: 'Unauthorized' })
        return reply.send(await universalConnectorService.discoverConnection(
          tenantId,
          actorId,
          id,
          context,
          requestConnectionUseAuthorizer(request, { legacyConnectionId: id })
        ))
      } catch (error) {
        request.log.error({ err: redactSensitiveForLog(error) }, 'Failed to discover uConnector resources')
        return sendError(reply, error)
      }
    }
  )

  fastify.get(
    '/api/uconnector/connections/:id/discovery',
    { preHandler: [requireAuth] },
    async (request, reply) => {
      try {
        const { tenantId } = getTenantAndActor(request)
        const { id } = paramsSchema.parse(request.params)
        return reply.send({
          runs: await universalConnectorService.listDiscoveryRuns(tenantId, id),
        })
      } catch (error) {
        request.log.error({ err: redactSensitiveForLog(error) }, 'Failed to list uConnector discovery runs')
        return sendError(reply, error)
      }
    }
  )

  fastify.post(
    '/api/uconnector/connections/:id/resources/:resourceKey/operation-effects/assess',
    { preHandler: [requireAuth, requireWorkspaceIntegrationCredentials] },
    async (request, reply) => {
      try {
        const { tenantId, actorId } = getTenantAndActor(request)
        const { id, resourceKey } = resourceParamsSchema.parse(request.params)
        if (!actorId) return reply.status(401).send({ error: 'Authenticated actor required.' })
        return reply.send(await universalConnectorService.assessOperationEffects(tenantId, actorId, id, resourceKey))
      } catch (error) { return sendError(reply, error) }
    }
  )

  fastify.patch(
    '/api/uconnector/connections/:id/resources/:resourceKey/operation-effects/authorization',
    { preHandler: [requireAuth, requireWorkspaceIntegrationCredentials] },
    async (request, reply) => {
      try {
        const { tenantId, actorId } = getTenantAndActor(request)
        const { id, resourceKey } = resourceParamsSchema.parse(request.params)
        const body = z.object({
          method: z.union([httpMethodSchema, z.literal('MCP')]), path: z.string().trim().min(1),
          assessment_id: z.string().uuid(), expected_revision: z.number().int().min(0), enabled: z.boolean(),
        }).strict().parse(request.body)
        if (!actorId) return reply.status(401).send({ error: 'Authenticated actor required.' })
        return reply.send(await universalConnectorService.setOperationEffectAuthorization(tenantId, actorId, id, resourceKey, body))
      } catch (error) { return sendError(reply, error) }
    }
  )

  fastify.get(
    '/api/uconnector/connections/:id/resources',
    { preHandler: [requireAuth] },
    async (request, reply) => {
      try {
        const { tenantId } = getTenantAndActor(request)
        const { id } = paramsSchema.parse(request.params)
        return reply.send({
          resources: await universalConnectorService.listResources(tenantId, id, {
            include_superseded: resourceListQuerySchema.parse(request.query).include_superseded === 'true',
          }),
        })
      } catch (error) {
        request.log.error({ err: redactSensitiveForLog(error) }, 'Failed to list uConnector resources')
        return sendError(reply, error)
      }
    }
  )

  fastify.get(
    '/api/uconnector/connections/:id/preview',
    { preHandler: [requireAuth] },
    async (request, reply) => {
      try {
        const { tenantId } = getTenantAndActor(request)
        const { id } = paramsSchema.parse(request.params)
        const query = previewQuerySchema.parse(request.query)
        const context = requestConnectorContext(request)
        if (!context) return reply.status(401).send({ error: 'Unauthorized' })
        return reply.send(
          await universalConnectorService.previewResource(
            tenantId,
            id,
            query.resource,
            query.limit,
            context,
            requestConnectionUseAuthorizer(request, { legacyConnectionId: id })
          )
        )
      } catch (error) {
        request.log.error({ err: redactSensitiveForLog(error) }, 'Failed to preview uConnector resource')
        return sendError(reply, error)
      }
    }
  )

  fastify.get(
    '/api/uconnector/connections/:id/resources/:resourceKey/activation',
    { preHandler: [requireAuth] },
    async (request, reply) => {
      try {
        const { tenantId } = getTenantAndActor(request)
        const { id, resourceKey } = resourceParamsSchema.parse(request.params)
        return reply.send({
          activation: await universalConnectorService.getResourceActivation(
            tenantId,
            id,
            resourceKey
          ),
        })
      } catch (error) {
        request.log.error({ err: redactSensitiveForLog(error) }, 'Failed to get uConnector resource activation')
        return sendError(reply, error)
      }
    }
  )

  fastify.post(
    '/api/uconnector/connections/:id/resources/:resourceKey/activate',
    { preHandler: [requireAuth, requireWorkspaceIntegrationCredentials] },
    async (request, reply) => {
      try {
        const { tenantId, actorId } = getTenantAndActor(request)
        const { id, resourceKey } = resourceParamsSchema.parse(request.params)
        const body = activateResourceSchema.parse(request.body)
        return reply.send({
          activation: await universalConnectorService.activateResource(
            tenantId,
            actorId,
            id,
            resourceKey,
            body
          ),
        })
      } catch (error) {
        request.log.error({ err: redactSensitiveForLog(error) }, 'Failed to activate uConnector resource')
        return sendError(reply, error)
      }
    }
  )

  fastify.post(
    '/api/uconnector/connections/:id/resources/:resourceKey/sync',
    { preHandler: [requireAuth, requireWorkspaceIntegrationCredentials] },
    async (request, reply) => {
      try {
        const { tenantId, actorId } = getTenantAndActor(request)
        const { id, resourceKey } = resourceParamsSchema.parse(request.params)
        const body = syncResourceSchema.parse(request.body ?? {})
        return reply.send(
          await universalConnectorService.syncResource(
            tenantId,
            actorId,
            id,
            resourceKey,
            {
              ...body,
              context: requestConnectorContext(request) ?? undefined,
              authorizeUse: requestConnectionUseAuthorizer(request, { legacyConnectionId: id }),
            }
          )
        )
      } catch (error) {
        request.log.error({ err: redactSensitiveForLog(error) }, 'Failed to sync uConnector resource')
        return sendError(reply, error)
      }
    }
  )

  fastify.get(
    '/api/uconnector/connections/:id/resources/:resourceKey/sync-estimate',
    { preHandler: [requireAuth] },
    async (request, reply) => {
      try {
        const { tenantId } = getTenantAndActor(request)
        const { id, resourceKey } = resourceParamsSchema.parse(request.params)
        return reply.send({
          estimate: await universalConnectorService.estimateSyncResource(tenantId, id, resourceKey),
        })
      } catch (error) {
        request.log.error({ err: redactSensitiveForLog(error) }, 'Failed to estimate uConnector sync')
        return sendError(reply, error)
      }
    }
  )

  fastify.get(
    '/api/uconnector/sync-runs/:syncRunId',
    { preHandler: [requireAuth] },
    async (request, reply) => {
      try {
        const { tenantId } = getTenantAndActor(request)
        const { syncRunId } = syncRunParamsSchema.parse(request.params)
        return reply.send({
          sync_run: await universalConnectorService.getSyncRun(tenantId, syncRunId),
        })
      } catch (error) {
        request.log.error({ err: redactSensitiveForLog(error) }, 'Failed to get uConnector sync run')
        return sendError(reply, error)
      }
    }
  )

  fastify.post(
    '/api/uconnector/sync-runs/:syncRunId/cancel',
    { preHandler: [requireAuth, requireWorkspaceIntegrationCredentials] },
    async (request, reply) => {
      try {
        const { tenantId, actorId } = getTenantAndActor(request)
        const { syncRunId } = syncRunParamsSchema.parse(request.params)
        return reply.send({
          sync_run: await universalConnectorService.cancelSyncRun(tenantId, actorId, syncRunId),
        })
      } catch (error) {
        request.log.error({ err: redactSensitiveForLog(error) }, 'Failed to cancel uConnector sync run')
        return sendError(reply, error)
      }
    }
  )

  fastify.get(
    '/api/uconnector/connections/:id/resources/:resourceKey/records',
    { preHandler: [requireAuth] },
    async (request, reply) => {
      try {
        const { tenantId } = getTenantAndActor(request)
        const { id, resourceKey } = resourceParamsSchema.parse(request.params)
        const query = recordsListQuerySchema.parse(request.query)
        return reply.send(
          await universalConnectorService.queryRecords(tenantId, id, resourceKey, query)
        )
      } catch (error) {
        request.log.error({ err: redactSensitiveForLog(error) }, 'Failed to list uConnector records')
        return sendError(reply, error)
      }
    }
  )

  fastify.post(
    '/api/uconnector/connections/:id/resources/:resourceKey/query',
    { preHandler: [requireAuth] },
    async (request, reply) => {
      try {
        const { tenantId } = getTenantAndActor(request)
        const { id, resourceKey } = resourceParamsSchema.parse(request.params)
        const body = recordsPostQuerySchema.parse(request.body ?? {})
        return reply.send(
          await universalConnectorService.queryRecords(tenantId, id, resourceKey, body)
        )
      } catch (error) {
        request.log.error({ err: redactSensitiveForLog(error) }, 'Failed to query uConnector records')
        return sendError(reply, error)
      }
    }
  )

  fastify.get(
    '/api/uconnector/records/:recordId',
    { preHandler: [requireAuth] },
    async (request, reply) => {
      try {
        const { tenantId } = getTenantAndActor(request)
        const { recordId } = recordParamsSchema.parse(request.params)
        return reply.send(await universalConnectorService.getRecordDetail(tenantId, recordId))
      } catch (error) {
        request.log.error({ err: redactSensitiveForLog(error) }, 'Failed to get uConnector record')
        return sendError(reply, error)
      }
    }
  )

  fastify.get(
    '/api/uconnector/connections/:id/resources/:resourceKey/write-requests',
    { preHandler: [requireAuth] },
    async (request, reply) => {
      try {
        const { tenantId } = getTenantAndActor(request)
        const { id, resourceKey } = resourceParamsSchema.parse(request.params)
        return reply.send({
          write_requests: await universalConnectorService.listWriteRequests(
            tenantId,
            id,
            resourceKey
          ),
        })
      } catch (error) {
        request.log.error({ err: redactSensitiveForLog(error) }, 'Failed to list uConnector write requests')
        return sendError(reply, error)
      }
    }
  )

  fastify.post(
    '/api/uconnector/connections/:id/resources/:resourceKey/write-proposal',
    { preHandler: [requireAuth] },
    async (request, reply) => {
      try {
        const { tenantId } = getTenantAndActor(request)
        const { id, resourceKey } = resourceParamsSchema.parse(request.params)
        const body = writeProposalSchema.parse(request.body)
        return reply.send(
          await universalConnectorService.proposeWritePayload(tenantId, id, resourceKey, body)
        )
      } catch (error) {
        request.log.error({ err: redactSensitiveForLog(error) }, 'Failed to propose uConnector write payload')
        return sendError(reply, error)
      }
    }
  )

  fastify.post(
    '/api/uconnector/connections/:id/resources/:resourceKey/operations/:operationRole/preview',
    { preHandler: [requireAuth] },
    async (request, reply) => {
      try {
        const { tenantId } = getTenantAndActor(request)
        const { id, resourceKey, operationRole } = operationParamsSchema.parse(request.params)
        const body = writeRequestPreviewSchema.parse(request.body)
        return reply.send(
          await universalConnectorService.previewWriteRequest(tenantId, id, resourceKey, {
            operation_role: operationRole,
            ...body,
          })
        )
      } catch (error) {
        request.log.error({ err: redactSensitiveForLog(error) }, 'Failed to preview uConnector write request')
        return sendError(reply, error)
      }
    }
  )

  fastify.post(
    '/api/uconnector/connections/:id/resources/:resourceKey/write-requests',
    { preHandler: [requireAuth] },
    async (request, reply) => {
      try {
        const { tenantId, actorId } = getTenantAndActor(request)
        const { id, resourceKey } = resourceParamsSchema.parse(request.params)
        const body = writeRequestCreateSchema.parse(request.body)
        const writeRequest = await universalConnectorService.createWriteRequest(
          tenantId,
          actorId,
          id,
          resourceKey,
          body
        )
        return reply.status(201).send({ write_request: writeRequest })
      } catch (error) {
        request.log.error({ err: redactSensitiveForLog(error) }, 'Failed to create uConnector write request')
        return sendError(reply, error)
      }
    }
  )

  fastify.post(
    '/api/uconnector/write-requests/:writeRequestId/cancel',
    { preHandler: [requireAuth] },
    async (request, reply) => {
      try {
        const { tenantId, actorId } = getTenantAndActor(request)
        const { writeRequestId } = writeRequestParamsSchema.parse(request.params)
        return reply.send({
          write_request: await universalConnectorService.cancelWriteRequest(
            tenantId,
            actorId,
            writeRequestId
          ),
        })
      } catch (error) {
        request.log.error({ err: redactSensitiveForLog(error) }, 'Failed to cancel uConnector write request')
        return sendError(reply, error)
      }
    }
  )

  fastify.post(
    '/api/uconnector/write-requests/:writeRequestId/approve',
    { preHandler: [requireAuth] },
    async (request, reply) => {
      try {
        const { tenantId, actorId } = getTenantAndActor(request)
        const { writeRequestId } = writeRequestParamsSchema.parse(request.params)
        return reply.send({
          write_request: await universalConnectorService.approveWriteRequest(
            tenantId,
            actorId,
            writeRequestId
          ),
        })
      } catch (error) {
        request.log.error({ err: redactSensitiveForLog(error) }, 'Failed to approve uConnector write request')
        return sendError(reply, error)
      }
    }
  )

  fastify.post(
    '/api/uconnector/write-requests/:writeRequestId/execute',
    { preHandler: [requireAuth] },
    async (request, reply) => {
      try {
        const { tenantId } = getTenantAndActor(request)
        const { writeRequestId } = writeRequestParamsSchema.parse(request.params)
        return reply.send({
          write_request: await universalConnectorService.executeWriteRequest(
            tenantId,
            writeRequestId
          ),
        })
      } catch (error) {
        request.log.error({ err: redactSensitiveForLog(error) }, 'Failed to execute uConnector write request')
        return sendError(reply, error)
      }
    }
  )
}

