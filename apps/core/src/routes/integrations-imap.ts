/**
 * IMAP Integration Routes (Schema V2)
 */

import { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify'
import { z } from 'zod'
import { mailSetupDiscoveryRequestSchema, mailSetupDiscoveryResponseSchema } from '@sara/contracts'
import { mailDiscoveryService } from '../services/MailDiscoveryService'
import { attemptMailSetupLogin } from '../services/MailSetupLogin'
import { classifyMailSetupConnectionError } from '../services/MailSetupConnectionError'
import { getMailSetupProviderProfile, MAIL_SETUP_PROVIDER_PROFILES } from '../services/mailSetupProviderProfiles'
import { sql } from 'kysely'
import { requireAuth } from '../middleware/auth'
import { getDatabase } from '../config/database'
import { integrationAccountService } from '../services/IntegrationAccountService'
import {
  type EmailSyncPreferences,
  type IntegrationSyncProfile,
  integrationSyncProfileService,
} from '../services/IntegrationSyncProfileService'
import {
  type ProviderSyncRequest,
  integrationSyncService,
} from '../services/IntegrationSyncService'
import { enqueueImapBackgroundSync } from '../services/ImapBackgroundSyncService'
import { externalSyncService } from '../services/ExternalSyncService'
import { imapMailboxService } from '../services/ImapMailboxService'
import { findMailServerConnectError } from '../services/mailServerConnectGuard'
import {
  redactSensitiveErrorMessage,
  redactSensitiveForLog,
} from '../services/logging/SensitiveLogRedaction'

const connectSchema = z.object({
  account_label: z.string().min(1),
  account_email: z.string().email().optional(),
  host: z.string().min(1),
  port: z.number().int().min(1).max(65535),
  secure: z.boolean().default(true),
  username: z.string().min(1),
  password: z.string().min(1),
  auth_mechanism: z.string().optional(),
  email_sync_enabled: z.boolean().optional(),
  origin: z.enum(['acceptance', 'lane_test']).optional(),
  email: z
    .object({
      range_mode: z.enum(['months', 'all', 'future']).optional(),
      months_back: z.number().int().min(1).max(120).nullable().optional(),
      max_results: z.number().int().min(1).max(100000).nullable().optional(),
      folder_mode: z.enum(['default', 'selected', 'all']).optional(),
      selected_folder_source_ids: z.array(z.string().min(1)).optional(),
      include_sent: z.boolean().optional(),
      include_excluded_folder_roles: z.array(z.enum(['trash', 'junk', 'drafts'])).optional(),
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
})

const settingsSchema = z.object({
  email_sync_enabled: z.boolean().optional(),
  primary_account_id: z.string().uuid().nullable().optional(),
})

const reconnectSchema = connectSchema.omit({ email_sync_enabled: true })

/** Log the hostname only; even a mistakenly pasted URL must not disclose its userinfo. */
function imapLogHost(value: unknown): string | null {
  if (typeof value !== 'string') return null
  try {
    const host = new URL(value.includes('://') ? value : `imap://${value}`).hostname.toLowerCase()
    return /^(?:[a-z0-9-]+\.)+[a-z0-9-]+$|^\[[0-9a-f:]+\]$/i.test(host) ? host : null
  } catch { return null }
}

function imapLoginRejectedMessage(body: Record<string, unknown>): string {
  const addressProfile=[body.account_email,body.username].flatMap(value=>typeof value==='string'&&value.includes('@')
    ?[getMailSetupProviderProfile(value.trim().slice(value.lastIndexOf('@')+1))]:[]).find(Boolean)
  const host=imapLogHost(body.host)
  const hostProfile=MAIL_SETUP_PROVIDER_PROFILES.find(profile=>host&&[...profile.domains,...(profile.server_hint_domains??[])].some(domain=>host===domain||host.endsWith(`.${domain}`)))
  const profile=hostProfile??addressProfile
  const hint=profile?.password_hint?`${profile.name} benötigt ein app-spezifisches Passwort. `
    :profile?`Bei ${profile.name} kann ein App-Passwort erforderlich sein. `:''
  return 'Der Mailserver hat die Anmeldung abgelehnt. '+hint+
    'Bitte prüfe den IMAP-Benutzernamen und das Passwort beziehungsweise App-Passwort.'
}

function replyImapConnectionError(
  fastify: FastifyInstance, request: FastifyRequest, reply: FastifyReply, error: unknown, reconnect = false
) {
  const body = request.body && typeof request.body === 'object' && !Array.isArray(request.body)
    ? request.body as Record<string, unknown> : {}
  const context = {
    tenant_id: request.user?.tenant_id || request.tenantId || null,
    user_id: request.user?.id || null,
    imap_host: imapLogHost(body.host),
    port: typeof body.port === 'number' && Number.isInteger(body.port) && body.port > 0 && body.port <= 65535
      ? body.port : null,
  }
  const logMessage = reconnect ? 'Failed to reconnect IMAP account' : 'Failed to connect IMAP account'
  const classification = classifyMailSetupConnectionError(error)
  const guardRefusal = findMailServerConnectError(error)
  if (guardRefusal) {
    fastify.log.warn({ ...context, reason: `mail_server_${guardRefusal.reason}` }, logMessage)
    return reply.status(400).send({ error: guardRefusal.message, ...classification })
  }
  if (classification.code === 'IMAP_LOGIN_REJECTED') {
    // Never log the exception, command, response, username or AUTHENTICATE payload.
    fastify.log.warn({ ...context, reason: 'imap_login_rejected' }, logMessage)
    return reply.status(400).send({ error: imapLoginRejectedMessage(body), ...classification })
  }
  fastify.log.error({ ...context, reason: 'imap_connection_failed' }, logMessage)
  const statusCode = reconnect && error && typeof error === 'object' &&
    'statusCode' in error && typeof error.statusCode === 'number' &&
    Number.isInteger(error.statusCode) && error.statusCode >= 400 && error.statusCode <= 599
      ? error.statusCode : 500
  return reply.status(statusCode).send({
    ...classification,
    error: reconnect
      ? 'Das IMAP-Konto konnte nicht erneut verbunden werden. Bitte versuche es erneut.'
      : 'Das IMAP-Konto konnte nicht verbunden werden. Bitte versuche es erneut.',
  })
}

const accountSettingsSchema = z.object({
  is_primary: z.boolean().optional(),
  email_sync_enabled: z.boolean().optional(),
  email: connectSchema.shape.email,
})

const syncSchema = z.object({
  type: z.enum(['email', 'all']).default('email'),
  account_scope: z.enum(['primary', 'selected', 'all']).optional().default('primary'),
  selected_account_id: z.string().uuid().optional(),
  email: z
    .object({
      range_mode: z.enum(['months', 'all', 'future']).optional(),
      months_back: z.number().int().min(1).max(120).nullable().optional(),
      max_results: z.number().int().min(1).max(100000).nullable().optional(),
      folder_mode: z.enum(['default', 'selected', 'all']).optional(),
      selected_folder_source_ids: z.array(z.string().min(1)).optional(),
      include_sent: z.boolean().optional(),
      include_excluded_folder_roles: z.array(z.enum(['trash', 'junk', 'drafts'])).optional(),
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
  range_mode: z.enum(['months', 'all', 'future']).optional(),
  months_back: z.number().int().min(1).max(120).optional(),
  max_mail_results: z.number().int().min(1).max(100000).optional(),
  background: z.boolean().optional().default(false),
  origin: z.enum(['acceptance', 'lane_test']).optional(),
  notification_group: z.string().regex(/^[A-Za-z0-9._:-]{1,64}$/).optional(),
  dry_run: z.boolean().optional().default(false),
})

type ImapSyncPayload = z.infer<typeof syncSchema>
type ExcludedFolderRole = 'trash' | 'junk' | 'drafts'

function normalizeImapEmailPreferences(
  raw: unknown,
  fallback: EmailSyncPreferences
): EmailSyncPreferences {
  if (!raw || typeof raw !== 'object') {
    return { ...fallback, download_attachments: fallback.download_attachments !== false }
  }
  const values = { ...fallback, ...raw } as Record<string, unknown>
  const rangeMode =
    values.range_mode === 'all' || values.range_mode === 'future' ? values.range_mode : 'months'
  return {
    range_mode: rangeMode,
    months_back:
      rangeMode === 'months'
        ? Math.max(1, Math.min(120, Number(values.months_back || fallback.months_back || 6)))
        : null,
    max_results:
      values.max_results == null
        ? fallback.max_results
        : Math.max(
            1,
            Math.min(100000, Number(values.max_results || fallback.max_results || 20000))
          ),
    folder_mode:
      values.folder_mode === 'selected' || values.folder_mode === 'all'
        ? values.folder_mode
        : 'default',
    selected_folder_source_ids: Array.isArray(values.selected_folder_source_ids)
      ? values.selected_folder_source_ids.map(String).filter(Boolean)
      : [],
    include_sent: values.include_sent === false ? false : true,
    include_excluded_folder_roles: Array.isArray(values.include_excluded_folder_roles)
      ? values.include_excluded_folder_roles
          .map(String)
          .filter(
            (role): role is ExcludedFolderRole =>
              role === 'trash' || role === 'junk' || role === 'drafts'
          )
      : [],
    resume_mode: values.resume_mode === 'restart' ? 'restart' : 'continue',
    download_attachments:
      values.download_attachments == null
        ? fallback.download_attachments !== false
        : values.download_attachments === true,
    max_attachment_bytes:
      values.max_attachment_bytes == null
        ? fallback.max_attachment_bytes || 25 * 1024 * 1024
        : Math.max(
            1,
            Math.min(100 * 1024 * 1024, Number(values.max_attachment_bytes || 25 * 1024 * 1024))
          ),
  }
}

function buildImapRequestFromPayload(
  profile: IntegrationSyncProfile,
  payload: ImapSyncPayload
): ProviderSyncRequest {
  return {
    account_scope: payload.account_scope,
    selected_account_id: payload.selected_account_id,
    products: ['email'],
    calendar_preferences: profile.calendar_preferences,
    contacts_preferences: profile.contacts_preferences,
    email_preferences: normalizeImapEmailPreferences(
      {
        ...(profile.email_preferences || {}),
        ...(payload.email || {}),
        ...(payload.range_mode ? { range_mode: payload.range_mode } : {}),
        ...(payload.months_back ? { months_back: payload.months_back } : {}),
        ...(payload.max_mail_results ? { max_results: payload.max_mail_results } : {}),
      },
      profile.email_preferences
    ),
    dry_run: Boolean(payload.dry_run),
    ...(payload.origin ? { origin: payload.origin } : {}),
    ...(payload.notification_group ? { notification_group: payload.notification_group } : {}),
  }
}

const db = getDatabase()

async function loadOwnedImapAccount(tenantId: string, userId: string, accountId: string) {
  const account = (
    await integrationAccountService.getActiveAccounts(tenantId, userId, 'imap')
  ).find((row) => row.id === accountId)
  return account || null
}

async function listStoredFolders(tenantId: string, userId: string, accountId: string) {
  const rows = await db
    .selectFrom('external_container as ec')
    .leftJoin('external_container_state as ecs', 'ecs.external_container_id', 'ec.id')
    .select([
      'ec.id',
      'ec.source_container_id',
      'ec.name',
      'ec.attributes',
      'ec.sync_state',
      'ecs.uidvalidity',
      'ecs.last_uid',
      'ecs.last_modseq',
      'ecs.last_seen_internaldate',
      'ecs.last_sync_at',
      'ecs.updated_at as state_updated_at',
    ])
    .where('ec.tenant_id', '=', tenantId)
    .where('ec.user_id', '=', userId)
    .where('ec.source_provider', '=', 'imap')
    .where('ec.source_account_id', '=', accountId)
    .where('ec.product', '=', 'mail')
    .where('ec.container_type', '=', 'folder')
    .orderBy('ec.name', 'asc')
    .execute()

  return rows.map((row) => {
    const attributes =
      row.attributes && typeof row.attributes === 'object' ? (row.attributes as any) : {}
    return {
      id: row.id,
      source_id: row.source_container_id,
      path: attributes.path || row.source_container_id,
      name: row.name,
      selectable: attributes.selectable !== false,
      role: attributes.role || 'other',
      special_use: attributes.special_use || null,
      delimiter: attributes.delimiter || null,
      flags: Array.isArray(attributes.flags) ? attributes.flags : [],
      sync_state: row.sync_state,
      cursor: {
        uidvalidity: row.uidvalidity || null,
        last_uid: row.last_uid || null,
        last_modseq: row.last_modseq || null,
        last_seen_internaldate: row.last_seen_internaldate || null,
        last_sync_at: row.last_sync_at || null,
        updated_at: row.state_updated_at || null,
      },
    }
  })
}

async function syncImapPeriodicProfileFlag(tenantId: string, userId: string) {
  const [profile, accounts] = await Promise.all([
    integrationSyncProfileService.getProfile(tenantId, userId, 'imap'),
    integrationAccountService.getActiveAccounts(tenantId, userId, 'imap'),
  ])
  const hasFutureSync = accounts.some((account) => account.heartbeat_sync_enabled)
  const nextPeriodic = new Set(profile.periodic_sync_products)
  if (hasFutureSync) nextPeriodic.add('email')
  else nextPeriodic.delete('email')
  return integrationSyncProfileService.upsertProfile(tenantId, userId, 'imap', {
    periodic_sync_products: Array.from(nextPeriodic),
  })
}

async function buildImapStatus(tenantId: string, userId: string) {
  const [status, profile] = await Promise.all([
    integrationAccountService.getProviderStatus(tenantId, userId, 'imap'),
    integrationSyncProfileService.getProfile(tenantId, userId, 'imap'),
  ])
  const futureSyncEnabledCount = status.accounts.filter(
    (account) => account.effective_sync_enabled
  ).length

  return {
    provider: 'imap',
    connected: status.connected,
    primary_account_id: status.primary_account_id || null,
    primary_account_email: status.primary_account_email || null,
    email_sync_enabled: futureSyncEnabledCount > 0,
    future_sync_enabled_count: futureSyncEnabledCount,
    last_email_sync: status.last_email_sync,
    accounts: status.accounts.map((account) => ({
      id: account.id,
      label: account.account_label,
      email: account.account_email,
      status: account.status,
      is_primary: account.is_primary,
      host: account.imap_host || null,
      port: account.imap_port || null,
      secure: account.imap_secure ?? null,
      username: account.imap_username || null,
      folder_count: account.folder_count || 0,
      mail_folders: account.mail_folders || [],
      mail_import: account.mail_import ?? null,
      mail_import_preferences: normalizeImapEmailPreferences(account.capabilities?.mail_import_preferences, profile.email_preferences),
      active_mail_sync: account.active_mail_sync ?? null,
      future_sync_enabled: account.heartbeat_sync_enabled,
      heartbeat_sync_enabled: account.heartbeat_sync_enabled,
      sync_health: account.sync_health,
      sync_health_reason: account.sync_health_reason,
      sync_health_since: account.sync_health_since,
      effective_sync_enabled: account.effective_sync_enabled,
      next_sync_at: account.next_sync_at || null,
      next_retry_at: account.next_retry_at || null,
      last_heartbeat_error: account.last_heartbeat_error || null,
      last_error: account.last_heartbeat_error || null,
      last_mail_sync: account.last_mail_sync || null,
    })),
    sync_profile: profile,
  }
}

async function startConnectedImapImport(
  tenantId: string, userId: string, accountId: string,
  profile: IntegrationSyncProfile, email: EmailSyncPreferences, origin?: 'acceptance' | 'lane_test'
) {
  try {
    const jobIds = await enqueueImapBackgroundSync({ tenantId, userId, request: {
      account_scope: 'selected', selected_account_id: accountId, products: ['email'],
      calendar_preferences: profile.calendar_preferences, contacts_preferences: profile.contacts_preferences,
      email_preferences: email, dry_run: false,
      ...(origin ? { origin } : {}),
    } })
    return { status: 'queued' as const, job_ids: jobIds }
  } catch {
    // A failed queue submission does not turn a successfully saved connection into a login error.
    return { status: 'failed' as const, message: 'Das Konto ist verbunden, aber der Import konnte nicht gestartet werden. Bitte starte ihn am Konto erneut.' }
  }
}

/** New mail from now on: place the cursor, then switch the periodic sync on. */
export async function enableImapFutureSync(
  tenantId: string, userId: string,
  account: Parameters<typeof externalSyncService.anchorImapFutureSync>[2],
  emailPreferences: EmailSyncPreferences,
) {
  await externalSyncService.anchorImapFutureSync(tenantId, userId, account, {
    rangeMode: emailPreferences.range_mode,
    folderMode: emailPreferences.folder_mode || 'default',
    selectedFolderSourceIds: emailPreferences.selected_folder_source_ids || [],
    includeSent: emailPreferences.include_sent !== false,
    includeExcludedFolderRoles: emailPreferences.include_excluded_folder_roles || [],
  })
  await integrationAccountService.setHeartbeatSyncForAccount({
    tenantId,
    userId,
    provider: 'imap',
    accountId: account.id,
    enabled: true,
    exclusive: false,
    nextSyncAt: new Date(),
  })
}

/**
 * A first connect that failed before the periodic sync was switched on: the mail is meant to sync and
 * nothing has ever run. A mailbox the person paused has run before and stays paused.
 * Ask before signing in again (that queues a run); the answer finishes the setup afterwards.
 */
export async function unfinishedImapConnect(tenantId: string, userId: string, accountId: string) {
  const account = await loadOwnedImapAccount(tenantId, userId, accountId)
  if (!account || account.heartbeat_sync_enabled || !account.enabled_products.mail) return null
  const run = await db.selectFrom('sync_run').select('id').where('tenant_id', '=', tenantId)
    .where('user_id', '=', userId).where('integration_account_id', '=', accountId).limit(1).executeTakeFirst()
  if (run) return null
  return async () => {
    const signedIn = await loadOwnedImapAccount(tenantId, userId, accountId)
    if (!signedIn) return
    const profile = await integrationSyncProfileService.getProfile(tenantId, userId, 'imap')
    await enableImapFutureSync(tenantId, userId, signedIn,
      normalizeImapEmailPreferences(signedIn.capabilities?.mail_import_preferences, profile.email_preferences))
    await syncImapPeriodicProfileFlag(tenantId, userId)
  }
}

export type ImapConnectInput = z.infer<typeof connectSchema>

/** The one way a mailbox gets connected: verify by logging in, save, anchor the sync, start the import. */
export async function connectImapMailbox(tenantId: string, userId: string, data: ImapConnectInput) {
  const login = await attemptMailSetupLogin({
    host: data.host,
    port: data.port,
    secure: data.secure,
    username: data.username,
    password: data.password,
    account_email: data.account_email,
  }, imapMailboxService)
  const discoveredFolders = login.folders

  const emailPreferences = normalizeImapEmailPreferences(data.email,
    integrationSyncProfileService.buildDefaultProfile(tenantId, userId, 'imap').email_preferences)
  const accountResult = await integrationAccountService.upsertImapAccount({
    tenantId,
    userId,
    accountLabel: data.account_label,
    accountEmail: data.account_email || data.username,
    host: data.host,
    port: data.port,
    secure: data.secure,
    username: login.username,
    password: data.password,
    authMechanism: data.auth_mechanism,
    enabledProducts: {
      mail: data.email_sync_enabled === true,
      contacts: false,
      calendar: false,
    },
    capabilities: {
      source: 'manual',
      mail_import_preferences: emailPreferences,
      folders: discoveredFolders,
      connection: {
        host: data.host,
        port: data.port,
        secure: data.secure,
        username: login.username,
      },
    },
  })

  await externalSyncService.upsertImapFolderContainers(
    tenantId,
    userId,
    accountResult.account,
    discoveredFolders,
    {
      host: data.host,
      port: data.port,
      secure: data.secure,
      username: login.username,
    }
  )

  const profile = await integrationSyncProfileService.upsertProfile(
    tenantId,
    userId,
    'imap',
    {
      initial_sync_products: [],
      periodic_sync_products: data.email_sync_enabled === true ? ['email'] : [],
    }
  )

  if (data.email_sync_enabled === true) {
    await enableImapFutureSync(tenantId, userId, accountResult.account, emailPreferences)
  }

  const initialImport = await startConnectedImapImport(tenantId, userId, accountResult.account.id, profile, emailPreferences, data.origin)

  return { accountResult, discoveredFolders, profile, initialImport }
}

/** Signing an existing mailbox in again keeps what it has imported and chosen. */
export async function reconnectImapMailbox(
  tenantId: string, userId: string,
  currentAccount: NonNullable<Awaited<ReturnType<typeof loadOwnedImapAccount>>>,
  data: z.infer<typeof reconnectSchema>,
) {
  const login = await attemptMailSetupLogin({
    host: data.host,
    port: data.port,
    secure: data.secure,
    username: data.username,
    password: data.password,
    account_email: data.account_email,
  }, imapMailboxService)
  const discoveredFolders = login.folders

  const profile = await integrationSyncProfileService.getProfile(tenantId, userId, 'imap')
  const emailPreferences = normalizeImapEmailPreferences(data.email,
    normalizeImapEmailPreferences(currentAccount.capabilities?.mail_import_preferences, profile.email_preferences))
  const account = await integrationAccountService.reconnectImapAccount({
    tenantId,
    userId,
    accountId: currentAccount.id,
    accountLabel: data.account_label,
    accountEmail: data.account_email || data.username,
    host: data.host,
    port: data.port,
    secure: data.secure,
    username: login.username,
    password: data.password,
    authMechanism: data.auth_mechanism,
    capabilities: {
      ...(currentAccount.capabilities || {}),
      mail_import_preferences: emailPreferences,
      source: 'manual',
      folders: discoveredFolders,
      folders_refreshed_at: new Date().toISOString(),
      connection: {
        host: data.host,
        port: data.port,
        secure: data.secure,
        username: login.username,
      },
    },
  })

  await externalSyncService.upsertImapFolderContainers(
    tenantId,
    userId,
    account,
    discoveredFolders,
    {
      host: data.host,
      port: data.port,
      secure: data.secure,
      username: login.username,
    }
  )

  const initialImport = await startConnectedImapImport(tenantId, userId, account.id, profile, emailPreferences, data.origin)

  return { account, discoveredFolders, initialImport }
}

export async function imapIntegrationRoutes(fastify: FastifyInstance): Promise<void> {
  fastify.get('/api/integrations/imap/accounts/:id/invitations', { preHandler: [requireAuth] }, async (request, reply) => {
    reply.header('Cache-Control', 'no-store')
    const userId = request.user?.id, tenantId = request.tenantId
    if (!tenantId || !userId) return reply.status(401).send({ error: 'Unauthorized' })
    const params = z.object({ id: z.string().uuid() }).safeParse(request.params)
    if (!params.success) return reply.status(400).send({ error: 'Invalid mailbox' })
    const { imapInvitations } = await import('../services/calendarInvitations')
    return reply.send(await imapInvitations(tenantId, userId, params.data.id))
  })

  // Engine §5.3: bound concurrent discovery reads per tenant, without persisting address/credentials.
  const activeDiscoveryByTenant=new Map<string,number>()
  fastify.post('/api/integrations/imap/discover', { preHandler: [requireAuth] }, async (request, reply) => {
    const userId=request.user?.id,tenantId=request.user?.tenant_id||request.tenantId
    if(!userId||!tenantId)return reply.status(401).send({error:'Unauthorized'})
    const body=mailSetupDiscoveryRequestSchema.safeParse(request.body)
    if(!body.success)return reply.status(400).send({error:'Bitte gib eine gültige E-Mail-Adresse ein.',code:'MAIL_DISCOVERY_INVALID_INPUT'})
    const active=activeDiscoveryByTenant.get(tenantId)??0
    if(active>=2)return reply.status(429).send({error:'Es laufen bereits zwei Server-Erkennungen. Bitte versuche es gleich erneut.',code:'MAIL_DISCOVERY_BUSY'})
    activeDiscoveryByTenant.set(tenantId,active+1)
    const abort=new AbortController(),onAbort=()=>abort.abort()
    request.raw.once('aborted',onAbort)
    reply.header('Cache-Control','no-store')
    try{return reply.send(mailSetupDiscoveryResponseSchema.parse(await mailDiscoveryService.discover(body.data.email,abort.signal)))}
    catch{request.log.warn({reason:'MAIL_DISCOVERY_FAILED'},'Mail discovery failed');return reply.status(503).send({error:'Die Server konnten nicht erkannt werden. Du kannst sie manuell eintragen.',code:'MAIL_DISCOVERY_FAILED'})}
    finally{request.raw.removeListener('aborted',onAbort);const left=(activeDiscoveryByTenant.get(tenantId)??1)-1;if(left>0)activeDiscoveryByTenant.set(tenantId,left);else activeDiscoveryByTenant.delete(tenantId)}
  })

  fastify.post(
    '/api/integrations/imap/connect',
    {
      preHandler: [requireAuth],
    },
    async (request: FastifyRequest, reply: FastifyReply) => {
      try {
        const userId = request.user?.id
        const tenantId = request.user?.tenant_id || request.tenantId
        if (!userId || !tenantId) {
          return reply.status(401).send({ error: 'Unauthorized' })
        }

        const body = connectSchema.safeParse(request.body)
        if (!body.success) {
          return reply.status(400).send({ error: 'Invalid payload', details: body.error.issues })
        }

        const { accountResult, discoveredFolders, profile, initialImport } =
          await connectImapMailbox(tenantId, userId, body.data)
        return reply.send({
          success: true,
          import: initialImport,
          account: {
            id: accountResult.account.id,
            label: accountResult.account.account_label,
            email: accountResult.account.account_email,
            status: accountResult.account.status,
          },
          folders: discoveredFolders,
          sync_profile: profile,
        })
      } catch (error: any) {
        return replyImapConnectionError(fastify, request, reply, error)
      }
    }
  )

  fastify.get(
    '/api/integrations/imap/status',
    {
      preHandler: [requireAuth],
    },
    async (request: FastifyRequest, reply: FastifyReply) => {
      try {
        const userId = request.user?.id
        const tenantId = request.user?.tenant_id || request.tenantId
        if (!userId || !tenantId) {
          return reply.status(401).send({ error: 'Unauthorized' })
        }

        return reply.send(await buildImapStatus(tenantId, userId))
      } catch (error: any) {
        fastify.log.error({ error: redactSensitiveForLog(error) }, 'Failed to fetch IMAP status')
        return reply.status(500).send({
          error: redactSensitiveErrorMessage(error) || 'Failed to fetch IMAP status',
        })
      }
    }
  )

  fastify.post<{ Params: { accountId: string } }>(
    '/api/integrations/imap/accounts/:accountId/reconnect',
    {
      preHandler: [requireAuth],
    },
    async (request, reply) => {
      try {
        const userId = request.user?.id
        const tenantId = request.user?.tenant_id || request.tenantId
        if (!userId || !tenantId) {
          return reply.status(401).send({ error: 'Unauthorized' })
        }

        const body = reconnectSchema.safeParse(request.body)
        if (!body.success) {
          return reply.status(400).send({ error: 'Invalid payload', details: body.error.issues })
        }

        const currentAccount = await loadOwnedImapAccount(
          tenantId,
          userId,
          request.params.accountId
        )
        if (!currentAccount) return reply.status(404).send({ error: 'IMAP account not found' })

        const { account, discoveredFolders, initialImport } =
          await reconnectImapMailbox(tenantId, userId, currentAccount, body.data)
        return reply.send({
          success: true,
          import: initialImport,
          account: {
            id: account.id,
            label: account.account_label,
            email: account.account_email,
            status: account.status,
            is_primary: account.is_primary,
          },
          folders: discoveredFolders,
          status: await buildImapStatus(tenantId, userId),
        })
      } catch (error: any) {
        return replyImapConnectionError(fastify, request, reply, error, true)
      }
    }
  )

  fastify.patch<{ Params: { accountId: string } }>(
    '/api/integrations/imap/accounts/:accountId/settings',
    {
      preHandler: [requireAuth],
    },
    async (request, reply) => {
      try {
        const userId = request.user?.id
        const tenantId = request.user?.tenant_id || request.tenantId
        if (!userId || !tenantId) {
          return reply.status(401).send({ error: 'Unauthorized' })
        }

        const body = accountSettingsSchema.safeParse(request.body)
        if (!body.success) {
          return reply
            .status(400)
            .send({ error: 'Invalid settings payload', details: body.error.issues })
        }

        const account = await loadOwnedImapAccount(tenantId, userId, request.params.accountId)
        if (!account) return reply.status(404).send({ error: 'IMAP account not found' })

        if (body.data.email) {
          const profile = await integrationSyncProfileService.getProfile(tenantId, userId, 'imap')
          const emailPreferences = normalizeImapEmailPreferences(body.data.email,
            normalizeImapEmailPreferences(account.capabilities?.mail_import_preferences, profile.email_preferences))
          await db.updateTable('integration_account').set({
            capabilities: sql`coalesce(capabilities, '{}'::jsonb) || ${JSON.stringify({ mail_import_preferences: emailPreferences })}::jsonb`,
            updated_at: new Date(),
          }).where('id', '=', account.id).where('tenant_id', '=', tenantId)
            .where('user_id', '=', userId).where('provider', '=', 'imap').execute()
        }

        if (body.data.is_primary === true) {
          await integrationAccountService.setPrimaryAccount(tenantId, userId, 'imap', account.id)
        }

        if (body.data.email_sync_enabled !== undefined) {
          if (body.data.email_sync_enabled) {
            const profile = await integrationSyncProfileService.getProfile(tenantId, userId, 'imap')
            await externalSyncService.anchorImapFutureSync(tenantId, userId, account, {
              rangeMode: profile.email_preferences.range_mode,
              folderMode: profile.email_preferences.folder_mode || 'default',
              selectedFolderSourceIds: profile.email_preferences.selected_folder_source_ids || [],
              includeSent: profile.email_preferences.include_sent !== false,
              includeExcludedFolderRoles:
                profile.email_preferences.include_excluded_folder_roles || [],
            })
          }
          await integrationAccountService.setHeartbeatSyncForAccount({
            tenantId,
            userId,
            provider: 'imap',
            accountId: account.id,
            enabled: body.data.email_sync_enabled,
            exclusive: false,
            nextSyncAt: new Date(),
          })
          await syncImapPeriodicProfileFlag(tenantId, userId)
        }

        return reply.send(await buildImapStatus(tenantId, userId))
      } catch (error: any) {
        fastify.log.error(
          { error: redactSensitiveForLog(error) },
          'Failed to update IMAP account settings'
        )
        return reply.status(error?.statusCode || 500).send({
          error: redactSensitiveErrorMessage(error) || 'Failed to update IMAP account settings',
        })
      }
    }
  )

  fastify.delete<{ Params: { accountId: string } }>(
    '/api/integrations/imap/accounts/:accountId',
    {
      preHandler: [requireAuth],
    },
    async (request, reply) => {
      try {
        const userId = request.user?.id
        const tenantId = request.user?.tenant_id || request.tenantId
        if (!userId || !tenantId) {
          return reply.status(401).send({ error: 'Unauthorized' })
        }

        const account = await loadOwnedImapAccount(tenantId, userId, request.params.accountId)
        if (!account) return reply.status(404).send({ error: 'IMAP account not found' })

        await integrationAccountService.disconnectAccount(tenantId, userId, 'imap', account.id)
        await syncImapPeriodicProfileFlag(tenantId, userId)

        return reply.send({
          success: true,
          message: 'IMAP mailbox disconnected',
          status: await buildImapStatus(tenantId, userId),
        })
      } catch (error: any) {
        fastify.log.error(
          { error: redactSensitiveForLog(error) },
          'Failed to disconnect IMAP account'
        )
        return reply.status(error?.statusCode || 500).send({
          error: redactSensitiveErrorMessage(error) || 'Failed to disconnect IMAP account',
        })
      }
    }
  )

  fastify.post(
    '/api/integrations/imap/sync',
    {
      preHandler: [requireAuth],
    },
    async (request: FastifyRequest, reply: FastifyReply) => {
      try {
        const userId = request.user?.id
        const tenantId = request.user?.tenant_id || request.tenantId
        if (!userId || !tenantId) {
          return reply.status(401).send({ error: 'Unauthorized' })
        }

        const payload = syncSchema.safeParse(request.body || {})
        if (!payload.success) {
          return reply
            .status(400)
            .send({ error: 'Invalid sync request', details: payload.error.issues })
        }
        if (payload.data.account_scope === 'selected' && !payload.data.selected_account_id) {
          return reply
            .status(400)
            .send({ error: 'selected_account_id is required when account_scope is selected' })
        }
        let selectedPreferences: unknown
        if (payload.data.account_scope === 'selected' && payload.data.selected_account_id) {
          const account = await loadOwnedImapAccount(
            tenantId,
            userId,
            payload.data.selected_account_id
          )
          if (!account) return reply.status(404).send({ error: 'IMAP account not found' })
          selectedPreferences = account.capabilities?.mail_import_preferences
        }

        const profile = await integrationSyncProfileService.getProfile(tenantId, userId, 'imap')
        const requestProfile = buildImapRequestFromPayload({ ...profile,
          email_preferences: normalizeImapEmailPreferences(selectedPreferences, profile.email_preferences),
        }, payload.data)
        if (payload.data.background && !payload.data.dry_run) {
          const jobIds = await enqueueImapBackgroundSync({ tenantId, userId, request: requestProfile })

          return reply.send({
            success: true,
            status: 'running',
            message: 'IMAP import queued in the durable connector worker',
            job_ids: jobIds,
            account_scope: requestProfile.account_scope,
            accounts_scanned: payload.data.account_scope === 'selected' ? 1 : undefined,
            results: {},
            accounts: [],
          })
        }

        const result = await integrationSyncService.runProviderSync({
          tenantId,
          userId,
          provider: 'imap',
          request: requestProfile,
          trigger: 'manual',
          connectedAccountId: payload.data.selected_account_id,
        })

        return reply.send(result)
      } catch (error: any) {
        fastify.log.error({ error: redactSensitiveForLog(error) }, 'IMAP sync failed')
        return reply.status(500).send({
          error: redactSensitiveErrorMessage(error) || 'IMAP sync failed',
        })
      }
    }
  )

  fastify.get<{ Params: { accountId: string } }>(
    '/api/integrations/imap/accounts/:accountId/folders',
    {
      preHandler: [requireAuth],
    },
    async (request, reply) => {
      try {
        const userId = request.user?.id
        const tenantId = request.user?.tenant_id || request.tenantId
        if (!userId || !tenantId) {
          return reply.status(401).send({ error: 'Unauthorized' })
        }
        const account = await loadOwnedImapAccount(tenantId, userId, request.params.accountId)
        if (!account) return reply.status(404).send({ error: 'IMAP account not found' })
        return reply.send({
          account_id: account.id,
          folders: await listStoredFolders(tenantId, userId, account.id),
        })
      } catch (error: any) {
        fastify.log.error({ error: redactSensitiveForLog(error) }, 'Failed to fetch IMAP folders')
        return reply.status(500).send({
          error: redactSensitiveErrorMessage(error) || 'Failed to fetch IMAP folders',
        })
      }
    }
  )

  fastify.post<{ Params: { accountId: string } }>(
    '/api/integrations/imap/accounts/:accountId/folders/refresh',
    {
      preHandler: [requireAuth],
    },
    async (request, reply) => {
      try {
        const userId = request.user?.id
        const tenantId = request.user?.tenant_id || request.tenantId
        if (!userId || !tenantId) {
          return reply.status(401).send({ error: 'Unauthorized' })
        }
        const account = await loadOwnedImapAccount(tenantId, userId, request.params.accountId)
        if (!account) return reply.status(404).send({ error: 'IMAP account not found' })
        const secret = await integrationAccountService.getImapSecret(account.id)
        const folders = await imapMailboxService.discoverAccountFolders({
          account,
          password: secret.password,
          metadata: secret.metadata,
        })
        await externalSyncService.upsertImapFolderContainers(
          tenantId,
          userId,
          account,
          folders,
          secret.metadata
        )
        await db
          .updateTable('integration_account')
          .set({
            capabilities: {
              ...(account.capabilities || {}),
              folders,
              folders_refreshed_at: new Date().toISOString(),
            },
            updated_at: new Date(),
          })
          .where('id', '=', account.id)
          .where('tenant_id', '=', tenantId)
          .where('user_id', '=', userId)
          .execute()
        return reply.send({
          account_id: account.id,
          folders,
        })
      } catch (error: any) {
        fastify.log.error({ error: redactSensitiveForLog(error) }, 'Failed to refresh IMAP folders')
        return reply.status(500).send({
          error: redactSensitiveErrorMessage(error) || 'Failed to refresh IMAP folders',
        })
      }
    }
  )

  fastify.patch(
    '/api/integrations/imap/settings',
    {
      preHandler: [requireAuth],
    },
    async (request: FastifyRequest, reply: FastifyReply) => {
      try {
        const userId = request.user?.id
        const tenantId = request.user?.tenant_id || request.tenantId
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
          'imap'
        )
        const nextPeriodic = new Set(currentProfile.periodic_sync_products)
        if (body.data.email_sync_enabled !== undefined) {
          if (body.data.email_sync_enabled) nextPeriodic.add('email')
          else nextPeriodic.delete('email')
        }

        if (body.data.primary_account_id) {
          await integrationAccountService.setPrimaryAccount(
            tenantId,
            userId,
            'imap',
            body.data.primary_account_id
          )
        }

        const updatedProfile =
          body.data.email_sync_enabled === undefined
            ? currentProfile
            : await integrationSyncProfileService.upsertProfile(tenantId, userId, 'imap', {
                periodic_sync_products: Array.from(nextPeriodic),
              })

        if (body.data.email_sync_enabled === true) {
          const account =
            (body.data.primary_account_id
              ? await loadOwnedImapAccount(tenantId, userId, body.data.primary_account_id)
              : null) ||
            (
              await integrationAccountService.getSyncAccounts(tenantId, userId, 'imap', 'primary')
            )[0]
          if (!account) {
            return reply.status(400).send({ error: 'No active IMAP account available' })
          }

          await externalSyncService.anchorImapFutureSync(tenantId, userId, account, {
            rangeMode: updatedProfile.email_preferences.range_mode,
            folderMode: updatedProfile.email_preferences.folder_mode || 'default',
            selectedFolderSourceIds:
              updatedProfile.email_preferences.selected_folder_source_ids || [],
            includeSent: updatedProfile.email_preferences.include_sent !== false,
            includeExcludedFolderRoles:
              updatedProfile.email_preferences.include_excluded_folder_roles || [],
          })
          await integrationAccountService.setHeartbeatSyncForAccount({
            tenantId,
            userId,
            provider: 'imap',
            accountId: account.id,
            enabled: true,
            exclusive: false,
            nextSyncAt: new Date(),
          })
        } else if (body.data.email_sync_enabled === false) {
          await integrationAccountService.disableHeartbeatSyncForProvider(tenantId, userId, 'imap')
        }

        return reply.send(await buildImapStatus(tenantId, userId))
      } catch (error: any) {
        fastify.log.error({ error: redactSensitiveForLog(error) }, 'Failed to update IMAP settings')
        return reply.status(500).send({
          error: redactSensitiveErrorMessage(error) || 'Failed to update IMAP settings',
        })
      }
    }
  )

  fastify.delete(
    '/api/integrations/imap',
    {
      preHandler: [requireAuth],
    },
    async (request: FastifyRequest, reply: FastifyReply) => {
      try {
        const userId = request.user?.id
        const tenantId = request.user?.tenant_id || request.tenantId
        if (!userId || !tenantId) {
          return reply.status(401).send({ error: 'Unauthorized' })
        }

        await integrationAccountService.disconnectProvider(tenantId, userId, 'imap')

        return reply.send({
          success: true,
          message: 'IMAP integration disconnected',
        })
      } catch (error: any) {
        fastify.log.error({ error: redactSensitiveForLog(error) }, 'Failed to disconnect IMAP')
        return reply.status(500).send({
          error: redactSensitiveErrorMessage(error) || 'Failed to disconnect IMAP',
        })
      }
    }
  )
}
