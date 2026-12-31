import { sql, type Kysely } from 'kysely'

import { getDatabase, type Database } from '../../config/database'
import { decryptApiKey, encryptApiKey, type EncryptedData } from '../../lib/encryption'
import { getApiKeyEncryptionKeyRing, type VersionedKeyRing } from '../../security/VersionedKeyRing'
import type {
  CredentialRecordReference,
  CredentialReencryptionAdapter,
  CredentialReencryptionPage,
  ReencryptionOutcome,
} from './CredentialReencryptionService'

/** Both stores use the identical AES-GCM column format written by encryptApiKey and read by decryptApiKey. */
export type ApiKeyCiphertextStoreKey = 'tenant_api_keys.key' | 'user_api_keys.key'

const API_KEY_STORE_TABLES: Record<ApiKeyCiphertextStoreKey, 'tenant_api_keys' | 'user_api_keys'> = {
  'tenant_api_keys.key': 'tenant_api_keys',
  'user_api_keys.key': 'user_api_keys',
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu

export interface TenantApiKeyCiphertextRow {
  id: string
  tenantId: string
  encrypted: string
  iv: string
  salt: string
  tag: string
  keyVersion: string | null
  isActive: boolean
}

export interface TenantApiKeyCiphertextReplacement {
  encrypted: string
  iv: string
  salt: string
  tag: string
  keyVersion: string
}

export interface TenantApiKeyReencryptionRepository {
  discover(input: {
    tenantId: string | null
    afterId: string | null
    sourceKeyVersion: string
    legacyKeyVersion: string | null
    limit: number
  }): Promise<CredentialReencryptionPage>
  load(id: string, tenantId: string | null): Promise<TenantApiKeyCiphertextRow | null>
  compareAndSwap(input: {
    source: TenantApiKeyCiphertextRow
    replacement: TenantApiKeyCiphertextReplacement
  }): Promise<boolean>
}

function cursorId(cursor: Record<string, unknown>): string | null {
  if (Object.keys(cursor).length === 0) return null
  const id = cursor.after_id
  if (typeof id !== 'string' || !UUID_PATTERN.test(id)) {
    throw new Error('tenant API-key re-encryption cursor is invalid')
  }
  return id
}

function effectiveVersion(rowVersion: string | null, legacyVersion: string | null): string {
  if (rowVersion) return rowVersion
  if (!legacyVersion) throw new Error('legacy tenant API-key row has no designated legacy key')
  return legacyVersion
}

export class KyselyTenantApiKeyReencryptionRepository implements TenantApiKeyReencryptionRepository {
  private readonly table: ReturnType<typeof sql.table>
  private readonly includeInactive: boolean

  constructor(
    private readonly db: Kysely<Database> = getDatabase(),
    storeKey: ApiKeyCiphertextStoreKey = 'tenant_api_keys.key',
    includeInactive = false
  ) {
    this.table = sql.table(`public.${API_KEY_STORE_TABLES[storeKey]}`)
    this.includeInactive = includeInactive
  }

  async discover(input: {
    tenantId: string | null
    afterId: string | null
    sourceKeyVersion: string
    legacyKeyVersion: string | null
    limit: number
  }): Promise<CredentialReencryptionPage> {
    const result = await sql<{
      id: string
      tenant_id: string
      key_version: string | null
    }>`
      SELECT id::text, tenant_id::text, key_version
        FROM ${this.table}
       WHERE (${input.tenantId}::uuid IS NULL OR tenant_id = ${input.tenantId}::uuid)
         AND key_encrypted IS NOT NULL
         AND (${input.afterId}::uuid IS NULL OR id > ${input.afterId}::uuid)
         AND (
           key_version = ${input.sourceKeyVersion}
           OR (
             key_version IS NULL
             AND ${input.legacyKeyVersion}::text = ${input.sourceKeyVersion}::text
           )
         )
       ORDER BY id
       LIMIT ${input.limit}
    `.execute(this.db)

    const records = result.rows.map((row) => ({
      id: row.id,
      tenantId: row.tenant_id,
      sourceVersion: row.key_version,
    }))
    const last = records.at(-1)
    return {
      records,
      nextCursor: records.length === input.limit && last ? { after_id: last.id } : null,
    }
  }

  async inventory(tenantId: string, limit: number): Promise<Record<string, number>> {
    const versions: Record<string, number> = Object.create(null)
    let afterId: string | null = null
    for (;;) {
      const page = await sql<{ id: string; key_version: string | null }>`
        SELECT id::text, key_version FROM ${this.table}
        WHERE tenant_id = ${tenantId}::uuid AND key_encrypted IS NOT NULL
          AND (${afterId}::uuid IS NULL OR id > ${afterId}::uuid)
        ORDER BY id LIMIT ${limit}
      `.execute(this.db)
      for (const row of page.rows) {
        const version = row.key_version ?? 'unversioned'
        versions[version] = (versions[version] ?? 0) + 1
      }
      if (page.rows.length < limit) return versions
      afterId = page.rows[page.rows.length - 1].id
    }
  }

  async load(id: string, tenantId: string | null): Promise<TenantApiKeyCiphertextRow | null> {
    const result = await sql<{
      id: string
      tenant_id: string
      key_encrypted: string
      key_iv: string
      key_salt: string
      key_tag: string
      key_version: string | null
      is_active: boolean | null
    }>`
      SELECT
        id::text,
        tenant_id::text,
        key_encrypted,
        key_iv,
        key_salt,
        key_tag,
        key_version,
        is_active
      FROM ${this.table}
      WHERE id = ${id}::uuid
        AND key_encrypted IS NOT NULL
        AND (${tenantId}::uuid IS NULL OR tenant_id = ${tenantId}::uuid)
    `.execute(this.db)
    const row = result.rows[0]
    if (!row) return null
    return {
      id: row.id,
      tenantId: row.tenant_id,
      encrypted: row.key_encrypted,
      iv: row.key_iv,
      salt: row.key_salt,
      tag: row.key_tag,
      keyVersion: row.key_version,
      isActive: row.is_active === true,
    }
  }

  async compareAndSwap(input: {
    source: TenantApiKeyCiphertextRow
    replacement: TenantApiKeyCiphertextReplacement
  }): Promise<boolean> {
    const sourceVersion = input.source.keyVersion
    const result = await sql<{ id: string }>`
      UPDATE ${this.table}
         SET key_encrypted = ${input.replacement.encrypted},
             key_iv = ${input.replacement.iv},
             key_salt = ${input.replacement.salt},
             key_tag = ${input.replacement.tag},
             key_version = ${input.replacement.keyVersion},
             updated_at = now()
       WHERE id = ${input.source.id}::uuid
         AND tenant_id = ${input.source.tenantId}::uuid
         AND (${this.includeInactive}::boolean OR is_active = true)
         AND key_encrypted = ${input.source.encrypted}
         AND key_iv = ${input.source.iv}
         AND key_salt = ${input.source.salt}
         AND key_tag = ${input.source.tag}
         AND key_version IS NOT DISTINCT FROM ${sourceVersion}::text
       RETURNING id::text
    `.execute(this.db)
    return result.rows.length === 1
  }
}

interface TenantApiKeyReencryptionAdapterOptions {
  storeKey?: ApiKeyCiphertextStoreKey
  /** Opt-in: also rotate inactive rows, which otherwise keep the retiring key version. */
  includeInactive?: boolean
  sourceKeyVersion: string
  targetKeyVersion: string
  repository?: TenantApiKeyReencryptionRepository
  keyRing?: VersionedKeyRing
  decrypt?: typeof decryptApiKey
  encrypt?: (plaintext: string) => EncryptedData
}

export class TenantApiKeyReencryptionAdapter implements CredentialReencryptionAdapter {
  readonly domain = 'api_key' as const
  readonly storeKey: ApiKeyCiphertextStoreKey
  readonly sourceKeyVersion: string
  readonly targetKeyVersion: string
  private readonly repository: TenantApiKeyReencryptionRepository
  private readonly includeInactive: boolean
  private readonly keyRing: VersionedKeyRing
  private readonly decrypt: typeof decryptApiKey
  private readonly encrypt: (plaintext: string) => EncryptedData

  constructor(options: TenantApiKeyReencryptionAdapterOptions) {
    this.storeKey = options.storeKey ?? 'tenant_api_keys.key'
    this.includeInactive = options.includeInactive ?? false
    this.sourceKeyVersion = options.sourceKeyVersion
    this.targetKeyVersion = options.targetKeyVersion
    this.repository =
      options.repository ??
      new KyselyTenantApiKeyReencryptionRepository(
        getDatabase(),
        this.storeKey,
        this.includeInactive
      )
    this.keyRing = options.keyRing ?? getApiKeyEncryptionKeyRing()
    this.decrypt = options.decrypt ?? decryptApiKey
    this.encrypt = options.encrypt ?? encryptApiKey

    if (this.keyRing.activeVersion !== this.targetKeyVersion) {
      throw new Error('tenant API-key target version is not the active write key')
    }
    this.keyRing.keyForVersion(this.sourceKeyVersion)
    if (this.sourceKeyVersion === this.targetKeyVersion) {
      throw new Error('tenant API-key source and target versions must differ')
    }
  }

  discoverPage(input: {
    tenantId: string | null
    cursor: Record<string, unknown>
    limit: number
  }): Promise<CredentialReencryptionPage> {
    return this.repository.discover({
      tenantId: input.tenantId,
      afterId: cursorId(input.cursor),
      sourceKeyVersion: this.sourceKeyVersion,
      legacyKeyVersion: this.keyRing.legacyVersion,
      limit: input.limit,
    })
  }

  async reencrypt(record: CredentialRecordReference): Promise<ReencryptionOutcome> {
    const row = await this.repository.load(record.id, record.tenantId)
    if (!row) throw new Error('tenant API-key row disappeared during re-encryption')
    if (record.tenantId !== row.tenantId) {
      throw new Error('tenant API-key row escaped its discovered tenant scope')
    }
    if (!row.isActive && !this.includeInactive) return 'inactive_skipped'

    const currentVersion = effectiveVersion(row.keyVersion, this.keyRing.legacyVersion)
    if (currentVersion === this.targetKeyVersion) return 'newly_written'
    if (currentVersion !== this.sourceKeyVersion) {
      throw new Error('tenant API-key row no longer uses the expected source version')
    }

    const plaintext = this.decrypt(row.encrypted, row.iv, row.salt, row.tag, row.keyVersion)
    const replacement = this.encrypt(plaintext)
    if (replacement.keyVersion !== this.targetKeyVersion) {
      throw new Error('tenant API-key encryptor did not use the requested target version')
    }

    if (await this.repository.compareAndSwap({ source: row, replacement })) {
      return row.isActive ? 'migrated' : 'migrated_inactive'
    }

    const latest = await this.repository.load(record.id, record.tenantId)
    if (!latest) throw new Error('tenant API-key row disappeared after a concurrent update')
    if (!latest.isActive && !this.includeInactive) return 'inactive_skipped'
    if (effectiveVersion(latest.keyVersion, this.keyRing.legacyVersion) === this.targetKeyVersion) {
      return 'newly_written'
    }
    throw new Error('tenant API-key compare-and-swap conflict requires operator review')
  }
}
