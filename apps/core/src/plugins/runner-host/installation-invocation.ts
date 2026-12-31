import { createHash, randomUUID } from 'node:crypto'

import { PluginManifestSchema, type JsonValue } from '@sara/plugin-contracts'
import { CompiledQuery, type Kysely, type Transaction } from 'kysely'

import { runWithDatabaseTenantContext } from '../../services/DatabaseTenantContext'
import type { PluginConfigurationService } from '../installation/configuration'
import { createDirectoryBundleReader } from '../installation/migration-source'
import { resolveBundleStoreRoot } from '../installation/release-lifecycle'

import { PluginClaimGrantsRefusedError, type ClaimInvocationType } from './claim'
import { runDevelopmentPluginOnce, type DevelopmentPluginRun } from './index'
import type { InstallationRunnerAuthority } from './installation-authority'
import { createInstallationNetworkPorts } from './network-ports'
import {
  DEVELOPMENT_RUNNER_ID,
  PluginBundleNotBuiltError,
  type DevelopmentPluginIdentity,
} from './release-bundle'

/**
 * D2: invoke one handler of an INSTALLED plugin, bound to its real rows.
 *
 * 1. Under the named tenant's RLS (`sara_app`, `app.tenant_id`, never a platform-admin bypass) read
 *    the installation, its publication, the active release and that release's plugin version. An
 *    installation of another tenant is simply not found.
 * 2. Serve only `installation.state = 'active'` whose publication points at an `eligible` release of
 *    a `released` version; the handler must be declared by that version's manifest.
 * 3. Read the bundle from the release bundle store (`<store>/sha256/<bundle_sha256>`,
 *    `resolveBundleStoreRoot`), never from the source tree, and refuse it unless its `manifest.json`
 *    bytes hash to the `manifest_sha256` registration recorded.
 * 4. Run it through `runDevelopmentPluginOnce` with the real tenant/installation/plugin/version/
 *    release ids and the store-backed installation authority (claim grants and epoch from PLAT-106,
 *    deny-wins reauthorization, minted storage).
 * 5. Append one `plugin_audit` row per invocation that reached a visible installation: `succeeded`
 *    (the attempt succeeded), `failed` (it ran and did not succeed, or the bundle was unavailable),
 *    or `denied` (a state, handler, integrity or claim refusal).
 *
 * Every refusal carries a bounded code; no error message, database text or host path is returned.
 */

export const INSTALLATION_INVOCATION_AUDIT_OPERATION = 'plugin.invocation.run'

export type InstallationInvocationRefusalCode =
  | 'invalid_input'
  | 'installation_not_found'
  | 'installation_not_active'
  | 'no_active_release'
  | 'release_not_eligible'
  | 'plugin_version_not_released'
  | 'manifest_invalid'
  | 'unknown_handler'
  | 'bundle_store_unavailable'
  | 'bundle_unavailable'
  | 'bundle_integrity_failed'
  | 'claim_refused'
  | 'invocation_type_not_declared'

/** Nothing ran. `message` is for the server log only. */
export class InstallationInvocationRefusedError extends Error {
  readonly name = 'InstallationInvocationRefusedError'

  constructor(
    readonly code: InstallationInvocationRefusalCode,
    message: string
  ) {
    super(message)
  }
}

export interface InstallationInvocationDependencies {
  /** A Kysely instance on a `sara_app` connection pool. */
  readonly db: Kysely<any>
  /** `SARA_PLUGIN_BUNDLE_STORE_DIR`; `null` when no store is configured (503). */
  readonly bundleStoreRoot: string | null
  /** The store-backed authority (`composeInstallationRunnerAuthority`), composed lazily. */
  readonly runnerAuthority: () => InstallationRunnerAuthority
  /** Test seam: defaults to `runDevelopmentPluginOnce`. */
  readonly run?: typeof runDevelopmentPluginOnce
  readonly statementTimeoutMs?: number
  /**
   * PLG-L02: the installation's settings and secrets. Present, the run receives the effective
   * settings as `invocation.settings` and a secret port bound to this installation and handler.
   * Absent, settings are `{}` and every secret is refused, as before.
   */
  readonly configuration?: Pick<PluginConfigurationService, 'readRunSettings' | 'secretPortFor'>
}

export interface InvokeInstallationInput {
  readonly tenantId: string
  readonly installationId: string
  readonly handler: string
  readonly input: JsonValue
  readonly actor: { readonly type: 'platform_admin' | 'user' | 'system'; readonly id: string }
  readonly requestId?: string
  /**
   * T2: `'core_event'` for an event-triggered run; `'ui_request'` for a surface's call through
   * `routes/plugins-ui-surface-invoke.ts`; `'test'` (the default) otherwise.
   */
  readonly invocationType?: ClaimInvocationType
}

export interface InstallationInvocationResult {
  readonly tenantId: string
  readonly installationId: string
  readonly pluginId: string
  readonly pluginSlug: string
  readonly pluginVersionId: string
  readonly version: string
  readonly releaseId: string
  readonly permissionEpoch: number
  readonly handlerKey: string
  readonly runnerId: string
  readonly outcome: DevelopmentPluginRun['outcome']
}

const CANONICAL_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u
const HANDLER_KEY = /^[a-z][a-z0-9_-]*(\.[a-z0-9_-]+)*$/u
const MAX_LOG_MESSAGE = 500

interface PublicationRow {
  readonly installation_id: string
  readonly plugin_id: string
  readonly state: string
  readonly permission_epoch: string | number
  readonly active_release_id: string | null
  readonly release_status: string | null
  readonly plugin_version_id: string | null
  readonly version_id: string | null
  readonly version: string | null
  readonly version_status: string | null
  readonly bundle_ref: string | null
  readonly bundle_sha256: string | null
  readonly manifest_json: unknown
  readonly manifest_sha256: string | null
}

/** A visible installation: a refusal past this point is audited. */
interface Auditable {
  readonly pluginId: string
  readonly pluginVersionId: string | null
  readonly releaseId: string | null
}

class Refusal extends Error {
  constructor(
    readonly code: InstallationInvocationRefusalCode,
    message: string,
    readonly auditable: Auditable | null,
    readonly result: 'denied' | 'failed' = 'denied'
  ) {
    super(message)
  }
}

const sha256Hex = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex')

const truncate = (text: string): string =>
  text.length > MAX_LOG_MESSAGE ? `${text.slice(0, MAX_LOG_MESSAGE)}…` : text

const executorFor =
  (trx: Transaction<any>) =>
  async <Row>(text: string, values: readonly unknown[] = []): Promise<Row[]> =>
    (await trx.executeQuery<Row>(CompiledQuery.raw(text, [...values]))).rows

const PUBLICATION_SELECT = `
  SELECT installation.id::text AS installation_id, installation.plugin_id::text AS plugin_id,
         installation.state, installation.permission_epoch,
         publication.active_release_id::text AS active_release_id,
         release.status AS release_status, release.plugin_version_id::text AS plugin_version_id,
         version.id::text AS version_id, version.version, version.release_status AS version_status,
         version.bundle_ref, version.bundle_sha256, version.manifest_json,
         version.validation_report_json->>'manifest_sha256' AS manifest_sha256
    FROM public.plugin_installation AS installation
    LEFT JOIN public.plugin_publication AS publication
      ON publication.tenant_id = installation.tenant_id
     AND publication.installation_id = installation.id
    LEFT JOIN public.plugin_release AS release
      ON release.tenant_id = publication.tenant_id
     AND release.installation_id = publication.installation_id
     AND release.id = publication.active_release_id
    LEFT JOIN public.plugin_version AS version
      ON version.id = release.plugin_version_id
     AND version.plugin_id = release.plugin_id
     AND version.bundle_sha256 = release.bundle_sha256
   WHERE installation.tenant_id = $1::uuid AND installation.id = $2::uuid`

export class InstallationInvocationService {
  constructor(private readonly dependencies: InstallationInvocationDependencies) {}

  async invoke(input: InvokeInstallationInput): Promise<InstallationInvocationResult> {
    if (!CANONICAL_UUID.test(input.tenantId) || !CANONICAL_UUID.test(input.installationId)) {
      throw new InstallationInvocationRefusedError('invalid_input', 'ids must be canonical UUIDs')
    }
    if (
      typeof input.handler !== 'string' ||
      input.handler.length > 160 ||
      !HANDLER_KEY.test(input.handler)
    ) {
      throw new InstallationInvocationRefusedError('invalid_input', 'handler is not a handler key')
    }
    if (
      input.invocationType !== undefined &&
      input.invocationType !== 'test' &&
      input.invocationType !== 'core_event' &&
      input.invocationType !== 'ui_request'
    ) {
      throw new InstallationInvocationRefusedError('invalid_input', 'unsupported invocation type')
    }
    const correlationId = randomUUID()
    let prepared: Awaited<ReturnType<InstallationInvocationService['prepare']>>
    try {
      prepared = await this.prepare(input)
    } catch (error) {
      if (error instanceof Refusal) {
        if (error.auditable !== null) {
          await this.audit(input, correlationId, error.result, error.auditable, {
            code: error.code,
            handler: input.handler,
            message: truncate(error.message),
          })
        }
        throw new InstallationInvocationRefusedError(error.code, error.message)
      }
      throw error
    }

    const { identity, bundleRoot, auditable, permissionEpoch, manifest } = prepared
    const configuration = this.dependencies.configuration
    let run: DevelopmentPluginRun
    try {
      const ref = { tenantId: input.tenantId, installationId: input.installationId }
      const settings =
        configuration === undefined ? undefined : await configuration.readRunSettings(ref, manifest)
      const configured =
        configuration === undefined || settings === undefined
          ? {}
          : {
              settings,
              secrets: configuration.secretPortFor({
                ...ref,
                handlerKey: identity.handlerKey,
                manifest,
              }),
              // PLG-L04: DNS + pinned HTTPS, only to hosts on this installation's `sites`.
              network: createInstallationNetworkPorts(settings),
            }
      run = await (this.dependencies.run ?? runDevelopmentPluginOnce)(identity, input.input, {
        installation: this.dependencies.runnerAuthority(),
        bundleRoot,
        ...configured,
        ...(input.invocationType === undefined ? {} : { invocationType: input.invocationType }),
        // A user's own denies narrow the claim and every broker reauthorization (deny wins). A
        // platform admin or system actor is not a tenant user and names no user-level denies.
        ...(input.actor.type === 'user' ? { actorId: input.actor.id } : {}),
      })
    } catch (error) {
      const refusal =
        error instanceof PluginClaimGrantsRefusedError
          ? new Refusal('claim_refused', error.message, auditable)
          : error instanceof PluginBundleNotBuiltError
            ? new Refusal('bundle_unavailable', error.message, auditable, 'failed')
            : null
      await this.audit(input, correlationId, refusal?.result ?? 'failed', auditable, {
        code: refusal?.code ?? 'invocation_failed',
        handler: input.handler,
        message: truncate(error instanceof Error ? error.message : String(error)),
      })
      if (refusal !== null)
        throw new InstallationInvocationRefusedError(refusal.code, refusal.message)
      throw error
    }

    const outcome = run.outcome
    const succeeded =
      outcome.status === 'completed' && outcome.completion.attemptState === 'succeeded'
    await this.audit(input, correlationId, succeeded ? 'succeeded' : 'failed', auditable, {
      handler: identity.handlerKey,
      outcome_status: outcome.status,
      ...(outcome.status === 'completed'
        ? {
            dispatch_id: outcome.dispatchId,
            attempt_id: outcome.attemptId,
            attempt_state: outcome.completion.attemptState,
            error_code: outcome.completion.error?.code ?? null,
            result_sha256: outcome.completion.resultSha256,
          }
        : {}),
    })
    return {
      tenantId: input.tenantId,
      installationId: input.installationId,
      pluginId: identity.ids.plugin,
      pluginSlug: identity.slug,
      pluginVersionId: identity.ids.pluginVersion,
      version: identity.version,
      releaseId: identity.ids.release,
      permissionEpoch,
      handlerKey: identity.handlerKey,
      runnerId: run.runnerId,
      outcome,
    }
  }

  private async prepare(input: InvokeInstallationInput) {
    const row = await this.readPublication(input.tenantId, input.installationId)
    if (row === undefined) {
      throw new Refusal(
        'installation_not_found',
        `installation ${input.installationId} is not visible to tenant ${input.tenantId}`,
        null
      )
    }
    const base: Auditable = {
      pluginId: row.plugin_id,
      pluginVersionId: row.version_id,
      releaseId: row.active_release_id,
    }
    if (row.state !== 'active') {
      throw new Refusal('installation_not_active', `installation is ${row.state}`, base)
    }
    if (row.active_release_id === null) {
      throw new Refusal('no_active_release', 'installation has no publication', base)
    }
    if (row.release_status !== 'eligible') {
      throw new Refusal('release_not_eligible', `active release is ${row.release_status}`, base)
    }
    if (row.version_id === null || row.version_status !== 'released') {
      throw new Refusal('plugin_version_not_released', 'plugin version is not released', base)
    }
    const manifest = PluginManifestSchema.safeParse(row.manifest_json)
    if (!manifest.success) {
      throw new Refusal('manifest_invalid', 'stored manifest is not a valid manifest', base)
    }
    const handler = manifest.data.handlers.find((entry) => entry.key === input.handler)
    if (handler === undefined) {
      throw new Refusal(
        'unknown_handler',
        `handler ${input.handler} is not declared by the manifest`,
        base
      )
    }
    const invocationType = input.invocationType ?? 'test'
    if (!handler.invocation_types.includes(invocationType)) {
      throw new Refusal(
        'invocation_type_not_declared',
        `handler ${handler.key} does not declare invocation type ${invocationType}`,
        base
      )
    }
    const storeRoot = this.dependencies.bundleStoreRoot
    if (storeRoot === null) {
      throw new Refusal('bundle_store_unavailable', 'no bundle store configured', base, 'failed')
    }
    const bundle = { bundleRef: row.bundle_ref ?? '', bundleSha256: row.bundle_sha256 ?? '' }
    const bundleRoot = resolveBundleStoreRoot(storeRoot)(bundle)
    if (bundleRoot === null) {
      throw new Refusal(
        'bundle_unavailable',
        `bundle ${bundle.bundleRef} is not content-addressed in the store`,
        base,
        'failed'
      )
    }
    const reader = createDirectoryBundleReader(() => bundleRoot)
    let manifestBytes: Uint8Array
    try {
      manifestBytes = await reader.readFile({ ...bundle, path: 'manifest.json' })
      // Containment and presence of the entrypoint (symlinks leaving the bundle are refused).
      await reader.readFile({ ...bundle, path: manifest.data.backend.entrypoint })
    } catch (error) {
      throw new Refusal(
        'bundle_unavailable',
        `bundle is not readable from the store: ${error instanceof Error ? error.message : String(error)}`,
        base,
        'failed'
      )
    }
    if (row.manifest_sha256 === null || sha256Hex(manifestBytes) !== row.manifest_sha256) {
      throw new Refusal(
        'bundle_integrity_failed',
        'stored manifest.json does not hash to the registered manifest_sha256',
        base
      )
    }
    const identity: DevelopmentPluginIdentity = {
      slug: manifest.data.plugin.slug,
      version: row.version!,
      handlerKey: handler.key,
      bundleEntrypoint: manifest.data.backend.entrypoint,
      ids: {
        tenant: input.tenantId,
        installation: row.installation_id,
        plugin: row.plugin_id,
        pluginVersion: row.version_id,
        release: row.active_release_id,
        // Not rows yet: the launch authorization, attestation and snapshot are still issued by
        // the development host (see claim.ts / release-bundle.ts), so they get per-run ids.
        authorization: randomUUID(),
        attestation: randomUUID(),
        issuerInstance: DEVELOPMENT_RUNNER_ID,
        publication: randomUUID(),
        permissionSnapshot: randomUUID(),
      },
    }
    return {
      identity,
      bundleRoot,
      auditable: base,
      permissionEpoch: Number(row.permission_epoch),
      manifest: manifest.data,
    }
  }

  private async tenantTransaction<T>(
    tenantId: string,
    body: (execute: ReturnType<typeof executorFor>) => Promise<T>,
    extra: { correlationId?: string; requestId?: string } = {}
  ): Promise<T> {
    return runWithDatabaseTenantContext({ tenantId, isPlatformAdmin: false }, () =>
      this.dependencies.db.transaction().execute(async (trx) => {
        const execute = executorFor(trx)
        await execute(
          `SELECT pg_catalog.set_config('app.correlation_id', $1, true),
                  pg_catalog.set_config('app.request_id', $2, true),
                  pg_catalog.set_config('statement_timeout', $3, true)`,
          [
            extra.correlationId ?? '',
            extra.requestId ?? '',
            String(this.dependencies.statementTimeoutMs ?? 30_000),
          ]
        )
        return body(execute)
      })
    )
  }

  private async readPublication(
    tenantId: string,
    installationId: string
  ): Promise<PublicationRow | undefined> {
    return this.tenantTransaction(tenantId, async (execute) => {
      const [row] = await execute<PublicationRow>(PUBLICATION_SELECT, [tenantId, installationId])
      return row
    })
  }

  private async audit(
    input: InvokeInstallationInput,
    correlationId: string,
    result: 'succeeded' | 'failed' | 'denied',
    auditable: Auditable,
    metadata: Record<string, unknown>
  ): Promise<void> {
    await this.tenantTransaction(
      input.tenantId,
      async (execute) => {
        await execute(
          `INSERT INTO public.plugin_audit (
             tenant_id, installation_id, plugin_id, plugin_version_id, operation, result,
             actor_type, actor_id, subject_type, subject_id, correlation_id, request_id, reason,
             metadata_json
           ) VALUES (
             $1::uuid, $2::uuid, $3::uuid, $4::uuid, $5, $6, $7, $8, 'plugin_installation', $2,
             $9::uuid, $10, $11, $12::jsonb
           )`,
          [
            input.tenantId,
            input.installationId,
            auditable.pluginId,
            auditable.pluginVersionId,
            INSTALLATION_INVOCATION_AUDIT_OPERATION,
            result,
            input.actor.type,
            input.actor.id,
            correlationId,
            input.requestId ?? null,
            typeof metadata.code === 'string' ? metadata.code : null,
            JSON.stringify({ ...metadata, release_id: auditable.releaseId }),
          ]
        )
      },
      { correlationId, ...(input.requestId === undefined ? {} : { requestId: input.requestId }) }
    )
  }
}
