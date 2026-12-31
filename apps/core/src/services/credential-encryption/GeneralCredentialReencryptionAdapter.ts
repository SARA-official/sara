import { sql, type Kysely } from 'kysely'

import { getDatabase, type Database } from '../../config/database'
import { getGeneralEncryptionKeyRing, type VersionedKeyRing } from '../../security/VersionedKeyRing'
import {
  encryptionService,
  parseGeneralCiphertextEnvelope,
  type GeneralCiphertextEnvelope,
} from '../EncryptionService'
import {
  assertGeneralInvitationCipherKeyRingAuthority,
  decryptTenantBootstrapInvitationToken,
  encryptTenantBootstrapInvitationToken,
  type GeneralInvitationCipher,
} from '../TenantBootstrapInvitationCipher'
import type {
  CredentialRecordReference,
  CredentialReencryptionAdapter,
  CredentialReencryptionPage,
  ReencryptionOutcome,
} from './CredentialReencryptionService'

export type GeneralCredentialStoreKey =
  | 'integration_secret.payload'
  | 'integration_oauth_client_config.client_secret'
  | 'integration_telegram_tenant_credential.payload'
  | 'tenant_bootstrap_operation.invitation_token'
  | 'user_settings.legacy_provider_value'

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu
const INVALID_ENVELOPE_VERSION = 'invalid-envelope'

export interface GeneralCredentialCiphertextRow {
  id: string
  tenantId: string | null
  ciphertext: string
  isActive: boolean
}

export interface GeneralCredentialDiscoveryPage {
  rows: GeneralCredentialCiphertextRow[]
  nextCursor: Record<string, unknown> | null
}

export interface GeneralCredentialReencryptionRepository {
  discover(input: {
    storeKey: GeneralCredentialStoreKey
    tenantId: string | null
    afterId: string | null
    limit: number
  }): Promise<GeneralCredentialDiscoveryPage>
  load(input: {
    storeKey: GeneralCredentialStoreKey
    id: string
    tenantId: string | null
  }): Promise<GeneralCredentialCiphertextRow | null>
  compareAndSwap(input: {
    storeKey: GeneralCredentialStoreKey
    source: GeneralCredentialCiphertextRow
    replacement: string
    includeInactive?: boolean
  }): Promise<boolean>
}

function cursorId(cursor: Record<string, unknown>): string | null {
  if (Object.keys(cursor).length === 0) return null
  const id = cursor.after_id
  if (typeof id !== 'string' || !UUID_PATTERN.test(id)) {
    throw new Error('general credential re-encryption cursor is invalid')
  }
  return id
}

function envelopeVersion(ciphertext: string, legacyVersion: string | null): string {
  const envelope = parseGeneralCiphertextEnvelope(ciphertext)
  if (envelope) return envelope.keyVersion
  if (!legacyVersion) throw new Error('legacy general credential has no designated legacy key')
  return legacyVersion
}

function discoveryVersion(ciphertext: string, legacyVersion: string | null): string {
  try {
    return envelopeVersion(ciphertext, legacyVersion)
  } catch {
    return INVALID_ENVELOPE_VERSION
  }
}

function rowFromResult(row: {
  id: string
  tenant_id: string | null
  ciphertext: string
  is_active: boolean
}): GeneralCredentialCiphertextRow {
  return {
    id: row.id,
    tenantId: row.tenant_id,
    ciphertext: row.ciphertext,
    isActive: row.is_active,
  }
}

export class KyselyGeneralCredentialReencryptionRepository implements GeneralCredentialReencryptionRepository {
  constructor(private readonly db: Kysely<Database> = getDatabase()) {}

  async discover(input: {
    storeKey: GeneralCredentialStoreKey
    tenantId: string | null
    afterId: string | null
    limit: number
  }): Promise<GeneralCredentialDiscoveryPage> {
    const rows = await this.selectRows(input.storeKey, input.tenantId, input.afterId, input.limit)
    const last = rows.at(-1)
    return {
      rows,
      nextCursor: rows.length === input.limit && last ? { after_id: last.id } : null,
    }
  }

  async load(input: {
    storeKey: GeneralCredentialStoreKey
    id: string
    tenantId: string | null
  }): Promise<GeneralCredentialCiphertextRow | null> {
    const rows = await this.selectRows(input.storeKey, input.tenantId, null, 1, input.id)
    return rows[0] ?? null
  }

  async compareAndSwap(input: {
    storeKey: GeneralCredentialStoreKey
    source: GeneralCredentialCiphertextRow
    replacement: string
    includeInactive?: boolean
  }): Promise<boolean> {
    const { source } = input
    const inactiveToo = input.includeInactive === true
    let result
    switch (input.storeKey) {
      case 'integration_secret.payload':
        result = await sql<{ id: string }>`
          UPDATE public.integration_secret secret
             SET secret_ciphertext = CASE WHEN secret.secret_ciphertext LIKE 'caldav:v1:%'
                   THEN 'caldav:v1:' || ${input.replacement} ELSE ${input.replacement} END, updated_at = now()
            FROM public.integration_account account
           WHERE secret.id = ${source.id}::uuid
             AND secret.integration_account_id = account.id
             AND account.tenant_id = ${source.tenantId}::uuid
             AND (${inactiveToo}::boolean OR account.status = 'active')
             AND regexp_replace(secret.secret_ciphertext, '^caldav:v1:', '') = ${source.ciphertext}
          RETURNING secret.id::text
        `.execute(this.db)
        break
      case 'integration_oauth_client_config.client_secret':
        result = await sql<{ id: string }>`
          UPDATE public.integration_oauth_client_config
             SET client_secret_ciphertext = ${input.replacement}, updated_at = now()
           WHERE id = ${source.id}::uuid
             AND tenant_id IS NOT DISTINCT FROM ${source.tenantId}::uuid
             AND (${inactiveToo}::boolean OR (scope = 'tenant' AND tenant_id IS NOT NULL AND is_active = true))
             AND client_secret_ciphertext = ${source.ciphertext}
          RETURNING id::text
        `.execute(this.db)
        break
      case 'integration_telegram_tenant_credential.payload':
        result = await sql<{ id: string }>`
          UPDATE public.integration_telegram_tenant_credential
             SET secret_ciphertext = ${input.replacement}, updated_at = now()
           WHERE id = ${source.id}::uuid
             AND tenant_id = ${source.tenantId}::uuid
             AND (${inactiveToo}::boolean OR is_active = true)
             AND secret_ciphertext = ${source.ciphertext}
          RETURNING id::text
        `.execute(this.db)
        break
      case 'tenant_bootstrap_operation.invitation_token':
        result = await sql<{ id: string }>`
          UPDATE public.tenant_bootstrap_operation
             SET invitation_token_ciphertext = ${input.replacement}, updated_at = now()
           WHERE id = ${source.id}::uuid
             AND tenant_id IS NOT DISTINCT FROM ${source.tenantId}::uuid
             AND invitation_token_ciphertext = ${source.ciphertext}
             AND (
               ${inactiveToo}::boolean
               OR (
                 invitation_claimed_at IS NULL
                 AND (invitation_expires_at IS NULL OR invitation_expires_at > now())
               )
             )
          RETURNING id::text
        `.execute(this.db)
        break
      case 'user_settings.legacy_provider_value':
        // No application code reads or writes this column. Only a pgcrypto value that decrypts
        // with a ring key is rewritten; the flag and the JSON value column stay untouched.
        result = await sql<{ id: string }>`
          UPDATE public.user_settings
             SET value_encrypted = ${input.replacement}, updated_at = now()
           WHERE id = ${source.id}::uuid
             AND tenant_id = ${source.tenantId}::uuid
             AND value_encrypted = ${source.ciphertext}
          RETURNING id::text
        `.execute(this.db)
        break
    }
    return result.rows.length === 1
  }

  private async selectRows(
    storeKey: GeneralCredentialStoreKey,
    tenantId: string | null,
    afterId: string | null,
    limit: number,
    exactId: string | null = null
  ): Promise<GeneralCredentialCiphertextRow[]> {
    let result
    switch (storeKey) {
      case 'integration_secret.payload':
        result = await sql<{
          id: string
          tenant_id: string
          ciphertext: string
          is_active: boolean
        }>`
          SELECT secret.id::text,
                 account.tenant_id::text,
                 regexp_replace(secret.secret_ciphertext, '^caldav:v1:', '') AS ciphertext,
                 (account.status = 'active') AS is_active
            FROM public.integration_secret secret
            JOIN public.integration_account account ON account.id = secret.integration_account_id
           WHERE (${tenantId}::uuid IS NULL OR account.tenant_id = ${tenantId}::uuid)
             AND (${exactId}::uuid IS NULL OR secret.id = ${exactId}::uuid)
             AND (${afterId}::uuid IS NULL OR secret.id > ${afterId}::uuid)
           ORDER BY secret.id
           LIMIT ${limit}
        `.execute(this.db)
        break
      case 'integration_oauth_client_config.client_secret':
        result = await sql<{
          id: string
          tenant_id: string | null
          ciphertext: string
          is_active: boolean
        }>`
          SELECT id::text,
                 tenant_id::text,
                 client_secret_ciphertext AS ciphertext,
                 (scope = 'tenant' AND tenant_id IS NOT NULL AND is_active) AS is_active
            FROM public.integration_oauth_client_config
           WHERE (${tenantId}::uuid IS NULL OR tenant_id = ${tenantId}::uuid)
             AND (${exactId}::uuid IS NULL OR id = ${exactId}::uuid)
             AND (${afterId}::uuid IS NULL OR id > ${afterId}::uuid)
           ORDER BY id
           LIMIT ${limit}
        `.execute(this.db)
        break
      case 'integration_telegram_tenant_credential.payload':
        result = await sql<{
          id: string
          tenant_id: string
          ciphertext: string
          is_active: boolean
        }>`
          SELECT id::text, tenant_id::text, secret_ciphertext AS ciphertext, is_active
            FROM public.integration_telegram_tenant_credential
           WHERE (${tenantId}::uuid IS NULL OR tenant_id = ${tenantId}::uuid)
             AND (${exactId}::uuid IS NULL OR id = ${exactId}::uuid)
             AND (${afterId}::uuid IS NULL OR id > ${afterId}::uuid)
           ORDER BY id
           LIMIT ${limit}
        `.execute(this.db)
        break
      case 'tenant_bootstrap_operation.invitation_token':
        result = await sql<{
          id: string
          tenant_id: string | null
          ciphertext: string
          is_active: boolean
        }>`
          SELECT id::text,
                 tenant_id::text,
                 invitation_token_ciphertext AS ciphertext,
                 (
                   invitation_claimed_at IS NULL
                   AND (invitation_expires_at IS NULL OR invitation_expires_at > now())
                 ) AS is_active
            FROM public.tenant_bootstrap_operation
           WHERE invitation_token_ciphertext IS NOT NULL
             AND (${tenantId}::uuid IS NULL OR tenant_id = ${tenantId}::uuid)
             AND (${exactId}::uuid IS NULL OR id = ${exactId}::uuid)
             AND (${afterId}::uuid IS NULL OR id > ${afterId}::uuid)
           ORDER BY id
           LIMIT ${limit}
        `.execute(this.db)
        break
      case 'user_settings.legacy_provider_value':
        result = await sql<{
          id: string
          tenant_id: string
          ciphertext: string
          is_active: boolean
        }>`
          SELECT id::text, tenant_id::text, value_encrypted AS ciphertext, true AS is_active
            FROM public.user_settings
           WHERE value_encrypted IS NOT NULL
             AND btrim(value_encrypted) <> ''
             AND (${tenantId}::uuid IS NULL OR tenant_id = ${tenantId}::uuid)
             AND (${exactId}::uuid IS NULL OR id = ${exactId}::uuid)
             AND (${afterId}::uuid IS NULL OR id > ${afterId}::uuid)
           ORDER BY id
           LIMIT ${limit}
        `.execute(this.db)
        break
    }
    return result.rows.map(rowFromResult)
  }
}

interface GeneralCredentialReencryptionAdapterOptions {
  storeKey: GeneralCredentialStoreKey
  sourceKeyVersion: string
  targetKeyVersion: string
  /** Opt-in: also rotate inactive rows, which otherwise keep the retiring key version. */
  includeInactive?: boolean
  repository?: GeneralCredentialReencryptionRepository
  keyRing?: VersionedKeyRing
  cipher?: GeneralInvitationCipher
}

export class GeneralCredentialReencryptionAdapter implements CredentialReencryptionAdapter {
  readonly domain = 'general' as const
  readonly storeKey: GeneralCredentialStoreKey
  readonly sourceKeyVersion: string
  readonly targetKeyVersion: string
  private readonly includeInactive: boolean
  private readonly repository: GeneralCredentialReencryptionRepository
  private readonly keyRing: VersionedKeyRing
  private readonly cipher: GeneralInvitationCipher

  constructor(options: GeneralCredentialReencryptionAdapterOptions) {
    this.storeKey = options.storeKey
    this.includeInactive = options.includeInactive ?? false
    this.sourceKeyVersion = options.sourceKeyVersion
    this.targetKeyVersion = options.targetKeyVersion
    this.repository = options.repository ?? new KyselyGeneralCredentialReencryptionRepository()
    this.keyRing = options.keyRing ?? getGeneralEncryptionKeyRing()
    this.cipher = options.cipher ?? encryptionService
    assertGeneralInvitationCipherKeyRingAuthority(this.cipher, this.keyRing)
    if (this.keyRing.activeVersion !== this.targetKeyVersion) {
      throw new Error('general credential target version is not the active write key')
    }
    this.keyRing.keyForVersion(this.sourceKeyVersion)
    if (this.sourceKeyVersion === this.targetKeyVersion) {
      throw new Error('general credential source and target versions must differ')
    }
  }

  async discoverPage(input: {
    tenantId: string | null
    cursor: Record<string, unknown>
    limit: number
  }): Promise<CredentialReencryptionPage> {
    const page = await this.repository.discover({
      storeKey: this.storeKey,
      tenantId: input.tenantId,
      afterId: cursorId(input.cursor),
      limit: input.limit,
    })
    return {
      records: page.rows
        .map((row) => ({
          row,
          version: discoveryVersion(row.ciphertext, this.keyRing.legacyVersion),
        }))
        .filter(({ version }) => version !== this.targetKeyVersion)
        .map(({ row, version }) => ({
          id: row.id,
          tenantId: row.tenantId,
          sourceVersion: version === this.sourceKeyVersion ? nullIfLegacy(row.ciphertext) : version,
        })),
      nextCursor: page.nextCursor,
    }
  }

  /** Read every page, including the active version, without changing any credentials. */
  async inventory(tenantId: string, limit: number): Promise<Record<string, number>> {
    const versions: Record<string, number> = Object.create(null)
    let afterId: string | null = null
    for (;;) {
      const page = await this.repository.discover({ storeKey: this.storeKey, tenantId, afterId, limit })
      for (const row of page.rows) {
        const version = parseGeneralCiphertextEnvelope(row.ciphertext)?.keyVersion ?? 'unversioned'
        versions[version] = (versions[version] ?? 0) + 1
      }
      if (!page.nextCursor) return versions
      afterId = cursorId(page.nextCursor)
    }
  }

  async reencrypt(record: CredentialRecordReference): Promise<ReencryptionOutcome> {
    const row = await this.repository.load({
      storeKey: this.storeKey,
      id: record.id,
      tenantId: record.tenantId,
    })
    if (!row) throw new Error('general credential row disappeared during re-encryption')
    if (row.tenantId !== record.tenantId) {
      throw new Error('general credential row escaped its discovered tenant scope')
    }
    if (!row.isActive && !this.includeInactive) return 'inactive_skipped'
    const currentVersion = envelopeVersion(row.ciphertext, this.keyRing.legacyVersion)
    if (currentVersion === this.targetKeyVersion) return 'newly_written'
    if (currentVersion !== this.sourceKeyVersion) {
      throw new Error('general credential row no longer uses the expected source version')
    }

    const plaintext = await this.decrypt(row.ciphertext)
    const replacement = await this.encrypt(plaintext)
    const envelope = parseGeneralCiphertextEnvelope(replacement)
    if (!envelope || envelope.keyVersion !== this.targetKeyVersion) {
      throw new Error('general credential encryptor did not use the requested target version')
    }
    if (
      await this.repository.compareAndSwap({
        storeKey: this.storeKey,
        source: row,
        replacement,
        includeInactive: this.includeInactive,
      })
    ) {
      return row.isActive ? 'migrated' : 'migrated_inactive'
    }

    const latest = await this.repository.load({
      storeKey: this.storeKey,
      id: record.id,
      tenantId: record.tenantId,
    })
    if (!latest) throw new Error('general credential row disappeared after a concurrent update')
    if (!latest.isActive && !this.includeInactive) return 'inactive_skipped'
    if (envelopeVersion(latest.ciphertext, this.keyRing.legacyVersion) === this.targetKeyVersion) {
      return 'newly_written'
    }
    throw new Error('general credential compare-and-swap conflict requires operator review')
  }

  private decrypt(ciphertext: string): Promise<string> {
    return this.storeKey === 'tenant_bootstrap_operation.invitation_token'
      ? decryptTenantBootstrapInvitationToken(ciphertext, this.cipher, this.keyRing)
      : this.cipher.decrypt(ciphertext)
  }

  private encrypt(plaintext: string): Promise<string> {
    return this.storeKey === 'tenant_bootstrap_operation.invitation_token'
      ? encryptTenantBootstrapInvitationToken(plaintext, this.cipher, this.keyRing)
      : this.cipher.encrypt(plaintext)
  }
}

function nullIfLegacy(ciphertext: string): string | null {
  return parseGeneralCiphertextEnvelope(ciphertext)?.keyVersion ?? null
}

export function parseGeneralCredentialEnvelope(
  ciphertext: string
): GeneralCiphertextEnvelope | null {
  return parseGeneralCiphertextEnvelope(ciphertext)
}
