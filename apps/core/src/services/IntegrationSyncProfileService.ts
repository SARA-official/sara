import { sql } from 'kysely'
import { getDatabase } from '../config/database'

export type SyncProfileProvider = 'google' | 'microsoft' | 'imap' | 'caldav'
export type SyncProduct = 'calendar' | 'contacts' | 'email'
export type SyncAccountScope = 'primary' | 'all'
export type SyncTrigger = 'initial_connect' | 'manual' | 'heartbeat' | 'reconnect_resume'
export type TimeRangeMode = 'months' | 'all' | 'future'
export type ContactsLimitMode = 'number' | 'all'

/** Shared Google/Microsoft calendar horizon (decided 2026-10-30); not a separate setting. */
export const CALENDAR_SYNC_FORWARD_MONTHS = 24

export interface CalendarSyncPreferences {
  range_mode: TimeRangeMode
  months_back: number | null
}

export interface ContactsSyncPreferences {
  limit_mode: ContactsLimitMode
  limit: number | null
  /** Set when a user explicitly saved a numeric limit; absent for the legacy column default. */
  limit_source?: 'user'
}

/**
 * The legacy column default was `{"limit_mode":"number","limit":500}`, written for every profile
 * whether or not anyone chose it, and it silently capped every contacts import at 500. A stored
 * numeric limit is honoured only when a user explicitly chose it (`limit_source: 'user'`) or when
 * it differs from that legacy default; otherwise contacts import everything.
 */
export const LEGACY_DEFAULT_CONTACTS_LIMIT = 500

export interface EmailSyncPreferences {
  range_mode: TimeRangeMode
  months_back: number | null
  max_results: number | null
  folder_mode?: 'default' | 'selected' | 'all'
  selected_folder_source_ids?: string[]
  include_sent?: boolean
  include_excluded_folder_roles?: Array<'trash' | 'junk' | 'drafts'>
  resume_mode?: 'continue' | 'restart'
  download_attachments?: boolean
  max_attachment_bytes?: number | null
  thread_refresh?: 'inline' | 'defer'
}

export interface IntegrationSyncProfile {
  id: string | null
  tenant_id: string
  user_id: string
  provider: SyncProfileProvider
  default_account_scope: SyncAccountScope
  initial_sync_products: SyncProduct[]
  periodic_sync_products: SyncProduct[]
  calendar_preferences: CalendarSyncPreferences
  contacts_preferences: ContactsSyncPreferences
  email_preferences: EmailSyncPreferences
  created_at?: string | null
  updated_at?: string | null
}

export interface IntegrationConnectIntentPayload {
  profile: IntegrationSyncProfile
}

export interface IntegrationConnectIntentRecord {
  id: string
  tenant_id: string
  user_id: string
  provider: SyncProfileProvider
  redirect_url: string | null
  payload: IntegrationConnectIntentPayload
  status: 'pending' | 'consumed' | 'expired' | 'cancelled'
  expires_at: string
  consumed_at: string | null
  created_at: string
  updated_at: string
}

/** Server-only bindings for the generic connector OAuth callback. */
export interface ConnectorConnectIntentPayload {
  connectionId: string
  expectedConfigRevision: number
  oauthClientConfigId: string
  oauthClientConfigVersion: number
}

export interface ConnectorConnectIntentRecord {
  id: string
  tenant_id: string
  user_id: string
  connector_key: string
  redirect_url: string | null
  payload: ConnectorConnectIntentPayload
  status: 'pending' | 'consumed' | 'expired' | 'cancelled'
  expires_at: string
  consumed_at: string | null
}

function asRecord(value: unknown): Record<string, any> {
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    return value as Record<string, any>
  }
  return {}
}

function normalizeProducts(value: unknown, fallback: SyncProduct[]): SyncProduct[] {
  if (!Array.isArray(value)) return [...fallback]
  const normalized = value
    .map((item) =>
      String(item || '')
        .trim()
        .toLowerCase()
    )
    .filter(
      (item): item is SyncProduct => item === 'calendar' || item === 'contacts' || item === 'email'
    )
  return normalized.length > 0 ? Array.from(new Set(normalized)) : [...fallback]
}

function clampMonthsBack(value: unknown, fallback: number): number | null {
  if (value == null || value === '') return fallback
  const parsed = Number(value)
  if (!Number.isFinite(parsed)) return fallback
  return Math.max(1, Math.min(120, Math.floor(parsed)))
}

function clampLimit(value: unknown, fallback: number): number | null {
  if (value == null || value === '') return fallback
  const parsed = Number(value)
  if (!Number.isFinite(parsed)) return fallback
  return Math.max(1, Math.min(100000, Math.floor(parsed)))
}

function clampMaxResults(value: unknown, fallback: number): number | null {
  if (value == null || value === '') return fallback
  const parsed = Number(value)
  if (!Number.isFinite(parsed)) return fallback
  return Math.max(1, Math.min(100000, Math.floor(parsed)))
}

function clampAttachmentBytes(value: unknown, fallback: number): number | null {
  if (value == null || value === '') return fallback
  const parsed = Number(value)
  if (!Number.isFinite(parsed)) return fallback
  return Math.max(1, Math.min(100 * 1024 * 1024, Math.floor(parsed)))
}

function normalizeCalendarPreferences(value: unknown): CalendarSyncPreferences {
  const raw = asRecord(value)
  const rangeMode =
    raw.range_mode === 'all' || raw.range_mode === 'future' ? raw.range_mode : 'months'
  return {
    range_mode: rangeMode,
    months_back: rangeMode === 'months' ? clampMonthsBack(raw.months_back, 6) : null,
  }
}

export function normalizeContactsPreferences(value: unknown): ContactsSyncPreferences {
  const raw = asRecord(value)
  if (raw.limit_mode !== 'number') {
    return { limit_mode: 'all', limit: null }
  }
  const limit =
    clampLimit(raw.limit, LEGACY_DEFAULT_CONTACTS_LIMIT) ?? LEGACY_DEFAULT_CONTACTS_LIMIT
  const explicit = raw.limit_source === 'user'
  if (!explicit && limit === LEGACY_DEFAULT_CONTACTS_LIMIT) {
    return { limit_mode: 'all', limit: null }
  }
  return explicit
    ? { limit_mode: 'number', limit, limit_source: 'user' }
    : { limit_mode: 'number', limit }
}

function normalizeEmailPreferences(value: unknown): EmailSyncPreferences {
  const raw = asRecord(value)
  const rangeMode =
    raw.range_mode === 'all' || raw.range_mode === 'future' ? raw.range_mode : 'months'
  const folderMode =
    raw.folder_mode === 'selected' || raw.folder_mode === 'all' ? raw.folder_mode : 'default'
  const selectedFolderSourceIds = Array.isArray(raw.selected_folder_source_ids)
    ? raw.selected_folder_source_ids.map((item) => String(item || '').trim()).filter(Boolean)
    : []
  const includeExcludedFolderRoles = Array.isArray(raw.include_excluded_folder_roles)
    ? raw.include_excluded_folder_roles
        .map((item) =>
          String(item || '')
            .trim()
            .toLowerCase()
        )
        .filter(
          (item): item is 'trash' | 'junk' | 'drafts' =>
            item === 'trash' || item === 'junk' || item === 'drafts'
        )
    : []
  return {
    range_mode: rangeMode,
    months_back: rangeMode === 'months' ? clampMonthsBack(raw.months_back, 6) : null,
    max_results: clampMaxResults(raw.max_results, 20000),
    folder_mode: folderMode,
    selected_folder_source_ids: Array.from(new Set(selectedFolderSourceIds)),
    include_sent: raw.include_sent === false ? false : true,
    include_excluded_folder_roles: Array.from(new Set(includeExcludedFolderRoles)),
    resume_mode: raw.resume_mode === 'restart' ? 'restart' : 'continue',
    download_attachments: raw.download_attachments !== false,
    max_attachment_bytes: clampAttachmentBytes(raw.max_attachment_bytes, 25 * 1024 * 1024),
    thread_refresh: raw.thread_refresh === 'defer' ? 'defer' : 'inline',
  }
}

function normalizeAccountScope(value: unknown): SyncAccountScope {
  return value === 'all' ? 'all' : 'primary'
}

function defaultProducts(provider: SyncProfileProvider): {
  initial: SyncProduct[]
  periodic: SyncProduct[]
} {
  if (provider === 'imap') {
    return {
      initial: [],
      periodic: [],
    }
  }

  // A CalDAV account syncs only the products enabled on it.
  if (provider === 'caldav') {
    return { initial: ['calendar', 'contacts'], periodic: ['calendar', 'contacts'] }
  }

  return {
    initial: ['calendar'],
    periodic: ['calendar'],
  }
}

function normalizeProfile(
  provider: SyncProfileProvider,
  tenantId: string,
  userId: string,
  value?: Partial<IntegrationSyncProfile> | null
): IntegrationSyncProfile {
  const defaults = defaultProducts(provider)
  return {
    id: value?.id ?? null,
    tenant_id: tenantId,
    user_id: userId,
    provider,
    default_account_scope: normalizeAccountScope(value?.default_account_scope),
    initial_sync_products: normalizeProducts(value?.initial_sync_products, defaults.initial),
    periodic_sync_products: normalizeProducts(value?.periodic_sync_products, defaults.periodic),
    calendar_preferences: normalizeCalendarPreferences(value?.calendar_preferences),
    contacts_preferences: normalizeContactsPreferences(value?.contacts_preferences),
    email_preferences: normalizeEmailPreferences(value?.email_preferences),
    created_at: value?.created_at ?? null,
    updated_at: value?.updated_at ?? null,
  }
}

function jsonb(value: unknown) {
  return sql`CAST(${JSON.stringify(value)} AS jsonb)`
}

export class IntegrationSyncProfileService {
  private db = getDatabase()

  buildDefaultProfile(
    tenantId: string,
    userId: string,
    provider: SyncProfileProvider
  ): IntegrationSyncProfile {
    return normalizeProfile(provider, tenantId, userId)
  }

  async getProfile(
    tenantId: string,
    userId: string,
    provider: SyncProfileProvider
  ): Promise<IntegrationSyncProfile> {
    const row = await this.db
      .selectFrom('integration_sync_profile')
      .selectAll()
      .where('tenant_id', '=', tenantId)
      .where('user_id', '=', userId)
      .where('provider', '=', provider)
      .executeTakeFirst()

    if (!row) {
      return this.buildDefaultProfile(tenantId, userId, provider)
    }

    return normalizeProfile(provider, tenantId, userId, {
      id: row.id,
      tenant_id: row.tenant_id,
      user_id: row.user_id,
      provider: row.provider as SyncProfileProvider,
      default_account_scope: row.default_account_scope as SyncAccountScope,
      initial_sync_products: row.initial_sync_products as SyncProduct[],
      periodic_sync_products: row.periodic_sync_products as SyncProduct[],
      calendar_preferences: row.calendar_preferences as CalendarSyncPreferences,
      contacts_preferences: row.contacts_preferences as ContactsSyncPreferences,
      email_preferences: row.email_preferences as EmailSyncPreferences,
      created_at:
        row.created_at instanceof Date ? row.created_at.toISOString() : String(row.created_at),
      updated_at:
        row.updated_at instanceof Date ? row.updated_at.toISOString() : String(row.updated_at),
    })
  }

  async upsertProfile(
    tenantId: string,
    userId: string,
    provider: SyncProfileProvider,
    patch: Partial<IntegrationSyncProfile>
  ): Promise<IntegrationSyncProfile> {
    const current = await this.getProfile(tenantId, userId, provider)
    const normalized = normalizeProfile(provider, tenantId, userId, {
      ...current,
      ...patch,
      calendar_preferences: patch.calendar_preferences
        ? { ...current.calendar_preferences, ...patch.calendar_preferences }
        : current.calendar_preferences,
      contacts_preferences: patch.contacts_preferences
        ? {
            ...current.contacts_preferences,
            ...patch.contacts_preferences,
            // A numeric limit arriving through a save is a user's explicit choice.
            ...(patch.contacts_preferences.limit_mode === 'number'
              ? { limit_source: 'user' as const }
              : patch.contacts_preferences.limit_mode === 'all'
                ? { limit_source: undefined }
                : {}),
          }
        : current.contacts_preferences,
      email_preferences: patch.email_preferences
        ? { ...current.email_preferences, ...patch.email_preferences }
        : current.email_preferences,
    })

    const row = await this.db
      .insertInto('integration_sync_profile')
      .values({
        tenant_id: tenantId,
        user_id: userId,
        provider,
        default_account_scope: normalized.default_account_scope,
        initial_sync_products: jsonb(normalized.initial_sync_products) as any,
        periodic_sync_products: jsonb(normalized.periodic_sync_products) as any,
        calendar_preferences: jsonb(normalized.calendar_preferences) as any,
        contacts_preferences: jsonb(normalized.contacts_preferences) as any,
        email_preferences: jsonb(normalized.email_preferences) as any,
      })
      .onConflict((oc) =>
        oc.columns(['tenant_id', 'user_id', 'provider']).doUpdateSet({
          default_account_scope: normalized.default_account_scope,
          initial_sync_products: jsonb(normalized.initial_sync_products) as any,
          periodic_sync_products: jsonb(normalized.periodic_sync_products) as any,
          calendar_preferences: jsonb(normalized.calendar_preferences) as any,
          contacts_preferences: jsonb(normalized.contacts_preferences) as any,
          email_preferences: jsonb(normalized.email_preferences) as any,
          updated_at: new Date(),
        })
      )
      .returningAll()
      .executeTakeFirstOrThrow()

    return normalizeProfile(provider, tenantId, userId, {
      id: row.id,
      default_account_scope: row.default_account_scope as SyncAccountScope,
      initial_sync_products: row.initial_sync_products as SyncProduct[],
      periodic_sync_products: row.periodic_sync_products as SyncProduct[],
      calendar_preferences: row.calendar_preferences as CalendarSyncPreferences,
      contacts_preferences: row.contacts_preferences as ContactsSyncPreferences,
      email_preferences: row.email_preferences as EmailSyncPreferences,
      created_at:
        row.created_at instanceof Date ? row.created_at.toISOString() : String(row.created_at),
      updated_at:
        row.updated_at instanceof Date ? row.updated_at.toISOString() : String(row.updated_at),
    })
  }

  async createConnectIntent(input: {
    tenantId: string
    userId: string
    provider: SyncProfileProvider
    redirectUrl?: string | null
    payload: IntegrationConnectIntentPayload
    ttlMinutes?: number
  }): Promise<IntegrationConnectIntentRecord> {
    const expiresAt = new Date(Date.now() + Math.max(1, input.ttlMinutes ?? 15) * 60_000)
    await this.db
      .updateTable('integration_connect_intent')
      .set({
        status: 'cancelled',
        updated_at: new Date(),
      })
      .where('tenant_id', '=', input.tenantId)
      .where('user_id', '=', input.userId)
      .where('provider', '=', input.provider)
      .where('status', '=', 'pending')
      .execute()

    const row = await this.db
      .insertInto('integration_connect_intent')
      .values({
        tenant_id: input.tenantId,
        user_id: input.userId,
        provider: input.provider,
        redirect_url: input.redirectUrl || null,
        payload: jsonb(input.payload) as any,
        status: 'pending',
        expires_at: expiresAt,
      })
      .returningAll()
      .executeTakeFirstOrThrow()

    return {
      id: row.id,
      tenant_id: row.tenant_id,
      user_id: row.user_id,
      provider: row.provider as SyncProfileProvider,
      redirect_url: row.redirect_url || null,
      payload: (row.payload || {}) as IntegrationConnectIntentPayload,
      status: row.status as IntegrationConnectIntentRecord['status'],
      expires_at:
        row.expires_at instanceof Date ? row.expires_at.toISOString() : String(row.expires_at),
      consumed_at:
        row.consumed_at instanceof Date
          ? row.consumed_at.toISOString()
          : row.consumed_at
            ? String(row.consumed_at)
            : null,
      created_at:
        row.created_at instanceof Date ? row.created_at.toISOString() : String(row.created_at),
      updated_at:
        row.updated_at instanceof Date ? row.updated_at.toISOString() : String(row.updated_at),
    }
  }

  // Keep the outcome on the already consumed attempt, including first connections
  // where no account exists yet. Never store provider text or credentials here.
  async recordRejectedAppSecret(intent: IntegrationConnectIntentRecord, error: unknown): Promise<never> {
    if ((error as { code?: string } | null)?.code === intent.provider + '_oauth_client_secret_invalid') {
      await this.db.updateTable('integration_connect_intent')
        .set({ payload: sql`payload || '{"app_secret_rejected":true}'::jsonb` })
        .where('id', '=', intent.id)
        .where('tenant_id', '=', intent.tenant_id)
        .where('user_id', '=', intent.user_id)
        .where('provider', '=', intent.provider)
        .where('status', '=', 'consumed')
        .execute()
    }
    throw error
  }

  // Only the provider is shared across the workspace. The attempt was created
  // after loading this secret. A new secret makes all older attempts irrelevant.
  async rejectedAppSecrets(tenantId: string): Promise<string[]> {
    const { rows } = await sql<{ provider: string }>`
      select config.provider from integration_oauth_client_config config
      where config.tenant_id = ${tenantId} and config.scope = 'tenant' and config.is_active
        and exists (
          select 1 from integration_connect_intent intent
          where intent.tenant_id = config.tenant_id and intent.provider::text = config.provider
            and intent.status = 'consumed' and intent.created_at >= config.rotated_at
            and intent.payload->'app_secret_rejected' = 'true'::jsonb
        )
    `.execute(this.db)
    return rows.map(({ provider }) => provider)
  }

  async consumeConnectIntent(input: {
    tenantId: string
    userId: string
    provider: SyncProfileProvider
    intentId: string
  }): Promise<IntegrationConnectIntentRecord | null> {
    const now = new Date()
    const row = await this.db
      .selectFrom('integration_connect_intent')
      .selectAll()
      .where('id', '=', input.intentId)
      .where('tenant_id', '=', input.tenantId)
      .where('user_id', '=', input.userId)
      .where('provider', '=', input.provider)
      .executeTakeFirst()

    if (!row) return null

    const expiresAt =
      row.expires_at instanceof Date ? row.expires_at : new Date(String(row.expires_at))
    if (
      row.status !== 'pending' ||
      Number.isNaN(expiresAt.getTime()) ||
      expiresAt.getTime() < now.getTime()
    ) {
      if (row.status === 'pending') {
        await this.db
          .updateTable('integration_connect_intent')
          .set({
            status: 'expired',
            updated_at: now,
          })
          .where('id', '=', row.id)
          .execute()
      }
      return null
    }

    const consumed = await this.db
      .updateTable('integration_connect_intent')
      .set({
        status: 'consumed',
        consumed_at: now,
        updated_at: now,
      })
      .where('id', '=', row.id)
      .where('status', '=', 'pending')
      .returningAll()
      .executeTakeFirst()

    if (!consumed) return null

    return {
      id: consumed.id,
      tenant_id: consumed.tenant_id,
      user_id: consumed.user_id,
      provider: consumed.provider as SyncProfileProvider,
      redirect_url: consumed.redirect_url || null,
      payload: (consumed.payload || {}) as IntegrationConnectIntentPayload,
      status: consumed.status as IntegrationConnectIntentRecord['status'],
      expires_at:
        consumed.expires_at instanceof Date
          ? consumed.expires_at.toISOString()
          : String(consumed.expires_at),
      consumed_at:
        consumed.consumed_at instanceof Date
          ? consumed.consumed_at.toISOString()
          : consumed.consumed_at
            ? String(consumed.consumed_at)
            : null,
      created_at:
        consumed.created_at instanceof Date
          ? consumed.created_at.toISOString()
          : String(consumed.created_at),
      updated_at:
        consumed.updated_at instanceof Date
          ? consumed.updated_at.toISOString()
          : String(consumed.updated_at),
    }
  }

  async createConnectorConnectIntent(input: {
    tenantId: string
    userId: string
    connectorKey: string
    redirectUrl?: string | null
    payload: ConnectorConnectIntentPayload
    ttlMinutes?: number
  }): Promise<ConnectorConnectIntentRecord> {
    if (
      !input.payload.connectionId ||
      !input.payload.oauthClientConfigId ||
      !Number.isSafeInteger(input.payload.expectedConfigRevision) ||
      input.payload.expectedConfigRevision < 1 ||
      !Number.isSafeInteger(input.payload.oauthClientConfigVersion) ||
      input.payload.oauthClientConfigVersion < 1
    ) {
      throw new Error('Connector OAuth intent binding is invalid.')
    }
    const now = new Date()
    const expiresAt = new Date(now.getTime() + Math.max(1, input.ttlMinutes ?? 15) * 60_000)
    const row = await (this.db as any).transaction().execute(async (trx: any) => {
      await trx
        .updateTable('integration_connect_intent')
        .set({ status: 'cancelled', updated_at: now })
        .where('tenant_id', '=', input.tenantId)
        .where('user_id', '=', input.userId)
        .where('provider', 'is', null)
        .where('connector_key', '=', input.connectorKey)
        .where('status', '=', 'pending')
        .execute()

      return trx
        .insertInto('integration_connect_intent')
        .values({
          tenant_id: input.tenantId,
          user_id: input.userId,
          provider: null,
          connector_key: input.connectorKey,
          redirect_url: input.redirectUrl || null,
          payload: jsonb(input.payload) as any,
          status: 'pending',
          expires_at: expiresAt,
        })
        .returningAll()
        .executeTakeFirstOrThrow()
    })

    return {
      id: row.id,
      tenant_id: row.tenant_id,
      user_id: row.user_id,
      connector_key: row.connector_key,
      redirect_url: row.redirect_url || null,
      payload: (row.payload || {}) as ConnectorConnectIntentPayload,
      status: row.status as ConnectorConnectIntentRecord['status'],
      expires_at: row.expires_at instanceof Date ? row.expires_at.toISOString() : String(row.expires_at),
      consumed_at: row.consumed_at instanceof Date
        ? row.consumed_at.toISOString()
        : row.consumed_at ? String(row.consumed_at) : null,
    }
  }

  async consumeConnectorConnectIntent(input: {
    tenantId: string
    userId: string
    connectorKey: string
    intentId: string
  }): Promise<ConnectorConnectIntentRecord | null> {
    const now = new Date()
    const row = await (this.db as any).transaction().execute(async (trx: any) => {
      const pending = await trx
        .selectFrom('integration_connect_intent')
        .selectAll()
        .where('id', '=', input.intentId)
        .where('tenant_id', '=', input.tenantId)
        .where('user_id', '=', input.userId)
        .where('provider', 'is', null)
        .where('connector_key', '=', input.connectorKey)
        .forUpdate()
        .executeTakeFirst()
      if (!pending) return null

      const expiresAt = pending.expires_at instanceof Date
        ? pending.expires_at
        : new Date(String(pending.expires_at))
      if (pending.status !== 'pending' || Number.isNaN(expiresAt.getTime()) || expiresAt <= now) {
        if (pending.status === 'pending') {
          await trx
            .updateTable('integration_connect_intent')
            .set({ status: 'expired', updated_at: now })
            .where('id', '=', pending.id)
            .where('status', '=', 'pending')
            .execute()
        }
        return null
      }

      return trx
        .updateTable('integration_connect_intent')
        .set({ status: 'consumed', consumed_at: now, updated_at: now })
        .where('id', '=', pending.id)
        .where('tenant_id', '=', input.tenantId)
        .where('user_id', '=', input.userId)
        .where('provider', 'is', null)
        .where('connector_key', '=', input.connectorKey)
        .where('status', '=', 'pending')
        .returningAll()
        .executeTakeFirst()
    })
    if (!row) return null

    return {
      id: row.id,
      tenant_id: row.tenant_id,
      user_id: row.user_id,
      connector_key: row.connector_key,
      redirect_url: row.redirect_url || null,
      payload: (row.payload || {}) as ConnectorConnectIntentPayload,
      status: row.status as ConnectorConnectIntentRecord['status'],
      expires_at: row.expires_at instanceof Date ? row.expires_at.toISOString() : String(row.expires_at),
      consumed_at: row.consumed_at instanceof Date
        ? row.consumed_at.toISOString()
        : row.consumed_at ? String(row.consumed_at) : null,
    }
  }
}

export const integrationSyncProfileService = new IntegrationSyncProfileService()
