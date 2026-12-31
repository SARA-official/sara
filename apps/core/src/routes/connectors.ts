import { connectorOAuthProvider, getConnectorOAuthProfile, type ConnectorOAuthProvider } from '../services/ConnectorOAuthProfiles'
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { z } from 'zod'
import { getDatabase } from '../config/database'
import { connectionRepository } from '../connectors/ConnectionRepository'
import type { ConnectorContext } from '../connectors/contracts'
import {
  ConnectorDefinitionRepository,
  summarizeConnectorDefinition,
} from '../connectors/ConnectorDefinitionRepository'
import { requireAuth, setProtectedResponseNoStore } from '../middleware/auth'
import { requireWorkspaceIntegrationCredentials } from '../middleware/settingsCapabilities'
import { integrationAccountService } from '../services/IntegrationAccountService'
import { integrationSyncProfileService } from '../services/IntegrationSyncProfileService'
import { oauthClientConfigService } from '../services/OAuthClientConfigService'
import { pipedriveOAuthService } from '../services/PipedriveOAuthService'
import { runWithDatabaseTenantContext } from '../services/DatabaseTenantContext'
import { getPublicAppUrl, resolveOAuthRedirectUri } from '../utils/publicUrls'
import { withOAuthCallbackError } from '../utils/oauthCallbackRedirect'
import {
  clearOAuthBrowserBindingCookie,
  createOAuthBrowserBinding,
  matchesOAuthBrowserBinding,
  oauthBrowserBindingCookieName,
  serializeOAuthBrowserBindingCookie,
  usesSecureOAuthBrowserCookie,
} from '../utils/oauthBrowserBinding'
import { requestConnectorContext } from './connections'

const pageSchema = z
  .object({
    cursor: z.string().uuid().optional(),
    page_size: z.coerce.number().int().min(1).max(100).default(50),
  })
  .strict()
const keySchema = z.object({ connectorKey: z.string().min(1).max(160) }).strict()
const versionSchema = z.object({ version: z.string().trim().min(1).max(240) }).strict()
const publishSchema = z.object({ manifest: z.unknown() }).strict()
const customKeySchema = z.string().trim().regex(/^custom\.[a-z0-9][a-z0-9._-]{0,150}$/)
const canonicalIdSchema = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/)
const pipedriveStartQuerySchema = z.object({ connection_id: canonicalIdSchema }).strict()
const pipedriveCallbackQuerySchema = z.object({
  state: z.string().min(1).max(8192),
  code: z.string().max(8192).optional(),
  error: z.string().max(2000).optional(),
  error_description: z.string().max(2000).optional(),
  scope: z.string().max(2000).optional(),
}).strict()
const PIPEDRIVE_OAUTH_STATE_TTL_MS = 15 * 60 * 1000
const PIPEDRIVE_DEV_STATE_SECRET = randomBytes(32).toString('hex')

type PipedriveOAuthState = {
  providerProfile?: ConnectorOAuthProvider
  connectorKey?: string
  tenantId: string
  userId: string
  connectionId: string
  legacyConnectionId: string
  expectedConfigRevision: number
  oauthClientConfigId: string
  oauthClientConfigVersion: number
  redirectUri: string
  connectIntentId: string
  browserBindingFlowId: string
  browserBindingDigest: string
  exp: number
}

function pipedriveOAuthStateSecret(): string {
  const secret = process.env.OAUTH_STATE_SECRET || process.env.SESSION_SECRET || process.env.JWT_SECRET || process.env.SUPABASE_JWT_SECRET
  if (secret) return secret
  if (process.env.NODE_ENV === 'production') throw new Error('OAuth state signing secret is not configured')
  return PIPEDRIVE_DEV_STATE_SECRET
}

function signPipedriveOAuthState(state: PipedriveOAuthState): string {
  const payload = Buffer.from(JSON.stringify(state)).toString('base64url')
  const signature = createHmac('sha256', pipedriveOAuthStateSecret()).update(payload).digest('base64url')
  return `${payload}.${signature}`
}

function verifyPipedriveOAuthState(value: string): PipedriveOAuthState | null {
  if (value.length > 8192) return null
  const [payload, signature, extra] = value.split('.')
  if (!payload || !signature || extra !== undefined || !/^[A-Za-z0-9_-]+$/.test(payload) || !/^[A-Za-z0-9_-]+$/.test(signature)) return null
  const expected = createHmac('sha256', pipedriveOAuthStateSecret()).update(payload).digest()
  const actual = Buffer.from(signature, 'base64url')
  if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) return null
  try {
    const state = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as Partial<PipedriveOAuthState>
    if (
      typeof state.tenantId !== 'string' || !canonicalIdSchema.safeParse(state.tenantId).success ||
      typeof state.userId !== 'string' || !canonicalIdSchema.safeParse(state.userId).success ||
      typeof state.connectionId !== 'string' || !canonicalIdSchema.safeParse(state.connectionId).success ||
      typeof state.legacyConnectionId !== 'string' || !canonicalIdSchema.safeParse(state.legacyConnectionId).success ||
      !Number.isSafeInteger(state.expectedConfigRevision) || Number(state.expectedConfigRevision) < 1 ||
      typeof state.oauthClientConfigId !== 'string' || !canonicalIdSchema.safeParse(state.oauthClientConfigId).success ||
      !Number.isSafeInteger(state.oauthClientConfigVersion) || Number(state.oauthClientConfigVersion) < 1 ||
      typeof state.redirectUri !== 'string' || state.redirectUri.length > 2000 ||
      typeof state.connectIntentId !== 'string' || !canonicalIdSchema.safeParse(state.connectIntentId).success ||
      typeof state.browserBindingFlowId !== 'string' || !/^[a-f0-9]{32}$/.test(state.browserBindingFlowId) ||
      typeof state.browserBindingDigest !== 'string' || !/^[a-f0-9]{64}$/.test(state.browserBindingDigest) ||
      !Number.isSafeInteger(state.exp) || Number(state.exp) <= Date.now() ||
      Number(state.exp) > Date.now() + PIPEDRIVE_OAUTH_STATE_TTL_MS
    ) return null
    return state as PipedriveOAuthState
  } catch {
    return null
  }
}

/** Definitions are publication authority; neither publication nor discovery grants execution. */
export async function connectorCatalogRoutes(fastify: FastifyInstance): Promise<void> {
  const repository = new ConnectorDefinitionRepository(getDatabase())

  async function redirectCustomConnection(
    request: FastifyRequest,
    reply: FastifyReply,
    method: 'GET' | 'PATCH' | 'DELETE' | 'test' | 'discover' | 'sync'
  ) {
    setProtectedResponseNoStore(reply)
    if (!request.tenantId || !request.user) return reply.code(401).send({ error: 'Unauthorized' })
    const params = z.object({ id: canonicalIdSchema }).strict().safeParse(request.params)
    if (!params.success) return reply.code(400).send({ error: 'Invalid connection id.' })
    try {
      const account = await (getDatabase() as any)
        .selectFrom('integration_account')
        .select(['id', 'scope_type', 'user_id'])
        .where('tenant_id', '=', request.tenantId)
        .where('id', '=', params.data.id)
        .where('provider', 'is', null)
        .where('connector_key', 'like', 'custom.%')
        .where('status', '!=', 'revoked')
        .executeTakeFirst()
      if (!account || (account.scope_type === 'user' && account.user_id !== request.user.id)) {
        return reply.code(404).send({ error: 'Connection not found.' })
      }
      const actionPath = method === 'GET' || method === 'PATCH' || method === 'DELETE'
        ? ''
        : `/${method}`
      return reply.redirect(`/api/connections/${encodeURIComponent(params.data.id)}${actionPath}`, 307)
    } catch {
      return reply.code(503).send({ error: 'Connections are temporarily unavailable.' })
    }
  }

  fastify.get(
    '/api/connectors/oauth/:connectorKey/start',
    { preHandler: [requireAuth, requireWorkspaceIntegrationCredentials] },
    async (request, reply) => {
      setProtectedResponseNoStore(reply)
      if (!request.tenantId || !request.user) return reply.code(401).send({ error: 'Unauthorized' })
      const params = keySchema.safeParse(request.params)
      if (!params.success) return reply.code(400).send({ error: 'Invalid connector key.' })
      const connectorKey = params.data.connectorKey
      const callbackPath = `/api/connectors/oauth/${connectorKey}/callback`
      const parsed = pipedriveStartQuerySchema.safeParse(request.query)
      if (!parsed.success) return reply.code(400).send({ error: 'Invalid Pipedrive connection request.' })
      const context = requestConnectorContext(request)
      if (!context) return reply.code(401).send({ error: 'Unauthorized' })

      try {
        const account = await (connectionRepository as any).resolveHandle({
          context,
          handle: { kind: 'integration_account', id: parsed.data.connection_id },
          use: 'manage',
        })
        if (
          account.provider !== null || account.scope_type !== 'tenant' || account.user_id !== null ||
          account.connector_key !== connectorKey || !account.connector_definition_revision_id ||
          account.status === 'revoked'
        ) {
          return reply.code(404).send({ error: 'Connection not found.' })
        }
        const definition = await repository.getPublishedByIdVisibleToTenant(
          request.tenantId,
          account.connector_definition_revision_id
        )
        const providerProfile = connectorOAuthProvider(definition)
        if (!providerProfile || definition?.connector_key !== connectorKey) {
          return reply.code(409).send({ error: 'This Pipedrive definition has no registered OAuth flow.', code: 'CONNECTOR_ACTION_UNSUPPORTED' })
        }
        const mapping = await (getDatabase() as any)
          .selectFrom('uconnector_connection')
          .select('id')
          .where('tenant_id', '=', request.tenantId)
          .where('canonical_account_id', '=', account.id)
          .executeTakeFirst()
        if (!mapping) return reply.code(404).send({ error: 'Connection not found.' })

        const appConfig = await oauthClientConfigService.getEffectiveConfig(request.tenantId, providerProfile)
        if (!appConfig || appConfig.scope !== 'tenant') {
          return reply.code(409).send({ error: 'Pipedrive OAuth app is not configured.', code: 'OAUTH_APP_NOT_CONFIGURED' })
        }
        const redirectUri = resolveOAuthRedirectUri(appConfig.redirect_uri)
        const parsedRedirectUri = new URL(redirectUri)
        if (
          parsedRedirectUri.pathname !== callbackPath ||
          parsedRedirectUri.origin !== new URL(getPublicAppUrl()).origin ||
          parsedRedirectUri.search !== '' || parsedRedirectUri.hash !== ''
        ) {
          return reply.code(409).send({ error: 'Pipedrive OAuth callback is not configured for this connection flow.', code: 'OAUTH_CALLBACK_MISMATCH' })
        }

        const configRevision = Number(account.config_revision)
        if (!Number.isSafeInteger(configRevision) || configRevision < 1) {
          return reply.code(409).send({ error: 'Connection changed. Reload and try again.', code: 'CONNECTION_REVISION_CONFLICT' })
        }
        const connectIntent = await integrationSyncProfileService.createConnectorConnectIntent({
          tenantId: request.tenantId,
          userId: request.user.id,
          connectorKey,
          payload: {
            connectionId: account.id,
            expectedConfigRevision: configRevision,
            oauthClientConfigId: appConfig.id,
            oauthClientConfigVersion: appConfig.version,
          },
        })
        const browserBinding = createOAuthBrowserBinding(providerProfile)
        const state = signPipedriveOAuthState({
          providerProfile,
          connectorKey,
          tenantId: request.tenantId,
          userId: request.user.id,
          connectionId: account.id,
          legacyConnectionId: mapping.id,
          expectedConfigRevision: configRevision,
          oauthClientConfigId: appConfig.id,
          oauthClientConfigVersion: appConfig.version,
          redirectUri,
          connectIntentId: connectIntent.id,
          browserBindingFlowId: browserBinding.flowId,
          browserBindingDigest: browserBinding.digest,
          exp: Date.now() + PIPEDRIVE_OAUTH_STATE_TTL_MS,
        })
        const url = pipedriveOAuthService.buildAuthorizationUrl({
          config: { ...appConfig, redirect_uri: redirectUri },
          state,
          scopes: getConnectorOAuthProfile(providerProfile).defaultScopes,
        })
        reply.header('Set-Cookie', serializeOAuthBrowserBindingCookie({
          cookieName: browserBinding.cookieName,
          cookieValue: browserBinding.cookieValue,
          callbackPath: callbackPath,
          maxAgeSeconds: PIPEDRIVE_OAUTH_STATE_TTL_MS / 1000,
          secure: usesSecureOAuthBrowserCookie(getPublicAppUrl()),
        }))
        return reply.send({ url })
      } catch {
        request.log.error({ event: 'pipedrive.oauth_start_failed' }, 'Pipedrive OAuth start failed')
        return reply.code(503).send({ error: 'Pipedrive connection could not be started.' })
      }
    }
  )

  fastify.get('/api/connectors/oauth/:connectorKey/callback', async (request, reply) => {
    setProtectedResponseNoStore(reply)
    const fallback = `${getPublicAppUrl()}/connectors?error=pipedrive_oauth_failed`
    const params = z.object({ connectorKey: z.string().trim().min(1).max(160) }).strict().safeParse(request.params)
    if (!params.success) {
      return reply.redirect(withOAuthCallbackError(fallback, 'unsupported_oauth_provider'))
    }
    const connectorKey = params.data.connectorKey
    const callbackPath = `/api/connectors/oauth/${connectorKey}/callback`
    const parsed = pipedriveCallbackQuerySchema.safeParse(request.query)
    if (!parsed.success) return reply.redirect(withOAuthCallbackError(fallback, 'invalid_oauth_state'))
    let state: PipedriveOAuthState | null
    try {
      state = verifyPipedriveOAuthState(parsed.data.state)
    } catch {
      return reply.redirect(withOAuthCallbackError(fallback, 'invalid_oauth_state'))
    }
    const providerProfile = state?.providerProfile ?? 'pipedrive'
    if (!state || (state.connectorKey ?? 'pipedrive') !== connectorKey ||
        (providerProfile !== 'pipedrive' && providerProfile !== 'hubspot') || !matchesOAuthBrowserBinding({
      cookieHeader: request.headers.cookie,
      provider: providerProfile,
      flowId: state.browserBindingFlowId,
      expectedDigest: state.browserBindingDigest,
    })) {
      return reply.redirect(withOAuthCallbackError(fallback, 'invalid_oauth_state'))
    }
    const cookieName = oauthBrowserBindingCookieName(providerProfile, state.browserBindingFlowId)
    if (!cookieName) return reply.redirect(withOAuthCallbackError(fallback, 'invalid_oauth_state'))
    reply.header('Set-Cookie', clearOAuthBrowserBindingCookie({
      cookieName,
      callbackPath: callbackPath,
      secure: usesSecureOAuthBrowserCookie(getPublicAppUrl()),
    }))

    try {
      return await runWithDatabaseTenantContext({
        tenantId: state.tenantId,
        userId: state.userId,
        tenantRole: 'member',
        isPlatformAdmin: false,
      }, async () => {
        const config = await oauthClientConfigService.getEffectiveConfigById(
          state.tenantId,
          providerProfile,
          state.oauthClientConfigId
        )
        if (!config || config.version !== state.oauthClientConfigVersion || config.scope !== 'tenant') {
          return reply.redirect(withOAuthCallbackError(fallback, 'pipedrive_oauth_config_changed'))
        }
        const redirectUri = resolveOAuthRedirectUri(config.redirect_uri)
        if (redirectUri !== state.redirectUri) {
          return reply.redirect(withOAuthCallbackError(fallback, 'pipedrive_oauth_config_changed'))
        }
        const context: ConnectorContext = {
          tenant_id: state.tenantId,
          principal: { kind: 'human', id: state.userId, on_behalf_of_user_id: null },
          hat_id: null,
          trace_id: request.id,
          server_run_lineage_id: null,
        }
        const account = await (connectionRepository as any).resolveHandle({
          context,
          handle: { kind: 'integration_account', id: state.connectionId },
          use: 'manage',
        })
        if (
          account.provider !== null || account.scope_type !== 'tenant' || account.user_id !== null ||
          account.connector_key !== connectorKey || !account.connector_definition_revision_id ||
          account.status === 'revoked' || Number(account.config_revision) !== state.expectedConfigRevision
        ) {
          return reply.redirect(withOAuthCallbackError(fallback, 'connection_changed'))
        }
        const definition = await repository.getPublishedByIdVisibleToTenant(
          state.tenantId,
          account.connector_definition_revision_id
        )
        if (connectorOAuthProvider(definition) !== providerProfile || definition?.connector_key !== connectorKey) {
          return reply.redirect(withOAuthCallbackError(fallback, 'pipedrive_oauth_unavailable'))
        }
        const legacyAccount = await (connectionRepository as any).resolveHandle({
          context,
          handle: { kind: 'legacy_uconnector', id: state.legacyConnectionId },
          use: 'manage',
        })
        if (legacyAccount.id !== state.connectionId) {
          return reply.redirect(withOAuthCallbackError(fallback, 'connection_changed'))
        }

        const intent = await integrationSyncProfileService.consumeConnectorConnectIntent({
          tenantId: state.tenantId,
          userId: state.userId,
          connectorKey,
          intentId: state.connectIntentId,
        })
        const payload = intent?.payload
        if (
          !intent || intent.status !== 'consumed' || payload?.connectionId !== state.connectionId ||
          payload?.expectedConfigRevision !== state.expectedConfigRevision ||
          payload?.oauthClientConfigId !== state.oauthClientConfigId ||
          payload?.oauthClientConfigVersion !== state.oauthClientConfigVersion
        ) {
          return reply.redirect(withOAuthCallbackError(fallback, 'invalid_oauth_state'))
        }
        if (parsed.data.error) return reply.redirect(withOAuthCallbackError(fallback, 'pipedrive_oauth_denied'))
        if (!parsed.data.code) return reply.redirect(withOAuthCallbackError(fallback, 'pipedrive_oauth_failed'))

        const redirectConfig = { ...config, redirect_uri: state.redirectUri }
        const tokenSet = await pipedriveOAuthService.exchangeAuthorizationCode({
          config: redirectConfig,
          code: parsed.data.code,
        })
        const grantedScopes = new Set(tokenSet.scopes)
        if (getConnectorOAuthProfile(providerProfile).defaultScopes.some((scope) => !grantedScopes.has(scope))) {
          return reply.redirect(withOAuthCallbackError(fallback, 'pipedrive_oauth_scope_missing'))
        }
        const providerIdentity = tokenSet.providerIdentity ?? await pipedriveOAuthService.getCurrentUser({
          apiDomain: tokenSet.apiDomain,
          accessToken: tokenSet.accessToken,
        })
        if (
          (account.provider_account_id && account.provider_account_id !== providerIdentity.providerUserId) ||
          (account.provider_tenant_id && account.provider_tenant_id !== providerIdentity.providerCompanyId)
        ) {
          return reply.redirect(withOAuthCallbackError(fallback, 'pipedrive_account_changed'))
        }
        await (integrationAccountService as any).storeConnectorOAuthGrant({
          providerProfile,
          connectorKey,
          context,
          handle: { kind: 'legacy_uconnector', id: state.legacyConnectionId },
          tenantId: state.tenantId,
          connectionId: state.connectionId,
          expectedConfigRevision: state.expectedConfigRevision,
          oauthClientConfigId: state.oauthClientConfigId,
          oauthClientConfigVersion: state.oauthClientConfigVersion,
          providerAccountId: providerIdentity.providerUserId,
          providerTenantId: providerIdentity.providerCompanyId,
          apiDomain: tokenSet.apiDomain,
          accountEmail: providerIdentity.email,
          accessToken: tokenSet.accessToken,
          refreshToken: tokenSet.refreshToken,
          scopes: tokenSet.scopes,
          expiresAt: tokenSet.expiresAt,
        })
        return reply.redirect(`${getPublicAppUrl()}/connectors?success=${encodeURIComponent(connectorKey)}_connected`)
      })
    } catch (error) {
      request.log.error({ event: 'pipedrive.oauth_callback_failed' }, 'Pipedrive OAuth callback failed')
      if ((error as { code?: unknown })?.code === 'CONNECTION_EXTERNAL_ACCOUNT_IN_TRASH') {
        return reply.redirect(withOAuthCallbackError(fallback, 'connection_in_trash'))
      }
      return reply.redirect(withOAuthCallbackError(fallback, 'pipedrive_oauth_failed'))
    }
  })

  fastify.get('/api/connectors', { preHandler: [requireAuth] }, async (request, reply) => {
    setProtectedResponseNoStore(reply)
    if (!request.tenantId || !request.user) return reply.code(401).send({ error: 'Unauthorized' })
    const query = pageSchema.safeParse(request.query)
    if (!query.success) {
      return reply.code(400).send({ error: 'Invalid catalog pagination', code: 'INVALID_REQUEST' })
    }
    try {
      return await repository.listPublishedPage({
        tenantId: request.tenantId,
        afterId: query.data.cursor ?? null,
        pageSize: query.data.page_size,
      })
    } catch {
      request.log.error({ event: 'connector.catalog_unavailable' }, 'Connector catalog unavailable')
      return reply.code(503).send({
        error: 'Connector catalog is unavailable',
        code: 'CONNECTOR_CATALOG_UNAVAILABLE',
      })
    }
  })

  fastify.get('/api/connectors/:connectorKey', { preHandler: [requireAuth] }, async (request, reply) => {
    setProtectedResponseNoStore(reply)
    if (!request.tenantId || !request.user) return reply.code(401).send({ error: 'Unauthorized' })
    const params = keySchema.safeParse(request.params)
    const query = versionSchema.safeParse(request.query)
    if (!params.success || !query.success) {
      return reply.code(400).send({
        error: 'A connector key and exact published version are required',
        code: 'INVALID_REQUEST',
      })
    }
    try {
      const revision = await repository.getPublishedVersion(
        request.tenantId,
        params.data.connectorKey,
        query.data.version
      )
      if (!revision) return reply.code(404).send({ error: 'Connector definition not found' })
      return { definition: summarizeConnectorDefinition(revision) }
    } catch {
      request.log.error({ event: 'connector.definition_unavailable' }, 'Connector definition unavailable')
      return reply.code(503).send({
        error: 'Connector definition is unavailable',
        code: 'CONNECTOR_DEFINITION_UNAVAILABLE',
      })
    }
  })

  fastify.post(
    '/api/connectors/custom/publish',
    { preHandler: [requireAuth, requireWorkspaceIntegrationCredentials], bodyLimit: 270_000 },
    async (request, reply) => {
      setProtectedResponseNoStore(reply)
      if (!request.tenantId || !request.user) return reply.code(401).send({ error: 'Unauthorized' })
      const body = publishSchema.safeParse(request.body)
      if (!body.success || body.data.manifest === undefined) {
        return reply.code(400).send({ error: 'A connector manifest is required', code: 'INVALID_REQUEST' })
      }
      try {
        const revision = await repository.publishTenantDefinition({
          tenantId: request.tenantId,
          actorId: request.user.id,
          manifest: body.data.manifest,
        })
        return reply.code(201).send({
          definition: summarizeConnectorDefinition(revision),
          execution_availability: 'not_evaluated',
          message: 'Publication does not verify credentials or authorize execution.',
        })
      } catch (error) {
        if (error instanceof z.ZodError) {
          return reply.code(400).send({ error: 'Invalid connector manifest', code: 'INVALID_MANIFEST' })
        }
        const message = error instanceof Error ? error.message : ''
        if (/immutable|retired|already exists but is not published/.test(message)) {
          return reply.code(409).send({
            error: 'This definition version cannot be published; use a new version',
            code: 'DEFINITION_VERSION_CONFLICT',
          })
        }
        if (/Tenant publishers may publish|Connector definition (must|exceeds)/.test(message)) {
          return reply.code(400).send({ error: 'Invalid tenant connector manifest', code: 'INVALID_MANIFEST' })
        }
        request.log.error({ event: 'connector.publish_failed' }, 'Connector publication failed')
        return reply.code(503).send({
          error: 'Connector publication is unavailable',
          code: 'CONNECTOR_PUBLICATION_UNAVAILABLE',
        })
      }
    }
  )

  // Compatibility paths are redirects into the canonical connection handlers; they do not
  // duplicate lifecycle, authorization, credential, or action logic.
  fastify.post('/api/connectors/custom', { preHandler: [requireAuth] }, async (request, reply) => {
    setProtectedResponseNoStore(reply)
    if (!request.tenantId || !request.user) return reply.code(401).send({ error: 'Unauthorized' })
    const body = z.object({ connector_key: customKeySchema }).passthrough().safeParse(request.body)
    if (!body.success) return reply.code(400).send({ error: 'A custom connector key is required.' })
    return reply.redirect('/api/connections', 307)
  })
  fastify.get('/api/connectors/custom/:id', { preHandler: [requireAuth] }, (request, reply) =>
    redirectCustomConnection(request, reply, 'GET'))
  fastify.patch('/api/connectors/custom/:id', { preHandler: [requireAuth] }, (request, reply) =>
    redirectCustomConnection(request, reply, 'PATCH'))
  fastify.delete('/api/connectors/custom/:id', { preHandler: [requireAuth] }, (request, reply) =>
    redirectCustomConnection(request, reply, 'DELETE'))
  fastify.post('/api/connectors/custom/:id/test', { preHandler: [requireAuth] }, (request, reply) =>
    redirectCustomConnection(request, reply, 'test'))
  fastify.post('/api/connectors/custom/:id/discover', { preHandler: [requireAuth] }, (request, reply) =>
    redirectCustomConnection(request, reply, 'discover'))
  fastify.post('/api/connectors/custom/:id/sync', { preHandler: [requireAuth] }, (request, reply) =>
    redirectCustomConnection(request, reply, 'sync'))
}
