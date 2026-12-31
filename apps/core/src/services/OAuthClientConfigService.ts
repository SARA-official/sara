import { oauthClientIdError } from '@sara/contracts'
import type { Kysely, Transaction } from 'kysely'
import { getDatabase } from '../config/database'
import {
  fingerprintSecret,
  writeSettingsMutationAudit,
  type SettingsMutationAuditInput,
} from '../settings/SettingsAuditService'
import { encryptionService } from './EncryptionService'

export type OAuthProvider = 'google' | 'microsoft' | 'pipedrive' | 'hubspot'
export type OAuthConfigSource = 'tenant' | 'none'

export type OAuthConfigRow = {
  id: string
  scope: 'platform' | 'tenant'
  tenant_id: string | null
  provider: OAuthProvider
  client_id: string
  client_secret_ciphertext: string
  redirect_uri: string
  oauth_tenant_id: string | null
  is_active: boolean
  version: number | string
  secret_fingerprint: string | null
  rotated_at: Date | string | null
  migration_disposition: string | null
  created_by: string | null
  updated_by: string | null
  created_at: Date | string
  updated_at: Date | string
}

export interface ResolvedOAuthClientConfig {
  id: string
  scope: 'tenant'
  source: 'tenant'
  tenant_id: string
  provider: OAuthProvider
  client_id: string
  client_secret: string
  redirect_uri: string
  oauth_tenant_id: string | null
  version: number
  fingerprint: string | null
  updated_at: Date
}

/** Only managers receive editable fields. No snapshot contains the secret. */
export interface OAuthClientConfigSnapshot {
  provider: OAuthProvider
  source: OAuthConfigSource
  configured: boolean
  tenant_id: string
  credential_id: string | null
  scope: 'tenant' | null
  version: number | null
  fingerprint: string | null
  rotated_at: string | null
  updated_at: string | null
  can_edit_tenant_override: boolean
  client_id?: string | null
  client_id_invalid?: boolean
  redirect_uri?: string
  oauth_tenant_id?: string | null
}

interface UpsertTenantOAuthConfigInput {
  client_id?: string
  client_secret?: string
  redirect_uri?: string
  oauth_tenant_id?: string | null
  is_active?: boolean
}

interface SecretCipher {
  encrypt(value: string): Promise<string>
  decrypt(value: string): Promise<string>
}

export interface OAuthCredentialAuditContext {
  actorId?: string | null
  actorKind?: 'user' | 'service' | 'platform_admin'
  requestId?: string | null
  reason?: string
  idempotencyKey?: string | null
}

export interface OAuthCredentialStore {
  findTenantCredential(tenantId: string, provider: OAuthProvider): Promise<OAuthConfigRow | null>
  findTenantCredentialById(
    tenantId: string,
    provider: OAuthProvider,
    credentialId: string
  ): Promise<OAuthConfigRow | null>
  saveTenantCredential(input: {
    existing: OAuthConfigRow | null
    tenantId: string
    provider: OAuthProvider
    clientId: string
    clientSecretCiphertext: string
    redirectUri: string
    oauthTenantId: string | null
    isActive: boolean
    version: number
    fingerprint: string
    rotatedAt: Date
    audit: OAuthCredentialAuditContext
    operation: SettingsMutationAuditInput['operation']
  }): Promise<OAuthConfigRow>
  deleteTenantCredential(input: {
    tenantId: string
    provider: OAuthProvider
    audit: OAuthCredentialAuditContext
  }): Promise<boolean>
}

function requireExplicitTenantId(tenantId: string): string {
  const normalized = tenantId?.trim()
  if (!normalized) {
    throw new Error('Explicit tenant is required for provider credential resolution')
  }
  return normalized
}

function asDate(value: Date | string | null): Date | null {
  if (!value) return null
  const parsed = value instanceof Date ? value : new Date(value)
  return Number.isNaN(parsed.getTime()) ? null : parsed
}

function versionOf(row: OAuthConfigRow): number {
  const version = Number(row.version)
  return Number.isSafeInteger(version) && version > 0 ? version : 1
}

function safeAuditState(row: OAuthConfigRow | null) {
  if (!row) return null
  return {
    provider: row.provider,
    scope: 'tenant',
    configured: row.is_active,
    version: versionOf(row),
    fingerprint: row.secret_fingerprint,
  }
}

export class KyselyOAuthCredentialStore implements OAuthCredentialStore {
  constructor(private readonly db: Kysely<any> = getDatabase() as Kysely<any>) {}

  async findTenantCredential(
    tenantId: string,
    provider: OAuthProvider
  ): Promise<OAuthConfigRow | null> {
    const row = await this.db
      .selectFrom('integration_oauth_client_config')
      .selectAll()
      .where('tenant_id', '=', tenantId)
      .where('scope', '=', 'tenant')
      .where('provider', '=', provider)
      .orderBy('updated_at', 'desc')
      .executeTakeFirst()
    return (row as OAuthConfigRow | undefined) ?? null
  }

  async findTenantCredentialById(
    tenantId: string,
    provider: OAuthProvider,
    credentialId: string
  ): Promise<OAuthConfigRow | null> {
    const row = await this.db
      .selectFrom('integration_oauth_client_config')
      .selectAll()
      .where('id', '=', credentialId)
      .where('tenant_id', '=', tenantId)
      .where('scope', '=', 'tenant')
      .where('provider', '=', provider)
      .where('is_active', '=', true)
      .executeTakeFirst()
    return (row as OAuthConfigRow | undefined) ?? null
  }

  async saveTenantCredential(input: {
    existing: OAuthConfigRow | null
    tenantId: string
    provider: OAuthProvider
    clientId: string
    clientSecretCiphertext: string
    redirectUri: string
    oauthTenantId: string | null
    isActive: boolean
    version: number
    fingerprint: string
    rotatedAt: Date
    audit: OAuthCredentialAuditContext
    operation: SettingsMutationAuditInput['operation']
  }): Promise<OAuthConfigRow> {
    return this.db.transaction().execute(async (trx) => {
      let saved: OAuthConfigRow | undefined

      if (input.existing) {
        saved = (await trx
          .updateTable('integration_oauth_client_config')
          .set({
            client_id: input.clientId,
            client_secret_ciphertext: input.clientSecretCiphertext,
            redirect_uri: input.redirectUri,
            oauth_tenant_id: input.oauthTenantId,
            is_active: input.isActive,
            version: input.version,
            secret_fingerprint: input.fingerprint,
            rotated_at: input.rotatedAt,
            migration_disposition: 'mapped_tenant',
            updated_by: input.audit.actorId ?? null,
            updated_at: new Date(),
          })
          .where('id', '=', input.existing.id)
          .where('tenant_id', '=', input.tenantId)
          .where('scope', '=', 'tenant')
          .where('provider', '=', input.provider)
          .where('version', '=', versionOf(input.existing))
          .returningAll()
          .executeTakeFirst()) as OAuthConfigRow | undefined

        if (!saved) {
          throw new Error('Provider credential changed concurrently; reload before rotating')
        }
      } else {
        saved = (await trx
          .insertInto('integration_oauth_client_config')
          .values({
            scope: 'tenant',
            tenant_id: input.tenantId,
            provider: input.provider,
            client_id: input.clientId,
            client_secret_ciphertext: input.clientSecretCiphertext,
            redirect_uri: input.redirectUri,
            oauth_tenant_id: input.oauthTenantId,
            is_active: input.isActive,
            version: input.version,
            secret_fingerprint: input.fingerprint,
            rotated_at: input.rotatedAt,
            migration_disposition: 'mapped_tenant',
            created_by: input.audit.actorId ?? null,
            updated_by: input.audit.actorId ?? null,
            created_at: new Date(),
            updated_at: new Date(),
          })
          .returningAll()
          .executeTakeFirstOrThrow()) as OAuthConfigRow
      }

      await this.writeAudit(trx, {
        tenantId: input.tenantId,
        actorUserId: input.audit.actorId,
        actorKind: input.audit.actorKind,
        capability: 'workspace.integration_credentials.manage',
        settingKey: `integration.provider_credential.${input.provider}`,
        operation: input.operation,
        beforeValue: safeAuditState(input.existing),
        afterValue: safeAuditState(saved),
        secretFingerprint: saved.secret_fingerprint,
        reason: input.audit.reason ?? 'tenant_provider_credential_change',
        requestId: input.audit.requestId,
        idempotencyKey: input.audit.idempotencyKey,
        revision: versionOf(saved),
      })

      return saved
    })
  }

  async deleteTenantCredential(input: {
    tenantId: string
    provider: OAuthProvider
    audit: OAuthCredentialAuditContext
  }): Promise<boolean> {
    return this.db.transaction().execute(async (trx) => {
      const existing = (await trx
        .selectFrom('integration_oauth_client_config')
        .selectAll()
        .where('tenant_id', '=', input.tenantId)
        .where('scope', '=', 'tenant')
        .where('provider', '=', input.provider)
        .executeTakeFirst()) as OAuthConfigRow | undefined

      if (!existing) return false

      const deactivated = (await trx
        .updateTable('integration_oauth_client_config')
        .set({
          is_active: false,
          version: versionOf(existing) + 1,
          migration_disposition: 'superseded',
          updated_by: input.audit.actorId ?? null,
          updated_at: new Date(),
        })
        .where('id', '=', existing.id)
        .where('tenant_id', '=', input.tenantId)
        .where('scope', '=', 'tenant')
        .where('provider', '=', input.provider)
        .where('version', '=', versionOf(existing))
        .returningAll()
        .executeTakeFirst()) as OAuthConfigRow | undefined

      if (!deactivated) {
        throw new Error('Provider credential changed concurrently; reload before deactivating')
      }

      await this.writeAudit(trx, {
        tenantId: input.tenantId,
        actorUserId: input.audit.actorId,
        actorKind: input.audit.actorKind,
        capability: 'workspace.integration_credentials.manage',
        settingKey: `integration.provider_credential.${input.provider}`,
        operation: 'delete',
        beforeValue: safeAuditState(existing),
        afterValue: {
          provider: input.provider,
          scope: 'tenant',
          configured: false,
          version: versionOf(deactivated),
        },
        secretFingerprint: deactivated.secret_fingerprint,
        reason: input.audit.reason ?? 'tenant_provider_credential_delete',
        requestId: input.audit.requestId,
        idempotencyKey: input.audit.idempotencyKey,
        revision: versionOf(deactivated),
      })
      return true
    })
  }

  private writeAudit(trx: Transaction<any>, audit: SettingsMutationAuditInput): Promise<void> {
    return writeSettingsMutationAudit(trx, audit)
  }
}

export class OAuthClientConfigService {
  constructor(
    private readonly store: OAuthCredentialStore = new KyselyOAuthCredentialStore(),
    private readonly cipher: SecretCipher = encryptionService
  ) {}

  async getEffectiveConfig(
    tenantId: string,
    provider: OAuthProvider
  ): Promise<ResolvedOAuthClientConfig | null> {
    const explicitTenantId = requireExplicitTenantId(tenantId)
    const row = await this.store.findTenantCredential(explicitTenantId, provider)
    return row?.is_active ? this.toResolvedConfig(row, explicitTenantId) : null
  }

  async getEffectiveConfigById(
    tenantId: string,
    provider: OAuthProvider,
    credentialId: string
  ): Promise<ResolvedOAuthClientConfig | null> {
    const explicitTenantId = requireExplicitTenantId(tenantId)
    const normalizedCredentialId = credentialId?.trim()
    if (!normalizedCredentialId) return null
    const row = await this.store.findTenantCredentialById(
      explicitTenantId,
      provider,
      normalizedCredentialId
    )
    return row ? this.toResolvedConfig(row, explicitTenantId) : null
  }

  async resolveForAccount(input: {
    tenantId: string
    provider: OAuthProvider
    oauthClientConfigId?: string | null
  }): Promise<ResolvedOAuthClientConfig | null> {
    const explicitTenantId = requireExplicitTenantId(input.tenantId)
    if (!input.oauthClientConfigId) return null
    return this.getEffectiveConfigById(explicitTenantId, input.provider, input.oauthClientConfigId)
  }

  async getSnapshot(
    tenantId: string,
    provider: OAuthProvider,
    canEdit = false
  ): Promise<OAuthClientConfigSnapshot> {
    const explicitTenantId = requireExplicitTenantId(tenantId)
    const row = await this.store.findTenantCredential(explicitTenantId, provider)
    if (row && (row.scope !== 'tenant' || row.tenant_id !== explicitTenantId || row.provider !== provider)) {
      throw new Error('Tenant provider credential scope mismatch')
    }
    const invalidId = Boolean(row && oauthClientIdError(provider, row.client_id))
    return {
      provider,
      source: row?.is_active ? 'tenant' : 'none',
      configured: Boolean(row?.is_active),
      tenant_id: explicitTenantId,
      credential_id: row?.id ?? null,
      scope: row?.is_active ? 'tenant' : null,
      version: row ? versionOf(row) : null,
      fingerprint: row?.secret_fingerprint ?? null,
      rotated_at: asDate(row?.rotated_at ?? null)?.toISOString() ?? null,
      updated_at: asDate(row?.updated_at ?? null)?.toISOString() ?? null,
      can_edit_tenant_override: canEdit,
      ...(canEdit && row?.is_active ? {
        // A malformed legacy ID may actually be a secret pasted into the wrong input.
        client_id: invalidId ? null : row.client_id,
        client_id_invalid: invalidId,
        redirect_uri: row.redirect_uri,
        oauth_tenant_id: row.oauth_tenant_id,
      } : {}),
    }
  }

  async upsertTenantOverride(input: {
    tenantId: string
    provider: OAuthProvider
    actorId?: string | null
    actorKind?: 'user' | 'service' | 'platform_admin'
    requestId?: string | null
    reason?: string
    idempotencyKey?: string | null
    canEdit?: boolean
    payload: UpsertTenantOAuthConfigInput
  }): Promise<OAuthClientConfigSnapshot> {
    const tenantId = requireExplicitTenantId(input.tenantId)
    const existing = await this.store.findTenantCredential(tenantId, input.provider)
    const clientId = input.payload.client_id?.trim() ?? existing?.client_id ?? ''
    const idError = oauthClientIdError(input.provider, clientId)
    if (idError) throw new Error(idError)
    if (!clientId) throw new Error('client_id is required')

    // Blank redirect and secret fields retain their stored values on an update.
    const providedRedirectUri = input.payload.redirect_uri?.trim() || ''
    const redirectUri = providedRedirectUri || existing?.redirect_uri?.trim() || ''
    if (!redirectUri) throw new Error('redirect_uri is required for a new tenant credential')
    const nextSecret = input.payload.client_secret?.trim() || null
    const secretChanged = Boolean(nextSecret)
    const ciphertext = nextSecret
      ? await this.cipher.encrypt(nextSecret)
      : existing?.client_secret_ciphertext

    if (!ciphertext) throw new Error('client_secret is required for a new tenant credential')

    // The version is a credential/config revision pinned into OAuth state.
    // Increment it for every mutation, including client ID, redirect, tenant,
    // activation, and secret changes.
    const version = existing ? versionOf(existing) + 1 : 1
    const rotatedAt =
      secretChanged || !existing ? new Date() : (asDate(existing.rotated_at) ?? new Date())
    const fingerprint =
      secretChanged || !existing
        ? fingerprintSecret(ciphertext)
        : (existing.secret_fingerprint ?? fingerprintSecret(ciphertext))

    await this.store.saveTenantCredential({
      existing,
      tenantId,
      provider: input.provider,
      clientId,
      clientSecretCiphertext: ciphertext,
      redirectUri,
      oauthTenantId: input.payload.oauth_tenant_id === undefined
        ? existing?.oauth_tenant_id ?? null
        : input.payload.oauth_tenant_id?.trim() || null,
      isActive: input.payload.is_active ?? true,
      version,
      fingerprint,
      rotatedAt,
      audit: {
        actorId: input.actorId,
        actorKind: input.actorKind,
        requestId: input.requestId,
        reason: input.reason,
        idempotencyKey: input.idempotencyKey,
      },
      operation: !existing ? 'create' : secretChanged ? 'rotate' : 'update',
    })

    return this.getSnapshot(tenantId, input.provider, input.canEdit)
  }

  async deleteTenantOverride(
    tenantId: string,
    provider: OAuthProvider,
    audit: OAuthCredentialAuditContext = {}
  ): Promise<void> {
    await this.store.deleteTenantCredential({
      tenantId: requireExplicitTenantId(tenantId),
      provider,
      audit,
    })
  }

  private async toResolvedConfig(
    row: OAuthConfigRow,
    expectedTenantId: string
  ): Promise<ResolvedOAuthClientConfig> {
    if (row.scope !== 'tenant' || row.tenant_id !== expectedTenantId || row.is_active !== true) {
      throw new Error('Tenant provider credential scope mismatch')
    }

    let clientSecret: string
    try {
      clientSecret = await this.cipher.decrypt(row.client_secret_ciphertext)
    } catch {
      throw new Error('Tenant provider credential is unavailable; rotate the credential')
    }
    if (!clientSecret.trim()) {
      throw new Error('Tenant provider credential is unavailable; rotate the credential')
    }

    return {
      id: row.id,
      scope: 'tenant',
      source: 'tenant',
      tenant_id: expectedTenantId,
      provider: row.provider,
      client_id: row.client_id,
      client_secret: clientSecret,
      redirect_uri: row.redirect_uri,
      oauth_tenant_id: row.oauth_tenant_id,
      version: versionOf(row),
      fingerprint: row.secret_fingerprint,
      updated_at: asDate(row.updated_at) ?? new Date(0),
    }
  }
}

export const oauthClientConfigService = new OAuthClientConfigService()
