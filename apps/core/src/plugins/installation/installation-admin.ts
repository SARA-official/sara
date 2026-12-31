import { randomUUID } from 'node:crypto'

import { derivePluginInstallationNames } from '@sara/plugin-contracts'
import { CompiledQuery, type Kysely, type Transaction } from 'kysely'

import { runWithDatabaseTenantContext } from '../../services/DatabaseTenantContext'
import {
  PluginPermissionStoreUnavailableError,
  readEffectiveGrants,
  type PermissionStoreQueryable,
} from '../permissions/effective-grants'

import type { SqlExecutor } from './hardening'
import type { InstallationStorageActor } from './storage-installer'
import { installationStorageLockKey } from './storage-installer'

/**
 * Platform-admin installation administration for one tenant: create, list/read, disable/enable and
 * the PLAT-106 permission approval of a release. It completes the PLAT-105 lifecycle
 * (`release-lifecycle.ts`), which operates only on installations that already exist.
 *
 * Same contract as the lifecycle:
 *
 * - every operation is ONE `sara_app` transaction with `app.tenant_id` set to the named tenant
 *   (tenant RLS, never platform-admin bypass), so another tenant's installation is simply not found
 *   and a blocked catalog entry is simply not visible;
 * - every write on an existing installation first takes the per-installation advisory lock the
 *   lifecycle and the storage installer take, then re-reads its state under a row lock;
 * - every success appends one `plugin_audit` row in the same transaction (the approval's success
 *   row is written by the PLAT-106 trigger); a refusal on a visible installation appends a `denied`
 *   row in a separate transaction; the refused transaction changed nothing;
 * - refusals carry bounded codes only.
 *
 * Creating an installation records the control-plane row only (state `draft`, storage names from
 * `derivePluginInstallationNames`). It does NOT provision the storage schema or roles; that stays
 * the reviewed direct-administrator template (`scripts/db-v1/plugin-installation-storage-template`).
 * A release that declares no storage migrations needs no provisioned storage to be tested.
 *
 * Disable sets `state = 'disabled'`. Every reader treats only `active` (gateway resolution,
 * `evaluatePointer`) or `active`/`testing` (effective grants, storage scope resolver, runner claim)
 * as serving, so a disabled installation resolves to 410 `installation_not_active`, holds no
 * effective scope and cannot be claimed. The PLAT-106 trigger advances `permission_epoch` on every
 * installation UPDATE, so disable and enable each invalidate cached grants. Enable returns to
 * `active` when a publication exists and to `testing` otherwise (the state `test` leaves behind).
 */

export type InstallationAdminOperation = 'create' | 'disable' | 'enable' | 'permission_approve'

export const INSTALLATION_ADMIN_AUDIT_OPERATIONS: Readonly<
  Record<InstallationAdminOperation, string>
> = Object.freeze({
  create: 'plugin.installation.create',
  disable: 'plugin.installation.disable',
  enable: 'plugin.installation.enable',
  // The PLAT-106 approval trigger writes the success row under this same operation name.
  permission_approve: 'permission.approve',
})

export type InstallationAdminRefusalCode =
  | 'invalid_input'
  | 'tenant_not_found'
  | 'plugin_not_found'
  | 'installation_exists'
  | 'installation_not_found'
  | 'installation_state_refused'
  | 'release_not_found'
  | 'release_status_refused'
  | 'approval_scopes_mismatch'
  | 'approval_exists'
  | 'installation_busy'
  | 'permission_store_unavailable'

/** Nothing changed. */
export class InstallationAdminRefusedError extends Error {
  readonly name = 'InstallationAdminRefusedError'

  constructor(
    readonly code: InstallationAdminRefusalCode,
    message: string
  ) {
    super(message)
  }
}

export interface InstallationAdminDependencies {
  /** A Kysely instance on a `sara_app` connection pool. */
  readonly db: Kysely<any>
  readonly lockTimeoutMs?: number
  readonly statementTimeoutMs?: number
  /** Test seam: defaults to `randomUUID`. Must return a canonical lowercase UUID. */
  readonly newInstallationId?: () => string
}

interface TenantInput {
  readonly tenantId: string
  readonly actor: InstallationStorageActor
  readonly correlationId?: string
  readonly requestId?: string
}

interface InstallationInput extends TenantInput {
  readonly installationId: string
}

export interface CreateInstallationInput extends TenantInput {
  readonly pluginId: string
}
export type ListInstallationsInput = Pick<TenantInput, 'tenantId'>
export type GetInstallationInput = Pick<InstallationInput, 'tenantId' | 'installationId'>
export interface DisableInstallationInput extends InstallationInput {
  readonly reason?: string
}
export type EnableInstallationInput = InstallationInput
export interface ApprovePermissionsInput extends InstallationInput {
  readonly releaseId: string
  /** Must equal the release manifest's declared scope set exactly: the admin approves what they saw. */
  readonly scopes: readonly string[]
}

export interface InstallationSummary {
  readonly installationId: string
  readonly tenantId: string
  readonly pluginId: string
  readonly pluginSlug: string | null
  readonly pluginName: string | null
  readonly publisher: string | null
  readonly catalogStatus: string | null
  readonly state: string
  readonly storageSchema: string
  readonly storageRole: string
  readonly permissionEpoch: number
  readonly disabledReason: string | null
  readonly disabledAt: string | null
  readonly createdAt: string
  readonly updatedAt: string
  readonly publication: {
    readonly activeReleaseId: string
    readonly generation: number
    readonly activatedAt: string
    readonly releaseStatus: string | null
    readonly pluginVersionId: string | null
    readonly version: string | null
  } | null
}

/**
 * One `ui.surfaces` entry of the active release's manifest, reduced to what a caller outside the
 * runner is allowed to see: an id, a display title, the surface's external route (`entry`, never
 * the manifest's bundle-relative `entrypoint` file path -- that stays internal to the runner and the
 * gateway) and its kind. `required_scope`, `icon_key` and `sort_order` are left out; a surface-level
 * grant decision is not exposed here, only the installation's overall `effectiveScopes` below.
 */
export interface InstallationSurfaceSummary {
  readonly id: string
  readonly title: string
  readonly entry: string
  readonly kind: string
}

export interface InstallationActiveVersionSummary {
  readonly version: string
  readonly surfaces: readonly InstallationSurfaceSummary[]
  readonly declaredScopes: readonly string[]
}

/**
 * `get()`'s result: the summary plus what `PLG-L03`'s installation detail page needs to render the
 * active release's declared surfaces and the installation's actual grants side by side --
 * `activeVersion` (`null` without a publication) and `effectiveScopes` (PLAT-106's
 * `readEffectiveGrants`, the single definition of "effective": declared, allowed, not denied). Both
 * reads run in the same tenant-RLS transaction as the summary, so they describe the same instant.
 */
export interface InstallationDetail extends InstallationSummary {
  readonly activeVersion: InstallationActiveVersionSummary | null
  readonly effectiveScopes: readonly string[]
}

/**
 * One active installation's entry for the product's main navigation: the installation, its
 * display name and the first `ui.surfaces` entry of its active release. `surfaceGranted` says
 * whether the installation holds every scope its active release declares -- a yes/no, never the
 * scopes themselves. No storage names, epochs or release ids leave through this shape.
 */
export interface InstallationNavigationEntry {
  readonly installationId: string
  readonly pluginName: string | null
  readonly pluginSlug: string | null
  readonly surface: InstallationSurfaceSummary
  readonly surfaceGranted: boolean
}

export interface CreateInstallationResult {
  readonly installationId: string
  readonly state: 'draft'
  readonly storageSchema: string
  readonly storageRole: string
}

export interface StateChangeResult {
  readonly installationId: string
  readonly state: string
  readonly previousState: string
  readonly permissionEpoch: number
  readonly changed: boolean
}

export interface ApprovePermissionsResult {
  readonly approvalId: string
  readonly releaseId: string
  readonly declaredScopes: readonly string[]
  /**
   * The installation-level allow grants this approval wrote (PLAT-106): every approved scope that
   * had no active allow yet. A scope already allowed by an earlier approval is not duplicated.
   */
  readonly grantedScopes: readonly string[]
  /** The installation's permission epoch after the approval (advanced once per grant written). */
  readonly permissionEpoch: number
}

const CANONICAL_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u
const ACTOR_TYPES = new Set(['user', 'platform_admin', 'system'])
const DISABLEABLE_STATES = new Set(['active', 'testing'])
const APPROVABLE_RELEASE_STATUSES = new Set(['staged', 'eligible'])
const MAX_MESSAGE = 2000
const MAX_REASON = 500
const MAX_SCOPES = 200
const SCOPE_PATTERN = /^[a-z][a-z0-9]*(\.[a-z0-9_-]+)+$/u
const LIST_LIMIT = 500
const DEFAULT_DISABLED_REASON = 'disabled by platform admin'

class Refusal extends Error {
  constructor(
    readonly code: InstallationAdminRefusalCode,
    message: string,
    /** Where a denied audit row may be written; `null` when no visible installation exists. */
    readonly auditable: { installationId: string; pluginId: string } | null
  ) {
    super(message)
  }
}

const executorFor =
  (trx: Transaction<any>): SqlExecutor =>
  async <Row>(text: string, values: readonly unknown[] = []) =>
    (await trx.executeQuery<Row>(CompiledQuery.raw(text, [...values]))).rows

const truncate = (text: string): string =>
  text.length > MAX_MESSAGE ? `${text.slice(0, MAX_MESSAGE)}…` : text

const sqlStateOf = (error: unknown): string | null => {
  const code = (error as { code?: unknown } | null)?.code
  return typeof code === 'string' && /^[0-9A-Z]{5}$/u.test(code) ? code : null
}

const constraintOf = (error: unknown): string | null => {
  const constraint = (error as { constraint?: unknown } | null)?.constraint
  return typeof constraint === 'string' ? constraint : null
}

const iso = (value: unknown): string =>
  value instanceof Date ? value.toISOString() : String(value)

const requireUuid = (label: string, value: unknown): void => {
  if (typeof value !== 'string' || !CANONICAL_UUID.test(value)) {
    throw new InstallationAdminRefusedError(
      'invalid_input',
      `${label} must be a canonical lowercase UUID`
    )
  }
}

const validateTenant = (input: TenantInput): void => {
  requireUuid('tenantId', input.tenantId)
  if (
    !input.actor ||
    !ACTOR_TYPES.has(input.actor.type) ||
    typeof input.actor.id !== 'string' ||
    input.actor.id.length < 1 ||
    input.actor.id.length > 200
  ) {
    throw new InstallationAdminRefusedError('invalid_input', 'actor must name a type and an id')
  }
  if (input.correlationId !== undefined) requireUuid('correlationId', input.correlationId)
  if (
    input.requestId !== undefined &&
    (typeof input.requestId !== 'string' || input.requestId.length > 200)
  ) {
    throw new InstallationAdminRefusedError('invalid_input', 'requestId must be at most 200 chars')
  }
}

const validateInstallation = (input: InstallationInput): void => {
  validateTenant(input)
  requireUuid('installationId', input.installationId)
}

interface InstallationRow {
  readonly id: string
  readonly plugin_id: string
  readonly state: string
  readonly permission_epoch: string | number
}

interface SummaryRow {
  readonly id: string
  readonly tenant_id: string
  readonly plugin_id: string
  readonly slug: string | null
  readonly name: string | null
  readonly publisher: string | null
  readonly catalog_status: string | null
  readonly state: string
  readonly storage_schema: string
  readonly storage_role: string
  readonly permission_epoch: string | number
  readonly disabled_reason: string | null
  readonly disabled_at: Date | string | null
  readonly created_at: Date | string
  readonly updated_at: Date | string
  readonly active_release_id: string | null
  readonly generation: string | number | null
  readonly activated_at: Date | string | null
  readonly release_status: string | null
  readonly plugin_version_id: string | null
  readonly version: string | null
}

const SUMMARY_SELECT = `
  SELECT installation.id::text AS id, installation.tenant_id::text AS tenant_id,
         installation.plugin_id::text AS plugin_id, catalog.slug, catalog.name, catalog.publisher,
         catalog.status AS catalog_status, installation.state, installation.storage_schema,
         installation.storage_role, installation.permission_epoch, installation.disabled_reason,
         installation.disabled_at, installation.created_at, installation.updated_at,
         publication.active_release_id::text AS active_release_id, publication.generation,
         publication.activated_at, release.status AS release_status,
         release.plugin_version_id::text AS plugin_version_id, version.version
    FROM public.plugin_installation AS installation
    LEFT JOIN public.plugin_catalog AS catalog ON catalog.id = installation.plugin_id
    LEFT JOIN public.plugin_publication AS publication
      ON publication.tenant_id = installation.tenant_id
     AND publication.installation_id = installation.id
    LEFT JOIN public.plugin_release AS release
      ON release.tenant_id = publication.tenant_id
     AND release.installation_id = publication.installation_id
     AND release.id = publication.active_release_id
    LEFT JOIN public.plugin_version AS version
      ON version.id = release.plugin_version_id AND version.plugin_id = release.plugin_id
   WHERE installation.tenant_id = $1::uuid`

const toSummary = (row: SummaryRow): InstallationSummary => ({
  installationId: row.id,
  tenantId: row.tenant_id,
  pluginId: row.plugin_id,
  pluginSlug: row.slug,
  pluginName: row.name,
  publisher: row.publisher,
  catalogStatus: row.catalog_status,
  state: row.state,
  storageSchema: row.storage_schema,
  storageRole: row.storage_role,
  permissionEpoch: Number(row.permission_epoch),
  disabledReason: row.disabled_reason,
  disabledAt: row.disabled_at === null ? null : iso(row.disabled_at),
  createdAt: iso(row.created_at),
  updatedAt: iso(row.updated_at),
  publication:
    row.active_release_id === null
      ? null
      : {
          activeReleaseId: row.active_release_id,
          generation: Number(row.generation),
          activatedAt: iso(row.activated_at),
          releaseStatus: row.release_status,
          pluginVersionId: row.plugin_version_id,
          version: row.version,
        },
})

interface AuditRow {
  readonly installationId: string
  readonly pluginId: string
  readonly pluginVersionId?: string | null
  readonly subjectType: 'plugin_installation' | 'plugin_permission_approval'
  readonly subjectId: string
  readonly reason?: string
  readonly before?: Record<string, unknown>
  readonly after?: Record<string, unknown>
  readonly metadata?: Record<string, unknown>
}

const insertAudit = async (
  execute: SqlExecutor,
  operation: InstallationAdminOperation,
  input: TenantInput,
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
      row.installationId,
      row.pluginId,
      row.pluginVersionId ?? null,
      INSTALLATION_ADMIN_AUDIT_OPERATIONS[operation],
      result,
      input.actor.type,
      input.actor.id,
      row.subjectType,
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

const lockInstallation = async (
  execute: SqlExecutor,
  input: InstallationInput
): Promise<InstallationRow> => {
  const [installation] = await execute<InstallationRow>(
    `SELECT id::text AS id, plugin_id::text AS plugin_id, state, permission_epoch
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
  return installation
}

const ACTIVE_VERSION_MANIFEST_SELECT = `
  SELECT version.version, version.manifest_json
    FROM public.plugin_version AS version
   WHERE version.id = $1::uuid AND version.plugin_id = $2::uuid`

interface ActiveVersionManifestRow {
  readonly version: string
  readonly manifest_json: unknown
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

/** Distinct permission keys the manifest declares, sorted -- the same shape `declaredScopesOf` (the
 *  release-scoped approval read below) produces, but read directly off an already-fetched manifest
 *  rather than by re-querying the release. */
const declaredScopesFromManifest = (manifestJson: unknown): string[] => {
  const permissions =
    isRecord(manifestJson) && Array.isArray(manifestJson.permissions)
      ? manifestJson.permissions
      : []
  const keys = permissions
    .filter(isRecord)
    .map((permission) => permission.key)
    .filter((key): key is string => typeof key === 'string')
  return [...new Set(keys)].sort()
}

/** `ui.surfaces`, reduced to `InstallationSurfaceSummary`. A malformed entry is dropped rather than
 *  failing the whole read: the manifest was validated at registration, so this is defensive only. */
const surfacesFromManifest = (manifestJson: unknown): InstallationSurfaceSummary[] => {
  const ui = isRecord(manifestJson) ? manifestJson.ui : null
  const surfaces = isRecord(ui) && Array.isArray(ui.surfaces) ? ui.surfaces : []
  const result: InstallationSurfaceSummary[] = []
  for (const raw of surfaces) {
    if (!isRecord(raw)) continue
    const id = raw.key
    const entry = raw.route
    const kind = raw.kind
    const title = raw.label_i18n_key
    if (
      typeof id !== 'string' ||
      typeof entry !== 'string' ||
      typeof kind !== 'string' ||
      typeof title !== 'string'
    ) {
      continue
    }
    result.push({ id, title, entry, kind })
  }
  return result
}

const declaredScopesOf = async (
  execute: SqlExecutor,
  input: InstallationInput,
  releaseId: string
): Promise<string[]> =>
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

export class PluginInstallationAdminService {
  constructor(private readonly dependencies: InstallationAdminDependencies) {}

  /** Record a `draft` installation of a catalog plugin visible to the tenant. */
  async create(input: CreateInstallationInput): Promise<CreateInstallationResult> {
    validateTenant(input)
    requireUuid('pluginId', input.pluginId)
    const installationId = (this.dependencies.newInstallationId ?? randomUUID)()
    requireUuid('installationId', installationId)
    const names = derivePluginInstallationNames(installationId)
    const scoped = { ...input, installationId }
    try {
      return await this.operate('create', scoped, async (execute) => {
        // Tenant RLS hides a blocked catalog entry, so blocked and unknown answer the same.
        const [plugin] = await execute<{ status: string }>(
          'SELECT status FROM public.plugin_catalog WHERE id = $1::uuid',
          [input.pluginId]
        )
        if (!plugin || plugin.status === 'blocked') {
          throw new Refusal(
            'plugin_not_found',
            `plugin ${input.pluginId} is not available to tenant ${input.tenantId}`,
            null
          )
        }
        await this.refuseDuplicate(execute, input)
        await execute(
          `INSERT INTO public.plugin_installation
             (id, tenant_id, plugin_id, state, storage_schema, storage_role, created_by_actor_id)
           VALUES ($1::uuid, $2::uuid, $3::uuid, 'draft', $4, $5, $6)`,
          [
            installationId,
            input.tenantId,
            input.pluginId,
            names.schemaName,
            names.roleName,
            input.actor.id,
          ]
        )
        return {
          result: {
            installationId,
            state: 'draft' as const,
            storageSchema: names.schemaName,
            storageRole: names.roleName,
          },
          audit: {
            installationId,
            pluginId: input.pluginId,
            subjectType: 'plugin_installation' as const,
            subjectId: installationId,
            after: {
              state: 'draft',
              storage_schema: names.schemaName,
              storage_role: names.roleName,
            },
          },
        }
      })
    } catch (error) {
      // A concurrent create of the same (tenant, plugin) lost the unique race after our pre-check.
      if (
        sqlStateOf(error) === '23505' &&
        constraintOf(error) === 'plugin_installation_tenant_plugin_key'
      ) {
        throw new InstallationAdminRefusedError(
          'installation_exists',
          `tenant ${input.tenantId} already has an installation of plugin ${input.pluginId}`
        )
      }
      if (
        sqlStateOf(error) === '23503' &&
        constraintOf(error) === 'plugin_installation_tenant_fkey'
      ) {
        throw new InstallationAdminRefusedError(
          'tenant_not_found',
          `tenant ${input.tenantId} does not exist`
        )
      }
      throw error
    }
  }

  /** Every installation of the tenant with its active publication, newest first. */
  async list(input: ListInstallationsInput): Promise<readonly InstallationSummary[]> {
    requireUuid('tenantId', input.tenantId)
    return this.read(input.tenantId, async (execute) =>
      (
        await execute<SummaryRow>(
          `${SUMMARY_SELECT} ORDER BY installation.created_at DESC, installation.id LIMIT ${LIST_LIMIT}`,
          [input.tenantId]
        )
      ).map(toSummary)
    )
  }

  /**
   * The summary plus the active release's declared surfaces/scopes and the installation's actual
   * effective scopes -- PLG-L03's installation detail page. `activeVersion` is `null` without a
   * publication; `effectiveScopes` is always read (empty outside `active`/`testing`, PLAT-106's own
   * rule) so the page can compare "declared" against "actually granted" even then.
   */
  async get(input: GetInstallationInput): Promise<InstallationDetail> {
    requireUuid('tenantId', input.tenantId)
    requireUuid('installationId', input.installationId)
    const detail = await this.read(input.tenantId, async (execute) => {
      const [found] = await execute<SummaryRow>(
        `${SUMMARY_SELECT} AND installation.id = $2::uuid`,
        [input.tenantId, input.installationId]
      )
      if (!found) return null
      const summary = toSummary(found)
      let activeVersion: InstallationActiveVersionSummary | null = null
      if (summary.publication?.pluginVersionId) {
        const [versionRow] = await execute<ActiveVersionManifestRow>(
          ACTIVE_VERSION_MANIFEST_SELECT,
          [summary.publication.pluginVersionId, summary.pluginId]
        )
        if (versionRow) {
          activeVersion = {
            version: versionRow.version,
            surfaces: surfacesFromManifest(versionRow.manifest_json),
            declaredScopes: declaredScopesFromManifest(versionRow.manifest_json),
          }
        }
      }
      const effectiveScopes = await this.readEffectiveScopes(execute, input)
      return { summary, activeVersion, effectiveScopes }
    })
    if (detail === null) {
      throw new InstallationAdminRefusedError(
        'installation_not_found',
        `installation ${input.installationId} is not visible to tenant ${input.tenantId}`
      )
    }
    return {
      ...detail.summary,
      activeVersion: detail.activeVersion,
      effectiveScopes: detail.effectiveScopes,
    }
  }

  /**
   * The tenant's `active` installations whose active release declares at least one UI surface,
   * ordered by plugin name -- what the main navigation lists for every signed-in member. Read under
   * tenant RLS (never platform admin), so another tenant's installation cannot appear.
   */
  async listNavigationEntries(
    input: ListInstallationsInput
  ): Promise<readonly InstallationNavigationEntry[]> {
    requireUuid('tenantId', input.tenantId)
    return this.read(input.tenantId, async (execute) => {
      const rows = await execute<SummaryRow>(
        `${SUMMARY_SELECT} AND installation.state = 'active'
           AND release.plugin_version_id IS NOT NULL
         ORDER BY catalog.name, installation.id LIMIT ${LIST_LIMIT}`,
        [input.tenantId]
      )
      const entries: InstallationNavigationEntry[] = []
      for (const row of rows) {
        const summary = toSummary(row)
        const [versionRow] = await execute<ActiveVersionManifestRow>(
          ACTIVE_VERSION_MANIFEST_SELECT,
          [summary.publication!.pluginVersionId, summary.pluginId]
        )
        const surface = versionRow ? surfacesFromManifest(versionRow.manifest_json)[0] : undefined
        if (!versionRow || !surface) continue
        const declared = declaredScopesFromManifest(versionRow.manifest_json)
        const effective = await this.readEffectiveScopes(execute, {
          tenantId: input.tenantId,
          installationId: summary.installationId,
        })
        entries.push({
          installationId: summary.installationId,
          pluginName: summary.pluginName,
          pluginSlug: summary.pluginSlug,
          surface,
          surfaceGranted: declared.every((scope) => effective.includes(scope)),
        })
      }
      return entries
    })
  }

  /** `active`/`testing` -> `disabled`. Repeating it on a disabled installation changes nothing. */
  async disable(input: DisableInstallationInput): Promise<StateChangeResult> {
    validateInstallation(input)
    const reason = input.reason?.trim() || DEFAULT_DISABLED_REASON
    if (reason.length > MAX_REASON) {
      throw new InstallationAdminRefusedError(
        'invalid_input',
        `reason must be at most ${MAX_REASON} chars`
      )
    }
    return this.operate<StateChangeResult>('disable', input, async (execute) => {
      const installation = await lockInstallation(execute, input)
      const epoch = Number(installation.permission_epoch)
      if (installation.state === 'disabled') {
        return {
          result: {
            installationId: input.installationId,
            state: 'disabled',
            previousState: 'disabled',
            permissionEpoch: epoch,
            changed: false,
          },
          audit: null,
        }
      }
      if (!DISABLEABLE_STATES.has(installation.state)) {
        throw new Refusal(
          'installation_state_refused',
          `installation ${input.installationId} is ${installation.state}; only an active or testing installation is disabled`,
          { installationId: input.installationId, pluginId: installation.plugin_id }
        )
      }
      const [updated] = await execute<{ permission_epoch: string | number }>(
        `UPDATE public.plugin_installation
            SET state = 'disabled', disabled_reason = $3, disabled_at = pg_catalog.now(),
                updated_at = pg_catalog.now()
          WHERE tenant_id = $1::uuid AND id = $2::uuid
        RETURNING permission_epoch`,
        [input.tenantId, input.installationId, reason]
      )
      const permissionEpoch = Number(updated!.permission_epoch)
      return {
        result: {
          installationId: input.installationId,
          state: 'disabled',
          previousState: installation.state,
          permissionEpoch,
          changed: true,
        },
        audit: {
          installationId: input.installationId,
          pluginId: installation.plugin_id,
          subjectType: 'plugin_installation',
          subjectId: input.installationId,
          reason,
          before: { state: installation.state, permission_epoch: epoch },
          after: { state: 'disabled', permission_epoch: permissionEpoch },
        },
      }
    })
  }

  /** `disabled` -> `active` (a publication exists) or `testing` (none yet). */
  async enable(input: EnableInstallationInput): Promise<StateChangeResult> {
    validateInstallation(input)
    return this.operate<StateChangeResult>('enable', input, async (execute) => {
      const installation = await lockInstallation(execute, input)
      const epoch = Number(installation.permission_epoch)
      if (installation.state === 'active' || installation.state === 'testing') {
        return {
          result: {
            installationId: input.installationId,
            state: installation.state,
            previousState: installation.state,
            permissionEpoch: epoch,
            changed: false,
          },
          audit: null,
        }
      }
      if (installation.state !== 'disabled') {
        throw new Refusal(
          'installation_state_refused',
          `installation ${input.installationId} is ${installation.state}; only a disabled installation is enabled`,
          { installationId: input.installationId, pluginId: installation.plugin_id }
        )
      }
      const [publication] = await execute<{ active_release_id: string }>(
        `SELECT active_release_id::text AS active_release_id FROM public.plugin_publication
          WHERE tenant_id = $1::uuid AND installation_id = $2::uuid FOR SHARE`,
        [input.tenantId, input.installationId]
      )
      const next = publication ? 'active' : 'testing'
      const [updated] = await execute<{ permission_epoch: string | number }>(
        `UPDATE public.plugin_installation
            SET state = $3, disabled_reason = NULL, disabled_at = NULL,
                updated_at = pg_catalog.now()
          WHERE tenant_id = $1::uuid AND id = $2::uuid
        RETURNING permission_epoch`,
        [input.tenantId, input.installationId, next]
      )
      const permissionEpoch = Number(updated!.permission_epoch)
      return {
        result: {
          installationId: input.installationId,
          state: next,
          previousState: 'disabled',
          permissionEpoch,
          changed: true,
        },
        audit: {
          installationId: input.installationId,
          pluginId: installation.plugin_id,
          subjectType: 'plugin_installation',
          subjectId: input.installationId,
          before: { state: 'disabled', permission_epoch: epoch },
          after: {
            state: next,
            permission_epoch: permissionEpoch,
            active_release_id: publication?.active_release_id ?? null,
          },
        },
      }
    })
  }

  /**
   * Record the PLAT-106 approval of a release's declared permission set. The caller must name the
   * exact set the release manifest declares; the database trigger stamps the manifest's set and
   * writes the `permission.approve` success audit. The approval is written as the named tenant's
   * admin role (`app.tenant_role = 'admin'`), which the approval INSERT policy requires: the
   * route's platform-admin gate is what authorizes acting as that tenant's admin.
   */
  async approvePermissions(input: ApprovePermissionsInput): Promise<ApprovePermissionsResult> {
    validateInstallation(input)
    requireUuid('releaseId', input.releaseId)
    if (
      !Array.isArray(input.scopes) ||
      input.scopes.length > MAX_SCOPES ||
      !input.scopes.every((scope) => typeof scope === 'string' && SCOPE_PATTERN.test(scope))
    ) {
      throw new InstallationAdminRefusedError(
        'invalid_input',
        `scopes must be at most ${MAX_SCOPES} permission keys`
      )
    }
    const supplied = [...new Set(input.scopes)].sort()
    return this.operate(
      'permission_approve',
      input,
      async (execute) => {
        const installation = await lockInstallation(execute, input)
        const auditable = { installationId: input.installationId, pluginId: installation.plugin_id }
        if (installation.state === 'uninstall_pending' || installation.state === 'uninstalled') {
          throw new Refusal(
            'installation_state_refused',
            `installation ${input.installationId} is ${installation.state}`,
            auditable
          )
        }
        const [release] = await execute<{ status: string; plugin_version_id: string }>(
          `SELECT status, plugin_version_id::text AS plugin_version_id FROM public.plugin_release
            WHERE tenant_id = $1::uuid AND installation_id = $2::uuid AND id = $3::uuid
              FOR SHARE`,
          [input.tenantId, input.installationId, input.releaseId]
        )
        if (!release) {
          throw new Refusal(
            'release_not_found',
            `release ${input.releaseId} does not belong to installation ${input.installationId}`,
            auditable
          )
        }
        if (!APPROVABLE_RELEASE_STATUSES.has(release.status)) {
          throw new Refusal(
            'release_status_refused',
            `release ${input.releaseId} is ${release.status}; only a staged or eligible release is approved`,
            auditable
          )
        }
        const [existing] = await execute<{ id: string }>(
          `SELECT id::text AS id FROM public.plugin_permission_approval
            WHERE tenant_id = $1::uuid AND installation_id = $2::uuid AND release_id = $3::uuid`,
          [input.tenantId, input.installationId, input.releaseId]
        )
        if (existing) {
          throw new Refusal(
            'approval_exists',
            `release ${input.releaseId} already has approval ${existing.id}`,
            auditable
          )
        }
        const declared = await declaredScopesOf(execute, input, input.releaseId)
        if (
          declared.length !== supplied.length ||
          declared.some((scope, index) => scope !== supplied[index])
        ) {
          throw new Refusal(
            'approval_scopes_mismatch',
            `release ${input.releaseId} declares ${declared.length} scope(s); the approval names ${supplied.length} and must name exactly the declared set`,
            auditable
          )
        }
        const [approval] = await execute<{ id: string; declared_scopes: string[] }>(
          `INSERT INTO public.plugin_permission_approval
             (tenant_id, installation_id, release_id, declared_scopes, approved_by_actor_id)
           VALUES ($1::uuid, $2::uuid, $3::uuid, $4::text[], $5)
           RETURNING id::text AS id, declared_scopes`,
          [input.tenantId, input.installationId, input.releaseId, supplied, input.actor.id]
        )
        // An approval without grants leaves an approved plugin with no working scope at runtime:
        // `plugin_effective_grants` counts only active installation-level allows. Write one allow
        // per approved scope in this same transaction. The grant triggers check each scope against
        // this approval, append a `permission.grant` audit row and advance the permission epoch;
        // deny rows (installation or user) are untouched and still win in the effective set.
        const granted = await execute<{ scope: string }>(
          `INSERT INTO public.plugin_permission_grant
             (tenant_id, installation_id, approval_id, subject_type, subject_id, scope, effect,
              created_by_actor_id)
           SELECT $1::uuid, $2::uuid, $3::uuid, 'installation', $2::text, approved.scope, 'allow', $4
             FROM unnest($5::text[]) AS approved(scope)
            WHERE NOT EXISTS (
              SELECT 1 FROM public.plugin_permission_grant AS existing
               WHERE existing.tenant_id = $1::uuid
                 AND existing.installation_id = $2::uuid
                 AND existing.subject_type = 'installation'
                 AND existing.subject_id = $2::text
                 AND existing.scope = approved.scope
                 AND existing.effect = 'allow'
                 AND existing.revoked_at IS NULL)
            ORDER BY approved.scope
           RETURNING scope`,
          [
            input.tenantId,
            input.installationId,
            approval!.id,
            input.actor.id,
            approval!.declared_scopes,
          ]
        )
        const [epoch] = await execute<{ permission_epoch: string }>(
          `SELECT permission_epoch::text AS permission_epoch FROM public.plugin_installation
            WHERE tenant_id = $1::uuid AND id = $2::uuid`,
          [input.tenantId, input.installationId]
        )
        return {
          result: {
            approvalId: approval!.id,
            releaseId: input.releaseId,
            declaredScopes: approval!.declared_scopes,
            grantedScopes: granted.map((row) => row.scope).sort(),
            permissionEpoch: Number(epoch?.permission_epoch ?? installation.permission_epoch),
          },
          // The approval and grant triggers already appended the success rows.
          audit: null,
        }
      },
      { tenantRole: 'admin' }
    )
  }

  private async refuseDuplicate(execute: SqlExecutor, input: CreateInstallationInput) {
    const [existing] = await execute<{ id: string; state: string }>(
      `SELECT id::text AS id, state FROM public.plugin_installation
        WHERE tenant_id = $1::uuid AND plugin_id = $2::uuid`,
      [input.tenantId, input.pluginId]
    )
    if (existing) {
      throw new Refusal(
        'installation_exists',
        `tenant ${input.tenantId} already has installation ${existing.id} (${existing.state}) of plugin ${input.pluginId}`,
        { installationId: existing.id, pluginId: input.pluginId }
      )
    }
  }

  /**
   * PLAT-106's `readEffectiveGrants`, adapted onto the read transaction's own `execute` so it runs
   * under the tenant context `read()` already set (never a second connection or a bypass). No user
   * is named: this is the installation's own effective set, not one narrowed for an acting user.
   * A store-absent database (schema not migrated) is refused, never answered with an empty set --
   * that would read as "no scopes granted" when the true answer is "unknown".
   */
  private async readEffectiveScopes(
    execute: SqlExecutor,
    input: GetInstallationInput
  ): Promise<readonly string[]> {
    const queryable: PermissionStoreQueryable = {
      query: async (text, values) => ({ rows: await execute(text, values) }),
    }
    try {
      const grants = await readEffectiveGrants(queryable, {
        tenantId: input.tenantId,
        installationId: input.installationId,
      })
      return grants?.granted_scopes ?? []
    } catch (error) {
      if (error instanceof PluginPermissionStoreUnavailableError) {
        throw new InstallationAdminRefusedError('permission_store_unavailable', error.message)
      }
      throw error
    }
  }

  private async read<T>(tenantId: string, body: (execute: SqlExecutor) => Promise<T>): Promise<T> {
    return runWithDatabaseTenantContext({ tenantId, isPlatformAdmin: false }, () =>
      this.dependencies.db.transaction().execute(async (trx) => {
        const execute = executorFor(trx)
        await execute(
          `SELECT pg_catalog.set_config('statement_timeout', $1, true)`,
          [String(this.dependencies.statementTimeoutMs ?? 30_000)]
        )
        return body(execute)
      })
    )
  }

  /** One locked tenant transaction, its success audit, and a separate denial audit on refusal. */
  private async operate<T>(
    operation: InstallationAdminOperation,
    input: InstallationInput,
    body: (execute: SqlExecutor) => Promise<{ result: T; audit: AuditRow | null }>,
    options: { tenantRole?: 'admin' } = {}
  ): Promise<T> {
    const correlationId = input.correlationId ?? randomUUID()
    return runWithDatabaseTenantContext(
      { tenantId: input.tenantId, isPlatformAdmin: false, tenantRole: options.tenantRole ?? null },
      async () => {
        try {
          return await this.dependencies.db.transaction().execute(async (trx) => {
            const execute = executorFor(trx)
            await this.openScope(execute, input, correlationId)
            const { result, audit } = await body(execute)
            if (audit !== null) {
              await insertAudit(execute, operation, input, correlationId, 'succeeded', audit)
            }
            return result
          })
        } catch (error) {
          if (error instanceof Refusal) {
            if (error.auditable !== null) {
              const auditable = error.auditable
              // The denial audit carries the request's tenant but never the admin role.
              await runWithDatabaseTenantContext(
                { tenantId: input.tenantId, isPlatformAdmin: false, tenantRole: null },
                () =>
                  this.dependencies.db.transaction().execute(async (trx) => {
                    const execute = executorFor(trx)
                    await this.openScope(execute, input, correlationId, false)
                    await insertAudit(execute, operation, input, correlationId, 'denied', {
                      installationId: auditable.installationId,
                      pluginId: auditable.pluginId,
                      subjectType: 'plugin_installation',
                      subjectId: auditable.installationId,
                      reason: error.code,
                      metadata: { code: error.code, message: truncate(error.message) },
                    })
                  })
              )
            }
            throw new InstallationAdminRefusedError(error.code, error.message)
          }
          throw error
        }
      }
    )
  }

  private async openScope(
    execute: SqlExecutor,
    input: InstallationInput,
    correlationId: string,
    lock = true
  ): Promise<void> {
    await execute(
      `SELECT pg_catalog.set_config('app.correlation_id', $1, true),
              pg_catalog.set_config('app.request_id', $2, true),
              pg_catalog.set_config('lock_timeout', $3, true),
              pg_catalog.set_config('statement_timeout', $4, true)`,
      [
        correlationId,
        input.requestId ?? '',
        String(this.dependencies.lockTimeoutMs ?? 30_000),
        String(this.dependencies.statementTimeoutMs ?? 120_000),
      ]
    )
    if (!lock) return
    try {
      await execute('SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended($1, 0))', [
        installationStorageLockKey(input.installationId),
      ])
    } catch (error) {
      if (sqlStateOf(error) === '55P03') {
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
