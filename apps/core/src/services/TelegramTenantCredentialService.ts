import { createHash, timingSafeEqual } from 'node:crypto'
import type { Kysely } from 'kysely'
import { sql } from 'kysely'
import { getDatabase } from '../config/database'
import { fingerprintSecret, writeSettingsMutationAudit } from '../settings/SettingsAuditService'
import { encryptionService } from './EncryptionService'

export interface TelegramSecurityPolicy {
  private_chat_only: boolean
  allowed_usernames: string[]
  allowed_user_ids: string[]
  allowed_chat_ids: string[]
  allowed_phone_numbers: string[]
  deny_message: string
}

export interface TelegramTenantBinding {
  telegram_chat_id: string
  telegram_user_id?: string | null
  user_id: string
}

interface TelegramCredentialPayload {
  bot_token: string
  webhook_secret: string
}

interface TelegramCredentialRow {
  id: string
  tenant_id: string
  secret_ciphertext: string
  secret_fingerprint: string
  webhook_lookup_hash: string
  version: number | string
  is_active: boolean
  rotated_at: Date | string
  created_at: Date | string
  updated_at: Date | string
}

interface TelegramPolicyRow {
  tenant_id: string
  enabled: boolean
  default_user_id: string | null
  security: unknown
  updated_at: Date | string
}

interface SecretCipher {
  encrypt(value: string): Promise<string>
  decrypt(value: string): Promise<string>
}

export interface TelegramCredentialStatus {
  provider: 'telegram'
  configured: boolean
  enabled: boolean
  tenant_id: string
  credential_id: string | null
  version: number | null
  fingerprint: string | null
  rotated_at: string | null
  updated_at: string | null
  bindings_count: number
}

type TelegramCredentialStatusRow = Pick<
  TelegramCredentialRow,
  'id' | 'version' | 'is_active' | 'secret_fingerprint' | 'rotated_at' | 'updated_at'
>

export function formatTelegramCredentialStatus(input: {
  tenantId: string
  credential: TelegramCredentialStatusRow | null
  policyEnabled: boolean | null
  bindingCount: number
}): TelegramCredentialStatus {
  const configured = Boolean(input.credential?.is_active)
  return {
    provider: 'telegram',
    configured,
    enabled: configured && input.policyEnabled !== false,
    tenant_id: input.tenantId,
    credential_id: configured ? (input.credential?.id ?? null) : null,
    version: input.credential ? numericVersion(input.credential.version) : null,
    fingerprint: input.credential?.secret_fingerprint ?? null,
    rotated_at: isoDate(input.credential?.rotated_at),
    updated_at: isoDate(input.credential?.updated_at),
    bindings_count: input.bindingCount,
  }
}

export interface TelegramWebhookCredential {
  credentialId: string
  tenantId: string
  botToken: string
  version: number
}

export interface TelegramTenantRuntime extends TelegramWebhookCredential {
  defaultUserId: string | null
  security: TelegramSecurityPolicy
  bindings: TelegramTenantBinding[]
}

export interface TelegramCredentialAuditContext {
  actorId?: string | null
  actorKind?: 'user' | 'service' | 'platform_admin'
  requestId?: string | null
  reason?: string
  idempotencyKey?: string | null
}

export interface TelegramTenantSettingsInput {
  enabled?: boolean
  bot_token?: string
  webhook_secret?: string
  default_user_id?: string | null
  chat_bindings?: TelegramTenantBinding[]
  security?: Partial<TelegramSecurityPolicy>
}

const DEFAULT_SECURITY: TelegramSecurityPolicy = {
  private_chat_only: true,
  allowed_usernames: [],
  allowed_user_ids: [],
  allowed_chat_ids: [],
  allowed_phone_numbers: [],
  deny_message: 'You are not allowed to use this bot.',
}

function explicitTenantId(tenantId: string): string {
  const normalized = tenantId?.trim()
  if (!normalized) throw new Error('Explicit tenant is required for Telegram credential resolution')
  return normalized
}

function hashLookupSecret(value: string): string {
  return createHash('sha256').update(value).digest('hex')
}

function numericVersion(value: number | string): number {
  const version = Number(value)
  return Number.isSafeInteger(version) && version > 0 ? version : 1
}

function isoDate(value: Date | string | null | undefined): string | null {
  if (!value) return null
  const date = value instanceof Date ? value : new Date(value)
  return Number.isNaN(date.getTime()) ? null : date.toISOString()
}

function normalizeList(values: string[] | undefined, fallback: string[]): string[] {
  if (values === undefined) return fallback
  return Array.from(new Set(values.map((value) => value.trim()).filter(Boolean)))
}

export function normalizeTelegramSecurityPolicy(
  input: Partial<TelegramSecurityPolicy> | null | undefined,
  current: TelegramSecurityPolicy = DEFAULT_SECURITY
): TelegramSecurityPolicy {
  return {
    private_chat_only: input?.private_chat_only ?? current.private_chat_only,
    allowed_usernames: normalizeList(input?.allowed_usernames, current.allowed_usernames),
    allowed_user_ids: normalizeList(input?.allowed_user_ids, current.allowed_user_ids),
    allowed_chat_ids: normalizeList(input?.allowed_chat_ids, current.allowed_chat_ids),
    allowed_phone_numbers: normalizeList(
      input?.allowed_phone_numbers,
      current.allowed_phone_numbers
    ),
    deny_message: input?.deny_message?.trim() || current.deny_message,
  }
}

function parseSecurity(value: unknown): TelegramSecurityPolicy {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return { ...DEFAULT_SECURITY }
  return normalizeTelegramSecurityPolicy(value as Partial<TelegramSecurityPolicy>)
}

function parseCredentialPayload(value: string): TelegramCredentialPayload {
  const parsed = JSON.parse(value) as Partial<TelegramCredentialPayload>
  if (
    !parsed ||
    typeof parsed.bot_token !== 'string' ||
    !parsed.bot_token.trim() ||
    typeof parsed.webhook_secret !== 'string' ||
    !parsed.webhook_secret.trim()
  ) {
    throw new Error('Telegram tenant credential payload is invalid')
  }
  return {
    bot_token: parsed.bot_token,
    webhook_secret: parsed.webhook_secret,
  }
}

function secretEquals(expected: string, provided: string): boolean {
  const expectedBytes = Buffer.from(expected)
  const providedBytes = Buffer.from(provided)
  return (
    expectedBytes.length === providedBytes.length && timingSafeEqual(expectedBytes, providedBytes)
  )
}

export function resolveTelegramTenantBinding(
  runtime: Pick<TelegramTenantRuntime, 'tenantId' | 'bindings'>,
  chatId: string,
  telegramUserId: string | null
): { tenant_id: string; user_id: string } | null {
  const normalizedChatId = chatId.trim()
  const normalizedUserId = telegramUserId?.trim() || null
  const exact = runtime.bindings.find(
    (binding) =>
      binding.telegram_chat_id.trim() === normalizedChatId &&
      Boolean(binding.telegram_user_id) &&
      binding.telegram_user_id?.trim() === normalizedUserId
  )
  const byChat = runtime.bindings.find(
    (binding) => binding.telegram_chat_id.trim() === normalizedChatId && !binding.telegram_user_id
  )
  const userId = exact?.user_id ?? byChat?.user_id
  return userId ? { tenant_id: runtime.tenantId, user_id: userId } : null
}

export class TelegramTenantCredentialService {
  constructor(
    private readonly db: Kysely<any> = getDatabase() as Kysely<any>,
    private readonly cipher: SecretCipher = encryptionService
  ) {}

  async getStatus(tenantId: string): Promise<TelegramCredentialStatus> {
    const tenant = explicitTenantId(tenantId)
    const [credential, policy, bindingCount] = await Promise.all([
      this.getCredentialRow(tenant, false),
      this.getPolicyRow(tenant),
      this.db
        .selectFrom('integration_telegram_tenant_binding')
        .select(({ fn }) => fn.countAll<number>().as('count'))
        .where('tenant_id', '=', tenant)
        .where('is_active', '=', true)
        .executeTakeFirst(),
    ])
    return formatTelegramCredentialStatus({
      tenantId: tenant,
      credential,
      policyEnabled: policy?.enabled ?? null,
      bindingCount: Number(bindingCount?.count ?? 0),
    })
  }

  async upsertSettings(input: {
    tenantId: string
    settings: TelegramTenantSettingsInput
    audit?: TelegramCredentialAuditContext
  }): Promise<TelegramCredentialStatus> {
    const tenantId = explicitTenantId(input.tenantId)
    const existingCredential = await this.getCredentialRow(tenantId, false)
    const existingPolicy = await this.getPolicyRow(tenantId)
    const existingPayload = existingCredential
      ? await this.decryptPayload(existingCredential.secret_ciphertext)
      : null

    const suppliedBotToken = input.settings.bot_token?.trim() || null
    const suppliedWebhookSecret = input.settings.webhook_secret?.trim() || null
    const botToken = suppliedBotToken ?? existingPayload?.bot_token ?? ''
    const webhookSecret = suppliedWebhookSecret ?? existingPayload?.webhook_secret ?? ''
    if (!botToken || !webhookSecret) {
      throw new Error('bot_token and webhook_secret are required for a tenant credential')
    }
    if (!/^\d+:[A-Za-z0-9_-]{20,}$/.test(botToken) || botToken.length > 256) {
      throw new Error('Telegram bot token format is invalid')
    }
    if (
      webhookSecret.length < 32 ||
      webhookSecret.length > 256 ||
      !/^[A-Za-z0-9_-]+$/.test(webhookSecret)
    ) {
      throw new Error('Telegram webhook secret must be 32-256 URL-safe characters')
    }

    const credentialChanged =
      !existingCredential || Boolean(suppliedBotToken) || Boolean(suppliedWebhookSecret)
    const version = existingCredential
      ? numericVersion(existingCredential.version) + (credentialChanged ? 1 : 0)
      : 1
    const secretCiphertext = credentialChanged
      ? await this.cipher.encrypt(
          JSON.stringify({ bot_token: botToken, webhook_secret: webhookSecret })
        )
      : existingCredential.secret_ciphertext
    const secretFingerprint = credentialChanged
      ? fingerprintSecret(secretCiphertext)
      : existingCredential.secret_fingerprint
    const webhookLookupHash = hashLookupSecret(webhookSecret)
    const currentSecurity = parseSecurity(existingPolicy?.security)
    const nextSecurity = normalizeTelegramSecurityPolicy(input.settings.security, currentSecurity)
    if (input.settings.default_user_id) {
      throw new Error('Telegram requires an explicit chat binding; default users are not supported')
    }
    const nextDefaultUserId = null
    const nextEnabled = input.settings.enabled ?? existingPolicy?.enabled ?? true

    const requestedBindings = input.settings.chat_bindings
      ? this.normalizeBindings(input.settings.chat_bindings)
      : null
    const referencedUserIds = Array.from(
      new Set([
        ...(nextDefaultUserId ? [nextDefaultUserId] : []),
        ...(requestedBindings?.map((binding) => binding.user_id) ?? []),
      ])
    )

    await this.db.transaction().execute(async (trx) => {
      if (referencedUserIds.length > 0) {
        const memberships = await trx
          .selectFrom('user_roles')
          .select(['user_id'])
          .where('tenant_id', '=', tenantId)
          .where('user_id', 'in', referencedUserIds)
          .execute()
        const members = new Set(memberships.map((row) => row.user_id as string))
        const invalidUser = referencedUserIds.find((userId) => !members.has(userId))
        if (invalidUser) {
          throw new Error('Telegram binding user must belong to the active tenant')
        }
      }

      let savedCredential: TelegramCredentialRow
      const now = new Date()
      if (existingCredential) {
        const updated = await trx
          .updateTable('integration_telegram_tenant_credential')
          .set({
            secret_ciphertext: secretCiphertext,
            secret_fingerprint: secretFingerprint,
            webhook_lookup_hash: webhookLookupHash,
            version,
            is_active: true,
            updated_by: input.audit?.actorId ?? null,
            rotated_at: credentialChanged ? now : existingCredential.rotated_at,
            updated_at: now,
          })
          .where('id', '=', existingCredential.id)
          .where('tenant_id', '=', tenantId)
          .where('version', '=', numericVersion(existingCredential.version))
          .returningAll()
          .executeTakeFirst()
        if (!updated) {
          throw new Error('Telegram credential changed concurrently; reload before rotating')
        }
        savedCredential = updated as TelegramCredentialRow
      } else {
        savedCredential = (await trx
          .insertInto('integration_telegram_tenant_credential')
          .values({
            tenant_id: tenantId,
            secret_ciphertext: secretCiphertext,
            secret_fingerprint: secretFingerprint,
            webhook_lookup_hash: webhookLookupHash,
            version,
            is_active: true,
            created_by: input.audit?.actorId ?? null,
            updated_by: input.audit?.actorId ?? null,
            rotated_at: now,
            created_at: now,
            updated_at: now,
          })
          .returningAll()
          .executeTakeFirstOrThrow()) as TelegramCredentialRow
      }

      await trx
        .insertInto('integration_telegram_tenant_policy')
        .values({
          tenant_id: tenantId,
          enabled: nextEnabled,
          default_user_id: nextDefaultUserId,
          security: nextSecurity,
          created_by: input.audit?.actorId ?? null,
          updated_by: input.audit?.actorId ?? null,
          created_at: now,
          updated_at: now,
        })
        .onConflict((conflict) =>
          conflict.column('tenant_id').doUpdateSet({
            enabled: nextEnabled,
            default_user_id: nextDefaultUserId,
            security: nextSecurity,
            updated_by: input.audit?.actorId ?? null,
            updated_at: now,
          })
        )
        .execute()

      if (requestedBindings) {
        await trx
          .deleteFrom('integration_telegram_tenant_binding')
          .where('tenant_id', '=', tenantId)
          .execute()
        if (requestedBindings.length > 0) {
          await trx
            .insertInto('integration_telegram_tenant_binding')
            .values(
              requestedBindings.map((binding) => ({
                tenant_id: tenantId,
                telegram_chat_id: binding.telegram_chat_id,
                telegram_user_id: binding.telegram_user_id ?? null,
                user_id: binding.user_id,
                is_active: true,
                created_by: input.audit?.actorId ?? null,
                updated_by: input.audit?.actorId ?? null,
                created_at: now,
                updated_at: now,
              }))
            )
            .execute()
        }
      }

      await writeSettingsMutationAudit(trx, {
        tenantId,
        actorUserId: input.audit?.actorId,
        actorKind: input.audit?.actorKind,
        capability: 'workspace.integration_credentials.manage',
        settingKey: 'integration.provider_credential.telegram',
        operation: !existingCredential ? 'create' : credentialChanged ? 'rotate' : 'update',
        beforeValue: existingCredential
          ? {
              provider: 'telegram',
              configured: existingCredential.is_active,
              enabled: existingPolicy?.enabled !== false,
              version: numericVersion(existingCredential.version),
              fingerprint: existingCredential.secret_fingerprint,
            }
          : null,
        afterValue: {
          provider: 'telegram',
          configured: true,
          enabled: nextEnabled,
          version: numericVersion(savedCredential.version),
          fingerprint: savedCredential.secret_fingerprint,
          bindings_count: requestedBindings?.length,
        },
        secretFingerprint: savedCredential.secret_fingerprint,
        reason: input.audit?.reason ?? 'tenant_telegram_credential_change',
        requestId: input.audit?.requestId,
        idempotencyKey: input.audit?.idempotencyKey,
        revision: numericVersion(savedCredential.version),
      })
    })

    return this.getStatus(tenantId)
  }

  async deactivate(tenantId: string, audit: TelegramCredentialAuditContext = {}): Promise<void> {
    const tenant = explicitTenantId(tenantId)
    await this.db.transaction().execute(async (trx) => {
      const credential = (await trx
        .updateTable('integration_telegram_tenant_credential')
        .set({ is_active: false, updated_by: audit.actorId ?? null, updated_at: new Date() })
        .where('tenant_id', '=', tenant)
        .where('is_active', '=', true)
        .returningAll()
        .executeTakeFirst()) as TelegramCredentialRow | undefined

      await trx
        .updateTable('integration_telegram_tenant_policy')
        .set({ enabled: false, updated_by: audit.actorId ?? null, updated_at: new Date() })
        .where('tenant_id', '=', tenant)
        .execute()
      await trx
        .updateTable('integration_telegram_tenant_binding')
        .set({ is_active: false, updated_by: audit.actorId ?? null, updated_at: new Date() })
        .where('tenant_id', '=', tenant)
        .execute()

      if (credential) {
        await writeSettingsMutationAudit(trx, {
          tenantId: tenant,
          actorUserId: audit.actorId,
          actorKind: audit.actorKind,
          capability: 'workspace.integration_credentials.manage',
          settingKey: 'integration.provider_credential.telegram',
          operation: 'delete',
          beforeValue: {
            provider: 'telegram',
            configured: true,
            version: numericVersion(credential.version),
            fingerprint: credential.secret_fingerprint,
          },
          afterValue: {
            provider: 'telegram',
            configured: false,
            version: numericVersion(credential.version),
          },
          secretFingerprint: credential.secret_fingerprint,
          reason: audit.reason ?? 'tenant_telegram_credential_deactivate',
          requestId: audit.requestId,
          idempotencyKey: audit.idempotencyKey,
          revision: numericVersion(credential.version),
        })
      }
    })
  }

  async resolveWebhookCredential(webhookSecret: string): Promise<TelegramWebhookCredential | null> {
    const normalizedSecret = webhookSecret.trim()
    if (!normalizedSecret) return null
    const lookupHash = hashLookupSecret(normalizedSecret)
    const result = await sql<TelegramCredentialRow>`
      SELECT id, tenant_id, secret_ciphertext, version
      FROM public.lookup_telegram_tenant_credential_by_webhook_hash(${lookupHash})
    `.execute(this.db)
    const row = result.rows[0]
    if (!row) return null
    const payload = await this.decryptPayload(row.secret_ciphertext)
    if (!secretEquals(payload.webhook_secret, normalizedSecret)) return null
    return {
      credentialId: row.id,
      tenantId: row.tenant_id,
      botToken: payload.bot_token,
      version: numericVersion(row.version),
    }
  }

  async loadTenantRuntime(
    credential: TelegramWebhookCredential
  ): Promise<TelegramTenantRuntime | null> {
    const tenantId = explicitTenantId(credential.tenantId)
    const [row, policy, bindings] = await Promise.all([
      this.db
        .selectFrom('integration_telegram_tenant_credential')
        .select(['id', 'tenant_id', 'version', 'is_active'])
        .where('id', '=', credential.credentialId)
        .where('tenant_id', '=', tenantId)
        .where('version', '=', credential.version)
        .where('is_active', '=', true)
        .executeTakeFirst(),
      this.getPolicyRow(tenantId),
      this.db
        .selectFrom('integration_telegram_tenant_binding')
        .select(['telegram_chat_id', 'telegram_user_id', 'user_id'])
        .where('tenant_id', '=', tenantId)
        .where('is_active', '=', true)
        .execute(),
    ])
    if (!row || policy?.enabled === false) return null
    return {
      ...credential,
      tenantId,
      version: numericVersion(row.version as number | string),
      // Never infer an application user for an unbound Telegram chat.
      defaultUserId: null,
      security: parseSecurity(policy?.security),
      bindings: bindings as TelegramTenantBinding[],
    }
  }

  private normalizeBindings(bindings: TelegramTenantBinding[]): TelegramTenantBinding[] {
    const seen = new Set<string>()
    return bindings.map((binding) => {
      const chatId = binding.telegram_chat_id.trim()
      const telegramUserId = binding.telegram_user_id?.trim() || null
      const userId = binding.user_id.trim()
      if (!chatId || !userId) throw new Error('Telegram binding chat and user are required')
      const key = `${chatId}:${telegramUserId ?? ''}`
      if (seen.has(key)) throw new Error('Duplicate Telegram tenant binding')
      seen.add(key)
      return {
        telegram_chat_id: chatId,
        telegram_user_id: telegramUserId,
        user_id: userId,
      }
    })
  }

  private async decryptPayload(ciphertext: string): Promise<TelegramCredentialPayload> {
    try {
      return parseCredentialPayload(await this.cipher.decrypt(ciphertext))
    } catch {
      throw new Error('Telegram tenant credential is unavailable; rotate the credential')
    }
  }

  private async getCredentialRow(
    tenantId: string,
    activeOnly: boolean
  ): Promise<TelegramCredentialRow | null> {
    let query = this.db
      .selectFrom('integration_telegram_tenant_credential')
      .selectAll()
      .where('tenant_id', '=', tenantId)
    if (activeOnly) query = query.where('is_active', '=', true)
    const row = await query.executeTakeFirst()
    return (row as TelegramCredentialRow | undefined) ?? null
  }

  private async getPolicyRow(tenantId: string): Promise<TelegramPolicyRow | null> {
    const row = await this.db
      .selectFrom('integration_telegram_tenant_policy')
      .selectAll()
      .where('tenant_id', '=', tenantId)
      .executeTakeFirst()
    return (row as TelegramPolicyRow | undefined) ?? null
  }
}

export const telegramTenantCredentialService = new TelegramTenantCredentialService()
