/**
 * Google Integration Routes (Schema V2)
 */

import { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify'
import * as crypto from 'crypto'
import { z } from 'zod'
import { requireAuth } from '../middleware/auth'
import { createGoogleAuthService } from '../services/GoogleAuthService'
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
  scope: z.string().optional(),
  error: z.string().optional(),
})

const syncBodySchema = z.object({
  type: z.enum(['calendar', 'contacts', 'email', 'all']),
  account_scope: z.enum(['primary', 'selected', 'all']).optional().default('primary'),
  selected_account_id: z.string().uuid().optional(),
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
      thread_refresh: z.enum(['inline', 'defer']).optional(),
    })
    .optional(),
  background: z.boolean().optional().default(false),
  window: z.enum(['6m', '1y', '2y', '3y', 'all']).optional(),
  range_mode: z.enum(['months', 'all', 'future']).optional(),
  months_back: z.number().int().min(1).max(120).optional(),
  contacts_limit: z.number().int().min(1).max(100000).optional(),
  max_mail_results: z.number().int().min(1).max(100000).optional(),
})

const cancelSyncBodySchema = z.object({
  run_id: z.string().uuid().optional(),
  type: z.enum(['calendar', 'contacts', 'email']).optional().default('email'),
  selected_account_id: z.string().uuid().nullable().optional(),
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
    thread_refresh?: 'inline' | 'defer'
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
    thread_refresh: raw.thread_refresh === 'defer' ? 'defer' : fallback.thread_refresh || 'inline',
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
    thread_refresh?: 'inline' | 'defer'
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

async function loadOwnedGoogleAccount(tenantId: string, userId: string, accountId: string, reconnect = false) {
  return reconnect
    ? integrationAccountService.getOAuthReconnectAccount(tenantId, userId, 'google', accountId)
    : integrationAccountService.getActiveAccount(tenantId, userId, 'google', accountId)
}

function productFromImportType(type: 'calendar' | 'contacts' | 'email') {
  return type === 'email' ? 'mail' : type
}

async function syncGooglePeriodicProfileFromAccounts(tenantId: string, userId: string) {
  const [profile, accounts] = await Promise.all([
    integrationSyncProfileService.getProfile(tenantId, userId, 'google'),
    integrationAccountService.getActiveAccounts(tenantId, userId, 'google'),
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
  return integrationSyncProfileService.upsertProfile(tenantId, userId, 'google', {
    periodic_sync_products: Array.from(nextPeriodic),
  })
}

async function buildGoogleStatus(tenantId: string, userId: string) {
  const [status, profile] = await Promise.all([
    integrationAccountService.getProviderStatus(tenantId, userId, 'google'),
    integrationSyncProfileService.getProfile(tenantId, userId, 'google'),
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

export async function googleIntegrationRoutes(fastify: FastifyInstance): Promise<void> {
  fastify.get(
    '/api/integrations/google/auth',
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

        const oauthConfig = await oauthClientConfigService.getEffectiveConfig(tenantId, 'google')
        if (!oauthConfig) {
          return reply.status(500).send({
            code: 'OAUTH_APPLICATION_MISSING',
            error:
              'Google OAuth client is not configured. Configure it in Settings > Integrations.',
          })
        }
        const googleAuth = createGoogleAuthService({
          clientId: oauthConfig.client_id,
          clientSecret: oauthConfig.client_secret,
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
          const account = await loadOwnedGoogleAccount(tenantId, userId, reconnectAccountId, true)
          if (!account) {
            return reply.status(404).send({ error: 'Google account not found' })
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
            'google'
          )
          const connectIntent = await integrationSyncProfileService.createConnectIntent({
            tenantId,
            userId,
            provider: 'google',
            redirectUrl: redirectTarget || null,
            payload: { profile: currentProfile },
          })
          connectIntentId = connectIntent.id
        }

        const browserBinding = createOAuthBrowserBinding('google')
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

        const scopes = [
          'openid',
          'email',
          'profile',
          'https://www.googleapis.com/auth/calendar',
          'https://www.googleapis.com/auth/contacts.readonly',
          'https://www.googleapis.com/auth/gmail.modify',
        ]

        const url = await googleAuth.getAuthUrl(state, scopes)
        reply.header(
          'Set-Cookie',
          serializeOAuthBrowserBindingCookie({
            cookieName: browserBinding.cookieName,
            cookieValue: browserBinding.cookieValue,
            callbackPath: '/api/integrations/google/callback',
            maxAgeSeconds: OAUTH_STATE_TTL_MS / 1000,
            secure: usesSecureOAuthBrowserCookie(getPublicAppUrl()),
          })
        )
        return reply.send({ url })
      } catch (error: any) {
        fastify.log.error(
          { error: redactSensitiveForLog(error) },
          'Failed to initiate Google OAuth'
        )
        return reply.status(500).send({
          error: redactSensitiveErrorMessage(error) || 'Failed to initiate Google OAuth',
        })
      }
    }
  )

  fastify.get(
    '/api/integrations/google/callback',
    async (request: FastifyRequest, reply: FastifyReply) => {
      const publicUrl = getPublicAppUrl()
      const fallbackSuccess = `${publicUrl}/account/connections?success=google_connected`
      const fallbackError = `${publicUrl}/account/connections?error=google_oauth_failed`
      let failureRedirect = fallbackError

      try {
        const parsed = oauthCallbackSchema.safeParse(request.query)
        if (!parsed.success) {
          return reply.redirect(fallbackError)
        }

        const { code, state, scope, error } = parsed.data
        const verifiedStateData = state ? consumeStateToken(state) : null
        if (
          !verifiedStateData ||
          !matchesOAuthBrowserBinding({
            cookieHeader: request.headers.cookie,
            provider: 'google',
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
          'google',
          verifiedStateData.browserBindingFlowId
        )
        if (!cookieName) {
          return reply.redirect(withOAuthCallbackError(fallbackError, 'invalid_oauth_state'))
        }
        reply.header(
          'Set-Cookie',
          clearOAuthBrowserBindingCookie({
            cookieName,
            callbackPath: '/api/integrations/google/callback',
            secure: usesSecureOAuthBrowserCookie(getPublicAppUrl()),
          })
        )
        const callbackEntry = resolveOAuthCallbackEntry({
          stateToken: state,
          code,
          providerError: error,
          fallbackSuccess,
          fallbackError,
          failureError: 'google_oauth_failed',
          consumeState: (candidate) => (candidate === state ? verifiedStateData : null),
        })
        if (callbackEntry.action === 'redirect') {
          return reply.redirect(callbackEntry.redirect)
        }

        const { stateData, callbackRedirect } = callbackEntry
        failureRedirect = callbackRedirect
        if (!code) {
          return reply.redirect(withOAuthCallbackError(callbackRedirect, 'google_oauth_failed'))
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
              'google',
              stateData.oauthConfigId
            )

            if (!oauthConfig || oauthConfig.version !== stateData.oauthConfigVersion) {
              return reply.redirect(
                withOAuthCallbackError(callbackRedirect, 'google_oauth_credential_changed')
              )
            }

            const reconnectAccount = stateData.reconnectAccountId
              ? await loadOwnedGoogleAccount(
                  stateData.tenantId,
                  stateData.userId,
                  stateData.reconnectAccountId,
                  true
                )
              : null
            if (stateData.reconnectAccountId && !reconnectAccount) {
              const reconnectError = new Error('Google account not found') as Error & {
                code?: string
              }
              reconnectError.code = 'google_account_not_found'
              throw reconnectError
            }
            if (
              stateData.reconnectAccountId &&
              Number(reconnectAccount?.config_revision) !== stateData.reconnectConfigRevision
            ) {
              return reply.redirect(
                withOAuthCallbackError(callbackRedirect, 'google_account_changed')
              )
            }

            if (!stateData.connectIntentId) {
              const intentError = new Error('google connect intent is missing') as Error & {
                code?: string
              }
              intentError.code = 'google_connect_intent_missing'
              throw intentError
            }
            const consumedIntent = await integrationSyncProfileService.consumeConnectIntent({
              tenantId: stateData.tenantId,
              userId: stateData.userId,
              provider: 'google',
              intentId: stateData.connectIntentId,
            })
            if (!consumedIntent?.payload?.profile) {
              const intentError = new Error(
                'google connect intent is invalid or already used'
              ) as Error & {
                code?: string
              }
              intentError.code = 'google_connect_intent_unavailable'
              throw intentError
            }

            const googleAuth = createGoogleAuthService({
              clientId: oauthConfig.client_id,
              clientSecret: oauthConfig.client_secret,
              redirectUri: resolveOAuthRedirectUri(oauthConfig.redirect_uri),
            })

            const tokenResponse = await googleAuth.exchangeCodeForTokens(code)
              .catch((cause) => integrationSyncProfileService.recordRejectedAppSecret(consumedIntent, cause))
            let userInfo
            try {
              userInfo = await googleAuth.getUserInfo(tokenResponse.access_token)
            } catch (lookupError) {
              if (!tokenResponse.id_token) {
                throw lookupError
              }
              fastify.log.warn(
                { lookupError },
                'Google userinfo endpoint failed, falling back to id_token claims'
              )
              userInfo = await googleAuth.getUserInfoFromIdToken(tokenResponse.id_token)
            }

            const scopes = (tokenResponse.scope || scope || '')
              .split(' ')
              .map((s) => s.trim())
              .filter(Boolean)

            const expiresAt = tokenResponse.expiry_date
              ? new Date(tokenResponse.expiry_date)
              : new Date(Date.now() + 3600 * 1000)

            if (reconnectAccount) {
              if (reconnectAccount.provider_account_id !== userInfo.id) {
                const mismatchError = new Error(
                  'Reconnect must use the same Google account that is already linked.'
                ) as Error & { code?: string }
                mismatchError.code = 'google_account_mismatch'
                throw mismatchError
              }
            }

            const accountResult = await integrationAccountService.upsertOAuthAccount({
              tenantId: stateData.tenantId,
              userId: stateData.userId,
              provider: 'google',
              expectedAccountId: stateData.reconnectAccountId,
              expectedConfigRevision: stateData.reconnectConfigRevision,
              providerAccountId: userInfo.id,
              accountEmail: userInfo.email,
              accountLabel: userInfo.email || 'Google account',
              oauthClientConfigId: oauthConfig.id,
              accessToken: tokenResponse.access_token,
              refreshToken: tokenResponse.refresh_token || undefined,
              scopes,
              expiresAt,
              enabledProducts: {
                calendar: true,
                contacts: true,
                mail: true,
              },
              metadata: {
                user_name: userInfo.name,
                user_picture: userInfo.picture,
              },
            })

            const profile = await integrationSyncProfileService.upsertProfile(
              stateData.tenantId,
              stateData.userId,
              'google',
              consumedIntent.payload.profile
            )

            const retainedAutoSyncProducts = integrationAccountService.getAccountAutoSyncProducts(
              accountResult.account,
              profile.periodic_sync_products
            )
            // A completed OAuth exchange for an existing account is a reconnect even when it
            // came through the ordinary connect flow. Resume its schedule after storing the grant.
            await integrationAccountService.updateAccountAutoSyncProducts({
              tenantId: stateData.tenantId,
              userId: stateData.userId,
              provider: 'google',
              accountId: accountResult.account.id,
              products:
                !accountResult.wasCreated && retainedAutoSyncProducts.length > 0
                  ? retainedAutoSyncProducts
                  : profile.periodic_sync_products,
              nextSyncAt: new Date(),
            })

            const initialProducts = consumedIntent
              ? Array.isArray(consumedIntent.payload?.profile?.initial_sync_products)
                ? consumedIntent.payload.profile.initial_sync_products
                : []
              : profile.initial_sync_products

            if (initialProducts.length > 0) {
              const requestProfile = integrationSyncService.buildRequestFromProfile(profile, {
                account_scope: 'connected_account',
                products: initialProducts,
              })

              setImmediate(() => {
                void integrationSyncService
                  .runProviderSync({
                    tenantId: stateData.tenantId,
                    userId: stateData.userId,
                    provider: 'google',
                    request: requestProfile,
                    trigger: accountResult.wasCreated ? 'initial_connect' : 'reconnect_resume',
                    connectedAccountId: accountResult.account.id,
                  })
                  .catch((syncError) => {
                    fastify.log.error(
                      { syncError: redactSensitiveForLog(syncError) },
                      'Google initial sync after connect failed'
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
                  .slice(0, 80) || 'google_oauth_failed'
              : 'google_oauth_failed'

        fastify.log.error(
          { error: redactSensitiveForLog(error), errorCode },
          'Google OAuth callback failed'
        )

        return reply.redirect(
          withOAuthCallbackError(failureRedirect, 'google_oauth_failed', errorCode)
        )
      }
    }
  )

  fastify.get(
    '/api/integrations/google/health',
    {
      preHandler: [requireAuth],
    },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const tenantId = resolveIntegrationRequestTenant(request)
      if (!tenantId) {
        return reply.status(401).send({ error: 'Unauthorized' })
      }
      const snapshot = await oauthClientConfigService.getSnapshot(tenantId, 'google')
      return reply.send({
        configured: snapshot.configured,
        source: snapshot.source,
        fingerprint: snapshot.fingerprint,
        version: snapshot.version,
        rotatedAt: snapshot.rotated_at,
      })
    }
  )

  fastify.get(
    '/api/integrations/google/status',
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

        return reply.send(await buildGoogleStatus(tenantId, userId))
      } catch (error: any) {
        fastify.log.error({ error: redactSensitiveForLog(error) }, 'Failed to fetch Google status')
        return reply
          .status(500)
          .send({ error: redactSensitiveErrorMessage(error) || 'Failed to fetch status' })
      }
    }
  )

  fastify.post(
    '/api/integrations/google/sync',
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

        const body = syncBodySchema.safeParse(request.body)
        if (!body.success) {
          return reply
            .status(400)
            .send({ error: 'Invalid sync request', details: body.error.issues })
        }
        if (body.data.account_scope === 'selected' && !body.data.selected_account_id) {
          return reply
            .status(400)
            .send({ error: 'selected_account_id is required when account_scope is selected' })
        }
        if (body.data.account_scope === 'selected' && body.data.selected_account_id) {
          const account = await loadOwnedGoogleAccount(
            tenantId,
            userId,
            body.data.selected_account_id
          )
          if (!account) return reply.status(404).send({ error: 'Google account not found' })
        }

        const profile = await integrationSyncProfileService.getProfile(tenantId, userId, 'google')
        const requestProfile = buildSyncRequestFromPayload(profile, body.data)
        const requestsEmail =
          body.data.type === 'all' || productFromImportType(body.data.type) === 'mail'
        if (requestsEmail && body.data.selected_account_id) {
          const activeRun = await integrationAccountService.findActiveSyncRun({
            tenantId,
            userId,
            provider: 'google',
            product: 'mail',
            accountId: body.data.selected_account_id,
          })
          if (activeRun) {
            return reply.status(409).send({
              error: 'Google email import is already running for this account',
              active_run_id: activeRun.id,
              active_started_at: activeRun.started_at?.toISOString() || null,
              action: 'watch_existing_run',
            })
          }
        }
        if (body.data.background) {
          void integrationSyncService
            .runProviderSync({
              tenantId,
              userId,
              provider: 'google',
              request: requestProfile,
              trigger: 'manual',
              connectedAccountId: body.data.selected_account_id,
            })
            .catch((error) => {
              fastify.log.error(
                { error: redactSensitiveForLog(error) },
                'Background Google sync failed'
              )
            })

          return reply.send({
            success: true,
            status: 'running',
            message: 'Google import started in the background',
            account_scope: requestProfile.account_scope,
            accounts_scanned: body.data.account_scope === 'selected' ? 1 : undefined,
            results: {},
            accounts: [],
          })
        }

        const result = await integrationSyncService.runProviderSync({
          tenantId,
          userId,
          provider: 'google',
          request: requestProfile,
          trigger: 'manual',
        })

        return reply.send(result)
      } catch (error: any) {
        fastify.log.error({ error: redactSensitiveForLog(error) }, 'Google sync failed')
        return reply
          .status(500)
          .send({ error: redactSensitiveErrorMessage(error) || 'Google sync failed' })
      }
    }
  )

  fastify.post(
    '/api/integrations/google/sync/cancel',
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

        const body = cancelSyncBodySchema.safeParse(request.body)
        if (!body.success) {
          return reply
            .status(400)
            .send({ error: 'Invalid cancel request', details: body.error.issues })
        }

        if (body.data.selected_account_id) {
          const account = await loadOwnedGoogleAccount(
            tenantId,
            userId,
            body.data.selected_account_id
          )
          if (!account) return reply.status(404).send({ error: 'Google account not found' })
        }

        const cancelResult = body.data.run_id
          ? await integrationAccountService.requestSyncRunCancel({
              tenantId,
              userId,
              syncRunId: body.data.run_id,
            })
          : await integrationAccountService.requestLatestSyncRunCancel({
              tenantId,
              userId,
              provider: 'google',
              product: productFromImportType(body.data.type),
              accountId: body.data.selected_account_id || null,
            })

        if (!cancelResult) {
          return reply.status(404).send({ error: 'No running Google import found' })
        }

        return reply.send({
          success: true,
          status: cancelResult.already_finished ? 'already_finished' : 'cancel_requested',
          run_id: cancelResult.id,
        })
      } catch (error: any) {
        fastify.log.error({ error: redactSensitiveForLog(error) }, 'Google sync cancel failed')
        return reply
          .status(500)
          .send({ error: redactSensitiveErrorMessage(error) || 'Google sync cancel failed' })
      }
    }
  )

  fastify.patch(
    '/api/integrations/google/settings',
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
          return reply
            .status(400)
            .send({ error: 'Invalid settings payload', details: body.error.issues })
        }

        const currentProfile = await integrationSyncProfileService.getProfile(
          tenantId,
          userId,
          'google'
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

        await integrationSyncProfileService.upsertProfile(tenantId, userId, 'google', {
          periodic_sync_products: Array.from(nextPeriodic),
        })
        if (body.data.primary_account_id) {
          try {
            await integrationAccountService.setPrimaryAccount(
              tenantId,
              userId,
              'google',
              body.data.primary_account_id
            )
          } catch (error: any) {
            return reply.status(400).send({
              error: error?.message || 'Invalid primary account selection for Google.',
            })
          }
        }

        return reply.send(await buildGoogleStatus(tenantId, userId))
      } catch (error: any) {
        fastify.log.error(
          { error: redactSensitiveForLog(error) },
          'Failed to update Google settings'
        )
        return reply
          .status(500)
          .send({ error: redactSensitiveErrorMessage(error) || 'Failed to update settings' })
      }
    }
  )

  fastify.patch<{ Params: { accountId: string } }>(
    '/api/integrations/google/accounts/:accountId/settings',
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
          return reply
            .status(400)
            .send({ error: 'Invalid settings payload', details: body.error.issues })
        }

        const account = await loadOwnedGoogleAccount(tenantId, userId, request.params.accountId)
        if (!account) return reply.status(404).send({ error: 'Google account not found' })

        if (body.data.is_primary === true) {
          await integrationAccountService.setPrimaryAccount(tenantId, userId, 'google', account.id)
        }

        const profile = await integrationSyncProfileService.getProfile(tenantId, userId, 'google')
        const currentProducts = integrationAccountService.getAccountAutoSyncProducts(
          account,
          profile.periodic_sync_products
        )
        const nextProducts = productsFromAccountSettings(currentProducts, body.data)
        if (nextProducts) {
          await integrationAccountService.updateAccountAutoSyncProducts({
            tenantId,
            userId,
            provider: 'google',
            accountId: account.id,
            products: nextProducts,
            nextSyncAt: new Date(),
          })
          await syncGooglePeriodicProfileFromAccounts(tenantId, userId)
        }

        return reply.send(await buildGoogleStatus(tenantId, userId))
      } catch (error: any) {
        fastify.log.error(
          { error: redactSensitiveForLog(error) },
          'Failed to update Google account settings'
        )
        return reply.status(error?.statusCode || 500).send({
          error: redactSensitiveErrorMessage(error) || 'Failed to update Google account settings',
        })
      }
    }
  )

  fastify.post<{ Params: { accountId: string } }>(
    '/api/integrations/google/accounts/:accountId/restart',
    { preHandler: [requireAuth] },
    async (request, reply) => {
      try {
        const userId = request.user?.id
        const tenantId = resolveIntegrationRequestTenant(request)
        if (!userId || !tenantId) {
          return reply.status(401).send({ error: 'UNAUTHORIZED' })
        }

        const account = await loadOwnedGoogleAccount(tenantId, userId, request.params.accountId)
        if (!account) return reply.status(404).send({ error: 'GOOGLE_ACCOUNT_NOT_FOUND' })

        await integrationAccountService.setHeartbeatSyncForAccount({
          tenantId,
          userId,
          provider: 'google',
          accountId: account.id,
          enabled: true,
          resetSyncTokens: true,
        })
        return reply.send({ success: true, scheduled: true })
      } catch (error: any) {
        if (error?.code === 'SYNC_BUSY') {
          return reply.status(409).send({ error: 'SYNC_BUSY' })
        }
        fastify.log.error(
          { error: redactSensitiveForLog(error) },
          'Failed to restart Google account sync'
        )
        return reply.status(500).send({ error: 'GOOGLE_SYNC_RESTART_FAILED' })
      }
    }
  )

  fastify.delete<{ Params: { accountId: string } }>(
    '/api/integrations/google/accounts/:accountId',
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

        const account = await loadOwnedGoogleAccount(tenantId, userId, request.params.accountId)
        if (!account) return reply.status(404).send({ error: 'Google account not found' })

        await integrationAccountService.disconnectAccount(tenantId, userId, 'google', account.id)
        await syncGooglePeriodicProfileFromAccounts(tenantId, userId)

        return reply.send({
          success: true,
          message: 'Google account disconnected',
          status: await buildGoogleStatus(tenantId, userId),
        })
      } catch (error: any) {
        fastify.log.error(
          { error: redactSensitiveForLog(error) },
          'Failed to disconnect Google account'
        )
        return reply.status(error?.statusCode || 500).send({
          error: redactSensitiveErrorMessage(error) || 'Failed to disconnect Google account',
        })
      }
    }
  )

  fastify.delete(
    '/api/integrations/google',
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

        await integrationAccountService.disconnectProvider(tenantId, userId, 'google')

        return reply.send({
          success: true,
          message: 'Google integration disconnected',
        })
      } catch (error: any) {
        fastify.log.error({ error: redactSensitiveForLog(error) }, 'Failed to disconnect Google')
        return reply
          .status(500)
          .send({ error: redactSensitiveErrorMessage(error) || 'Failed to disconnect Google' })
      }
    }
  )
}
