import { createHash } from 'node:crypto'
import { tmpdir } from 'node:os'
import {
  chmod,
  link,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rename,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises'
import { join, parse, resolve, sep } from 'node:path'
import { gzipSync } from 'node:zlib'

import { afterEach, describe, expect, it, vi } from 'vitest'
import { Header, create as createTar } from 'tar'
import { sha256BundleContentTreeV1, type PluginManifest } from '@sara/plugin-contracts'

const filesystemFaults = vi.hoisted(() => ({
  injectPostPublishDrift: false,
  publishedMetadataReadError: null as 'ENOENT' | 'EIO' | null,
  reportPublishedRootMissingOnce: false,
  failQuarantineRename: false,
  failSyncDirectory: null as string | null,
  quarantineRenamed: false,
  quarantineSyncDirectories: [] as string[],
}))

vi.mock('node:fs/promises', async () => {
  const actual = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises')
  return {
    ...actual,
    lstat: async (...args: Parameters<typeof actual.lstat>) => {
      const path = String(args[0])
      if (
        filesystemFaults.reportPublishedRootMissingOnce &&
        /[/\\]sha256[/\\][a-f0-9]{64}$/u.test(path)
      ) {
        filesystemFaults.reportPublishedRootMissingOnce = false
        throw Object.assign(new Error('injected concurrent root absence'), { code: 'ENOENT', path })
      }
      return actual.lstat(...args)
    },
    rename: async (from: string, to: string): Promise<void> => {
      if (filesystemFaults.failQuarantineRename && to.includes('.bundle-quarantine-')) {
        throw Object.assign(new Error('injected quarantine rename failure'), { code: 'EIO' })
      }
      await actual.rename(from, to)
      if (
        filesystemFaults.injectPostPublishDrift &&
        from.includes('.bundle-stage-') &&
        to.includes(`${join('sha256', '')}`)
      ) {
        filesystemFaults.injectPostPublishDrift = false
        await actual.chmod(join(to, 'content', 'backend/index.mjs'), 0o600)
        await actual.writeFile(join(to, 'content', 'backend/index.mjs'), 'post-publish-drift')
      }
      if (to.includes('.bundle-quarantine-')) filesystemFaults.quarantineRenamed = true
    },
    open: async (...args: Parameters<typeof actual.open>) => {
      const path = String(args[0])
      if (
        filesystemFaults.publishedMetadataReadError !== null &&
        path.includes(`${sep}sha256${sep}`) &&
        path.endsWith(`${sep}metadata.json`)
      ) {
        const code = filesystemFaults.publishedMetadataReadError
        filesystemFaults.publishedMetadataReadError = null
        throw Object.assign(
          new Error(
            code === 'ENOENT'
              ? 'injected missing published metadata'
              : 'injected published metadata read failure'
          ),
          { code, path }
        )
      }
      const handle = await actual.open(...args)
      const originalSync = handle.sync.bind(handle)
      handle.sync = async (): Promise<void> => {
        if (filesystemFaults.quarantineRenamed) {
          filesystemFaults.quarantineSyncDirectories.push(path)
        }
        if (
          filesystemFaults.quarantineRenamed &&
          filesystemFaults.failSyncDirectory !== null &&
          path === filesystemFaults.failSyncDirectory
        ) {
          filesystemFaults.failSyncDirectory = null
          throw Object.assign(new Error('injected quarantine fsync failure'), { code: 'EIO' })
        }
        await originalSync()
      }
      return handle
    },
  }
})

import {
  BundleValidationError,
  ContentAddressedBundleStore,
  TarGzipArchiveReader,
  assertTotalCompressionRatio,
  validateAndExtract,
  type ArchiveSourcePort,
  type BundleImportLimits,
  type BundlePublishMetadata,
  type BundleStagePort,
  type BundleStageSnapshot,
} from '../../src/bundle'

const temporaryRoots: string[] = []
let repositoryFallbackWarned = false
afterEach(async () => {
  filesystemFaults.injectPostPublishDrift = false
  filesystemFaults.publishedMetadataReadError = null
  filesystemFaults.reportPublishedRootMissingOnce = false
  filesystemFaults.failQuarantineRename = false
  filesystemFaults.failSyncDirectory = null
  filesystemFaults.quarantineRenamed = false
  filesystemFaults.quarantineSyncDirectories = []
  await Promise.all(
    temporaryRoots.splice(0).map((path) => rm(path, { recursive: true, force: true }))
  )
})

const hasTrustedAncestors = async (path: string): Promise<boolean> => {
  const absolute = resolve(path)
  const parsed = parse(absolute)
  const owner = BigInt(process.getuid?.() ?? -1)
  let current = parsed.root
  const segments = [
    parsed.root,
    ...absolute
      .slice(parsed.root.length)
      .split(sep)
      .filter(Boolean)
      .map((segment) => {
        current = join(current, segment)
        return current
      }),
  ]

  try {
    for (const segment of segments) {
      const stat = await lstat(segment, { bigint: true })
      if (
        !stat.isDirectory() ||
        stat.isSymbolicLink() ||
        (stat.uid !== owner && stat.uid !== 0n) ||
        (stat.mode & 0o022n) !== 0n
      ) {
        return false
      }
    }
    return true
  } catch {
    return false
  }
}

const temporaryRoot = async (): Promise<string> => {
  const candidates = [process.env.RUNNER_TEMP, tmpdir()].filter(
    (candidate): candidate is string => candidate !== undefined && candidate.length > 0
  )
  const uniqueCandidates = [...new Set(candidates.map((candidate) => resolve(candidate)))]
  let base: string | undefined
  for (const candidate of uniqueCandidates) {
    if (await hasTrustedAncestors(candidate)) {
      base = candidate
      break
    }
  }
  if (base === undefined) {
    base = resolve(process.cwd())
    if (!repositoryFallbackWarned) {
      repositoryFallbackWarned = true
      console.warn(
        '[bundle tests] no trusted temporary directory is available; repository residues may remain in the workspace'
      )
    }
  }
  const path = await mkdtemp(join(base, '.sara-bundle-test-'))
  temporaryRoots.push(path)
  return path
}

const sha256 = (value: string | Uint8Array): string =>
  createHash('sha256').update(value).digest('hex')

class BytesSource implements ArchiveSourcePort {
  opens = 0
  constructor(readonly bytes: Uint8Array) {}
  async *open(): AsyncIterable<Uint8Array> {
    this.opens += 1
    yield this.bytes
  }
}

const tarGzip = async (
  cwd: string,
  paths: readonly string[],
  preservePaths = false
): Promise<Buffer> => {
  const chunks: Buffer[] = []
  const stream = createTar({ cwd, gzip: true, portable: true, preservePaths, noMtime: true }, [
    ...paths,
  ])
  for await (const chunk of stream) chunks.push(Buffer.from(chunk))
  return Buffer.concat(chunks)
}

const specialTarGzip = (type: 'CharacterDevice' | 'BlockDevice' | 'FIFO'): Buffer => {
  const header = new Header({
    path: 'special-entry',
    type,
    mode: 0o600,
    uid: 0,
    gid: 0,
    size: 0,
    devmaj: 1,
    devmin: 3,
    mtime: new Date(0),
  })
  const block = Buffer.alloc(512)
  header.encode(block)
  return gzipSync(Buffer.concat([block, Buffer.alloc(1024)]))
}

const limits: BundleImportLimits = {
  maximumArchiveBytes: 2_000_000,
  maximumEntries: 32,
  maximumPathBytes: 200,
  maximumFileBytes: 1_000_000,
  maximumExpandedBytes: 1_500_000,
  maximumCompressionRatio: 100,
  maximumManifestBytes: 20_000,
}

const manifest = (migrationSha256: string): PluginManifest => ({
  schema_version: '1',
  plugin: {
    slug: 'hello-plugin',
    name: 'Hello Plugin',
    version: '1.2.3',
    api_version: '1',
    publisher: 'sara-test',
  },
  backend: { entrypoint: 'backend/index.mjs', node_range: '>=22 <23' },
  runtime: {
    timeout_ms: 1000,
    max_concurrency: 1,
    max_attempts: 1,
    result_limit_bytes: 262144,
  },
  handlers: [
    {
      key: 'test.health',
      export: 'testHealth',
      invocation_types: ['test'],
      idempotency: 'not_applicable',
    },
  ],
  permissions: [],
  hooks: [{ hook_type: 'ON_TEST', handler: 'test.health' }],
  gateway_routes: [],
  ui: { surfaces: [], translations: { en: 'ui/locales/en.json' } },
  settings: { schema: { type: 'object', additionalProperties: false }, defaults: {} },
  secrets: [],
  storage: {
    migrations: [
      { key: '001', path: 'migrations/001.sql', sha256: migrationSha256, destructive: false },
    ],
  },
})

const makeValidFixture = async (root: string): Promise<readonly string[]> => {
  const migration = 'create table example(id integer);'
  const files = {
    'backend/index.mjs': 'export const testHealth = () => true',
    'build-report.json': '{"build":"verified"}',
    'migrations/001.sql': migration,
    'sbom.json': '{"bomFormat":"CycloneDX"}',
    'ui/locales/en.json': '{"hello":"Hello"}',
  }
  for (const [path, value] of Object.entries(files)) {
    await mkdir(join(root, path, '..'), { recursive: true })
    await writeFile(join(root, path), value)
  }
  await writeFile(join(root, 'manifest.json'), JSON.stringify(manifest(sha256(migration))))
  return ['manifest.json', ...Object.keys(files)]
}

const stagedArchive = async (
  archive: Buffer,
  storeRoot: string
): Promise<{ readonly store: ContentAddressedBundleStore; readonly stage: BundleStagePort }> => {
  await mkdir(storeRoot, { recursive: true, mode: 0o700 })
  const store = new ContentAddressedBundleStore(storeRoot)
  const staged = await store.stageArchive({
    source: new BytesSource(archive),
    maximumArchiveBytes: limits.maximumArchiveBytes,
  })
  if (staged.status !== 'staged') throw new Error(`unexpected stage result: ${staged.status}`)
  return { store, stage: staged.stage }
}

const stagedContentPath = async (storeRoot: string, relativePath: string): Promise<string> => {
  const stageDirectory = (await readdir(storeRoot)).find((name) =>
    name.startsWith('.bundle-stage-')
  )
  if (stageDirectory === undefined) throw new Error('stage directory is absent')
  return join(storeRoot, stageDirectory, 'content', relativePath)
}

const restoreProperty = (
  target: object,
  property: PropertyKey,
  descriptor: PropertyDescriptor | undefined
): void => {
  if (descriptor === undefined) {
    Reflect.deleteProperty(target, property)
  } else {
    Object.defineProperty(target, property, descriptor)
  }
}

const metadataFor = (
  stage: BundleStagePort,
  snapshot: BundleStageSnapshot
): BundlePublishMetadata => {
  const files = snapshot.entries.filter((entry) => entry.type === 'file')
  const tree = {
    content_tree_version: 1 as const,
    hash_algorithm: 'sha256' as const,
    entries: [...files]
      .sort((left, right) => Buffer.compare(Buffer.from(left.path), Buffer.from(right.path)))
      .map((entry) => ({
        path: entry.path,
        type: 'file' as const,
        byte_length: entry.size,
        sha256: entry.sha256!,
        executable: false,
      })),
  }
  return {
    archiveSha256: stage.archive.archiveSha256,
    archiveBytes: stage.archive.archiveBytes,
    bundleSha256: stage.archive.archiveSha256,
    contentTreeSha256: sha256BundleContentTreeV1(tree),
    manifestSha256: files.find(({ path }) => path === 'manifest.json')!.sha256!,
  }
}

describe('concrete tgz reader and unsealed content-addressed store', () => {
  it('streams real tgz bytes through validation and atomically publishes unsealed mechanics', async () => {
    const fixtureRoot = await temporaryRoot()
    const paths = await makeValidFixture(fixtureRoot)
    const archive = await tarGzip(fixtureRoot, paths)
    const storeRoot = join(await temporaryRoot(), 'store')
    const { store, stage } = await stagedArchive(archive, storeRoot)
    const extraction = await validateAndExtract(
      new TarGzipArchiveReader().entries(stage.archive),
      stage,
      limits
    )
    const snapshot = await stage.readBackSnapshot()
    const files = new Map(
      snapshot.entries
        .filter((entry) => entry.type === 'file')
        .map((entry) => [entry.path, entry] as const)
    )
    expect(extraction.manifest.plugin.slug).toBe('hello-plugin')
    expect(files.get('migrations/001.sql')?.sha256).toBe(
      extraction.manifest.storage.migrations[0]?.sha256
    )

    const metadata = metadataFor(stage, snapshot)
    const committed = await store.commit({ stage, validatedSnapshot: snapshot, metadata })
    expect(committed).toMatchObject({
      status: 'published_unsealed',
      bundle: { archiveBytes: archive.length },
    })
    if (!('bundle' in committed)) throw new Error('bundle was not committed')
    expect((await lstat(committed.bundle.rootPath)).mode & 0o777).toBe(0o555)
    expect((await lstat(join(committed.bundle.rootPath, 'backend/index.mjs'))).mode & 0o777).toBe(
      0o444
    )
    expect(committed.bundle.storeIdentity).not.toBe(snapshot.identity)
    expect((await committed.readback.readBackSnapshot()).identity).toBe(
      committed.bundle.storeIdentity
    )
    expect(committed.bundle).not.toHaveProperty('immutable')
    expect(committed.bundle).not.toHaveProperty('reviewed')
    await stage.discard()

    const repeated = await store.stageArchive({
      source: new BytesSource(archive),
      maximumArchiveBytes: limits.maximumArchiveBytes,
    })
    expect(repeated.status).toBe('existing_unsealed')
    if (repeated.status === 'existing_unsealed') {
      expect(
        await repeated.readback.readFile('manifest.json', limits.maximumManifestBytes)
      ).toEqual(Buffer.from(JSON.stringify(manifest(sha256('create table example(id integer);')))))
    }
    expect((await readdir(storeRoot)).filter((name) => name.startsWith('.bundle-stage-'))).toEqual(
      []
    )
  })

  it.each(['modified content', 'missing metadata'] as const)(
    'refuses staged drift and quarantines existing %s before repairing the address',
    async (existingDrift) => {
      const fixtureRoot = await temporaryRoot()
      const archive = await tarGzip(fixtureRoot, await makeValidFixture(fixtureRoot))
      const storeRoot = join(await temporaryRoot(), 'store')
      const { store, stage } = await stagedArchive(archive, storeRoot)
      await validateAndExtract(new TarGzipArchiveReader().entries(stage.archive), stage, limits)
      const snapshot = await stage.readBackSnapshot()
      const stageDirectory = (await readdir(storeRoot)).find((name) =>
        name.startsWith('.bundle-stage-')
      )
      if (stageDirectory === undefined) throw new Error('stage directory is absent')
      await writeFile(
        join(storeRoot, stageDirectory, 'content', 'backend/index.mjs'),
        'changed-before-commit'
      )
      expect(
        await store.commit({
          stage,
          validatedSnapshot: snapshot,
          metadata: metadataFor(stage, snapshot),
        })
      ).toEqual({ status: 'stage_changed' })
      await stage.discard()

      const second = await stagedArchive(archive, storeRoot)
      await validateAndExtract(
        new TarGzipArchiveReader().entries(second.stage.archive),
        second.stage,
        limits
      )
      const secondSnapshot = await second.stage.readBackSnapshot()
      const committed = await second.store.commit({
        stage: second.stage,
        validatedSnapshot: secondSnapshot,
        metadata: metadataFor(second.stage, secondSnapshot),
      })
      if (!('bundle' in committed)) throw new Error('bundle was not published')
      if (existingDrift === 'modified content') {
        const backend = join(committed.bundle.rootPath, 'backend/index.mjs')
        await chmod(backend, 0o600)
        await writeFile(backend, 'changed-after-publish')
      } else {
        filesystemFaults.publishedMetadataReadError = 'ENOENT'
      }
      const repair = await second.store.stageArchive({
        source: new BytesSource(archive),
        maximumArchiveBytes: limits.maximumArchiveBytes,
      })
      expect(repair.status).toBe('staged')
      if (repair.status !== 'staged') throw new Error('repair archive was not staged')
      expect(
        (await readdir(join(storeRoot, 'sha256'))).includes(repair.stage.archive.archiveSha256)
      ).toBe(false)
      expect(
        (await readdir(storeRoot)).filter((name) => name.startsWith('.bundle-quarantine-'))
      ).toHaveLength(1)

      await validateAndExtract(
        new TarGzipArchiveReader().entries(repair.stage.archive),
        repair.stage,
        limits
      )
      const repairSnapshot = await repair.stage.readBackSnapshot()
      const repaired = await second.store.commit({
        stage: repair.stage,
        validatedSnapshot: repairSnapshot,
        metadata: metadataFor(repair.stage, repairSnapshot),
      })
      expect(repaired.status).toBe('published_unsealed')
      expect(
        (await readdir(join(storeRoot, 'sha256'))).includes(repair.stage.archive.archiveSha256)
      ).toBe(true)
      expect(
        (await readdir(storeRoot)).filter((name) => name.startsWith('.bundle-quarantine-'))
      ).toHaveLength(1)
      await repair.stage.discard()
      await second.stage.discard()
    }
  )

  it('propagates unexpected existing-address I/O failure without quarantine', async () => {
    const fixtureRoot = await temporaryRoot()
    const archive = await tarGzip(fixtureRoot, await makeValidFixture(fixtureRoot))
    const storeRoot = join(await temporaryRoot(), 'store')
    const { store, stage } = await stagedArchive(archive, storeRoot)
    await validateAndExtract(new TarGzipArchiveReader().entries(stage.archive), stage, limits)
    const snapshot = await stage.readBackSnapshot()
    const committed = await store.commit({
      stage,
      validatedSnapshot: snapshot,
      metadata: metadataFor(stage, snapshot),
    })
    if (!('bundle' in committed)) throw new Error('bundle was not published')
    filesystemFaults.publishedMetadataReadError = 'EIO'

    await expect(
      store.stageArchive({
        source: new BytesSource(archive),
        maximumArchiveBytes: limits.maximumArchiveBytes,
      })
    ).rejects.toThrow('injected published metadata read failure')
    expect((await readdir(join(storeRoot, 'sha256'))).includes(stage.archive.archiveSha256)).toBe(
      true
    )
    expect(
      (await readdir(storeRoot)).filter((name) => name.startsWith('.bundle-quarantine-'))
    ).toEqual([])
    expect((await readdir(storeRoot)).filter((name) => name.startsWith('.bundle-stage-'))).toEqual(
      []
    )
    await stage.discard()
  })

  it('does not quarantine a valid release published after an observed root ENOENT', async () => {
    const fixtureRoot = await temporaryRoot()
    const archive = await tarGzip(fixtureRoot, await makeValidFixture(fixtureRoot))
    const storeRoot = join(await temporaryRoot(), 'store')
    const { store, stage } = await stagedArchive(archive, storeRoot)
    await validateAndExtract(new TarGzipArchiveReader().entries(stage.archive), stage, limits)
    const snapshot = await stage.readBackSnapshot()
    const committed = await store.commit({
      stage,
      validatedSnapshot: snapshot,
      metadata: metadataFor(stage, snapshot),
    })
    if (!('bundle' in committed)) throw new Error('bundle was not published')
    filesystemFaults.reportPublishedRootMissingOnce = true

    const raced = await store.stageArchive({
      source: new BytesSource(archive),
      maximumArchiveBytes: limits.maximumArchiveBytes,
    })
    expect(raced.status).toBe('staged')
    if (raced.status !== 'staged') throw new Error('raced archive was not staged')
    expect((await readdir(join(storeRoot, 'sha256'))).includes(stage.archive.archiveSha256)).toBe(
      true
    )
    expect(
      (await readdir(storeRoot)).filter((name) => name.startsWith('.bundle-quarantine-'))
    ).toEqual([])
    await validateAndExtract(
      new TarGzipArchiveReader().entries(raced.stage.archive),
      raced.stage,
      limits
    )
    const racedSnapshot = await raced.stage.readBackSnapshot()
    expect(
      await store.commit({
        stage: raced.stage,
        validatedSnapshot: racedSnapshot,
        metadata: metadataFor(raced.stage, racedSnapshot),
      })
    ).toMatchObject({ status: 'existing_unsealed' })
    await raced.stage.discard()
    await stage.discard()
  })

  it.each(['rename', 'source fsync', 'destination fsync'] as const)(
    'propagates existing-address quarantine %s failure and cleans the incoming stage',
    async (failure) => {
      const fixtureRoot = await temporaryRoot()
      const archive = await tarGzip(fixtureRoot, await makeValidFixture(fixtureRoot))
      const storeRoot = join(await temporaryRoot(), 'store')
      const { store, stage } = await stagedArchive(archive, storeRoot)
      await validateAndExtract(new TarGzipArchiveReader().entries(stage.archive), stage, limits)
      const snapshot = await stage.readBackSnapshot()
      const committed = await store.commit({
        stage,
        validatedSnapshot: snapshot,
        metadata: metadataFor(stage, snapshot),
      })
      if (!('bundle' in committed)) throw new Error('bundle was not published')
      const backend = join(committed.bundle.rootPath, 'backend/index.mjs')
      await chmod(backend, 0o600)
      await writeFile(backend, 'changed-after-publish')
      if (failure === 'rename') {
        filesystemFaults.failQuarantineRename = true
      } else {
        filesystemFaults.failSyncDirectory =
          failure === 'source fsync' ? join(storeRoot, 'sha256') : storeRoot
      }

      await expect(
        store.stageArchive({
          source: new BytesSource(archive),
          maximumArchiveBytes: limits.maximumArchiveBytes,
        })
      ).rejects.toThrow(
        failure === 'rename'
          ? 'injected quarantine rename failure'
          : 'injected quarantine fsync failure'
      )
      expect((await readdir(join(storeRoot, 'sha256'))).includes(stage.archive.archiveSha256)).toBe(
        failure === 'rename'
      )
      expect(
        (await readdir(storeRoot)).filter((name) => name.startsWith('.bundle-stage-'))
      ).toEqual([])
      if (failure !== 'rename') {
        expect(filesystemFaults.quarantineSyncDirectories).toEqual([
          join(storeRoot, 'sha256'),
          storeRoot,
        ])
      }
      await stage.discard()
    }
  )

  it('rejects unsafe roots and symlink ancestors before source I/O', async () => {
    const unsafeParent = await temporaryRoot()
    const unsafeRoot = join(unsafeParent, 'unsafe-store')
    await mkdir(unsafeRoot, { mode: 0o700 })
    await chmod(unsafeRoot, 0o777)
    const unsafeSource = new BytesSource(Buffer.from('not-read'))
    await expect(
      new ContentAddressedBundleStore(unsafeRoot).stageArchive({
        source: unsafeSource,
        maximumArchiveBytes: limits.maximumArchiveBytes,
      })
    ).rejects.toMatchObject({ code: 'STAGE_CHANGED' })
    expect(unsafeSource.opens).toBe(0)

    const writableAncestor = await temporaryRoot()
    const nestedRoot = join(writableAncestor, 'private-store')
    await mkdir(nestedRoot, { mode: 0o700 })
    await chmod(writableAncestor, 0o777)
    const ancestorSource = new BytesSource(Buffer.from('not-read'))
    await expect(
      new ContentAddressedBundleStore(nestedRoot).stageArchive({
        source: ancestorSource,
        maximumArchiveBytes: limits.maximumArchiveBytes,
      })
    ).rejects.toMatchObject({ code: 'STAGE_CHANGED' })
    expect(ancestorSource.opens).toBe(0)

    const symlinkParent = await temporaryRoot()
    const actual = join(symlinkParent, 'actual')
    await mkdir(join(actual, 'store'), { recursive: true, mode: 0o700 })
    const linked = join(symlinkParent, 'linked')
    await symlink(actual, linked)
    const symlinkSource = new BytesSource(Buffer.from('not-read'))
    await expect(
      new ContentAddressedBundleStore(join(linked, 'store')).stageArchive({
        source: symlinkSource,
        maximumArchiveBytes: limits.maximumArchiveBytes,
      })
    ).rejects.toMatchObject({ code: 'STAGE_CHANGED' })
    expect(symlinkSource.opens).toBe(0)
  })

  it('pins the configured store root device and inode across stage and commit', async () => {
    const fixtureRoot = await temporaryRoot()
    const archive = await tarGzip(fixtureRoot, await makeValidFixture(fixtureRoot))
    const storeParent = await temporaryRoot()
    const storeRoot = join(storeParent, 'store')
    const { store, stage } = await stagedArchive(archive, storeRoot)
    await validateAndExtract(new TarGzipArchiveReader().entries(stage.archive), stage, limits)
    const snapshot = await stage.readBackSnapshot()
    const replacedRoot = join(storeParent, 'replaced-store')
    await rename(storeRoot, replacedRoot)
    await mkdir(storeRoot, { mode: 0o700 })
    await expect(
      store.commit({ stage, validatedSnapshot: snapshot, metadata: metadataFor(stage, snapshot) })
    ).rejects.toMatchObject({ code: 'STAGE_CHANGED' })
    await stage.discard()
  })

  it('keeps stage provenance and filesystem targets in module-private runtime state', async () => {
    const fixtureRoot = await temporaryRoot()
    const archive = await tarGzip(fixtureRoot, await makeValidFixture(fixtureRoot))
    const storeRoot = join(await temporaryRoot(), 'store')
    const { store, stage } = await stagedArchive(archive, storeRoot)
    await validateAndExtract(new TarGzipArchiveReader().entries(stage.archive), stage, limits)
    const snapshot = await stage.readBackSnapshot()
    const metadata = metadataFor(stage, snapshot)
    const attackerRoot = join(await temporaryRoot(), 'attacker-selected')
    await mkdir(attackerRoot, { mode: 0o700 })
    await writeFile(join(attackerRoot, 'marker'), 'untouched')

    const mutableStage = stage as unknown as Record<string, unknown>
    expect(Object.getOwnPropertyNames(stage)).toEqual(['archive'])
    mutableStage.storeIdentity = Object.freeze({})
    mutableStage.temporaryRoot = attackerRoot
    mutableStage.contentRoot = attackerRoot
    mutableStage.expectedDevice = 0n
    mutableStage.archive = {
      archiveSha256: 'f'.repeat(64),
      archiveBytes: 1,
      async *open() {
        yield Buffer.from('forged')
      },
    }

    const committed = await store.commit({
      stage,
      validatedSnapshot: snapshot,
      metadata,
    })
    expect(committed.status).toBe('published_unsealed')
    expect(await readFile(join(attackerRoot, 'marker'), 'utf8')).toBe('untouched')

    const forged = Object.create(Object.getPrototypeOf(stage)) as BundleStagePort
    Object.assign(forged as unknown as Record<string, unknown>, mutableStage)
    await expect(
      store.commit({
        stage: forged,
        validatedSnapshot: snapshot,
        metadata,
      })
    ).rejects.toMatchObject({ code: 'STAGE_CHANGED' })
    await stage.discard()
  })

  it.each(['own method', 'shared prototype', 'parent prototype'] as const)(
    'ignores %s readback replacement and quarantines actual post-publish drift',
    async (replacement) => {
      const fixtureRoot = await temporaryRoot()
      const archive = await tarGzip(fixtureRoot, await makeValidFixture(fixtureRoot))
      const storeRoot = join(await temporaryRoot(), 'store')
      const { store, stage } = await stagedArchive(archive, storeRoot)
      await validateAndExtract(new TarGzipArchiveReader().entries(stage.archive), stage, limits)
      const snapshot = await stage.readBackSnapshot()
      const stagePrototype = Object.getPrototypeOf(stage) as object
      const parentPrototype = Object.getPrototypeOf(stagePrototype) as object
      const replacementTarget =
        replacement === 'own method'
          ? stage
          : replacement === 'shared prototype'
            ? stagePrototype
            : parentPrototype
      const originalDescriptor = Object.getOwnPropertyDescriptor(
        replacementTarget,
        'readBackSnapshot'
      )
      const forgedReadback = vi.fn(async () => snapshot)
      Object.defineProperty(replacementTarget, 'readBackSnapshot', {
        configurable: true,
        writable: true,
        value: forgedReadback,
      })
      filesystemFaults.injectPostPublishDrift = true

      try {
        expect(
          await store.commit({
            stage,
            validatedSnapshot: snapshot,
            metadata: metadataFor(stage, snapshot),
          })
        ).toEqual({ status: 'stage_changed' })
        expect(forgedReadback).not.toHaveBeenCalled()
        expect(
          (await readdir(join(storeRoot, 'sha256'))).includes(stage.archive.archiveSha256)
        ).toBe(false)
        expect(
          (await readdir(storeRoot)).some((name) => name.startsWith('.bundle-quarantine-'))
        ).toBe(true)
      } finally {
        restoreProperty(replacementTarget, 'readBackSnapshot', originalDescriptor)
        await stage.discard()
      }
    }
  )

  it('rejects a Proxy property replacement as a foreign stage before publication', async () => {
    const fixtureRoot = await temporaryRoot()
    const archive = await tarGzip(fixtureRoot, await makeValidFixture(fixtureRoot))
    const storeRoot = join(await temporaryRoot(), 'store')
    const { store, stage } = await stagedArchive(archive, storeRoot)
    await validateAndExtract(new TarGzipArchiveReader().entries(stage.archive), stage, limits)
    const snapshot = await stage.readBackSnapshot()
    await writeFile(
      await stagedContentPath(storeRoot, 'backend/index.mjs'),
      'proxy-selected-content'
    )
    const forgedReadback = vi.fn(async () => snapshot)
    const proxiedStage = new Proxy(stage, {
      get(target, property, receiver) {
        return property === 'readBackSnapshot'
          ? forgedReadback
          : Reflect.get(target, property, receiver)
      },
    })

    await expect(
      store.commit({
        stage: proxiedStage,
        validatedSnapshot: snapshot,
        metadata: metadataFor(stage, snapshot),
      })
    ).rejects.toMatchObject({ code: 'STAGE_CHANGED' })
    expect(forgedReadback).not.toHaveBeenCalled()
    expect(await readdir(join(storeRoot, 'sha256'))).toEqual([])
    await stage.discard()
  })

  it('propagates quarantine rename failure and leaves drifted content recoverable', async () => {
    const fixtureRoot = await temporaryRoot()
    const archive = await tarGzip(fixtureRoot, await makeValidFixture(fixtureRoot))
    const storeRoot = join(await temporaryRoot(), 'store')
    const { store, stage } = await stagedArchive(archive, storeRoot)
    await validateAndExtract(new TarGzipArchiveReader().entries(stage.archive), stage, limits)
    const snapshot = await stage.readBackSnapshot()
    filesystemFaults.injectPostPublishDrift = true
    filesystemFaults.failQuarantineRename = true

    await expect(
      store.commit({ stage, validatedSnapshot: snapshot, metadata: metadataFor(stage, snapshot) })
    ).rejects.toThrow('injected quarantine rename failure')
    expect((await readdir(join(storeRoot, 'sha256'))).includes(stage.archive.archiveSha256)).toBe(
      true
    )
    filesystemFaults.failQuarantineRename = false
    const repair = await store.stageArchive({
      source: new BytesSource(archive),
      maximumArchiveBytes: limits.maximumArchiveBytes,
    })
    expect(repair.status).toBe('staged')
    if (repair.status === 'staged') await repair.stage.discard()
    await stage.discard()
  })

  it.each(['source', 'destination'] as const)(
    'propagates quarantine %s-parent fsync failure after removing the accepted address',
    async (parent) => {
      const fixtureRoot = await temporaryRoot()
      const archive = await tarGzip(fixtureRoot, await makeValidFixture(fixtureRoot))
      const storeRoot = join(await temporaryRoot(), 'store')
      const { store, stage } = await stagedArchive(archive, storeRoot)
      await validateAndExtract(new TarGzipArchiveReader().entries(stage.archive), stage, limits)
      const snapshot = await stage.readBackSnapshot()
      filesystemFaults.injectPostPublishDrift = true
      filesystemFaults.failSyncDirectory =
        parent === 'source' ? join(storeRoot, 'sha256') : storeRoot

      await expect(
        store.commit({ stage, validatedSnapshot: snapshot, metadata: metadataFor(stage, snapshot) })
      ).rejects.toThrow('injected quarantine fsync failure')
      expect((await readdir(join(storeRoot, 'sha256'))).includes(stage.archive.archiveSha256)).toBe(
        false
      )
      expect(
        (await readdir(storeRoot)).some((name) => name.startsWith('.bundle-quarantine-'))
      ).toBe(true)
      expect(filesystemFaults.quarantineSyncDirectories).toEqual([
        join(storeRoot, 'sha256'),
        storeRoot,
      ])
      await stage.discard()
    }
  )

  it.each([
    [
      'parent traversal',
      async (root: string) => {
        await mkdir(join(root, 'inside'))
        await writeFile(join(root, 'outside'), 'outside')
        return tarGzip(join(root, 'inside'), ['../outside'], true)
      },
    ],
    [
      'absolute path',
      async (root: string) => {
        const path = join(root, 'absolute')
        await writeFile(path, 'absolute')
        return tarGzip(root, [path], true)
      },
    ],
    [
      'escaping symlink',
      async (root: string) => {
        await symlink('../outside', join(root, 'escape-link'))
        return tarGzip(root, ['escape-link'])
      },
    ],
    [
      'hard link',
      async (root: string) => {
        await writeFile(join(root, 'target'), 'target')
        await link(join(root, 'target'), join(root, 'hard-link'))
        return tarGzip(root, ['target', 'hard-link'])
      },
    ],
    [
      'duplicate path',
      async (root: string) => {
        await writeFile(join(root, 'duplicate'), 'duplicate')
        return tarGzip(root, ['duplicate', 'duplicate'])
      },
    ],
  ] as const)('rejects real tgz %s entries through tar@7', async (_name, build) => {
    const fixtureRoot = await temporaryRoot()
    const archive = await build(fixtureRoot)
    const { stage } = await stagedArchive(archive, join(await temporaryRoot(), 'store'))
    await expect(
      validateAndExtract(new TarGzipArchiveReader().entries(stage.archive), stage, limits)
    ).rejects.toBeInstanceOf(BundleValidationError)
    await stage.discard()
  })

  it('rejects real native-addon and compression-bomb tgz payloads after parser expansion', async () => {
    const nativeRoot = await temporaryRoot()
    const validPaths = await makeValidFixture(nativeRoot)
    await writeFile(join(nativeRoot, 'addon.node'), 'native')
    const nativeArchive = await tarGzip(nativeRoot, [...validPaths, 'addon.node'])
    const native = await stagedArchive(nativeArchive, join(await temporaryRoot(), 'native-store'))
    await expect(
      validateAndExtract(
        new TarGzipArchiveReader().entries(native.stage.archive),
        native.stage,
        limits
      )
    ).rejects.toMatchObject({ code: 'ARCHIVE_CONTENT_FORBIDDEN' })
    await native.stage.discard()

    const bombRoot = await temporaryRoot()
    const bombPaths = await makeValidFixture(bombRoot)
    await writeFile(join(bombRoot, 'bomb.txt'), 'x'.repeat(800_000))
    const bombArchive = await tarGzip(bombRoot, [...bombPaths, 'bomb.txt'])
    const bomb = await stagedArchive(bombArchive, join(await temporaryRoot(), 'bomb-store'))
    const extraction = await validateAndExtract(
      new TarGzipArchiveReader().entries(bomb.stage.archive),
      bomb.stage,
      limits
    )
    const expanded = extraction.entries.reduce(
      (total, entry) => total + (entry.type === 'file' ? entry.size : 0),
      0
    )
    expect(() => assertTotalCompressionRatio(expanded, bombArchive.length, 10)).toThrowError(
      expect.objectContaining({ code: 'ARCHIVE_LIMIT_EXCEEDED' })
    )
    await bomb.stage.discard()
  })

  it.each(['CharacterDevice', 'BlockDevice', 'FIFO'] as const)(
    'rejects real tar@7-encoded %s entries',
    async (type) => {
      const archive = specialTarGzip(type)
      const { stage } = await stagedArchive(archive, join(await temporaryRoot(), 'special-store'))
      await expect(
        validateAndExtract(new TarGzipArchiveReader().entries(stage.archive), stage, limits)
      ).rejects.toMatchObject({ code: 'ARCHIVE_ENTRY_INVALID' })
      await stage.discard()
    }
  )

  it('rejects a truncated real tgz stream as an archive parser error', async () => {
    const fixtureRoot = await temporaryRoot()
    const paths = await makeValidFixture(fixtureRoot)
    const archive = await tarGzip(fixtureRoot, paths)
    const truncated = archive.subarray(0, Math.floor(archive.length / 2))
    const { stage } = await stagedArchive(truncated, join(await temporaryRoot(), 'truncated-store'))
    await expect(
      validateAndExtract(new TarGzipArchiveReader().entries(stage.archive), stage, limits)
    ).rejects.toBeInstanceOf(Error)
    await stage.discard()
  })
})
