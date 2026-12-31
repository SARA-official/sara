import { createHash, randomUUID } from 'node:crypto'
import { constants, type BigIntStats } from 'node:fs'
import { chmod, lstat, mkdir, mkdtemp, open, readdir, rename, rm } from 'node:fs/promises'
import { dirname, isAbsolute, join, parse, resolve, sep } from 'node:path'

import {
  MAX_BUNDLE_CONTENT_BYTES,
  MAX_BUNDLE_CONTENT_TREE_ENTRIES,
  canonicalizeJson,
  type JsonValue,
} from '@sara/plugin-contracts'

import type {
  ArchiveSourcePort,
  BundlePublishMetadata,
  BundleReadbackPort,
  BundleStagePort,
  BundleStageSnapshot,
  ContentAddressedBundleStorePort,
  ExtractedBundleEntry,
  StageArchiveResult,
  StagedArchivePort,
  UnsealedPublishedBundle,
} from './types'
import { BundleValidationError } from './validation'

const NO_FOLLOW = constants.O_NOFOLLOW ?? 0
const DIRECTORY = constants.O_DIRECTORY ?? 0
const READ_FLAGS = constants.O_RDONLY | NO_FOLLOW
const READ_DIRECTORY_FLAGS = constants.O_RDONLY | DIRECTORY | NO_FOLLOW
const WRITE_NEW_FLAGS = constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | NO_FOLLOW
const SHA256 = /^[a-f0-9]{64}$/u
const METADATA_LIMIT_BYTES = 1_048_576

interface FilesystemIdentity {
  readonly device: bigint
  readonly inode: bigint
  readonly uid: bigint
}

interface StoredMetadataEnvelope {
  readonly schemaVersion: 1
  readonly publication: BundlePublishMetadata
  readonly validatedSnapshotFingerprint: string
}

interface FilesystemReadbackState {
  readonly contentRoot: string
  readonly expectedDevice: bigint
  fingerprint: string | null
  identity: object
  rootIdentity: FilesystemIdentity
}

interface FilesystemStageState {
  readonly owner: ContentAddressedBundleStore
  readonly temporaryRoot: string
  readonly temporaryIdentity: FilesystemIdentity
  readonly archiveSha256: string
  readonly archiveBytes: number
}

const readbackStates = new WeakMap<FilesystemReadback, FilesystemReadbackState>()
const stageStates = new WeakMap<FilesystemBundleStage, FilesystemStageState>()

const currentUid = (): bigint => {
  const uid = process.getuid?.()
  if (uid === undefined) {
    throw new BundleValidationError('STAGE_CHANGED', 'Bundle storage requires Unix ownership.')
  }
  return BigInt(uid)
}

const sameIdentity = (left: FilesystemIdentity, right: FilesystemIdentity): boolean =>
  left.device === right.device && left.inode === right.inode && left.uid === right.uid

const identityFrom = (stat: { readonly dev: bigint; readonly ino: bigint; readonly uid: bigint }) =>
  Object.freeze({ device: stat.dev, inode: stat.ino, uid: stat.uid })

const isMissing = (error: unknown): boolean =>
  error instanceof Error && 'code' in error && error.code === 'ENOENT'

const missingPath = (error: unknown): string | undefined =>
  error instanceof Error &&
  'path' in error &&
  typeof error.path === 'string' &&
  error.path.length > 0
    ? resolve(error.path)
    : undefined

const isAlreadyPresent = (error: unknown): boolean =>
  error instanceof Error && 'code' in error && ['EEXIST', 'ENOTEMPTY'].includes(String(error.code))

const safeChild = (root: string, relativePath: string): string => {
  const resolvedRoot = resolve(root)
  const target = resolve(resolvedRoot, relativePath)
  if (!target.startsWith(`${resolvedRoot}${sep}`)) {
    throw new BundleValidationError('ARCHIVE_PATH_INVALID', 'Path escaped the bundle store root.')
  }
  return target
}

const inspectDirectory = async (
  path: string,
  options: {
    readonly expected?: FilesystemIdentity
    readonly expectedDevice?: bigint
    readonly requirePrivate: boolean
    readonly allowRootOwner: boolean
  }
): Promise<FilesystemIdentity> => {
  const before = await lstat(path, { bigint: true })
  if (!before.isDirectory() || before.isSymbolicLink()) {
    throw new BundleValidationError('STAGE_CHANGED', 'Bundle store path is not a directory.')
  }
  const handle = await open(path, READ_DIRECTORY_FLAGS)
  try {
    const opened = await handle.stat({ bigint: true })
    if (
      !opened.isDirectory() ||
      before.dev !== opened.dev ||
      before.ino !== opened.ino ||
      before.uid !== opened.uid
    ) {
      throw new BundleValidationError('STAGE_CHANGED', 'Bundle directory changed while opening.')
    }
    const identity = identityFrom(opened)
    const owner = currentUid()
    if (identity.uid !== owner && !(options.allowRootOwner && identity.uid === 0n)) {
      throw new BundleValidationError('STAGE_CHANGED', 'Bundle directory owner is not trusted.')
    }
    const forbiddenMode = options.requirePrivate ? 0o077n : 0o022n
    if ((opened.mode & forbiddenMode) !== 0n) {
      throw new BundleValidationError('STAGE_CHANGED', 'Bundle directory permissions are unsafe.')
    }
    if (options.expectedDevice !== undefined && identity.device !== options.expectedDevice) {
      throw new BundleValidationError('STAGE_CHANGED', 'Bundle directory changed filesystem.')
    }
    if (options.expected !== undefined && !sameIdentity(identity, options.expected)) {
      throw new BundleValidationError('STAGE_CHANGED', 'Bundle directory identity changed.')
    }
    return identity
  } finally {
    await handle.close()
  }
}

const inspectTrustedAncestors = async (path: string): Promise<void> => {
  const absolute = resolve(path)
  if (!isAbsolute(absolute)) {
    throw new BundleValidationError('STAGE_CHANGED', 'Bundle store root must be absolute.')
  }
  const parsed = parse(absolute)
  let current = parsed.root
  await inspectDirectory(current, { requirePrivate: false, allowRootOwner: true })
  for (const segment of absolute.slice(parsed.root.length).split(sep).filter(Boolean)) {
    current = join(current, segment)
    await inspectDirectory(current, { requirePrivate: false, allowRootOwner: true })
  }
}

const assertRegularFileIdentity = (
  stat: BigIntStats,
  expectedDevice: bigint,
  maximumBytes: number
): void => {
  if (
    !stat.isFile() ||
    stat.nlink !== 1n ||
    stat.dev !== expectedDevice ||
    stat.uid !== currentUid() ||
    stat.size > BigInt(maximumBytes) ||
    (stat.mode & 0o022n) !== 0n
  ) {
    throw new BundleValidationError('STAGE_CHANGED', 'Stored file identity or size is invalid.')
  }
}

const readBoundedNoFollow = async (
  path: string,
  maximumBytes: number,
  expectedDevice: bigint
): Promise<Buffer> => {
  if (!Number.isSafeInteger(maximumBytes) || maximumBytes < 0) {
    throw new BundleValidationError('ARCHIVE_LIMIT_EXCEEDED', 'Stored file limit is invalid.')
  }
  const before = await lstat(path, { bigint: true })
  const handle = await open(path, READ_FLAGS)
  try {
    const opened = await handle.stat({ bigint: true })
    assertRegularFileIdentity(opened, expectedDevice, maximumBytes)
    if (before.dev !== opened.dev || before.ino !== opened.ino || before.uid !== opened.uid) {
      throw new BundleValidationError('STAGE_CHANGED', 'Stored file changed while opening.')
    }
    const size = Number(opened.size)
    const value = Buffer.alloc(size)
    let offset = 0
    while (offset < value.byteLength) {
      const { bytesRead } = await handle.read(value, offset, value.byteLength - offset, offset)
      if (bytesRead === 0) break
      offset += bytesRead
    }
    const after = await handle.stat({ bigint: true })
    if (
      offset !== value.byteLength ||
      after.dev !== opened.dev ||
      after.ino !== opened.ino ||
      after.size !== opened.size ||
      after.mtimeNs !== opened.mtimeNs ||
      after.ctimeNs !== opened.ctimeNs
    ) {
      throw new BundleValidationError('STAGE_CHANGED', 'Stored file changed during readback.')
    }
    return value
  } finally {
    await handle.close()
  }
}

const hashFileNoFollow = async (
  path: string,
  maximumBytes: number,
  expectedDevice: bigint
): Promise<{ readonly bytes: number; readonly sha256: string }> => {
  const before = await lstat(path, { bigint: true })
  const handle = await open(path, READ_FLAGS)
  try {
    const opened = await handle.stat({ bigint: true })
    assertRegularFileIdentity(opened, expectedDevice, maximumBytes)
    if (before.dev !== opened.dev || before.ino !== opened.ino || before.uid !== opened.uid) {
      throw new BundleValidationError('STAGE_CHANGED', 'Stored file changed while opening.')
    }
    const hash = createHash('sha256')
    let bytes = 0
    const stream = handle.createReadStream({ autoClose: false })
    for await (const chunk of stream) {
      const value = Buffer.from(chunk)
      bytes += value.byteLength
      if (!Number.isSafeInteger(bytes) || bytes > maximumBytes) {
        throw new BundleValidationError('ARCHIVE_LIMIT_EXCEEDED', 'Stored file is too large.')
      }
      hash.update(value)
    }
    const after = await handle.stat({ bigint: true })
    if (
      BigInt(bytes) !== opened.size ||
      after.dev !== opened.dev ||
      after.ino !== opened.ino ||
      after.size !== opened.size ||
      after.mtimeNs !== opened.mtimeNs ||
      after.ctimeNs !== opened.ctimeNs
    ) {
      throw new BundleValidationError('STAGE_CHANGED', 'Stored file changed during hashing.')
    }
    return { bytes, sha256: hash.digest('hex') }
  } finally {
    await handle.close()
  }
}

const ensureDirectories = async (
  root: string,
  relativeDirectory: string,
  expectedDevice: bigint
): Promise<void> => {
  let relative = ''
  for (const segment of relativeDirectory.split('/').filter(Boolean)) {
    relative = relative === '' ? segment : `${relative}/${segment}`
    const current = safeChild(root, relative)
    try {
      await mkdir(current, { mode: 0o700 })
    } catch (error) {
      if (!(error instanceof Error && 'code' in error && error.code === 'EEXIST')) throw error
    }
    await inspectDirectory(current, {
      expectedDevice,
      requirePrivate: true,
      allowRootOwner: false,
    })
  }
}

const inspectContainedParents = async (
  root: string,
  relativePath: string,
  expectedDevice: bigint,
  expectedRoot?: FilesystemIdentity
): Promise<FilesystemIdentity> => {
  const rootIdentity = await inspectDirectory(root, {
    expected: expectedRoot,
    expectedDevice,
    requirePrivate: false,
    allowRootOwner: false,
  })
  const segments = relativePath.split('/').filter(Boolean)
  let relative = ''
  for (const segment of segments.slice(0, -1)) {
    relative = relative === '' ? segment : `${relative}/${segment}`
    await inspectDirectory(safeChild(root, relative), {
      expectedDevice,
      requirePrivate: false,
      allowRootOwner: false,
    })
  }
  return rootIdentity
}

const snapshotFingerprint = (entries: readonly ExtractedBundleEntry[]): string =>
  canonicalizeJson(entries as unknown as JsonValue)

const scanFiles = async (
  root: string,
  expectedDevice: bigint
): Promise<readonly ExtractedBundleEntry[]> => {
  const entries: ExtractedBundleEntry[] = []
  let totalBytes = 0
  const visit = async (relativeDirectory: string): Promise<void> => {
    const directory = relativeDirectory === '' ? root : safeChild(root, relativeDirectory)
    await inspectDirectory(directory, {
      expectedDevice,
      requirePrivate: false,
      allowRootOwner: false,
    })
    const children = await readdir(directory, { withFileTypes: true })
    children.sort((left, right) => Buffer.compare(Buffer.from(left.name), Buffer.from(right.name)))
    for (const child of children) {
      const relative = relativeDirectory === '' ? child.name : `${relativeDirectory}/${child.name}`
      const path = safeChild(root, relative)
      const stat = await lstat(path, { bigint: true })
      if (entries.length >= MAX_BUNDLE_CONTENT_TREE_ENTRIES) {
        throw new BundleValidationError(
          'ARCHIVE_LIMIT_EXCEEDED',
          'Bundle readback has too many entries.'
        )
      }
      if (stat.isSymbolicLink()) {
        throw new BundleValidationError('STAGE_CHANGED', 'Bundle readback encountered a symlink.')
      }
      if (stat.isDirectory()) {
        entries.push({ path: relative, type: 'directory', size: 0, sha256: null })
        await visit(relative)
        continue
      }
      if (!stat.isFile() || stat.nlink !== 1n || stat.dev !== expectedDevice) {
        throw new BundleValidationError(
          'STAGE_CHANGED',
          'Bundle readback encountered a special file.'
        )
      }
      const fileSize = Number(stat.size)
      totalBytes += fileSize
      if (!Number.isSafeInteger(totalBytes) || totalBytes > MAX_BUNDLE_CONTENT_BYTES) {
        throw new BundleValidationError('ARCHIVE_LIMIT_EXCEEDED', 'Bundle readback is too large.')
      }
      const bytes = await readBoundedNoFollow(path, fileSize, expectedDevice)
      entries.push({
        path: relative,
        type: 'file',
        size: bytes.byteLength,
        sha256: createHash('sha256').update(bytes).digest('hex'),
      })
    }
  }
  await visit('')
  return entries
}

/**
 * Performs a provenance-sensitive snapshot without dispatching through a caller-visible method.
 * Store trust decisions must call this function directly so own-property, Proxy, and prototype
 * replacement cannot substitute the filesystem readback implementation.
 */
const readBackSnapshotFromPrivateState = async (
  readback: FilesystemReadback
): Promise<BundleStageSnapshot> => {
  const state = readbackStates.get(readback)
  if (state === undefined) {
    throw new BundleValidationError('STAGE_CHANGED', 'Bundle readback provenance is invalid.')
  }
  state.rootIdentity = await inspectDirectory(state.contentRoot, {
    expected: state.rootIdentity,
    expectedDevice: state.expectedDevice,
    requirePrivate: false,
    allowRootOwner: false,
  })
  const entries = await scanFiles(state.contentRoot, state.expectedDevice)
  const fingerprint = snapshotFingerprint(entries)
  if (fingerprint !== state.fingerprint) {
    state.fingerprint = fingerprint
    state.identity = Object.freeze({})
  }
  return { identity: state.identity, entries }
}

const removeStage = async (temporaryRoot: string): Promise<void> => {
  try {
    const makeWritable = async (directory: string): Promise<void> => {
      await chmod(directory, 0o700)
      for (const child of await readdir(directory, { withFileTypes: true })) {
        const path = join(directory, child.name)
        const stat = await lstat(path)
        if (stat.isSymbolicLink()) {
          throw new BundleValidationError('STAGE_CHANGED', 'Stage cleanup encountered a symlink.')
        }
        if (stat.isDirectory()) await makeWritable(path)
      }
    }
    await makeWritable(temporaryRoot)
    await rm(temporaryRoot, { recursive: true, force: true })
  } catch (error) {
    if (!isMissing(error)) throw error
  }
}

class FilesystemReadback implements BundleReadbackPort {
  constructor(contentRoot: string, expectedDevice: bigint, rootIdentity: FilesystemIdentity) {
    readbackStates.set(this, {
      contentRoot,
      expectedDevice,
      fingerprint: null,
      identity: Object.freeze({}),
      rootIdentity,
    })
  }

  async readBackSnapshot(): Promise<BundleStageSnapshot> {
    return readBackSnapshotFromPrivateState(this)
  }

  async readFile(path: string, maximumBytes: number): Promise<Uint8Array> {
    const state = readbackStates.get(this)
    if (state === undefined) {
      throw new BundleValidationError('STAGE_CHANGED', 'Bundle readback provenance is invalid.')
    }
    state.rootIdentity = await inspectContainedParents(
      state.contentRoot,
      path,
      state.expectedDevice,
      state.rootIdentity
    )
    return readBoundedNoFollow(
      safeChild(state.contentRoot, path),
      maximumBytes,
      state.expectedDevice
    )
  }
}

class FilesystemBundleStage extends FilesystemReadback implements BundleStagePort {
  readonly archive: StagedArchivePort

  constructor(
    owner: ContentAddressedBundleStore,
    temporaryRoot: string,
    temporaryIdentity: FilesystemIdentity,
    contentIdentity: FilesystemIdentity,
    expectedDevice: bigint,
    archiveSha256: string,
    archiveBytes: number
  ) {
    super(join(temporaryRoot, 'content'), expectedDevice, contentIdentity)
    stageStates.set(this, {
      owner,
      temporaryRoot,
      temporaryIdentity,
      archiveSha256,
      archiveBytes,
    })
    const archivePath = join(temporaryRoot, 'archive.tgz')
    this.archive = {
      archiveSha256,
      archiveBytes,
      open: async function* () {
        const before = await lstat(archivePath, { bigint: true })
        const handle = await open(archivePath, READ_FLAGS)
        try {
          const opened = await handle.stat({ bigint: true })
          assertRegularFileIdentity(opened, expectedDevice, archiveBytes)
          if (
            before.dev !== opened.dev ||
            before.ino !== opened.ino ||
            before.uid !== opened.uid ||
            opened.size !== BigInt(archiveBytes)
          ) {
            throw new BundleValidationError(
              'STAGE_CHANGED',
              'Staged archive changed while opening.'
            )
          }
          const hash = createHash('sha256')
          let bytes = 0
          const stream = handle.createReadStream({ autoClose: false })
          for await (const chunk of stream) {
            const value = Buffer.from(chunk)
            bytes += value.byteLength
            hash.update(value)
            yield value
          }
          const after = await handle.stat({ bigint: true })
          if (
            bytes !== archiveBytes ||
            hash.digest('hex') !== archiveSha256 ||
            after.dev !== opened.dev ||
            after.ino !== opened.ino ||
            after.size !== opened.size ||
            after.mtimeNs !== opened.mtimeNs ||
            after.ctimeNs !== opened.ctimeNs
          ) {
            throw new BundleValidationError('STAGE_CHANGED', 'Staged archive changed during read.')
          }
        } finally {
          await handle.close()
        }
      },
    }
  }

  async createDirectory(path: string): Promise<void> {
    const state = readbackStates.get(this)
    if (state === undefined) {
      throw new BundleValidationError('STAGE_CHANGED', 'Bundle stage provenance is invalid.')
    }
    await ensureDirectories(state.contentRoot, path, state.expectedDevice)
  }

  async writeFile(input: {
    readonly path: string
    readonly expectedBytes: number
    readonly content: AsyncIterable<Uint8Array>
  }): Promise<{ readonly bytes: number; readonly sha256: string }> {
    const state = readbackStates.get(this)
    if (state === undefined) {
      throw new BundleValidationError('STAGE_CHANGED', 'Bundle stage provenance is invalid.')
    }
    await ensureDirectories(
      state.contentRoot,
      dirname(input.path) === '.' ? '' : dirname(input.path),
      state.expectedDevice
    )
    const target = safeChild(state.contentRoot, input.path)
    const handle = await open(target, WRITE_NEW_FLAGS, 0o600)
    const hash = createHash('sha256')
    let bytes = 0
    try {
      for await (const rawChunk of input.content) {
        const chunk = Buffer.from(rawChunk)
        bytes += chunk.byteLength
        if (!Number.isSafeInteger(bytes) || bytes > input.expectedBytes) {
          throw new BundleValidationError('ARCHIVE_ENTRY_INVALID', 'File exceeded declared size.')
        }
        hash.update(chunk)
        await handle.writeFile(chunk)
      }
      await handle.sync()
    } catch (error) {
      await handle.close()
      await rm(target, { force: true })
      throw error
    }
    await handle.close()
    return { bytes, sha256: hash.digest('hex') }
  }

  async discard(): Promise<void> {
    const state = stageStates.get(this)
    if (state === undefined) {
      throw new BundleValidationError('STAGE_CHANGED', 'Bundle stage provenance is invalid.')
    }
    try {
      await inspectDirectory(state.temporaryRoot, {
        expected: state.temporaryIdentity,
        expectedDevice: state.temporaryIdentity.device,
        requirePrivate: true,
        allowRootOwner: false,
      })
    } catch (error) {
      if (isMissing(error)) return
      throw error
    }
    await removeStage(state.temporaryRoot)
  }
}

const writeNewFile = async (path: string, value: Uint8Array): Promise<void> => {
  const handle = await open(path, WRITE_NEW_FLAGS, 0o600)
  try {
    await handle.writeFile(value)
    await handle.sync()
  } finally {
    await handle.close()
  }
}

/** Applies defense-in-depth modes only. This does not make a release immutable. */
const makeReadOnlyByMode = async (root: string): Promise<void> => {
  const children = await readdir(root, { withFileTypes: true })
  for (const child of children) {
    const path = join(root, child.name)
    const stat = await lstat(path)
    if (stat.isSymbolicLink()) {
      throw new BundleValidationError('STAGE_CHANGED', 'Cannot publish a symbolic link.')
    }
    if (stat.isDirectory()) {
      await makeReadOnlyByMode(path)
      await chmod(path, 0o555)
    } else if (stat.isFile() && stat.nlink === 1) {
      await chmod(path, 0o444)
    } else {
      throw new BundleValidationError('STAGE_CHANGED', 'Cannot publish a special file.')
    }
  }
}

const assertPublishMetadata = (value: BundlePublishMetadata): void => {
  if (
    !SHA256.test(value.archiveSha256) ||
    !Number.isSafeInteger(value.archiveBytes) ||
    value.archiveBytes <= 0 ||
    value.archiveBytes > MAX_BUNDLE_CONTENT_BYTES ||
    value.bundleSha256 !== value.archiveSha256 ||
    !SHA256.test(value.contentTreeSha256) ||
    !SHA256.test(value.manifestSha256)
  ) {
    throw new BundleValidationError('STAGE_CHANGED', 'Bundle publication metadata is invalid.')
  }
}

const decodeEnvelope = async (
  releaseRoot: string,
  expectedDevice: bigint
): Promise<StoredMetadataEnvelope> => {
  const bytes = await readBoundedNoFollow(
    join(releaseRoot, 'metadata.json'),
    METADATA_LIMIT_BYTES,
    expectedDevice
  )
  try {
    const parsed: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes))
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error()
    const record = parsed as Record<string, unknown>
    if (
      Object.keys(record).sort().join(',') !==
        'publication,schemaVersion,validatedSnapshotFingerprint' ||
      record.schemaVersion !== 1 ||
      typeof record.validatedSnapshotFingerprint !== 'string' ||
      record.publication === null ||
      typeof record.publication !== 'object' ||
      Array.isArray(record.publication)
    ) {
      throw new Error()
    }
    const publication = record.publication as unknown as BundlePublishMetadata
    assertPublishMetadata(publication)
    if (
      Object.keys(publication).sort().join(',') !==
      'archiveBytes,archiveSha256,bundleSha256,contentTreeSha256,manifestSha256'
    ) {
      throw new Error()
    }
    return {
      schemaVersion: 1,
      publication,
      validatedSnapshotFingerprint: record.validatedSnapshotFingerprint,
    }
  } catch (error) {
    if (error instanceof BundleValidationError) throw error
    throw new BundleValidationError('STAGE_CHANGED', 'Stored publication metadata is invalid.')
  }
}

const loadPublished = async (
  releaseRoot: string,
  expectedDevice: bigint
): Promise<{
  readonly bundle: UnsealedPublishedBundle
  readonly readback: FilesystemReadback
  readonly envelope: StoredMetadataEnvelope
}> => {
  await inspectDirectory(releaseRoot, {
    expectedDevice,
    requirePrivate: false,
    allowRootOwner: false,
  })
  const envelope = await decodeEnvelope(releaseRoot, expectedDevice)
  const archive = await hashFileNoFollow(
    join(releaseRoot, 'archive.tgz'),
    envelope.publication.archiveBytes,
    expectedDevice
  )
  if (
    archive.bytes !== envelope.publication.archiveBytes ||
    archive.sha256 !== envelope.publication.archiveSha256
  ) {
    throw new BundleValidationError('STAGE_CHANGED', 'Stored archive identity changed.')
  }
  const contentRoot = join(releaseRoot, 'content')
  const contentIdentity = await inspectDirectory(contentRoot, {
    expectedDevice,
    requirePrivate: false,
    allowRootOwner: false,
  })
  const readback = new FilesystemReadback(contentRoot, expectedDevice, contentIdentity)
  const snapshot = await readBackSnapshotFromPrivateState(readback)
  if (snapshotFingerprint(snapshot.entries) !== envelope.validatedSnapshotFingerprint) {
    throw new BundleValidationError('STAGE_CHANGED', 'Published content tree changed.')
  }
  return {
    envelope,
    readback,
    bundle: {
      ...envelope.publication,
      storeIdentity: snapshot.identity,
      rootPath: contentRoot,
    },
  }
}

const syncDirectory = async (path: string): Promise<void> => {
  const handle = await open(path, READ_DIRECTORY_FLAGS)
  try {
    await handle.sync()
  } finally {
    await handle.close()
  }
}

/**
 * Content-addressed filesystem mechanics only. Published roots are mode-hardened but unsealed and
 * never execution-attested. Node has no openat2/RESOLVE_BENEATH binding, so every operation pins
 * and rechecks ownership, device, inode, and no-follow identities; the production OS sealer must
 * additionally provide a distinct-UID, read-only-mounted root.
 */
export class ContentAddressedBundleStore implements ContentAddressedBundleStorePort {
  private readonly releasesRoot: string
  private rootIdentity: FilesystemIdentity | undefined
  private releasesIdentity: FilesystemIdentity | undefined

  constructor(private readonly root: string) {
    this.root = resolve(root)
    this.releasesRoot = join(this.root, 'sha256')
  }

  private async initialize(): Promise<void> {
    await inspectTrustedAncestors(this.root)
    this.rootIdentity = await inspectDirectory(this.root, {
      expected: this.rootIdentity,
      requirePrivate: true,
      allowRootOwner: false,
    })
    try {
      await mkdir(this.releasesRoot, { mode: 0o700 })
    } catch (error) {
      if (!(error instanceof Error && 'code' in error && error.code === 'EEXIST')) throw error
    }
    this.releasesIdentity = await inspectDirectory(this.releasesRoot, {
      expected: this.releasesIdentity,
      expectedDevice: this.rootIdentity.device,
      requirePrivate: true,
      allowRootOwner: false,
    })
  }

  private async quarantinePublishedRelease(releaseRoot: string, digest: string): Promise<void> {
    const quarantine = join(this.root, `.bundle-quarantine-${digest}-${randomUUID()}`)
    await rename(releaseRoot, quarantine)
    let sourceSyncError: unknown
    try {
      await syncDirectory(this.releasesRoot)
    } catch (syncError) {
      sourceSyncError = syncError
    }
    try {
      await syncDirectory(this.root)
    } catch (syncError) {
      if (sourceSyncError === undefined) throw syncError
    }
    if (sourceSyncError !== undefined) throw sourceSyncError
  }

  async stageArchive(input: {
    readonly source: ArchiveSourcePort
    readonly maximumArchiveBytes: number
  }): Promise<StageArchiveResult> {
    if (!Number.isSafeInteger(input.maximumArchiveBytes) || input.maximumArchiveBytes <= 0) {
      throw new BundleValidationError('ARCHIVE_LIMIT_EXCEEDED', 'Archive store limit is invalid.')
    }
    await this.initialize()
    const device = this.rootIdentity!.device
    const temporaryRoot = await mkdtemp(join(this.root, '.bundle-stage-'))
    await chmod(temporaryRoot, 0o700)
    const temporaryIdentity = await inspectDirectory(temporaryRoot, {
      expectedDevice: device,
      requirePrivate: true,
      allowRootOwner: false,
    })
    await mkdir(join(temporaryRoot, 'content'), { mode: 0o700 })
    const contentIdentity = await inspectDirectory(join(temporaryRoot, 'content'), {
      expectedDevice: device,
      requirePrivate: true,
      allowRootOwner: false,
    })
    const archivePath = join(temporaryRoot, 'archive.tgz')
    const handle = await open(archivePath, WRITE_NEW_FLAGS, 0o600)
    const hash = createHash('sha256')
    let bytes = 0
    try {
      for await (const rawChunk of input.source.open()) {
        const chunk = Buffer.from(rawChunk)
        bytes += chunk.byteLength
        if (!Number.isSafeInteger(bytes) || bytes > input.maximumArchiveBytes) {
          throw new BundleValidationError('ARCHIVE_LIMIT_EXCEEDED', 'Archive exceeds store limit.')
        }
        hash.update(chunk)
        await handle.writeFile(chunk)
      }
      await handle.sync()
    } catch (error) {
      await handle.close()
      await rm(temporaryRoot, { recursive: true, force: true })
      throw error
    }
    await handle.close()
    const digest = hash.digest('hex')
    const releaseRoot = join(this.releasesRoot, digest)
    try {
      const existing = await loadPublished(releaseRoot, device)
      const stagedArchive = await hashFileNoFollow(archivePath, input.maximumArchiveBytes, device)
      await removeStage(temporaryRoot)
      return stagedArchive.bytes === existing.bundle.archiveBytes &&
        stagedArchive.sha256 === existing.bundle.archiveSha256
        ? { status: 'existing_unsealed', bundle: existing.bundle, readback: existing.readback }
        : { status: 'content_address_conflict' }
    } catch (error) {
      let publishedRootDrifted = error instanceof BundleValidationError
      if (isMissing(error)) {
        const path = missingPath(error)
        if (path === releaseRoot) {
          publishedRootDrifted = false
        } else if (path?.startsWith(`${releaseRoot}${sep}`)) {
          publishedRootDrifted = true
        } else {
          await removeStage(temporaryRoot)
          throw error
        }
      }
      if (publishedRootDrifted) {
        try {
          await this.quarantinePublishedRelease(releaseRoot, digest)
        } catch (quarantineError) {
          await removeStage(temporaryRoot)
          throw quarantineError
        }
      } else if (!isMissing(error)) {
        await removeStage(temporaryRoot)
        throw error
      }
    }
    return {
      status: 'staged',
      stage: new FilesystemBundleStage(
        this,
        temporaryRoot,
        temporaryIdentity,
        contentIdentity,
        device,
        digest,
        bytes
      ),
    }
  }

  async commit(input: {
    readonly stage: BundleStagePort
    readonly validatedSnapshot: BundleStageSnapshot
    readonly metadata: BundlePublishMetadata
  }): Promise<
    | {
        readonly status: 'published_unsealed' | 'existing_unsealed'
        readonly bundle: UnsealedPublishedBundle
        readonly readback: BundleReadbackPort
      }
    | { readonly status: 'content_address_conflict' | 'stage_changed' }
  > {
    await this.initialize()
    if (!(input.stage instanceof FilesystemBundleStage)) {
      throw new BundleValidationError('STAGE_CHANGED', 'Store received a foreign stage.')
    }
    const stageState = stageStates.get(input.stage)
    if (stageState === undefined || stageState.owner !== this) {
      throw new BundleValidationError('STAGE_CHANGED', 'Store received a foreign stage.')
    }
    assertPublishMetadata(input.metadata)
    const device = this.rootIdentity!.device
    await inspectDirectory(stageState.temporaryRoot, {
      expected: stageState.temporaryIdentity,
      expectedDevice: device,
      requirePrivate: true,
      allowRootOwner: false,
    })
    const current = await readBackSnapshotFromPrivateState(input.stage)
    const validatedFingerprint = snapshotFingerprint(input.validatedSnapshot.entries)
    if (
      current.identity !== input.validatedSnapshot.identity ||
      snapshotFingerprint(current.entries) !== validatedFingerprint
    ) {
      return { status: 'stage_changed' }
    }
    if (
      input.metadata.archiveSha256 !== stageState.archiveSha256 ||
      input.metadata.archiveBytes !== stageState.archiveBytes
    ) {
      return { status: 'stage_changed' }
    }
    const envelope: StoredMetadataEnvelope = {
      schemaVersion: 1,
      publication: input.metadata,
      validatedSnapshotFingerprint: validatedFingerprint,
    }
    await writeNewFile(
      join(stageState.temporaryRoot, 'metadata.json'),
      Buffer.from(canonicalizeJson(envelope as unknown as JsonValue), 'utf8')
    )
    await makeReadOnlyByMode(stageState.temporaryRoot)
    const releaseRoot = join(this.releasesRoot, input.metadata.bundleSha256)
    try {
      await rename(stageState.temporaryRoot, releaseRoot)
      await syncDirectory(this.releasesRoot)
    } catch (error) {
      if (!isAlreadyPresent(error)) throw error
      const existing = await loadPublished(releaseRoot, device)
      if (
        canonicalizeJson(existing.envelope.publication as unknown as JsonValue) !==
          canonicalizeJson(input.metadata as unknown as JsonValue) ||
        existing.envelope.validatedSnapshotFingerprint !== validatedFingerprint
      ) {
        return { status: 'content_address_conflict' }
      }
      return {
        status: 'existing_unsealed',
        bundle: existing.bundle,
        readback: existing.readback,
      }
    }
    await chmod(releaseRoot, 0o555)
    try {
      const loaded = await loadPublished(releaseRoot, device)
      if (
        canonicalizeJson(loaded.envelope.publication as unknown as JsonValue) !==
          canonicalizeJson(input.metadata as unknown as JsonValue) ||
        loaded.envelope.validatedSnapshotFingerprint !== validatedFingerprint ||
        snapshotFingerprint((await readBackSnapshotFromPrivateState(loaded.readback)).entries) !==
          validatedFingerprint
      ) {
        throw new BundleValidationError('STAGE_CHANGED', 'Post-publish readback changed.')
      }
      return {
        status: 'published_unsealed',
        bundle: loaded.bundle,
        readback: loaded.readback,
      }
    } catch (error) {
      await this.quarantinePublishedRelease(releaseRoot, input.metadata.bundleSha256)
      if (error instanceof BundleValidationError) return { status: 'stage_changed' }
      throw error
    }
  }
}
