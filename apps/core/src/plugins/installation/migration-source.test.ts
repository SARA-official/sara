import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

import type { PluginMigration } from '@sara/plugin-contracts'
import { afterAll, describe, expect, it } from 'vitest'

import {
  MigrationSourceError,
  createDirectoryBundleReader,
  declaredMigrationsOf,
  loadMigrationSql,
  type PluginReleaseBundleReader,
} from './migration-source'

const sha256 = (bytes: Uint8Array | string): string =>
  createHash('sha256').update(bytes).digest('hex')

const BUNDLE = {
  pluginVersionId: '00000000-0000-4000-8000-000000000001',
  bundleRef: 'test-bundle',
  bundleSha256: 'a'.repeat(64),
  manifestJson: {},
}

const readerOf = (files: Record<string, Uint8Array | string>): PluginReleaseBundleReader => ({
  async readFile({ path }) {
    const file = files[path]
    if (file === undefined) throw new Error(`missing ${path}`)
    return typeof file === 'string' ? Buffer.from(file, 'utf8') : file
  },
})

const migration = (sql: Uint8Array | string, overrides: Partial<PluginMigration> = {}) => ({
  key: '0001_note',
  path: 'sql/0001_note.sql',
  sha256: sha256(sql),
  destructive: false,
  ...overrides,
})

const code = async (promise: Promise<unknown>): Promise<string | null> =>
  promise.then(
    () => null,
    (error: unknown) => (error instanceof MigrationSourceError ? error.code : String(error))
  )

describe('loadMigrationSql', () => {
  it('returns the SQL only when the bytes hash to the declared digest', async () => {
    const sql = 'CREATE TABLE note (tenant_id uuid NOT NULL);'
    await expect(
      loadMigrationSql(readerOf({ 'sql/0001_note.sql': sql }), BUNDLE, migration(sql))
    ).resolves.toBe(sql)
    // Negative pole: the reader serves different bytes under the same path.
    expect(
      await code(
        loadMigrationSql(
          readerOf({ 'sql/0001_note.sql': `${sql} -- tampered` }),
          BUNDLE,
          migration(sql)
        )
      )
    ).toBe('migration_digest_mismatch')
  })

  it('refuses unreadable files, invalid paths, invalid UTF-8 and NUL', async () => {
    expect(await code(loadMigrationSql(readerOf({}), BUNDLE, migration('x')))).toBe(
      'migration_unreadable'
    )
    expect(
      await code(
        loadMigrationSql(
          readerOf({ '../escape.sql': 'x' }),
          BUNDLE,
          migration('x', { path: '../escape.sql' })
        )
      )
    ).toBe('migration_path_invalid')
    const invalidUtf8 = Uint8Array.from([0x53, 0xff, 0x4c])
    expect(
      await code(
        loadMigrationSql(
          readerOf({ 'sql/0001_note.sql': invalidUtf8 }),
          BUNDLE,
          migration(invalidUtf8)
        )
      )
    ).toBe('migration_encoding_invalid')
    const withNul = 'SELECT 1;\u0000'
    expect(
      await code(
        loadMigrationSql(readerOf({ 'sql/0001_note.sql': withNul }), BUNDLE, migration(withNul))
      )
    ).toBe('migration_encoding_invalid')
  })
})

describe('declaredMigrationsOf', () => {
  it('reads the migrations of a valid stored manifest and refuses an invalid one', () => {
    const manifest = JSON.parse(
      readFileSync(
        resolve(__dirname, '../../../../../plugins/dev-control/plugin.manifest.json'),
        'utf8'
      )
    )
    expect(declaredMigrationsOf(manifest).map((entry) => entry.key)).toEqual(
      manifest.storage.migrations.map((entry: { key: string }) => entry.key)
    )
    expect(() => declaredMigrationsOf({ ...manifest, storage: { migrations: 'x' } })).toThrow(
      MigrationSourceError
    )
  })
})

describe('createDirectoryBundleReader', () => {
  const root = mkdtempSync(join(tmpdir(), 'plat101-s3-bundle-'))
  const outside = mkdtempSync(join(tmpdir(), 'plat101-s3-outside-'))
  mkdirSync(join(root, 'sql'))
  writeFileSync(join(root, 'sql', '0001_note.sql'), 'SELECT 1;')
  writeFileSync(join(outside, 'secret.sql'), 'SELECT 2;')
  symlinkSync(join(outside, 'secret.sql'), join(root, 'sql', 'link.sql'))
  afterAll(() => {
    rmSync(root, { recursive: true, force: true })
    rmSync(outside, { recursive: true, force: true })
  })
  const reader = createDirectoryBundleReader(({ bundleRef }) =>
    bundleRef === 'known' ? root : null
  )
  const read = (bundleRef: string, path: string) =>
    reader.readFile({ bundleRef, bundleSha256: 'a'.repeat(64), path })

  it('reads a file inside the bundle root', async () => {
    expect(Buffer.from(await read('known', 'sql/0001_note.sql')).toString('utf8')).toBe('SELECT 1;')
  })

  it.each([
    ['unknown', 'sql/0001_note.sql', /unknown release bundle/u],
    ['known', '../x.sql', /not bundle-relative/u],
    ['known', '/etc/passwd', /not bundle-relative/u],
    ['known', 'sql//0001_note.sql', /not bundle-relative/u],
    ['known', 'sql/link.sql', /leaves the bundle root/u],
    ['known', 'sql', /is not a file/u],
  ])('refuses %s %s', async (bundleRef, path, message) => {
    await expect(read(bundleRef, path)).rejects.toThrow(message)
  })
})
