import { getConnectorOAuthProfile, type ConnectorOAuthProvider } from './ConnectorOAuthProfiles'
import { MailAccountArchiveService } from './MailAccountArchiveService'
import { accountSyncHealth, type AccountSyncHealth } from './AccountSyncHealth'
import { createHeartbeatConfig } from '../heartbeat/config'
import { sql, type Kysely } from 'kysely'
import { createHash, randomUUID } from 'crypto'
import { accountNeedsOAuthReconnect, isOAuthGrantRevoked, OAuthReconnectRequiredError, OAUTH_RECONNECT_REQUIRED, OAUTH_RECONNECT_MESSAGE } from './OAuthReconnectRequired'
import { OperationError } from '../utils/errors'
import { getDatabase, type SyncItemTable, type SyncRunTable } from '../config/database'
import { executeReadOnlyDatabaseQuery } from '../config/database-query-access'
import { connectorAuthFingerprint } from '../connectors/ConnectorAuthFingerprint'
import { ConnectorDefinitionRepository } from '../connectors/ConnectorDefinitionRepository'
import { parseConnectorDefinition } from '../connectors/ConnectorDefinitionCompiler'
import { connectionRepository } from '../connectors/ConnectionRepository'
import type { ConnectionAccountIdentity } from '../connectors/ConnectionRepository'
import type { ConnectionHandle, ConnectorContext } from '../connectors/contracts'
import { encryptionService } from './EncryptionService'
import { icloudHost } from './DavClient'
import { createGoogleAuthService } from './GoogleAuthService'
import { createMicrosoftAuthService } from './MicrosoftAuthService'
import { oauthClientConfigService } from './OAuthClientConfigService'
import {
  pipedriveOAuthService,
} from './PipedriveOAuthService'
import { redactSensitiveErrorMessage, redactSensitiveForLog } from './logging/SensitiveLogRedaction'
import { notificationService } from './NotificationService'
import {
  ensurePreparedEmailSignalRefresh,
  invalidatePreparedEmailSignals,
  preparedEmailSignalRefreshRevision,
} from './prepared-work/PreparedEmailSignalRefreshSchedule'
import {
  abandonedSyncRunCutoff,
  abandonedSyncRunError,
  syncRunAbandonedExpression,
} from './AbandonedSyncRunSweepService'

const davCredentialPrefix = 'caldav:v1:'
const davAccountKey = (endpoint: string, username: string) =>
  'dav:' + createHash('sha256').update(JSON.stringify([endpoint, username])).digest('hex')

export type IntegrationProvider = 'sara' | 'google' | 'microsoft' | 'imap' | 'telegram' | 'caldav' | 'mail_import'
export type IntegrationProduct = 'mail' | 'contacts' | 'calendar'
export type AccountAutoSyncProduct = 'calendar' | 'contacts' | 'email'

export interface SyncItemBatch {
  add(entityType: string, sourceObjectId: string, action: SyncItemTable['action'], error?: Record<string, any> | null): void
  flush(): Promise<void>
}

type SyncItemReplayRow = Omit<SyncItemTable, 'sync_run_id' | 'created_at'> & { created_at: string }

function syncItemRow(
  syncRunId: string,
  entityType: string,
  sourceObjectId: string,
  action: SyncItemTable['action'],
  error?: Record<string, any> | null
): SyncItemTable {
  return {
    id: randomUUID(),
    sync_run_id: syncRunId,
    entity_type: entityType,
    source_object_id: sourceObjectId,
    action,
    error: error ? (redactSensitiveForLog(error) as Record<string, any>) : null,
    created_at: new Date(),
  }
}

export interface EnabledProducts {
  mail: boolean
  contacts: boolean
  calendar: boolean
}

export interface IntegrationAccountRecord extends AccountSyncHealth {
  id: string
  tenant_id: string
  user_id: string
  provider: IntegrationProvider
  account_email: string | null
  account_label: string
  provider_account_id: string
  config_revision?: number
  provider_tenant_id: string | null
  oauth_client_config_id: string | null
  is_primary: boolean
  status: 'active' | 'revoked' | 'error' | 'paused'
  enabled_products: EnabledProducts
  capabilities: Record<string, any>
  delta_cursor: Record<string, any>
  last_full_sync_at: Date | null
  mail_import?: {
    id: string; status: string | null; started_at: string; finished_at: string | null
    counters: Record<string, any>; request_profile: Record<string, any>; error: unknown
  } | null
  active_mail_sync?: { id: string; started_at: string; counters: Record<string, any> } | null
  last_delta_sync_at: Date | null
  heartbeat_sync_enabled: boolean
  next_sync_at: Date | null
  processing_lease_until: Date | null
  processing_lease_owner: string | null
  processing_attempts: number
  next_retry_at: Date | null
  last_heartbeat_error: Record<string, any> | null
  imap_host?: string | null
  imap_port?: number | null
  imap_secure?: boolean | null
  imap_username?: string | null
  mail_folders?: Array<{ source_id: string; path: string; name: string; role: string; messages: number | null }>
  folder_count?: number
  auto_sync_products?: AccountAutoSyncProduct[]
  future_sync_enabled?: boolean
  last_calendar_sync?: string | null
  last_contacts_sync?: string | null
  last_email_sync?: string | null
  last_mail_sync?: string | null
  created_at: Date
  updated_at: Date
  deleted_at?: Date | null
}

export interface ProviderSyncStatus {
  connected: boolean
  accounts: IntegrationAccountRecord[]
  primary_account_id?: string
  primary_account_email?: string | null
  calendar_sync_enabled: boolean
  contacts_sync_enabled: boolean
  email_sync_enabled: boolean
  last_calendar_sync?: string
  last_contacts_sync?: string
  last_email_sync?: string
  credentialHealth?: ProviderCredentialHealth | null
}

export interface ProviderCredentialHealth {
  code?: 'microsoft_oauth_client_secret_invalid' | 'google_oauth_client_secret_invalid'
  state: 'healthy' | 'reconnect_required' | 'attention_required'
  action: 'reconnect' | 'review_config' | null
  message: string | null
  checkedAt: string
}

export type MailDraftAccountFailureReason =
  | 'MAIL_DRAFT_PERMISSION_REQUIRED'
  | 'MAIL_DRAFT_CREDENTIAL_UNHEALTHY'
  | 'MAIL_DRAFT_UNSUPPORTED'

export interface MailDraftAccountReadiness {
  account: Pick<IntegrationAccountRecord, 'id' | 'provider' | 'account_email' | 'account_label'>
  eligible: boolean
  reason: MailDraftAccountFailureReason | null
}

export interface UpsertIntegrationAccountResult {
  account: IntegrationAccountRecord
  wasCreated: boolean
}

interface OAuthSecretPayload {
  access_token: string
  refresh_token?: string
  token_type?: string
}

interface UpsertOAuthAccountInput {
  tenantId: string
  userId: string
  provider: 'google' | 'microsoft'
  expectedAccountId?: string
  expectedConfigRevision?: number
  providerAccountId: string
  accountEmail?: string | null
  accountLabel?: string
  providerTenantId?: string | null
  oauthClientConfigId?: string | null
  accessToken: string
  refreshToken?: string | null
  scopes?: string[]
  expiresAt?: Date | null
  enabledProducts?: Partial<EnabledProducts>
  metadata?: Record<string, any>
}

interface UpsertImapAccountInput {
  tenantId: string
  userId: string
  accountLabel: string
  accountEmail?: string | null
  host: string
  port: number
  secure: boolean
  username: string
  password: string
  authMechanism?: string
  enabledProducts?: Partial<EnabledProducts>
  capabilities?: Record<string, any>
}

interface UpsertCaldavAccountInput {
  tenantId: string
  userId: string
  appleId: string
  appPassword: string
  endpoint?: string
  username?: string
  accountLabel?: string
  products?: { calendar: boolean; contacts: boolean }
  /** Non-Apple CardDAV home or root. Apple always uses contacts.icloud.com. */
  contactsEndpoint?: string
}

interface UpsertMailImportAccountInput {
  address: string
  label?: string
  format: 'olm' | 'pst'
  sourceAssetId: string
}

interface ReconnectImapAccountInput {
  tenantId: string
  userId: string
  accountId: string
  accountLabel: string
  accountEmail?: string | null
  host: string
  port: number
  secure: boolean
  username: string
  password: string
  authMechanism?: string
  capabilities?: Record<string, any>
}

export interface StorePipedriveOAuthGrantInput {
  providerProfile?: ConnectorOAuthProvider
  connectorKey?: string
  context: ConnectorContext
  handle: ConnectionHandle
  tenantId: string
  connectionId: string
  expectedConfigRevision: number
  oauthClientConfigId: string
  oauthClientConfigVersion: number
  providerAccountId: string
  providerTenantId: string
  apiDomain: string
  accountEmail?: string | null
  accessToken: string
  refreshToken: string
  scopes: string[]
  expiresAt: Date
}

export interface PipedriveOAuthCredential {
  accountId: string
  tenantId: string
  providerAccountId: string
  providerTenantId: string
  apiDomain: string
  accessToken: string
  scopes: string[]
  credentialRevision: number
}

export interface PipedriveOAuthGrantStatus {
  credential_present: boolean
  credential_revision: number | null
  reason: string | null
}

function normalizeEnabledProducts(
  input?: Partial<EnabledProducts>,
  fallback?: Partial<EnabledProducts>
): EnabledProducts {
  const seed = {
    mail: true,
    contacts: true,
    calendar: true,
    ...(fallback || {}),
    ...(input || {}),
  }

  return {
    mail: Boolean(seed.mail),
    contacts: Boolean(seed.contacts),
    calendar: Boolean(seed.calendar),
  }
}

function asEnabledProducts(value: any, fallback?: Partial<EnabledProducts>): EnabledProducts {
  if (!value || typeof value !== 'object') {
    return normalizeEnabledProducts(undefined, fallback)
  }

  return normalizeEnabledProducts(
    {
      mail: Boolean(value.mail),
      contacts: Boolean(value.contacts),
      calendar: Boolean(value.calendar),
    },
    fallback
  )
}

function normalizeAutoSyncProducts(value: unknown): AccountAutoSyncProduct[] | null {
  if (!Array.isArray(value)) return null
  const normalized = value
    .map((item) =>
      String(item || '')
        .trim()
        .toLowerCase()
    )
    .filter(
      (item): item is AccountAutoSyncProduct =>
        item === 'calendar' || item === 'contacts' || item === 'email'
    )
  return Array.from(new Set(normalized))
}

function normalizeProvider(value: unknown): IntegrationProvider {
  if (
    value === 'google' ||
    value === 'microsoft' ||
    value === 'imap' ||
    value === 'caldav' ||
    value === 'mail_import' ||
    value === 'sara' ||
    value === 'telegram'
  ) {
    return value
  }
  throw new Error('Integration account provider is not a supported native provider.')
}

function mapAccount(row: any): IntegrationAccountRecord {
  const capabilities = row.capabilities || {}
  const autoSyncProducts = normalizeAutoSyncProducts(capabilities.auto_sync_products)
  const heartbeat = createHeartbeatConfig({
    HEARTBEAT_INTERVAL_SECONDS: process.env.HEARTBEAT_INTERVAL_SECONDS,
    HEARTBEAT_CONNECTOR_IMAP_INTERVAL_SECONDS: process.env.HEARTBEAT_CONNECTOR_IMAP_INTERVAL_SECONDS,
  })
  return {
    ...row,
    ...accountSyncHealth({ ...row, interval_seconds: row.provider === 'imap'
      ? heartbeat.imapConnectorIntervalSeconds : heartbeat.intervalSeconds }),
    provider: normalizeProvider(row.provider),
    config_revision: Number(row.config_revision ?? 1),
    oauth_client_config_id:
      typeof row.oauth_client_config_id === 'string' ? row.oauth_client_config_id : null,
    is_primary: Boolean(row.is_primary),
    enabled_products: asEnabledProducts(row.enabled_products),
    capabilities,
    auto_sync_products: autoSyncProducts || undefined,
    future_sync_enabled: Boolean(row.heartbeat_sync_enabled),
    delta_cursor: row.delta_cursor || {},
    heartbeat_sync_enabled: Boolean(row.heartbeat_sync_enabled),
    next_sync_at: row.next_sync_at || null,
    processing_lease_until: row.processing_lease_until || null,
    processing_lease_owner:
      typeof row.processing_lease_owner === 'string' ? row.processing_lease_owner : null,
    processing_attempts: Number(row.processing_attempts || 0),
    next_retry_at: row.next_retry_at || null,
    last_heartbeat_error:
      row.last_heartbeat_error && typeof row.last_heartbeat_error === 'object'
        ? row.last_heartbeat_error
        : null,
  }
}

/** Mail eligibility uses the IMAP account switch and the OAuth product switch. */
export function isMailEnabled(account: {
  provider?: string | null
  status?: string | null
  heartbeat_sync_enabled?: boolean | null
  enabled_products: unknown
}): boolean {
  if (account.provider === 'imap') {
    return account.status === 'active' && account.heartbeat_sync_enabled === true
  }
  return (account.enabled_products as { mail?: boolean } | null)?.mail === true
}

export class IntegrationAccountService {
  private db = getDatabase()

  async softDeleteGenericConnection(input: {
    context: ConnectorContext
    handle: ConnectionHandle
    expectedConfigRevision: number
  }): Promise<ConnectionAccountIdentity> {
    if (!Number.isSafeInteger(input.expectedConfigRevision) || input.expectedConfigRevision < 1) {
      throw new Error('Connection configuration revision is invalid.')
    }
    return this.db.transaction().execute(async (trx) => {
      const deleted = await connectionRepository.softDeleteGenericConnectionInTransaction(trx as any, input)
      await (trx as any)
        .deleteFrom('integration_secret')
        .where('integration_account_id', '=', deleted.account.id)
        .execute()

      if (deleted.credentialApiKeyId) {
        const expectedProviderName = `uconnector.${deleted.legacyConnectionId}`
        const key = await (trx as any)
          .selectFrom('tenant_api_keys')
          .select(['id', 'provider_type', 'provider_name'])
          .where('tenant_id', '=', deleted.account.tenant_id)
          .where('id', '=', deleted.credentialApiKeyId)
          .where('provider_type', '=', 'uconnector')
          .where('provider_name', '=', expectedProviderName)
          .forUpdate()
          .executeTakeFirst()
        if (key) {
          const remainingReferences = await (trx as any)
            .selectFrom('uconnector_connection')
            .select('id')
            .where('tenant_id', '=', deleted.account.tenant_id)
            .where('credential_api_key_id', '=', deleted.credentialApiKeyId)
            .executeTakeFirst()
          if (!remainingReferences) {
            await (trx as any)
              .deleteFrom('tenant_api_keys')
              .where('tenant_id', '=', deleted.account.tenant_id)
              .where('id', '=', deleted.credentialApiKeyId)
              .where('provider_type', '=', 'uconnector')
              .where('provider_name', '=', expectedProviderName)
              .execute()
          }
        }
      }
      return deleted.account
    })
  }

  async restoreGenericConnection(input: {
    context: ConnectorContext
    handle: ConnectionHandle
    expectedConfigRevision: number
  }): Promise<ConnectionAccountIdentity> {
    if (!Number.isSafeInteger(input.expectedConfigRevision) || input.expectedConfigRevision < 1) {
      throw new Error('Connection configuration revision is invalid.')
    }
    return this.db.transaction().execute(async (trx) =>
      connectionRepository.restoreGenericConnectionInTransaction(trx as any, input)
    )
  }

  buildImapProviderAccountId(
    host: string,
    port: number,
    username: string,
    secure: boolean
  ): string {
    return this.makeImapProviderAccountId(host, port, username, secure)
  }

  private async ensureProviderPrimaryAccount(
    tenantId: string,
    userId: string,
    provider: IntegrationProvider,
    preferredAccountId?: string | null
  ): Promise<string | null> {
    const active = await this.db
      .selectFrom('integration_account')
      .select(['id', 'is_primary'])
      .where('tenant_id', '=', tenantId)
      .where('user_id', '=', userId)
      .where('provider', '=', provider)
      .where('status', '=', 'active')
      .orderBy('is_primary', 'desc')
      .orderBy('created_at', 'asc')
      .execute()

    if (active.length === 0) return null

    const alreadyPrimary = active.find((row) => row.is_primary)
    const selectedId = preferredAccountId || alreadyPrimary?.id || active[0].id
    if (!selectedId) return null
    if (alreadyPrimary && (!preferredAccountId || preferredAccountId === alreadyPrimary.id)) {
      return alreadyPrimary.id
    }

    await this.db.transaction().execute(async (trx) => {
      await trx
        .updateTable('integration_account')
        .set({
          is_primary: false,
          updated_at: new Date(),
        })
        .where('tenant_id', '=', tenantId)
        .where('user_id', '=', userId)
        .where('provider', '=', provider)
        .where('status', '=', 'active')
        .execute()

      await trx
        .updateTable('integration_account')
        .set({
          is_primary: true,
          updated_at: new Date(),
        })
        .where('tenant_id', '=', tenantId)
        .where('user_id', '=', userId)
        .where('provider', '=', provider)
        .where('id', '=', selectedId)
        .where('status', '=', 'active')
        .execute()
    })

    return selectedId
  }

  async ensureSaraAccount(tenantId: string, userId: string): Promise<IntegrationAccountRecord> {
    const providerAccountId = `sara:${userId}`
    const existing = await this.db
      .selectFrom('integration_account')
      .selectAll()
      .where('tenant_id', '=', tenantId)
      .where('user_id', '=', userId)
      .where('provider', '=', 'sara')
      .where('provider_account_id', '=', providerAccountId)
      .executeTakeFirst()

    if (existing) {
      return mapAccount(existing)
    }

    const inserted = await this.db
      .insertInto('integration_account')
      .values({
        id: randomUUID(),
        tenant_id: tenantId,
        user_id: userId,
        provider: 'sara',
        account_email: null,
        account_label: 'SARA Internal',
        provider_account_id: providerAccountId,
        provider_tenant_id: null,
        oauth_client_config_id: null,
        is_primary: false,
        status: 'active',
        enabled_products: {
          mail: false,
          contacts: false,
          calendar: true,
        },
        capabilities: {},
        delta_cursor: {},
        last_full_sync_at: null,
        last_delta_sync_at: null,
        heartbeat_sync_enabled: false,
        next_sync_at: new Date(),
        processing_lease_until: null,
        processing_lease_owner: null,
        processing_attempts: 0,
        next_retry_at: null,
        last_heartbeat_error: null,
        created_at: new Date(),
        updated_at: new Date(),
      })
      .returningAll()
      .executeTakeFirstOrThrow()

    return mapAccount(inserted)
  }

  async upsertOAuthAccount(
    input: UpsertOAuthAccountInput
  ): Promise<UpsertIntegrationAccountResult> {
    const enabledProducts = normalizeEnabledProducts(input.enabledProducts)
    const accountLabel = input.accountLabel || input.accountEmail || `${input.provider} account`
    const oauthClientConfigUpdate =
      input.oauthClientConfigId === undefined
        ? sql`integration_account.oauth_client_config_id`
        : input.oauthClientConfigId

    if (
      (input.expectedAccountId === undefined) !==
      (input.expectedConfigRevision === undefined)
    ) {
      throw new Error('OAuth reconnect revision requires both account ID and config revision.')
    }

    if (input.expectedAccountId !== undefined && input.expectedConfigRevision !== undefined) {
      const row = await this.db.transaction().execute(async (trx) => {
        const locked = await trx
          .selectFrom('integration_account')
          .selectAll()
          .where('tenant_id', '=', input.tenantId)
          .where('user_id', '=', input.userId)
          .where('provider', '=', input.provider)
          .where('id', '=', input.expectedAccountId as string)
          .forUpdate()
          .executeTakeFirst()

        if (
          !locked ||
          locked.provider_account_id !== input.providerAccountId ||
          Number(locked.config_revision ?? 1) !== input.expectedConfigRevision
        ) {
          const error = new Error('Integration account changed during OAuth reconnect; reload and try again.') as Error & {
            statusCode?: number
            code?: string
          }
          error.statusCode = 409
          error.code = 'INTEGRATION_ACCOUNT_REVISION_CONFLICT'
          throw error
        }

        const updated = await trx
          .updateTable('integration_account')
          .set({
            account_email: input.accountEmail || null,
            account_label: accountLabel,
            provider_tenant_id: input.providerTenantId || null,
            oauth_client_config_id: oauthClientConfigUpdate as any,
            status: 'active',
            ...(locked.status !== 'active' ? { is_primary: false } : {}),
            config_revision: sql`config_revision + 1` as any,
            enabled_products: sql`COALESCE(enabled_products, '{}'::jsonb) || ${JSON.stringify(enabledProducts)}::jsonb` as any,
            last_heartbeat_error: null,
            updated_at: new Date(),
          })
          .where('tenant_id', '=', input.tenantId)
          .where('user_id', '=', input.userId)
          .where('provider', '=', input.provider)
          .where('id', '=', input.expectedAccountId)
          .where('config_revision', '=', input.expectedConfigRevision)
          .returningAll()
          .executeTakeFirst()

        if (!updated) {
          const error = new Error('Integration account changed during OAuth reconnect; reload and try again.') as Error & {
            statusCode?: number
            code?: string
          }
          error.statusCode = 409
          error.code = 'INTEGRATION_ACCOUNT_REVISION_CONFLICT'
          throw error
        }

        await this.upsertOAuthSecret(
          updated.id,
          {
            accessToken: input.accessToken,
            refreshToken: input.refreshToken || undefined,
            scopes: input.scopes,
            expiresAt: input.expiresAt || undefined,
            metadata: input.metadata,
          },
          trx
        )
        await new MailAccountArchiveService(this.db).restoreInTransaction(trx, input.tenantId, input.userId, updated.id)
        return updated
      })

      await this.ensureProviderPrimaryAccount(input.tenantId, input.userId, input.provider, row.id)
      await this.resolveIssuesAfterReconnect(input.tenantId, row.id)
      return { account: mapAccount(row), wasCreated: false }
    }

    const existing = await this.db
      .selectFrom('integration_account')
      .select(['id'])
      .where('tenant_id', '=', input.tenantId)
      .where('user_id', '=', input.userId)
      .where('provider', '=', input.provider)
      .where('provider_account_id', '=', input.providerAccountId)
      .executeTakeFirst()

    const row = await this.db.transaction().execute(async (trx) => {
      const account = await trx
      .insertInto('integration_account')
      .values({
        id: randomUUID(),
        tenant_id: input.tenantId,
        user_id: input.userId,
        provider: input.provider,
        account_email: input.accountEmail || null,
        account_label: accountLabel,
        provider_account_id: input.providerAccountId,
        provider_tenant_id: input.providerTenantId || null,
        oauth_client_config_id: input.oauthClientConfigId ?? null,
        is_primary: false,
        status: 'active',
        enabled_products: enabledProducts,
        capabilities: {},
        delta_cursor: {},
        last_full_sync_at: null,
        last_delta_sync_at: null,
        heartbeat_sync_enabled: false,
        next_sync_at: new Date(),
        processing_lease_until: null,
        processing_lease_owner: null,
        processing_attempts: 0,
        next_retry_at: null,
        last_heartbeat_error: null,
        created_at: new Date(),
        updated_at: new Date(),
      })
      .onConflict((oc) =>
        oc.columns(['tenant_id', 'user_id', 'provider', 'provider_account_id']).doUpdateSet({
          account_email: input.accountEmail || null,
          account_label: accountLabel,
          provider_tenant_id: input.providerTenantId || null,
          oauth_client_config_id: oauthClientConfigUpdate as any,
          status: 'active',
          is_primary: sql`CASE WHEN integration_account.status = 'active' THEN integration_account.is_primary ELSE false END` as any,
          config_revision: sql`integration_account.config_revision + 1` as any,
          enabled_products: sql`COALESCE(integration_account.enabled_products, '{}'::jsonb) || ${JSON.stringify(enabledProducts)}::jsonb`,
          // A completed OAuth exchange replaces the credential every stored error was raised
          // against. Keeping it showed an August refresh-token failure in red under a card that
          // already said "Connected" (owner report 2026-10-01).
          last_heartbeat_error: null,
          updated_at: new Date(),
        })
      )
      .returningAll()
      .executeTakeFirstOrThrow()
      await new MailAccountArchiveService(this.db).restoreInTransaction(trx, input.tenantId, input.userId, account.id)
      return account
    })

    await this.upsertOAuthSecret(row.id, {
      accessToken: input.accessToken,
      refreshToken: input.refreshToken || undefined,
      scopes: input.scopes,
      expiresAt: input.expiresAt || undefined,
      metadata: input.metadata,
    })

    await this.ensureProviderPrimaryAccount(input.tenantId, input.userId, input.provider, row.id)
    await this.resolveIssuesAfterReconnect(input.tenantId, row.id)

    return {
      account: mapAccount(row),
      wasCreated: !existing,
    }
  }

  async storePipedriveOAuthGrant(input: StorePipedriveOAuthGrantInput) {
    return this.storeConnectorOAuthGrant({ ...input, providerProfile: 'pipedrive', connectorKey: 'pipedrive' })
  }

  async getValidPipedriveOAuthCredential(input: {
    tenantId: string; connectionId: string; requiredScopes?: readonly string[]; expiryMarginMs?: number
  }): Promise<PipedriveOAuthCredential> {
    return this.getValidConnectorOAuthCredential({ ...input, providerProfile: 'pipedrive', connectorKey: 'pipedrive' })
  }

  async storeConnectorOAuthGrant(input: StorePipedriveOAuthGrantInput): Promise<{
    account: ConnectionAccountIdentity
    configRevision: number
    credentialRevision: number
    providerAccountId: string
    providerTenantId: string
  }> {
    const providerProfile = input.providerProfile ?? 'pipedrive'
    const connectorKey = input.connectorKey ?? providerProfile
    const profile = getConnectorOAuthProfile(providerProfile)
    if (
      !input.accessToken.trim() ||
      !input.refreshToken.trim() ||
      !input.providerAccountId.trim() ||
      !input.providerTenantId.trim() ||
      !Number.isSafeInteger(input.expectedConfigRevision) ||
      !Number.isSafeInteger(input.oauthClientConfigVersion) ||
      !Array.isArray(input.scopes) || input.scopes.length === 0
    ) {
      throw new Error('Pipedrive OAuth grant binding is invalid.')
    }
    const apiDomain = profile.normalizeApiDomain(input.apiDomain)
    const config = await oauthClientConfigService.getEffectiveConfigById(
      input.tenantId,
      providerProfile,
      input.oauthClientConfigId
    )
    if (!config || config.version !== input.oauthClientConfigVersion || !config.fingerprint) {
      throw new Error('Pipedrive OAuth app changed during connection; restart the connect flow.')
    }
    const grantedScopes = Array.from(new Set(input.scopes.map((scope) => scope.trim()).filter(Boolean))).sort()
    const expectedScopes = [...profile.defaultScopes].sort()
    if (grantedScopes.length !== expectedScopes.length || grantedScopes.some((scope, index) => scope !== expectedScopes[index])) {
      throw new Error('Pipedrive OAuth granted scopes do not match the requested read-only profile.')
    }

    return this.db.transaction().execute(async (trx) => {
      const legacy = await (trx as any)
        .selectFrom('uconnector_connection')
        .select(['id', 'credential_revision'])
        .where('tenant_id', '=', input.tenantId)
        .where('id', '=', input.handle.id)
        .where('canonical_account_id', '=', input.connectionId)
        .forUpdate()
        .executeTakeFirst()
      if (!legacy) throw new Error('Pipedrive connection metadata is unavailable.')

      const account = await (trx as any)
        .selectFrom('integration_account')
        .selectAll()
        .where('tenant_id', '=', input.tenantId)
        .where('id', '=', input.connectionId)
        .where('deleted_at', 'is', null)
        .where('provider', 'is', null)
        .where('scope_type', '=', 'tenant')
        .where('user_id', 'is', null)
        .where('connector_key', '=', connectorKey)
        .where('connector_definition_revision_id', 'is not', null)
        .where('status', '!=', 'revoked')
        .forUpdate()
        .executeTakeFirst()
      if (!account || Number(account.config_revision) !== input.expectedConfigRevision) {
        const error = new Error('Connection changed during Pipedrive OAuth; reload and try again.') as Error & {
          statusCode?: number
          code?: string
        }
        error.statusCode = account ? 409 : 404
        error.code = account ? 'CONNECTION_REVISION_CONFLICT' : 'CONNECTION_NOT_FOUND'
        throw error
      }

      const lockedConfig = await (trx as any)
        .selectFrom('integration_oauth_client_config')
        .select(['id', 'version', 'is_active', 'secret_fingerprint'])
        .where('id', '=', input.oauthClientConfigId)
        .where('tenant_id', '=', input.tenantId)
        .where('scope', '=', 'tenant')
        .where('provider', '=', providerProfile)
        .forUpdate()
        .executeTakeFirst()
      if (
        !lockedConfig ||
        lockedConfig.is_active !== true ||
        Number(lockedConfig.version) !== input.oauthClientConfigVersion ||
        lockedConfig.secret_fingerprint !== config.fingerprint
      ) {
        throw new Error('Pipedrive OAuth app changed during connection; restart the connect flow.')
      }

      const previousSecret = await (trx as any)
        .selectFrom('integration_secret')
        .select('metadata')
        .where('integration_account_id', '=', account.id)
        .where('secret_kind', '=', 'oauth2')
        .orderBy('updated_at', 'desc')
        .executeTakeFirst()
      const previousMetadata = previousSecret?.metadata && typeof previousSecret.metadata === 'object'
        ? previousSecret.metadata as Record<string, unknown>
        : {}
      const credentialRevision = Math.max(
        Number(previousMetadata.token_material_revision ?? 0),
        Number(legacy.credential_revision ?? 0)
      ) + 1
      const metadata = {
        oauth_provider: providerProfile,
        oauth_client_config_id: input.oauthClientConfigId,
        oauth_client_config_version: input.oauthClientConfigVersion,
        oauth_client_config_fingerprint: config.fingerprint ?? null,
        api_domain: apiDomain,
        provider_account_id: input.providerAccountId.trim(),
        provider_tenant_id: input.providerTenantId.trim(),
        credential_revision: credentialRevision,
        token_material_revision: credentialRevision,
      }
      await this.upsertOAuthSecret(account.id, {
        accessToken: input.accessToken,
        refreshToken: input.refreshToken,
        scopes: grantedScopes,
        expiresAt: input.expiresAt,
        metadata,
      }, trx)

      const completed = await connectionRepository.completeConnectorOAuthInTransaction(trx, {
        providerProfile,
        connectorKey,
        context: input.context,
        handle: input.handle,
        expectedConfigRevision: input.expectedConfigRevision,
        apiDomain,
        credentialRevision,
        oauthClientConfigId: input.oauthClientConfigId,
        oauthClientConfigVersion: input.oauthClientConfigVersion,
        oauthClientConfigFingerprint: config.fingerprint,
        providerAccountId: input.providerAccountId,
        providerTenantId: input.providerTenantId,
        accountEmail: input.accountEmail,
      })
      return {
        account: completed,
        configRevision: completed.config_revision,
        credentialRevision,
        providerAccountId: input.providerAccountId.trim(),
        providerTenantId: input.providerTenantId.trim(),
      }
    })
  }

  /**
   * Projects only safe OAuth grant state for callers that render connection status.
   * This method does not authorize the actor and never decrypts or returns a token.
   */
  async getPipedriveOAuthGrantStatus(input: {
    tenantId: string
    connectionId: string
    providerProfile?: ConnectorOAuthProvider
    connectorKey?: string
  }): Promise<PipedriveOAuthGrantStatus> {
    const providerProfile = input.providerProfile ?? 'pipedrive'
    const connectorKey = input.connectorKey ?? providerProfile
    const profile = getConnectorOAuthProfile(providerProfile)
    const absent = (reason: string): PipedriveOAuthGrantStatus => ({
      credential_present: false,
      credential_revision: null,
      reason,
    })
    const account = await (this.db as any)
      .selectFrom('integration_account')
      .selectAll()
      .where('tenant_id', '=', input.tenantId)
      .where('id', '=', input.connectionId)
      .where('provider', 'is', null)
      .where('scope_type', '=', 'tenant')
      .where('user_id', 'is', null)
      .where('connector_key', '=', connectorKey)
      .where('connector_definition_revision_id', 'is not', null)
      .where('status', '=', 'active')
      .where('deleted_at', 'is', null)
      .executeTakeFirst()
    if (!account) return absent('connection_unavailable')

    try {
      await this.assertPipedriveOAuthDefinition(account, providerProfile)
    } catch {
      return absent('definition_unavailable')
    }

    const secret = await (this.db as any)
      .selectFrom('integration_secret as secret')
      .select(['secret.metadata', 'secret.scopes'])
      .select(
        sql<boolean>`(secret.secret_ciphertext IS NOT NULL AND btrim(secret.secret_ciphertext) <> '')`.as('token_present')
      )
      .where('secret.integration_account_id', '=', account.id)
      .where('secret.secret_kind', '=', 'oauth2')
      .orderBy('secret.updated_at', 'desc')
      .executeTakeFirst()
    if (!secret || secret.token_present !== true) return absent('grant_missing')

    const metadata = secret.metadata && typeof secret.metadata === 'object'
      ? secret.metadata as Record<string, unknown>
      : {}
    const configId = typeof metadata.oauth_client_config_id === 'string'
      ? metadata.oauth_client_config_id
      : ''
    const configVersion = Number(metadata.oauth_client_config_version)
    const credentialRevision = Number(metadata.credential_revision)
    const providerAccountId = typeof metadata.provider_account_id === 'string'
      ? metadata.provider_account_id
      : ''
    const providerTenantId = typeof metadata.provider_tenant_id === 'string'
      ? metadata.provider_tenant_id
      : ''
    let apiDomain: string
    try {
      apiDomain = profile.normalizeApiDomain(metadata.api_domain)
    } catch {
      return absent('grant_binding_invalid')
    }
    const scopes = Array.isArray(secret.scopes)
      ? secret.scopes.filter((scope: unknown): scope is string => typeof scope === 'string').sort()
      : []
    const expectedScopes = [...profile.defaultScopes].sort()
    if (
      metadata.oauth_provider !== providerProfile ||
      !configId ||
      !Number.isSafeInteger(configVersion) ||
      configVersion < 1 ||
      !Number.isSafeInteger(credentialRevision) ||
      credentialRevision < 1 ||
      !providerAccountId ||
      !providerTenantId ||
      providerAccountId !== String(account.provider_account_id ?? '') ||
      providerTenantId !== String(account.provider_tenant_id ?? '') ||
      scopes.length !== expectedScopes.length ||
      scopes.some((scope: string, index: number) => scope !== expectedScopes[index])
    ) {
      return absent('grant_binding_invalid')
    }

    const configSnapshot = await oauthClientConfigService.getSnapshot(input.tenantId, providerProfile)
    if (
      !configSnapshot.configured ||
      configSnapshot.credential_id !== configId ||
      configSnapshot.version !== configVersion ||
      !configSnapshot.fingerprint ||
      configSnapshot.fingerprint !== metadata.oauth_client_config_fingerprint
    ) {
      return absent('oauth_config_changed')
    }

    const currentAccount = await (this.db as any)
      .selectFrom('integration_account')
      .selectAll()
      .where('tenant_id', '=', input.tenantId)
      .where('id', '=', input.connectionId)
      .where('provider', 'is', null)
      .where('scope_type', '=', 'tenant')
      .where('user_id', 'is', null)
      .where('connector_key', '=', connectorKey)
      .where('status', '=', 'active')
      .where('deleted_at', 'is', null)
      .executeTakeFirst()
    if (
      !currentAccount ||
      Number(currentAccount.config_revision) !== Number(account.config_revision) ||
      currentAccount.connector_definition_revision_id !== account.connector_definition_revision_id ||
      currentAccount.provider_account_id !== account.provider_account_id ||
      currentAccount.provider_tenant_id !== account.provider_tenant_id
    ) {
      return absent('connection_changed')
    }

    try {
      await this.assertPipedriveOAuthDefinition(currentAccount, providerProfile)
      await this.assertPipedriveGrantCompletion(currentAccount, metadata, credentialRevision, apiDomain)
    } catch {
      return absent('verification_required')
    }
    return {
      credential_present: true,
      credential_revision: credentialRevision,
      reason: null,
    }
  }

  async getValidConnectorOAuthCredential(input: {
    tenantId: string
    connectionId: string
    providerProfile?: ConnectorOAuthProvider
    connectorKey?: string
    requiredScopes?: readonly string[]
    expiryMarginMs?: number
  }): Promise<PipedriveOAuthCredential> {
    // Use the same account lock and committed reconnect-state semantics as mail OAuth.
    // The mail refresh path remains unchanged; all connector reads below use this transaction.
    const outcome = await this.db.transaction().execute(async (trx) => {
      await sql`select pg_advisory_xact_lock(hashtextextended(${input.connectionId}, 0))`.execute(trx)
      const current = await (trx as any).selectFrom('integration_account').selectAll()
        .where('id', '=', input.connectionId).where('tenant_id', '=', input.tenantId)
        .where('provider', 'is', null).where('scope_type', '=', 'tenant').where('user_id', 'is', null)
        .where('connector_key', '=', input.connectorKey ?? input.providerProfile ?? 'pipedrive')
        .where('deleted_at', 'is', null).forUpdate().executeTakeFirst()
      if (!current) throw new Error('Connector connection is unavailable.')
      if (accountNeedsOAuthReconnect(current)) return { error: new OAuthReconnectRequiredError() }
      try {
        return { credential: await this.readValidConnectorOAuthCredential(input, trx as any) }
      } catch (error) {
        if (!isOAuthGrantRevoked(error)) throw error
        await (trx as any).updateTable('integration_account').set({
          status: 'error',
          last_heartbeat_error: { code: OAUTH_RECONNECT_REQUIRED, message: OAUTH_RECONNECT_MESSAGE },
          next_retry_at: null, processing_lease_until: null, processing_lease_owner: null,
          updated_at: new Date(),
        }).where('id', '=', input.connectionId).where('tenant_id', '=', input.tenantId)
          .where('provider', 'is', null).where('scope_type', '=', 'tenant').where('user_id', 'is', null).execute()
        return { error: new OAuthReconnectRequiredError() }
      }
    })
    if (outcome.error) throw outcome.error
    return outcome.credential!
  }

  private async readValidConnectorOAuthCredential(input: {
    tenantId: string
    connectionId: string
    providerProfile?: ConnectorOAuthProvider
    connectorKey?: string
    requiredScopes?: readonly string[]
    expiryMarginMs?: number
  }, store: Kysely<any>): Promise<PipedriveOAuthCredential> {
    const providerProfile = input.providerProfile ?? 'pipedrive'
    const connectorKey = input.connectorKey ?? providerProfile
    const profile = getConnectorOAuthProfile(providerProfile)
    const account = await (store as any)
      .selectFrom('integration_account')
      .selectAll()
      .where('tenant_id', '=', input.tenantId)
      .where('id', '=', input.connectionId)
      .where('deleted_at', 'is', null)
      .where('provider', 'is', null)
      .where('scope_type', '=', 'tenant')
      .where('user_id', 'is', null)
      .where('connector_key', '=', connectorKey)
      .where('connector_definition_revision_id', 'is not', null)
      .where('status', '=', 'active')
      .executeTakeFirst()
    if (!account) throw new Error('Pipedrive connection is unavailable.')
    await this.assertPipedriveOAuthDefinition(account, providerProfile, store)

    const secret = await (store as any)
      .selectFrom('integration_secret')
      .selectAll()
      .where('integration_account_id', '=', input.connectionId)
      .where('secret_kind', '=', 'oauth2')
      .orderBy('updated_at', 'desc')
      .executeTakeFirst()
    if (!secret) throw new Error('Pipedrive OAuth grant is unavailable.')

    const metadata = secret.metadata && typeof secret.metadata === 'object'
      ? secret.metadata as Record<string, unknown>
      : {}
    const configId = typeof metadata.oauth_client_config_id === 'string'
      ? metadata.oauth_client_config_id
      : ''
    const configVersion = Number(metadata.oauth_client_config_version)
    const credentialRevision = Number(metadata.credential_revision)
    const tokenMaterialRevision = Number(metadata.token_material_revision)
    const providerAccountId = typeof metadata.provider_account_id === 'string'
      ? metadata.provider_account_id
      : ''
    const providerTenantId = typeof metadata.provider_tenant_id === 'string'
      ? metadata.provider_tenant_id
      : ''
    const apiDomain = profile.normalizeApiDomain(metadata.api_domain)
    const scopes = Array.isArray(secret.scopes)
      ? secret.scopes.filter((scope: unknown): scope is string => typeof scope === 'string')
      : []
    const expectedGrantedScopes = [...profile.defaultScopes].sort()
    const normalizedGrantedScopes = [...scopes].sort()
    const requiredScopes = Array.from(new Set((input.requiredScopes ?? []).map((scope) => scope.trim()).filter(Boolean)))
    if (
      metadata.oauth_provider !== providerProfile ||
      !configId ||
      !Number.isSafeInteger(configVersion) ||
      configVersion < 1 ||
      !Number.isSafeInteger(credentialRevision) ||
      credentialRevision < 1 ||
      !Number.isSafeInteger(tokenMaterialRevision) ||
      tokenMaterialRevision < 1 ||
      !providerAccountId ||
      !providerTenantId ||
      String(account.provider_account_id ?? '') !== providerAccountId ||
      String(account.provider_tenant_id ?? '') !== providerTenantId ||
      scopes.length === 0 ||
      normalizedGrantedScopes.length !== expectedGrantedScopes.length ||
      normalizedGrantedScopes.some((scope, index) => scope !== expectedGrantedScopes[index]) ||
      requiredScopes.some((scope) => !scopes.includes(scope))
    ) {
      throw new Error('Pipedrive OAuth grant binding is incomplete or inconsistent.')
    }

    const config = await oauthClientConfigService.getEffectiveConfigById(
      input.tenantId,
      providerProfile,
      configId
    )
    if (
      !config ||
      config.version !== configVersion ||
      config.fingerprint !== metadata.oauth_client_config_fingerprint
    ) {
      throw new Error('Pipedrive OAuth app changed; reconnect this connection.')
    }
    await this.assertPipedriveGrantCompletion(account, metadata, credentialRevision, apiDomain, store)

    const payload = await this.parseOAuthSecret(secret)
    if (!payload.access_token || !payload.refresh_token) {
      throw new Error('Pipedrive OAuth grant is incomplete; reconnect this connection.')
    }
    const expiryMarginMs = Number.isFinite(input.expiryMarginMs)
      ? Math.max(0, Number(input.expiryMarginMs))
      : 60_000
    const expiresAt = secret.expires_at ? new Date(secret.expires_at) : null
    if (expiresAt && !Number.isNaN(expiresAt.getTime()) && expiresAt.getTime() > Date.now() + expiryMarginMs) {
      await this.assertPipedriveGrantCompletion(account, metadata, credentialRevision, apiDomain, store)
      return {
        accountId: String(account.id),
        tenantId: String(account.tenant_id),
        providerAccountId,
        providerTenantId,
        apiDomain,
        accessToken: payload.access_token,
        scopes,
        credentialRevision,
      }
    }

    let refreshed: Awaited<ReturnType<typeof pipedriveOAuthService.refreshAccessToken>>
    try {
      refreshed = await pipedriveOAuthService.refreshAccessToken({
        config,
        refreshToken: payload.refresh_token,
      })
    } catch (error) {
      const latest = await (store as any)
        .selectFrom('integration_secret')
        .selectAll()
        .where('id', '=', secret.id)
        .executeTakeFirst()
      const latestMetadata = latest?.metadata && typeof latest.metadata === 'object'
        ? latest.metadata as Record<string, unknown>
        : {}
      if (latest && Number(latestMetadata.token_material_revision) > tokenMaterialRevision) {
        return this.readCurrentPipedriveCredential({
          store,
          account,
          secret: latest,
          expectedConfig: config,
          expectedProviderAccountId: providerAccountId,
          expectedProviderTenantId: providerTenantId,
          requiredScopes,
          expiryMarginMs,
        })
      }
      throw error
    }

    if (
      refreshed.apiDomain !== apiDomain ||
      [...refreshed.scopes].sort().join('\u0000') !== [...scopes].sort().join('\u0000')
    ) {
      throw new Error('Pipedrive refresh changed the authorized company or scopes; reconnect required.')
    }
    const identity = refreshed.providerIdentity ?? await pipedriveOAuthService.getCurrentUser({
      apiDomain: refreshed.apiDomain,
      accessToken: refreshed.accessToken,
    })
    if (
      identity.providerUserId !== providerAccountId ||
      identity.providerCompanyId !== providerTenantId
    ) {
      throw new Error('Pipedrive refresh changed the authorized account identity; reconnect required.')
    }

    const nextRevision = tokenMaterialRevision + 1
    const nextMetadata = { ...metadata, token_material_revision: nextRevision }
    const ciphertext = await encryptionService.encrypt(JSON.stringify({
      access_token: refreshed.accessToken,
      refresh_token: refreshed.refreshToken,
      token_type: 'Bearer',
    }))
    const updated = await (async (trx: Kysely<any>) => {
      const activeAccount = await (trx as any)
        .selectFrom('integration_account')
        .select('id')
        .where('tenant_id', '=', input.tenantId)
        .where('id', '=', input.connectionId)
        .where('provider', 'is', null)
        .where('scope_type', '=', 'tenant')
        .where('user_id', 'is', null)
        .where('connector_key', '=', connectorKey)
        .where('status', '=', 'active')
        .where('deleted_at', 'is', null)
        .forUpdate()
        .executeTakeFirst()
      if (!activeAccount) throw new Error('Pipedrive connection is unavailable.')

      const lockedConfig = await (trx as any)
        .selectFrom('integration_oauth_client_config')
        .select(['id', 'version', 'is_active', 'secret_fingerprint'])
        .where('id', '=', config.id)
        .where('tenant_id', '=', input.tenantId)
        .where('scope', '=', 'tenant')
        .where('provider', '=', providerProfile)
        .forUpdate()
        .executeTakeFirst()
      if (
        !lockedConfig ||
        lockedConfig.is_active !== true ||
        Number(lockedConfig.version) !== config.version ||
        lockedConfig.secret_fingerprint !== config.fingerprint
      ) {
        throw new Error('Pipedrive OAuth app changed during token refresh.')
      }
      return (trx as any)
        .updateTable('integration_secret')
        .set({
          secret_ciphertext: ciphertext,
          scopes: refreshed.scopes,
          expires_at: refreshed.expiresAt,
          metadata: nextMetadata,
          updated_at: new Date(),
        })
        .where('id', '=', secret.id)
        .where('integration_account_id', '=', input.connectionId)
        .where(sql`COALESCE(metadata->>'token_material_revision', '0')`, '=', String(tokenMaterialRevision))
        .returning('id')
        .executeTakeFirst()
    })(store)
    if (!updated) {
      const latest = await (store as any)
        .selectFrom('integration_secret')
        .selectAll()
        .where('id', '=', secret.id)
        .executeTakeFirst()
      if (!latest) throw new Error('Pipedrive OAuth grant changed during token refresh.')
      return this.readCurrentPipedriveCredential({
        store,
        account,
        secret: latest,
        expectedConfig: config,
        expectedProviderAccountId: providerAccountId,
        expectedProviderTenantId: providerTenantId,
        requiredScopes,
        expiryMarginMs,
      })
    }
    await this.assertPipedriveGrantCompletion(account, nextMetadata, credentialRevision, apiDomain, store)
    return {
      accountId: String(account.id),
      tenantId: String(account.tenant_id),
      providerAccountId,
      providerTenantId,
      apiDomain,
      accessToken: refreshed.accessToken,
      scopes: refreshed.scopes,
      credentialRevision,
    }
  }

  private async readCurrentPipedriveCredential(input: {
    store: Kysely<any>
    account: any
    secret: any
    expectedConfig: Awaited<ReturnType<typeof oauthClientConfigService.getEffectiveConfigById>>
    expectedProviderAccountId: string
    expectedProviderTenantId: string
    requiredScopes: readonly string[]
    expiryMarginMs: number
  }): Promise<PipedriveOAuthCredential> {
    const providerProfile = input.expectedConfig?.provider
    const profile = getConnectorOAuthProfile(providerProfile)
    const metadata = input.secret.metadata && typeof input.secret.metadata === 'object'
      ? input.secret.metadata as Record<string, unknown>
      : {}
    const payload = await this.parseOAuthSecret(input.secret)
    const scopes = Array.isArray(input.secret.scopes)
      ? input.secret.scopes.filter((scope: unknown): scope is string => typeof scope === 'string')
      : []
    const expiresAt = input.secret.expires_at ? new Date(input.secret.expires_at) : null
    if (
      !input.expectedConfig ||
      metadata.oauth_client_config_id !== input.expectedConfig.id ||
      Number(metadata.oauth_client_config_version) !== input.expectedConfig.version ||
      metadata.oauth_client_config_fingerprint !== input.expectedConfig.fingerprint ||
      metadata.provider_account_id !== input.expectedProviderAccountId ||
      metadata.provider_tenant_id !== input.expectedProviderTenantId ||
      !Number.isSafeInteger(Number(metadata.credential_revision)) ||
      Number(metadata.credential_revision) < 1 ||
      !Number.isSafeInteger(Number(metadata.token_material_revision)) ||
      Number(metadata.token_material_revision) < 1 ||
      !payload.access_token ||
      !payload.refresh_token ||
      !expiresAt ||
      Number.isNaN(expiresAt.getTime()) ||
      expiresAt.getTime() <= Date.now() + input.expiryMarginMs ||
      input.requiredScopes.some((scope) => !scopes.includes(scope))
    ) {
      throw new Error('Pipedrive OAuth grant changed during token refresh.')
    }
    const apiDomain = profile.normalizeApiDomain(metadata.api_domain)
    await this.assertPipedriveGrantCompletion(
      input.account,
      metadata,
      Number(metadata.credential_revision),
      apiDomain,
      input.store
    )
    return {
      accountId: String(input.account.id),
      tenantId: String(input.account.tenant_id),
      providerAccountId: input.expectedProviderAccountId,
      providerTenantId: input.expectedProviderTenantId,
      apiDomain,
      accessToken: payload.access_token,
      scopes,
      credentialRevision: Number(metadata.credential_revision),
    }
  }

  private async assertPipedriveGrantCompletion(
    account: any,
    metadata: Record<string, unknown>,
    credentialRevision: number,
    apiDomain: string,
    store: Kysely<any> = this.db as any
  ): Promise<void> {
    const providerProfile = metadata.oauth_provider
    const profile = getConnectorOAuthProfile(providerProfile)
    const connectorKey = account.connector_key
    await this.assertPipedriveOAuthDefinition(account, providerProfile as ConnectorOAuthProvider, store)
    const currentAccount = await (store as any)
      .selectFrom('integration_account')
      .select('id')
      .where('tenant_id', '=', account.tenant_id)
      .where('id', '=', account.id)
      .where('provider', 'is', null)
      .where('scope_type', '=', 'tenant')
      .where('user_id', 'is', null)
      .where('connector_key', '=', connectorKey)
      .where('status', '=', 'active')
      .where('deleted_at', 'is', null)
      .executeTakeFirst()
    if (!currentAccount) throw new Error('Pipedrive connection is unavailable.')

    const legacy = await (store as any)
      .selectFrom('uconnector_connection')
      .select([
        'canonical_account_id',
        'base_url',
        'auth_mode',
        'auth_header_name',
        'auth_query_param_name',
        'auth_value_template',
        'credential_api_key_id',
        'credential_revision',
        'auth_state',
        'auth_config_fingerprint',
        'auth_verified_revision',
        'auth_verified_config_fingerprint',
        'status',
      ])
      .where('tenant_id', '=', account.tenant_id)
      .where('canonical_account_id', '=', account.id)
      .executeTakeFirst()
    const expectedFingerprint = connectorAuthFingerprint({
      base_url: apiDomain,
      auth_mode: 'bearer',
      auth_header_name: null,
      auth_query_param_name: null,
      auth_value_template: null,
    })
    if (
      !legacy ||
      legacy.canonical_account_id !== account.id ||
      legacy.status !== 'connected' ||
      legacy.auth_mode !== 'bearer' ||
      legacy.auth_state !== 'verified' ||
      legacy.credential_api_key_id !== null ||
      Number(legacy.credential_revision) !== credentialRevision ||
      Number(legacy.auth_verified_revision) !== credentialRevision ||
      profile.normalizeApiDomain(legacy.base_url) !== apiDomain ||
      legacy.auth_config_fingerprint !== expectedFingerprint ||
      legacy.auth_verified_config_fingerprint !== expectedFingerprint ||
      String(account.provider_account_id ?? '') !== metadata.provider_account_id ||
      String(account.provider_tenant_id ?? '') !== metadata.provider_tenant_id ||
      account.connector_key !== connectorKey ||
      !account.connector_definition_revision_id
    ) {
      throw new Error('Pipedrive OAuth grant has not completed its canonical connection binding.')
    }
  }

  private async assertPipedriveOAuthDefinition(account: any, providerProfile: ConnectorOAuthProvider = 'pipedrive', store: Kysely<any> = this.db as any): Promise<void> {
    const revision = await new ConnectorDefinitionRepository(store as any)
      .getPublishedByIdVisibleToTenant(
        String(account.tenant_id),
        String(account.connector_definition_revision_id ?? '')
      )
    if (
      !revision ||
      revision.owner_scope !== 'platform' ||
      revision.connector_key !== account.connector_key
    ) {
      throw new Error('A published managed Pipedrive definition is required for OAuth use.')
    }
    const manifest = parseConnectorDefinition(revision.manifest_json)
    if (
      manifest.profile !== 'managed' ||
      !manifest.auth_profiles.some(
        (profile) => profile.kind === 'oauth2' && profile.provider_profile === providerProfile
      ) ||
      (manifest.supported_owner_scopes && !manifest.supported_owner_scopes.includes('tenant'))
    ) {
      throw new Error('The pinned Pipedrive definition does not authorize tenant OAuth.')
    }
  }

  async upsertCaldavAccount(input: UpsertCaldavAccountInput): Promise<UpsertIntegrationAccountResult> {
    const appleId = input.appleId.trim().toLowerCase()
    if (!appleId || !input.appPassword.trim()) {
      throw new Error('Apple ID and app password are required for CalDAV.')
    }
    const username = input.username || appleId
    const contacts = input.contactsEndpoint && !icloudHost(new URL(input.contactsEndpoint).hostname)
      ? input.contactsEndpoint : undefined
    // A server with contacts and no calendar is keyed by its contacts address.
    const endpoint = input.endpoint ?? contacts
    const accountKey = endpoint ? davAccountKey(endpoint, username) : appleId
    const products = input.products ?? { calendar: true, contacts: false }
    const enabledProducts = { mail: false, contacts: products.contacts, calendar: products.calendar }
    const autoSync = (['calendar', 'contacts'] as const).filter(product => products[product])
    let existing: { id: string } | undefined
    const row = await this.db.transaction().execute(async (trx) => {
      // A connection made for contacts alone is keyed by the contacts address. When its calendar turns up,
      // the same row takes the new key, so its contacts are not imported a second time.
      if (input.endpoint && contacts) {
        await trx.updateTable('integration_account')
          .set({ provider_account_id: accountKey, updated_at: new Date() })
          .where('tenant_id', '=', input.tenantId).where('user_id', '=', input.userId)
          .where('provider', '=', 'caldav').where('provider_account_id', '=', davAccountKey(contacts, username))
          .where('status', 'in', ['active', 'error']).where('deleted_at', 'is', null)
          .where(sql<boolean>`enabled_products->>'calendar' = 'false'`)
          .where(sql<boolean>`not exists (select 1 from public.integration_account o where o.tenant_id = integration_account.tenant_id
            and o.user_id = integration_account.user_id and o.provider = 'caldav' and o.provider_account_id = ${accountKey})`)
          .execute()
      }
      existing = await trx
        .selectFrom('integration_account')
        .select('id')
        .where('tenant_id', '=', input.tenantId)
        .where('user_id', '=', input.userId)
        .where('provider', '=', 'caldav')
        .where('provider_account_id', '=', accountKey)
        .executeTakeFirst()
      const account = await trx
        .insertInto('integration_account')
        .values({
          id: randomUUID(),
          tenant_id: input.tenantId,
          user_id: input.userId,
          provider: 'caldav',
          provider_account_id: accountKey,
          account_email: appleId,
          account_label: input.accountLabel || appleId,
          provider_tenant_id: null,
          oauth_client_config_id: null,
          is_primary: false,
          status: 'active',
          enabled_products: enabledProducts,
          capabilities: { auto_sync_products: autoSync, sync_interval_seconds: endpoint ? 240 : 300,
            ...(endpoint && { calendar_service: 'caldav' }) },
          delta_cursor: {},
          heartbeat_sync_enabled: false,
          next_sync_at: new Date(),
          created_at: new Date(),
          updated_at: new Date(),
        })
        .onConflict((oc) =>
          oc.columns(['tenant_id', 'user_id', 'provider', 'provider_account_id']).doUpdateSet({
            account_email: appleId,
            account_label: input.accountLabel || appleId,
            enabled_products: enabledProducts,
            capabilities: sql`coalesce(integration_account.capabilities, '{}'::jsonb) || ${JSON.stringify({
              auto_sync_products: autoSync })}::jsonb`,
            status: 'active',
            config_revision: sql`integration_account.config_revision + 1`,
            last_heartbeat_error: null,
            updated_at: new Date(),
          })
        )
        .returningAll()
        .executeTakeFirstOrThrow()
      await this.upsertPasswordSecret(account.id, {
        password: endpoint ? JSON.stringify({ accountId: account.id, endpoint,
          username, password: input.appPassword, ...(contacts && { contactsEndpoint: contacts }) }) : input.appPassword,
        secretKind: 'app_password',
        authMechanism: endpoint ? 'CalDAV-Basic-v1' : 'Basic',
        metadata: endpoint ? {} : { username },
      }, trx)
      return account
    })

    await this.ensureProviderPrimaryAccount(input.tenantId, input.userId, 'caldav', row.id)
    if (existing) await this.resolveIssuesAfterReconnect(input.tenantId, row.id)
    return { account: mapAccount(row), wasCreated: !existing }
  }

  async upsertMailImportAccount(
    tenantId: string,
    userId: string,
    input: UpsertMailImportAccountInput
  ): Promise<UpsertIntegrationAccountResult> {
    const address = input.address.trim().toLowerCase()
    if (!address) throw new Error('An archive account address is required.')
    const providerAccountId = `mail-import:${address}`
    const inserted = await this.db
      .insertInto('integration_account')
      .values({
        id: randomUUID(),
        tenant_id: tenantId,
        user_id: userId,
        provider: 'mail_import',
        provider_account_id: providerAccountId,
        account_email: address,
        account_label: input.label?.trim() || address,
        provider_tenant_id: null,
        oauth_client_config_id: null,
        is_primary: false,
        status: 'active',
        heartbeat_sync_enabled: false,
        enabled_products: { mail: true, calendar: false, contacts: false },
        capabilities: {
          mail: { read: true, send: false, draft: false },
          mail_import: { format: input.format, source_asset_id: input.sourceAssetId },
        },
        delta_cursor: {},
      })
      .onConflict((oc) =>
        oc.columns(['tenant_id', 'user_id', 'provider', 'provider_account_id']).doNothing()
      )
      .returningAll()
      .executeTakeFirst()
    // The unique account key also handles simultaneous imports of the same address.
    const row = inserted ?? await this.db
      .selectFrom('integration_account')
      .selectAll()
      .where('tenant_id', '=', tenantId)
      .where('user_id', '=', userId)
      .where('provider', '=', 'mail_import')
      .where('provider_account_id', '=', providerAccountId)
      .executeTakeFirstOrThrow()
    return { account: mapAccount(row), wasCreated: Boolean(inserted) }
  }

  async upsertImapAccount(input: UpsertImapAccountInput): Promise<UpsertIntegrationAccountResult> {
    const providerAccountId = this.makeImapProviderAccountId(
      input.host,
      input.port,
      input.username,
      input.secure
    )
    const enabledProducts = normalizeEnabledProducts(input.enabledProducts, {
      mail: true,
      contacts: false,
      calendar: false,
    })

    const existing = await this.db
      .selectFrom('integration_account')
      .select(['id'])
      .where('tenant_id', '=', input.tenantId)
      .where('user_id', '=', input.userId)
      .where('provider', '=', 'imap')
      .where('provider_account_id', '=', providerAccountId)
      .executeTakeFirst()

    const row = await this.db.transaction().execute(async (trx) => {
      const account = await trx
      .insertInto('integration_account')
      .values({
        id: randomUUID(),
        tenant_id: input.tenantId,
        user_id: input.userId,
        provider: 'imap',
        account_email: input.accountEmail || input.username,
        account_label: input.accountLabel,
        provider_account_id: providerAccountId,
        provider_tenant_id: null,
        oauth_client_config_id: null,
        is_primary: false,
        status: 'active',
        enabled_products: enabledProducts,
        capabilities: input.capabilities || {},
        delta_cursor: {},
        last_full_sync_at: null,
        last_delta_sync_at: null,
        heartbeat_sync_enabled: false,
        next_sync_at: new Date(),
        processing_lease_until: null,
        processing_lease_owner: null,
        processing_attempts: 0,
        next_retry_at: null,
        last_heartbeat_error: null,
        created_at: new Date(),
        updated_at: new Date(),
      })
      .onConflict((oc) =>
        oc.columns(['tenant_id', 'user_id', 'provider', 'provider_account_id']).doUpdateSet({
          account_email: input.accountEmail || input.username,
          account_label: input.accountLabel,
          status: 'active',
          enabled_products: enabledProducts as any,
          capabilities: sql`${JSON.stringify(input.capabilities || {})}::jsonb || CASE WHEN integration_account.capabilities ? 'mail_archive' THEN jsonb_build_object('mail_archive',integration_account.capabilities->'mail_archive') ELSE '{}'::jsonb END` as any,
          config_revision: sql`integration_account.config_revision + 1` as any,
          last_heartbeat_error: null,
          updated_at: new Date(),
        })
      )
      .returningAll()
      .executeTakeFirstOrThrow()
      await new MailAccountArchiveService(this.db).restoreInTransaction(trx, input.tenantId, input.userId, account.id)
      return account
    })

    await this.upsertPasswordSecret(row.id, {
      password: input.password,
      authMechanism: input.authMechanism || (input.secure ? 'PLAIN+TLS' : 'PLAIN'),
      metadata: {
        host: input.host,
        port: input.port,
        secure: input.secure,
        username: input.username,
      },
    })

    await this.ensureProviderPrimaryAccount(input.tenantId, input.userId, 'imap', row.id)
    if (existing) await this.resolveIssuesAfterReconnect(input.tenantId, row.id)

    return {
      account: mapAccount(row),
      wasCreated: !existing,
    }
  }

  async reconnectImapAccount(input: ReconnectImapAccountInput): Promise<IntegrationAccountRecord> {
    const existing = await this.db
      .selectFrom('integration_account')
      .selectAll()
      .where('tenant_id', '=', input.tenantId)
      .where('user_id', '=', input.userId)
      .where('provider', '=', 'imap')
      .where('id', '=', input.accountId)
      .where('status', '=', 'active')
      .executeTakeFirst()

    if (!existing) {
      const error = new Error('IMAP account not found') as Error & { statusCode?: number }
      error.statusCode = 404
      throw error
    }

    const providerAccountId = this.makeImapProviderAccountId(
      input.host,
      input.port,
      input.username,
      input.secure
    )
    const collision = await this.db
      .selectFrom('integration_account')
      .select(['id'])
      .where('tenant_id', '=', input.tenantId)
      .where('user_id', '=', input.userId)
      .where('provider', '=', 'imap')
      .where('provider_account_id', '=', providerAccountId)
      .where('status', '=', 'active')
      .where('id', '!=', input.accountId)
      .executeTakeFirst()

    if (collision) {
      const error = new Error(
        'Another active IMAP account already uses this host, port, username, and TLS setting.'
      ) as Error & { statusCode?: number; code?: string }
      error.statusCode = 409
      error.code = 'IMAP_ACCOUNT_COLLISION'
      throw error
    }

    const row = await this.db.transaction().execute(async (trx) => {
      const account = await trx
      .updateTable('integration_account')
      .set({
        account_email: input.accountEmail || input.username,
        account_label: input.accountLabel,
        provider_account_id: providerAccountId,
        status: 'active',
        config_revision: sql`config_revision + 1` as any,
        capabilities: sql`${JSON.stringify(input.capabilities || existing.capabilities || {})}::jsonb || CASE WHEN capabilities ? 'mail_archive' THEN jsonb_build_object('mail_archive',capabilities->'mail_archive') ELSE '{}'::jsonb END` as any,
        last_heartbeat_error: null,
        updated_at: new Date(),
      })
      .where('tenant_id', '=', input.tenantId)
      .where('user_id', '=', input.userId)
      .where('provider', '=', 'imap')
      .where('id', '=', input.accountId)
      .returningAll()
      .executeTakeFirstOrThrow()
      await new MailAccountArchiveService(this.db).restoreInTransaction(trx, input.tenantId, input.userId, account.id)
      return account
    })

    await this.upsertPasswordSecret(row.id, {
      password: input.password,
      authMechanism: input.authMechanism || (input.secure ? 'PLAIN+TLS' : 'PLAIN'),
      metadata: {
        host: input.host,
        port: input.port,
        secure: input.secure,
        username: input.username,
      },
    })

    await this.ensureProviderPrimaryAccount(input.tenantId, input.userId, 'imap', row.id)
    await this.resolveIssuesAfterReconnect(input.tenantId, row.id)

    return mapAccount(row)
  }

  async listAccounts(
    tenantId: string,
    userId: string,
    provider?: IntegrationProvider
  ): Promise<IntegrationAccountRecord[]> {
    let query = this.db
      .selectFrom('integration_account')
      .selectAll()
      .where('tenant_id', '=', tenantId)
      .where('user_id', '=', userId)
      .where('provider', 'is not', null)
      .orderBy('is_primary', 'desc')
      .orderBy('created_at', 'asc')

    if (provider) {
      query = query.where('provider', '=', provider)
    }

    const rows = await query.execute()
    return rows.map(mapAccount)
  }

  async getActiveAccounts(
    tenantId: string,
    userId: string,
    provider?: IntegrationProvider
  ): Promise<IntegrationAccountRecord[]> {
    const accounts = await this.listAccounts(tenantId, userId, provider)
    return accounts.filter((account) => account.status === 'active')
  }

  /** Owner-scoped draft capability; sending capability is deliberately not a requirement. */
  async getMailDraftAccountReadiness(
    tenantId: string,
    userId: string
  ): Promise<MailDraftAccountReadiness[]> {
    const accounts = await this.getActiveAccounts(tenantId, userId)
    const ownedActive = accounts.filter(
      (account) =>
        account.tenant_id === tenantId &&
        account.user_id === userId &&
        account.status === 'active' &&
        (account.provider === 'google' || account.provider === 'microsoft')
    )

    return Promise.all(
      ownedActive.map(async (account) => {
        const safeAccount = {
          id: account.id,
          provider: account.provider,
          account_email: account.account_email,
          account_label: account.account_label,
        }
        if (!account.account_email?.trim()) {
          return {
            account: safeAccount,
            eligible: false,
            reason: 'MAIL_DRAFT_UNSUPPORTED' as const,
          }
        }

        const explicitlyAllowed = account.capabilities?.mail?.draft === true
        const oauthSecret = await this.getLatestOAuthSecretRow(account.id)
        const scopes: string[] = Array.isArray(oauthSecret?.scopes)
          ? oauthSecret.scopes.filter(
              (scope: unknown): scope is string => typeof scope === 'string'
            )
          : []
        const normalizedScopes = new Set(scopes.map((scope) => scope.trim().toLowerCase()))
        const hasProviderDraftScope =
          account.provider === 'google'
            ? [
                'https://www.googleapis.com/auth/gmail.compose',
                'https://www.googleapis.com/auth/gmail.modify',
                'https://mail.google.com/',
              ].some((scope) => normalizedScopes.has(scope))
            : normalizedScopes.has('mail.readwrite') ||
              normalizedScopes.has('https://graph.microsoft.com/mail.readwrite')

        if (!explicitlyAllowed && !hasProviderDraftScope) {
          return {
            account: safeAccount,
            eligible: false,
            reason: 'MAIL_DRAFT_PERMISSION_REQUIRED' as const,
          }
        }

        const credentialHealth = await this.assessProviderCredentialHealth([account])
        if (credentialHealth?.state !== 'healthy') {
          return {
            account: safeAccount,
            eligible: false,
            reason: 'MAIL_DRAFT_CREDENTIAL_UNHEALTHY' as const,
          }
        }

        return { account: safeAccount, eligible: true, reason: null }
      })
    )
  }

  async setPrimaryAccount(
    tenantId: string,
    userId: string,
    provider: IntegrationProvider,
    accountId: string
  ): Promise<void> {
    const account = await this.db
      .selectFrom('integration_account')
      .select(['id'])
      .where('tenant_id', '=', tenantId)
      .where('user_id', '=', userId)
      .where('provider', '=', provider)
      .where('id', '=', accountId)
      .where('status', '=', 'active')
      .executeTakeFirst()

    if (!account) {
      throw new Error('Primary account must be an active account for this provider.')
    }

    await this.ensureProviderPrimaryAccount(tenantId, userId, provider, accountId)
  }

  async setHeartbeatSyncForAccount(input: {
    tenantId: string
    userId: string
    provider: IntegrationProvider
    accountId: string
    enabled: boolean
    exclusive?: boolean
    nextSyncAt?: Date
    /** Server-owned restart action; ordinary enable preserves provider cursors. */
    resetSyncTokens?: boolean
  }): Promise<void> {
    const account = await this.db
      .selectFrom('integration_account')
      .select(['id'])
      .where('tenant_id', '=', input.tenantId)
      .where('user_id', '=', input.userId)
      .where('provider', '=', input.provider)
      .where('id', '=', input.accountId)
      .where('status', '=', 'active')
      .executeTakeFirst()

    if (!account) {
      throw new Error('Heartbeat sync account must be an active account for this provider.')
    }

    const restart = input.enabled && input.resetSyncTokens === true
    const enable = async (db: Kysely<any>): Promise<void> => {
      // A cursor restart belongs only to this account, even for an exclusive-enable caller.
      if (input.exclusive && !restart) {
        await db
          .updateTable('integration_account')
          .set({
            heartbeat_sync_enabled: false,
            next_retry_at: null,
            processing_lease_until: null,
            processing_lease_owner: null,
            updated_at: new Date(),
          })
          .where('tenant_id', '=', input.tenantId)
          .where('user_id', '=', input.userId)
          .where('provider', '=', input.provider)
          .execute()
      }

      const result = await db
        .updateTable('integration_account')
        .set({
          heartbeat_sync_enabled: input.enabled,
          // An explicit restart gets a fresh retry budget for every provider.
          ...(input.enabled ? { processing_attempts: 0 } : {}),
          // Mail history import is a separate deliberate action; retain its cursor unchanged.
          ...(restart ? { delta_cursor: sql`coalesce(delta_cursor, '{}'::jsonb) - 'calendar' - 'contacts'` as any } : {}),
          next_sync_at: input.nextSyncAt || new Date(),
          next_retry_at: null,
          processing_lease_until: null,
          processing_lease_owner: null,
          last_heartbeat_error: null,
          updated_at: new Date(),
        })
        .where('tenant_id', '=', input.tenantId)
        .where('user_id', '=', input.userId)
        .where('provider', '=', input.provider)
        .where('id', '=', input.accountId)
        .where('status', '=', 'active')
        .execute()
      if (restart && result[0]?.numUpdatedRows === 0n) {
        throw new Error('Heartbeat sync account must be an active account for this provider.')
      }
      if (input.enabled) await this.resolveIssuesAfterReconnect(input.tenantId, input.accountId)
    }

    if (!restart) return enable(this.db)

    // Share the connector tick lock so an active fetch cannot overwrite the reset.
    return this.db.connection().execute(async connection => {
      const lockKey = `connector-fetch:${input.tenantId}:${input.accountId}`
      const locked = await sql<{ acquired: boolean }>`select pg_try_advisory_lock(hashtextextended(${lockKey}, 0)) as acquired`.execute(connection)
      if (!locked.rows[0]?.acquired) {
        throw new OperationError('Account synchronization is already running.', 'SYNC_BUSY', 409)
      }
      try {
        await enable(connection)
      } finally {
        await sql`select pg_advisory_unlock(hashtextextended(${lockKey}, 0))`.execute(connection)
      }
    })
  }

  getAccountAutoSyncProducts(
    account: IntegrationAccountRecord | { capabilities?: Record<string, any> | null },
    fallback: AccountAutoSyncProduct[] = []
  ): AccountAutoSyncProduct[] {
    const capabilities =
      account.capabilities && typeof account.capabilities === 'object' ? account.capabilities : {}
    const configured = normalizeAutoSyncProducts(capabilities.auto_sync_products)
    if (configured) return configured
    return Array.from(new Set(fallback))
  }

  async getActiveAccount(
    tenantId: string,
    userId: string,
    provider: IntegrationProvider,
    accountId: string
  ): Promise<IntegrationAccountRecord | null> {
    const row = await this.db
      .selectFrom('integration_account')
      .selectAll()
      .where('tenant_id', '=', tenantId)
      .where('user_id', '=', userId)
      .where('provider', '=', provider)
      .where('id', '=', accountId)
      .where('status', '=', 'active')
      .executeTakeFirst()

    return row ? mapAccount(row) : null
  }

  /** Re-consent can recover rejected grants; it never authorizes sync or settings changes. */
  async getOAuthReconnectAccount(
    tenantId: string, userId: string, provider: 'google' | 'microsoft', accountId: string
  ): Promise<IntegrationAccountRecord | null> {
    const row = await this.db.selectFrom('integration_account').selectAll()
      .where('tenant_id', '=', tenantId).where('user_id', '=', userId)
      .where('provider', '=', provider).where('id', '=', accountId)
      .where(sql<boolean>`deleted_at IS NULL`).executeTakeFirst()
    return row && (row.status === 'active' || accountNeedsOAuthReconnect(row)) ? mapAccount(row) : null
  }

  async updateAccountAutoSyncProducts(input: {
    tenantId: string
    userId: string
    provider: IntegrationProvider
    accountId: string
    products: AccountAutoSyncProduct[]
    nextSyncAt?: Date
  }): Promise<IntegrationAccountRecord> {
    const account = await this.getActiveAccount(
      input.tenantId,
      input.userId,
      input.provider,
      input.accountId
    )

    if (!account) {
      const error = new Error('Integration account not found') as Error & { statusCode?: number }
      error.statusCode = 404
      throw error
    }

    const products = normalizeAutoSyncProducts(input.products) || []
    const nextSyncAt =
      products.length > 0 ? input.nextSyncAt || new Date() : account.next_sync_at || new Date()
    const row = await this.db
      .updateTable('integration_account')
      .set({
        capabilities: sql`COALESCE(capabilities, '{}'::jsonb) || ${JSON.stringify({
          auto_sync_products: products,
        })}::jsonb` as any,
        heartbeat_sync_enabled: products.length > 0,
        ...(products.length > 0 ? { processing_attempts: 0 } : {}),
        next_sync_at: nextSyncAt,
        next_retry_at: null,
        processing_lease_until: null,
        processing_lease_owner: null,
        last_heartbeat_error: null,
        updated_at: new Date(),
      })
      .where('tenant_id', '=', input.tenantId)
      .where('user_id', '=', input.userId)
      .where('provider', '=', input.provider)
      .where('id', '=', input.accountId)
      .where('status', '=', 'active')
      .returningAll()
      .executeTakeFirstOrThrow()

    if (products.length > 0) await this.resolveIssuesAfterReconnect(input.tenantId, input.accountId)
    return mapAccount(row)
  }

  async disableHeartbeatSyncForProvider(
    tenantId: string,
    userId: string,
    provider: IntegrationProvider
  ): Promise<void> {
    await this.db
      .updateTable('integration_account')
      .set({
        heartbeat_sync_enabled: false,
        next_retry_at: null,
        processing_lease_until: null,
        processing_lease_owner: null,
        updated_at: new Date(),
      })
      .where('tenant_id', '=', tenantId)
      .where('user_id', '=', userId)
      .where('provider', '=', provider)
      .execute()
  }

  async getSyncAccounts(
    tenantId: string,
    userId: string,
    provider: IntegrationProvider,
    scope: 'primary' | 'all' = 'primary'
  ): Promise<IntegrationAccountRecord[]> {
    const accounts = await this.getActiveAccounts(tenantId, userId, provider)
    if (accounts.length === 0) return []
    if (scope === 'all') return accounts

    const primary = accounts.find((account) => account.is_primary)
    if (primary) return [primary]

    const selectedId = await this.ensureProviderPrimaryAccount(tenantId, userId, provider)
    if (!selectedId) return [accounts[0]]
    const selected = accounts.find((account) => account.id === selectedId)
    return selected ? [selected] : [accounts[0]]
  }

  async getProviderStatus(
    tenantId: string,
    userId: string,
    provider: IntegrationProvider
  ): Promise<ProviderSyncStatus> {
    await this.ensureProviderPrimaryAccount(tenantId, userId, provider)
    const accounts = (await this.listAccounts(tenantId, userId, provider))
      .filter(account => account.deleted_at == null)
    const primaryAccount = accounts.find((account) => account.is_primary) || null

    const status: ProviderSyncStatus = {
      connected: accounts.length > 0,
      accounts,
      primary_account_id: primaryAccount?.id,
      primary_account_email: primaryAccount?.account_email || null,
      calendar_sync_enabled: accounts.some((a) => a.enabled_products.calendar),
      contacts_sync_enabled: accounts.some((a) => a.enabled_products.contacts),
      email_sync_enabled: accounts.some(isMailEnabled),
    }

    if (accounts.length === 0) {
      return status
    }

    // Keep the latest completion that can be represented as a JavaScript Date.
    const latestRunsQuery = sql<{
      integration_account_id: string
      product: 'calendar' | 'contacts' | 'mail'
      finished_at: Date
    }>`
      /* integration_provider_last_finished_v1 */
      SELECT account.id AS integration_account_id, product.name AS product, latest.finished_at
      FROM unnest(${accounts.map((account) => account.id)}::uuid[]) AS account(id)
      CROSS JOIN unnest(ARRAY['calendar', 'contacts', 'mail']::text[]) AS product(name)
      JOIN LATERAL (
        SELECT run.finished_at
        FROM sync_run AS run
        WHERE run.tenant_id = ${tenantId}
          AND run.user_id = ${userId}
          AND run.integration_account_id = account.id
          AND run.product = product.name
          AND run.status IN ('success', 'partial')
          AND run.finished_at IS NOT NULL
          AND run.finished_at > '-infinity'::timestamptz
          AND run.finished_at <= '275760-09-13 00:00:00+00'::timestamptz
        ORDER BY run.finished_at DESC
        LIMIT 1
      ) AS latest ON TRUE
      ORDER BY latest.finished_at DESC
    `
    const { rows: runs } = await executeReadOnlyDatabaseQuery(this.db, latestRunsQuery.compile(this.db))

    // Open imports are separate from the account's automatic-sync preference.
    const activeMailRuns = await this.db
      .selectFrom('sync_run')
      .select(['id', 'integration_account_id', 'started_at', 'counters'])
      .distinctOn('integration_account_id')
      .where('tenant_id', '=', tenantId)
      .where('user_id', '=', userId)
      .where('integration_account_id', 'in', accounts.map((account) => account.id))
      .where('product', '=', 'mail')
      .where(sql<boolean>`run_trigger IS DISTINCT FROM 'heartbeat'`)
      .where('status', 'is', null)
      .where('finished_at', 'is', null)
      .orderBy('integration_account_id')
      .orderBy('started_at', 'desc')
      .execute()
    const activeMailByAccount = new Map(activeMailRuns.map((run) => [run.integration_account_id, {
      id: run.id,
      started_at: new Date(run.started_at).toISOString(),
      counters: run.counters as Record<string, any>,
    }]))

    // Periodic sync must not replace the last explicit history import in account settings.
    // The literals let the planner use the index that leaves the periodic syncs out.
    const importsQuery = sql<Pick<SyncRunTable, 'id' | 'integration_account_id' | 'status' | 'started_at' | 'finished_at'
      | 'counters' | 'error' | 'request_profile'>>`
      SELECT latest.* FROM unnest(${accounts.map((account) => account.id)}::uuid[]) AS account(id)
      JOIN LATERAL (
        SELECT run.id, run.integration_account_id, run.status, run.started_at, run.finished_at, run.counters, run.error,
          run.request_profile - 'sync_item_replay' AS request_profile
        FROM sync_run AS run
        WHERE run.tenant_id = ${tenantId} AND run.user_id = ${userId} AND run.integration_account_id = account.id
          AND run.product = 'mail' AND run.run_trigger <> 'heartbeat'
        ORDER BY run.started_at DESC
        LIMIT 1
      ) AS latest ON TRUE
    `
    const { rows: imports } = await executeReadOnlyDatabaseQuery(this.db, importsQuery.compile(this.db))
    const importsByAccount = new Map(imports.map((run) => [run.integration_account_id, {
      id: run.id, status: run.status, started_at: new Date(run.started_at).toISOString(),
      finished_at: run.finished_at ? new Date(run.finished_at).toISOString() : null,
      counters: (run.counters || {}) as Record<string, any>, request_profile: (run.request_profile || {}) as Record<string, any>,
      error: run.error,
    }]))

    const lastSyncByAccountProduct = new Map<string, Map<string, string>>()
    for (const run of runs) {
      if (!run.finished_at) continue
      const finishedAt =
        run.finished_at instanceof Date ? run.finished_at : new Date(run.finished_at as any)
      if (Number.isNaN(finishedAt.getTime())) continue
      if (run.integration_account_id) {
        const productMap =
          lastSyncByAccountProduct.get(run.integration_account_id) || new Map<string, string>()
        if (!productMap.has(run.product)) {
          productMap.set(run.product, finishedAt.toISOString())
        }
        lastSyncByAccountProduct.set(run.integration_account_id, productMap)
      }
      if (run.product === 'calendar' && !status.last_calendar_sync) {
        status.last_calendar_sync = finishedAt.toISOString()
      }
      if (run.product === 'contacts' && !status.last_contacts_sync) {
        status.last_contacts_sync = finishedAt.toISOString()
      }
      if (run.product === 'mail' && !status.last_email_sync) {
        status.last_email_sync = finishedAt.toISOString()
      }
    }

    status.accounts = accounts.map((account) => {
      const productMap = lastSyncByAccountProduct.get(account.id)
      const autoSyncProducts = this.getAccountAutoSyncProducts(account)
      return {
        ...account,
        active_mail_sync: activeMailByAccount.get(account.id) ?? null,
        mail_import: importsByAccount.get(account.id) ?? null,
        auto_sync_products: autoSyncProducts,
        future_sync_enabled: account.heartbeat_sync_enabled,
        last_calendar_sync: productMap?.get('calendar') || null,
        last_contacts_sync: productMap?.get('contacts') || null,
        last_email_sync: productMap?.get('mail') || null,
        last_mail_sync: productMap?.get('mail') || null,
      }
    })

    if (provider === 'imap') {
      const accountIds = status.accounts.map((account) => account.id)
      const [imapMetadata, folderRows] = await Promise.all([
        this.getImapSafeMetadata(accountIds),
        this.db
          .selectFrom('external_container')
          .select(['source_account_id'])
          .select(({ fn }) => fn.countAll<number>().as('folder_count'))
          .where('tenant_id', '=', tenantId)
          .where('user_id', '=', userId)
          .where('source_provider', '=', 'imap')
          .where('source_account_id', 'in', accountIds)
          .where('product', '=', 'mail')
          .where('container_type', '=', 'folder')
          .groupBy('source_account_id')
          .execute(),
      ])
      const folderCountByAccount = new Map(
        folderRows.map((row) => [row.source_account_id, Number(row.folder_count || 0)])
      )
      status.accounts = status.accounts.map((account) => {
        const metadata = imapMetadata.get(account.id)
        return {
          ...account,
          imap_host: metadata?.host || null,
          imap_port: metadata?.port || null,
          imap_secure: metadata?.secure ?? null,
          imap_username: metadata?.username || null,
          folder_count: folderCountByAccount.get(account.id) || 0,
          mail_folders: (Array.isArray(account.capabilities?.folders) ? account.capabilities.folders : []).map((folder: any) => ({
            source_id: String(folder.source_id || folder.path || ''),
            path: String(folder.path || folder.source_id || ''),
            name: String(folder.name || folder.path || folder.source_id || ''),
            role: String(folder.role || 'other'),
            messages: typeof folder.messages === 'number' && Number.isFinite(folder.messages) ? folder.messages : null,
          })),
        }
      })
    }

    status.credentialHealth = await this.assessProviderCredentialHealth(accounts)

    return status
  }

  async updateProviderSettings(
    tenantId: string,
    userId: string,
    provider: IntegrationProvider,
    updates: Partial<EnabledProducts>
  ): Promise<void> {
    const accounts = await this.listAccounts(tenantId, userId, provider)

    for (const account of accounts) {
      const enabledProducts = normalizeEnabledProducts(updates, account.enabled_products)
      const productsChanged =
        enabledProducts.mail !== account.enabled_products.mail ||
        enabledProducts.contacts !== account.enabled_products.contacts ||
        enabledProducts.calendar !== account.enabled_products.calendar
      await this.db
        .updateTable('integration_account')
        .set({
          enabled_products: enabledProducts as any,
          ...(productsChanged ? { config_revision: sql`config_revision + 1` as any } : {}),
          updated_at: new Date(),
        })
        .where('tenant_id', '=', tenantId)
        .where('id', '=', account.id)
        .execute()
    }
  }

  async disconnectProvider(
    tenantId: string,
    userId: string,
    provider: IntegrationProvider
  ): Promise<void> {
    const accounts = await this.listAccounts(tenantId, userId, provider)
    if (accounts.length === 0) {
      return
    }

    await this.db
      .updateTable('integration_account')
      .set({
        status: 'revoked',
        config_revision: sql`CASE WHEN status <> 'revoked' THEN config_revision + 1 ELSE config_revision END` as any,
        is_primary: false,
        capabilities:
          sql`COALESCE(capabilities, '{}'::jsonb) || '{"auto_sync_products":[]}'::jsonb` as any,
        heartbeat_sync_enabled: false,
        next_retry_at: null,
        processing_lease_until: null,
        processing_lease_owner: null,
        updated_at: new Date(),
      })
      .where('tenant_id', '=', tenantId)
      .where('user_id', '=', userId)
      .where('provider', '=', provider)
      .execute()

    await this.db
      .deleteFrom('integration_secret')
      .where(
        'integration_account_id',
        'in',
        accounts.map((a) => a.id)
      )
      .execute()

    await this.ensureProviderPrimaryAccount(tenantId, userId, provider)
  }

  async disconnectAccount(
    tenantId: string,
    userId: string,
    provider: IntegrationProvider,
    accountId: string,
    expectedConfigRevision?: number
  ): Promise<void> {
    await this.db.transaction().execute(async (trx) => {
      const account = await trx
        .selectFrom('integration_account')
        .select(['id', 'config_revision'])
        .where('tenant_id', '=', tenantId)
        .where('user_id', '=', userId)
        .where('provider', '=', provider)
        .where('id', '=', accountId)
        // A DAV login that asks for a reconnect can still be disconnected.
        .where('status', 'in', provider === 'caldav' ? ['active', 'error'] : ['active'])
        .forUpdate()
        .executeTakeFirst()

      if (!account) {
        const error = new Error('Integration account not found') as Error & { statusCode?: number }
        error.statusCode = 404
        throw error
      }

      const currentConfigRevision = Number(account.config_revision ?? 1)
      if (expectedConfigRevision !== undefined && currentConfigRevision !== expectedConfigRevision) {
        const error = new Error('Integration account changed; reload before disconnecting.') as Error & {
          statusCode?: number
          code?: string
        }
        error.statusCode = 409
        error.code = 'INTEGRATION_ACCOUNT_REVISION_CONFLICT'
        throw error
      }

      const revoked = await trx
        .updateTable('integration_account')
        .set({
          status: 'revoked',
          config_revision: sql`config_revision + 1` as any,
          is_primary: false,
          capabilities:
            sql`COALESCE(capabilities, '{}'::jsonb) || '{"auto_sync_products":[]}'::jsonb` as any,
          heartbeat_sync_enabled: false,
          next_retry_at: null,
          processing_lease_until: null,
          processing_lease_owner: null,
          updated_at: new Date(),
        })
        .where('tenant_id', '=', tenantId)
        .where('user_id', '=', userId)
        .where('provider', '=', provider)
        .where('id', '=', accountId)
        .where('status', 'in', provider === 'caldav' ? ['active', 'error'] : ['active'])
        .where('config_revision', '=', currentConfigRevision)
        .returning('id')
        .executeTakeFirst()

      if (!revoked) {
        const error = new Error('Integration account changed; reload before disconnecting.') as Error & {
          statusCode?: number
          code?: string
        }
        error.statusCode = 409
        error.code = 'INTEGRATION_ACCOUNT_REVISION_CONFLICT'
        throw error
      }

      await trx
        .deleteFrom('integration_secret')
        .where('integration_account_id', '=', accountId)
        .execute()

      // Never leave a run open for a disconnected account. A still-running import observes the
      // revoked status and rewrites this row with its exact counters when it stops.
      await trx
        .updateTable('sync_run')
        .set({
          status: sql`CASE WHEN coalesce((counters->>'fetched')::int, 0) > 0 THEN 'partial' ELSE 'error' END` as any,
          counters: sql`coalesce(counters, '{}'::jsonb) || '{"cancel_requested":true,"stopped_reason":"account_revoked"}'::jsonb` as any,
          error: sql`'{"code":"ACCOUNT_DISCONNECTED","message":"The account was disconnected while this run was open."}'::jsonb` as any,
          finished_at: new Date(),
        })
        .where('tenant_id', '=', tenantId)
        .where('integration_account_id', '=', accountId)
        .where('finished_at', 'is', null)
        .execute()
    })

    await this.ensureProviderPrimaryAccount(tenantId, userId, provider)
  }

  /** Takes calendar or contacts off a DAV connection and keeps the other, in one statement. */
  async keepCaldavProduct(tenantId: string, userId: string, accountId: string, kept: 'calendar' | 'contacts'): Promise<void> {
    // A connection waiting for a reconnect keeps that state; only a working one is scheduled anew.
    const active = <T>(value: T, column: string) => sql`case when status = 'active' then ${value} else ${sql.ref(column)} end` as any
    const row = await this.db.updateTable('integration_account').set({
      enabled_products: { mail: false, calendar: kept === 'calendar', contacts: kept === 'contacts' },
      capabilities: sql`coalesce(capabilities, '{}'::jsonb) || ${JSON.stringify({ auto_sync_products: [kept] })}::jsonb` as any,
      heartbeat_sync_enabled: active(true, 'heartbeat_sync_enabled'),
      processing_attempts: active(0, 'processing_attempts'),
      next_sync_at: active(new Date(), 'next_sync_at'),
      next_retry_at: active(null, 'next_retry_at'),
      last_heartbeat_error: active(null, 'last_heartbeat_error'),
      config_revision: sql`config_revision + 1` as any,
      updated_at: new Date(),
    }).where('tenant_id', '=', tenantId).where('user_id', '=', userId).where('provider', '=', 'caldav')
      .where('id', '=', accountId).where('status', 'in', ['active', 'error']).where('deleted_at', 'is', null)
      .returning('id').executeTakeFirst()
    if (!row) throw Object.assign(new Error('Integration account not found'), { statusCode: 404 })
  }

  /**
   * Returns a usable access token for the account.
   *
   * `expiryMarginMs` is how much lifetime the caller still needs. A caller that is about to start a
   * long-running phase (a whole product sync) asks for a larger margin so it does not begin with a
   * token that expires mid-run; the default keeps the historical 60s behaviour for short callers.
   */
  async getValidAccessToken(
    account: IntegrationAccountRecord,
    options?: { forceRefresh?: boolean; expiryMarginMs?: number }
  ): Promise<string> {
    // Capture the credential before waiting: a forced refresh can reuse a refresh that another
    // caller completed while this one waited. Every read/write below uses the locked connection.
    const observedSecret = await this.getLatestOAuthSecretRow(account.id)
    const outcome = await this.db.transaction().execute(async (trx) => {
      await sql`select pg_advisory_xact_lock(hashtextextended(${account.id}, 0))`.execute(trx)
      const current = await trx.selectFrom('integration_account').selectAll()
        .where('id', '=', account.id)
        .where('tenant_id', '=', account.tenant_id)
        .where('user_id', '=', account.user_id)
        .where('provider', '=', account.provider)
        .forUpdate().executeTakeFirst()
      if (!current) throw new Error('Integration account unavailable')
      if (accountNeedsOAuthReconnect(current)) return { error: new OAuthReconnectRequiredError() }
      if (current.status !== 'active') throw new Error('Integration account unavailable')
      try {
        const token = await (async () => {
          const oauthSecret = await this.getLatestOAuthSecretRow(account.id, trx)

          if (!oauthSecret) {
            throw new Error(`No OAuth secret found for account ${account.id}`)
          }

          const parsed = await this.parseOAuthSecret(oauthSecret)
          if (!parsed.access_token) {
            throw new Error(`OAuth secret for account ${account.id} does not contain an access token`)
          }

          const expiresAt = oauthSecret.expires_at ? new Date(oauthSecret.expires_at) : null
          const expiryMarginMs =
            typeof options?.expiryMarginMs === 'number' && Number.isFinite(options.expiryMarginMs)
              ? Math.max(0, options.expiryMarginMs)
              : 60_000
          const shouldRefresh =
            (options?.forceRefresh === true && oauthSecret.secret_ciphertext === observedSecret?.secret_ciphertext) ||
            !expiresAt ||
            Number.isNaN(expiresAt.getTime()) ||
            expiresAt.getTime() <= Date.now() + expiryMarginMs

          if (!shouldRefresh) {
            return parsed.access_token
          }

          if (!parsed.refresh_token) {
            throw new OAuthReconnectRequiredError()
          }

          if (account.provider === 'google') {
            const oauthConfig = await oauthClientConfigService.resolveForAccount({
              tenantId: account.tenant_id,
              provider: 'google',
              oauthClientConfigId: current.oauth_client_config_id,
            })
            if (!oauthConfig) {
              throw new Error('Google OAuth client config is missing for token refresh')
            }

            const googleAuth = createGoogleAuthService({
              clientId: oauthConfig.client_id,
              clientSecret: oauthConfig.client_secret,
              redirectUri: oauthConfig.redirect_uri,
            })

            const refreshed = await googleAuth.refreshAccessToken(parsed.refresh_token)
            await this.upsertOAuthSecret(account.id, {
              accessToken: refreshed.access_token,
              refreshToken: parsed.refresh_token,
              scopes: oauthSecret.scopes || undefined,
              expiresAt: new Date(refreshed.expiry_date),
            }, trx)

            return refreshed.access_token
          }

          if (account.provider === 'microsoft') {
            const oauthConfig = await oauthClientConfigService.resolveForAccount({
              tenantId: account.tenant_id,
              provider: 'microsoft',
              oauthClientConfigId: current.oauth_client_config_id,
            })
            if (!oauthConfig) {
              throw new Error('Microsoft OAuth client config is missing for token refresh')
            }

            const microsoftAuth = createMicrosoftAuthService({
              clientId: oauthConfig.client_id,
              clientSecret: oauthConfig.client_secret,
              tenantId: oauthConfig.oauth_tenant_id || 'common',
              redirectUri: oauthConfig.redirect_uri,
            })

            const refreshed = await microsoftAuth.refreshAccessToken(parsed.refresh_token)

            await this.upsertOAuthSecret(account.id, {
              accessToken: refreshed.access_token,
              refreshToken: refreshed.refresh_token ?? parsed.refresh_token,
              scopes: oauthSecret.scopes || undefined,
              expiresAt: new Date(refreshed.expiry_date),
            }, trx)

            return refreshed.access_token
          }

          return parsed.access_token
        })()
        return { token }
      } catch (error) {
        if (!isOAuthGrantRevoked(error)) throw error
        await trx.updateTable('integration_account').set({
          status: 'error',
          last_heartbeat_error: { code: OAUTH_RECONNECT_REQUIRED, message: OAUTH_RECONNECT_MESSAGE },
          next_retry_at: null,
          processing_lease_until: null,
          processing_lease_owner: null,
          updated_at: new Date(),
        }).where('id', '=', account.id).where('tenant_id', '=', account.tenant_id)
          .where('user_id', '=', account.user_id).execute()
        // Return the error so the reconnect state commits before the caller sees the failure.
        return { error: new OAuthReconnectRequiredError() }
      }
    })
    if (outcome.error) throw outcome.error
    if (account.provider === 'microsoft') {
      const { registerMicrosoftGraphAccount } = await import('./MicrosoftEmailService')
      registerMicrosoftGraphAccount(outcome.token!, account.id)
    }
    return outcome.token!
  }

  async getCalendarCredentials(account: Pick<IntegrationAccountRecord, 'id' | 'provider_account_id' | 'account_email' | 'user_id' | 'tenant_id'>, trigger?: string):
    Promise<{ username: string; password: string; endpoint?: string; contactsEndpoint?: string }> {
    const { getDatabaseTenantContext } = await import('./DatabaseTenantContext')
    const actor = getDatabaseTenantContext()
    const heartbeat = trigger === 'heartbeat' && actor?.tenantRole === 'worker' && !actor.userId && !actor.login && !actor.canonicalAgentOperation
    if (actor?.tenantId !== account.tenant_id || (!heartbeat && actor.userId !== account.user_id))
      throw new Error('CALDAV_CREDENTIAL_SCOPE_INVALID')
    // The owner signing in again needs the stored login of a refused connection; background sync does not.
    const readable: ('active' | 'error')[] = heartbeat ? ['active'] : ['active', 'error']
    if (!account.provider_account_id.startsWith('dav:')) {
      await this.db.selectFrom('integration_account').select('id').where('id', '=', account.id)
        .where('user_id', '=', account.user_id).where('tenant_id', '=', account.tenant_id)
        .where('provider', '=', 'caldav').where('status', 'in', readable).where('deleted_at', 'is', null)
        .where('provider_account_id', '=', account.provider_account_id).executeTakeFirstOrThrow()
      const secret = await this.getImapSecret(account.id)
      if (!secret.password || !account.account_email || secret.metadata?.endpoint)
        throw new Error('CALDAV_CREDENTIAL_MISSING')
      return { username: account.account_email, password: secret.password }
    }
    const row = await this.db.selectFrom('integration_secret as s')
      .innerJoin('integration_account as a', 'a.id', 's.integration_account_id')
      .select('s.secret_ciphertext')
      .where('a.tenant_id', '=', account.tenant_id).where('a.user_id', '=', account.user_id)
      .where('a.id', '=', account.id).where('a.provider', '=', 'caldav').where('a.status', 'in', readable)
      .where('a.deleted_at', 'is', null).where('a.provider_account_id', '=', account.provider_account_id)
      .where('s.secret_kind', '=', 'app_password').where('s.auth_mechanism', '=', 'CalDAV-Basic-v1')
      .executeTakeFirstOrThrow()
    if (!row.secret_ciphertext.startsWith(davCredentialPrefix)) throw new Error('CALDAV_CREDENTIAL_INVALID')
    const data = JSON.parse(await encryptionService.decrypt(row.secret_ciphertext.slice(davCredentialPrefix.length)))
    if (data.accountId !== account.id || typeof data.endpoint !== 'string' || !data.endpoint ||
        typeof data.username !== 'string' || !data.username || typeof data.password !== 'string' || !data.password ||
        davAccountKey(data.endpoint, data.username) !== account.provider_account_id)
      throw new Error('CALDAV_CREDENTIAL_SCOPE_INVALID')
    return { username: data.username, password: data.password, endpoint: data.endpoint,
      ...(typeof data.contactsEndpoint === 'string' && { contactsEndpoint: data.contactsEndpoint }) }
  }

  async getImapSecret(
    accountId: string
  ): Promise<{ password: string; metadata: Record<string, any> }> {
    const secret = await this.db
      .selectFrom('integration_secret')
      .selectAll()
      .where('integration_account_id', '=', accountId)
      .where('secret_kind', 'in', ['password', 'app_password'])
      .orderBy('updated_at', 'desc')
      .executeTakeFirst()

    if (!secret || secret.secret_ciphertext.startsWith(davCredentialPrefix)) {
      throw new Error(`No IMAP secret found for account ${accountId}`)
    }

    const password = await encryptionService.decrypt(secret.secret_ciphertext)
    return {
      password,
      metadata: (secret.metadata || {}) as Record<string, any>,
    }
  }

  async getImapSafeMetadata(accountIds: string[]): Promise<
    Map<
      string,
      {
        host: string | null
        port: number | null
        secure: boolean | null
        username: string | null
      }
    >
  > {
    const ids = Array.from(new Set(accountIds.filter(Boolean)))
    const metadataByAccount = new Map<
      string,
      {
        host: string | null
        port: number | null
        secure: boolean | null
        username: string | null
      }
    >()
    if (ids.length === 0) return metadataByAccount

    const rows = await this.db
      .selectFrom('integration_secret')
      .select(['integration_account_id', 'metadata', 'updated_at'])
      .where('integration_account_id', 'in', ids)
      .where('secret_kind', 'in', ['password', 'app_password'])
      .orderBy('updated_at', 'desc')
      .execute()

    for (const row of rows) {
      if (metadataByAccount.has(row.integration_account_id)) continue
      const metadata = row.metadata && typeof row.metadata === 'object' ? row.metadata : {}
      metadataByAccount.set(row.integration_account_id, {
        host: typeof metadata.host === 'string' ? metadata.host : null,
        port: Number.isFinite(Number(metadata.port)) ? Number(metadata.port) : null,
        secure: typeof metadata.secure === 'boolean' ? metadata.secure : null,
        username: typeof metadata.username === 'string' ? metadata.username : null,
      })
    }

    return metadataByAccount
  }

  /** A fresh credential ends every "reconnect this account" issue raised against the old one. */
  private async resolveIssuesAfterReconnect(tenantId: string, accountId: string): Promise<void> {
    try {
      await notificationService.resolveIntegrationIssue({ tenantId, accountId })
    } catch (error) {
      console.error(
        '[IntegrationAccountService] Failed to resolve integration issue on reconnect',
        {
          accountId,
          error: error instanceof Error ? error.message : String(error),
        }
      )
    }
  }

  /**
   * Clear the per-account error shown on Connections once the account is demonstrably healthy
   * again. Best effort: a failure here must never turn a successful sync into a failed one.
   */
  async clearLastSyncError(tenantId: string, accountId: string): Promise<void> {
    try {
      await this.db
        .updateTable('integration_account')
        .set({ last_heartbeat_error: null })
        .where('tenant_id', '=', tenantId)
        .where('id', '=', accountId)
        .where('last_heartbeat_error', 'is not', null)
        .where('status', '=', 'active')
        .execute()
    } catch (error) {
      console.error('[IntegrationAccountService] Failed to clear stale account sync error', {
        accountId,
        error: error instanceof Error ? error.message : String(error),
      })
    }
  }

  async updateDeltaCursor(
    account: Pick<IntegrationAccountRecord, 'id' | 'tenant_id'>,
    product: IntegrationProduct,
    cursorValue: any,
    mode: 'full' | 'delta' = 'delta'
  ): Promise<void> {
    const current = await this.db
      .selectFrom('integration_account')
      .select(['delta_cursor'])
      .where('tenant_id', '=', account.tenant_id)
      .where('id', '=', account.id)
      .executeTakeFirst()

    const merged = {
      ...(current?.delta_cursor || {}),
      [product]: cursorValue,
    }

    await this.db
      .updateTable('integration_account')
      .set({
        delta_cursor: merged as any,
        ...(mode === 'full'
          ? { last_full_sync_at: new Date() }
          : { last_delta_sync_at: new Date() }),
        updated_at: new Date(),
      })
      .where('tenant_id', '=', account.tenant_id)
      .where('id', '=', account.id)
      .execute()
  }

  /**
   * Close sync runs that were started but never finished.
   *
   * A worker that is killed, restarted, or stalled mid-sync leaves `sync_run` rows with
   * `finished_at IS NULL` and `status IS NULL` forever, so a stalled integration looks idle
   * instead of broken. What counts as abandoned lives in `syncRunAbandonedExpression`; this path
   * only narrows it to the account and product that is about to start a fresh run. Accounts that
   * never sync again are reached by the heartbeat sweep, which applies the same expression.
   */
  private async finalizeAbandonedSyncRuns(
    tenantId: string,
    integrationAccountId: string,
    product: IntegrationProduct
  ): Promise<void> {
    const cutoff = abandonedSyncRunCutoff()

    try {
      await this.db
        .updateTable('sync_run')
        .set({
          status: 'error',
          finished_at: new Date(),
          error: abandonedSyncRunError('new_run_started') as Record<string, any>,
        })
        .where('tenant_id', '=', tenantId)
        .where('integration_account_id', '=', integrationAccountId)
        .where('product', '=', product)
        .where((eb) => syncRunAbandonedExpression(eb, cutoff))
        .execute()
    } catch (error) {
      console.warn('[IntegrationAccountService] Failed to finalize abandoned sync runs', {
        tenantId,
        integrationAccountId,
        product,
        error: error instanceof Error ? error.message : String(error),
      })
    }
  }

  async startSyncRun(
    tenantId: string,
    userId: string,
    integrationAccountId: string,
    product: IntegrationProduct,
    mode: 'full' | 'delta',
    options?: {
      runTrigger?: 'initial_connect' | 'manual' | 'heartbeat' | 'reconnect_resume'
      requestProfile?: Record<string, any> | null
    }
  ): Promise<string> {
    await this.finalizeAbandonedSyncRuns(tenantId, integrationAccountId, product)
    await this.replaySyncItems(tenantId, userId, integrationAccountId, product).catch(error => {
      console.warn('[IntegrationAccountService] Could not read retained sync audit pages', {
        integrationAccountId, product, error: redactSensitiveErrorMessage(error),
      })
    })

    const requestProfile = { ...options?.requestProfile }
    delete requestProfile.sync_item_replay

    const row = await this.db
      .insertInto('sync_run')
      .values({
        id: randomUUID(),
        tenant_id: tenantId,
        user_id: userId,
        integration_account_id: integrationAccountId,
        product,
        mode,
        run_trigger: options?.runTrigger || 'manual',
        request_profile: requestProfile,
        started_at: new Date(),
        finished_at: null,
        status: null,
        counters: {},
        error: null,
      })
      .returning('id')
      .executeTakeFirstOrThrow()

    return row.id
  }

  async completeSyncRun(
    syncRunId: string,
    status: 'success' | 'partial' | 'error',
    counters: Record<string, any>,
    error?: Record<string, any> | null
  ): Promise<void> {
    const syncRun = await this.db
      .selectFrom('sync_run')
      .select(['tenant_id', 'integration_account_id', 'product', 'request_profile'])
      .where('id', '=', syncRunId)
      .executeTakeFirst()

    await this.db
      .updateTable('sync_run')
      .set({
        status,
        counters: counters as any,
        error: error ? (redactSensitiveForLog(error) as Record<string, any>) : null,
        finished_at: new Date(),
      })
      .where('id', '=', syncRunId)
      .execute()

    if (typeof syncRun?.request_profile?.background_job_id === 'string') {
      await this.recordImapImportActivity(syncRunId, counters,
        status === 'error' ? 'failed' : status === 'partial' ? 'partial' : 'finished')
    }

    if (syncRun?.product === 'mail') {
      // Post-completion signal bookkeeping must never rewrite the sync verdict: a failure
      // here used to propagate into the caller's catch, which called completeSyncRun again
      // and overwrote an honest status with the bookkeeping error (measured 2026-08-13:
      // ~1,950 google mail runs/day looping on exactly this).
      try {
        const dependencyRevision = preparedEmailSignalRefreshRevision({
          sync_run_id: syncRunId,
          status,
          counters,
        })
        await invalidatePreparedEmailSignals({
          db: this.db,
          tenantId: syncRun.tenant_id,
          reason: 'MAIL_SYNC_COVERAGE_CHANGED',
          signalKeys: ['email.reply_state'],
        })
        await ensurePreparedEmailSignalRefresh({
          db: this.db,
          tenantId: syncRun.tenant_id,
          reason: 'mail_sync_completed',
          dependencyRevision,
          priorityClass: 'p4',
        })
      } catch (signalError) {
        console.error(
          '[IntegrationAccountService] Prepared-email signal refresh bookkeeping failed after sync run completion',
          {
            syncRunId,
            tenantId: syncRun.tenant_id,
            error: signalError instanceof Error ? signalError.message : String(signalError),
          }
        )
      }
    }

    if (syncRun?.integration_account_id && status === 'success') {
      // A successful run proves the credential works now, so the account's stored error is
      // history. Manual and connect-time syncs never pass through the heartbeat lease release,
      // which was the only other place that touched this column.
      await this.clearLastSyncError(syncRun.tenant_id, syncRun.integration_account_id)
    }

    if (syncRun?.integration_account_id) {
      if (status === 'success') {
        void notificationService
          .resolveIntegrationIssue({
            tenantId: syncRun.tenant_id,
            accountId: syncRun.integration_account_id,
          })
          .catch((notifyError) =>
            console.error('[NotificationService] Failed to resolve integration sync issue', {
              syncRunId,
              accountId: syncRun.integration_account_id,
              error: notifyError,
            })
          )
      } else if (status === 'error') {
        void notificationService
          .upsertIntegrationIssue({
            tenantId: syncRun.tenant_id,
            accountId: syncRun.integration_account_id,
            error: error || null,
          })
          .catch((notifyError) =>
            console.error('[NotificationService] Failed to upsert integration sync issue', {
              syncRunId,
              accountId: syncRun.integration_account_id,
              error: notifyError,
            })
          )
      }
    }
  }

  async updateSyncRunProgress(syncRunId: string, counters: Record<string, any>): Promise<void> {
    const encodedCounters = JSON.stringify({ ...counters, progress_updated_at: new Date().toISOString() }) || '{}'
    const run = await this.db
      .updateTable('sync_run')
      .set({
        counters: sql`coalesce(counters, '{}'::jsonb) || ${encodedCounters}::jsonb` as any,
      })
      .where('id', '=', syncRunId)
      .where('finished_at', 'is', null)
      .returning('request_profile')
      .executeTakeFirst()
    if (typeof run?.request_profile?.background_job_id === 'string') {
      await this.recordImapImportActivity(syncRunId, counters, 'running')
    }
  }

  /** Only durable manual IMAP imports produce this row; regular heartbeat runs stay quiet. */
  private async recordImapImportActivity(
    syncRunId: string, counters: Record<string, any>, phase: 'running' | 'finished' | 'partial' | 'failed'
  ): Promise<void> {
    try {
      const run = await this.db.selectFrom('sync_run as run')
        .innerJoin('integration_account as account', (join) => join
          .onRef('account.id', '=', 'run.integration_account_id')
          .onRef('account.tenant_id', '=', 'run.tenant_id')
          .onRef('account.user_id', '=', 'run.user_id'))
        .select(['run.tenant_id', 'run.user_id', 'run.integration_account_id',
          'run.request_profile', 'account.account_label'])
        .where('run.id', '=', syncRunId).where('run.product', '=', 'mail')
        .where('run.run_trigger', '!=', 'heartbeat').where('account.provider', '=', 'imap')
        .executeTakeFirst()
      const jobId = run?.request_profile?.background_job_id
      if (!run || typeof jobId !== 'string' || !jobId.startsWith(`imap-import-${run.integration_account_id}-`)) return
      await notificationService.recordMailImportActivity({ tenantId: run.tenant_id,
        userId: run.user_id, accountId: run.integration_account_id,
        accountLabel: run.account_label, jobId, phase,
        origin: run.request_profile?.origin === 'acceptance' || run.request_profile?.origin === 'lane_test'
          ? run.request_profile.origin : undefined,
        groupKey: typeof run.request_profile?.notification_group === 'string'
          ? run.request_profile.notification_group : undefined,
        fetched: counters.fetched, expectedTotal: counters.expected_total,
        imported: counters.upserted, skipped: counters.skipped })
    } catch {
      // A bell delivery failure must never change the import verdict or trigger another import.
      console.warn('[IMAP import] Could not update import activity', { syncRunId })
    }
  }

  async requestSyncRunCancel(input: {
    tenantId: string
    userId: string
    syncRunId: string
  }): Promise<{ id: string; already_finished: boolean } | null> {
    const row = await this.db
      .selectFrom('sync_run')
      .select(['id', 'finished_at'])
      .where('id', '=', input.syncRunId)
      .where('tenant_id', '=', input.tenantId)
      .where('user_id', '=', input.userId)
      .executeTakeFirst()

    if (!row) return null
    if (row.finished_at) {
      return { id: row.id, already_finished: true }
    }

    const payload = JSON.stringify({
      cancel_requested: true,
      cancel_requested_at: new Date().toISOString(),
      phase: 'cancel_requested',
    })
    await this.db
      .updateTable('sync_run')
      .set({
        counters: sql`coalesce(counters, '{}'::jsonb) || ${payload}::jsonb` as any,
      })
      .where('id', '=', row.id)
      .where('finished_at', 'is', null)
      .execute()

    return { id: row.id, already_finished: false }
  }

  async findActiveSyncRun(input: {
    tenantId: string
    userId: string
    provider: IntegrationProvider
    product?: IntegrationProduct
    accountId?: string | null
  }): Promise<{ id: string; started_at: Date | null } | null> {
    let query = this.db
      .selectFrom('sync_run as sr')
      .innerJoin('integration_account as ia', 'ia.id', 'sr.integration_account_id')
      .select(['sr.id as id', 'sr.started_at as started_at'])
      .where('sr.tenant_id', '=', input.tenantId)
      .where('sr.user_id', '=', input.userId)
      .where('sr.finished_at', 'is', null)
      .where('ia.tenant_id', '=', input.tenantId)
      .where('ia.user_id', '=', input.userId)
      .where('ia.provider', '=', input.provider)
      .orderBy('sr.started_at', 'desc')
      .limit(1)

    if (input.product) {
      query = query.where('sr.product', '=', input.product)
    }
    if (input.accountId) {
      query = query.where('sr.integration_account_id', '=', input.accountId)
    }

    const row = await query.executeTakeFirst()
    if (!row?.id) return null
    const startedAt = row.started_at
      ? row.started_at instanceof Date
        ? row.started_at
        : new Date(row.started_at as any)
      : null
    return { id: row.id, started_at: startedAt }
  }

  async requestLatestSyncRunCancel(input: {
    tenantId: string
    userId: string
    provider: IntegrationProvider
    product?: IntegrationProduct
    accountId?: string | null
  }): Promise<{ id: string; already_finished: boolean } | null> {
    let query = this.db
      .selectFrom('sync_run as sr')
      .innerJoin('integration_account as ia', 'ia.id', 'sr.integration_account_id')
      .select(['sr.id as id'])
      .where('sr.tenant_id', '=', input.tenantId)
      .where('sr.user_id', '=', input.userId)
      .where('sr.finished_at', 'is', null)
      .where('ia.tenant_id', '=', input.tenantId)
      .where('ia.user_id', '=', input.userId)
      .where('ia.provider', '=', input.provider)
      .orderBy('sr.started_at', 'desc')
      .limit(1)

    if (input.product) {
      query = query.where('sr.product', '=', input.product)
    }
    if (input.accountId) {
      query = query.where('sr.integration_account_id', '=', input.accountId)
    }

    const row = await query.executeTakeFirst()
    if (!row?.id) return null
    return this.requestSyncRunCancel({
      tenantId: input.tenantId,
      userId: input.userId,
      syncRunId: row.id,
    })
  }

  async isSyncRunCancelRequested(syncRunId: string): Promise<boolean> {
    const row = await this.db
      .selectFrom('sync_run')
      .select(['finished_at', 'counters'])
      .where('id', '=', syncRunId)
      .executeTakeFirst()
    if (!row || row.finished_at) return true
    const counters = row.counters as Record<string, any> | null
    return counters?.cancel_requested === true
  }

  async logSyncItem(
    syncRunId: string,
    entityType: string,
    sourceObjectId: string,
    action: 'upsert' | 'delete' | 'skip' | 'error',
    error?: Record<string, any> | null
  ): Promise<void> {
    await this.db
      .insertInto('sync_item')
      .values(syncItemRow(syncRunId, entityType, sourceObjectId, action, error))
      .execute()
  }

  createSyncItemBatch(syncRunId: string): SyncItemBatch {
    const rows: SyncItemTable[] = []
    return {
      add(entityType, sourceObjectId, action, error) {
        rows.push(syncItemRow(syncRunId, entityType, sourceObjectId, action, error))
      },
      flush: async () => {
        if (!rows.length) return
        const page = rows.slice()
        try {
          await this.insertSyncItems(page)
        } catch (insertError) {
          try {
            await this.retainSyncItems(syncRunId, page[0]!.id, page)
          } catch (retentionError) {
            throw new AggregateError([insertError, retentionError], 'Sync item insert and replay retention failed')
          }
          throw insertError
        }
        rows.splice(0, page.length)
      },
    }
  }

  private async retainSyncItems(syncRunId: string, pageId: string, page: SyncItemTable[]): Promise<void> {
    // Completion replaces counters and error. The run profile survives completion and abandonment.
    const payload = JSON.stringify({ [pageId]: page.map(({ sync_run_id: _runId, ...item }) => item) })
    await this.db.updateTable('sync_run')
      .set({
        request_profile: sql<Record<string, any>>`jsonb_set(coalesce(request_profile, '{}'::jsonb), '{sync_item_replay}',
          coalesce(request_profile -> 'sync_item_replay', '{}'::jsonb) || ${payload}::jsonb)`,
      })
      .where('id', '=', syncRunId)
      .returning('id')
      .executeTakeFirstOrThrow()
  }

  private async replaySyncItems(
    tenantId: string,
    userId: string,
    integrationAccountId: string,
    product: IntegrationProduct
  ): Promise<void> {
    const runs = await this.db.selectFrom('sync_run')
      .select(['id', sql<Record<string, SyncItemReplayRow[]>>`request_profile -> 'sync_item_replay'`.as('replay')])
      .where('tenant_id', '=', tenantId)
      .where('user_id', '=', userId)
      .where('integration_account_id', '=', integrationAccountId)
      .where('product', '=', product)
      .where('finished_at', 'is not', null)
      .where(sql<boolean>`(status = 'error' OR error IS NOT NULL)`)
      .where(sql<boolean>`request_profile ? 'sync_item_replay'`)
      .orderBy('started_at')
      .execute()

    for (const run of runs) {
      for (const [pageId, page] of Object.entries(run.replay)) {
        try {
          await this.insertSyncItems(page.map(item => ({
            ...item, sync_run_id: run.id, created_at: new Date(item.created_at),
          })))
          await this.db.updateTable('sync_run')
            .set({
              request_profile: sql<Record<string, any>>`case
                when (request_profile -> 'sync_item_replay') - ${pageId}::text = '{}'::jsonb
                then request_profile - 'sync_item_replay'
                else request_profile #- ARRAY['sync_item_replay', ${pageId}]::text[]
              end`,
            })
            .where('id', '=', run.id)
            .where(sql<boolean>`(request_profile -> 'sync_item_replay' -> ${pageId}::text) = ${JSON.stringify(page)}::jsonb`)
            .execute()
        } catch (error) {
          console.warn('[IntegrationAccountService] Sync audit page could not be replayed', {
            syncRunId: run.id, error: redactSensitiveErrorMessage(error),
          })
        }
      }
    }
  }

  private async insertSyncItems(rows: SyncItemTable[]): Promise<void> {
    // Complete calendar reads can exceed the bind parameter limit of a VALUES tuple per row.
    await this.db
      .insertInto('sync_item')
      .columns(['id', 'sync_run_id', 'entity_type', 'source_object_id', 'action', 'error', 'created_at'])
      .expression(sql`
        select item.id, item.sync_run_id, item.entity_type,
          item.source_object_id, item.action, item.error, item.created_at
        from jsonb_to_recordset(${JSON.stringify(rows)}::jsonb) as item(
          id uuid, sync_run_id uuid, entity_type text, source_object_id text, action text, error jsonb, created_at timestamptz
        )
      `)
      .onConflict(conflict => conflict.column('id').doNothing())
      .modifyEnd(sql`/* sync_item_batch_v2 */`)
      .execute()
  }

  private async upsertOAuthSecret(
    accountId: string,
    args: {
      accessToken: string
      refreshToken?: string
      scopes?: string[]
      expiresAt?: Date
      metadata?: Record<string, any>
    },
    store: Kysely<any> = this.db as any
  ): Promise<void> {
    const payload: OAuthSecretPayload = {
      access_token: args.accessToken,
      ...(args.refreshToken ? { refresh_token: args.refreshToken } : {}),
      token_type: 'Bearer',
    }

    const encryptedPayload = await encryptionService.encrypt(JSON.stringify(payload))

    const existing = await store
      .selectFrom('integration_secret')
      .select(['id'])
      .where('integration_account_id', '=', accountId)
      .where('secret_kind', '=', 'oauth2')
      .orderBy('updated_at', 'desc')
      .executeTakeFirst()

    if (existing) {
      await store
        .updateTable('integration_secret')
        .set({
          auth_mechanism: 'oauth2',
          secret_ciphertext: encryptedPayload,
          scopes: args.scopes || null,
          expires_at: args.expiresAt || null,
          metadata: args.metadata || {},
          updated_at: new Date(),
        })
        .where('id', '=', existing.id)
        .execute()
      return
    }

    await store
      .insertInto('integration_secret')
      .values({
        id: randomUUID(),
        integration_account_id: accountId,
        secret_kind: 'oauth2',
        auth_mechanism: 'oauth2',
        secret_ciphertext: encryptedPayload,
        scopes: args.scopes || null,
        expires_at: args.expiresAt || null,
        metadata: args.metadata || {},
        created_at: new Date(),
        updated_at: new Date(),
      })
      .execute()
  }

  private async assessProviderCredentialHealth(
    accounts: IntegrationAccountRecord[]
  ): Promise<ProviderCredentialHealth | null> {
    if (accounts.length === 0) {
      return null
    }

    const account = accounts.find((entry) => entry.is_primary) || accounts[0]
    if (!account || (account.provider !== 'google' && account.provider !== 'microsoft')) {
      return null
    }

    const checkedAt = new Date().toISOString()
    if (accountNeedsOAuthReconnect(account)) {
      return { state: 'reconnect_required', action: 'reconnect', message: OAUTH_RECONNECT_MESSAGE, checkedAt }
    }
    const oauthSecret = await this.getLatestOAuthSecretRow(account.id)
    if (!oauthSecret) {
      return {
        state: 'reconnect_required',
        action: 'reconnect',
        message: 'OAuth secret is missing for this connected account. Reconnect this integration.',
        checkedAt,
      }
    }

    const parsed = await this.parseOAuthSecret(oauthSecret)
    if (!parsed.access_token) {
      return {
        state: 'reconnect_required',
        action: 'reconnect',
        message:
          'OAuth access token is missing for this connected account. Reconnect this integration.',
        checkedAt,
      }
    }

    const expiresAt = oauthSecret.expires_at ? new Date(oauthSecret.expires_at) : null
    const shouldRefresh =
      !expiresAt || Number.isNaN(expiresAt.getTime()) || expiresAt.getTime() <= Date.now() + 60_000

    if (!shouldRefresh) {
      return {
        state: 'healthy',
        action: null,
        message: null,
        checkedAt,
      }
    }

    if (!parsed.refresh_token) {
      return {
        state: 'reconnect_required',
        action: 'reconnect',
        message: `OAuth token expired for ${account.provider} and no refresh token is stored. Reconnect this integration.`,
        checkedAt,
      }
    }

    try {
      await this.getValidAccessToken(account)
      return {
        state: 'healthy',
        action: null,
        message: null,
        checkedAt,
      }
    } catch (error) {
      return this.classifyCredentialHealthFailure(error, checkedAt)
    }
  }

  private classifyCredentialHealthFailure(
    error: unknown,
    checkedAt: string
  ): ProviderCredentialHealth {
    // A provider can reject the application before evaluating the personal grant.
    const code = (error as { code?: unknown })?.code
    if (code === 'microsoft_oauth_client_secret_invalid' || code === 'google_oauth_client_secret_invalid') {
      return { state: 'attention_required', action: 'review_config', code, message: null, checkedAt }
    }
    const message = redactSensitiveErrorMessage(error)
    const normalized = message.toLowerCase()

    const reconnectRequired =
      error instanceof OAuthReconnectRequiredError ||
      normalized.includes('invalid_grant') ||
      normalized.includes('reconnect this integration') ||
      normalized.includes('no refresh token is stored') ||
      normalized.includes('refresh token') ||
      // "Failed to refresh access token: Token refresh failed with provider status 400" —
      // the provider rejected the stored grant outright; only a re-consent can cure that.
      // Measured 2026-08-10: this exact Microsoft failure classified as attention_required,
      // which renders no Reconnect action anywhere and strands the account.
      normalized.includes('token refresh failed') ||
      normalized.includes('failed to refresh access token') ||
      normalized.includes('revoked') ||
      normalized.includes('expired') ||
      normalized.includes('interaction_required') ||
      normalized.includes('consent_required') ||
      normalized.includes('unauthorized_client') ||
      normalized.includes('aadsts700082') ||
      normalized.includes('aadsts70000')

    if (reconnectRequired) {
      return {
        state: 'reconnect_required',
        action: 'reconnect',
        message,
        checkedAt,
      }
    }

    const reviewConfigRequired =
      normalized.includes('oauth client config is missing') ||
      normalized.includes('client secret') ||
      normalized.includes('client id') ||
      normalized.includes('redirect uri')

    return {
      state: 'attention_required',
      action: reviewConfigRequired ? 'review_config' : null,
      message,
      checkedAt,
    }
  }

  private async getLatestOAuthSecretRow(accountId: string, store: Kysely<any> = this.db as any): Promise<any | undefined> {
    return store
      .selectFrom('integration_secret')
      .selectAll()
      .where('integration_account_id', '=', accountId)
      .where('secret_kind', '=', 'oauth2')
      .orderBy('updated_at', 'desc')
      .executeTakeFirst()
  }

  private async upsertPasswordSecret(
    accountId: string,
    args: {
      secretKind?: 'password' | 'app_password'
      password: string
      authMechanism: string
      metadata: Record<string, any>
    },
    store: Kysely<any> = this.db as any
  ): Promise<void> {
    // A pre-CalDAV worker would send any ordinary password to Apple. A tagged
    // envelope is neither a general envelope nor a base64 or raw PGP message.
    const encrypted = (args.authMechanism === 'CalDAV-Basic-v1' ? davCredentialPrefix : '') +
      await encryptionService.encrypt(args.password)

    const existing = await store
      .selectFrom('integration_secret')
      .select(['id'])
      .where('integration_account_id', '=', accountId)
      .where('secret_kind', 'in', ['password', 'app_password'])
      .orderBy('updated_at', 'desc')
      .executeTakeFirst()

    if (existing) {
      await store
        .updateTable('integration_secret')
        .set({
          secret_kind: args.secretKind ?? 'password',
          auth_mechanism: args.authMechanism,
          secret_ciphertext: encrypted,
          metadata: args.metadata,
          updated_at: new Date(),
        })
        .where('id', '=', existing.id)
        .execute()
      return
    }

    await store
      .insertInto('integration_secret')
      .values({
        id: randomUUID(),
        integration_account_id: accountId,
        secret_kind: args.secretKind ?? 'password',
        auth_mechanism: args.authMechanism,
        secret_ciphertext: encrypted,
        metadata: args.metadata,
        scopes: null,
        expires_at: null,
        created_at: new Date(),
        updated_at: new Date(),
      })
      .execute()
  }

  private async parseOAuthSecret(secretRow: any): Promise<OAuthSecretPayload> {
    let decrypted = ''
    try {
      decrypted = await encryptionService.decrypt(secretRow.secret_ciphertext)
    } catch {
      return {
        access_token: '',
      }
    }

    try {
      const parsed = JSON.parse(decrypted) as OAuthSecretPayload
      if (parsed && parsed.access_token) {
        return parsed
      }
    } catch {
      // Legacy format fallback below.
    }

    const metadata = (secretRow.metadata || {}) as Record<string, any>
    const refreshTokenEncrypted =
      typeof metadata.refresh_token_encrypted === 'string'
        ? metadata.refresh_token_encrypted
        : undefined

    let refreshToken: string | undefined
    if (refreshTokenEncrypted) {
      try {
        refreshToken = await encryptionService.decrypt(refreshTokenEncrypted)
      } catch {
        refreshToken = undefined
      }
    }

    return {
      access_token: decrypted,
      ...(refreshToken ? { refresh_token: refreshToken } : {}),
      token_type: 'Bearer',
    }
  }

  private makeImapProviderAccountId(
    host: string,
    port: number,
    username: string,
    secure: boolean
  ): string {
    const canonical = `${host.trim().toLowerCase()}:${port}:${username.trim().toLowerCase()}:${secure ? 'tls' : 'plain'}`
    return `imap:${Buffer.from(canonical).toString('base64url')}`
  }
}

export const integrationAccountService = new IntegrationAccountService()
