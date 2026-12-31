import { createHash } from 'node:crypto'
import { modelRuntimeCache } from '../ai-runtime/ModelRuntimeCache'
import { readTogether } from '../ai-runtime/usage/ConcurrentWrites'
import { typeSafeModelsEndpoint } from '../ai-runtime/adapters/TypeSafeSystemOneAdapter'
import { sql, type Kysely } from 'kysely'
import {
  normalizeProviderKey,
  providerCredentialNames,
} from '../ai-runtime/capabilities/providerCapabilities'
import { getDatabase } from '../config/database'
import { decryptApiKey, encryptApiKey, getKeyLastFour, maskApiKey } from '../lib/encryption'
import {
  deriveProviderNameFromBaseUrl,
  providerIdentityFromBaseUrl,
  type AIProvider,
} from './ApiKeyService'
import { VOICE_INPUT_PROVIDER_CREDENTIAL_NAMES } from '../ai-runtime/capabilities/voiceInputModelRegistry'
import { FOSS_CUSTOM_PROVIDER_TYPE, resolveFossLocalProviderPolicy, resolveFossProviderPolicy } from './FossLocalProviderPolicy'

export interface TenantApiKeyRow {
  id: string
  tenant_id: string
  provider: string
  provider_type: string
  provider_name: string
  base_url: string | null
  auth_mode?: 'api_key' | 'none'
  key_encrypted: string | null
  key_iv: string | null
  key_salt: string | null
  key_tag: string | null
  key_version: string | null
  key_last_four: string | null
  is_active: boolean
  last_used_at: Date | string | null
  created_at: Date | string
  updated_at: Date | string
}

/** Opaque process-local comparison only; usage bookkeeping is not credential authority. */
export function tenantApiKeySemanticRevision(row: TenantApiKeyRow | null | undefined): string {
  const meaningful = row ? Object.fromEntries(Object.keys(row).sort()
    .filter(key => key !== 'last_used_at' && key !== 'updated_at')
    .map(key => [key, (row as unknown as Record<string, unknown>)[key]])) : null
  return createHash('sha256').update(JSON.stringify(meaningful)).digest('hex')
}

export interface TenantApiKeyResponse {
  id: string
  provider_type: string
  provider_name: string
  key_last_four: string
  is_active: boolean
  last_used_at: string | null
  created_at: string
  masked_key: string
  base_url: string | null
  tenant_id: string
  scope: 'tenant'
  billing_status?: 'blocked' | null
  /** Derived from the open provider.key_issue notice of this credential; never a second state. */
  credential_status?: 'rejected' | null
  credential_rejected_since?: string | null
  credential_rejected_last_at?: string | null
  credential_rejected_http_status?: number | null
  auth_mode?: 'none'
}

/** One open provider rejection per credential, read from the notification that owns the state. */
export interface RejectedCredential {
  credential_id: string
  provider: string | null
  rejected_since: string
  last_rejected_at: string | null
  provider_status: number | null
}

export interface ActiveSearchCredential {
  id: string
  apiKey: string
}

const AI_PROVIDER_CREDENTIAL_TYPES = new Set([
  FOSS_CUSTOM_PROVIDER_TYPE,
  'openai',
  'openrouter',
  'anthropic',
  'cohere',
  'typesafe',
])

function normalizeProviderName(value: string): string {
  return value.trim().toLowerCase()
}

/**
 * A provider name is the identity of a stored credential: the unique constraint
 * (tenant_id, provider_name) means two keys can never share one. Names that reach
 * the database through a user-facing form are therefore validated, so a stray
 * space or capital letter cannot silently resolve to an existing key.
 */
export const PROVIDER_NAME_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/

export function isValidProviderName(value: string): boolean {
  return PROVIDER_NAME_PATTERN.test(value)
}

/**
 * Names the platform writes on the tenant's behalf, which a user must not take.
 *
 * These are rotated by their own flows through {@link TenantApiKeyService.createOrReplaceTenantApiKey}
 * — search settings owns `brave` and `serper`, the universal connector owns
 * `uconnector.<id>`. Now that users choose their own names, a key named `brave`
 * would be silently destroyed the next time search settings are saved. That is
 * the same silent overwrite this work exists to remove, so the user-facing path
 * refuses the name up front instead.
 */
export const RESERVED_PROVIDER_NAMES = ['brave', 'serper'] as const
export const FOSS_LOCAL_PROVIDER_NAME = 'foss-local'
export const RESERVED_PROVIDER_NAME_PREFIXES = ['uconnector.'] as const

export function isReservedProviderName(value: string): boolean {
  const normalized = normalizeProviderName(value)
  return (
    (process.env.SARA_DEPLOYMENT_MODE === 'foss' && [FOSS_LOCAL_PROVIDER_NAME, 'foss-setup-custom'].includes(normalized)) ||
    (RESERVED_PROVIDER_NAMES as readonly string[]).includes(normalized) ||
    RESERVED_PROVIDER_NAME_PREFIXES.some((prefix) => normalized.startsWith(prefix))
  )
}

function canonicalCredentialProvider(value: string): string {
  const name = normalizeProviderName(value)
  return normalizeProviderKey(name) ??
    (VOICE_INPUT_PROVIDER_CREDENTIAL_NAMES.google.includes(name) ? 'google' : name)
}

/** A stored name/real alias and its endpoint must agree before any credential is decrypted. */
function matchesProviderIdentity(row: TenantApiKeyRow, requested: string): boolean {
  const requestedProvider = canonicalCredentialProvider(requested)
  const storedProvider = canonicalCredentialProvider(row.provider_name)
  if (requestedProvider === 'tokenplan') {
    return (storedProvider === 'tokenplan' || storedProvider === 'qwen') &&
      normalizeProviderName(row.provider_type) === 'openai' && !!row.base_url &&
      providerIdentityFromBaseUrl(row.base_url) === 'tokenplan'
  }
  if (storedProvider !== requestedProvider)
    return false
  // Search and connector credentials have their own exact-name owners, not AI endpoint families.
  if (isReservedProviderName(requested)) return row.provider_name === requested
  const provider = canonicalCredentialProvider(requested)
  if (provider === 'typesafe') {
    try { typeSafeModelsEndpoint(row.base_url) } catch { return false }
  }
  if (!row.base_url) {
    // A named standard provider with its own SDK default is valid; compatible vendors need their URL.
    return (
      ['openai', 'openrouter', 'anthropic', 'cohere', 'typesafe'].includes(provider) &&
      normalizeProviderName(row.provider_type) === provider
    )
  }
  const endpointProvider = providerIdentityFromBaseUrl(row.base_url)
  if (endpointProvider === 'tokenplan' && provider === 'qwen') return true // Existing Qwen profiles retain their explicit stored binding.
  if (endpointProvider) return canonicalCredentialProvider(endpointProvider) === provider
  // An unrecognised proxy cannot claim a known vendor merely by reusing its name.
  if (normalizeProviderKey(provider) || provider === 'google' || provider === 'cohere') return false
  return deriveProviderNameFromBaseUrl(row.base_url) === provider
}

export class ReservedProviderNameError extends Error {
  readonly code = 'reserved_provider_name'

  constructor(readonly providerName: string) {
    super(
      `The name "${providerName}" is reserved for a credential SARA manages itself and would be ` +
        `overwritten without warning. Choose a different name.`
    )
    this.name = 'ReservedProviderNameError'
  }
}

export interface ConflictingTenantApiKey {
  id: string
  provider_name: string
  provider_type: string
  key_last_four: string
  base_url: string | null
  created_at: string
}

/**
 * Raised when a create would land on a (tenant_id, provider_name) that already
 * exists. Creating must never overwrite: replacing a stored key has to be an
 * explicit, separately declared intent.
 */
export class TenantApiKeyNameConflictError extends Error {
  readonly code = 'tenant_api_key_name_conflict'
  readonly existing: ConflictingTenantApiKey

  constructor(existing: ConflictingTenantApiKey) {
    super(
      `A key named "${existing.provider_name}" already exists in this workspace ` +
        `(${existing.provider_type}, ending in ${existing.key_last_four}). ` +
        `Choose a different name, or replace the existing key explicitly.`
    )
    this.name = 'TenantApiKeyNameConflictError'
    this.existing = existing
  }
}

export class InvalidProviderNameError extends Error {
  readonly code = 'invalid_provider_name'

  constructor(value: string) {
    super(
      `"${value}" is not a valid key name. Use lowercase letters, digits, ` +
        `dots, dashes or underscores, starting with a letter or digit.`
    )
    this.name = 'InvalidProviderNameError'
  }
}

function isUniqueViolation(error: unknown): boolean {
  return (error as { code?: string } | null)?.code === '23505'
}

function toConflictPayload(row: TenantApiKeyRow): ConflictingTenantApiKey {
  return {
    id: row.id,
    provider_name: normalizeProviderName(row.provider_name || row.provider_type || row.provider),
    provider_type: normalizeProviderName(row.provider_type || row.provider),
    key_last_four: row.key_last_four || '****',
    base_url: row.base_url,
    created_at: toIso(row.created_at) || '',
  }
}

function toIso(value: Date | string | null | undefined): string | null {
  if (!value) return null
  return value instanceof Date ? value.toISOString() : value
}

export function formatTenantApiKeyResponse(row: TenantApiKeyRow): TenantApiKeyResponse {
  const providerType = normalizeProviderName(row.provider_type || row.provider)
  const providerName = normalizeProviderName(row.provider_name || providerType)
  const lastFour = row.key_last_four || '****'
  return {
    id: row.id,
    provider_type: providerType,
    provider_name: providerName,
    key_last_four: row.auth_mode === 'none' ? '' : lastFour,
    is_active: row.is_active,
    last_used_at: toIso(row.last_used_at),
    created_at: toIso(row.created_at) || '',
    masked_key: row.auth_mode === 'none' ? '' : maskApiKey(lastFour, providerType),
    base_url: row.base_url,
    tenant_id: row.tenant_id,
    scope: 'tenant',
    credential_status: null,
    credential_rejected_since: null,
    credential_rejected_last_at: null,
    credential_rejected_http_status: null,
    ...(row.auth_mode === 'none' ? { auth_mode: 'none' } : {}),
  }
}

/**
 * The single source of a rejected credential is the open provider.key_issue notice for it.
 * Acceptance and lane-test notices carry an `origin` and never describe a real owner key.
 */
export async function listRejectedCredentials(
  db: Kysely<any>,
  tenantId: string
): Promise<RejectedCredential[]> {
  const result = await sql<{
    credential_id: string
    provider: string | null
    rejected_since: Date | string
    last_rejected_at: Date | string | null
    provider_status: number | string | null
  }>`
    SELECT n.entity_id::text AS credential_id,
           (array_agg(n.metadata->>'provider'
             ORDER BY (n.metadata->>'observed_at')::timestamptz DESC NULLS LAST))[1] AS provider,
           min(n.created_at) AS rejected_since,
           max((n.metadata->>'observed_at')::timestamptz) AS last_rejected_at,
           (array_agg(nullif(n.metadata->>'provider_status', '')::int
             ORDER BY (n.metadata->>'observed_at')::timestamptz DESC NULLS LAST))[1] AS provider_status
    FROM user_notification n
    WHERE n.tenant_id = ${tenantId}::uuid
      AND n.type = 'provider.key_issue'
      AND n.resolved_at IS NULL
      AND n.entity_type = 'tenant_api_key'
      AND n.entity_id IS NOT NULL
      AND n.metadata->>'reason' IN ('PROVIDER_CREDENTIAL_INVALID', 'credentials')
      AND n.metadata->>'origin' IS NULL
    GROUP BY n.entity_id
  `.execute(db)
  return result.rows.map((row) => ({
    credential_id: row.credential_id,
    provider: row.provider,
    rejected_since: toIso(row.rejected_since) ?? '',
    last_rejected_at: toIso(row.last_rejected_at),
    provider_status: row.provider_status === null ? null : Number(row.provider_status),
  }))
}

export class TenantApiKeyService {
  constructor(private readonly db: Kysely<any> = getDatabase() as any) {}

  /** Called after the installation session selected this exact, pre-approved endpoint. */
  async saveFossLocalProvider(input: { tenantId: string; actorId: string; baseUrl: string }): Promise<TenantApiKeyResponse> {
    await resolveFossLocalProviderPolicy(input.tenantId, input.baseUrl)
    const now = new Date()
    const row = await this.db.insertInto('tenant_api_keys').values({
      tenant_id: input.tenantId, provider: 'openai', provider_type: 'openai',
      provider_name: FOSS_LOCAL_PROVIDER_NAME, auth_mode: 'none', base_url: input.baseUrl,
      key_encrypted: null, key_iv: null, key_salt: null, key_tag: null, key_version: null,
      key_last_four: null, is_active: true, created_by: input.actorId, updated_by: input.actorId,
      created_at: now, updated_at: now,
    }).onConflict(conflict => conflict.columns(['tenant_id', 'provider_name']).doUpdateSet({
      base_url: input.baseUrl, is_active: true, updated_by: input.actorId, updated_at: now,
    }).where('tenant_api_keys.auth_mode', '=', 'none').where('tenant_api_keys.created_by', '=', input.actorId))
      .returningAll().executeTakeFirstOrThrow()
    return formatTenantApiKeyResponse(row as TenantApiKeyRow)
  }

  async listTenantApiKeys(tenantId: string): Promise<TenantApiKeyResponse[]> {
    const rows = await (this.db as any)
      .selectFrom('tenant_api_keys')
      .selectAll()
      .where('tenant_id', '=', tenantId)
      .orderBy('created_at', 'desc')
      .execute()

    const aiCredentialIds = (rows as TenantApiKeyRow[])
      .filter((row) => AI_PROVIDER_CREDENTIAL_TYPES.has(normalizeProviderName(row.provider_type)))
      .map((row) => row.id)
    const latestAttempts = aiCredentialIds.length
      ? await (this.db as any)
          .selectFrom('ai_provider_attempt as attempt')
          .select(['attempt.credential_id', sql<Date>`max(attempt.started_at)`.as('started_at')])
          .where('attempt.tenant_id', '=', tenantId)
          .where('attempt.credential_id', 'in', aiCredentialIds)
          .groupBy('attempt.credential_id')
          .orderBy('attempt.credential_id', 'asc')
          .execute()
      : []
    const latestAttemptByCredential = new Map<string, Date | string>(
      latestAttempts.map((attempt: { credential_id: string; started_at: Date | string }) => [
        attempt.credential_id,
        attempt.started_at,
      ])
    )

    // Only a later successful model call clears a 402. Catalog reads and unrelated failures
    // cannot prove billing works; derive this per credential from durable tenant-scoped outcomes.
    const billingOutcomes = aiCredentialIds.length
      ? await (this.db as any).selectFrom('ai_provider_attempt as attempt')
          .innerJoin('ai_provider_attempt_outcome as outcome', (join: any) => join
            .onRef('outcome.attempt_id', '=', 'attempt.id')
            .onRef('outcome.tenant_id', '=', 'attempt.tenant_id'))
          .select(['attempt.credential_id', 'outcome.http_status'])
          .distinctOn('attempt.credential_id')
          .where('attempt.tenant_id', '=', tenantId)
          .where('attempt.credential_id', 'in', aiCredentialIds)
          .where((eb: any) => eb.or([eb('outcome.http_status', '=', 402),
            eb.and([eb('outcome.terminal_status', '=', 'succeeded'),
              eb('attempt.protocol', '!=', 'provider_control_plane')])]))
          .orderBy('attempt.credential_id', 'asc')
          .orderBy('outcome.ended_at', 'desc').orderBy('attempt.id', 'desc').execute()
      : []
    const billingByCredential = new Map<string, number | null>(billingOutcomes.map(
      (outcome: { credential_id: string; http_status: number | null }) =>
        [outcome.credential_id, outcome.http_status]))

    const rejectedByCredential = new Map<string, RejectedCredential>(
      (await listRejectedCredentials(this.db, tenantId)).map((rejected) => [rejected.credential_id, rejected]))

    return (rows as TenantApiKeyRow[]).map((row) => ({
      ...formatTenantApiKeyResponse({
        ...row,
        // AI use is authoritative in the append-only provider-attempt ledger. Do not fall back
        // to the legacy touch column: scattered callers left it null or stale for real attempts.
        last_used_at: AI_PROVIDER_CREDENTIAL_TYPES.has(normalizeProviderName(row.provider_type))
          ? latestAttemptByCredential.get(row.id) ?? null
          : row.last_used_at,
      }),
      billing_status: billingByCredential.get(row.id) === 402 ? 'blocked' as const : null,
      ...(rejectedByCredential.has(row.id) ? {
        credential_status: 'rejected' as const,
        credential_rejected_since: rejectedByCredential.get(row.id)!.rejected_since || null,
        credential_rejected_last_at: rejectedByCredential.get(row.id)!.last_rejected_at,
        credential_rejected_http_status: rejectedByCredential.get(row.id)!.provider_status,
      } : {}),
    }))
  }

  async findByProviderName(
    tenantId: string,
    providerName: string
  ): Promise<TenantApiKeyRow | null> {
    const row = (await (this.db as any)
      .selectFrom('tenant_api_keys')
      .selectAll()
      .where('tenant_id', '=', tenantId)
      .where('provider_name', '=', normalizeProviderName(providerName))
      .executeTakeFirst()) as TenantApiKeyRow | undefined

    return row ?? null
  }

  /**
   * Strict create. Fails with {@link TenantApiKeyNameConflictError} when the name
   * is already taken, so adding a second OpenAI-compatible provider can never
   * overwrite the encrypted material of an existing key. Callers that genuinely
   * mean to replace a stored credential use {@link createOrReplaceTenantApiKey}.
   */
  async createTenantApiKey(input: {
    tenantId: string
    actorId?: string | null
    providerType: AIProvider | 'brave' | 'serper' | string
    providerName: string
    apiKey: string
    baseUrl?: string | null
  }): Promise<TenantApiKeyResponse> {
    const apiKey = input.apiKey.trim()
    if (apiKey.length < 10) {
      throw new Error('Invalid API key format')
    }

    const providerType = normalizeProviderName(input.providerType)
    if (providerType === FOSS_CUSTOM_PROVIDER_TYPE) await resolveFossProviderPolicy('custom', input.tenantId, input.baseUrl)
    const providerName = normalizeProviderName(input.providerName || providerType)
    if (!isValidProviderName(providerName)) {
      throw new InvalidProviderNameError(input.providerName)
    }

    const existing = await this.findByProviderName(input.tenantId, providerName)
    if (existing) {
      throw new TenantApiKeyNameConflictError(toConflictPayload(existing))
    }

    const encrypted = encryptApiKey(apiKey)
    const now = new Date()

    try {
      const row = await (this.db as any)
        .insertInto('tenant_api_keys')
        .values({
          tenant_id: input.tenantId,
          provider: providerType,
          provider_type: providerType,
          provider_name: providerName,
          base_url: input.baseUrl || null,
          key_encrypted: encrypted.encrypted,
          key_iv: encrypted.iv,
          key_salt: encrypted.salt,
          key_tag: encrypted.tag,
          key_version: encrypted.keyVersion,
          key_last_four: getKeyLastFour(apiKey),
          is_active: true,
          last_used_at: null,
          created_by: input.actorId ?? null,
          updated_by: input.actorId ?? null,
          created_at: now,
          updated_at: now,
        })
        .returningAll()
        .executeTakeFirstOrThrow()

      return formatTenantApiKeyResponse(row as TenantApiKeyRow)
    } catch (error) {
      // Lost a race against a concurrent create with the same name. The database
      // constraint is the real guard; report it the same way as the pre-check.
      if (isUniqueViolation(error)) {
        const raced = await this.findByProviderName(input.tenantId, providerName)
        if (raced) {
          throw new TenantApiKeyNameConflictError(toConflictPayload(raced))
        }
      }
      throw error
    }
  }

  /**
   * Explicit replace. Overwrites the encrypted material of an existing
   * (tenant_id, provider_name) row. Only for callers that own the name they
   * write — fixed service names, per-connection names, or a user request that
   * declared replace intent. Never reachable from a plain "add a key" action.
   */
  async createOrReplaceTenantApiKey(input: {
    tenantId: string
    actorId?: string | null
    providerType: AIProvider | 'brave' | 'serper' | string
    providerName: string
    apiKey: string
    baseUrl?: string | null
  }): Promise<TenantApiKeyResponse> {
    const apiKey = input.apiKey.trim()
    if (apiKey.length < 10) {
      throw new Error('Invalid API key format')
    }

    const providerType = normalizeProviderName(input.providerType)
    if (providerType === FOSS_CUSTOM_PROVIDER_TYPE) await resolveFossProviderPolicy('custom', input.tenantId, input.baseUrl)
    const providerName = normalizeProviderName(input.providerName || providerType)
    // The slug contract holds on this path too. Replacing is allowed to overwrite
    // an existing name; it is not allowed to invent one the runtime cannot address,
    // which is what an unvalidated upsert would insert when the name is free.
    if (!isValidProviderName(providerName)) {
      throw new InvalidProviderNameError(input.providerName)
    }
    const encrypted = encryptApiKey(apiKey)
    const now = new Date()

    const row = await (this.db as any)
      .insertInto('tenant_api_keys')
      .values({
        tenant_id: input.tenantId,
        provider: providerType,
        provider_type: providerType,
        provider_name: providerName,
        base_url: input.baseUrl || null,
        key_encrypted: encrypted.encrypted,
        key_iv: encrypted.iv,
        key_salt: encrypted.salt,
        key_tag: encrypted.tag,
        key_version: encrypted.keyVersion,
        key_last_four: getKeyLastFour(apiKey),
        is_active: true,
        last_used_at: null,
        created_by: input.actorId ?? null,
        updated_by: input.actorId ?? null,
        created_at: now,
        updated_at: now,
      })
      .onConflict((oc: any) =>
        oc.columns(['tenant_id', 'provider_name']).doUpdateSet({
          provider: providerType,
          provider_type: providerType,
          base_url: input.baseUrl || null,
          key_encrypted: encrypted.encrypted,
          key_iv: encrypted.iv,
          key_salt: encrypted.salt,
          key_tag: encrypted.tag,
          key_version: encrypted.keyVersion,
          key_last_four: getKeyLastFour(apiKey),
          is_active: true,
          updated_by: input.actorId ?? null,
          updated_at: now,
        })
      )
      .returningAll()
      .executeTakeFirstOrThrow()

    return formatTenantApiKeyResponse(row as TenantApiKeyRow)
  }

  async getTenantApiKey(
    tenantId: string, id: string
  ): Promise<{ apiKey: string; baseUrl?: string; row: TenantApiKeyRow }> {
    return modelRuntimeCache.read({ db: this.db, tenantId, domain: 'credential',
      key: ['getTenantApiKey', id],
      valid: async cached => tenantApiKeySemanticRevision(cached.row) ===
        tenantApiKeySemanticRevision(await this.readTenantApiKeyRow(tenantId, id)),
      load: () => this.getTenantApiKeyUncached(tenantId, id) })
  }

  private async getTenantApiKeyUncached(
    tenantId: string,
    id: string
  ): Promise<{ apiKey: string; baseUrl?: string; row: TenantApiKeyRow }> {
    const row = await this.readTenantApiKeyRow(tenantId, id)

    if (!row || row.auth_mode === 'none' || !row.key_encrypted || !row.key_iv || !row.key_salt || !row.key_tag) {
      throw new Error('API key not found')
    }

    return {
      apiKey: decryptApiKey(
        row.key_encrypted,
        row.key_iv,
        row.key_salt,
        row.key_tag,
        row.key_version
      ),
      baseUrl: row.base_url || undefined,
      row,
    }
  }

  private async readTenantApiKeyRow(tenantId: string, id: string): Promise<TenantApiKeyRow | undefined> {
    return (await (this.db as any)
      .selectFrom('tenant_api_keys')
      .selectAll()
      .where('tenant_id', '=', tenantId)
      .where('id', '=', id)
      .executeTakeFirst()) as TenantApiKeyRow | undefined
  }

  async deleteTenantApiKey(tenantId: string, id: string): Promise<void> {
    await (this.db as any)
      .deleteFrom('tenant_api_keys')
      .where('tenant_id', '=', tenantId)
      .where('id', '=', id)
      .execute()
  }

  async updateLastUsed(tenantId: string, id: string): Promise<void> {
    await (this.db as any)
      .updateTable('tenant_api_keys')
      .set({ last_used_at: new Date(), updated_at: new Date() })
      .where('tenant_id', '=', tenantId)
      .where('id', '=', id)
      .execute()
  }

  async findActiveKeyForProvider(tenantId: string, providerName: string): Promise<TenantApiKeyRow | null> {
    return modelRuntimeCache.read({ db: this.db, tenantId, domain: 'credential',
      key: ['findActiveKeyForProvider', providerName],
      valid: async cached => tenantApiKeySemanticRevision(cached) ===
        tenantApiKeySemanticRevision(await this.findActiveKeyForProviderFresh(tenantId, providerName)),
      load: () => this.findActiveKeyForProviderFresh(tenantId, providerName) })
  }

  private findActiveKeyForProviderFresh(tenantId: string, providerName: string): Promise<TenantApiKeyRow | null> {
    return readTogether(this.db, 'tenant_api_key', [tenantId, providerName],
      () => this.findActiveKeyForProviderUncached(tenantId, providerName))
  }

  private async findActiveKeyForProviderUncached(
    tenantId: string,
    providerName: string
  ): Promise<TenantApiKeyRow | null> {
    const normalized = normalizeProviderName(providerName)
    const exact = (await (this.db as any)
      .selectFrom('tenant_api_keys')
      .selectAll()
      .where('tenant_id', '=', tenantId)
      .where('is_active', '=', true)
      .where('provider_name', '=', normalized)
      .where('auth_mode', '=', 'api_key')
      .orderBy('created_at', 'desc')
      .executeTakeFirst()) as TenantApiKeyRow | undefined

    if (exact && matchesProviderIdentity(exact, normalized)) return exact

    // A registry provider key and the credential's stored name are meant to be
    // the same string. Where they are not — 'zai' in the model registry, 'zhipu'
    // on credentials predating it — an exact match misses a key the workspace
    // demonstrably has, and dispatch reports the credential as missing. Fall
    // back to the provider's other registry aliases, in registry order.
    const aliases = (normalized === 'tokenplan' ? ['qwen', 'dashscope', 'aliyun'] : providerCredentialNames(normalized)).filter((name) => name !== normalized)
    if (aliases.length > 0) {
      const aliasRows = (await (this.db as any)
        .selectFrom('tenant_api_keys')
        .selectAll()
        .where('tenant_id', '=', tenantId)
        .where('is_active', '=', true)
        .where('provider_name', 'in', aliases)
        .where('auth_mode', '=', 'api_key')
        .orderBy('created_at', 'desc')
        .execute()) as TenantApiKeyRow[]

      for (const alias of aliases) {
        const match = aliasRows.find(
          (row) => row.provider_name === alias && matchesProviderIdentity(row, normalized)
        )
        if (match) return match
      }
    }

    return null
  }

  async findActiveSearchKey(
    tenantId: string,
    provider: 'brave' | 'serper'
  ): Promise<string | undefined> {
    return (await this.findActiveSearchCredential(tenantId, provider))?.apiKey
  }

  async findActiveSearchCredential(
    tenantId: string,
    provider: 'brave' | 'serper'
  ): Promise<ActiveSearchCredential | undefined> {
    const row = await this.findActiveKeyForProvider(tenantId, provider)
    if (!row || row.auth_mode === 'none' || !row.key_encrypted || !row.key_iv || !row.key_salt || !row.key_tag) return undefined
    return {
      id: row.id,
      apiKey: decryptApiKey(
        row.key_encrypted,
        row.key_iv,
        row.key_salt,
        row.key_tag,
        row.key_version
      ),
    }
  }
}

export const tenantApiKeyService = new TenantApiKeyService()
