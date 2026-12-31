import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import { getDatabase } from '../config/database'
import { requireAuth, setProtectedResponseNoStore } from '../middleware/auth'
import { workspaceCapabilityGranted } from '../middleware/settingsCapabilities'
import { connectionRepository } from '../connectors/ConnectionRepository'
import { connectorAuthFingerprint } from '../connectors/ConnectorAuthFingerprint'
import type { AuthorizedCredentialUse } from '../connectors/ConnectorCredentialResolver'
import { ConnectorDefinitionRepository } from '../connectors/ConnectorDefinitionRepository'
import type { ConnectorContext } from '../connectors/contracts'
import { tenantApiKeyService } from '../services/TenantApiKeyService'
import { universalConnectorService } from '../services/uconnector/UniversalConnectorService'
import { integrationAccountService } from '../services/IntegrationAccountService'
import { connectorOAuthProvider } from '../services/ConnectorOAuthProfiles'
import { integrationSyncService } from '../services/IntegrationSyncService'
import { parseSafeHttpUrl } from '../services/uconnector/urlSafety'

const listQuerySchema = z.object({
  view: z.enum(['active', 'trash']).optional().default('active'),
  cursor: z.string().min(1).max(4096).optional(),
  page_size: z.coerce.number().int().min(1).max(100).optional(),
}).strict()
const detailQuerySchema = z.object({ view: z.enum(['active', 'trash']).optional().default('active') }).strict()
const lifecycleBodySchema = z.object({
  expected_config_revision: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
}).strict()
const canonicalUuidSchema = z
  .string()
  .regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/)
const legacyMapBodySchema = z.object({
  cursor: canonicalUuidSchema.nullable().optional(),
  page_size: z.number().int().min(1).max(100).optional(),
}).strict()
const safeHttpUrlSchema = z.string().trim().url().refine((value) => {
  try { parseSafeHttpUrl(value, 'URL'); return true } catch { return false }
}, 'Only safe HTTP(S) URLs are supported.')
const safeHttpsUrlSchema = z.string().trim().url().refine((value) => {
  try { return parseSafeHttpUrl(value, 'Base URL').protocol === 'https:' } catch { return false }
}, 'Connection base URL must use HTTPS.')

const createConnectionBodySchema = z.object({
  connector_key: z.string().trim().min(1).max(160),
  definition_revision_id: canonicalUuidSchema,
  scope_type: z.enum(['tenant', 'user']),
  display_name: z.string().trim().min(1).max(160),
  base_url: safeHttpsUrlSchema,
  auth_mode: z.enum(['api_key_header', 'api_key_query', 'bearer']),
  auth_header_name: z.string().trim().max(120).nullable().optional(),
  auth_query_param_name: z.string().trim().min(1).max(120).nullable().optional(),
  auth_value_template: z.string().trim().max(200).nullable().optional(),
  api_key: z.string().trim().min(10).optional(),
  openapi_url: safeHttpUrlSchema.nullable().optional(),
  postman_url: safeHttpUrlSchema.nullable().optional(),
  docs_url: safeHttpUrlSchema.nullable().optional(),
  hat_ids: z.array(canonicalUuidSchema).optional(),
}).strict().superRefine((body, context) => {
  if (body.auth_mode === 'api_key_header' && !body.auth_header_name?.trim()) {
    context.addIssue({ code: z.ZodIssueCode.custom, path: ['auth_header_name'], message: 'Auth header name is required.' })
  }
  if (body.auth_header_name && !/^[A-Za-z0-9!#$%&'*+.^_`|~-]+$/.test(body.auth_header_name)) {
    context.addIssue({ code: z.ZodIssueCode.custom, path: ['auth_header_name'], message: 'Invalid auth header name.' })
  }
  if (body.auth_value_template && (/[\r\n]/.test(body.auth_value_template) || !body.auth_value_template.includes('{api_key}'))) {
    context.addIssue({ code: z.ZodIssueCode.custom, path: ['auth_value_template'], message: 'Auth value template must contain {api_key} and no line breaks.' })
  }
})

const metadataPatchBodySchema = z.object({
  expected_config_revision: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  definition_revision_id: canonicalUuidSchema.optional(),
  display_name: z.string().trim().min(1).max(160).optional(),
  openapi_url: safeHttpUrlSchema.nullable().optional(),
  postman_url: safeHttpUrlSchema.nullable().optional(),
  docs_url: safeHttpUrlSchema.nullable().optional(),
  hat_ids: z.array(canonicalUuidSchema).optional(),
}).strict().refine((body) => Object.keys(body).some((key) => key !== 'expected_config_revision'), {
  message: 'At least one connection change is required.',
}).refine((body) => !body.definition_revision_id || Object.keys(body).every((key) =>
  key === 'expected_config_revision' || key === 'definition_revision_id'
), {
  message: 'Definition pinning cannot be mixed with metadata changes.',
})

const resourceActionParamsSchema = z.object({
  id: canonicalUuidSchema,
  resourceKey: z.string().trim().min(1).max(160),
}).strict()

const syncActionBodySchema = z.object({
  window_start: z.string().trim().nullable().optional(),
  window_end: z.string().trim().nullable().optional(),
  max_pages: z.number().int().min(1).max(500).nullable().optional(),
  page_size: z.number().int().min(1).max(500).nullable().optional(),
  resume_run_id: canonicalUuidSchema.optional(),
}).strict()

const actionBodySchema = z.object({}).strict()
const connectionSyncBodySchema = z.union([
  z.object({
    resource_key: z.string().trim().min(1).max(160),
    window_start: z.string().trim().nullable().optional(),
    window_end: z.string().trim().nullable().optional(),
    max_pages: z.number().int().min(1).max(500).nullable().optional(),
    page_size: z.number().int().min(1).max(500).nullable().optional(),
    resume_run_id: canonicalUuidSchema.optional(),
  }).strict(),
  z.object({
    type: z.enum(['calendar', 'contacts', 'email', 'all']),
    background: z.boolean().optional().default(false),
  }).strict(),
])

type ConnectionAccountIdentity = {
  id: string
  user_id: string | null
  provider: string | null
  scope_type: 'user' | 'tenant'
  connector_key: string | null
  connector_definition_revision_id: string | null
  config_revision: number
  status: string
  account_label: string | null
  provider_account_id?: string | null
  provider_tenant_id?: string | null
  deleted_at?: Date | string | null
  deleted_by?: string | null
  purge_at?: Date | string | null
}

function connectionDto(account: ConnectionAccountIdentity) {
  return {
    id: account.id,
    display_name: account.account_label ?? null,
    connector_key: account.connector_key ?? null,
    scope_type: account.scope_type ?? null,
    user_id: account.user_id ?? null,
    lifecycle: account.status ?? null,
    config_revision: Number.isSafeInteger(Number(account.config_revision))
      ? Number(account.config_revision)
      : null,
    connector_definition_revision_id: account.connector_definition_revision_id ?? null,
    provider: account.provider ?? null,
    external_account_id: account.provider_account_id ?? null,
    external_tenant_id: account.provider_tenant_id ?? null,
    external_principal_id: null,
  }
}

function connectionTrashDto(account: ConnectionAccountIdentity) {
  return {
    ...connectionDto(account),
    deletion: {
      deleted_at: account.deleted_at ?? null,
      deleted_by: account.deleted_by ?? null,
      purge_at: account.purge_at ?? null,
    },
  }
}

function requestIdentity(request: FastifyRequest): { tenantId: string; userId: string } | null {
  const tenantId = request.tenantId || request.user?.tenant_id
  const userId = request.user?.id
  if (!tenantId || !userId) return null
  return { tenantId, userId }
}

/** Trust only the identity populated by Core authentication; client body/query IDs are never authority. */
export function requestConnectorContext(request: FastifyRequest): ConnectorContext | null {
  const identity = requestIdentity(request)
  if (!identity || request.user?.id !== identity.userId) return null
  return {
    tenant_id: identity.tenantId,
    principal: { kind: 'human', id: identity.userId, on_behalf_of_user_id: null },
    hat_id: null,
    trace_id: request.id,
    server_run_lineage_id: null,
  }
}

export function requestConnectionUseAuthorizer(
  request: FastifyRequest,
  expected: { accountId?: string; legacyConnectionId?: string }
): (input: AuthorizedCredentialUse) => Promise<void> {
  return async ({ account, context, use }) => {
    const identity = requestIdentity(request)
    const current = requestConnectorContext(request)
    if (
      !identity || !current || use !== 'read' || context.tenant_id !== identity.tenantId ||
      context.principal.kind !== 'human' || context.principal.id !== identity.userId ||
      context.principal.on_behalf_of_user_id !== null || account.tenant_id !== identity.tenantId ||
      context.hat_id !== current.hat_id || context.trace_id !== current.trace_id ||
      context.server_run_lineage_id !== current.server_run_lineage_id ||
      account.provider !== null || (expected.accountId && account.id !== expected.accountId)
    ) {
      throw new Error('CONNECTOR_ACCESS_DENIED: Connection is unavailable for this actor.')
    }
    if (account.scope_type === 'user') {
      if (account.user_id !== identity.userId) {
        throw new Error('CONNECTOR_ACCESS_DENIED: Connection is unavailable for this actor.')
      }
    } else if (account.scope_type === 'tenant') {
      if (account.user_id !== null || !workspaceCapabilityGranted(request, 'workspace.integration_credentials.manage')) {
        throw new Error('CONNECTOR_ACCESS_DENIED: Connection is unavailable for this actor.')
      }
    } else {
      throw new Error('CONNECTOR_ACCESS_DENIED: Connection is unavailable for this actor.')
    }
    if (expected.legacyConnectionId) {
      const mapping = await (getDatabase() as any)
        .selectFrom('uconnector_connection')
        .select('canonical_account_id')
        .where('tenant_id', '=', identity.tenantId)
        .where('id', '=', expected.legacyConnectionId)
        .executeTakeFirst()
      if (!mapping || mapping.canonical_account_id !== account.id) {
        throw new Error('CONNECTOR_ACCESS_DENIED: Connection is unavailable for this actor.')
      }
    }
  }
}

async function loadAccount(tenantId: string, accountId: string): Promise<any | null> {
  return (getDatabase() as any)
    .selectFrom('integration_account')
    .selectAll()
    .where('tenant_id', '=', tenantId)
    .where('id', '=', accountId)
    .executeTakeFirst()
}

async function loadLegacyMapping(tenantId: string, accountId: string): Promise<any | null> {
  return (getDatabase() as any)
    .selectFrom('uconnector_connection')
    .selectAll()
    .where('tenant_id', '=', tenantId)
    .where('canonical_account_id', '=', accountId)
    .executeTakeFirst()
}

function canManageAccount(request: FastifyRequest, scopeType: string): boolean {
  return scopeType === 'user' || workspaceCapabilityGranted(request, 'workspace.integration_credentials.manage')
}

function genericActionError(reply: FastifyReply, error: unknown) {
  const statusCode = (error as { statusCode?: unknown })?.statusCode
  const code = (error as { code?: unknown })?.code
  if (code === 'CONNECTION_EXTERNAL_ACCOUNT_IN_TRASH') {
    return reply.status(409).send({
      error: 'This provider account is already connected in the trash. Restore the existing connection before reconnecting.',
      code,
    })
  }
  if (statusCode === 410 || code === 'CONNECTION_RESTORE_WINDOW_EXPIRED') {
    return reply.status(410).send({ error: 'The connection restore period has expired.', code: 'CONNECTION_RESTORE_WINDOW_EXPIRED' })
  }
  if (statusCode === 404 || code === 'CONNECTION_ARCHIVED' || code === 'CONNECTION_NOT_FOUND') {
    return reply.status(404).send({ error: 'Connection not found.' })
  }
  if (code === 'CONNECTION_REVISION_CONFLICT' || code === 'CONNECTION_NOT_DELETED') {
    const message = code === 'CONNECTION_NOT_DELETED'
      ? 'Connection is not in the trash.'
      : 'Connection configuration changed; reload and try again.'
    return reply.status(409).send({ error: message, code })
  }
  if (statusCode === 409) {
    return reply.status(409).send({ error: 'Connection configuration changed; reload and try again.', code })
  }
  return sendUnavailable(reply)
}

function connectionCursor(createdAt: Date | string, id: string): string {
  const timestamp = createdAt instanceof Date ? createdAt.toISOString() : new Date(createdAt).toISOString()
  return Buffer.from(JSON.stringify({ created_at: timestamp, id })).toString('base64url')
}

async function listTrashPage(input: {
  tenantId: string
  userId: string
  workspaceManager: boolean
  cursor?: string
  pageSize?: number
}) {
  const db = getDatabase() as any
  const size = Math.max(1, Math.min(100, Math.floor(input.pageSize ?? 25)))
  let query = db
    .selectFrom('integration_account as account')
    .innerJoin('uconnector_connection as legacy', (join: any) => join
      .onRef('legacy.canonical_account_id', '=', 'account.id')
      .onRef('legacy.tenant_id', '=', 'account.tenant_id'))
    .select([
      'account.id', 'account.user_id', 'account.provider', 'account.scope_type',
      'account.connector_key', 'account.connector_definition_revision_id',
      'account.config_revision', 'account.status', 'account.account_label',
      'account.provider_account_id', 'account.provider_tenant_id',
      'account.deleted_at', 'account.deleted_by', 'account.purge_at', 'account.created_at',
    ])
    .where('account.tenant_id', '=', input.tenantId)
    .where('legacy.tenant_id', '=', input.tenantId)
    .where('account.provider', 'is', null)
    .where('account.deleted_at', 'is not', null)
    .where((eb: any) => eb.or([
      eb.and([
        eb('account.scope_type', '=', 'user'),
        eb('account.user_id', '=', input.userId),
      ]),
      ...(input.workspaceManager ? [eb.and([
        eb('account.scope_type', '=', 'tenant'),
        eb('account.user_id', 'is', null),
      ])] : []),
    ]))
    .where((eb: any) => eb.or([
      eb('account.connector_key', '=', 'legacy.uconnector'),
      eb('account.connector_definition_revision_id', 'is not', null),
    ]))

  if (input.cursor) {
    const cursor = JSON.parse(Buffer.from(input.cursor, 'base64url').toString('utf8')) as {
      created_at: string
      id: string
    }
    const at = new Date(cursor.created_at)
    query = query.where((eb: any) => eb.or([
      eb('account.created_at', '<', at),
      eb.and([eb('account.created_at', '=', at), eb('account.id', '<', cursor.id)]),
    ]))
  }

  const rows = await query
    .orderBy('account.created_at', 'desc')
    .orderBy('account.id', 'desc')
    .limit(size + 1)
    .execute()
  const hasMore = rows.length > size
  const pageRows = rows.slice(0, size)
  return {
    items: pageRows.map((row: any) => connectionTrashDto(row as ConnectionAccountIdentity)),
    page: {
      has_more: hasMore,
      next_cursor: hasMore && pageRows.length
        ? connectionCursor(pageRows[pageRows.length - 1]!.created_at, pageRows[pageRows.length - 1]!.id)
        : null,
      total_count: null,
      count_complete: false,
      truncated: hasMore,
    },
  }
}

function syncContinuationProjection(value: unknown) {
  const result = value && typeof value === 'object' ? value as Record<string, any> : {}
  const checkpoint = result.checkpoint && typeof result.checkpoint === 'object' ? result.checkpoint : {}
  const resumable = result.resumable === true && checkpoint.resumable === true && checkpoint.terminal === false
  const completionState = ['running', 'partial', 'complete', 'cancelled', 'failed'].includes(result.completion_state)
    ? result.completion_state
    : null
  return {
    continuation_required: resumable,
    resume_available: resumable,
    completion_state: completionState,
  }
}

function genericSyncRunDto(run: any) {
  const result = run.result_json && typeof run.result_json === 'object' ? run.result_json : {}
  const error = run.error_json && typeof run.error_json === 'object' ? run.error_json : null
  const coverage = result.coverage_mode ?? null
  return {
    id: run.id,
    status: run.status,
    sync_status: run.status === 'completed' && coverage === 'partial' ? 'partial' : run.status,
    ...syncContinuationProjection(result),
    coverage_mode: coverage,
    completion_reason: result.completion_reason ?? null,
    record_count: run.record_count ?? null,
    page_count: run.page_count ?? null,
    started_at: run.started_at ?? null,
    completed_at: run.completed_at ?? null,
    error_code: error ? (typeof error.code === 'string' ? error.code : 'SYNC_FAILED') : null,
  }
}

async function workspaceAccountIds(tenantId: string): Promise<string[]> {
  const rows = await (getDatabase() as any)
    .selectFrom('uconnector_connection as legacy')
    .innerJoin('integration_account as account', (join: any) =>
      join
        .onRef('account.id', '=', 'legacy.canonical_account_id')
        .onRef('account.tenant_id', '=', 'legacy.tenant_id')
    )
    .select('account.id as id')
    .where('legacy.tenant_id', '=', tenantId)
    .where('account.tenant_id', '=', tenantId)
    .where('account.provider', 'is', null)
    .where('account.scope_type', '=', 'tenant')
    .where('account.user_id', 'is', null)
    .where('account.deleted_at', 'is', null)
    .where('account.status', '!=', 'revoked')
    .where((eb: any) => eb.or([
      eb('account.connector_key', '=', 'legacy.uconnector'),
      eb('account.connector_definition_revision_id', 'is not', null),
    ]))
    .execute()

  return [...new Set(rows.map((row: { id: string }) => row.id).filter(Boolean))]
}

async function countUnmappedLegacyConnections(tenantId: string): Promise<number> {
  const row = await (getDatabase() as any)
    .selectFrom('uconnector_connection')
    .select((eb: any) => eb.fn.countAll().as('count'))
    .where('tenant_id', '=', tenantId)
    .where('canonical_account_id', 'is', null)
    .executeTakeFirst()

  const count = Number(row?.count)
  if (!Number.isSafeInteger(count) || count < 0) {
    throw new Error('Unmapped legacy connection count is unavailable.')
  }
  return count
}

function isInvalidCursor(error: unknown): boolean {
  return error instanceof Error && error.message === 'Connection page cursor is invalid.'
}

function isWellFormedCursor(cursor: string | undefined): boolean {
  if (!cursor) return true
  try {
    const value = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as {
      created_at?: unknown
      id?: unknown
    }
    return (
      Number.isFinite(new Date(String(value.created_at ?? '')).getTime()) &&
      typeof value.id === 'string' && canonicalUuidSchema.safeParse(value.id).success
    )
  } catch {
    return false
  }
}

function sendUnavailable(reply: FastifyReply) {
  return reply.status(503).send({ error: 'Connections are temporarily unavailable.' })
}

export async function connectionsRoutes(fastify: FastifyInstance): Promise<void> {
  fastify.post(
    '/api/connections/legacy-map',
    {
      onRequest: async (_request, reply) => setProtectedResponseNoStore(reply),
      preHandler: [requireAuth],
    },
    async (request, reply) => {
      const identity = requestIdentity(request)
      if (!identity) return reply.status(401).send({ error: 'Unauthorized' })
      if (!workspaceCapabilityGranted(request, 'workspace.integration_credentials.manage')) {
        return reply.status(403).send({ error: 'Workspace capability required.', code: 'WORKSPACE_CAPABILITY_REQUIRED' })
      }
      const parsed = legacyMapBodySchema.safeParse(request.body ?? {})
      if (!parsed.success) return reply.status(400).send({ error: 'Invalid legacy mapping page request.' })

      try {
        const result = await connectionRepository.mapLegacyPage({
          tenantId: identity.tenantId,
          cursor: parsed.data.cursor,
          pageSize: parsed.data.page_size,
        })
        return reply.send({
          processed: result.processed,
          mapped: result.mapped,
          remaining: result.remaining,
          has_more: result.has_more,
          next_cursor: result.next_cursor,
          truncated: result.truncated,
        })
      } catch {
        return sendUnavailable(reply)
      }
    }
  )

  fastify.get(
    '/api/connections',
    {
      onRequest: async (_request, reply) => setProtectedResponseNoStore(reply),
      preHandler: [requireAuth],
    },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const identity = requestIdentity(request)
      if (!identity) return reply.status(401).send({ error: 'Unauthorized' })

      const parsed = listQuerySchema.safeParse(request.query)
      if (!parsed.success) return reply.status(400).send({ error: 'Invalid connection page request.' })
      if (!isWellFormedCursor(parsed.data.cursor)) {
        return reply.status(400).send({ error: 'Invalid connection page cursor.' })
      }

      try {
        if (parsed.data.view === 'trash') {
          const page = await listTrashPage({
            tenantId: identity.tenantId,
            userId: identity.userId,
            workspaceManager: workspaceCapabilityGranted(request, 'workspace.integration_credentials.manage'),
            cursor: parsed.data.cursor,
            pageSize: parsed.data.page_size,
          })
          return reply.send(page)
        }
        const [workspaceIds, unmappedLegacyCount] = await Promise.all([
          workspaceAccountIds(identity.tenantId),
          countUnmappedLegacyConnections(identity.tenantId),
        ])
        const page = await connectionRepository.listPage({
          tenantId: identity.tenantId,
          accessScope: { userId: identity.userId, workspaceAccountIds: workspaceIds },
          cursor: parsed.data.cursor,
          pageSize: parsed.data.page_size,
        })
        return reply.send({
          items: page.items.map((item) => connectionDto(item as ConnectionAccountIdentity)),
          page: page.page,
          compatibility: {
            unmapped_legacy_count: unmappedLegacyCount,
            mapping_complete: unmappedLegacyCount === 0,
            legacy_connections_url: '/api/uconnector/connections',
          },
        })
      } catch (error) {
        if (isInvalidCursor(error)) return reply.status(400).send({ error: 'Invalid connection page cursor.' })
        return sendUnavailable(reply)
      }
    }
  )

  fastify.get<{ Params: { id: string } }>(
    '/api/connections/:id',
    {
      onRequest: async (_request, reply) => setProtectedResponseNoStore(reply),
      preHandler: [requireAuth],
    },
    async (request, reply) => {
      const identity = requestIdentity(request)
      if (!identity) return reply.status(401).send({ error: 'Unauthorized' })

      const parsedId = canonicalUuidSchema.safeParse(request.params.id)
      if (!parsedId.success) return reply.status(400).send({ error: 'Invalid connection id.' })
      const parsedQuery = detailQuerySchema.safeParse(request.query)
      if (!parsedQuery.success) return reply.status(400).send({ error: 'Invalid connection view.' })

      try {
        const account = await (getDatabase() as any)
          .selectFrom('integration_account')
          .select([
            'id',
            'tenant_id',
            'user_id',
            'provider',
            'scope_type',
            'connector_key',
            'connector_definition_revision_id',
            'config_revision',
            'status',
            'account_label',
            'provider_account_id',
            'provider_tenant_id',
            'deleted_at',
            'deleted_by',
            'purge_at',
          ])
          .where('tenant_id', '=', identity.tenantId)
          .where('id', '=', parsedId.data)
          .executeTakeFirst()

        if (!account) return reply.status(404).send({ error: 'Connection not found.' })

        const personalOwner = account.scope_type === 'user' && account.user_id === identity.userId
        const nativePersonal = account.provider !== null && personalOwner
        let visiblePersonalGeneric = false
        if (
          account.provider === null && personalOwner && account.status !== 'revoked' &&
          account.connector_key !== 'legacy.uconnector' && account.connector_definition_revision_id !== null
        ) {
          const mapping = await (getDatabase() as any)
            .selectFrom('uconnector_connection as legacy')
            .select('legacy.id')
            .where('legacy.tenant_id', '=', identity.tenantId)
            .where('legacy.canonical_account_id', '=', account.id)
            .executeTakeFirst()
          visiblePersonalGeneric = Boolean(mapping)
        }
        let visibleLegacyWorkspace = false
        if (
          account.provider === null &&
          account.scope_type === 'tenant' &&
          account.user_id === null &&
          (account.connector_key === 'legacy.uconnector' ||
            account.connector_definition_revision_id !== null) &&
          account.status !== 'revoked'
        ) {
          const mapping = await (getDatabase() as any)
            .selectFrom('uconnector_connection as legacy')
            .select('legacy.id')
            .where('legacy.tenant_id', '=', identity.tenantId)
            .where('legacy.canonical_account_id', '=', account.id)
            .executeTakeFirst()
          visibleLegacyWorkspace = Boolean(mapping)
        }

        const viewingTrash = parsedQuery.data.view === 'trash'
        if (viewingTrash) {
          const canViewDeletedPersonal = account.scope_type === 'user' && account.user_id === identity.userId
          const canViewDeletedWorkspace = account.scope_type === 'tenant' && account.user_id === null &&
            workspaceCapabilityGranted(request, 'workspace.integration_credentials.manage')
          const trashMapping = account.provider === null
            ? await loadLegacyMapping(identity.tenantId, account.id)
            : null
          if (
            account.provider !== null || account.deleted_at === null ||
            (!canViewDeletedPersonal && !canViewDeletedWorkspace) ||
            !trashMapping ||
            (account.connector_key !== 'legacy.uconnector' && account.connector_definition_revision_id === null)
          ) {
            return reply.status(404).send({ error: 'Connection not found.' })
          }
          return reply.send({ item: connectionTrashDto(account as ConnectionAccountIdentity) })
        }

        if (account.deleted_at !== null || account.status === 'revoked' || (!nativePersonal && !visiblePersonalGeneric && !visibleLegacyWorkspace)) {
          return reply.status(404).send({ error: 'Connection not found.' })
        }

        return reply.send({ item: connectionDto(account as ConnectionAccountIdentity) })
      } catch {
        return sendUnavailable(reply)
      }
    }
  )

  fastify.patch<{ Params: { id: string } }>(
    '/api/connections/:id',
    {
      onRequest: async (_request, reply) => setProtectedResponseNoStore(reply),
      preHandler: [requireAuth],
    },
    async (request, reply) => {
      const identity = requestIdentity(request)
      if (!identity) return reply.status(401).send({ error: 'Unauthorized' })
      const context = requestConnectorContext(request)
      if (!context) return reply.status(401).send({ error: 'Unauthorized' })

      const parsedId = canonicalUuidSchema.safeParse(request.params.id)
      if (!parsedId.success) return reply.status(400).send({ error: 'Invalid connection id.' })
      const parsedBody = metadataPatchBodySchema.safeParse(request.body)
      if (!parsedBody.success) {
        return reply.status(400).send({ error: 'Invalid connection update.' })
      }

      try {
        const account = await loadAccount(identity.tenantId, parsedId.data)
        if (!account || account.provider !== null || account.status === 'revoked' || !canManageAccount(request, account.scope_type)) {
          return reply.status(404).send({ error: 'Connection not found.' })
        }
        await (connectionRepository as any).resolveHandle({
          context,
          handle: { kind: 'integration_account', id: parsedId.data },
          use: 'manage',
        })
        const mapping = await loadLegacyMapping(identity.tenantId, parsedId.data)
        if (!mapping) return reply.status(404).send({ error: 'Connection not found.' })

        if (parsedBody.data.definition_revision_id) {
          const pinned = await (connectionRepository as any).pinGenericDefinition({
            context,
            handle: { kind: 'integration_account', id: parsedId.data },
            expectedConfigRevision: parsedBody.data.expected_config_revision,
            definitionRevisionId: parsedBody.data.definition_revision_id,
          })
          return reply.send({ item: connectionDto(pinned as ConnectionAccountIdentity) })
        }

        const patch: Record<string, unknown> = {}
        const body = parsedBody.data
        if (body.display_name !== undefined) patch.display_name = body.display_name
        for (const key of ['openapi_url', 'postman_url', 'docs_url'] as const) {
          if (body[key] !== undefined) {
            const value = body[key]
            patch[key] = typeof value === 'string'
              ? parseSafeHttpUrl(value, `${key} URL`).toString()
              : value
          }
        }
        if (body.hat_ids !== undefined) patch.hat_ids = body.hat_ids

        const updated = await (connectionRepository as any).updateGenericConnection({
          context,
          handle: { kind: 'integration_account', id: parsedId.data },
          expectedConfigRevision: body.expected_config_revision,
          expectedVerificationFence: {
            credential_api_key_id: mapping.credential_api_key_id ?? null,
            credential_revision: Number(mapping.credential_revision ?? 0),
            auth_config_fingerprint: mapping.auth_config_fingerprint ?? null,
          },
          expectedAuthState: mapping.auth_state ?? null,
          patch,
          ...(body.hat_ids === undefined ? {} : { hatIds: body.hat_ids }),
        })
        return reply.send({ item: connectionDto(updated as ConnectionAccountIdentity) })
      } catch (error) {
        const code = (error as { code?: unknown })?.code
        const message = error instanceof Error ? error.message : ''
        if (
          code === 'CONNECTION_REVISION_CONFLICT' ||
          message === 'Connection configuration changed; reload before pinning a definition.' ||
          message === 'Connection configuration changed; reload before updating.'
        ) {
          return reply.status(409).send({
            error: 'Connection configuration changed; reload before updating.',
            code: 'CONNECTION_REVISION_CONFLICT',
          })
        }
        if (/published connector definition|connector definition|owner scope/i.test(message)) {
          return reply.status(409).send({
            error: 'Connector definition cannot be pinned to this connection.',
            code: 'CONNECTOR_DEFINITION_PIN_INVALID',
          })
        }
        if ((error as { statusCode?: unknown })?.statusCode === 404) {
          return reply.status(404).send({ error: 'Connection not found.' })
        }
        return sendUnavailable(reply)
      }
    }
  )

  fastify.post(
    '/api/connections',
    {
      onRequest: async (_request, reply) => setProtectedResponseNoStore(reply),
      preHandler: [requireAuth],
    },
    async (request, reply) => {
      const identity = requestIdentity(request)
      const context = requestConnectorContext(request)
      if (!identity || !context) return reply.status(401).send({ error: 'Unauthorized' })
      const parsed = createConnectionBodySchema.safeParse(request.body)
      if (!parsed.success) return reply.status(400).send({ error: 'Invalid connection request.' })
      const body = parsed.data
      if (body.scope_type === 'tenant' && !workspaceCapabilityGranted(request, 'workspace.integration_credentials.manage')) {
        return reply.status(403).send({ error: 'Workspace capability required.', code: 'WORKSPACE_CAPABILITY_REQUIRED' })
      }
      if (body.connector_key === 'legacy.uconnector' || body.connector_key === 'google' || body.connector_key === 'microsoft' || body.connector_key === 'imap') {
        return reply.status(400).send({ error: 'This connector must use its registered connection flow.', code: 'CONNECTOR_ACTION_UNSUPPORTED' })
      }

      let createdCredentialId: string | null = null
      let generatedLegacyId: string | null = null
      try {
        const definitions = new ConnectorDefinitionRepository(getDatabase())
        const definition = await definitions.getPublishedByIdVisibleToTenant(identity.tenantId, body.definition_revision_id)
        if (!definition || definition.connector_key !== body.connector_key) {
          return reply.status(409).send({ error: 'Published connector definition does not match the requested key.', code: 'CONNECTOR_DEFINITION_PIN_INVALID' })
        }
        const id = randomUUID()
        generatedLegacyId = id
        const baseUrl = parseSafeHttpUrl(body.base_url, 'Base URL').toString().replace(/\/$/, '')
        const queryParamName = body.auth_query_param_name ?? (body.auth_mode === 'api_key_query' ? 'api_token' : null)
        const openapiUrl = body.openapi_url ? parseSafeHttpUrl(body.openapi_url, 'OpenAPI URL').toString() : null
        const postmanUrl = body.postman_url ? parseSafeHttpUrl(body.postman_url, 'Postman URL').toString() : null
        const docsUrl = body.docs_url ? parseSafeHttpUrl(body.docs_url, 'Docs URL').toString() : null
        const credential = body.api_key
          ? await tenantApiKeyService.createOrReplaceTenantApiKey({
              tenantId: identity.tenantId,
              actorId: identity.userId,
              providerType: 'uconnector',
              providerName: `uconnector.${id}`,
              apiKey: body.api_key,
              baseUrl,
            })
          : null
        createdCredentialId = credential?.id ?? null
        const row = {
          id,
          display_name: body.display_name,
          base_url: baseUrl,
          auth_mode: body.auth_mode,
          auth_header_name: body.auth_header_name ?? null,
          auth_query_param_name: queryParamName,
          auth_value_template: body.auth_value_template ?? null,
          openapi_url: openapiUrl,
          postman_url: postmanUrl,
          docs_url: docsUrl,
          credential_api_key_id: credential?.id ?? null,
          credential_revision: credential ? 1 : 0,
          auth_state: credential ? 'unverified' : 'missing',
          auth_config_fingerprint: connectorAuthFingerprint({
            base_url: baseUrl,
            auth_mode: body.auth_mode,
            auth_header_name: body.auth_header_name,
            auth_query_param_name: queryParamName,
            auth_value_template: body.auth_value_template,
          }),
          status: 'draft' as const,
          status_message: credential
            ? 'Connection requires a protected authenticated read verification.'
            : 'Credentials are required before verification.',
          writes_enabled: false,
          write_authorization_revision: 0,
          writes_enabled_at: null,
          writes_enabled_by: null,
        }
        const created = await (connectionRepository as any).createGenericConnection({
          context,
          ownerScope: body.scope_type,
          definitionRevisionId: body.definition_revision_id,
          row,
          ...(body.hat_ids === undefined ? {} : { hatIds: body.hat_ids }),
        })
        return reply.status(201).send({ item: connectionDto(created.account as ConnectionAccountIdentity) })
      } catch (error) {
        if (createdCredentialId) {
          try { await tenantApiKeyService.deleteTenantApiKey(identity.tenantId, createdCredentialId) } catch { /* preserve original error */ }
        }
        const message = error instanceof Error ? error.message : ''
        if (/definition|owner scope/i.test(message)) {
          return reply.status(409).send({ error: 'Connector definition cannot be used for this connection.', code: 'CONNECTOR_DEFINITION_PIN_INVALID' })
        }
        request.log.error({ event: 'connection.create_failed', legacy_id: generatedLegacyId }, 'Connection creation failed')
        return sendUnavailable(reply)
      }
    }
  )

  fastify.delete<{ Params: { id: string } }>(
    '/api/connections/:id',
    { onRequest: async (_request, reply) => setProtectedResponseNoStore(reply), preHandler: [requireAuth] },
    async (request, reply) => {
      const identity = requestIdentity(request)
      const context = requestConnectorContext(request)
      const id = canonicalUuidSchema.safeParse(request.params.id)
      const body = lifecycleBodySchema.safeParse(request.body)
      if (!identity || !context) return reply.status(401).send({ error: 'Unauthorized' })
      if (!id.success) return reply.status(400).send({ error: 'Invalid connection id.' })
      if (!body.success) return reply.status(400).send({ error: 'A configuration revision is required.' })

      try {
        const account = await loadAccount(identity.tenantId, id.data)
        if (!account) return reply.status(404).send({ error: 'Connection not found.' })
        if (account.provider !== null) {
          return reply.status(409).send({ error: 'Native connections use their provider disconnect flow.', code: 'CONNECTOR_ACTION_UNSUPPORTED' })
        }
        const exactOwner = account.scope_type === 'user' && account.user_id === identity.userId
        const workspaceManager = account.scope_type === 'tenant' && account.user_id === null &&
          workspaceCapabilityGranted(request, 'workspace.integration_credentials.manage')
        if (!exactOwner && !workspaceManager) return reply.status(404).send({ error: 'Connection not found.' })
        const mapping = await loadLegacyMapping(identity.tenantId, id.data)
        if (!mapping || (account.connector_key !== 'legacy.uconnector' && account.connector_definition_revision_id === null)) {
          return reply.status(404).send({ error: 'Connection not found.' })
        }

        const deleted = await (integrationAccountService as any).softDeleteGenericConnection({
          context,
          handle: { kind: 'integration_account', id: id.data },
          expectedConfigRevision: body.data.expected_config_revision,
        })
        return reply.send({ item: connectionTrashDto(deleted as ConnectionAccountIdentity) })
      } catch (error) {
        return genericActionError(reply, error)
      }
    }
  )

  fastify.post<{ Params: { id: string } }>(
    '/api/connections/:id/restore',
    { onRequest: async (_request, reply) => setProtectedResponseNoStore(reply), preHandler: [requireAuth] },
    async (request, reply) => {
      const identity = requestIdentity(request)
      const context = requestConnectorContext(request)
      const id = canonicalUuidSchema.safeParse(request.params.id)
      const body = lifecycleBodySchema.safeParse(request.body)
      if (!identity || !context) return reply.status(401).send({ error: 'Unauthorized' })
      if (!id.success) return reply.status(400).send({ error: 'Invalid connection id.' })
      if (!body.success) return reply.status(400).send({ error: 'A configuration revision is required.' })

      try {
        const account = await loadAccount(identity.tenantId, id.data)
        if (!account || account.provider !== null) {
          return reply.status(404).send({ error: 'Connection not found.' })
        }
        const exactOwner = account.scope_type === 'user' && account.user_id === identity.userId
        const workspaceManager = account.scope_type === 'tenant' && account.user_id === null &&
          workspaceCapabilityGranted(request, 'workspace.integration_credentials.manage')
        if (!exactOwner && !workspaceManager) return reply.status(404).send({ error: 'Connection not found.' })
        const mapping = await loadLegacyMapping(identity.tenantId, id.data)
        if (!mapping || (account.connector_key !== 'legacy.uconnector' && account.connector_definition_revision_id === null)) {
          return reply.status(404).send({ error: 'Connection not found.' })
        }

        const restored = await (integrationAccountService as any).restoreGenericConnection({
          context,
          handle: { kind: 'integration_account', id: id.data },
          expectedConfigRevision: body.data.expected_config_revision,
        })
        return reply.send({ item: connectionDto(restored as ConnectionAccountIdentity) })
      } catch (error) {
        return genericActionError(reply, error)
      }
    }
  )

  fastify.post<{ Params: { id: string } }>(
    '/api/connections/:id/connect',
    { onRequest: async (_request, reply) => setProtectedResponseNoStore(reply), preHandler: [requireAuth] },
    async (request, reply) => {
      const identity = requestIdentity(request)
      const id = canonicalUuidSchema.safeParse(request.params.id)
      if (!identity) return reply.status(401).send({ error: 'Unauthorized' })
      if (!id.success) return reply.status(400).send({ error: 'Invalid connection id.' })
      try {
        const account = await loadAccount(identity.tenantId, id.data)
        if (!account || account.status === 'revoked') {
          return reply.status(404).send({ error: 'Connection not found.' })
        }
        if (
          account.provider === null && account.scope_type === 'tenant' && account.user_id === null &&
          account.connector_definition_revision_id !== null
        ) {
          if (!workspaceCapabilityGranted(request, 'workspace.integration_credentials.manage')) {
            return reply.status(404).send({ error: 'Connection not found.' })
          }
          const definitions = new ConnectorDefinitionRepository(getDatabase())
          const definition = await definitions.getPublishedByIdVisibleToTenant(
            identity.tenantId,
            account.connector_definition_revision_id
          )
          if (connectorOAuthProvider(definition) && definition?.connector_key === account.connector_key) {
            const context = requestConnectorContext(request)
            if (!context) return reply.status(401).send({ error: 'Unauthorized' })
            await (connectionRepository as any).resolveHandle({
              context,
              handle: { kind: 'integration_account', id: id.data },
              use: 'manage',
            })
            return reply.redirect(
              `/api/connectors/oauth/${encodeURIComponent(account.connector_key)}/start?connection_id=${encodeURIComponent(id.data)}`,
              303
            )
          }
        }
        if (account.scope_type !== 'user' || account.user_id !== identity.userId) {
          return reply.status(404).send({ error: 'Connection not found.' })
        }
        if (account.provider === 'google') {
          return reply.redirect(`/api/integrations/google/auth?reconnect_account_id=${encodeURIComponent(id.data)}`, 303)
        }
        if (account.provider === 'microsoft') {
          return reply.redirect(`/api/integrations/microsoft/auth?reconnect_account_id=${encodeURIComponent(id.data)}`, 303)
        }
        if (account.provider === 'imap') {
          return reply.status(409).send({ error: 'IMAP reconnect requires updated mailbox credentials through the existing IMAP flow.', code: 'CONNECTOR_ACTION_UNSUPPORTED' })
        }
        return reply.status(409).send({ error: 'This connection has no registered connect flow.', code: 'CONNECTOR_ACTION_UNSUPPORTED' })
      } catch {
        return sendUnavailable(reply)
      }
    }
  )

  fastify.post<{ Params: { id: string } }>(
    '/api/connections/:id/reconnect',
    { onRequest: async (_request, reply) => setProtectedResponseNoStore(reply), preHandler: [requireAuth] },
    async (request, reply) => {
      const id = canonicalUuidSchema.safeParse(request.params.id)
      if (!requestIdentity(request)) return reply.status(401).send({ error: 'Unauthorized' })
      if (!id.success) return reply.status(400).send({ error: 'Invalid connection id.' })
      return reply.redirect(`/api/connections/${encodeURIComponent(id.data)}/connect`, 307)
    }
  )

  fastify.post<{ Params: { id: string } }>(
    '/api/connections/:id/test',
    { onRequest: async (_request, reply) => setProtectedResponseNoStore(reply), preHandler: [requireAuth] },
    async (request, reply) => {
      const identity = requestIdentity(request)
      const context = requestConnectorContext(request)
      const id = canonicalUuidSchema.safeParse(request.params.id)
      const body = actionBodySchema.safeParse(request.body ?? {})
      if (!identity || !context) return reply.status(401).send({ error: 'Unauthorized' })
      if (!id.success || !body.success) return reply.status(400).send({ error: 'Invalid connection test request.' })
      try {
        const account = await loadAccount(identity.tenantId, id.data)
        if (!account || account.status === 'revoked' || !canManageAccount(request, account.scope_type)) {
          return reply.status(404).send({ error: 'Connection not found.' })
        }
        if (account.provider !== null) {
          return account.scope_type === 'user' && account.user_id === identity.userId
            ? reply.status(409).send({ error: 'Credential testing is unavailable for this provider.', code: 'CONNECTOR_ACTION_UNSUPPORTED' })
            : reply.status(404).send({ error: 'Connection not found.' })
        }
        await (connectionRepository as any).resolveHandle({ context, handle: { kind: 'integration_account', id: id.data }, use: 'manage' })
        const mapping = await loadLegacyMapping(identity.tenantId, id.data)
        if (!mapping) return reply.status(404).send({ error: 'Connection not found.' })
        const result = await universalConnectorService.testConnection(
          identity.tenantId,
          mapping.id,
          context,
          requestConnectionUseAuthorizer(request, { accountId: id.data, legacyConnectionId: mapping.id })
        )
        return reply.send({
          ok: result.ok === true,
          status: result.overall_status ?? (result.ok ? 'verified' : 'failed'),
          error_code: typeof result.error_code === 'string' ? result.error_code : null,
        })
      } catch (error) {
        return genericActionError(reply, error)
      }
    }
  )

  fastify.post<{ Params: { id: string } }>(
    '/api/connections/:id/discover',
    { onRequest: async (_request, reply) => setProtectedResponseNoStore(reply), preHandler: [requireAuth] },
    async (request, reply) => {
      const identity = requestIdentity(request)
      const context = requestConnectorContext(request)
      const id = canonicalUuidSchema.safeParse(request.params.id)
      if (!identity || !context) return reply.status(401).send({ error: 'Unauthorized' })
      if (!id.success) return reply.status(400).send({ error: 'Invalid connection id.' })
      try {
        const account = await loadAccount(identity.tenantId, id.data)
        if (!account || account.status === 'revoked' || !canManageAccount(request, account.scope_type)) {
          return reply.status(404).send({ error: 'Connection not found.' })
        }
        if (account.provider !== null) {
          return account.scope_type === 'user' && account.user_id === identity.userId
            ? reply.status(409).send({ error: 'Discovery is unavailable for this provider.', code: 'CONNECTOR_ACTION_UNSUPPORTED' })
            : reply.status(404).send({ error: 'Connection not found.' })
        }
        await (connectionRepository as any).resolveHandle({ context, handle: { kind: 'integration_account', id: id.data }, use: 'manage' })
        const mapping = await loadLegacyMapping(identity.tenantId, id.data)
        if (!mapping) return reply.status(404).send({ error: 'Connection not found.' })
        const result = await universalConnectorService.discoverConnection(
          identity.tenantId,
          identity.userId,
          mapping.id,
          context,
          requestConnectionUseAuthorizer(request, { accountId: id.data, legacyConnectionId: mapping.id })
        )
        return reply.send({
          status: result.status ?? 'unknown',
          resource_count: Number.isSafeInteger(Number(result.resource_count)) ? Number(result.resource_count) : null,
          discovery_run_id: typeof result.discovery_run_id === 'string' ? result.discovery_run_id : null,
        })
      } catch (error) {
        return genericActionError(reply, error)
      }
    }
  )

  fastify.get<{ Params: { id: string } }>(
    '/api/connections/:id/status',
    { onRequest: async (_request, reply) => setProtectedResponseNoStore(reply), preHandler: [requireAuth] },
    async (request, reply) => {
      const identity = requestIdentity(request)
      const context = requestConnectorContext(request)
      const id = canonicalUuidSchema.safeParse(request.params.id)
      if (!identity || !context) return reply.status(401).send({ error: 'Unauthorized' })
      if (!id.success) return reply.status(400).send({ error: 'Invalid connection id.' })
      try {
        const account = await loadAccount(identity.tenantId, id.data)
        if (!account || account.status === 'revoked') return reply.status(404).send({ error: 'Connection not found.' })
        const resolved = await (connectionRepository as any).resolveHandle({ context, handle: { kind: 'integration_account', id: id.data }, use: 'describe' })
        if (!canManageAccount(request, resolved.scope_type)) return reply.status(404).send({ error: 'Connection not found.' })
        if (resolved.provider !== null) {
          if (resolved.scope_type !== 'user' || resolved.user_id !== identity.userId || !['google', 'microsoft', 'imap'].includes(String(resolved.provider))) {
            return reply.status(404).send({ error: 'Connection not found.' })
          }
          const providerStatus = await integrationAccountService.getProviderStatus(
            identity.tenantId,
            identity.userId,
            resolved.provider
          )
          const nativeAccount = providerStatus.accounts.find((candidate) => candidate.id === id.data)
          if (!nativeAccount) return reply.status(404).send({ error: 'Connection not found.' })
          return reply.send({
            item: connectionDto(resolved as ConnectionAccountIdentity),
            sync: {
              status: nativeAccount.status,
              automatic_sync_enabled: nativeAccount.heartbeat_sync_enabled,
              auto_sync_products: nativeAccount.auto_sync_products ?? [],
              last_calendar_sync: nativeAccount.last_calendar_sync ?? null,
              last_contacts_sync: nativeAccount.last_contacts_sync ?? null,
              last_email_sync: nativeAccount.last_email_sync ?? null,
            },
          })
        }
        const mapping = await loadLegacyMapping(identity.tenantId, id.data)
        if (!mapping) return reply.status(404).send({ error: 'Connection not found.' })
        const latestRun = await (getDatabase() as any)
          .selectFrom('uconnector_sync_run as run')
          .innerJoin('uconnector_resource_activation as activation', (join: any) => join
            .onRef('activation.id', '=', 'run.activation_id')
            .onRef('activation.tenant_id', '=', 'run.tenant_id'))
          .select(['run.id', 'run.status', 'run.started_at', 'run.completed_at', 'run.record_count', 'run.page_count', 'run.result_json', 'run.error_json'])
          .where('run.tenant_id', '=', identity.tenantId)
          .where('activation.connection_id', '=', mapping.id)
          .orderBy('run.started_at', 'desc')
          .orderBy('run.id', 'desc')
          .executeTakeFirst()
        return reply.send({
          item: connectionDto(resolved as ConnectionAccountIdentity),
          verification: { state: mapping.auth_state ?? null, verified_at: mapping.auth_verified_at ?? null },
          sync: latestRun ? {
            run_id: latestRun.id,
            status: latestRun.status,
            started_at: latestRun.started_at ?? null,
            completed_at: latestRun.completed_at ?? null,
            record_count: latestRun.record_count ?? null,
            page_count: latestRun.page_count ?? null,
            result: latestRun.result_json && typeof latestRun.result_json === 'object' ? {
              coverage_mode: latestRun.result_json.coverage_mode ?? null,
              completion_reason: latestRun.result_json.completion_reason ?? null,
              ...syncContinuationProjection(latestRun.result_json),
            } : null,
            error_code: latestRun.error_json && typeof latestRun.error_json === 'object'
              ? (typeof latestRun.error_json.code === 'string' ? latestRun.error_json.code : 'SYNC_FAILED')
              : null,
          } : null,
        })
      } catch (error) {
        return genericActionError(reply, error)
      }
    }
  )

  fastify.get<{ Params: { id: string } }>(
    '/api/connections/:id/sync/status',
    { onRequest: async (_request, reply) => setProtectedResponseNoStore(reply), preHandler: [requireAuth] },
    async (request, reply) => {
      const id = canonicalUuidSchema.safeParse(request.params.id)
      if (!requestIdentity(request)) return reply.status(401).send({ error: 'Unauthorized' })
      if (!id.success) return reply.status(400).send({ error: 'Invalid connection id.' })
      return reply.redirect(`/api/connections/${encodeURIComponent(id.data)}/status`, 307)
    }
  )

  fastify.post<{ Params: { id: string; resourceKey: string } }>(
    '/api/connections/:id/resources/:resourceKey/sync',
    { onRequest: async (_request, reply) => setProtectedResponseNoStore(reply), preHandler: [requireAuth] },
    async (request, reply) => {
      const identity = requestIdentity(request)
      const context = requestConnectorContext(request)
      const params = resourceActionParamsSchema.safeParse(request.params)
      const body = syncActionBodySchema.safeParse(request.body ?? {})
      if (!identity || !context) return reply.status(401).send({ error: 'Unauthorized' })
      if (!params.success || !body.success) return reply.status(400).send({ error: 'Invalid connection sync request.' })
      try {
        const account = await loadAccount(identity.tenantId, params.data.id)
        if (!account || account.provider !== null || account.status === 'revoked' || !canManageAccount(request, account.scope_type)) {
          return reply.status(404).send({ error: 'Connection not found.' })
        }
        await (connectionRepository as any).resolveHandle({ context, handle: { kind: 'integration_account', id: params.data.id }, use: 'manage' })
        const mapping = await loadLegacyMapping(identity.tenantId, params.data.id)
        if (!mapping) return reply.status(404).send({ error: 'Connection not found.' })
        const result = await universalConnectorService.syncResource(
          identity.tenantId,
          identity.userId,
          mapping.id,
          params.data.resourceKey,
          {
            ...body.data,
            context,
            authorizeUse: requestConnectionUseAuthorizer(request, { accountId: params.data.id }),
          }
        )
        return reply.send({
          run: genericSyncRunDto(result.run),
          records_available: result.records.length,
        })
      } catch (error) {
        return genericActionError(reply, error)
      }
    }
  )

  fastify.post<{ Params: { id: string } }>(
    '/api/connections/:id/sync',
    { onRequest: async (_request, reply) => setProtectedResponseNoStore(reply), preHandler: [requireAuth] },
    async (request, reply) => {
      const identity = requestIdentity(request)
      const context = requestConnectorContext(request)
      const id = canonicalUuidSchema.safeParse(request.params.id)
      const body = connectionSyncBodySchema.safeParse(request.body)
      if (!identity || !context) return reply.status(401).send({ error: 'Unauthorized' })
      if (!id.success || !body.success) return reply.status(400).send({ error: 'Invalid connection sync request.' })
      try {
        const account = await loadAccount(identity.tenantId, id.data)
        if (!account || account.status === 'revoked') return reply.status(404).send({ error: 'Connection not found.' })
        const resolved = await (connectionRepository as any).resolveHandle({ context, handle: { kind: 'integration_account', id: id.data }, use: 'manage' })
        if (!canManageAccount(request, resolved.scope_type)) return reply.status(404).send({ error: 'Connection not found.' })

        if (resolved.provider === null) {
          if (!('resource_key' in body.data)) return reply.status(400).send({ error: 'A generic connection requires a resource key.' })
          const mapping = await loadLegacyMapping(identity.tenantId, id.data)
          if (!mapping) return reply.status(404).send({ error: 'Connection not found.' })
          const result = await universalConnectorService.syncResource(
            identity.tenantId,
            identity.userId,
            mapping.id,
            body.data.resource_key,
            {
              ...body.data,
              context,
              authorizeUse: requestConnectionUseAuthorizer(request, { accountId: id.data }),
            }
          )
          return reply.send({
            run: genericSyncRunDto(result.run),
            records_available: result.records.length,
          })
        }

        if (!['google', 'microsoft', 'imap'].includes(String(resolved.provider)) || resolved.scope_type !== 'user' || resolved.user_id !== identity.userId) {
          return reply.status(409).send({ error: 'This provider has no registered manual sync flow.', code: 'CONNECTOR_ACTION_UNSUPPORTED' })
        }
        if (!('type' in body.data)) return reply.status(400).send({ error: 'A native product selection is required.' })
        const type = body.data.type
        const products = type === 'all'
          ? (resolved.provider === 'imap' ? ['email'] : ['calendar', 'contacts', 'email'])
          : [type]
        if (resolved.provider === 'imap' && products.some((product) => product !== 'email')) {
          return reply.status(400).send({ error: 'IMAP supports email sync only.' })
        }
        const requestProfile = await integrationSyncService.getProfileBackedRequest(
          identity.tenantId,
          identity.userId,
          resolved.provider,
          { account_scope: 'selected', selected_account_id: id.data, products: products as any }
        )
        if (body.data.background) {
          void integrationSyncService.runProviderSync({
            tenantId: identity.tenantId,
            userId: identity.userId,
            provider: resolved.provider,
            request: requestProfile,
            trigger: 'manual',
            connectedAccountId: id.data,
          }).catch(() => request.log.error({ event: 'connection.manual_sync_failed', provider: resolved.provider }))
          return reply.send({ status: 'running', account_scope: 'selected', accounts_scanned: 1 })
        }
        const result = await integrationSyncService.runProviderSync({
          tenantId: identity.tenantId,
          userId: identity.userId,
          provider: resolved.provider,
          request: requestProfile,
          trigger: 'manual',
          connectedAccountId: id.data,
        })
        return reply.send({
          success: result.success,
          account_scope: result.account_scope,
          accounts_scanned: result.accounts_scanned,
          status: result.success ? 'completed' : 'partial_or_failed',
        })
      } catch (error) {
        return genericActionError(reply, error)
      }
    }
  )
}
