import { createHash } from 'node:crypto'
import { spawn } from 'node:child_process'
import { constants, type BigIntStats } from 'node:fs'
import type { FileHandle } from 'node:fs/promises'
import { lstat, open, realpath } from 'node:fs/promises'
import { dirname, isAbsolute, relative, resolve } from 'node:path'
import {
  OutputRedactor,
  type BridgeCommand,
  type CommandInvocation,
  type EngineKind,
} from '@sara/dev-control/bridge'
import { CLAUDE_CODE_EXECUTABLE, claudeCodeArguments } from './claude-code.js'
import { CODEX_EXECUTABLE, codexArguments } from './codex.js'
import {
  GIT_EXECUTABLE,
  GIT_STATUS_ARGUMENTS,
  GIT_WORKTREE_LIST_ARGUMENTS,
  bindInventoryItem,
  parseStatus,
  parseWorktreeList,
  type LocalGitInventory,
  type LocalGitWorktreeInventoryItem,
} from './inventory.js'
import {
  parseVersionProbe,
  verifyAdapterExecutableIdentity,
  verifyAdapterRawVersionEvidence,
} from './probe.js'
import type { AdapterCapability, SuccessfulProbeResult } from './types.js'

export type { AdapterCapability, AdapterContractVersion } from './types.js'

const MAX_CONFIGURATION_BYTES = 64 * 1024
const MAX_EXECUTABLE_BYTES = 512 * 1024 * 1024
const MAX_PROBE_STREAM_BYTES = 200
const MAX_COMMAND_STREAM_BYTES = 64 * 1024
const MAX_COMMAND_TEXT_BYTES = 64 * 1024
const MAX_GIT_STREAM_BYTES = 256 * 1024
const MAX_GIT_CONTROL_FILE_BYTES = 8 * 1024
const PROBE_TIMEOUT_MS = 5_000
const COMMAND_TIMEOUT_MS = 30 * 60_000
const GIT_COMMAND_TIMEOUT_MS = 10_000
const LOCAL_HOST_CONFIGURATION_PATH = '/etc/sara/dev-control/host.json'
const REVIEWED_ENVIRONMENT_KEYS = new Set(['LANG', 'LC_ALL', 'NO_COLOR', 'TERM', 'TMPDIR'])

interface LocalHostConfiguration {
  readonly roots: readonly { readonly key: string; readonly path: string }[]
  readonly registeredSecrets: readonly string[]
}

interface ProtectedLocalHostConfiguration {
  readonly configuration: LocalHostConfiguration
  readonly path: string
  readonly identity: StableFileMetadata
  readonly protectedDirectories: readonly ProtectedDirectoryIdentity[]
}

interface BoundedProcessOutput {
  readonly exitCode: number
  readonly stdout: Uint8Array
  readonly stderr: Uint8Array
}

interface CanonicalRoot {
  readonly sourcePath: string
  readonly canonicalPath: string
  readonly protectedDirectories: readonly ProtectedDirectoryIdentity[]
}

interface ApprovedProjectRoot {
  readonly path: string
  recheck(): Promise<void>
}

interface ApprovedGitWorktree extends ApprovedProjectRoot {
  readonly identity: GitWorktreeIdentity
}

interface HostExecutionState {
  readonly roots: ProjectRootPolicy
  readonly environment: Readonly<Record<string, string>>
  readonly redactor: OutputRedactor
  readonly probeEpochs: Map<EngineKind, bigint>
  readonly verified: Map<EngineKind, VerifiedExecutableProbe>
}

interface StableFileMetadata {
  readonly dev: bigint
  readonly ino: bigint
  readonly mode: bigint
  readonly uid: bigint
  readonly nlink: bigint
  readonly size: bigint
  readonly mtimeNs: bigint
  readonly ctimeNs: bigint
}

interface ProtectedDirectoryIdentity {
  readonly path: string
  readonly dev: bigint
  readonly ino: bigint
  readonly mode: bigint
  readonly uid: bigint
}

interface StableDirectoryIdentity {
  readonly path: string
  readonly dev: bigint
  readonly ino: bigint
  readonly mode: bigint
  readonly uid: bigint
  readonly nlink: bigint
  readonly protectedDirectories: readonly ProtectedDirectoryIdentity[]
}

interface StableGitControlFileIdentity extends StableFileMetadata {
  readonly path: string
  readonly sha256: string
}

interface GitWorktreeIdentity {
  readonly path: string
  readonly directory: StableDirectoryIdentity
  readonly gitEntryKind: 'directory' | 'file'
  readonly gitPointer: StableGitControlFileIdentity | null
  readonly gitDir: StableDirectoryIdentity
  readonly commonDirPointer: StableGitControlFileIdentity | null
  readonly commonDir: StableDirectoryIdentity
}

interface TrustedExecutableIdentity extends StableFileMetadata {
  readonly path: string
  readonly sha256: string
  readonly protectedDirectories: readonly ProtectedDirectoryIdentity[]
}

interface VerifiedExecutableProbe {
  readonly probe: SuccessfulProbeResult
  readonly executable: TrustedExecutableIdentity
  readonly epoch: bigint
}

declare const localHostExecutionAuthorityBrand: unique symbol

/**
 * Opaque capability minted only after a protected local configuration is read and canonicalized.
 * The unexported symbol prevents structural construction in TypeScript; runtime operations also
 * require membership in the module-private WeakMap.
 */
export interface LocalHostExecutionAuthority {
  readonly [localHostExecutionAuthorityBrand]: true
}

export interface LocalHostProbeResult {
  readonly contractVersion: 1
  readonly engine: EngineKind
  readonly version: string
  readonly capabilities: readonly AdapterCapability[]
}

export interface LocalHostExecutionResult {
  readonly exitCode: number
  readonly stdout: string
  readonly stderr: string
}

export interface LocalHostExecutionOptions {
  readonly signal: AbortSignal
}

export type { LocalGitInventory, LocalGitWorktreeInventoryItem } from './inventory.js'

class LocalHostConfigurationError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'LocalHostConfigurationError'
  }
}

class ProjectRootError extends Error {
  constructor(readonly code: 'INVALID_PATH' | 'UNKNOWN_ROOT' | 'ROOT_ESCAPE') {
    super(code)
    this.name = 'ProjectRootError'
  }
}

const authorityStates = new WeakMap<object, HostExecutionState>()

const probes = Object.freeze({
  claude_code: { executable: CLAUDE_CODE_EXECUTABLE, args: Object.freeze(['--version']) },
  codex: { executable: CODEX_EXECUTABLE, args: Object.freeze(['--version']) },
})

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const hasExactKeys = (value: Record<string, unknown>, expected: readonly string[]): boolean => {
  const actual = Object.keys(value).sort()
  return actual.length === expected.length && actual.every((key, index) => key === expected[index])
}

const exactDataRecord = (
  value: unknown,
  expected: readonly string[],
  label: string
): Readonly<Record<string, unknown>> => {
  if (!isRecord(value)) throw new Error(`${label} is invalid`)
  let prototype: object | null
  try {
    prototype = Object.getPrototypeOf(value)
  } catch {
    throw new Error(`${label} is invalid`)
  }
  if (prototype !== Object.prototype && prototype !== null) throw new Error(`${label} is invalid`)
  let keys: readonly PropertyKey[]
  try {
    keys = Reflect.ownKeys(value)
  } catch {
    throw new Error(`${label} is invalid`)
  }
  const sortedExpected = [...expected].sort()
  if (
    keys.some((key) => typeof key !== 'string') ||
    keys.length !== expected.length ||
    [...keys].sort().some((key, index) => key !== sortedExpected[index])
  ) {
    throw new Error(`${label} is invalid`)
  }
  const copy: Record<string, unknown> = Object.create(null) as Record<string, unknown>
  for (const key of expected) {
    let descriptor: PropertyDescriptor | undefined
    try {
      descriptor = Object.getOwnPropertyDescriptor(value, key)
    } catch {
      throw new Error(`${label} is invalid`)
    }
    if (descriptor === undefined || !('value' in descriptor) || !descriptor.enumerable) {
      throw new Error(`${label} is invalid`)
    }
    copy[key] = descriptor.value
  }
  return Object.freeze(copy)
}

const boundedCommandText = (value: unknown, label: string): string => {
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    Buffer.byteLength(value, 'utf8') > MAX_COMMAND_TEXT_BYTES ||
    value.includes('\0')
  ) {
    throw new Error(`${label} is invalid`)
  }
  return value
}

const validatedEngine = (value: unknown): EngineKind => {
  if (value !== 'claude_code' && value !== 'codex') throw new Error('Engine is unsupported')
  return value
}

const validatedCommandInput = (
  value: unknown
): { readonly command: BridgeCommand; readonly rootKey: string } => {
  const input = exactDataRecord(value, ['command', 'rootKey'], 'Adapter command input')
  const rootKey = boundedCommandText(input.rootKey, 'Root key')
  if (!/^[a-z][a-z0-9_-]{0,63}$/u.test(rootKey)) throw new Error('Root key is invalid')
  let commandType: unknown
  if (isRecord(input.command)) {
    try {
      const descriptor = Object.getOwnPropertyDescriptor(input.command, 'type')
      if (descriptor !== undefined && 'value' in descriptor && descriptor.enumerable) {
        commandType = descriptor.value
      }
    } catch {
      throw new Error('Adapter command is invalid')
    }
  }
  const commandBase = exactDataRecord(
    input.command,
    commandType === 'adapter.probe'
      ? ['engine', 'type']
      : commandType === 'session.start'
        ? ['engine', 'objective', 'type', 'workingDirectory']
        : commandType === 'session.message'
          ? ['engine', 'message', 'sessionId', 'type']
          : [],
    'Adapter command'
  )
  const engine = validatedEngine(commandBase.engine)
  if (commandBase.type === 'adapter.probe') {
    return Object.freeze({ command: Object.freeze({ type: 'adapter.probe', engine }), rootKey })
  }
  if (commandBase.type === 'session.start') {
    const objective = boundedCommandText(commandBase.objective, 'Objective')
    const workingDirectory = boundedCommandText(commandBase.workingDirectory, 'Working directory')
    return Object.freeze({
      command: Object.freeze({ type: 'session.start', engine, objective, workingDirectory }),
      rootKey,
    })
  }
  if (commandBase.type === 'session.message') {
    const sessionId = boundedCommandText(commandBase.sessionId, 'Session identifier')
    const message = boundedCommandText(commandBase.message, 'Session message')
    return Object.freeze({
      command: Object.freeze({ type: 'session.message', engine, sessionId, message }),
      rootKey,
    })
  }
  throw new Error('Adapter command is invalid')
}

const currentUid = (): bigint => {
  if (typeof process.getuid !== 'function') {
    throw new LocalHostConfigurationError('Host filesystem ownership is not supported')
  }
  return BigInt(process.getuid())
}

const stableFileMetadata = (details: BigIntStats): StableFileMetadata => ({
  dev: details.dev,
  ino: details.ino,
  mode: details.mode,
  uid: details.uid,
  nlink: details.nlink,
  size: details.size,
  mtimeNs: details.mtimeNs,
  ctimeNs: details.ctimeNs,
})

const sameStableFileMetadata = (left: StableFileMetadata, right: StableFileMetadata): boolean =>
  left.dev === right.dev &&
  left.ino === right.ino &&
  left.mode === right.mode &&
  left.uid === right.uid &&
  left.nlink === right.nlink &&
  left.size === right.size &&
  left.mtimeNs === right.mtimeNs &&
  left.ctimeNs === right.ctimeNs

const ancestorPaths = (path: string): readonly string[] => {
  const paths: string[] = []
  let current = resolve(path)
  while (true) {
    paths.push(current)
    const parent = dirname(current)
    if (parent === current) break
    current = parent
  }
  return paths
}

const snapshotProtectedDirectories = async (
  path: string,
  trustedUids: ReadonlySet<bigint>
): Promise<readonly ProtectedDirectoryIdentity[]> => {
  const identities: ProtectedDirectoryIdentity[] = []
  for (const directory of ancestorPaths(path)) {
    const details = await lstat(directory, { bigint: true })
    if (!details.isDirectory() || !trustedUids.has(details.uid) || (details.mode & 0o022n) !== 0n) {
      throw new ProjectRootError('INVALID_PATH')
    }
    identities.push(
      Object.freeze({
        path: directory,
        dev: details.dev,
        ino: details.ino,
        mode: details.mode,
        uid: details.uid,
      })
    )
  }
  return Object.freeze(identities)
}

const recheckProtectedDirectories = async (
  expected: readonly ProtectedDirectoryIdentity[]
): Promise<void> => {
  for (const identity of expected) {
    const current = await lstat(identity.path, { bigint: true })
    if (
      !current.isDirectory() ||
      current.dev !== identity.dev ||
      current.ino !== identity.ino ||
      current.mode !== identity.mode ||
      current.uid !== identity.uid ||
      (current.mode & 0o022n) !== 0n
    ) {
      throw new ProjectRootError('ROOT_ESCAPE')
    }
  }
}

const digestHandle = async (handle: FileHandle, size: bigint): Promise<string> => {
  const hash = createHash('sha256')
  const buffer = Buffer.allocUnsafe(64 * 1024)
  let position = 0
  const total = Number(size)
  while (position < total) {
    const length = Math.min(buffer.byteLength, total - position)
    const { bytesRead } = await handle.read(buffer, 0, length, position)
    if (bytesRead === 0) throw new Error('Trusted executable changed while it was read')
    hash.update(buffer.subarray(0, bytesRead))
    position += bytesRead
  }
  return hash.digest('hex')
}

const validateTrustedExecutableMetadata = (details: BigIntStats): void => {
  if (
    !details.isFile() ||
    details.uid !== 0n ||
    details.nlink !== 1n ||
    (details.mode & 0o022n) !== 0n ||
    (details.mode & 0o111n) === 0n ||
    details.size < 1n ||
    details.size > BigInt(MAX_EXECUTABLE_BYTES)
  ) {
    throw new Error('Reviewed executable filesystem protection is invalid')
  }
}

const inspectTrustedExecutable = async (path: string): Promise<TrustedExecutableIdentity> => {
  if (!isAbsolute(path) || path.includes('\0')) {
    throw new Error('Reviewed executable path is invalid')
  }
  const protectedDirectories = await snapshotProtectedDirectories(dirname(path), new Set([0n]))
  let handle: FileHandle
  try {
    handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW)
  } catch {
    throw new Error('Reviewed executable cannot be opened securely')
  }
  try {
    const before = await handle.stat({ bigint: true })
    validateTrustedExecutableMetadata(before)
    const sha256 = await digestHandle(handle, before.size)
    const after = await handle.stat({ bigint: true })
    validateTrustedExecutableMetadata(after)
    const beforeMetadata = stableFileMetadata(before)
    const afterMetadata = stableFileMetadata(after)
    if (!sameStableFileMetadata(beforeMetadata, afterMetadata)) {
      throw new Error('Reviewed executable changed while it was read')
    }
    const pathDetails = await lstat(path, { bigint: true })
    validateTrustedExecutableMetadata(pathDetails)
    if (!sameStableFileMetadata(afterMetadata, stableFileMetadata(pathDetails))) {
      throw new Error('Reviewed executable path changed while it was read')
    }
    await recheckProtectedDirectories(protectedDirectories)
    return Object.freeze({
      path,
      sha256,
      protectedDirectories,
      ...afterMetadata,
    })
  } finally {
    await handle.close()
  }
}

const recheckTrustedExecutable = async (expected: TrustedExecutableIdentity): Promise<void> => {
  const current = await inspectTrustedExecutable(expected.path)
  if (
    current.sha256 !== expected.sha256 ||
    !sameStableFileMetadata(current, expected) ||
    current.protectedDirectories.length !== expected.protectedDirectories.length ||
    current.protectedDirectories.some((identity, index) => {
      const prior = expected.protectedDirectories[index]
      return (
        prior === undefined ||
        identity.path !== prior.path ||
        identity.dev !== prior.dev ||
        identity.ino !== prior.ino ||
        identity.mode !== prior.mode ||
        identity.uid !== prior.uid
      )
    })
  ) {
    throw new Error('Reviewed executable identity changed after probe')
  }
}

const sameProtectedDirectories = (
  left: readonly ProtectedDirectoryIdentity[],
  right: readonly ProtectedDirectoryIdentity[]
): boolean =>
  left.length === right.length &&
  left.every((identity, index) => {
    const candidate = right[index]
    return (
      candidate !== undefined &&
      identity.path === candidate.path &&
      identity.dev === candidate.dev &&
      identity.ino === candidate.ino &&
      identity.mode === candidate.mode &&
      identity.uid === candidate.uid
    )
  })

const inspectStableDirectory = async (
  canonicalPath: string,
  label: string
): Promise<StableDirectoryIdentity> => {
  const trustedUids = new Set([0n, currentUid()])
  const protectedDirectories = await snapshotProtectedDirectories(canonicalPath, trustedUids)
  const details = await lstat(canonicalPath, { bigint: true })
  const first = protectedDirectories[0]
  if (
    first === undefined ||
    !details.isDirectory() ||
    !trustedUids.has(details.uid) ||
    (details.mode & 0o022n) !== 0n ||
    details.nlink < 1n ||
    details.dev !== first.dev ||
    details.ino !== first.ino ||
    details.mode !== first.mode ||
    details.uid !== first.uid
  ) {
    throw new Error(`Git ${label} filesystem protection is invalid`)
  }
  return Object.freeze({
    path: canonicalPath,
    dev: details.dev,
    ino: details.ino,
    mode: details.mode,
    uid: details.uid,
    nlink: details.nlink,
    protectedDirectories,
  })
}

const sameStableDirectory = (
  left: StableDirectoryIdentity,
  right: StableDirectoryIdentity
): boolean =>
  left.path === right.path &&
  left.dev === right.dev &&
  left.ino === right.ino &&
  left.mode === right.mode &&
  left.uid === right.uid &&
  left.nlink === right.nlink &&
  sameProtectedDirectories(left.protectedDirectories, right.protectedDirectories)

const inspectStableGitControlFile = async (
  path: string,
  label: string
): Promise<{ readonly identity: StableGitControlFileIdentity; readonly text: string }> => {
  let handle: FileHandle
  try {
    handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW)
  } catch {
    throw new Error(`Git ${label} cannot be opened securely`)
  }
  try {
    const before = await handle.stat({ bigint: true })
    if (
      !before.isFile() ||
      !new Set([0n, currentUid()]).has(before.uid) ||
      before.nlink !== 1n ||
      (before.mode & 0o022n) !== 0n ||
      before.size < 1n ||
      before.size > BigInt(MAX_GIT_CONTROL_FILE_BYTES)
    ) {
      throw new Error(`Git ${label} filesystem protection is invalid`)
    }
    const buffer = Buffer.alloc(Number(before.size))
    let position = 0
    while (position < buffer.byteLength) {
      const { bytesRead } = await handle.read(
        buffer,
        position,
        buffer.byteLength - position,
        position
      )
      if (bytesRead === 0) throw new Error(`Git ${label} changed while it was read`)
      position += bytesRead
    }
    const after = await handle.stat({ bigint: true })
    const pathDetails = await lstat(path, { bigint: true })
    if (
      !sameStableFileMetadata(stableFileMetadata(before), stableFileMetadata(after)) ||
      !sameStableFileMetadata(stableFileMetadata(after), stableFileMetadata(pathDetails))
    ) {
      throw new Error(`Git ${label} changed while it was read`)
    }
    let text: string
    try {
      text = new TextDecoder('utf-8', { fatal: true }).decode(buffer)
    } catch {
      throw new Error(`Git ${label} is not valid UTF-8`)
    }
    return Object.freeze({
      identity: Object.freeze({
        path,
        sha256: createHash('sha256').update(buffer).digest('hex'),
        ...stableFileMetadata(after),
      }),
      text,
    })
  } finally {
    await handle.close()
  }
}

const filesystemErrorCode = (error: unknown): string | undefined =>
  typeof error === 'object' && error !== null && 'code' in error && typeof error.code === 'string'
    ? error.code
    : undefined

const inspectOptionalGitControlFile = async (
  path: string,
  label: string
): Promise<{ readonly identity: StableGitControlFileIdentity; readonly text: string } | null> => {
  try {
    await lstat(path, { bigint: true })
  } catch (error) {
    if (filesystemErrorCode(error) === 'ENOENT') return null
    throw error
  }
  return inspectStableGitControlFile(path, label)
}

const parseGitControlPath = (text: string, prefix: string, label: string): string => {
  if (!text.endsWith('\n') || text.endsWith('\n\n') || text.includes('\r')) {
    throw new Error(`Git ${label} is malformed`)
  }
  const value = text.slice(prefix.length, -1)
  if (
    !text.startsWith(prefix) ||
    value.length === 0 ||
    value.includes('\0') ||
    value.includes('\n') ||
    Buffer.byteLength(value, 'utf8') > 4 * 1024
  ) {
    throw new Error(`Git ${label} is malformed`)
  }
  return value
}

const inspectGitWorktreeIdentity = async (path: string): Promise<GitWorktreeIdentity> => {
  const directory = await inspectStableDirectory(path, 'worktree')
  const gitEntryPath = resolve(path, '.git')
  const gitEntryDetails = await lstat(gitEntryPath, { bigint: true })
  let gitEntryKind: 'directory' | 'file'
  let gitPointer: StableGitControlFileIdentity | null
  let gitDirSource: string
  if (gitEntryDetails.isDirectory()) {
    gitEntryKind = 'directory'
    gitPointer = null
    gitDirSource = gitEntryPath
  } else if (gitEntryDetails.isFile()) {
    gitEntryKind = 'file'
    const pointer = await inspectStableGitControlFile(gitEntryPath, 'gitdir pointer')
    gitPointer = pointer.identity
    gitDirSource = resolve(
      dirname(gitEntryPath),
      parseGitControlPath(pointer.text, 'gitdir: ', 'gitdir pointer')
    )
  } else {
    throw new Error('Git worktree control entry is invalid')
  }

  const gitDirPath = await realpath(gitDirSource)
  const gitDir = await inspectStableDirectory(gitDirPath, 'directory')
  const commonDirFile = await inspectOptionalGitControlFile(
    resolve(gitDirPath, 'commondir'),
    'common-dir pointer'
  )
  const commonDirPath =
    commonDirFile === null
      ? gitDirPath
      : await realpath(
          resolve(gitDirPath, parseGitControlPath(commonDirFile.text, '', 'common-dir pointer'))
        )
  const commonDir =
    commonDirPath === gitDirPath
      ? gitDir
      : await inspectStableDirectory(commonDirPath, 'common dir')

  return Object.freeze({
    path,
    directory,
    gitEntryKind,
    gitPointer,
    gitDir,
    commonDirPointer: commonDirFile?.identity ?? null,
    commonDir,
  })
}

const sameStableGitControlFile = (
  left: StableGitControlFileIdentity | null,
  right: StableGitControlFileIdentity | null
): boolean =>
  left === null || right === null
    ? left === right
    : left.path === right.path &&
      left.sha256 === right.sha256 &&
      sameStableFileMetadata(left, right)

const sameGitWorktreeIdentity = (left: GitWorktreeIdentity, right: GitWorktreeIdentity): boolean =>
  left.path === right.path &&
  sameStableDirectory(left.directory, right.directory) &&
  left.gitEntryKind === right.gitEntryKind &&
  sameStableGitControlFile(left.gitPointer, right.gitPointer) &&
  sameStableDirectory(left.gitDir, right.gitDir) &&
  sameStableGitControlFile(left.commonDirPointer, right.commonDirPointer) &&
  sameStableDirectory(left.commonDir, right.commonDir)

const approveGitWorktree = async (
  approvedPath: ApprovedProjectRoot
): Promise<ApprovedGitWorktree> => {
  await approvedPath.recheck()
  const identity = await inspectGitWorktreeIdentity(approvedPath.path)
  await approvedPath.recheck()
  return Object.freeze({
    path: approvedPath.path,
    identity,
    recheck: async () => {
      await approvedPath.recheck()
      const current = await inspectGitWorktreeIdentity(approvedPath.path)
      if (!sameGitWorktreeIdentity(identity, current)) {
        throw new Error('Git worktree filesystem identity changed during inventory')
      }
      await approvedPath.recheck()
    },
  })
}

const parseConfiguration = (value: unknown): LocalHostConfiguration => {
  if (
    !isRecord(value) ||
    !hasExactKeys(value, ['registered_secrets', 'roots', 'schema_version']) ||
    value.schema_version !== 1 ||
    !Array.isArray(value.roots) ||
    value.roots.length === 0 ||
    value.roots.length > 64 ||
    !Array.isArray(value.registered_secrets) ||
    value.registered_secrets.length > 256
  ) {
    throw new LocalHostConfigurationError('Local host configuration is invalid')
  }

  const keys = new Set<string>()
  const roots = value.roots.map((candidate) => {
    if (
      !isRecord(candidate) ||
      !hasExactKeys(candidate, ['key', 'path']) ||
      typeof candidate.key !== 'string' ||
      !/^[a-z][a-z0-9_-]{0,63}$/u.test(candidate.key) ||
      keys.has(candidate.key) ||
      typeof candidate.path !== 'string' ||
      candidate.path.includes('\0') ||
      !isAbsolute(candidate.path)
    ) {
      throw new LocalHostConfigurationError('Configured project root is invalid')
    }
    keys.add(candidate.key)
    return Object.freeze({ key: candidate.key, path: candidate.path })
  })

  const registeredSecrets = value.registered_secrets.map((candidate) => {
    if (
      typeof candidate !== 'string' ||
      candidate.length < 8 ||
      Buffer.byteLength(candidate) > 16 * 1024 ||
      candidate.includes('\0')
    ) {
      throw new LocalHostConfigurationError('Registered secret is invalid')
    }
    return candidate
  })

  return Object.freeze({
    roots: Object.freeze(roots),
    registeredSecrets: Object.freeze(registeredSecrets),
  })
}

const readProtectedConfiguration = async (configurationPath: string) => {
  if (
    !isAbsolute(configurationPath) ||
    configurationPath.includes('\0') ||
    typeof process.getuid !== 'function'
  ) {
    throw new LocalHostConfigurationError('Configuration path is not supported')
  }

  let protectedDirectories: readonly ProtectedDirectoryIdentity[]
  try {
    protectedDirectories = await snapshotProtectedDirectories(
      dirname(configurationPath),
      new Set([0n])
    )
  } catch {
    throw new LocalHostConfigurationError('Configuration ancestry protection is invalid')
  }

  let handle
  try {
    handle = await open(configurationPath, constants.O_RDONLY | constants.O_NOFOLLOW)
  } catch {
    throw new LocalHostConfigurationError('Configuration file cannot be opened securely')
  }

  try {
    const before = await handle.stat({ bigint: true })
    if (
      !before.isFile() ||
      before.uid !== currentUid() ||
      before.nlink !== 1n ||
      (before.mode & 0o077n) !== 0n ||
      before.size > BigInt(MAX_CONFIGURATION_BYTES)
    ) {
      throw new LocalHostConfigurationError('Configuration file protection is invalid')
    }

    const bounded = Buffer.alloc(MAX_CONFIGURATION_BYTES + 1)
    const { bytesRead } = await handle.read(bounded, 0, bounded.byteLength, 0)
    const after = await handle.stat({ bigint: true })
    if (
      bytesRead > MAX_CONFIGURATION_BYTES ||
      BigInt(bytesRead) !== before.size ||
      after.uid !== currentUid() ||
      after.nlink !== 1n ||
      (after.mode & 0o077n) !== 0n ||
      !sameStableFileMetadata(stableFileMetadata(before), stableFileMetadata(after))
    ) {
      throw new LocalHostConfigurationError('Configuration file changed while it was read')
    }

    let text: string
    try {
      text = new TextDecoder('utf-8', { fatal: true }).decode(bounded.subarray(0, bytesRead))
    } catch {
      throw new LocalHostConfigurationError('Configuration file is not valid UTF-8')
    }

    let configuration: LocalHostConfiguration
    try {
      configuration = parseConfiguration(JSON.parse(text) as unknown)
    } catch (error) {
      if (error instanceof LocalHostConfigurationError) throw error
      throw new LocalHostConfigurationError('Configuration file is not valid JSON')
    }

    const pathDetails = await lstat(configurationPath, { bigint: true })
    if (
      !pathDetails.isFile() ||
      !sameStableFileMetadata(stableFileMetadata(after), stableFileMetadata(pathDetails))
    ) {
      throw new LocalHostConfigurationError('Configuration file path changed while it was read')
    }
    try {
      await recheckProtectedDirectories(protectedDirectories)
    } catch {
      throw new LocalHostConfigurationError('Configuration ancestry changed while it was read')
    }
    return Object.freeze({
      configuration,
      path: configurationPath,
      identity: stableFileMetadata(after),
      protectedDirectories,
    })
  } finally {
    await handle.close()
  }
}

const recheckProtectedConfiguration = async (
  expected: ProtectedLocalHostConfiguration
): Promise<void> => {
  try {
    await recheckProtectedDirectories(expected.protectedDirectories)
    const current = await lstat(expected.path, { bigint: true })
    if (
      !current.isFile() ||
      !sameStableFileMetadata(stableFileMetadata(current), expected.identity)
    ) {
      throw new Error('identity changed')
    }
  } catch {
    throw new LocalHostConfigurationError('Configuration authority provenance changed')
  }
}

const contained = (root: string, candidate: string): boolean => {
  const child = relative(root, candidate)
  return child === '' || (!child.startsWith('..') && !isAbsolute(child))
}

class ProjectRootPolicy {
  private constructor(private readonly roots: ReadonlyMap<string, CanonicalRoot>) {}

  static async fromProtectedConfiguration(
    configured: readonly { readonly key: string; readonly path: string }[]
  ) {
    const roots = new Map<string, CanonicalRoot>()
    for (const root of configured) {
      const canonicalPath = await realpath(root.path)
      if (!isAbsolute(canonicalPath) || canonicalPath !== resolve(root.path)) {
        throw new ProjectRootError('INVALID_PATH')
      }
      const protectedDirectories = await snapshotProtectedDirectories(
        canonicalPath,
        new Set([0n, currentUid()])
      )
      roots.set(
        root.key,
        Object.freeze({ sourcePath: root.path, canonicalPath, protectedDirectories })
      )
    }
    return new ProjectRootPolicy(roots)
  }

  async resolveExisting(rootKey: string, relativePath: string): Promise<ApprovedProjectRoot> {
    if (relativePath.includes('\0') || isAbsolute(relativePath)) {
      throw new ProjectRootError('INVALID_PATH')
    }
    const root = this.roots.get(rootKey)
    if (!root) throw new ProjectRootError('UNKNOWN_ROOT')
    const lexical = resolve(root.sourcePath, relativePath)
    if (!contained(root.sourcePath, lexical)) throw new ProjectRootError('ROOT_ESCAPE')
    const canonical = await realpath(lexical)
    if (!contained(root.canonicalPath, canonical)) throw new ProjectRootError('ROOT_ESCAPE')
    return Object.freeze({
      path: canonical,
      recheck: async () => {
        await recheckProtectedDirectories(root.protectedDirectories)
        const current = await realpath(lexical)
        if (current !== canonical || !contained(root.canonicalPath, current)) {
          throw new ProjectRootError('ROOT_ESCAPE')
        }
      },
    })
  }

  async resolveReportedAbsolute(reportedPath: string): Promise<ApprovedProjectRoot> {
    if (!isAbsolute(reportedPath) || reportedPath.includes('\0')) {
      throw new ProjectRootError('INVALID_PATH')
    }
    const canonical = await realpath(reportedPath)
    const root = [...this.roots.values()].find(({ canonicalPath }) =>
      contained(canonicalPath, canonical)
    )
    if (root === undefined || canonical !== reportedPath) throw new ProjectRootError('ROOT_ESCAPE')
    return Object.freeze({
      path: canonical,
      recheck: async () => {
        await recheckProtectedDirectories(root.protectedDirectories)
        if ((await realpath(reportedPath)) !== canonical) throw new ProjectRootError('ROOT_ESCAPE')
      },
    })
  }
}

const buildReviewedEnvironment = (): Readonly<Record<string, string>> => {
  const result: Record<string, string> = {}
  for (const key of [...REVIEWED_ENVIRONMENT_KEYS].sort()) {
    const value = process.env[key]
    if (value === undefined) continue
    if (value.includes('\0') || /[\r\n]/u.test(value)) {
      throw new LocalHostConfigurationError(
        `Allowlisted environment value contains a control delimiter: ${key}`
      )
    }
    result[key] = value
  }
  return Object.freeze(result)
}

const runReviewedProcess = async (
  _invocation: CommandInvocation,
  _maximumStreamBytes: number,
  _timeoutMs: number,
  recheckAuthority: () => Promise<void>,
  signal?: AbortSignal,
  confirmCurrentAuthority?: () => void
): Promise<BoundedProcessOutput> => {
  const isCanceled = () => signal?.aborted === true
  if (isCanceled()) throw new Error('Reviewed process was canceled')
  await recheckAuthority()
  confirmCurrentAuthority?.()
  if (isCanceled()) throw new Error('Reviewed process was canceled')
  throw new Error(
    'Reviewed process execution requires a deployment-owned kernel containment authority'
  )
}

// Git inventory is a read-only, fixed-command host inspection path rather than an engine adapter
// transport. It keeps DEV-405's bounded process runner while engine probe/command effects remain
// unavailable above until a deployment-owned kernel containment authority exists.
const runInventoryProcess = async (
  invocation: CommandInvocation,
  maximumStreamBytes: number,
  recheckAuthority: () => Promise<void>,
  timeoutMs?: number
): Promise<BoundedProcessOutput> => {
  await recheckAuthority()
  return new Promise((resolveProcess, rejectProcess) => {
    const child = spawn(invocation.executable, [...invocation.args], {
      cwd: invocation.cwd,
      env: { ...invocation.env },
      shell: false,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      ...(timeoutMs === undefined ? {} : { timeout: timeoutMs, killSignal: 'SIGKILL' as const }),
    })
    const stdout: Buffer[] = []
    const stderr: Buffer[] = []
    let stdoutBytes = 0
    let stderrBytes = 0
    let failure: Error | undefined

    const collect = (target: Buffer[], stream: 'stdout' | 'stderr', chunk: Buffer) => {
      const value = Buffer.from(chunk)
      if (stream === 'stdout') stdoutBytes += value.byteLength
      else stderrBytes += value.byteLength
      if (stdoutBytes > maximumStreamBytes || stderrBytes > maximumStreamBytes) {
        failure ??= new Error(`Process ${stream} exceeded its byte limit`)
        child.kill('SIGKILL')
        return
      }
      target.push(value)
    }

    child.stdout.on('data', (chunk: Buffer) => collect(stdout, 'stdout', chunk))
    child.stderr.on('data', (chunk: Buffer) => collect(stderr, 'stderr', chunk))
    child.once('error', (error) => rejectProcess(error))
    child.once('close', (exitCode, signal) => {
      if (failure) {
        rejectProcess(failure)
        return
      }
      if (exitCode === null) {
        rejectProcess(new Error(`Reviewed process terminated by signal: ${signal ?? 'unknown'}`))
        return
      }
      resolveProcess(
        Object.freeze({
          exitCode,
          stdout: Buffer.concat(stdout),
          stderr: Buffer.concat(stderr),
        })
      )
    })
  })
}

const decodeBoundedUtf8 = (value: Uint8Array, maximumBytes: number, label: string): string => {
  if (!(value instanceof Uint8Array) || value.byteLength > maximumBytes) {
    throw new Error(`${label} exceeded its byte limit`)
  }
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(value)
  } catch {
    throw new Error(`${label} is not valid UTF-8`)
  }
}

const validatedExecutionOptions = (
  value: LocalHostExecutionOptions | undefined
): LocalHostExecutionOptions | undefined => {
  if (value === undefined) return undefined
  const options = exactDataRecord(value, ['signal'], 'Adapter execution options')
  if (!(options.signal instanceof AbortSignal)) {
    throw new Error('Adapter cancellation signal is invalid')
  }
  return Object.freeze({ signal: options.signal })
}

const requireCurrentProbeEpoch = (
  state: HostExecutionState,
  engine: EngineKind,
  expectedEpoch: bigint
): void => {
  if (state.probeEpochs.get(engine) !== expectedEpoch) {
    throw new Error('Adapter probe was superseded by a newer attempt')
  }
}

const requireCurrentVerifiedProbe = (
  state: HostExecutionState,
  engine: EngineKind,
  expected: VerifiedExecutableProbe
): void => {
  if (state.probeEpochs.get(engine) !== expected.epoch || state.verified.get(engine) !== expected) {
    throw new Error('Trusted probe was revoked before execution')
  }
}

const requireAuthorityState = (authority: LocalHostExecutionAuthority): HostExecutionState => {
  if (typeof authority !== 'object' || authority === null) {
    throw new Error('Local host execution authority was not issued by this package')
  }
  const state = authorityStates.get(authority)
  if (!state) throw new Error('Local host execution authority was not issued by this package')
  return state
}

/**
 * Opens the package-owned local operator configuration and mints an opaque execution authority.
 * Raw configuration, roots, environment, filesystem, and process ports are deliberately not
 * accepted at this boundary.
 */
export async function openLocalHostExecutionAuthority(): Promise<LocalHostExecutionAuthority> {
  const protectedConfiguration = await readProtectedConfiguration(LOCAL_HOST_CONFIGURATION_PATH)
  await recheckProtectedConfiguration(protectedConfiguration)
  const roots = await ProjectRootPolicy.fromProtectedConfiguration(
    protectedConfiguration.configuration.roots
  )
  await recheckProtectedConfiguration(protectedConfiguration)
  const state: HostExecutionState = {
    roots,
    environment: buildReviewedEnvironment(),
    redactor: new OutputRedactor(protectedConfiguration.configuration.registeredSecrets),
    probeEpochs: new Map<EngineKind, bigint>(),
    verified: new Map<EngineKind, VerifiedExecutableProbe>(),
  }
  const authority = Object.freeze(Object.create(null)) as LocalHostExecutionAuthority
  authorityStates.set(authority, state)
  return authority
}

export async function probeLocalHostAdapter(
  authority: LocalHostExecutionAuthority,
  engine: EngineKind
): Promise<LocalHostProbeResult> {
  const state = requireAuthorityState(authority)
  engine = validatedEngine(engine)
  const probeEpoch = (state.probeEpochs.get(engine) ?? 0n) + 1n
  state.probeEpochs.set(engine, probeEpoch)
  state.verified.delete(engine)
  const reviewed = probes[engine]
  const executable = await inspectTrustedExecutable(reviewed.executable)
  requireCurrentProbeEpoch(state, engine, probeEpoch)
  verifyAdapterExecutableIdentity(engine, executable.sha256)
  const result = await runReviewedProcess(
    {
      executable: reviewed.executable,
      args: reviewed.args,
      cwd: '/',
      env: state.environment,
      shell: false,
    },
    MAX_PROBE_STREAM_BYTES,
    PROBE_TIMEOUT_MS,
    async () => {
      requireCurrentProbeEpoch(state, engine, probeEpoch)
      await recheckTrustedExecutable(executable)
      requireCurrentProbeEpoch(state, engine, probeEpoch)
    },
    undefined,
    () => requireCurrentProbeEpoch(state, engine, probeEpoch)
  )
  requireCurrentProbeEpoch(state, engine, probeEpoch)
  const versionStdout = decodeBoundedUtf8(result.stdout, MAX_PROBE_STREAM_BYTES, 'Probe stdout')
  const versionStderr = decodeBoundedUtf8(result.stderr, MAX_PROBE_STREAM_BYTES, 'Probe stderr')
  verifyAdapterRawVersionEvidence(engine, result.stdout, result.stderr)
  const parsed = parseVersionProbe(engine, {
    executable: reviewed.executable,
    exitCode: result.exitCode,
    stdout: versionStdout,
    stderr: versionStderr,
  })
  if (!parsed.supported) throw new Error(`Adapter probe rejected: ${parsed.reason}`)
  requireCurrentProbeEpoch(state, engine, probeEpoch)
  state.verified.set(engine, Object.freeze({ probe: parsed, executable, epoch: probeEpoch }))
  return Object.freeze({
    contractVersion: parsed.contractVersion,
    engine: parsed.engine,
    version: parsed.version,
    capabilities: parsed.capabilities,
  })
}

export async function executeLocalHostCommand(
  authority: LocalHostExecutionAuthority,
  input: { readonly command: BridgeCommand; readonly rootKey: string },
  options?: LocalHostExecutionOptions
): Promise<LocalHostExecutionResult> {
  const state = requireAuthorityState(authority)
  input = validatedCommandInput(input)
  options = validatedExecutionOptions(options)
  const verified = state.verified.get(input.command.engine)
  if (!verified) throw new Error('A trusted probe must complete before execution')
  requireCurrentVerifiedProbe(state, input.command.engine, verified)
  const probe = verified.probe
  const root = await state.roots.resolveExisting(input.rootKey, '.')
  requireCurrentVerifiedProbe(state, input.command.engine, verified)
  const capability =
    input.command.type === 'adapter.probe'
      ? 'probe'
      : input.command.type === 'session.start'
        ? 'headless_start'
        : 'session_message'
  if (!probe.capabilities.includes(capability)) {
    throw new Error('Verified adapter capability is required')
  }
  if (input.command.type === 'session.start' && input.command.workingDirectory !== root.path) {
    throw new Error('Command working directory does not match the configured root')
  }
  if (
    input.command.type === 'session.message' &&
    !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,299}$/u.test(input.command.sessionId)
  ) {
    throw new Error('Session identifier is invalid')
  }
  const args =
    input.command.engine === 'claude_code'
      ? claudeCodeArguments(input.command)
      : codexArguments(input.command)
  const invocation: CommandInvocation = Object.freeze({
    executable: probe.executable,
    args,
    cwd: root.path,
    env: state.environment,
    shell: false,
  })
  const result = await runReviewedProcess(
    invocation,
    MAX_COMMAND_STREAM_BYTES,
    COMMAND_TIMEOUT_MS,
    async () => {
      requireCurrentVerifiedProbe(state, input.command.engine, verified)
      await recheckTrustedExecutable(verified.executable)
      requireCurrentVerifiedProbe(state, input.command.engine, verified)
      await root.recheck()
      requireCurrentVerifiedProbe(state, input.command.engine, verified)
    },
    options?.signal,
    () => requireCurrentVerifiedProbe(state, input.command.engine, verified)
  )
  const stdout = decodeBoundedUtf8(result.stdout, MAX_COMMAND_STREAM_BYTES, 'Command stdout')
  const stderr = decodeBoundedUtf8(result.stderr, MAX_COMMAND_STREAM_BYTES, 'Command stderr')
  requireCurrentVerifiedProbe(state, input.command.engine, verified)
  return Object.freeze({
    exitCode: result.exitCode,
    stdout: state.redactor.text(stdout, MAX_COMMAND_STREAM_BYTES),
    stderr: state.redactor.text(stderr, MAX_COMMAND_STREAM_BYTES),
  })
}
/**
 * Inventories only the repository selected by a protected configuration root. Git, cwd, and every
 * discovered worktree path remain package-owned; callers cannot supply an executable or path.
 */
export async function inventoryLocalGitWorktrees(
  authority: LocalHostExecutionAuthority,
  rootKey: string
): Promise<LocalGitInventory> {
  const state = requireAuthorityState(authority)
  if (typeof rootKey !== 'string' || !/^[a-z][a-z0-9_-]{0,63}$/u.test(rootKey)) {
    throw new Error('Root key is invalid')
  }
  const root = await state.roots.resolveExisting(rootKey, '.')
  const rootWorktree = await approveGitWorktree(root)
  const executable = await inspectTrustedExecutable(GIT_EXECUTABLE)
  const runGit = async (
    cwd: string,
    args: readonly string[],
    approvedWorktree: ApprovedGitWorktree
  ): Promise<string> => {
    const result = await runInventoryProcess(
      Object.freeze({
        executable: GIT_EXECUTABLE,
        args,
        cwd,
        env: state.environment,
        shell: false,
      }),
      MAX_GIT_STREAM_BYTES,
      async () => {
        await recheckTrustedExecutable(executable)
        await root.recheck()
        await approvedWorktree.recheck()
      },
      GIT_COMMAND_TIMEOUT_MS
    )
    const stdout = decodeBoundedUtf8(result.stdout, MAX_GIT_STREAM_BYTES, 'Git stdout')
    const stderr = decodeBoundedUtf8(result.stderr, MAX_GIT_STREAM_BYTES, 'Git stderr')
    if (result.exitCode !== 0 || stderr.length !== 0) {
      throw new Error('Git inventory command failed')
    }
    return stdout
  }

  const listedOutput = await runGit(root.path, GIT_WORKTREE_LIST_ARGUMENTS, rootWorktree)
  const listed = parseWorktreeList(listedOutput)
  const approvedWorktrees: ApprovedGitWorktree[] = []
  const items: LocalGitWorktreeInventoryItem[] = []
  const seenCanonicalPaths = new Set<string>()
  const seenGitDirectories = new Set<string>()
  for (const worktree of listed) {
    if (worktree.prunableReason !== null) {
      throw new Error('Git inventory contains a prunable worktree identity')
    }
    let approvedWorktree: ApprovedGitWorktree
    try {
      approvedWorktree =
        worktree.path === rootWorktree.path
          ? rootWorktree
          : await approveGitWorktree(await state.roots.resolveReportedAbsolute(worktree.path))
    } catch (error) {
      // Carry the cause. Without it this message hides which check actually fired --
      // a ProjectRootError code, a stable-directory rejection, a realpath mismatch --
      // and every diagnosis of a CI-only failure becomes guesswork at the cost of a
      // full validation run. The thrown message and type are unchanged.
      // `new Error(msg, { cause })` needs lib ES2022.Error; this package compiles against
      // the monorepo's ES2020 lib, and raising that for one diagnostic is not worth it.
      throw Object.assign(new Error('Git worktree escaped or duplicated its configured root'), {
        cause: error,
      })
    }
    const observedCanonicalPath = approvedWorktree.path
    if (
      seenCanonicalPaths.has(observedCanonicalPath) ||
      seenGitDirectories.has(approvedWorktree.identity.gitDir.path) ||
      !sameStableDirectory(approvedWorktree.identity.commonDir, rootWorktree.identity.commonDir)
    ) {
      throw new Error('Git worktree escaped or duplicated its configured root')
    }
    seenCanonicalPaths.add(observedCanonicalPath)
    seenGitDirectories.add(approvedWorktree.identity.gitDir.path)
    approvedWorktrees.push(approvedWorktree)
    const status = parseStatus(
      await runGit(observedCanonicalPath, GIT_STATUS_ARGUMENTS, approvedWorktree)
    )
    items.push(bindInventoryItem(worktree, status, observedCanonicalPath))
  }

  if (!seenCanonicalPaths.has(root.path)) {
    throw new Error('Git worktree metadata omitted its selected root')
  }
  if ((await runGit(root.path, GIT_WORKTREE_LIST_ARGUMENTS, rootWorktree)) !== listedOutput) {
    throw new Error('Git worktree metadata changed during inventory')
  }
  for (const approvedWorktree of approvedWorktrees) await approvedWorktree.recheck()
  await recheckTrustedExecutable(executable)
  await root.recheck()
  return Object.freeze({
    schemaVersion: 1,
    rootKey,
    canonicalRoot: root.path,
    worktrees: Object.freeze(
      items.sort((left, right) =>
        Buffer.compare(
          Buffer.from(left.canonicalPath, 'utf8'),
          Buffer.from(right.canonicalPath, 'utf8')
        )
      )
    ),
  })
}
