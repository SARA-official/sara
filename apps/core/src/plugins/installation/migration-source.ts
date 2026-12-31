import { createHash } from 'node:crypto'
import { lstat, readFile, realpath } from 'node:fs/promises'
import { isAbsolute, join, relative, sep } from 'node:path'

import {
  PluginManifestSchema,
  SqlBundleRelativePathSchema,
  type PluginMigration,
} from '@sara/plugin-contracts'

/**
 * PLAT-101 S3: where the SQL of a plugin migration comes from.
 *
 * The installation service applies exactly the bytes that the verified release bundle carries,
 * and nothing else. The bundle is identified by the immutable `plugin_version` row
 * (`bundle_ref`, `bundle_sha256`), and every file's SHA-256 is re-checked against the
 * `storage.migrations[].sha256` that the same row's immutable `manifest_json` declares. A reader
 * that returns other bytes (a moved file, a tampered cache, a wrong bundle) is refused before
 * any statement is parsed, let alone executed.
 *
 * Integrity of the bundle as a whole (its `bundle_sha256` and publisher signature) is the
 * reader's contract: PLAT-103 registration verified it before the version became `released`,
 * and a production reader serves only immutable release content. The per-file digest check here
 * is independent of that contract, so a reader that fails it still cannot hand the installer
 * unreviewed SQL.
 */
export interface PluginReleaseBundleReader {
  /** The raw bytes of one bundle-relative file of the bundle `(bundleRef, bundleSha256)`. */
  readFile(input: {
    readonly bundleRef: string
    readonly bundleSha256: string
    readonly path: string
  }): Promise<Uint8Array>
}

export interface PluginVersionBundle {
  readonly pluginVersionId: string
  readonly bundleRef: string
  readonly bundleSha256: string
  readonly manifestJson: unknown
}

export type MigrationSourceErrorCode =
  | 'manifest_invalid'
  | 'migration_path_invalid'
  | 'migration_unreadable'
  | 'migration_digest_mismatch'
  | 'migration_encoding_invalid'

export class MigrationSourceError extends Error {
  readonly name = 'MigrationSourceError'

  constructor(
    readonly code: MigrationSourceErrorCode,
    message: string
  ) {
    super(message)
  }
}

/** The declared migrations of a stored manifest, in declaration order. Fails closed. */
export const declaredMigrationsOf = (manifestJson: unknown): readonly PluginMigration[] => {
  const parsed = PluginManifestSchema.safeParse(manifestJson)
  if (!parsed.success) {
    throw new MigrationSourceError(
      'manifest_invalid',
      `plugin version manifest_json is not a valid manifest: ${parsed.error.issues
        .slice(0, 3)
        .map((issue) => `${issue.path.join('.')}: ${issue.message}`)
        .join('; ')}`
    )
  }
  return parsed.data.storage.migrations
}

const sha256Hex = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex')

/**
 * Read one declared migration from the verified bundle and return its SQL text, only after its
 * bytes hash to the manifest's digest and decode as strict UTF-8 without NUL.
 */
export const loadMigrationSql = async (
  reader: PluginReleaseBundleReader,
  bundle: PluginVersionBundle,
  migration: PluginMigration
): Promise<string> => {
  if (!SqlBundleRelativePathSchema.safeParse(migration.path).success) {
    throw new MigrationSourceError(
      'migration_path_invalid',
      `migration "${migration.key}" path is not a bundle-relative SQL path`
    )
  }
  let bytes: Uint8Array
  try {
    bytes = await reader.readFile({
      bundleRef: bundle.bundleRef,
      bundleSha256: bundle.bundleSha256,
      path: migration.path,
    })
  } catch (error) {
    throw new MigrationSourceError(
      'migration_unreadable',
      `migration "${migration.key}" could not be read from bundle ${bundle.bundleRef}: ${
        error instanceof Error ? error.message : String(error)
      }`
    )
  }
  const digest = sha256Hex(bytes)
  if (digest !== migration.sha256) {
    throw new MigrationSourceError(
      'migration_digest_mismatch',
      `migration "${migration.key}" in bundle ${bundle.bundleRef} hashes to ${digest}, but the manifest declares ${migration.sha256}`
    )
  }
  let text: string
  try {
    text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(bytes)
  } catch {
    throw new MigrationSourceError(
      'migration_encoding_invalid',
      `migration "${migration.key}" is not valid UTF-8`
    )
  }
  if (text.includes('\u0000')) {
    throw new MigrationSourceError(
      'migration_encoding_invalid',
      `migration "${migration.key}" contains a NUL character`
    )
  }
  return text
}

/**
 * A reader over immutable release directories on the local filesystem.
 *
 * `resolveBundleRoot` maps a `(bundleRef, bundleSha256)` pair to the directory holding that
 * release's content, or `null` when the release is unknown. Paths are resolved inside that root
 * only: absolute paths, `..` segments and symbolic links that leave the root are refused.
 */
export const createDirectoryBundleReader = (
  resolveBundleRoot: (bundle: {
    readonly bundleRef: string
    readonly bundleSha256: string
  }) => string | null
): PluginReleaseBundleReader => ({
  async readFile({ bundleRef, bundleSha256, path }) {
    const root = resolveBundleRoot({ bundleRef, bundleSha256 })
    if (root === null) throw new Error(`unknown release bundle ${bundleRef}`)
    if (isAbsolute(path) || path.split('/').some((segment) => segment === '..' || segment === '')) {
      throw new Error(`bundle path ${JSON.stringify(path)} is not bundle-relative`)
    }
    const realRoot = await realpath(root)
    const candidate = await realpath(join(realRoot, ...path.split('/')))
    const inside = relative(realRoot, candidate)
    if (inside === '' || inside.startsWith(`..${sep}`) || inside === '..' || isAbsolute(inside)) {
      throw new Error(`bundle path ${JSON.stringify(path)} leaves the bundle root`)
    }
    const stats = await lstat(candidate)
    if (!stats.isFile()) throw new Error(`bundle path ${JSON.stringify(path)} is not a file`)
    return readFile(candidate)
  },
})
