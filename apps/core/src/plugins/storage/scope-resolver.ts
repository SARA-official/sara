import { createHash } from 'node:crypto'

import { derivePluginInstallationNames, type PluginMigration } from '@sara/plugin-contracts'
import type { BrokerVerifiedSubject, StorageScope } from '@sara/plugin-runner'

import { MigrationSourceError, declaredMigrationsOf } from '../installation/migration-source'
import {
  PluginPermissionAuthorityError,
  readEffectiveGrants,
  type PermissionStoreQueryable,
} from '../permissions/effective-grants'

/**
 * PLAT-104 S4: storage authority for one broker invocation, derived from the database only.
 *
 * Input is the runner's verified subject (tenant, installation, plugin, actor, permission epoch).
 * Nothing here trusts a value the plugin could have chosen; every fact is re-read on a
 * tenant-bound connection (`app.tenant_id` set transaction-locally by `withStorageSession`), so a
 * row of another tenant is simply absent under RLS, and `readEffectiveGrants` additionally
 * refuses a connection whose tenant context differs from the subject.
 *
 * Authority exists only when ALL of these hold (each is a separate denial code):
 *   - the installation is visible to the subject's tenant (`installation_not_visible`);
 *   - its permission epoch equals the subject's (`stale_epoch`) -- a grant, revoke or deny since
 *     the dispatch snapshot invalidates the snapshot;
 *   - its state is `active` or `testing` (`installation_state`);
 *   - the required storage permission is in the effective scopes, which are declared by the active
 *     release, allowed for the installation and NOT denied for the installation or the acting
 *     user -- deny wins (`permission_not_granted`);
 *   - an eligible active release exists (`no_active_release`);
 *   - the stored storage binding equals the anchored derivation and the plugin matches
 *     (`binding_mismatch`), and the schema and role exist (`storage_absent`);
 *   - the M9 ledger is exactly the active release's declared migrations: same keys, digests and
 *     ordinals 1..N (`ledger_mismatch`) -- a pending, extra or drifted migration means the schema
 *     is not the one the release expects.
 *
 * The result's `authorityRevision` is `<epoch>:<active release>:<ledger digest>`. The broker binds
 * the invocation to it at scope resolution, and the executor re-derives it inside the executing
 * transaction and refuses a mismatch (`scope_mismatch`), so a grant, release or ledger change
 * between resolution and execution is never executed under the old authority. The executor
 * re-derives schema and role from the database the same way; it never reads them from the scope.
 */

export type StoragePermission = 'storage.query' | 'storage.transaction'
export const STORAGE_PERMISSIONS: readonly StoragePermission[] = Object.freeze([
  'storage.query',
  'storage.transaction',
])

export type StorageAuthorityDenialCode =
  | 'invalid_subject'
  | 'installation_not_visible'
  | 'stale_epoch'
  | 'installation_state'
  | 'permission_not_granted'
  | 'no_active_release'
  | 'binding_mismatch'
  | 'storage_absent'
  | 'ledger_mismatch'
  | 'scope_mismatch'
  | 'tenant_context_mismatch'

export class StorageAuthorityDeniedError extends Error {
  readonly name = 'StorageAuthorityDeniedError'

  constructor(
    readonly code: StorageAuthorityDenialCode,
    message: string
  ) {
    super(message)
  }
}

export interface StorageAuthority {
  readonly tenantId: string
  readonly installationId: string
  readonly pluginId: string
  readonly schemaName: string
  readonly roleName: string
  readonly permissionEpoch: number
  readonly activeReleaseId: string
  readonly grantedScopes: readonly string[]
  readonly ledgerDigest: string
  readonly authorityRevision: string
}

const CANONICAL_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u
const SCOPE_BEARING_STATES = new Set(['active', 'testing'])

const deny = (code: StorageAuthorityDenialCode, message: string): never => {
  throw new StorageAuthorityDeniedError(code, message)
}

const assertSubject = (subject: BrokerVerifiedSubject): void => {
  if (
    typeof subject !== 'object' ||
    subject === null ||
    !CANONICAL_UUID.test(subject.tenantId) ||
    !CANONICAL_UUID.test(subject.installationId) ||
    !CANONICAL_UUID.test(subject.pluginId) ||
    !Number.isSafeInteger(subject.permissionEpoch) ||
    subject.permissionEpoch < 1
  ) {
    deny('invalid_subject', 'the storage subject is malformed')
  }
}

/** The acting user whose user-level denies apply; system and host actors have none. */
const actingUserOf = (subject: BrokerVerifiedSubject): string | null =>
  subject.actor?.actor_type === 'user' && typeof subject.actor.actor_id === 'string'
    ? subject.actor.actor_id
    : null

/** Canonical digest of the applied ledger: ordered [key, sha256] pairs. */
export const storageLedgerDigest = (
  ledger: readonly { readonly migration_key: string; readonly sha256: string }[]
): string =>
  createHash('sha256')
    .update(JSON.stringify(ledger.map((row) => [row.migration_key, row.sha256])), 'utf8')
    .digest('hex')

export const storageAuthorityRevision = (
  epoch: number,
  activeReleaseId: string,
  ledgerDigest: string
): string => `${epoch}:${activeReleaseId}:${ledgerDigest}`

interface InstallationBindingRow {
  readonly plugin_id: string
  readonly storage_schema: string
  readonly storage_role: string
  readonly schema_present: boolean
  readonly role_present: boolean
}

interface LedgerRow {
  readonly migration_key: string
  readonly ordinal: number
  readonly sha256: string
}

const assertLedgerMatches = (
  declared: readonly PluginMigration[],
  ledger: readonly LedgerRow[]
): void => {
  if (ledger.length !== declared.length) {
    deny(
      'ledger_mismatch',
      `the installation has ${ledger.length} applied migrations; the active release declares ${declared.length}`
    )
  }
  for (const [index, row] of ledger.entries()) {
    const expected = declared[index]!
    if (
      Number(row.ordinal) !== index + 1 ||
      row.migration_key !== expected.key ||
      row.sha256 !== expected.sha256
    ) {
      deny(
        'ledger_mismatch',
        `applied migration ${index + 1} ("${row.migration_key}") differs from the active release's declaration`
      )
    }
  }
}

/**
 * Resolve the storage authority of one subject. `db` must be a connection inside a transaction
 * whose `app.tenant_id` is the subject's tenant (`withStorageSession`). `requiredPermission` is
 * the permission of the method about to execute; `'any-storage'` (scope resolution, which does not
 * know the method) requires at least one storage permission, and the executor then requires the
 * exact one inside its own transaction.
 */
export const resolveStorageAuthority = async (
  db: PermissionStoreQueryable,
  subject: BrokerVerifiedSubject,
  requiredPermission: StoragePermission | 'any-storage'
): Promise<StorageAuthority> => {
  assertSubject(subject)
  let grants
  try {
    grants = await readEffectiveGrants(db, {
      tenantId: subject.tenantId,
      installationId: subject.installationId,
      actorId: actingUserOf(subject),
    })
  } catch (error) {
    if (error instanceof PluginPermissionAuthorityError) {
      return deny('tenant_context_mismatch', error.message)
    }
    throw error
  }
  if (grants === null) {
    return deny(
      'installation_not_visible',
      `installation ${subject.installationId} is not visible to tenant ${subject.tenantId}`
    )
  }
  if (grants.permission_epoch !== subject.permissionEpoch) {
    deny(
      'stale_epoch',
      `permission epoch is ${grants.permission_epoch}; the invocation holds ${subject.permissionEpoch}`
    )
  }
  if (!SCOPE_BEARING_STATES.has(grants.installation_state)) {
    deny('installation_state', `installation is ${grants.installation_state}`)
  }
  const granted = new Set(grants.granted_scopes)
  const allowed =
    requiredPermission === 'any-storage'
      ? STORAGE_PERMISSIONS.some((permission) => granted.has(permission))
      : granted.has(requiredPermission)
  if (!allowed) {
    deny('permission_not_granted', `${requiredPermission} is not an effective scope`)
  }
  const activeReleaseId = grants.active_release_id
  if (activeReleaseId === null) {
    return deny('no_active_release', 'the installation has no eligible active release')
  }

  const names = derivePluginInstallationNames(subject.installationId)
  const bindingRows = (
    await db.query(
      `SELECT installation.plugin_id::text AS plugin_id,
              installation.storage_schema,
              installation.storage_role,
              pg_catalog.to_regnamespace(installation.storage_schema) IS NOT NULL AS schema_present,
              EXISTS (SELECT 1 FROM pg_catalog.pg_roles AS role_record
                       WHERE role_record.rolname = installation.storage_role) AS role_present
         FROM public.plugin_installation AS installation
        WHERE installation.tenant_id = $1::uuid AND installation.id = $2::uuid`,
      [subject.tenantId, subject.installationId]
    )
  ).rows as unknown as InstallationBindingRow[]
  const binding = bindingRows[0]
  if (bindingRows.length !== 1 || binding === undefined) {
    return deny('installation_not_visible', 'the installation binding is not visible')
  }
  if (
    binding.storage_schema !== names.schemaName ||
    binding.storage_role !== names.roleName ||
    binding.plugin_id !== subject.pluginId
  ) {
    deny('binding_mismatch', 'the stored storage binding differs from the anchored derivation')
  }
  if (binding.schema_present !== true || binding.role_present !== true) {
    deny('storage_absent', 'the installation schema or runtime role does not exist')
  }

  const releaseRows = (
    await db.query(
      `SELECT version.manifest_json
         FROM public.plugin_release AS release
         JOIN public.plugin_version AS version
           ON version.id = release.plugin_version_id AND version.plugin_id = release.plugin_id
        WHERE release.tenant_id = $1::uuid
          AND release.installation_id = $2::uuid
          AND release.id = $3::uuid
          AND release.status = 'eligible'
          AND version.release_status = 'released'`,
      [subject.tenantId, subject.installationId, activeReleaseId]
    )
  ).rows
  if (releaseRows.length !== 1) {
    return deny('no_active_release', 'the active release is not an eligible released version')
  }
  let declared: readonly PluginMigration[]
  try {
    declared = declaredMigrationsOf(releaseRows[0]!.manifest_json)
  } catch (error) {
    if (error instanceof MigrationSourceError) {
      return deny('ledger_mismatch', `the active release manifest is invalid: ${error.message}`)
    }
    throw error
  }
  const ledger = (
    await db.query(
      `SELECT migration_key, ordinal, sha256
         FROM public.plugin_installation_migration
        WHERE tenant_id = $1::uuid AND installation_id = $2::uuid
        ORDER BY ordinal`,
      [subject.tenantId, subject.installationId]
    )
  ).rows as unknown as LedgerRow[]
  assertLedgerMatches(declared, ledger)

  const ledgerDigest = storageLedgerDigest(ledger)
  return Object.freeze({
    tenantId: subject.tenantId,
    installationId: subject.installationId,
    pluginId: binding.plugin_id,
    schemaName: names.schemaName,
    roleName: names.roleName,
    permissionEpoch: grants.permission_epoch,
    activeReleaseId,
    grantedScopes: grants.granted_scopes,
    ledgerDigest,
    authorityRevision: storageAuthorityRevision(
      grants.permission_epoch,
      activeReleaseId,
      ledgerDigest
    ),
  })
}

/**
 * The runner-facing scope: an opaque id (the installation) and the authority revision. The brand
 * is a compile-time marker of the runner's type; what makes the scope trusted at run time is the
 * minted eligibility port that returns it (composition.ts), not this cast.
 */
export const toStorageScope = (authority: StorageAuthority): StorageScope =>
  Object.freeze({
    scopeId: authority.installationId,
    authorityRevision: authority.authorityRevision,
  }) as unknown as StorageScope

/** Refuses a scope that is not the one this subject's current authority would produce. */
export const assertScopeMatchesAuthority = (
  scope: StorageScope,
  authority: StorageAuthority
): void => {
  if (
    typeof scope !== 'object' ||
    scope === null ||
    scope.scopeId !== authority.installationId ||
    scope.authorityRevision !== authority.authorityRevision
  ) {
    deny('scope_mismatch', 'storage authority changed since the scope was resolved')
  }
}
