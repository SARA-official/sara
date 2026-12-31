/**
 * Microsoft Integration Routes (Schema V2)
 */

import { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify'
import * as crypto from 'crypto'
import { z } from 'zod'
import { requireAuth } from '../middleware/auth'
import { createMicrosoftAuthService, MICROSOFT_SCOPES } from '../services/MicrosoftAuthService'
import {
  integrationAccountService,
  type AccountAutoSyncProduct,
} from '../services/IntegrationAccountService'
import { oauthClientConfigService } from '../services/OAuthClientConfigService'
import { integrationSyncProfileService } from '../services/IntegrationSyncProfileService'
import { integrationSyncService } from '../services/IntegrationSyncService'
import { runWithDatabaseTenantContext } from '../services/DatabaseTenantContext'
import { getPublicAppUrl, resolveOAuthRedirectUri } from '../utils/publicUrls'
import { resolveOAuthCallbackEntry, withOAuthCallbackError } from '../utils/oauthCallbackRedirect'
import {
  redactSensitiveErrorMessage,
  redactSensitiveForLog,
} from '../services/logging/SensitiveLogRedaction'
import { resolveIntegrationRequestTenant } from './integration-tenant-context'
import {
  clearOAuthBrowserBindingCookie,
  createOAuthBrowserBinding,
  matchesOAuthBrowserBinding,
  oauthBrowserBindingCookieName,
  serializeOAuthBrowserBindingCookie,
  usesSecureOAuthBrowserCookie,
} from '../utils/oauthBrowserBinding'

const oauthCallbackSchema = z.object({
  code: z.string().optional(),
  state: z.string().optional(),
  error: z.string().optional(),
})

const syncBodySchema = z.object({
  type: z.enum(['calendar', 'contacts', 'email', 'all']).default('all'),
  account_scope: z.enum(['primary', 'selected', 'all']).optional().default('primary'),
  selected_account_id: z.string().uuid().optional(),
  message_ref: z
    .string()
    .regex(/^email_message:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i)
    .optional(),
  calendar: z
    .object({
      range_mode: z.enum(['months', 'all', 'future']).optional(),
      months_back: z.number().int().min(1).max(120).nullable().optional(),
    })
    .optional(),
  contacts: z
    .object({
      limit_mode: z.enum(['number', 'all']).optional(),
      limit: z.number().int().min(1).max(100000).nullable().optional(),
    })
    .optional(),
  email: z
    .object({
      range_mode: z.enum(['months', 'all', 'future']).optional(),
      months_back: z.number().int().min(1).max(120).nullable().optional(),
      max_results: z.number().int().min(1).max(100000).nullable().optional(),
      resume_mode: z.enum(['continue', 'restart']).optional(),
      download_attachments: z.boolean().optional(),
      max_attachment_bytes: z
        .number()
        .int()
        .min(1)
        .max(100 * 1024 * 1024)
        .nullable()
        .optional(),
    })
    .optional(),
  background: z.boolean().optional().default(false),
  window: z.enum(['6m', '1y', '2y', '3y', 'all']).optional(),
  range_mode: z.enum(['months', 'all', 'future']).optional(),
  months_back: z.number().int().min(1).max(120).optional(),
  contacts_limit: z.number().int().min(1).max(100000).optional(),
  max_mail_results: z.number().int().min(1).max(100000).optional(),
})

const settingsSchema = z.object({
  calendar_sync_enabled: z.boolean().optional(),
  contacts_sync_enabled: z.boolean().optional(),
  email_sync_enabled: z.boolean().optional(),
  primary_account_id: z.string().uuid().nullable().optional(),
})

const accountSettingsSchema = z.object({
  is_primary: z.boolean().optional(),
  auto_sync_products: z
    .array(z.enum(['calendar', 'contacts', 'email']))
    .max(3)
    .optional(),
  calendar_sync_enabled: z.boolean().optional(),
  contacts_sync_enabled: z.boolean().optional(),
  email_sync_enabled: z.boolean().optional(),
})

type StateRecord = {
  userId: string
  tenantId: string
  oauthConfigId: string
  oauthConfigVersion: number
  redirect?: string
  connectIntentId?: string
  reconnectAccountId?: string
  reconnectConfigRevision?: number
  browserBindingFlowId: string
  browserBindingDigest: string
  nonce: string
  exp: number
}

const OAUTH_STATE_TTL_MS = 10 * 60 * 1000
const DEV_STATE_SECRET = crypto.randomBytes(32).toString('hex')

function getStateSecret(): string {
  const secret =
    process.env.OAUTH_STATE_SECRET ||
    process.env.SESSION_SECRET ||
    process.env.JWT_SECRET ||
    process.env.SUPABASE_JWT_SECRET

  if (secret) return secret
  if (process.env.NODE_ENV === 'production') {
    throw new Error('OAuth state signing secret is not configured')
  }
  return DEV_STATE_SECRET
}

function toBase64Url(input: Buffer | string): string {
  return Buffer.from(input)
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/g, '')
}

function fromBase64Url(input: string): Buffer {
  const normalized = input.replace(/-/g, '+').replace(/_/g, '/')
  const padded = normalized + '='.repeat((4 - (normalized.length % 4 || 4)) % 4)
  return Buffer.from(padded, 'base64')
}

function signStatePayload(payloadB64: string): string {
  return toBase64Url(crypto.createHmac('sha256', getStateSecret()).update(payloadB64).digest())
}

function generateStateToken(payload: Omit<StateRecord, 'nonce' | 'exp'>): string {
  const statePayload: StateRecord = {
    ...payload,
    nonce: crypto.randomBytes(16).toString('hex'),
    exp: Date.now() + OAUTH_STATE_TTL_MS,
  }

  const payloadB64 = toBase64Url(JSON.stringify(statePayload))
  const sig = signStatePayload(payloadB64)
  return `${payloadB64}.${sig}`
}

function consumeStateToken(state: string): Omit<StateRecord, 'nonce' | 'exp'> | null {
  const [payloadB64, sig] = state.split('.')
  if (!payloadB64 || !sig) return null

  const expectedSig = signStatePayload(payloadB64)
  const sigBuf = Buffer.from(sig)
  const expectedBuf = Buffer.from(expectedSig)
  if (sigBuf.length !== expectedBuf.length) return null
  if (!crypto.timingSafeEqual(sigBuf, expectedBuf)) return null

  try {
    const parsed = JSON.parse(fromBase64Url(payloadB64).toString('utf8')) as StateRecord
    if (!parsed?.userId || !parsed?.tenantId || !parsed?.oauthConfigId) return null
    if (!Number.isSafeInteger(parsed.oauthConfigVersion) || parsed.oauthConfigVersion < 1)
      return null
    const hasReconnectAccountId = typeof parsed.reconnectAccountId === 'string'
    const hasReconnectConfigRevision =
      Number.isSafeInteger(parsed.reconnectConfigRevision) &&
      Number(parsed.reconnectConfigRevision) > 0
    if (hasReconnectAccountId !== hasReconnectConfigRevision) return null
    if (!/^[a-f0-9]{32}$/u.test(parsed.browserBindingFlowId)) return null
    if (!/^[a-f0-9]{64}$/u.test(parsed.browserBindingDigest)) return null
    if (typeof parsed.exp !== 'number' || parsed.exp < Date.now()) return null
    return {
      userId: parsed.userId,
      tenantId: parsed.tenantId,
      oauthConfigId: parsed.oauthConfigId,
      oauthConfigVersion: parsed.oauthConfigVersion,
      redirect: parsed.redirect,
      connectIntentId: parsed.connectIntentId,
      reconnectAccountId: parsed.reconnectAccountId,
      reconnectConfigRevision: parsed.reconnectConfigRevision,
      browserBindingFlowId: parsed.browserBindingFlowId,
      browserBindingDigest: parsed.browserBindingDigest,
    }
  } catch {
    return null
  }
}

function normalizeEmailPreferences(
  raw: any,
  fallback: {
    range_mode: 'months' | 'all' | 'future'
    months_back: number | null
    max_results: number | null
    resume_mode?: 'continue' | 'restart'
    download_attachments?: boolean
    max_attachment_bytes?: number | null
  }
) {
  if (!raw || typeof raw !== 'object') {
    return { ...fallback, download_attachments: fallback.download_attachments !== false }
  }
  const rangeMode =
    raw.range_mode === 'all' || raw.range_mode === 'future' ? raw.range_mode : 'months'
  return {
    range_mode: rangeMode,
    months_back:
      rangeMode === 'months'
        ? Math.max(1, Math.min(120, Number(raw.months_back || fallback.months_back || 6)))
        : null,
    max_results:
      raw.max_results == null
        ? fallback.max_results
        : Math.max(1, Math.min(100000, Number(raw.max_results || fallback.max_results || 20000))),
    resume_mode: raw.resume_mode === 'restart' ? 'restart' : fallback.resume_mode || 'continue',
    download_attachments:
      raw.download_attachments == null
        ? fallback.download_attachments !== false
        : raw.download_attachments === true,
    max_attachment_bytes:
      raw.max_attachment_bytes == null
        ? fallback.max_attachment_bytes || 25 * 1024 * 1024
        : Math.max(
            1,
            Math.min(100 * 1024 * 1024, Number(raw.max_attachment_bytes || 25 * 1024 * 1024))
          ),
  }
}

function mapLegacyWindowToEmailPreferences(
  window: '6m' | '1y' | '2y' | '3y' | 'all' | undefined,
  fallback: {
    range_mode: 'months' | 'all' | 'future'
    months_back: number | null
    max_results: number | null
    resume_mode?: 'continue' | 'restart'
    download_attachments?: boolean
    max_attachment_bytes?: number | null
  }
) {
  if (!window) return fallback
  if (window === 'all') {
    return {
      ...fallback,
      range_mode: 'all' as const,
      months_back: null,
    }
  }
  const monthsByWindow = {
    '6m': 6,
    '1y': 12,
    '2y': 24,
    '3y': 36,
  } as const
  return {
    ...fallback,
    range_mode: 'months' as const,
    months_back: monthsByWindow[window],
  }
}

function buildSyncRequestFromPayload(profile: any, payload: any) {
  const products =
    payload.type === 'all' ? (['calendar', 'contacts', 'email'] as const) : [payload.type]
  const calendarPreferences =
    payload.calendar ||
    (payload.type === 'calendar' || payload.type === 'all'
      ? {
          range_mode: payload.range_mode,
          months_back: payload.months_back,
        }
      : null)
  const contactsPreferences =
    payload.contacts ||
    (payload.type === 'contacts' || payload.type === 'all'
      ? {
          limit_mode: typeof payload.contacts_limit === 'number' ? 'number' : undefined,
          limit: payload.contacts_limit,
        }
      : null)
  const emailPreferences =
    payload.email ||
    (payload.type === 'email' || payload.type === 'all'
      ? {
          range_mode: payload.range_mode,
          months_back: payload.months_back,
          max_results: payload.max_mail_results,
        }
      : null)

  return {
    account_scope: payload.account_scope,
    selected_account_id: payload.selected_account_id,
    message_ref: payload.message_ref,
    products: [...products],
    calendar_preferences: {
      ...profile.calendar_preferences,
      ...(calendarPreferences || {}),
    },
    contacts_preferences: {
      ...profile.contacts_preferences,
      ...(contactsPreferences || {}),
    },
    email_preferences: normalizeEmailPreferences(
      mapLegacyWindowToEmailPreferences(payload.window, {
        ...profile.email_preferences,
        ...(emailPreferences || {}),
      }),
      profile.email_preferences
    ),
  }
}

function productsFromAccountSettings(
  current: AccountAutoSyncProduct[],
  body: z.infer<typeof accountSettingsSchema>
): AccountAutoSyncProduct[] | null {
  if (body.auto_sync_products) {
    return Array.from(new Set(body.auto_sync_products))
  }

  const hasBooleanPatch =
    body.calendar_sync_enabled !== undefined ||
    body.contacts_sync_enabled !== undefined ||
    body.email_sync_enabled !== undefined
  if (!hasBooleanPatch) return null

  const next = new Set<AccountAutoSyncProduct>(current)
  if (body.calendar_sync_enabled !== undefined) {
    if (body.calendar_sync_enabled) next.add('calendar')
    else next.delete('calendar')
  }
  if (body.contacts_sync_enabled !== undefined) {
    if (body.contacts_sync_enabled) next.add('contacts')
    else next.delete('contacts')
  }
  if (body.email_sync_enabled !== undefined) {
    if (body.email_sync_enabled) next.add('email')
    else next.delete('email')
  }
  return Array.from(next)
}

async function loadOwnedMicrosoftAccount(tenantId: string, userId: string, accountId: string, reconnect = false) {
  return reconnect
    ? integrationAccountService.getOAuthReconnectAccount(tenantId, userId, 'microsoft', accountId)
    : integrationAccountService.getActiveAccount(tenantId, userId, 'microsoft', accountId)
}

async function syncMicrosoftPeriodicProfileFromAccounts(tenantId: string, userId: string) {
  const [profile, accounts] = await Promise.all([
    integrationSyncProfileService.getProfile(tenantId, userId, 'microsoft'),
    integrationAccountService.getActiveAccounts(tenantId, userId, 'microsoft'),
  ])
  const nextPeriodic = new Set<AccountAutoSyncProduct>()
  for (const account of accounts) {
    for (const product of integrationAccountService.getAccountAutoSyncProducts(
      account,
      profile.periodic_sync_products
    )) {
      nextPeriodic.add(product)
    }
  }
  return integrationSyncProfileService.upsertProfile(tenantId, userId, 'microsoft', {
    periodic_sync_products: Array.from(nextPeriodic),
  })
}

async function buildMicrosoftStatus(tenantId: string, userId: string) {
  const [status, profile] = await Promise.all([
    integrationAccountService.getProviderStatus(tenantId, userId, 'microsoft'),
    integrationSyncProfileService.getProfile(tenantId, userId, 'microsoft'),
  ])

  return {
    connected: status.connected,
    calendar_sync_enabled: status.accounts.some(
      (account) =>
        account.heartbeat_sync_enabled &&
        integrationAccountService
          .getAccountAutoSyncProducts(account, profile.periodic_sync_products)
          .includes('calendar')
    ),
    contacts_sync_enabled: status.accounts.some(
      (account) =>
        account.heartbeat_sync_enabled &&
        integrationAccountService
          .getAccountAutoSyncProducts(account, profile.periodic_sync_products)
          .includes('contacts')
    ),
    email_sync_enabled: status.accounts.some(
      (account) =>
        account.heartbeat_sync_enabled &&
        integrationAccountService
          .getAccountAutoSyncProducts(account, profile.periodic_sync_products)
          .includes('email')
    ),
    primary_account_id: status.primary_account_id || null,
    primary_account_email: status.primary_account_email || null,
    credentialHealth: status.credentialHealth || null,
    last_calendar_sync: status.last_calendar_sync,
    last_contacts_sync: status.last_contacts_sync,
    last_email_sync: status.last_email_sync,
    future_sync_enabled_count: status.accounts.filter((account) => {
      const products = integrationAccountService.getAccountAutoSyncProducts(
        account,
        profile.periodic_sync_products
      )
      return account.heartbeat_sync_enabled && products.length > 0
    }).length,
    accounts: status.accounts.map((account) => {
      const autoSyncProducts = integrationAccountService.getAccountAutoSyncProducts(
        account,
        profile.periodic_sync_products
      )
      return {
        id: account.id,
        label: account.account_label,
        email: account.account_email,
        status: account.status,
        is_primary: account.is_primary,
        auto_sync_products: autoSyncProducts,
        future_sync_enabled: account.heartbeat_sync_enabled && autoSyncProducts.length > 0,
        heartbeat_sync_enabled: account.heartbeat_sync_enabled,
        sync_health: account.sync_health,
        sync_health_reason: account.sync_health_reason,
        sync_health_since: account.sync_health_since,
        effective_sync_enabled: account.effective_sync_enabled,
        next_sync_at: account.next_sync_at || null,
        next_retry_at: account.next_retry_at || null,
        last_error: account.last_heartbeat_error || null,
        last_heartbeat_error: account.last_heartbeat_error || null,
        last_calendar_sync: account.last_calendar_sync || null,
        last_contacts_sync: account.last_contacts_sync || null,
        last_email_sync: account.last_email_sync || null,
      }
    }),
    sync_profile: profile,
  }
}

export async function microsoftIntegrationRoutes(fastify: FastifyInstance): Promise<void> {
  fastify.get(
    '/api/integrations/microsoft/auth',
    {
      preHandler: [requireAuth],
    },
    async (request: FastifyRequest, reply: FastifyReply) => {
      try {
        const userId = request.user?.id
        const tenantId = resolveIntegrationRequestTenant(request)
        if (!userId || !tenantId) {
          return reply.status(401).send({ error: 'Unauthorized' })
        }

        const oauthConfig = await oauthClientConfigService.getEffectiveConfig(tenantId, 'microsoft')
        if (!oauthConfig) {
          return reply.status(500).send({
            code: 'OAUTH_APPLICATION_MISSING',
            error:
              'Microsoft OAuth client is not configured. Configure it in Settings > Integrations.',
          })
        }
        const microsoftAuth = createMicrosoftAuthService({
          clientId: oauthConfig.client_id,
          clientSecret: oauthConfig.client_secret,
          tenantId: oauthConfig.oauth_tenant_id || 'common',
          redirectUri: resolveOAuthRedirectUri(oauthConfig.redirect_uri),
        })

        const redirectTarget =
          typeof (request.query as any)?.redirect === 'string'
            ? (request.query as any).redirect
            : undefined
        let connectIntentId =
          typeof (request.query as any)?.connect_intent_id === 'string'
            ? (request.query as any).connect_intent_id
            : undefined
        const reconnectAccountId =
          typeof (request.query as any)?.account_id === 'string'
            ? (request.query as any).account_id
            : typeof (request.query as any)?.reconnect_account_id === 'string'
              ? (request.query as any).reconnect_account_id
              : undefined

        let reconnectConfigRevision: number | undefined
        if (reconnectAccountId) {
          const account = await loadOwnedMicrosoftAccount(tenantId, userId, reconnectAccountId, true)
          if (!account) {
            return reply.status(404).send({ error: 'Microsoft account not found' })
          }
          if (!Number.isSafeInteger(account.config_revision) || Number(account.config_revision) < 1) {
            return reply.status(409).send({
              error: 'The connected account changed. Reload and try again.',
            })
          }
          reconnectConfigRevision = Number(account.config_revision)
        }

        if (!connectIntentId) {
          const currentProfile = await integrationSyncProfileService.getProfile(
            tenantId,
            userId,
            'microsoft'
          )
          const connectIntent = await integrationSyncProfileService.createConnectIntent({
            tenantId,
            userId,
            provider: 'microsoft',
            redirectUrl: redirectTarget || null,
            payload: { profile: currentProfile },
          })
          connectIntentId = connectIntent.id
        }

        const browserBinding = createOAuthBrowserBinding('microsoft')
        const state = generateStateToken({
          userId,
          tenantId,
          oauthConfigId: oauthConfig.id,
          oauthConfigVersion: oauthConfig.version,
          redirect: redirectTarget,
          connectIntentId,
          reconnectAccountId,
          reconnectConfigRevision,
          browserBindingFlowId: browserBinding.flowId,
          browserBindingDigest: browserBinding.digest,
        })

        const url = await microsoftAuth.getAuthUrl(state, [...MICROSOFT_SCOPES.ALL])
        reply.header(
          'Set-Cookie',
          serializeOAuthBrowserBindingCookie({
            cookieName: browserBinding.cookieName,
            cookieValue: browserBinding.cookieValue,
            callbackPath: '/api/integrations/microsoft/callback',
            maxAgeSeconds: OAUTH_STATE_TTL_MS / 1000,
            secure: usesSecureOAuthBrowserCookie(getPublicAppUrl()),
          })
        )
        return reply.send({ url })
      } catch (error: any) {
        fastify.log.error(
          { error: redactSensitiveForLog(error) },
          'Microsoft OAuth initiation failed'
        )
        return reply.status(500).send({
          error: redactSensitiveErrorMessage(error) || 'Failed to initiate Microsoft OAuth',
        })
      }
    }
  )

  fastify.get(
    '/api/integrations/microsoft/health',
    {
      preHandler: [requireAuth],
    },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const tenantId = resolveIntegrationRequestTenant(request)
      if (!tenantId) {
        return reply.status(401).send({ error: 'Unauthorized' })
      }
      const snapshot = await oauthClientConfigService.getSnapshot(tenantId, 'microsoft')
      return reply.send({
        configured: snapshot.configured,
        source: snapshot.source,
        issues: snapshot.configured ? [] : ['No effective Microsoft OAuth client config found'],
        fingerprint: snapshot.fingerprint,
        version: snapshot.version,
        rotatedAt: snapshot.rotated_at,
      })
    }
  )

  fastify.get(
    '/api/integrations/microsoft/callback',
    async (request: FastifyRequest, reply: FastifyReply) => {
      const publicUrl = getPublicAppUrl()
      const fallbackSuccess = `${publicUrl}/account/connections?success=microsoft_connected`
      const fallbackError = `${publicUrl}/account/connections?error=microsoft_oauth_failed`
      let failureRedirect = fallbackError

      try {
        const parsed = oauthCallbackSchema.safeParse(request.query)
        if (!parsed.success) {
          return reply.redirect(fallbackError)
        }

        const { code, state, error } = parsed.data
        const verifiedStateData = state ? consumeStateToken(state) : null
        if (
          !verifiedStateData ||
          !matchesOAuthBrowserBinding({
            cookieHeader: request.headers.cookie,
            provider: 'microsoft',
            flowId: verifiedStateData.browserBindingFlowId,
            expectedDigest: verifiedStateData.browserBindingDigest,
          })
        ) {
          return reply.redirect(withOAuthCallbackError(fallbackError, 'invalid_oauth_state'))
        }
        if (request.headers.authorization) {
          await requireAuth(request, reply)
          if (reply.sent) return reply
          if (
            request.user?.id !== verifiedStateData.userId ||
            request.tenantId !== verifiedStateData.tenantId
          ) {
            return reply.redirect(withOAuthCallbackError(fallbackError, 'invalid_oauth_state'))
          }
        }
        const cookieName = oauthBrowserBindingCookieName(
          'microsoft',
          verifiedStateData.browserBindingFlowId
        )
        if (!cookieName) {
          return reply.redirect(withOAuthCallbackError(fallbackError, 'invalid_oauth_state'))
        }
        reply.header(
          'Set-Cookie',
          clearOAuthBrowserBindingCookie({
            cookieName,
            callbackPath: '/api/integrations/microsoft/callback',
            secure: usesSecureOAuthBrowserCookie(getPublicAppUrl()),
          })
        )
        const callbackEntry = resolveOAuthCallbackEntry({
          stateToken: state,
          code,
          providerError: error,
          fallbackSuccess,
          fallbackError,
          failureError: 'microsoft_oauth_failed',
          consumeState: (candidate) => (candidate === state ? verifiedStateData : null),
        })
        if (callbackEntry.action === 'redirect') {
          return reply.redirect(callbackEntry.redirect)
        }

        const { stateData, callbackRedirect } = callbackEntry
        failureRedirect = callbackRedirect
        if (!code) {
          return reply.redirect(withOAuthCallbackError(callbackRedirect, 'microsoft_oauth_failed'))
        }

        return await runWithDatabaseTenantContext(
          {
            tenantId: stateData.tenantId,
            userId: stateData.userId,
            tenantRole: 'member',
            isPlatformAdmin: false,
          },
          async () => {
            const oauthConfig = await oauthClientConfigService.getEffectiveConfigById(
              stateData.tenantId,
              'microsoft',
              stateData.oauthConfigId
            )
            if (!oauthConfig || oauthConfig.version !== stateData.oauthConfigVersion) {
              return reply.redirect(
                withOAuthCallbackError(callbackRedirect, 'microsoft_oauth_credential_changed')
              )
            }

            const reconnectAccount = stateData.reconnectAccountId
              ? await loadOwnedMicrosoftAccount(
                  stateData.tenantId,
                  stateData.userId,
                  stateData.reconnectAccountId,
                  true
                )
              : null
            if (stateData.reconnectAccountId && !reconnectAccount) {
              const reconnectError = new Error('Microsoft account not found') as Error & {
                code?: string
              }
              reconnectError.code = 'microsoft_account_not_found'
              throw reconnectError
            }
            if (
              stateData.reconnectAccountId &&
              Number(reconnectAccount?.config_revision) !== stateData.reconnectConfigRevision
            ) {
              return reply.redirect(
                withOAuthCallbackError(callbackRedirect, 'microsoft_account_changed')
              )
            }

            if (!stateData.connectIntentId) {
              const intentError = new Error('microsoft connect intent is missing') as Error & {
                code?: string
              }
              intentError.code = 'microsoft_connect_intent_missing'
              throw intentError
            }
            const consumedIntent = await integrationSyncProfileService.consumeConnectIntent({
              tenantId: stateData.tenantId,
              userId: stateData.userId,
              provider: 'microsoft',
              intentId: stateData.connectIntentId,
            })
            if (!consumedIntent?.payload?.profile) {
              const intentError = new Error(
                'microsoft connect intent is invalid or already used'
              ) as Error & {
                code?: string
              }
              intentError.code = 'microsoft_connect_intent_unavailable'
              throw intentError
            }

            const microsoftAuth = createMicrosoftAuthService({
              clientId: oauthConfig.client_id,
              clientSecret: oauthConfig.client_secret,
              tenantId: oauthConfig.oauth_tenant_id || 'common',
              redirectUri: resolveOAuthRedirectUri(oauthConfig.redirect_uri),
            })

            const tokens = await microsoftAuth.exchangeCodeForTokens(code)
              .catch((cause) => integrationSyncProfileService.recordRejectedAppSecret(consumedIntent, cause))
            const userInfo = await microsoftAuth.getUserInfo(tokens.access_token)

            const expiresAt = tokens.expiry_date
              ? new Date(tokens.expiry_date)
              : new Date(Date.now() + 3600 * 1000)

            const accountEmail = userInfo.mail || userInfo.userPrincipalName || null

            if (reconnectAccount) {
              if (reconnectAccount.provider_account_id !== userInfo.id) {
                const mismatchError = new Error(
                  'Reconnect must use the same Microsoft account that is already linked.'
                ) as Error & { code?: string }
                mismatchError.code = 'microsoft_account_mismatch'
                throw mismatchError
              }
            }

            const accountResult = await integrationAccountService.upsertOAuthAccount({
              tenantId: stateData.tenantId,
              userId: stateData.userId,
              provider: 'microsoft',
              expectedAccountId: stateData.reconnectAccountId,
              expectedConfigRevision: stateData.reconnectConfigRevision,
              providerAccountId: userInfo.id,
              accountEmail,
              accountLabel: accountEmail || userInfo.displayName || 'Microsoft account',
              providerTenantId: oauthConfig.oauth_tenant_id || null,
              oauthClientConfigId: oauthConfig.id,
              accessToken: tokens.access_token,
              refreshToken: tokens.refresh_token || undefined,
              scopes: (tokens.scope || '')
                .split(' ')
                .map((s) => s.trim())
                .filter(Boolean),
              expiresAt,
              enabledProducts: {
                calendar: true,
                contacts: true,
                mail: true,
              },
              metadata: {
                display_name: userInfo.displayName,
                user_principal_name: userInfo.userPrincipalName,
              },
            })

            const syncProfile = await integrationSyncProfileService.upsertProfile(
              stateData.tenantId,
              stateData.userId,
              'microsoft',
              consumedIntent.payload.profile
            )

            const retainedAutoSyncProducts = integrationAccountService.getAccountAutoSyncProducts(
              accountResult.account,
              syncProfile.periodic_sync_products
            )
            // A completed OAuth exchange for an existing account is a reconnect even when it
            // came through the ordinary connect flow. Resume its schedule after storing the grant.
            await integrationAccountService.updateAccountAutoSyncProducts({
              tenantId: stateData.tenantId,
              userId: stateData.userId,
              provider: 'microsoft',
              accountId: accountResult.account.id,
              products:
                !accountResult.wasCreated && retainedAutoSyncProducts.length > 0
                  ? retainedAutoSyncProducts
                  : syncProfile.periodic_sync_products,
              nextSyncAt: new Date(),
            })

            const initialProducts = consumedIntent
              ? Array.isArray(consumedIntent.payload?.profile?.initial_sync_products)
                ? consumedIntent.payload.profile.initial_sync_products
                : []
              : syncProfile.initial_sync_products

            if (initialProducts.length > 0) {
              const requestProfile = integrationSyncService.buildRequestFromProfile(syncProfile, {
                account_scope: 'connected_account',
                products: initialProducts,
              })

              setImmediate(() => {
                void integrationSyncService
                  .runProviderSync({
                    tenantId: stateData.tenantId,
                    userId: stateData.userId,
                    provider: 'microsoft',
                    request: requestProfile,
                    trigger: accountResult.wasCreated ? 'initial_connect' : 'reconnect_resume',
                    connectedAccountId: accountResult.account.id,
                  })
                  .catch((syncError) => {
                    fastify.log.error(
                      { syncError: redactSensitiveForLog(syncError) },
                      'Microsoft initial sync after connect failed'
                    )
                  })
              })
            }

            return reply.redirect(callbackRedirect)
          }
        )
      } catch (error: any) {
        const errorCode =
          typeof error?.code === 'string'
            ? error.code
            : typeof error?.message === 'string'
              ? error.message
                  .toLowerCase()
                  .replace(/[^a-z0-9]+/g, '_')
                  .replace(/^_+|_+$/g, '')
                  .slice(0, 80) || 'microsoft_oauth_failed'
              : 'microsoft_oauth_failed'

        fastify.log.error(
          { error: redactSensitiveForLog(error), errorCode },
          'Microsoft OAuth callback failed'
        )
        return reply.redirect(
          withOAuthCallbackError(failureRedirect, 'microsoft_oauth_failed', errorCode)
        )
      }
    }
  )

  fastify.get(
    '/api/integrations/microsoft/status',
    {
      preHandler: [requireAuth],
    },
    async (request: FastifyRequest, reply: FastifyReply) => {
      try {
        const userId = request.user?.id
        const tenantId = resolveIntegrationRequestTenant(request)
        if (!userId || !tenantId) {
          return reply.status(401).send({ error: 'Unauthorized' })
        }

        const status = await buildMicrosoftStatus(tenantId, userId)
        return reply.send({
          ...status,
          provider: 'microsoft',
          sync_status: status.connected ? 'active' : 'disconnected',
        })
      } catch (error: any) {
        fastify.log.error({ error: redactSensitiveForLog(error) }, 'Failed to get Microsoft status')
        return reply.status(500).send({
          error: redactSensitiveErrorMessage(error) || 'Failed to get Microsoft status',
        })
      }
    }
  )

  fastify.post(
    '/api/integrations/microsoft/sync',
    {
      preHandler: [requireAuth],
    },
    async (request: FastifyRequest, reply: FastifyReply) => {
      try {
        const userId = request.user?.id
        const tenantId = resolveIntegrationRequestTenant(request)
        if (!userId || !tenantId) {
          return reply.status(401).send({ error: 'Unauthorized' })
        }

        const body = syncBodySchema.safeParse(request.body || {})
        if (!body.success) {
          return reply
            .status(400)
            .send({ error: 'Invalid sync request', details: body.error.issues })
        }
        if (
          body.data.message_ref &&
          (body.data.type !== 'email' ||
            body.data.account_scope !== 'selected' ||
            !body.data.selected_account_id ||
            body.data.background)
        ) {
          return reply
            .status(400)
            .send({
              error: 'Exact message sync requires synchronous email sync and one selected account',
            })
        }
        if (body.data.account_scope === 'selected' && !body.data.selected_account_id) {
          return reply
            .status(400)
            .send({ error: 'selected_account_id is required when account_scope is selected' })
        }
        if (body.data.account_scope === 'selected' && body.data.selected_account_id) {
          const account = await loadOwnedMicrosoftAccount(
            tenantId,
            userId,
            body.data.selected_account_id
          )
          if (!account) return reply.status(404).send({ error: 'Microsoft account not found' })
        }

        const profile = await integrationSyncProfileService.getProfile(
          tenantId,
          userId,
          'microsoft'
        )
        const requestProfile = buildSyncRequestFromPayload(profile, body.data)
        if (body.data.background) {
          void integrationSyncService
            .runProviderSync({
              tenantId,
              userId,
              provider: 'microsoft',
              request: requestProfile,
              trigger: 'manual',
              connectedAccountId: body.data.selected_account_id,
            })
            .catch((error) => {
              fastify.log.error(
                { error: redactSensitiveForLog(error) },
                'Background Microsoft sync failed'
              )
            })

          return reply.send({
            success: true,
            status: 'running',
            message: 'Microsoft 365 import started in the background',
            account_scope: requestProfile.account_scope,
            accounts_scanned: body.data.account_scope === 'selected' ? 1 : undefined,
            results: {},
            accounts: [],
          })
        }

        const result = await integrationSyncService.runProviderSync({
          tenantId,
          userId,
          provider: 'microsoft',
          request: requestProfile,
          trigger: 'manual',
        })

        return reply.send(result)
      } catch (error: any) {
        fastify.log.error({ error: redactSensitiveForLog(error) }, 'Microsoft sync failed')
        return reply.status(500).send({
          error: (request.body as any)?.message_ref
            ? 'Exact message sync failed or source unavailable'
            : redactSensitiveErrorMessage(error) || 'Failed to sync Microsoft data',
        })
      }
    }
  )

  fastify.patch(
    '/api/integrations/microsoft/settings',
    {
      preHandler: [requireAuth],
    },
    async (request: FastifyRequest, reply: FastifyReply) => {
      try {
        const userId = request.user?.id
        const tenantId = resolveIntegrationRequestTenant(request)
        if (!userId || !tenantId) {
          return reply.status(401).send({ error: 'Unauthorized' })
        }

        const body = settingsSchema.safeParse(request.body)
        if (!body.success) {
          return reply.status(400).send({
            error: 'Invalid request body',
            details: body.error.issues,
          })
        }

        const currentProfile = await integrationSyncProfileService.getProfile(
          tenantId,
          userId,
          'microsoft'
        )
        const nextPeriodic = new Set(currentProfile.periodic_sync_products)
        if (body.data.calendar_sync_enabled !== undefined) {
          if (body.data.calendar_sync_enabled) nextPeriodic.add('calendar')
          else nextPeriodic.delete('calendar')
        }
        if (body.data.contacts_sync_enabled !== undefined) {
          if (body.data.contacts_sync_enabled) nextPeriodic.add('contacts')
          else nextPeriodic.delete('contacts')
        }
        if (body.data.email_sync_enabled !== undefined) {
          if (body.data.email_sync_enabled) nextPeriodic.add('email')
          else nextPeriodic.delete('email')
        }

        await integrationSyncProfileService.upsertProfile(tenantId, userId, 'microsoft', {
          periodic_sync_products: Array.from(nextPeriodic),
        })
        if (body.data.primary_account_id) {
          try {
            await integrationAccountService.setPrimaryAccount(
              tenantId,
              userId,
              'microsoft',
              body.data.primary_account_id
            )
          } catch (error: any) {
            return reply.status(400).send({
              error: error?.message || 'Invalid primary account selection for Microsoft.',
            })
          }
        }

        return reply.send(await buildMicrosoftStatus(tenantId, userId))
      } catch (error: any) {
        fastify.log.error(
          { error: redactSensitiveForLog(error) },
          'Failed to update Microsoft settings'
        )
        return reply.status(500).send({
          error: redactSensitiveErrorMessage(error) || 'Failed to update Microsoft settings',
        })
      }
    }
  )

  fastify.patch<{ Params: { accountId: string } }>(
    '/api/integrations/microsoft/accounts/:accountId/settings',
    {
      preHandler: [requireAuth],
    },
    async (request, reply) => {
      try {
        const userId = request.user?.id
        const tenantId = resolveIntegrationRequestTenant(request)
        if (!userId || !tenantId) {
          return reply.status(401).send({ error: 'Unauthorized' })
        }

        const body = accountSettingsSchema.safeParse(request.body)
        if (!body.success) {
          return reply.status(400).send({
            error: 'Invalid request body',
            details: body.error.issues,
          })
        }

        const account = await loadOwnedMicrosoftAccount(tenantId, userId, request.params.accountId)
        if (!account) return reply.status(404).send({ error: 'Microsoft account not found' })

        if (body.data.is_primary === true) {
          await integrationAccountService.setPrimaryAccount(
            tenantId,
            userId,
            'microsoft',
            account.id
          )
        }

        const profile = await integrationSyncProfileService.getProfile(
          tenantId,
          userId,
          'microsoft'
        )
        const currentProducts = integrationAccountService.getAccountAutoSyncProducts(
          account,
          profile.periodic_sync_products
        )
        const nextProducts = productsFromAccountSettings(currentProducts, body.data)
        if (nextProducts) {
          await integrationAccountService.updateAccountAutoSyncProducts({
            tenantId,
            userId,
            provider: 'microsoft',
            accountId: account.id,
            products: nextProducts,
            nextSyncAt: new Date(),
          })
          await syncMicrosoftPeriodicProfileFromAccounts(tenantId, userId)
        }

        return reply.send(await buildMicrosoftStatus(tenantId, userId))
      } catch (error: any) {
        fastify.log.error(
          { error: redactSensitiveForLog(error) },
          'Failed to update Microsoft account settings'
        )
        return reply.status(error?.statusCode || 500).send({
          error:
            redactSensitiveErrorMessage(error) || 'Failed to update Microsoft account settings',
        })
      }
    }
  )

  fastify.delete<{ Params: { accountId: string } }>(
    '/api/integrations/microsoft/accounts/:accountId',
    {
      preHandler: [requireAuth],
    },
    async (request, reply) => {
      try {
        const userId = request.user?.id
        const tenantId = resolveIntegrationRequestTenant(request)
        if (!userId || !tenantId) {
          return reply.status(401).send({ error: 'Unauthorized' })
        }

        const account = await loadOwnedMicrosoftAccount(tenantId, userId, request.params.accountId)
        if (!account) return reply.status(404).send({ error: 'Microsoft account not found' })

        await integrationAccountService.disconnectAccount(tenantId, userId, 'microsoft', account.id)
        await syncMicrosoftPeriodicProfileFromAccounts(tenantId, userId)

        return reply.send({
          success: true,
          message: 'Microsoft account disconnected',
          status: await buildMicrosoftStatus(tenantId, userId),
        })
      } catch (error: any) {
        fastify.log.error(
          { error: redactSensitiveForLog(error) },
          'Failed to disconnect Microsoft account'
        )
        return reply.status(error?.statusCode || 500).send({
          error: redactSensitiveErrorMessage(error) || 'Failed to disconnect Microsoft account',
        })
      }
    }
  )

  fastify.delete(
    '/api/integrations/microsoft',
    {
      preHandler: [requireAuth],
    },
    async (request: FastifyRequest, reply: FastifyReply) => {
      try {
        const userId = request.user?.id
        const tenantId = resolveIntegrationRequestTenant(request)
        if (!userId || !tenantId) {
          return reply.status(401).send({ error: 'Unauthorized' })
        }

        await integrationAccountService.disconnectProvider(tenantId, userId, 'microsoft')

        return reply.send({
          success: true,
          message: 'Microsoft integration disconnected',
        })
      } catch (error: any) {
        fastify.log.error(
          { error: redactSensitiveForLog(error) },
          'Failed to disconnect Microsoft integration'
        )
        return reply.status(500).send({
          error: redactSensitiveErrorMessage(error) || 'Failed to disconnect Microsoft integration',
        })
      }
    }
  )
}
