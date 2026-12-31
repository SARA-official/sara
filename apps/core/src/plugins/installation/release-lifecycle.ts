import { randomUUID } from 'node:crypto'

import {
  InstallationPlanError,
  derivePluginInstallationNames,
  planInstallation,
  type PluginMigration,
} from '@sara/plugin-contracts'
import { CompiledQuery, type Kysely, type Transaction } from 'kysely'

import { runWithDatabaseTenantContext } from '../../services/DatabaseTenantContext'

import type { SqlExecutor } from './hardening'
import {
  MigrationSourceError,
  declaredMigrationsOf,
  type PluginReleaseBundleReader,
} from './migration-source'
import {
  InstallationStorageFailedError,
  InstallationStorageRefusedError,
  applyReleaseStorage,
  installationStorageLockKey,
  type ApplyReleaseStorageResult,
  type InstallationStorageActor,
  type InstallationStorageDependencies,
} from './storage-installer'

/**
 * PLAT-105: the plugin release lifecycle over the W1-B control plane, the M9 ledger and the
 * PLAT-106 approvals. It is the only writer of `plugin_release` rows, of the release status
 * transitions after storage, and of the `plugin_publication` pointer.
 *
 * States (no new schema; the existing W1-B CHECKs define the vocabulary):
 *
 *   release:       staged --test--> eligible --activate--> (pointer) --superseded--> retired
 *                  staged --test fails--> failed (by the installation service)
 *                  retired --rollback target--> eligible (pointer back)
 *   installation:  draft --test--> testing --activate--> active
 *                  any live state --uninstall request (empty storage only)--> uninstall_pending
 *                  uninstall_pending --template rollback done--> uninstalled
 *
 * "Testing" is an installation state, not a release status: the gateway and the storage broker
 * serve only an `active`/`testing` installation whose pointer names an `eligible` release, so the
 * release the pointer names always stays `eligible`.
 *
 * Every operation is ONE `sara_app` transaction with `app.tenant_id` set to the caller's tenant
 * (tenant RLS, never platform-admin bypass) that first takes the per-installation advisory lock the
 * installation service takes for each migration. So lifecycle transitions and storage migrations of
 * one installation are serialized against each other, and every transition re-reads its state after
 * acquiring the lock. The storage apply itself (`test`) runs between two such transactions, never
 * inside one, because the installation service opens its own.
 *
 * Every success appends one `plugin_audit` row in the same transaction. A refusal on a visible
 * installation appends a `denied` row in a separate transaction; the refused transaction changed
 * nothing. Rollback never reads or writes installation storage. Uninstall never drops anything: it
 * only records the request when storage is provably empty; dropping the empty schema and roles is
 * the reviewed direct-administrator template rollback, after which `completeUninstall` records it.
 */

export type ReleaseLifecycleOperation =
  | 'stage'
  | 'test'
  | 'activate'
  | 'rollback'
  | 'uninstall_request'
  | 'uninstall_complete'

export const RELEASE_LIFECYCLE_AUDIT_OPERATIONS: Readonly<
  Record<ReleaseLifecycleOperation, string>
> = Object.freeze({
  stage: 'plugin.release.stage',
  test: 'plugin.release.test',
  activate: 'plugin.release.activate',
  rollback: 'plugin.release.rollback',
  uninstall_request: 'plugin.installation.uninstall_request',
  uninstall_complete: 'plugin.installation.uninstall_complete',
})

export type ReleaseLifecycleRefusalCode =
  | 'invalid_input'
  | 'installation_not_found'
  | 'installation_state_refused'
  | 'plugin_version_not_visible'
  | 'plugin_blocked'
  | 'release_not_found'
  | 'release_status_refused'
  | 'release_lineage_stale'
  | 'storage_incomplete'
  | 'manifest_invalid'
  | 'permission_approval_required'
  | 'no_active_release'
  | 'no_rollback_target'
  | 'active_release_changed'
  | 'storage_not_empty'
  | 'storage_still_provisioned'
  | 'bundle_store_unavailable'
  | 'installation_busy'
  | 'storage_refused'

/** Nothing changed. */
export class ReleaseLifecycleRefusedError extends Error {
  readonly name = 'ReleaseLifecycleRefusedError'

  constructor(
    readonly code: ReleaseLifecycleRefusalCode,
    message: string,
    /** The installation service's own refusal code when `code` is `storage_refused`. */
    readonly storageCode: string | null = null
  ) {
    super(message)
  }
}

/** The storage apply of `test` failed; the installation service marked the release failed. */
export class ReleaseLifecycleStorageFailedError extends Error {
  readonly name = 'ReleaseLifecycleStorageFailedError'

  constructor(
    readonly storageCode: string,
    message: string,
    readonly migrationKey: string | null,
    readonly releaseMarkedFailed: boolean
  ) {
    super(message)
  }
}

export interface ReleaseLifecycleDependencies {
  /** A Kysely instance on a `sara_app` connection pool. */
  readonly db: Kysely<any>
  /** `null` when no bundle store is configured: `test` then refuses before anything runs. */
  readonly bundleReader: PluginReleaseBundleReader | null
  readonly lockTimeoutMs?: number
  readonly statementTimeoutMs?: number
  /** Test seam: defaults to the installation service. */
  readonly applyStorage?: (
    input: Parameters<typeof applyReleaseStorage>[0],
    dependencies: InstallationStorageDependencies
  ) => Promise<ApplyReleaseStorageResult>
}

interface Base {
  readonly tenantId: string
  readonly installationId: string
  readonly actor: InstallationStorageActor
  readonly correlationId?: string
  readonly requestId?: string
}

export interface StageReleaseInput extends Base {
  readonly pluginVersionId: string
}
export interface TestReleaseInput extends Base {
  readonly releaseId: string
  readonly approveDestructive?: boolean
}
export interface ActivateReleaseInput extends Base {
  readonly releaseId: string
}
export interface RollbackReleaseInput extends Base {
  /** Compare-and-swap: refuse unless the pointer still names this release. */
  readonly expectedActiveReleaseId?: string
}
export type UninstallInput = Base

export interface StageReleaseResult {
  readonly releaseId: string
  readonly status: 'staged'
  readonly previousReleaseId: string | null
}
export interface TestReleaseResult {
  readonly releaseId: string
  readonly status: 'eligible'
  readonly applied: readonly string[]
  readonly alreadyEligible: boolean
}
export interface PublicationResult {
  readonly activeReleaseId: string
  readonly previousActiveReleaseId: string | null
  readonly generation: number
  readonly changed: boolean
}
export interface UninstallResult {
  readonly state: 'uninstall_pending' | 'uninstalled'
}

const CANONICAL_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u
const ACTOR_TYPES = new Set(['user', 'platform_admin', 'system'])
const LIVE_STATES = new Set(['draft', 'testing', 'active', 'disabled'])
const ACTIVATABLE_STATES = new Set(['testing', 'active'])
const ROLLBACK_STATES = new Set(['testing', 'active', 'disabled'])
const MAX_MESSAGE = 2000

class Refusal extends Error {
  constructor(
    readonly code: ReleaseLifecycleRefusalCode,
    message: string,
    readonly auditable: { pluginId: string } | null
  ) {
    super(message)
  }
}

interface InstallationRow {
  readonly plugin_id: string
  readonly state: string
  readonly storage_schema: string
  readonly storage_role: string
}

interface ReleaseRow {
  readonly id: string
  readonly plugin_id: string
  readonly plugin_version_id: string
  readonly ui_content_sha256: string
  readonly status: string
  readonly previous_release_id: string | null
}

interface PublicationRow {
  readonly active_release_id: string
  readonly generation: string | number
}

const executorFor =
  (trx: Transaction<any>): SqlExecutor =>
  async <Row>(text: string, values: readonly unknown[] = []) =>
    (await trx.executeQuery<Row>(CompiledQuery.raw(text, [...values]))).rows

const truncate = (text: string): string =>
  text.length > MAX_MESSAGE ? `${text.slice(0, MAX_MESSAGE)}…` : text

const requireUuid = (label: string, value: unknown): void => {
  if (typeof value !== 'string' || !CANONICAL_UUID.test(value)) {
    throw new ReleaseLifecycleRefusedError(
      'invalid_input',
      `${label} must be a canonical lowercase UUID`
    )
  }
}

const validateBase = (input: Base): void => {
  requireUuid('tenantId', input.tenantId)
  requireUuid('installationId', input.installationId)
  if (
    !input.actor ||
    !ACTOR_TYPES.has(input.actor.type) ||
    typeof input.actor.id !== 'string' ||
    input.actor.id.length < 1 ||
    input.actor.id.length > 200
  ) {
    throw new ReleaseLifecycleRefusedError('invalid_input', 'actor must name a type and an id')
  }
  if (input.correlationId !== undefined) requireUuid('correlationId', input.correlationId)
  if (
    input.requestId !== undefined &&
    (typeof input.requestId !== 'string' || input.requestId.length > 200)
  ) {
    throw new ReleaseLifecycleRefusedError('invalid_input', 'requestId must be at most 200 chars')
  }
}

export class ReleaseLifecycleService {
  constructor(private readonly dependencies: ReleaseLifecycleDependencies) {}

  /** Create a `staged` release of a released plugin version; lineage = the current pointer. */
  async stage(input: StageReleaseInput): Promise<StageReleaseResult> {
    validateBase(input)
    requireUuid('pluginVersionId', input.pluginVersionId)
    return this.operate('stage', input, input.pluginVersionId, async (execute) => {
      const installation = await readInstallation(execute, input, LIVE_STATES)
      const auditable = { pluginId: installation.plugin_id }
      const [version] = await execute<{
        bundle_sha256: string
        ui_content_sha256: string
        manifest_json: unknown
      }>(
        `SELECT bundle_sha256, ui_content_sha256, manifest_json
           FROM public.plugin_version
          WHERE id = $1::uuid AND plugin_id = $2::uuid AND release_status = 'released'`,
        [input.pluginVersionId, installation.plugin_id]
      )
      if (!version) {
        throw new Refusal(
          'plugin_version_not_visible',
          `plugin version ${input.pluginVersionId} is not a released version of this plugin`,
          auditable
        )
      }
      await declaredOrRefuse(version.manifest_json, auditable)
      const publication = await readPublication(execute, input)
      const previousReleaseId = publication?.active_release_id ?? null
      const releaseId = randomUUID()
      await execute(
        `INSERT INTO public.plugin_release (
           id, tenant_id, installation_id, plugin_id, plugin_version_id, bundle_sha256,
           ui_content_sha256, status, previous_release_id, created_by_actor_id
         ) VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid, $5::uuid, $6, $7, 'staged', $8::uuid, $9)`,
        [
          releaseId,
          input.tenantId,
          input.installationId,
          installation.plugin_id,
          input.pluginVersionId,
          version.bundle_sha256,
          version.ui_content_sha256,
          previousReleaseId,
          input.actor.id,
        ]
      )
      return {
        result: { releaseId, status: 'staged' as const, previousReleaseId },
        audit: {
          pluginId: installation.plugin_id,
          pluginVersionId: input.pluginVersionId,
          subjectId: releaseId,
          after: {
            release_id: releaseId,
            status: 'staged',
            previous_release_id: previousReleaseId,
          },
        },
      }
    })
  }

  /**
   * Apply the release's storage migrations, then mark it `eligible`. A draft installation becomes
   * `testing` first. A failed apply leaves the release `failed` (installation service) and the
   * publication pointer untouched.
   */
  async test(input: TestReleaseInput): Promise<TestReleaseResult> {
    validateBase(input)
    requireUuid('releaseId', input.releaseId)
    const bundleReader = this.dependencies.bundleReader
    if (bundleReader === null) {
      throw new ReleaseLifecycleRefusedError(
        'bundle_store_unavailable',
        'no plugin release bundle store is configured; storage cannot be applied'
      )
    }
    const correlationId = input.correlationId ?? randomUUID()
    const scoped = { ...input, correlationId }

    const prepared = await this.operate(
      'test',
      scoped,
      input.releaseId,
      async (execute) => {
        const installation = await readInstallation(execute, input, LIVE_STATES)
        const release = await readRelease(execute, input, input.releaseId, installation)
        if (release.status === 'eligible') {
          return { result: { alreadyEligible: true }, audit: null }
        }
        if (release.status !== 'staged') {
          throw new Refusal(
            'release_status_refused',
            `release ${input.releaseId} is ${release.status}; only a staged release is tested`,
            { pluginId: installation.plugin_id }
          )
        }
        if (installation.state === 'draft') {
          await execute(
            `UPDATE public.plugin_installation SET state = 'testing', updated_at = pg_catalog.now()
              WHERE tenant_id = $1::uuid AND id = $2::uuid`,
            [input.tenantId, input.installationId]
          )
        }
        return { result: { alreadyEligible: false }, audit: null }
      },
      { auditSuccess: false }
    )
    if (prepared.alreadyEligible) {
      return { releaseId: input.releaseId, status: 'eligible', applied: [], alreadyEligible: true }
    }

    let storage: ApplyReleaseStorageResult
    try {
      storage = await (this.dependencies.applyStorage ?? applyReleaseStorage)(
        {
          tenantId: input.tenantId,
          installationId: input.installationId,
          releaseId: input.releaseId,
          actor: input.actor,
          approveDestructive: input.approveDestructive,
          correlationId,
        },
        {
          db: this.dependencies.db,
          bundleReader,
          lockTimeoutMs: this.dependencies.lockTimeoutMs,
          statementTimeoutMs: this.dependencies.statementTimeoutMs,
        }
      )
    } catch (error) {
      if (error instanceof InstallationStorageFailedError) {
        throw new ReleaseLifecycleStorageFailedError(
          error.code,
          error.message,
          error.migrationKey,
          error.releaseMarkedFailed
        )
      }
      if (error instanceof InstallationStorageRefusedError) {
        throw new ReleaseLifecycleRefusedError('storage_refused', error.message, error.code)
      }
      throw error
    }

    return this.operate<TestReleaseResult>('test', scoped, input.releaseId, async (execute) => {
      const installation = await readInstallation(execute, input, LIVE_STATES)
      const release = await readRelease(execute, input, input.releaseId, installation)
      const auditable = { pluginId: installation.plugin_id }
      if (release.status === 'eligible') {
        // A concurrent test of the same release finished first; nothing left to record.
        return {
          result: {
            releaseId: input.releaseId,
            status: 'eligible' as const,
            applied: storage.applied,
            alreadyEligible: true,
          },
          audit: null,
        }
      }
      if (release.status !== 'staged') {
        throw new Refusal(
          'release_status_refused',
          `release ${input.releaseId} became ${release.status} while its storage was applied`,
          auditable
        )
      }
      await assertStorageComplete(execute, input, release, auditable)
      await execute(
        `UPDATE public.plugin_release SET status = 'eligible', updated_at = pg_catalog.now()
          WHERE tenant_id = $1::uuid AND installation_id = $2::uuid AND id = $3::uuid
            AND status = 'staged'`,
        [input.tenantId, input.installationId, input.releaseId]
      )
      return {
        result: {
          releaseId: input.releaseId,
          status: 'eligible' as const,
          applied: storage.applied,
          alreadyEligible: false,
        },
        audit: {
          pluginId: release.plugin_id,
          pluginVersionId: release.plugin_version_id,
          subjectId: input.releaseId,
          before: { status: 'staged' },
          after: { status: 'eligible' },
          metadata: { plan: storage.plan, applied: storage.applied },
        },
      }
    })
  }

  /** Atomically switch the publication pointer to an eligible, fully migrated, approved release. */
  async activate(input: ActivateReleaseInput): Promise<PublicationResult> {
    validateBase(input)
    requireUuid('releaseId', input.releaseId)
    return this.operate<PublicationResult>('activate', input, input.releaseId, async (execute) => {
      const installation = await readInstallation(execute, input, ACTIVATABLE_STATES)
      const auditable = { pluginId: installation.plugin_id }
      const release = await readRelease(execute, input, input.releaseId, installation)
      const publication = await readPublication(execute, input)
      const currentActive = publication?.active_release_id ?? null
      if (currentActive === input.releaseId) {
        if (installation.state !== 'active') await setInstallationActive(execute, input)
        return {
          result: {
            activeReleaseId: input.releaseId,
            previousActiveReleaseId: input.releaseId,
            generation: Number(publication!.generation),
            changed: false,
          },
          audit: null,
        }
      }
      if (release.status !== 'eligible') {
        throw new Refusal(
          'release_status_refused',
          `release ${input.releaseId} is ${release.status}; only an eligible release is activated`,
          auditable
        )
      }
      if (release.previous_release_id !== currentActive) {
        throw new Refusal(
          'release_lineage_stale',
          `release ${input.releaseId} was staged over ${release.previous_release_id ?? 'no release'}, but the active release is ${currentActive ?? 'none'}; stage it again`,
          auditable
        )
      }
      await assertVersionAndCatalogVisible(execute, release, auditable)
      await assertStorageComplete(execute, input, release, auditable)
      const permissionDiff = await assertPermissionApproval(
        execute,
        input,
        release,
        currentActive,
        auditable
      )

      const generation = await writePointer(execute, input, release, publication)
      if (currentActive !== null) {
        await execute(
          `UPDATE public.plugin_release SET status = 'retired', updated_at = pg_catalog.now()
            WHERE tenant_id = $1::uuid AND installation_id = $2::uuid AND id = $3::uuid
              AND status = 'eligible'`,
          [input.tenantId, input.installationId, currentActive]
        )
      }
      await setInstallationActive(execute, input)
      return {
        result: {
          activeReleaseId: input.releaseId,
          previousActiveReleaseId: currentActive,
          generation,
          changed: true,
        },
        audit: {
          pluginId: release.plugin_id,
          pluginVersionId: release.plugin_version_id,
          subjectId: input.releaseId,
          before: { active_release_id: currentActive, installation_state: installation.state },
          after: { active_release_id: input.releaseId, generation, installation_state: 'active' },
          metadata: { permission_diff: permissionDiff },
        },
      }
    })
  }

  /**
   * Point the publication back at the active release's `previous_release_id`. Storage is neither
   * read for migration nor written: data created by the newer release stays in place.
   */
  async rollback(input: RollbackReleaseInput): Promise<PublicationResult> {
    validateBase(input)
    if (input.expectedActiveReleaseId !== undefined) {
      requireUuid('expectedActiveReleaseId', input.expectedActiveReleaseId)
    }
    return this.operate<PublicationResult>(
      'rollback',
      input,
      input.installationId,
      async (execute) => {
        const installation = await readInstallation(execute, input, ROLLBACK_STATES)
        const auditable = { pluginId: installation.plugin_id }
        const publication = await readPublication(execute, input)
        if (!publication) {
          throw new Refusal(
            'no_active_release',
            'the installation has no active release',
            auditable
          )
        }
        const currentActive = publication.active_release_id
        if (
          input.expectedActiveReleaseId !== undefined &&
          input.expectedActiveReleaseId !== currentActive
        ) {
          throw new Refusal(
            'active_release_changed',
            `the active release is ${currentActive}, not ${input.expectedActiveReleaseId}`,
            auditable
          )
        }
        const current = await readRelease(execute, input, currentActive, installation)
        if (current.previous_release_id === null) {
          throw new Refusal(
            'no_rollback_target',
            `active release ${currentActive} has no previous release`,
            auditable
          )
        }
        const target = await readRelease(execute, input, current.previous_release_id, installation)
        if (target.status !== 'retired' && target.status !== 'eligible') {
          throw new Refusal(
            'release_status_refused',
            `rollback target ${target.id} is ${target.status}`,
            auditable
          )
        }
        await assertVersionAndCatalogVisible(execute, target, auditable)

        const generation = await writePointer(execute, input, target, publication)
        await execute(
          `UPDATE public.plugin_release SET status = 'eligible', updated_at = pg_catalog.now()
          WHERE tenant_id = $1::uuid AND installation_id = $2::uuid AND id = $3::uuid`,
          [input.tenantId, input.installationId, target.id]
        )
        await execute(
          `UPDATE public.plugin_release SET status = 'retired', updated_at = pg_catalog.now()
          WHERE tenant_id = $1::uuid AND installation_id = $2::uuid AND id = $3::uuid`,
          [input.tenantId, input.installationId, currentActive]
        )
        // Touch the installation so the PLAT-106 permission epoch advances with the pointer.
        await execute(
          `UPDATE public.plugin_installation SET updated_at = pg_catalog.now()
          WHERE tenant_id = $1::uuid AND id = $2::uuid`,
          [input.tenantId, input.installationId]
        )
        const storageAhead = await ledgerKeysNotDeclaredBy(execute, input, target)
        return {
          result: {
            activeReleaseId: target.id,
            previousActiveReleaseId: currentActive,
            generation,
            changed: true,
          },
          audit: {
            pluginId: target.plugin_id,
            pluginVersionId: target.plugin_version_id,
            subjectId: target.id,
            before: { active_release_id: currentActive },
            after: { active_release_id: target.id, generation },
            metadata: { storage_untouched: true, storage_ahead_of_target: storageAhead },
          },
        }
      }
    )
  }

  /** Record an uninstall request, only when the installation storage is provably empty. */
  async requestUninstall(input: UninstallInput): Promise<UninstallResult> {
    validateBase(input)
    return this.operate('uninstall_request', input, input.installationId, async (execute) => {
      const installation = await readInstallation(execute, input, LIVE_STATES)
      const auditable = { pluginId: installation.plugin_id }
      const [facts] = await execute<{ ledger_rows: string; schema_objects: string }>(
        `SELECT
           (SELECT pg_catalog.count(*) FROM public.plugin_installation_migration
             WHERE tenant_id = $1::uuid AND installation_id = $2::uuid) AS ledger_rows,
           (SELECT
              (SELECT pg_catalog.count(*) FROM pg_catalog.pg_class WHERE relnamespace = ns.oid)
            + (SELECT pg_catalog.count(*) FROM pg_catalog.pg_type WHERE typnamespace = ns.oid)
            + (SELECT pg_catalog.count(*) FROM pg_catalog.pg_proc WHERE pronamespace = ns.oid)
            + (SELECT pg_catalog.count(*) FROM pg_catalog.pg_depend
                WHERE refclassid = 'pg_catalog.pg_namespace'::pg_catalog.regclass
                  AND refobjid = ns.oid)
              FROM (SELECT pg_catalog.to_regnamespace($3) AS oid) AS ns) AS schema_objects`,
        [input.tenantId, input.installationId, installation.storage_schema]
      )
      const ledgerRows = Number(facts?.ledger_rows ?? 0)
      const schemaObjects = Number(facts?.schema_objects ?? 0)
      if (ledgerRows > 0 || schemaObjects > 0) {
        throw new Refusal(
          'storage_not_empty',
          `installation storage holds ${ledgerRows} applied migration(s) and ${schemaObjects} schema object(s); only empty storage is uninstalled`,
          auditable
        )
      }
      await execute(
        `UPDATE public.plugin_installation
            SET state = 'uninstall_pending', uninstall_requested_at = pg_catalog.now(),
                updated_at = pg_catalog.now()
          WHERE tenant_id = $1::uuid AND id = $2::uuid`,
        [input.tenantId, input.installationId]
      )
      return {
        result: { state: 'uninstall_pending' as const },
        audit: {
          pluginId: installation.plugin_id,
          pluginVersionId: null,
          subjectId: input.installationId,
          subjectType: 'plugin_installation',
          before: { state: installation.state },
          after: { state: 'uninstall_pending' },
        },
      }
    })
  }

  /** Record that the direct-administrator template rollback removed schema and roles. */
  async completeUninstall(input: UninstallInput): Promise<UninstallResult> {
    validateBase(input)
    return this.operate('uninstall_complete', input, input.installationId, async (execute) => {
      const installation = await readInstallation(execute, input, new Set(['uninstall_pending']))
      const auditable = { pluginId: installation.plugin_id }
      const [facts] = await execute<{ schema_present: boolean; roles_present: string }>(
        `SELECT pg_catalog.to_regnamespace($1) IS NOT NULL AS schema_present,
                (SELECT pg_catalog.count(*) FROM pg_catalog.pg_roles
                  WHERE rolname IN ($2, $3)) AS roles_present`,
        [
          installation.storage_schema,
          installation.storage_role,
          derivePluginInstallationNames(input.installationId).ownerRoleName,
        ]
      )
      if (facts?.schema_present || Number(facts?.roles_present ?? 0) > 0) {
        throw new Refusal(
          'storage_still_provisioned',
          'installation schema or roles still exist; run the reviewed template rollback first',
          auditable
        )
      }
      // PLG-L02: an uninstalled installation keeps no credential. Secret rows are deleted in this
      // same transaction as the tenant's admin role (the DELETE policy requires it; the route's
      // platform-admin gate authorizes it, as for permission approval); the table's trigger
      // appends one `secret.delete` audit row per key. Settings revisions stay: they are
      // append-only history and hold no credential.
      await execute(
        `SELECT pg_catalog.set_config('app.actor_id', $1, true)`,
        [input.actor.id]
      )
      const deletedSecrets = await execute<{ secret_key: string }>(
        `DELETE FROM public.plugin_secret
          WHERE tenant_id = $1::uuid AND installation_id = $2::uuid
          RETURNING secret_key`,
        [input.tenantId, input.installationId]
      )
      await execute(
        `UPDATE public.plugin_installation
            SET state = 'uninstalled', uninstalled_at = pg_catalog.now(),
                updated_at = pg_catalog.now()
          WHERE tenant_id = $1::uuid AND id = $2::uuid`,
        [input.tenantId, input.installationId]
      )
      return {
        result: { state: 'uninstalled' as const },
        audit: {
          pluginId: installation.plugin_id,
          pluginVersionId: null,
          subjectId: input.installationId,
          subjectType: 'plugin_installation',
          before: { state: 'uninstall_pending' },
          after: { state: 'uninstalled', secrets_deleted: deletedSecrets.length },
        },
      }
    }, { tenantRole: 'admin' })
  }

  /** One locked tenant transaction, its success audit, and a separate denial audit on refusal. */
  private async operate<T>(
    operation: ReleaseLifecycleOperation,
    input: Base,
    subjectId: string,
    body: (execute: SqlExecutor) => Promise<{ result: T; audit: AuditRow | null }>,
    options: { auditSuccess?: boolean; tenantRole?: 'admin' } = {}
  ): Promise<T> {
    const correlationId = input.correlationId ?? randomUUID()
    return runWithDatabaseTenantContext(
      { tenantId: input.tenantId, isPlatformAdmin: false },
      async () => {
        try {
          return await runWithDatabaseTenantContext(
            {
              tenantId: input.tenantId,
              isPlatformAdmin: false,
              tenantRole: options.tenantRole ?? null,
            },
            () =>
              this.dependencies.db.transaction().execute(async (trx) => {
                const execute = executorFor(trx)
                await this.openScope(execute, input)
                const { result, audit } = await body(execute)
                if (audit !== null && options.auditSuccess !== false) {
                  await insertAudit(execute, operation, input, correlationId, 'succeeded', audit)
                }
                return result
              })
          )
        } catch (error) {
          if (error instanceof Refusal) {
            if (error.auditable !== null) {
              await this.dependencies.db.transaction().execute(async (trx) => {
                const execute = executorFor(trx)
                await this.openScope(execute, input)
                await insertAudit(execute, operation, input, correlationId, 'denied', {
                  pluginId: error.auditable!.pluginId,
                  pluginVersionId: null,
                  subjectId,
                  subjectType:
                    operation === 'uninstall_request' || operation === 'uninstall_complete'
                      ? 'plugin_installation'
                      : 'plugin_release',
                  reason: error.code,
                  metadata: { code: error.code, message: truncate(error.message) },
                })
              })
            }
            throw new ReleaseLifecycleRefusedError(error.code, error.message)
          }
          throw error
        }
      }
    )
  }

  private async openScope(execute: SqlExecutor, input: Base): Promise<void> {
    await execute(
      `SELECT pg_catalog.set_config('lock_timeout', $1, true),
              pg_catalog.set_config('statement_timeout', $2, true)`,
      [
        String(this.dependencies.lockTimeoutMs ?? 30_000),
        String(this.dependencies.statementTimeoutMs ?? 120_000),
      ]
    )
    try {
      await execute('SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended($1, 0))', [
        installationStorageLockKey(input.installationId),
      ])
    } catch (error) {
      if ((error as { code?: string }).code === '55P03') {
        throw new Refusal(
          'installation_busy',
          `installation ${input.installationId} is locked by another lifecycle or storage run`,
          null
        )
      }
      throw error
    }
  }
}

interface AuditRow {
  readonly pluginId: string
  readonly pluginVersionId: string | null
  readonly subjectId: string
  readonly subjectType?: 'plugin_release' | 'plugin_installation'
  readonly reason?: string
  readonly before?: Record<string, unknown>
  readonly after?: Record<string, unknown>
  readonly metadata?: Record<string, unknown>
}

const insertAudit = async (
  execute: SqlExecutor,
  operation: ReleaseLifecycleOperation,
  input: Base,
  correlationId: string,
  result: 'succeeded' | 'denied',
  row: AuditRow
): Promise<void> => {
  await execute(
    `INSERT INTO public.plugin_audit (
       tenant_id, installation_id, plugin_id, plugin_version_id, operation, result, actor_type,
       actor_id, subject_type, subject_id, correlation_id, request_id, reason, before_json,
       after_json, metadata_json
     ) VALUES (
       $1::uuid, $2::uuid, $3::uuid, $4::uuid, $5, $6, $7, $8, $9, $10, $11::uuid, $12, $13,
       $14::jsonb, $15::jsonb, $16::jsonb
     )`,
    [
      input.tenantId,
      input.installationId,
      row.pluginId,
      row.pluginVersionId,
      RELEASE_LIFECYCLE_AUDIT_OPERATIONS[operation],
      result,
      input.actor.type,
      input.actor.id,
      row.subjectType ?? 'plugin_release',
      row.subjectId,
      correlationId,
      input.requestId ?? null,
      row.reason ?? null,
      row.before === undefined ? null : JSON.stringify(row.before),
      row.after === undefined ? null : JSON.stringify(row.after),
      JSON.stringify(row.metadata ?? {}),
    ]
  )
}

const readInstallation = async (
  execute: SqlExecutor,
  input: Base,
  allowedStates: ReadonlySet<string>
): Promise<InstallationRow> => {
  const [installation] = await execute<InstallationRow>(
    `SELECT plugin_id::text AS plugin_id, state, storage_schema, storage_role
       FROM public.plugin_installation
      WHERE tenant_id = $1::uuid AND id = $2::uuid
        FOR UPDATE`,
    [input.tenantId, input.installationId]
  )
  if (!installation) {
    throw new Refusal(
      'installation_not_found',
      `installation ${input.installationId} is not visible to tenant ${input.tenantId}`,
      null
    )
  }
  if (!allowedStates.has(installation.state)) {
    throw new Refusal(
      'installation_state_refused',
      `installation ${input.installationId} is ${installation.state}`,
      { pluginId: installation.plugin_id }
    )
  }
  return installation
}

const readRelease = async (
  execute: SqlExecutor,
  input: Base,
  releaseId: string,
  installation: InstallationRow
): Promise<ReleaseRow> => {
  const [release] = await execute<ReleaseRow>(
    `SELECT id::text AS id, plugin_id::text AS plugin_id,
            plugin_version_id::text AS plugin_version_id, ui_content_sha256, status,
            previous_release_id::text AS previous_release_id
       FROM public.plugin_release
      WHERE tenant_id = $1::uuid AND installation_id = $2::uuid AND id = $3::uuid
        FOR UPDATE`,
    [input.tenantId, input.installationId, releaseId]
  )
  if (!release) {
    throw new Refusal(
      'release_not_found',
      `release ${releaseId} does not belong to installation ${input.installationId}`,
      { pluginId: installation.plugin_id }
    )
  }
  return release
}

const readPublication = async (
  execute: SqlExecutor,
  input: Base
): Promise<PublicationRow | null> => {
  const [publication] = await execute<PublicationRow>(
    `SELECT active_release_id::text AS active_release_id, generation
       FROM public.plugin_publication
      WHERE tenant_id = $1::uuid AND installation_id = $2::uuid
        FOR UPDATE`,
    [input.tenantId, input.installationId]
  )
  return publication ?? null
}

const writePointer = async (
  execute: SqlExecutor,
  input: Base,
  release: ReleaseRow,
  publication: PublicationRow | null
): Promise<number> => {
  if (publication === null) {
    await execute(
      `INSERT INTO public.plugin_publication (
         installation_id, tenant_id, active_release_id, ui_content_sha256, generation,
         activated_by_actor_id
       ) VALUES ($1::uuid, $2::uuid, $3::uuid, $4, 1, $5)`,
      [input.installationId, input.tenantId, release.id, release.ui_content_sha256, input.actor.id]
    )
    return 1
  }
  const observed = Number(publication.generation)
  const updated = await execute<{ generation: string | number }>(
    `UPDATE public.plugin_publication
        SET active_release_id = $3::uuid, ui_content_sha256 = $4, generation = generation + 1,
            activated_by_actor_id = $5, activated_at = pg_catalog.now()
      WHERE tenant_id = $1::uuid AND installation_id = $2::uuid AND generation = $6
      RETURNING generation`,
    [
      input.tenantId,
      input.installationId,
      release.id,
      release.ui_content_sha256,
      input.actor.id,
      observed,
    ]
  )
  if (updated.length !== 1) {
    // Unreachable under the row lock; kept so a lost update can never pass silently.
    throw new Error(`publication of installation ${input.installationId} moved concurrently`)
  }
  return Number(updated[0]!.generation)
}

const setInstallationActive = async (execute: SqlExecutor, input: Base): Promise<void> => {
  await execute(
    `UPDATE public.plugin_installation SET state = 'active', updated_at = pg_catalog.now()
      WHERE tenant_id = $1::uuid AND id = $2::uuid`,
    [input.tenantId, input.installationId]
  )
}

const declaredOrRefuse = async (
  manifestJson: unknown,
  auditable: { pluginId: string }
): Promise<readonly PluginMigration[]> => {
  try {
    return declaredMigrationsOf(manifestJson)
  } catch (error) {
    if (error instanceof MigrationSourceError) {
      throw new Refusal('manifest_invalid', error.message, auditable)
    }
    throw error
  }
}

const versionManifest = async (
  execute: SqlExecutor,
  release: ReleaseRow
): Promise<unknown | null> => {
  const [version] = await execute<{ manifest_json: unknown }>(
    `SELECT manifest_json FROM public.plugin_version
      WHERE id = $1::uuid AND plugin_id = $2::uuid AND release_status = 'released'`,
    [release.plugin_version_id, release.plugin_id]
  )
  return version?.manifest_json ?? null
}

const assertVersionAndCatalogVisible = async (
  execute: SqlExecutor,
  release: ReleaseRow,
  auditable: { pluginId: string }
): Promise<void> => {
  if ((await versionManifest(execute, release)) === null) {
    throw new Refusal(
      'plugin_version_not_visible',
      `plugin version ${release.plugin_version_id} of release ${release.id} is not released`,
      auditable
    )
  }
  const [catalog] = await execute<{ status: string }>(
    'SELECT status FROM public.plugin_catalog WHERE id = $1::uuid',
    [release.plugin_id]
  )
  if (!catalog || catalog.status === 'blocked') {
    throw new Refusal('plugin_blocked', `plugin ${release.plugin_id} is blocked`, auditable)
  }
}

/** Every migration the release declares is recorded in the M9 ledger, in order, digest-equal. */
const assertStorageComplete = async (
  execute: SqlExecutor,
  input: Base,
  release: ReleaseRow,
  auditable: { pluginId: string }
): Promise<void> => {
  const manifest = await versionManifest(execute, release)
  if (manifest === null) {
    throw new Refusal(
      'plugin_version_not_visible',
      `plugin version ${release.plugin_version_id} is not released`,
      auditable
    )
  }
  const declared = await declaredOrRefuse(manifest, auditable)
  const ledger = await execute<{ migration_key: string; sha256: string }>(
    `SELECT migration_key, sha256 FROM public.plugin_installation_migration
      WHERE tenant_id = $1::uuid AND installation_id = $2::uuid ORDER BY ordinal`,
    [input.tenantId, input.installationId]
  )
  let pending: number
  try {
    pending = planInstallation(
      declared,
      ledger.map((row) => ({ key: row.migration_key, sha256: row.sha256 }))
    ).pending.length
  } catch (error) {
    if (error instanceof InstallationPlanError) {
      throw new Refusal('storage_incomplete', error.message, auditable)
    }
    throw error
  }
  if (pending > 0) {
    throw new Refusal(
      'storage_incomplete',
      `release ${release.id} has ${pending} unapplied storage migration(s); test it first`,
      auditable
    )
  }
}

const declaredScopes = async (execute: SqlExecutor, input: Base, releaseId: string) =>
  (
    await execute<{ key: string }>(
      `SELECT DISTINCT permission.value->>'key' AS key
         FROM public.plugin_release AS release
         JOIN public.plugin_version AS version
           ON version.id = release.plugin_version_id AND version.plugin_id = release.plugin_id
        CROSS JOIN LATERAL jsonb_array_elements(
          CASE WHEN jsonb_typeof(version.manifest_json->'permissions') = 'array'
               THEN version.manifest_json->'permissions' ELSE '[]'::jsonb END) AS permission(value)
        WHERE release.tenant_id = $1::uuid AND release.installation_id = $2::uuid
          AND release.id = $3::uuid AND permission.value->>'key' IS NOT NULL
        ORDER BY 1`,
      [input.tenantId, input.installationId, releaseId]
    )
  ).map((row) => row.key)

/**
 * Permission diff against the currently active release. A release that adds a declared scope needs
 * a PLAT-106 approval of exactly that release covering every scope it declares.
 */
const assertPermissionApproval = async (
  execute: SqlExecutor,
  input: Base,
  release: ReleaseRow,
  currentActive: string | null,
  auditable: { pluginId: string }
): Promise<{ added: string[]; removed: string[]; approvalId: string | null }> => {
  const next = await declaredScopes(execute, input, release.id)
  const previous = currentActive === null ? [] : await declaredScopes(execute, input, currentActive)
  const added = next.filter((scope) => !previous.includes(scope))
  const removed = previous.filter((scope) => !next.includes(scope))
  if (added.length === 0) return { added, removed, approvalId: null }
  const [approval] = await execute<{ id: string; declared_scopes: string[] }>(
    `SELECT id::text AS id, declared_scopes FROM public.plugin_permission_approval
      WHERE tenant_id = $1::uuid AND installation_id = $2::uuid AND release_id = $3::uuid`,
    [input.tenantId, input.installationId, release.id]
  )
  if (!approval || !next.every((scope) => approval.declared_scopes.includes(scope))) {
    throw new Refusal(
      'permission_approval_required',
      `release ${release.id} adds permission scope(s) ${added.join(', ')} without an approval`,
      auditable
    )
  }
  return { added, removed, approvalId: approval.id }
}

const ledgerKeysNotDeclaredBy = async (
  execute: SqlExecutor,
  input: Base,
  target: ReleaseRow
): Promise<string[]> => {
  const manifest = await versionManifest(execute, target)
  let declared: readonly PluginMigration[] = []
  try {
    declared = manifest === null ? [] : declaredMigrationsOf(manifest)
  } catch {
    declared = []
  }
  const keys = new Set(declared.map((migration) => migration.key))
  const ledger = await execute<{ migration_key: string }>(
    `SELECT migration_key FROM public.plugin_installation_migration
      WHERE tenant_id = $1::uuid AND installation_id = $2::uuid ORDER BY ordinal`,
    [input.tenantId, input.installationId]
  )
  return ledger.map((row) => row.migration_key).filter((key) => !keys.has(key))
}

/**
 * The production bundle store: immutable release directories `<root>/sha256/<bundleSha256>`,
 * addressed by the content ref registration enforces (`bundleRef === sha256/<bundleSha256>`).
 * `null` (no store) when `SARA_PLUGIN_BUNDLE_STORE_DIR` is unset.
 */
export const resolveBundleStoreRoot =
  (root: string) =>
  (bundle: { readonly bundleRef: string; readonly bundleSha256: string }): string | null =>
    /^[0-9a-f]{64}$/u.test(bundle.bundleSha256) &&
    bundle.bundleRef === `sha256/${bundle.bundleSha256}`
      ? `${root.replace(/\/+$/u, '')}/sha256/${bundle.bundleSha256}`
      : null
