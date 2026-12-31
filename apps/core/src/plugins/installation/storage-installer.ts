import { randomUUID } from 'node:crypto'

import {
  InstallationPlanError,
  derivePluginInstallationNames,
  planInstallation,
  type InstallationPlan,
  type InstallationPlanKind,
  type PluginMigration,
} from '@sara/plugin-contracts'
import { CompiledQuery, type Kysely, type Transaction } from 'kysely'

import {
  buildInstallationStorageVerificationSql,
  evaluateInstallationStorageFacts,
  quoteIdentifier,
} from '../../../../../scripts/db-v1/plugin-installation-storage-template.mjs'
import { runWithDatabaseTenantContext } from '../../services/DatabaseTenantContext'

import { InstallationHardeningError, hardenInstallationSchema, type SqlExecutor } from './hardening'
import {
  MigrationSourceError,
  declaredMigrationsOf,
  loadMigrationSql,
  type PluginReleaseBundleReader,
} from './migration-source'
import { findMigrationStatementFindings, findPluginSqlGuardViolations } from './sql-guard'

/**
 * PLAT-101 S3: the installation service's storage half. It applies the pending storage migrations
 * of one release to one installation's `plugin_i_<suffix>` schema.
 *
 * Internal only. No route reaches it; the PLAT-105 lifecycle composes it later. It must run on a
 * `sara_app` connection (decision D-A): every control-plane read and write below goes through the
 * W1-B/M9 tenant RLS policies with `app.tenant_id` set to the caller's tenant, so an installation,
 * release or ledger row of another tenant is simply absent.
 *
 * Per pending migration, ONE transaction:
 *   1. `pg_advisory_xact_lock(<installation key>)` — concurrent runs for the same installation are
 *      serialized per migration; every run re-reads and re-plans after acquiring it.
 *   2. Re-read the installation (state not uninstall_pending / uninstalled / failed; storage names
 *      equal the anchored derivation), the release, its plugin version and the M9 ledger.
 *   3. Re-plan with `planInstallation` (digest drift, undeclared applied migration and mid-list
 *      insertion are refused) and check the ledger ordinals are 1..N in declaration order.
 *   4. Load the SQL bytes from the verified release bundle, re-checking the file digest against the
 *      immutable manifest (`migration-source.ts`), and run the narrow SQL guard plus the migration
 *      statement rules BEFORE anything executes. A destructive migration needs `approveDestructive`.
 *   5. `SET LOCAL ROLE plugin_o_<suffix>`; `SET LOCAL search_path = "plugin_i_<suffix>", pg_catalog`;
 *      execute; harden (`hardening.ts`); `RESET ROLE`.
 *   6. Catalog postflight with the S2 comparator (the same query and evaluation the canonical
 *      Schema V1 verifier uses). Any violation refuses the COMMIT.
 *   7. Insert the M9 ledger row and a `plugin_audit` row; COMMIT.
 *
 * A crash between two migrations leaves the earlier ones committed with their ledger rows; the
 * next run plans an upgrade and resumes. On a failure the transaction rolls back (ledger, schema
 * and publication unchanged), then a separate transaction marks the release `failed` with
 * `failure_json` and appends a `failed` audit row. The publication pointer is never read or
 * written here.
 */

export type InstallationStorageActorType = 'user' | 'platform_admin' | 'system'

export interface InstallationStorageActor {
  readonly type: InstallationStorageActorType
  readonly id: string
}

export interface ApplyReleaseStorageInput {
  readonly tenantId: string
  readonly installationId: string
  readonly releaseId: string
  readonly actor: InstallationStorageActor
  /** Explicit approval for migrations the manifest declares `destructive: true`. */
  readonly approveDestructive?: boolean
  readonly correlationId?: string
}

export interface MigrationAppliedEvent {
  readonly installationId: string
  readonly releaseId: string
  readonly key: string
  readonly ordinal: number
}

export interface InstallationStorageDependencies {
  /** A Kysely instance on a `sara_app` connection pool. */
  readonly db: Kysely<any>
  readonly bundleReader: PluginReleaseBundleReader
  readonly lockTimeoutMs?: number
  readonly statementTimeoutMs?: number
  /**
   * Called after each migration's transaction COMMITTED. It runs outside every transaction: an
   * error it throws propagates unchanged and marks nothing failed, exactly like a process crash
   * between two migrations.
   */
  readonly onMigrationApplied?: (event: MigrationAppliedEvent) => void | Promise<void>
}

export interface ApplyReleaseStorageResult {
  /** The plan observed by the first transaction of this run. */
  readonly plan: InstallationPlanKind
  /** Keys this run applied, in order. Empty for a no-op or when a concurrent run applied them. */
  readonly applied: readonly string[]
}

export type InstallationStorageRefusalCode =
  | 'invalid_input'
  | 'installation_not_found'
  | 'installation_state_refused'
  | 'installation_binding_mismatch'
  | 'release_not_found'
  | 'release_status_refused'
  | 'plugin_version_not_visible'
  | 'destructive_not_approved'
  | 'installation_busy'

/** Nothing was attempted; the release is not marked failed. */
export class InstallationStorageRefusedError extends Error {
  readonly name = 'InstallationStorageRefusedError'

  constructor(
    readonly code: InstallationStorageRefusalCode,
    message: string
  ) {
    super(message)
  }
}

export type InstallationStorageFailureCode =
  | 'manifest_invalid'
  | 'plan_refused'
  | 'ledger_order_mismatch'
  | 'migration_source_refused'
  | 'sql_guard_refused'
  | 'undeclared_destructive'
  | 'migration_failed'
  | 'hardening_failed'
  | 'role_not_restored'
  | 'postflight_failed'

/** The migration transaction rolled back and the release was marked failed. */
export class InstallationStorageFailedError extends Error {
  readonly name = 'InstallationStorageFailedError'

  constructor(
    readonly code: InstallationStorageFailureCode,
    message: string,
    readonly migrationKey: string | null,
    readonly details: Readonly<Record<string, unknown>>,
    readonly releaseMarkedFailed: boolean
  ) {
    super(message)
  }
}

export const INSTALLATION_STORAGE_AUDIT_OPERATION = 'plugin.installation.storage.migrate'
const REFUSED_INSTALLATION_STATES = new Set(['uninstall_pending', 'uninstalled', 'failed'])
const APPLICABLE_RELEASE_STATUSES = new Set(['staged', 'eligible'])
const CANONICAL_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u
const ACTOR_TYPES = new Set<InstallationStorageActorType>(['user', 'platform_admin', 'system'])
const MAX_FAILURE_MESSAGE = 2000

/** The advisory lock key text; hashed by hashtextextended inside the database. */
export const installationStorageLockKey = (installationId: string): string =>
  `sara:plugin_installation_storage:${installationId}`

class Refusal extends Error {
  constructor(
    readonly code: InstallationStorageRefusalCode,
    message: string,
    readonly auditable: { pluginId: string | null } | null
  ) {
    super(message)
  }
}

class Failure extends Error {
  constructor(
    readonly code: InstallationStorageFailureCode,
    message: string,
    readonly migrationKey: string | null,
    readonly details: Record<string, unknown>,
    readonly scope: { pluginId: string; pluginVersionId: string }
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
  readonly plugin_id: string
  readonly plugin_version_id: string
  readonly bundle_sha256: string
  readonly status: string
}

interface VersionRow {
  readonly manifest_json: unknown
  readonly bundle_ref: string
  readonly bundle_sha256: string
  readonly release_status: string
}

interface LedgerRow {
  readonly migration_key: string
  readonly ordinal: number
  readonly sha256: string
}

type Step =
  | { readonly kind: 'done'; readonly plan: InstallationPlan }
  | {
      readonly kind: 'applied'
      readonly plan: InstallationPlan
      readonly key: string
      readonly ordinal: number
    }

const executorFor =
  (trx: Transaction<any>): SqlExecutor =>
  async <Row>(text: string, values: readonly unknown[] = []) =>
    (await trx.executeQuery<Row>(CompiledQuery.raw(text, [...values]))).rows

const validateInput = (input: ApplyReleaseStorageInput): void => {
  for (const [label, value] of [
    ['tenantId', input.tenantId],
    ['installationId', input.installationId],
    ['releaseId', input.releaseId],
  ] as const) {
    if (typeof value !== 'string' || !CANONICAL_UUID.test(value)) {
      throw new InstallationStorageRefusedError(
        'invalid_input',
        `${label} must be a canonical lowercase UUID`
      )
    }
  }
  if (
    !input.actor ||
    !ACTOR_TYPES.has(input.actor.type) ||
    typeof input.actor.id !== 'string' ||
    input.actor.id.length < 1 ||
    input.actor.id.length > 200
  ) {
    throw new InstallationStorageRefusedError('invalid_input', 'actor must name a type and an id')
  }
  if (input.correlationId !== undefined && !CANONICAL_UUID.test(input.correlationId)) {
    throw new InstallationStorageRefusedError(
      'invalid_input',
      'correlationId must be a canonical UUID'
    )
  }
}

/** Tenant context, timeouts and the per-installation advisory lock for one transaction. */
const openScope = async (
  execute: SqlExecutor,
  input: ApplyReleaseStorageInput,
  dependencies: InstallationStorageDependencies
): Promise<string> => {
  const [session] = await execute<{ role: string }>(
    `SELECT pg_catalog.set_config('lock_timeout', $1, true),
            pg_catalog.set_config('statement_timeout', $2, true),
            current_user::text AS role`,
    [
      String(dependencies.lockTimeoutMs ?? 30_000),
      String(dependencies.statementTimeoutMs ?? 120_000),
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
        `installation ${input.installationId} storage is locked by another run`,
        null
      )
    }
    throw error
  }
  return session!.role
}

const readInstallation = async (
  execute: SqlExecutor,
  input: ApplyReleaseStorageInput
): Promise<InstallationRow> => {
  const [installation] = await execute<InstallationRow>(
    `SELECT plugin_id::text AS plugin_id, state, storage_schema, storage_role
       FROM public.plugin_installation
      WHERE tenant_id = $1::uuid AND id = $2::uuid
        FOR SHARE`,
    [input.tenantId, input.installationId]
  )
  if (!installation) {
    throw new Refusal(
      'installation_not_found',
      `installation ${input.installationId} is not visible to tenant ${input.tenantId}`,
      null
    )
  }
  const auditable = { pluginId: installation.plugin_id }
  if (REFUSED_INSTALLATION_STATES.has(installation.state)) {
    throw new Refusal(
      'installation_state_refused',
      `installation ${input.installationId} is ${installation.state}; storage is not migrated`,
      auditable
    )
  }
  const names = derivePluginInstallationNames(input.installationId)
  if (
    installation.storage_schema !== names.schemaName ||
    installation.storage_role !== names.roleName
  ) {
    throw new Refusal(
      'installation_binding_mismatch',
      `installation ${input.installationId} storage binding differs from the anchored derivation`,
      auditable
    )
  }
  return installation
}

const readRelease = async (
  execute: SqlExecutor,
  input: ApplyReleaseStorageInput,
  installation: InstallationRow
): Promise<{ release: ReleaseRow; version: VersionRow }> => {
  const auditable = { pluginId: installation.plugin_id }
  const [release] = await execute<ReleaseRow>(
    `SELECT plugin_id::text AS plugin_id, plugin_version_id::text AS plugin_version_id,
            bundle_sha256, status
       FROM public.plugin_release
      WHERE tenant_id = $1::uuid AND installation_id = $2::uuid AND id = $3::uuid`,
    [input.tenantId, input.installationId, input.releaseId]
  )
  if (!release) {
    throw new Refusal(
      'release_not_found',
      `release ${input.releaseId} does not belong to installation ${input.installationId}`,
      auditable
    )
  }
  if (!APPLICABLE_RELEASE_STATUSES.has(release.status)) {
    throw new Refusal(
      'release_status_refused',
      `release ${input.releaseId} is ${release.status}; only staged or eligible releases are applied`,
      auditable
    )
  }
  const [version] = await execute<VersionRow>(
    `SELECT manifest_json, bundle_ref, bundle_sha256, release_status
       FROM public.plugin_version
      WHERE id = $1::uuid AND plugin_id = $2::uuid`,
    [release.plugin_version_id, release.plugin_id]
  )
  if (
    !version ||
    version.release_status !== 'released' ||
    version.bundle_sha256 !== release.bundle_sha256
  ) {
    throw new Refusal(
      'plugin_version_not_visible',
      `plugin version ${release.plugin_version_id} of release ${input.releaseId} is not a released version`,
      auditable
    )
  }
  return { release, version }
}

const plan = (
  declared: readonly PluginMigration[],
  ledger: readonly LedgerRow[],
  scope: { pluginId: string; pluginVersionId: string }
): InstallationPlan => {
  let result: InstallationPlan
  try {
    result = planInstallation(
      declared,
      ledger.map((row) => ({ key: row.migration_key, sha256: row.sha256 }))
    )
  } catch (error) {
    if (error instanceof InstallationPlanError) {
      throw new Failure('plan_refused', error.message, null, {}, scope)
    }
    throw error
  }
  // The planner proves the applied keys are a prefix of the declaration; the ledger must also
  // have recorded them in that order, at ordinals 1..N.
  for (const [index, row] of ledger.entries()) {
    if (row.ordinal !== index + 1 || row.migration_key !== declared[index]?.key) {
      throw new Failure(
        'ledger_order_mismatch',
        `ledger row "${row.migration_key}" has ordinal ${row.ordinal}, but the manifest declares it at position ${
          declared.findIndex((migration) => migration.key === row.migration_key) + 1
        }`,
        row.migration_key,
        {},
        scope
      )
    }
  }
  return result
}

const insertAudit = async (
  execute: SqlExecutor,
  input: ApplyReleaseStorageInput,
  correlationId: string,
  row: {
    readonly result: 'succeeded' | 'failed' | 'denied'
    readonly pluginId: string | null
    readonly pluginVersionId: string | null
    readonly reason: string | null
    readonly metadata: Record<string, unknown>
  }
): Promise<void> => {
  await execute(
    `INSERT INTO public.plugin_audit (
       tenant_id, installation_id, plugin_id, plugin_version_id, operation, result, actor_type,
       actor_id, subject_type, subject_id, correlation_id, reason, metadata_json
     ) VALUES (
       $1::uuid, $2::uuid, $3::uuid, $4::uuid, $5, $6, $7, $8, 'plugin_release', $9, $10::uuid,
       $11, $12::jsonb
     )`,
    [
      input.tenantId,
      input.installationId,
      row.pluginId,
      row.pluginVersionId,
      INSTALLATION_STORAGE_AUDIT_OPERATION,
      row.result,
      input.actor.type,
      input.actor.id,
      input.releaseId,
      correlationId,
      row.reason,
      JSON.stringify(row.metadata),
    ]
  )
}

const truncate = (text: string): string =>
  text.length > MAX_FAILURE_MESSAGE ? `${text.slice(0, MAX_FAILURE_MESSAGE)}…` : text

const describeDatabaseError = (error: unknown): Record<string, unknown> => {
  const record = error as { code?: unknown; message?: unknown }
  return {
    ...(typeof record?.code === 'string' ? { sqlstate: record.code } : {}),
    message: truncate(error instanceof Error ? error.message : String(error)),
  }
}

/** One transaction: apply the next pending migration, or report that none is pending. */
const applyNextMigration = async (
  trx: Transaction<any>,
  input: ApplyReleaseStorageInput,
  dependencies: InstallationStorageDependencies,
  correlationId: string
): Promise<Step> => {
  const execute = executorFor(trx)
  const connectionRole = await openScope(execute, input, dependencies)
  const installation = await readInstallation(execute, input)
  const { release, version } = await readRelease(execute, input, installation)
  const scope = { pluginId: release.plugin_id, pluginVersionId: release.plugin_version_id }

  let declared: readonly PluginMigration[]
  try {
    declared = declaredMigrationsOf(version.manifest_json)
  } catch (error) {
    throw new Failure('manifest_invalid', (error as Error).message, null, {}, scope)
  }
  const ledger = await execute<LedgerRow>(
    `SELECT migration_key, ordinal, sha256
       FROM public.plugin_installation_migration
      WHERE tenant_id = $1::uuid AND installation_id = $2::uuid
      ORDER BY ordinal`,
    [input.tenantId, input.installationId]
  )
  const currentPlan = plan(declared, ledger, scope)
  const migration = currentPlan.pending[0]
  if (migration === undefined) return { kind: 'done', plan: currentPlan }
  const ordinal = declared.indexOf(migration) + 1

  if (migration.destructive && input.approveDestructive !== true) {
    throw new Refusal(
      'destructive_not_approved',
      `migration "${migration.key}" is declared destructive and needs an explicit approval`,
      { pluginId: installation.plugin_id }
    )
  }

  let text: string
  try {
    text = await loadMigrationSql(
      dependencies.bundleReader,
      {
        pluginVersionId: release.plugin_version_id,
        bundleRef: version.bundle_ref,
        bundleSha256: version.bundle_sha256,
        manifestJson: version.manifest_json,
      },
      migration
    )
  } catch (error) {
    if (error instanceof MigrationSourceError) {
      throw new Failure(
        'migration_source_refused',
        error.message,
        migration.key,
        { source_code: error.code },
        scope
      )
    }
    throw error
  }

  // Refuse before execution: nothing below runs unless both token rules accept the text.
  const statementFindings = findMigrationStatementFindings(text)
  const violations = [...findPluginSqlGuardViolations(text), ...statementFindings.violations]
  if (violations.length > 0) {
    throw new Failure(
      'sql_guard_refused',
      `migration "${migration.key}" refused by the plugin SQL guard: ${violations
        .map((violation) => `${violation.rule} (${violation.detail})`)
        .join('; ')}`,
      migration.key,
      {
        violations: violations.slice(0, 20).map(({ rule, offset, depth, detail }) => ({
          rule,
          offset,
          depth,
          detail,
        })),
      },
      scope
    )
  }
  if (statementFindings.destructive.length > 0 && !migration.destructive) {
    throw new Failure(
      'undeclared_destructive',
      `migration "${migration.key}" contains ${statementFindings.destructive
        .map((finding) => finding.detail)
        .join(', ')} but is not declared destructive`,
      migration.key,
      { destructive: statementFindings.destructive.slice(0, 20) },
      scope
    )
  }

  const names = derivePluginInstallationNames(input.installationId)
  await execute(`SET LOCAL ROLE ${quoteIdentifier(names.ownerRoleName)}`)
  await execute(`SET LOCAL search_path = ${quoteIdentifier(names.schemaName)}, pg_catalog`)
  try {
    await execute(text)
  } catch (error) {
    throw new Failure(
      'migration_failed',
      `migration "${migration.key}" failed: ${truncate((error as Error).message)}`,
      migration.key,
      describeDatabaseError(error),
      scope
    )
  }
  let hardened: Awaited<ReturnType<typeof hardenInstallationSchema>>
  try {
    hardened = await hardenInstallationSchema(execute, {
      schemaName: names.schemaName,
      runtimeRoleName: names.roleName,
      tenantId: input.tenantId,
    })
  } catch (error) {
    throw new Failure(
      'hardening_failed',
      `installation hardening after "${migration.key}" failed: ${truncate((error as Error).message)}`,
      migration.key,
      error instanceof InstallationHardeningError
        ? { hardening_code: error.code }
        : describeDatabaseError(error),
      scope
    )
  }
  await execute('RESET ROLE')
  await execute('SET LOCAL search_path = pg_catalog, public')
  const [restored] = await execute<{ role: string }>('SELECT current_user::text AS role')
  if (restored?.role !== connectionRole) {
    throw new Failure(
      'role_not_restored',
      `RESET ROLE left ${restored?.role} instead of ${connectionRole}`,
      migration.key,
      {},
      scope
    )
  }

  const [facts] = await execute<Record<string, unknown>>(
    buildInstallationStorageVerificationSql({ installationId: input.installationId })
  )
  const evaluation = evaluateInstallationStorageFacts(facts ?? {}, {
    installationId: input.installationId,
  })
  if (!evaluation.ok) {
    throw new Failure(
      'postflight_failed',
      `installation storage after "${migration.key}" differs from the reviewed template: ${evaluation.violations
        .slice(0, 5)
        .join('; ')}`,
      migration.key,
      { status: evaluation.status, violations: evaluation.violations.slice(0, 50) },
      scope
    )
  }

  await execute(
    `INSERT INTO public.plugin_installation_migration (
       tenant_id, installation_id, release_id, plugin_version_id, migration_key, ordinal, sha256,
       destructive, applied_by_actor_id
     ) VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid, $5, $6, $7, $8, $9)`,
    [
      input.tenantId,
      input.installationId,
      input.releaseId,
      release.plugin_version_id,
      migration.key,
      ordinal,
      migration.sha256,
      migration.destructive,
      input.actor.id,
    ]
  )
  await insertAudit(execute, input, correlationId, {
    result: 'succeeded',
    pluginId: release.plugin_id,
    pluginVersionId: release.plugin_version_id,
    reason: null,
    metadata: {
      migration_key: migration.key,
      ordinal,
      sha256: migration.sha256,
      destructive: migration.destructive,
      destructive_approved: migration.destructive ? true : undefined,
      plan: currentPlan.kind,
      tables: hardened.tables,
      sequences: hardened.sequences,
    },
  })
  return { kind: 'applied', plan: currentPlan, key: migration.key, ordinal }
}

/** Separate transaction after a rollback: mark the release failed and append a failed audit. */
const recordFailure = async (
  db: Kysely<any>,
  input: ApplyReleaseStorageInput,
  dependencies: InstallationStorageDependencies,
  correlationId: string,
  failure: Failure
): Promise<boolean> =>
  db.transaction().execute(async (trx) => {
    const execute = executorFor(trx)
    await openScope(execute, input, dependencies)
    const failureJson = {
      code: failure.code,
      message: truncate(failure.message),
      migration_key: failure.migrationKey,
      details: failure.details,
      correlation_id: correlationId,
      failed_at: new Date().toISOString(),
    }
    const marked = await execute(
      `UPDATE public.plugin_release
          SET status = 'failed', failure_json = $4::jsonb, updated_at = pg_catalog.now()
        WHERE tenant_id = $1::uuid AND installation_id = $2::uuid AND id = $3::uuid
          AND status IN ('staged', 'eligible')
        RETURNING id`,
      [input.tenantId, input.installationId, input.releaseId, JSON.stringify(failureJson)]
    )
    await insertAudit(execute, input, correlationId, {
      result: 'failed',
      pluginId: failure.scope.pluginId,
      pluginVersionId: failure.scope.pluginVersionId,
      reason: failure.code,
      metadata: { ...failureJson, release_marked_failed: marked.length === 1 },
    })
    return marked.length === 1
  })

const recordDenial = async (
  db: Kysely<any>,
  input: ApplyReleaseStorageInput,
  dependencies: InstallationStorageDependencies,
  correlationId: string,
  refusal: Refusal
): Promise<void> => {
  if (refusal.auditable === null) return
  await db.transaction().execute(async (trx) => {
    const execute = executorFor(trx)
    await openScope(execute, input, dependencies)
    await insertAudit(execute, input, correlationId, {
      result: 'denied',
      pluginId: refusal.auditable!.pluginId,
      pluginVersionId: null,
      reason: refusal.code,
      metadata: { code: refusal.code, message: truncate(refusal.message) },
    })
  })
}

/**
 * Apply every pending storage migration of one release to one installation, one transaction per
 * migration. Returns when nothing is pending; throws InstallationStorageRefusedError (nothing
 * attempted) or InstallationStorageFailedError (rolled back, release marked failed).
 */
export async function applyReleaseStorage(
  input: ApplyReleaseStorageInput,
  dependencies: InstallationStorageDependencies
): Promise<ApplyReleaseStorageResult> {
  validateInput(input)
  const correlationId = input.correlationId ?? randomUUID()
  return runWithDatabaseTenantContext({ tenantId: input.tenantId, isPlatformAdmin: false }, () =>
    run(input, dependencies, correlationId)
  )
}

const run = async (
  input: ApplyReleaseStorageInput,
  dependencies: InstallationStorageDependencies,
  correlationId: string
): Promise<ApplyReleaseStorageResult> => {
  const applied: string[] = []
  let firstPlan: InstallationPlanKind | null = null
  // Each iteration applies one migration or finds none pending; the manifest caps migrations at
  // 200, so the bound only guards against a ledger that never converges.
  for (let iteration = 0; iteration <= 201; iteration += 1) {
    let step: Step
    try {
      step = await dependencies.db
        .transaction()
        .execute((trx) => applyNextMigration(trx, input, dependencies, correlationId))
    } catch (error) {
      if (error instanceof Refusal) {
        await recordDenial(dependencies.db, input, dependencies, correlationId, error)
        throw new InstallationStorageRefusedError(error.code, error.message)
      }
      if (error instanceof Failure) {
        const marked = await recordFailure(
          dependencies.db,
          input,
          dependencies,
          correlationId,
          error
        )
        throw new InstallationStorageFailedError(
          error.code,
          error.message,
          error.migrationKey,
          error.details,
          marked
        )
      }
      throw error
    }
    firstPlan ??= step.plan.kind
    if (step.kind === 'done') return { plan: firstPlan, applied }
    applied.push(step.key)
    await dependencies.onMigrationApplied?.({
      installationId: input.installationId,
      releaseId: input.releaseId,
      key: step.key,
      ordinal: step.ordinal,
    })
  }
  throw new Error(`installation ${input.installationId} storage did not converge`)
}
