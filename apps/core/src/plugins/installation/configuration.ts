import { randomUUID } from 'node:crypto'

import { PluginManifestSchema, type JsonValue, type PluginManifest } from '@sara/plugin-contracts'
import type { BrokerPorts } from '@sara/plugin-runner'
import { CompiledQuery, type Kysely, type Transaction } from 'kysely'

import { runWithDatabaseTenantContext } from '../../services/DatabaseTenantContext'
import {
  admitPluginSettings,
  isPluginSettingsRevisionConflict,
  nextPluginSettingsRevision,
} from '../permissions/settings'

import type { SqlExecutor } from './hardening'
import type { InstallationStorageActor } from './storage-installer'

/**
 * PLG-L02: platform-admin configuration of ONE installation -- its settings (PLAT-106 M3,
 * `public.plugin_setting`) and its secrets (M4, `public.plugin_secret`) -- plus the two runtime reads
 * an invocation needs: the effective settings and a secret port bound to one run.
 *
 * Same contract as `installation-admin.ts`: every operation is ONE `sara_app` transaction with
 * `app.tenant_id` set to the named tenant (tenant RLS, never a platform-admin bypass), so another
 * tenant's installation is simply not found. Writes run as that tenant's admin role, which the
 * INSERT/UPDATE/DELETE policies require; the route's platform-admin gate is what authorizes it.
 * The database triggers append the `setting.update` / `secret.set` / `secret.delete` audit rows,
 * which name keys only.
 *
 * A secret value is encrypted by Core (`EncryptionService`, general key ring) before it reaches
 * the database and is never returned by any read here: `listSecrets` reports only whether a
 * declared key is configured. At runtime the plaintext goes to the runner broker only, which hands
 * the plugin child an opaque invocation-bound reference and arms its redaction fence.
 */

export type PluginConfigurationRefusalCode =
  | 'invalid_input'
  | 'installation_not_found'
  | 'installation_state_refused'
  | 'no_active_release'
  | 'manifest_invalid'
  | 'settings_rejected'
  | 'settings_revision_conflict'
  | 'secret_not_declared'
  | 'secret_not_found'

/** Nothing changed. `detail` is a bounded code (settings admission), never a value. */
export class PluginConfigurationRefusedError extends Error {
  readonly name = 'PluginConfigurationRefusedError'

  constructor(
    readonly code: PluginConfigurationRefusalCode,
    message: string,
    readonly detail: string | null = null
  ) {
    super(message)
  }
}

/** Core's general cipher (`services/EncryptionService.ts`); injected so tests need no key ring. */
export interface PluginSecretCipher {
  encrypt(plaintext: string): Promise<string>
  decrypt(ciphertext: string): Promise<string>
}

export interface PluginConfigurationDependencies {
  /** A Kysely instance on a `sara_app` connection pool. */
  readonly db: Kysely<any>
  readonly cipher: PluginSecretCipher
  readonly statementTimeoutMs?: number
}

interface InstallationRef {
  readonly tenantId: string
  readonly installationId: string
}

interface WriteInput extends InstallationRef {
  readonly actor: InstallationStorageActor
  readonly correlationId?: string
  readonly requestId?: string
}

export interface PutSettingsInput extends WriteInput {
  readonly values: unknown
  /** The revision the writer last saw; 0 when none exists yet. */
  readonly expectedRevision: number
}

export interface PutSecretInput extends WriteInput {
  readonly key: string
  readonly value: string
}

export interface DeleteSecretInput extends WriteInput {
  readonly key: string
}

export interface SettingsView {
  readonly installationId: string
  readonly releaseId: string
  /** 0 when no revision was ever written. */
  readonly revision: number
  /** The stored values of that revision (`{}` for none). */
  readonly values: Readonly<Record<string, JsonValue>>
  /** The active release's manifest defaults. */
  readonly defaults: Readonly<Record<string, JsonValue>>
  readonly schema: JsonValue
}

export interface SecretStatus {
  readonly key: string
  readonly required: boolean
  readonly usage: readonly string[]
  readonly configured: boolean
  readonly updatedAt: string | null
}

export interface SecretsView {
  readonly installationId: string
  readonly releaseId: string
  readonly secrets: readonly SecretStatus[]
}

export interface SecretWriteResult {
  readonly installationId: string
  readonly key: string
  readonly configured: boolean
  readonly updatedAt: string | null
}

const CANONICAL_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u
const SECRET_KEY = /^[A-Z][A-Z0-9_]+$/u
const ACTOR_TYPES = new Set(['user', 'platform_admin', 'system'])
const MAX_SECRET_BYTES = 8192
const CONFIGURABLE_STATES = new Set(['draft', 'testing', 'active', 'disabled'])

const executorFor =
  (trx: Transaction<any>): SqlExecutor =>
  async <Row>(text: string, values: readonly unknown[] = []) =>
    (await trx.executeQuery<Row>(CompiledQuery.raw(text, [...values]))).rows

const iso = (value: unknown): string =>
  value instanceof Date ? value.toISOString() : String(value)

const refuse = (code: PluginConfigurationRefusalCode, message: string, detail?: string) =>
  new PluginConfigurationRefusedError(code, message, detail ?? null)

const validateRef = (input: InstallationRef): void => {
  if (
    typeof input.tenantId !== 'string' ||
    !CANONICAL_UUID.test(input.tenantId) ||
    typeof input.installationId !== 'string' ||
    !CANONICAL_UUID.test(input.installationId)
  ) {
    throw refuse('invalid_input', 'tenantId and installationId must be canonical lowercase UUIDs')
  }
}

const validateWrite = (input: WriteInput): void => {
  validateRef(input)
  if (
    !input.actor ||
    !ACTOR_TYPES.has(input.actor.type) ||
    typeof input.actor.id !== 'string' ||
    input.actor.id.length < 1 ||
    input.actor.id.length > 200
  ) {
    throw refuse('invalid_input', 'actor must name a type and an id')
  }
  if (input.correlationId !== undefined && !CANONICAL_UUID.test(input.correlationId)) {
    throw refuse('invalid_input', 'correlationId must be a canonical lowercase UUID')
  }
}

const validateSecretKey = (key: unknown): string => {
  if (typeof key !== 'string' || key.length > 160 || !SECRET_KEY.test(key)) {
    throw refuse('invalid_input', 'secret key must match ^[A-Z][A-Z0-9_]+$')
  }
  return key
}

interface ActiveRow {
  readonly state: string
  readonly active_release_id: string | null
  readonly manifest_json: unknown
}

interface ActiveInstallation {
  readonly state: string
  readonly releaseId: string
  readonly manifest: PluginManifest
}

/** The installation and its active release's manifest, under the transaction's tenant RLS. */
const readActive = async (
  execute: SqlExecutor,
  input: InstallationRef,
  lock: boolean
): Promise<ActiveInstallation> => {
  const [row] = await execute<ActiveRow>(
    `SELECT installation.state, publication.active_release_id::text AS active_release_id,
            version.manifest_json
       FROM public.plugin_installation AS installation
       LEFT JOIN public.plugin_publication AS publication
         ON publication.tenant_id = installation.tenant_id
        AND publication.installation_id = installation.id
       LEFT JOIN public.plugin_release AS release
         ON release.tenant_id = publication.tenant_id
        AND release.installation_id = publication.installation_id
        AND release.id = publication.active_release_id
       LEFT JOIN public.plugin_version AS version
         ON version.id = release.plugin_version_id AND version.plugin_id = release.plugin_id
      WHERE installation.tenant_id = $1::uuid AND installation.id = $2::uuid
      ${lock ? 'FOR UPDATE OF installation' : ''}`,
    [input.tenantId, input.installationId]
  )
  if (!row) {
    throw refuse(
      'installation_not_found',
      `installation ${input.installationId} is not visible to tenant ${input.tenantId}`
    )
  }
  if (row.active_release_id === null) {
    throw refuse('no_active_release', 'installation has no active release to configure against')
  }
  const manifest = PluginManifestSchema.safeParse(row.manifest_json)
  if (!manifest.success) {
    throw refuse('manifest_invalid', 'active release manifest is not a valid manifest')
  }
  return { state: row.state, releaseId: row.active_release_id, manifest: manifest.data }
}

const requireConfigurable = (active: ActiveInstallation): void => {
  if (!CONFIGURABLE_STATES.has(active.state)) {
    throw refuse('installation_state_refused', `installation is ${active.state}`)
  }
}

interface SettingRow {
  readonly revision: string | number
  readonly values_json: Record<string, JsonValue>
}

/** The latest admitted settings revision of an installation, `null` when none exists. */
export const readLatestSettings = async (
  execute: SqlExecutor,
  input: InstallationRef
): Promise<{ revision: number; values: Record<string, JsonValue> } | null> => {
  const [row] = await execute<SettingRow>(
    `SELECT revision, values_json FROM public.plugin_setting
      WHERE tenant_id = $1::uuid AND installation_id = $2::uuid
      ORDER BY revision DESC LIMIT 1`,
    [input.tenantId, input.installationId]
  )
  return row ? { revision: Number(row.revision), values: row.values_json } : null
}

/**
 * What a plugin sees as `invocation.settings`: the manifest defaults overlaid by the stored
 * revision, restricted to keys that are not declared secrets (admission already refuses those; this
 * is the second fence for a revision written against an older manifest).
 */
export const effectiveSettings = (
  manifest: Pick<PluginManifest, 'settings' | 'secrets'>,
  stored: Readonly<Record<string, JsonValue>> | null
): Record<string, JsonValue> => {
  const secretKeys = new Set(manifest.secrets.map(({ key }) => key.toLowerCase()))
  const merged: Record<string, JsonValue> = { ...manifest.settings.defaults, ...(stored ?? {}) }
  for (const key of Object.keys(merged)) {
    if (secretKeys.has(key.toLowerCase())) delete merged[key]
  }
  return merged
}

interface SecretRow {
  readonly secret_key: string
  readonly updated_at: Date | string
}

export class PluginConfigurationService {
  constructor(private readonly dependencies: PluginConfigurationDependencies) {}

  async getSettings(input: InstallationRef): Promise<SettingsView> {
    validateRef(input)
    return this.transaction(input, null, async (execute) => {
      const active = await readActive(execute, input, false)
      const latest = await readLatestSettings(execute, input)
      return {
        installationId: input.installationId,
        releaseId: active.releaseId,
        revision: latest?.revision ?? 0,
        values: latest?.values ?? {},
        defaults: active.manifest.settings.defaults,
        schema: active.manifest.settings.schema as JsonValue,
      }
    })
  }

  async putSettings(input: PutSettingsInput): Promise<SettingsView> {
    validateWrite(input)
    if (!Number.isSafeInteger(input.expectedRevision) || input.expectedRevision < 0) {
      throw refuse('invalid_input', 'expectedRevision must be a non-negative integer')
    }
    try {
      return await this.transaction(input, 'admin', async (execute) => {
        const active = await readActive(execute, input, true)
        requireConfigurable(active)
        const admission = admitPluginSettings(active.manifest, input.values)
        if (!admission.ok) {
          throw refuse('settings_rejected', 'settings were not admitted', admission.code)
        }
        const latest = await readLatestSettings(execute, input)
        if ((latest?.revision ?? 0) !== input.expectedRevision) {
          throw refuse(
            'settings_revision_conflict',
            `settings are at revision ${latest?.revision ?? 0}, not ${input.expectedRevision}`
          )
        }
        const revision = nextPluginSettingsRevision(input.expectedRevision)
        await execute(
          `INSERT INTO public.plugin_setting
             (tenant_id, installation_id, revision, release_id, values_json, created_by_actor_id)
           VALUES ($1::uuid, $2::uuid, $3, $4::uuid, $5::jsonb, $6)`,
          [
            input.tenantId,
            input.installationId,
            revision,
            active.releaseId,
            JSON.stringify(admission.values),
            input.actor.id,
          ]
        )
        return {
          installationId: input.installationId,
          releaseId: active.releaseId,
          revision,
          values: admission.values,
          defaults: active.manifest.settings.defaults,
          schema: active.manifest.settings.schema as JsonValue,
        }
      })
    } catch (error) {
      if (isPluginSettingsRevisionConflict(error)) {
        throw refuse('settings_revision_conflict', 'another writer stored this revision first')
      }
      throw error
    }
  }

  async listSecrets(input: InstallationRef): Promise<SecretsView> {
    validateRef(input)
    return this.transaction(input, null, async (execute) => {
      const active = await readActive(execute, input, false)
      // Never selects ciphertext: status only.
      const rows = await execute<SecretRow>(
        `SELECT secret_key, updated_at FROM public.plugin_secret
          WHERE tenant_id = $1::uuid AND installation_id = $2::uuid`,
        [input.tenantId, input.installationId]
      )
      const stored = new Map(rows.map((row) => [row.secret_key, iso(row.updated_at)]))
      return {
        installationId: input.installationId,
        releaseId: active.releaseId,
        secrets: active.manifest.secrets.map((declaration) => ({
          key: declaration.key,
          required: declaration.required,
          usage: [...declaration.usage],
          configured: stored.has(declaration.key),
          updatedAt: stored.get(declaration.key) ?? null,
        })),
      }
    })
  }

  async putSecret(input: PutSecretInput): Promise<SecretWriteResult> {
    validateWrite(input)
    const key = validateSecretKey(input.key)
    if (
      typeof input.value !== 'string' ||
      input.value.length === 0 ||
      Buffer.byteLength(input.value, 'utf8') > MAX_SECRET_BYTES
    ) {
      throw refuse(
        'invalid_input',
        `secret value must be a non-empty string of at most ${MAX_SECRET_BYTES} bytes`
      )
    }
    return this.transaction(input, 'admin', async (execute) => {
      const active = await readActive(execute, input, true)
      requireConfigurable(active)
      if (!active.manifest.secrets.some((declaration) => declaration.key === key)) {
        throw refuse('secret_not_declared', `the active release declares no secret ${key}`)
      }
      const ciphertext = await this.dependencies.cipher.encrypt(input.value)
      const [row] = await execute<{ updated_at: Date | string }>(
        `INSERT INTO public.plugin_secret
           (tenant_id, installation_id, secret_key, ciphertext, created_by_actor_id,
            updated_by_actor_id)
         VALUES ($1::uuid, $2::uuid, $3, $4, $5, $5)
         ON CONFLICT (tenant_id, installation_id, secret_key) DO UPDATE
           SET ciphertext = EXCLUDED.ciphertext,
               updated_by_actor_id = EXCLUDED.updated_by_actor_id,
               updated_at = pg_catalog.now()
         RETURNING updated_at`,
        [input.tenantId, input.installationId, key, ciphertext, input.actor.id]
      )
      return {
        installationId: input.installationId,
        key,
        configured: true,
        updatedAt: row ? iso(row.updated_at) : null,
      }
    })
  }

  async deleteSecret(input: DeleteSecretInput): Promise<SecretWriteResult> {
    validateWrite(input)
    const key = validateSecretKey(input.key)
    return this.transaction(input, 'admin', async (execute) => {
      const active = await readActive(execute, input, true)
      if (active.state === 'uninstalled') {
        throw refuse('installation_state_refused', 'installation is uninstalled')
      }
      const deleted = await execute<{ id: string }>(
        `DELETE FROM public.plugin_secret
          WHERE tenant_id = $1::uuid AND installation_id = $2::uuid AND secret_key = $3
          RETURNING id::text AS id`,
        [input.tenantId, input.installationId, key]
      )
      if (deleted.length === 0) {
        throw refuse('secret_not_found', `no secret ${key} is stored for this installation`)
      }
      return { installationId: input.installationId, key, configured: false, updatedAt: null }
    })
  }

  /** The effective settings an invocation of this installation's active release receives. */
  async readRunSettings(
    input: InstallationRef,
    manifest: Pick<PluginManifest, 'settings' | 'secrets'>
  ): Promise<Record<string, JsonValue>> {
    validateRef(input)
    return this.transaction(input, null, async (execute) =>
      effectiveSettings(manifest, (await readLatestSettings(execute, input))?.values ?? null)
    )
  }

  /**
   * The runner's secret port for ONE run of `handlerKey` on this installation. It answers only for
   * the bound tenant and installation, only for a key the active manifest declares, and only when
   * `handlerKey` is in that declaration's `usage`; everything else is `null` (the broker reports
   * `PLUGIN_SECRET_MISSING`), never a value of another key or installation. The permission check
   * (`secrets.get`, deny wins, epoch) has already run in the broker before this is asked.
   */
  secretPortFor(binding: {
    readonly tenantId: string
    readonly installationId: string
    readonly handlerKey: string
    readonly manifest: Pick<PluginManifest, 'secrets'>
  }): BrokerPorts['secrets'] {
    validateRef(binding)
    const allowed = new Set(
      binding.manifest.secrets
        .filter((declaration) => declaration.usage.includes(binding.handlerKey))
        .map((declaration) => declaration.key)
    )
    return {
      get: async ({ subject, key }) => {
        if (
          subject.tenantId !== binding.tenantId ||
          subject.installationId !== binding.installationId ||
          !allowed.has(key)
        ) {
          return null
        }
        const ciphertext = await this.transaction(binding, null, async (execute) => {
          const [row] = await execute<{ ciphertext: string }>(
            `SELECT ciphertext FROM public.plugin_secret
              WHERE tenant_id = $1::uuid AND installation_id = $2::uuid AND secret_key = $3`,
            [binding.tenantId, binding.installationId, key]
          )
          return row?.ciphertext ?? null
        })
        if (ciphertext === null) return null
        return { value: await this.dependencies.cipher.decrypt(ciphertext) }
      },
    }
  }

  private async transaction<T>(
    input: InstallationRef & {
      readonly correlationId?: string
      readonly requestId?: string
      readonly actor?: InstallationStorageActor
    },
    tenantRole: 'admin' | null,
    body: (execute: SqlExecutor) => Promise<T>
  ): Promise<T> {
    return runWithDatabaseTenantContext(
      { tenantId: input.tenantId, isPlatformAdmin: false, tenantRole },
      () =>
        this.dependencies.db.transaction().execute(async (trx) => {
          const execute = executorFor(trx)
          await execute(
            `SELECT pg_catalog.set_config('app.correlation_id', $1, true),
                    pg_catalog.set_config('app.request_id', $2, true),
                    pg_catalog.set_config('app.actor_id', $3, true),
                    pg_catalog.set_config('statement_timeout', $4, true)`,
            [
              input.correlationId ?? randomUUID(),
              input.requestId ?? '',
              input.actor?.id ?? '',
              String(this.dependencies.statementTimeoutMs ?? 30_000),
            ]
          )
          return body(execute)
        })
    )
  }
}
