import { createHash, randomUUID } from 'node:crypto'
import { lstat, readFile, readdir, stat } from 'node:fs/promises'
import { join } from 'node:path'

import {
  BundleRelativePathSchema,
  MAX_BUNDLE_CONTENT_BYTES,
  MAX_BUNDLE_CONTENT_TREE_ENTRIES,
  PluginManifestSchema,
  canonicalizeJson,
  sha256BundleContentTreeV1,
  type JsonValue,
} from '@sara/plugin-contracts'
import { sql, type Kysely } from 'kysely'

import {
  getDatabaseTenantContext,
  type DatabaseTenantContext,
} from '../../services/DatabaseTenantContext'
import {
  resolvePluginKeyDeployment,
  type PluginKeyDeployment,
  type TrustedPublisherKeyRegistry,
} from './trusted-publisher-keys'

/**
 * Platform-admin "verify + release" of a registered plugin version.
 *
 * Registration (`registration.ts`) verifies the signed descriptor but never sees bundle bytes, so
 * it writes `validation_status='uploaded'`, `release_status='unreleased'`. PLAT-105 `stage` only
 * accepts `release_status='released'`, and the W1-B CHECK only allows that with
 * `validation_status='validated'`. This service is the one step between them.
 *
 * Order — every refusal runs before the one write transaction:
 *
 *   1. platform-admin database context (RLS `app_is_platform_admin()` enforces the same on UPDATE);
 *   2. the version row (404 when unknown); already `released` answers `replayed` with no write;
 *      `revoked` or `rejected` refuses;
 *   3. the deployment trust gate, same semantics as registration: the signing key must still be
 *      known, active, allowed on THIS deployment, and match the catalog publisher/trust level;
 *   4. the unpacked bundle at `<SARA_PLUGIN_BUNDLE_STORE_DIR>/sha256/<bundle_sha256>/`
 *      (written by `scripts/plugin-platform/store-plugin-bundle.mjs`, which checked the archive
 *      SHA-256 before unpacking): only plain, non-executable files at safe bundle-relative paths;
 *      no symlink, special file, native addon or node_modules; the content tree recomputed from
 *      the stored bytes must equal the SIGNED `ui_content_sha256` (= content_tree_sha256), which
 *      binds every file's digest and forbids any extra entry; `manifest.json` must hash to the
 *      signed `manifest_sha256` and equal the immutable `manifest_json`; every declared migration
 *      digest and the backend entrypoint must be present in the stored tree.
 *
 * Then ONE transaction re-reads the row `FOR UPDATE`, sets `validation_status='validated'`,
 * `release_status='released'`, `released_at`, merges the byte verification into
 * `validation_report_json`, and appends one `plugin_audit` row. Refusals carry bounded codes only;
 * no host path ever leaves this module.
 */

export const PLUGIN_VERSION_RELEASE_OPERATION = 'plugin.version.release'
const VERIFIER = 'sara-core.plugin-version-release.v1'

export const PLUGIN_VERSION_RELEASE_ERROR_STATUS = {
  invalid_input: 400,
  platform_admin_context_required: 403,
  version_not_found: 404,
  version_state_refused: 409,
  signing_key_refused: 422,
  bundle_missing: 409,
  bundle_content_refused: 409,
  bundle_digest_mismatch: 409,
  bundle_store_unavailable: 503,
  catalog_unavailable: 503,
} as const
export type PluginVersionReleaseErrorCode = keyof typeof PLUGIN_VERSION_RELEASE_ERROR_STATUS

export class PluginVersionReleaseError extends Error {
  readonly name = 'PluginVersionReleaseError'
  readonly statusCode: number
  constructor(
    readonly code: PluginVersionReleaseErrorCode,
    /** Bounded, caller-safe detail (a rule id or a bundle-relative path). Never a host path. */
    readonly detail?: string
  ) {
    super(`Plugin version release refused: ${code}`)
    this.statusCode = PLUGIN_VERSION_RELEASE_ERROR_STATUS[code]
  }
}

export interface PluginVersionReleaseResult {
  readonly pluginId: string
  readonly versionId: string
  readonly status: 'released' | 'replayed'
  readonly releaseStatus: 'released'
}

export interface PluginVersionReleaseDependencies {
  readonly db: Kysely<any>
  /** `SARA_PLUGIN_BUNDLE_STORE_DIR` (releases live at `<dir>/sha256/<sha>`); `null` = no store. */
  readonly bundleStoreRoot: string | null
  readonly trustedKeys: TrustedPublisherKeyRegistry
  readonly readDatabaseContext?: () => DatabaseTenantContext | null
  readonly readDeployment?: () => PluginKeyDeployment | null
  readonly now?: () => Date
  readonly newCorrelationId?: () => string
}

interface VersionRow {
  id: string
  plugin_id: string
  version: string
  manifest_json: unknown
  bundle_ref: string
  bundle_sha256: string
  ui_content_sha256: string
  signing_key_id: string
  validation_status: string
  release_status: string
  validation_report_json: Record<string, unknown> | null
  publisher: string
  trust_level: string
  catalog_status: string
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u
const SHA256 = /^[0-9a-f]{64}$/u

const sha256Hex = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex')
const compareUtf8 = (left: string, right: string): number =>
  Buffer.compare(Buffer.from(left, 'utf8'), Buffer.from(right, 'utf8'))
const errnoOf = (error: unknown): string | undefined =>
  (error as { code?: unknown } | null)?.code as string | undefined

export interface StoredBundleExpectation {
  readonly bundleSha256: string
  readonly uiContentSha256: string
  readonly manifestSha256: string
  readonly manifestJson: unknown
}

export interface StoredBundleVerification {
  readonly fileCount: number
  readonly totalBytes: number
  readonly contentTreeSha256: string
  readonly manifestSha256: string
  readonly migrationsVerified: number
}

/**
 * Verify the unpacked release directory `<storeRoot>/sha256/<bundleSha256>/` against the signed
 * expectations. Throws `PluginVersionReleaseError`; never includes a host path.
 */
export async function verifyStoredBundle(
  storeRoot: string,
  expected: StoredBundleExpectation
): Promise<StoredBundleVerification> {
  if (!SHA256.test(expected.bundleSha256)) {
    throw new PluginVersionReleaseError('bundle_missing', 'bundle_sha256_invalid')
  }
  try {
    const rootStats = await stat(storeRoot)
    if (!rootStats.isDirectory()) throw new Error('not a directory')
  } catch {
    throw new PluginVersionReleaseError('bundle_store_unavailable')
  }
  const releaseRoot = join(storeRoot, 'sha256', expected.bundleSha256)
  let releaseStats
  try {
    releaseStats = await lstat(releaseRoot)
  } catch (error) {
    if (errnoOf(error) === 'ENOENT') throw new PluginVersionReleaseError('bundle_missing')
    throw new PluginVersionReleaseError('bundle_store_unavailable')
  }
  if (!releaseStats.isDirectory()) {
    throw new PluginVersionReleaseError('bundle_content_refused', 'release_root_not_directory')
  }

  const files: Array<{ path: string; bytes: Buffer }> = []
  let totalBytes = 0
  const walk = async (relative: string): Promise<void> => {
    const absolute = relative === '' ? releaseRoot : join(releaseRoot, ...relative.split('/'))
    for (const name of await readdir(absolute)) {
      const child = relative === '' ? name : `${relative}/${name}`
      const entry = await lstat(join(absolute, name))
      if (entry.isSymbolicLink()) {
        throw new PluginVersionReleaseError('bundle_content_refused', 'symbolic_link')
      }
      if (entry.isDirectory()) {
        await walk(child)
        continue
      }
      if (!entry.isFile())
        throw new PluginVersionReleaseError('bundle_content_refused', 'special_file')
      if (!BundleRelativePathSchema.safeParse(child).success) {
        throw new PluginVersionReleaseError('bundle_content_refused', 'unsafe_path')
      }
      if (child.split('/').some((segment) => segment.toLowerCase() === 'node_modules')) {
        throw new PluginVersionReleaseError('bundle_content_refused', 'node_modules')
      }
      if (child.toLowerCase().endsWith('.node')) {
        throw new PluginVersionReleaseError('bundle_content_refused', 'native_addon')
      }
      if ((entry.mode & 0o111) !== 0) {
        throw new PluginVersionReleaseError('bundle_content_refused', 'executable_entry')
      }
      if (entry.nlink !== 1) {
        throw new PluginVersionReleaseError('bundle_content_refused', 'hard_link')
      }
      totalBytes += entry.size
      if (
        files.length + 1 > MAX_BUNDLE_CONTENT_TREE_ENTRIES ||
        totalBytes > MAX_BUNDLE_CONTENT_BYTES
      ) {
        throw new PluginVersionReleaseError('bundle_content_refused', 'limit_exceeded')
      }
      files.push({ path: child, bytes: await readFile(join(absolute, name)) })
    }
  }
  try {
    await walk('')
  } catch (error) {
    if (error instanceof PluginVersionReleaseError) throw error
    throw new PluginVersionReleaseError('bundle_content_refused', 'unreadable')
  }
  files.sort((left, right) => compareUtf8(left.path, right.path))

  let contentTreeSha256: string
  try {
    contentTreeSha256 = sha256BundleContentTreeV1({
      content_tree_version: 1,
      hash_algorithm: 'sha256',
      entries: files.map((file) => ({
        path: file.path,
        type: 'file',
        byte_length: file.bytes.byteLength,
        sha256: sha256Hex(file.bytes),
        executable: false,
      })),
    })
  } catch {
    throw new PluginVersionReleaseError('bundle_content_refused', 'content_tree_invalid')
  }
  if (contentTreeSha256 !== expected.uiContentSha256) {
    throw new PluginVersionReleaseError('bundle_digest_mismatch', 'content_tree_sha256')
  }

  const byPath = new Map(files.map((file) => [file.path, file.bytes]))
  const manifestBytes = byPath.get('manifest.json')
  if (!manifestBytes) throw new PluginVersionReleaseError('bundle_digest_mismatch', 'manifest.json')
  const manifestSha256 = sha256Hex(manifestBytes)
  if (manifestSha256 !== expected.manifestSha256) {
    throw new PluginVersionReleaseError('bundle_digest_mismatch', 'manifest_sha256')
  }
  let storedManifest: unknown
  try {
    storedManifest = JSON.parse(manifestBytes.toString('utf8'))
    if (
      canonicalizeJson(storedManifest as JsonValue) !==
      canonicalizeJson(expected.manifestJson as JsonValue)
    ) {
      throw new Error('differs')
    }
  } catch {
    throw new PluginVersionReleaseError('bundle_digest_mismatch', 'manifest_json')
  }
  const manifest = PluginManifestSchema.safeParse(expected.manifestJson)
  if (!manifest.success) {
    throw new PluginVersionReleaseError('bundle_content_refused', 'manifest_invalid')
  }
  if (!byPath.has(manifest.data.backend.entrypoint)) {
    throw new PluginVersionReleaseError('bundle_digest_mismatch', 'backend_entrypoint')
  }
  for (const migration of manifest.data.storage.migrations) {
    const bytes = byPath.get(migration.path)
    if (!bytes || sha256Hex(bytes) !== migration.sha256) {
      throw new PluginVersionReleaseError('bundle_digest_mismatch', `migration:${migration.key}`)
    }
  }
  return {
    fileCount: files.length,
    totalBytes,
    contentTreeSha256,
    manifestSha256,
    migrationsVerified: manifest.data.storage.migrations.length,
  }
}

export class PluginVersionReleaseService {
  private readonly readDatabaseContext: () => DatabaseTenantContext | null
  private readonly readDeployment: () => PluginKeyDeployment | null
  private readonly now: () => Date
  private readonly newCorrelationId: () => string

  constructor(private readonly dependencies: PluginVersionReleaseDependencies) {
    this.readDatabaseContext = dependencies.readDatabaseContext ?? getDatabaseTenantContext
    this.readDeployment = dependencies.readDeployment ?? (() => resolvePluginKeyDeployment())
    this.now = dependencies.now ?? (() => new Date())
    this.newCorrelationId = dependencies.newCorrelationId ?? randomUUID
  }

  async release(
    versionId: string,
    actor: { readonly actorId: string; readonly requestId?: string | null }
  ): Promise<PluginVersionReleaseResult> {
    if (!UUID.test(versionId)) throw new PluginVersionReleaseError('invalid_input', 'versionId')
    if (this.readDatabaseContext()?.isPlatformAdmin !== true) {
      throw new PluginVersionReleaseError('platform_admin_context_required')
    }

    const row = await this.readVersion(this.dependencies.db, versionId, false)
    if (row.release_status === 'released') return this.replayed(row)
    this.refuseState(row)
    this.refuseTrust(row)
    if (this.dependencies.bundleStoreRoot === null) {
      throw new PluginVersionReleaseError('bundle_store_unavailable')
    }
    const manifestSha256 = row.validation_report_json?.manifest_sha256
    if (typeof manifestSha256 !== 'string' || !SHA256.test(manifestSha256)) {
      throw new PluginVersionReleaseError('bundle_digest_mismatch', 'manifest_sha256_unrecorded')
    }
    if (row.bundle_ref !== `sha256/${row.bundle_sha256}`) {
      throw new PluginVersionReleaseError('bundle_missing', 'bundle_ref')
    }
    const verification = await verifyStoredBundle(this.dependencies.bundleStoreRoot, {
      bundleSha256: row.bundle_sha256,
      uiContentSha256: row.ui_content_sha256,
      manifestSha256,
      manifestJson: row.manifest_json,
    })

    return this.dependencies.db.transaction().execute(async (trx) => {
      const locked = await this.readVersion(trx as Kysely<any>, versionId, true)
      if (locked.release_status === 'released') return this.replayed(locked)
      this.refuseState(locked)
      // The verified bytes are addressed by these immutable columns; a different row is not ours.
      if (
        locked.bundle_sha256 !== row.bundle_sha256 ||
        locked.ui_content_sha256 !== row.ui_content_sha256
      ) {
        throw new PluginVersionReleaseError('version_state_refused', 'version_changed')
      }
      const verifiedAt = this.now().toISOString()
      const report = {
        bundle_bytes_verified: true,
        bundle_verification: {
          verifier: VERIFIER,
          verified_at: verifiedAt,
          content_tree_sha256: verification.contentTreeSha256,
          manifest_sha256: verification.manifestSha256,
          file_count: verification.fileCount,
          total_bytes: verification.totalBytes,
          migrations_verified: verification.migrationsVerified,
        },
      }
      await sql`
        UPDATE public.plugin_version
           SET validation_status = 'validated',
               release_status = 'released',
               released_at = now(),
               validation_report_json = validation_report_json || ${JSON.stringify(report)}::jsonb,
               updated_at = now()
         WHERE id = ${versionId}::uuid
      `.execute(trx)
      await sql`
        INSERT INTO public.plugin_audit (
          tenant_id, installation_id, plugin_id, plugin_version_id, operation, result,
          actor_type, actor_id, subject_type, subject_id, correlation_id, request_id,
          before_json, after_json, metadata_json
        ) VALUES (
          NULL, NULL, ${locked.plugin_id}::uuid, ${versionId}::uuid,
          ${PLUGIN_VERSION_RELEASE_OPERATION}, 'succeeded', 'platform_admin', ${actor.actorId},
          'plugin_version', ${versionId}, ${this.newCorrelationId()}::uuid,
          ${actor.requestId ?? null},
          ${JSON.stringify({
            validation_status: locked.validation_status,
            release_status: locked.release_status,
          })}::jsonb,
          ${JSON.stringify({
            validation_status: 'validated',
            release_status: 'released',
            bundle_sha256: locked.bundle_sha256,
            content_tree_sha256: verification.contentTreeSha256,
          })}::jsonb,
          ${JSON.stringify({ signing_key_id: locked.signing_key_id, verifier: VERIFIER })}::jsonb
        )
      `.execute(trx)
      return {
        pluginId: locked.plugin_id,
        versionId,
        status: 'released' as const,
        releaseStatus: 'released' as const,
      }
    })
  }

  private replayed(row: VersionRow): PluginVersionReleaseResult {
    return {
      pluginId: row.plugin_id,
      versionId: row.id,
      status: 'replayed',
      releaseStatus: 'released',
    }
  }

  private refuseState(row: VersionRow): void {
    if (row.release_status !== 'unreleased' || row.validation_status !== 'uploaded') {
      throw new PluginVersionReleaseError('version_state_refused', row.release_status)
    }
    if (row.catalog_status !== 'active') {
      throw new PluginVersionReleaseError('version_state_refused', 'catalog_not_active')
    }
  }

  /** Registration's deployment gate, re-applied: trust may have been revoked since. */
  private refuseTrust(row: VersionRow): void {
    const key = this.dependencies.trustedKeys.find(row.signing_key_id)
    if (key === null) throw new PluginVersionReleaseError('signing_key_refused', 'key_unknown')
    if (key.status !== 'active') {
      throw new PluginVersionReleaseError('signing_key_refused', 'key_revoked')
    }
    const deployment = this.readDeployment()
    if (deployment === null || !key.allowedDeployments.includes(deployment)) {
      throw new PluginVersionReleaseError('signing_key_refused', 'deployment_not_allowed')
    }
    if (key.publisher !== row.publisher || key.trustLevel !== row.trust_level) {
      throw new PluginVersionReleaseError('signing_key_refused', 'publisher_not_trusted')
    }
  }

  private async readVersion(
    db: Kysely<any>,
    versionId: string,
    lock: boolean
  ): Promise<VersionRow> {
    let result
    try {
      result = await sql<VersionRow>`
        SELECT v.id, v.plugin_id, v.version, v.manifest_json, v.bundle_ref, v.bundle_sha256,
               v.ui_content_sha256, v.signing_key_id, v.validation_status, v.release_status,
               v.validation_report_json, c.publisher, c.trust_level, c.status AS catalog_status
          FROM public.plugin_version v
          JOIN public.plugin_catalog c ON c.id = v.plugin_id
         WHERE v.id = ${versionId}::uuid
         ${lock ? sql`FOR UPDATE OF v` : sql``}
      `.execute(db)
    } catch (error) {
      if (errnoOf(error) === '42P01') throw new PluginVersionReleaseError('catalog_unavailable')
      throw error
    }
    const row = result.rows[0]
    if (!row) throw new PluginVersionReleaseError('version_not_found')
    return row
  }
}
