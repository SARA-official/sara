import { EventEmitter } from 'node:events'
import {
  chmodSync,
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve, sep } from 'node:path'
import { PassThrough } from 'node:stream'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('node:child_process', async () => {
  const actual = await vi.importActual<typeof import('node:child_process')>('node:child_process')
  const mockedSpawn = vi.fn()
  return { ...actual, default: { ...actual, spawn: mockedSpawn }, spawn: mockedSpawn }
})

type StatMutation = 'none' | 'wrong_uid' | 'permissive_mode' | 'metadata_after' | 'nlink_after'
type AncestorMutation =
  | 'none'
  | 'wrong_uid'
  | 'permissive_mode'
  | 'identity_after_read'
  | 'identity_before_mint'

const filesystemRedirect = vi.hoisted(() => ({
  configurationPath: '',
  configurationStatMutation: 'none' as StatMutation,
  configurationAncestorPaths: new Map<string, string>(),
  configurationAncestorMutations: new Map<string, AncestorMutation>(),
  configurationAncestorStatCalls: new Map<string, number>(),
  executablePaths: new Map<string, string>(),
  absentExecutablePaths: new Set<string>(),
  executableStatMutation: 'none' as StatMutation,
  realpathGates: new Map<string, Promise<void>>(),
  realpathWaitCounts: new Map<string, number>(),
  trustedWritableAncestors: new Set<string>(),
}))
vi.mock('node:fs/promises', async () => {
  const actual = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises')
  const cloneStats = <T extends object>(details: T, overrides: Record<string, bigint>): T =>
    Object.assign(Object.create(Object.getPrototypeOf(details)), details, overrides) as T
  // This suite runs as root on developer hosts and as an unprivileged user on GitHub-hosted
  // runners (the full validation reports /home/runner/work/SARA/SARA). The guards under test
  // require a deployment-owned, non-group-writable path, which a mkdtemp sandbox can never be
  // for a non-root user -- so the suite was asserting the CI filesystem's ownership instead of
  // the guard's logic. Normalise the sandbox to a deployment-owned identity. Mutations are
  // applied ON TOP of this base and are computed relatively (uid + 1n, mode | 0o022n), so
  // wrong_uid and permissive_mode still produce exactly the rejections they assert.
  // Ownership is incidental everywhere in the sandbox, so it is normalised throughout.
  // Permissions are NOT: inside the sandbox a mode is a deliberate test statement
  // (chmodSync(root, 0o777) asserting a rejection), while at or above tmpdir() it is
  // whatever the CI image happens to ship. Clear the write bits only for the latter.
  const deploymentOwner = <T extends object>(details: T): T => cloneStats(details, { uid: 0n })
  const deploymentOwnedAndTight = <T extends object>(details: T): T =>
    cloneStats(details, {
      uid: 0n,
      mode: (details as T & { readonly mode: bigint }).mode & ~0o022n,
    })
  const isAncestorOrSelf = (candidate: string, target: string): boolean =>
    target === candidate || target.startsWith(candidate.endsWith('/') ? candidate : `${candidate}/`)
  const sandboxRoot = tmpdir()
  const isAtOrAboveSandboxRoot = (path: string): boolean => isAncestorOrSelf(path, sandboxRoot)
  // The guards walk the ancestors of the LOGICAL executable path (/usr/local/bin/codex),
  // which physicalPath() does not redirect -- only the leaf is redirected -- so the real
  // image directories decide. Measured on the hosted runner: /usr/local/bin is mode 777,
  // world-writable, which is what makes snapshotProtectedDirectories throw INVALID_PATH.
  // /usr, /usr/local and / are root-owned 755 there, and the real /usr/bin/git satisfies
  // every condition -- production was never affected. These are fiction paths in this
  // suite anyway (the files live in the sandbox), so present them as deployment-owned.
  const isLogicalExecutableAncestor = (path: string): boolean =>
    [...filesystemRedirect.executablePaths.keys()].some(
      (executable) => path !== executable && isAncestorOrSelf(path, executable)
    )
  // Deliberately NOT normalising ownership for files inside the sandbox. Those guards
  // already tolerate new Set([0n, currentUid()]), so they pass under any runner without
  // help -- and normalising them breaks a cross-check: inspectStableGitControlFile
  // compares handle.stat() against lstat() of the same file (index.ts:583), and only the
  // lstat side goes through this mock's path-based branch. Forcing uid 0 there made the
  // two disagree and produced 'Git gitdir pointer changed while it was read'. Executables
  // are different: their guard demands uid 0 strictly, and BOTH sides are normalised for
  // them, so they stay consistent.
  const mutateStats = <T extends object>(details: T, mutation: StatMutation, call: number): T => {
    const bigintDetails = details as T & {
      readonly uid: bigint
      readonly mode: bigint
      readonly nlink: bigint
      readonly mtimeNs: bigint
    }
    if (mutation === 'wrong_uid') return cloneStats(details, { uid: bigintDetails.uid + 1n })
    if (mutation === 'permissive_mode') {
      return cloneStats(details, { mode: bigintDetails.mode | 0o022n })
    }
    if (mutation === 'metadata_after' && call >= 2) {
      return cloneStats(details, { mtimeNs: bigintDetails.mtimeNs + 1n })
    }
    if (mutation === 'nlink_after' && call >= 2) {
      return cloneStats(details, { nlink: bigintDetails.nlink + 1n })
    }
    return details
  }
  const wrapHandle = <T extends object>(
    handle: T,
    mutation: StatMutation,
    normalise = false
  ): T => {
    let statCalls = 0
    return new Proxy(handle, {
      get(target, property) {
        if (property === 'stat') {
          return async (options: unknown) => {
            const stat = Reflect.get(target, property, target) as (
              options: unknown
            ) => Promise<object>
            const base = await stat.call(target, options)
            return mutateStats(normalise ? deploymentOwner(base) : base, mutation, ++statCalls)
          }
        }
        const value = Reflect.get(target, property, target) as unknown
        return typeof value === 'function' ? value.bind(target) : value
      },
    })
  }
  const physicalPath = (path: string) =>
    filesystemRedirect.executablePaths.get(path) ??
    filesystemRedirect.configurationAncestorPaths.get(path) ??
    (path === '/etc/sara/dev-control/host.json' ? filesystemRedirect.configurationPath : path)
  return {
    ...actual,
    open: vi.fn(async (path: string, flags: number) => {
      if (filesystemRedirect.absentExecutablePaths.has(path)) {
        throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' })
      }
      const handle = await actual.open(physicalPath(path), flags)
      const isExecutable = filesystemRedirect.executablePaths.has(path)
      const mutation =
        path === '/etc/sara/dev-control/host.json'
          ? filesystemRedirect.configurationStatMutation
          : isExecutable
            ? filesystemRedirect.executableStatMutation
            : 'none'
      // The configuration file is deliberately NOT normalised: its guard asserts
      // uid === currentUid(), so forcing uid 0 would break it for a non-root run.
      return wrapHandle(handle, mutation, isExecutable)
    }),
    lstat: vi.fn(async (path: string, options: { readonly bigint?: boolean }) => {
      const details = await actual.lstat(physicalPath(path), options as { bigint: true })
      if (filesystemRedirect.configurationAncestorPaths.has(path)) {
        const call = (filesystemRedirect.configurationAncestorStatCalls.get(path) ?? 0) + 1
        filesystemRedirect.configurationAncestorStatCalls.set(path, call)
        const mutation = filesystemRedirect.configurationAncestorMutations.get(path) ?? 'none'
        if (mutation === 'wrong_uid') return cloneStats(details, { uid: 1n })
        if (mutation === 'permissive_mode') {
          return cloneStats(details, { uid: 0n, mode: details.mode | 0o022n })
        }
        if (
          (mutation === 'identity_after_read' && call >= 2) ||
          (mutation === 'identity_before_mint' && call >= 4)
        ) {
          return cloneStats(details, { uid: 0n, ino: details.ino + 1n })
        }
        return cloneStats(details, { uid: 0n })
      }
      const isExecutable = filesystemRedirect.executablePaths.has(path)
      const executableMutation = isExecutable ? filesystemRedirect.executableStatMutation : 'none'
      const base =
        isAtOrAboveSandboxRoot(path) || isLogicalExecutableAncestor(path)
          ? deploymentOwnedAndTight(details)
          : isExecutable
            ? deploymentOwner(details)
            : details
      const mutated = mutateStats(base, executableMutation, 1)
      if (filesystemRedirect.trustedWritableAncestors.has(path)) {
        return cloneStats(mutated, { mode: mutated.mode & ~0o022n })
      }
      return mutated
    }),
    realpath: vi.fn(async (path: string) => {
      const gate = filesystemRedirect.realpathGates.get(path)
      if (gate !== undefined) {
        filesystemRedirect.realpathWaitCounts.set(
          path,
          (filesystemRedirect.realpathWaitCounts.get(path) ?? 0) + 1
        )
        await gate
      }
      return actual.realpath(path)
    }),
  }
})

import { spawn } from 'node:child_process'
import {
  executeLocalHostCommand,
  inventoryLocalGitWorktrees,
  openLocalHostExecutionAuthority,
  probeLocalHostAdapter,
  type LocalHostExecutionAuthority,
} from '@sara/dev-control'
import * as publicAdapters from '@sara/dev-control'
import * as publicBridge from '@sara/dev-control/bridge'

interface ProcessFixture {
  readonly exitCode: number
  readonly stdout: Uint8Array
  readonly stderr: Uint8Array
  readonly beforeClose?: () => void
}

interface SpawnInvocation {
  readonly executable: string
  readonly args: readonly string[]
  readonly options: {
    readonly cwd: string
    readonly env: Readonly<Record<string, string>>
    readonly shell: false
    readonly timeout?: number
    readonly killSignal?: 'SIGKILL'
  }
}

const reviewedEnvironmentKeys = ['LANG', 'LC_ALL', 'NO_COLOR', 'TERM', 'TMPDIR'] as const
const originalEnvironment = new Map<string, string | undefined>()
const temporaryDirectories: string[] = []
const fixtures: ProcessFixture[] = []
const invocations: SpawnInvocation[] = []
const mockedSpawn = vi.mocked(spawn)

const bytes = (value: string | Uint8Array) =>
  typeof value === 'string' ? Buffer.from(value) : Buffer.from(value)

const queueProcess = (
  stdout: string | Uint8Array,
  stderr: string | Uint8Array = '',
  exitCode = 0
) => fixtures.push({ exitCode, stdout: bytes(stdout), stderr: bytes(stderr) })

const queueProcessWithCloseMutation = (stdout: string, beforeClose: () => void) =>
  fixtures.push({ exitCode: 0, stdout: bytes(stdout), stderr: bytes(''), beforeClose })

const createConfiguration = (configuration: Record<string, unknown> = {}, mode = 0o600) => {
  const directory = mkdtempSync(join(tmpdir(), 'sara-dev-control-host-'))
  temporaryDirectories.push(directory)
  const root = join(directory, 'project')
  mkdirSync(root)
  mkdirSync(join(root, '.git'))
  const trustRoot = join(directory, 'configuration-trust-root')
  const physicalEtc = join(trustRoot, 'etc')
  const physicalSara = join(physicalEtc, 'sara')
  const physicalDevControl = join(physicalSara, 'dev-control')
  mkdirSync(physicalDevControl, { recursive: true })
  const configurationPath = join(physicalDevControl, 'host.json')
  writeFileSync(
    configurationPath,
    JSON.stringify({
      schema_version: 1,
      roots: [{ key: 'project', path: root }],
      registered_secrets: ['process-secret'],
      ...configuration,
    })
  )
  chmodSync(configurationPath, mode)
  return {
    configurationAncestors: new Map([
      ['/etc/sara/dev-control', physicalDevControl],
      ['/etc/sara', physicalSara],
      ['/etc', physicalEtc],
      ['/', trustRoot],
    ]),
    configurationPath,
    directory,
    root,
  }
}

const createLinkedGitMetadata = (root: string, worktree: string, key: string): string => {
  const commonDirectory = join(root, '.git')
  const gitDirectory = join(commonDirectory, 'worktrees', key)
  mkdirSync(gitDirectory, { recursive: true })
  writeFileSync(join(gitDirectory, 'commondir'), '../..\n')
  writeFileSync(join(worktree, '.git'), `gitdir: ${gitDirectory}\n`)
  return gitDirectory
}

const openConfiguration = (
  configurationPath: string,
  configurationAncestors?: ReadonlyMap<string, string>
) => {
  filesystemRedirect.configurationPath = configurationPath
  filesystemRedirect.configurationAncestorPaths.clear()
  const physicalDevControl = dirname(configurationPath)
  const physicalSara = dirname(physicalDevControl)
  const physicalEtc = dirname(physicalSara)
  const derivedAncestors = new Map([
    ['/etc/sara/dev-control', physicalDevControl],
    ['/etc/sara', physicalSara],
    ['/etc', physicalEtc],
    ['/', dirname(physicalEtc)],
  ])
  for (const [logical, physical] of configurationAncestors ?? derivedAncestors) {
    filesystemRedirect.configurationAncestorPaths.set(logical, physical)
  }
  return openLocalHostExecutionAuthority()
}

const createExecutableFixtures = () => {
  const directory = mkdtempSync(join(tmpdir(), 'sara-dev-control-executable-'))
  temporaryDirectories.push(directory)
  for (const executable of ['/usr/local/bin/codex', '/usr/local/bin/claude'] as const) {
    const physicalPath = join(directory, executable.endsWith('codex') ? 'codex' : 'claude')
    copyFileSync(
      resolve(
        __dirname,
        '../fixtures/bin',
        executable.endsWith('codex') ? 'codex-fixture.mjs' : 'claude-fixture.mjs'
      ),
      physicalPath
    )
    chmodSync(physicalPath, 0o755)
    filesystemRedirect.executablePaths.set(executable, physicalPath)
  }
  const gitPath = join(directory, 'git')
  writeFileSync(gitPath, 'reviewed fixture for /usr/bin/git\n')
  chmodSync(gitPath, 0o755)
  filesystemRedirect.executablePaths.set('/usr/bin/git', gitPath)
}

beforeEach(() => {
  fixtures.length = 0
  invocations.length = 0
  filesystemRedirect.configurationPath = ''
  filesystemRedirect.configurationStatMutation = 'none'
  filesystemRedirect.configurationAncestorPaths.clear()
  filesystemRedirect.configurationAncestorMutations.clear()
  filesystemRedirect.configurationAncestorStatCalls.clear()
  filesystemRedirect.executablePaths.clear()
  filesystemRedirect.absentExecutablePaths.clear()
  filesystemRedirect.executableStatMutation = 'none'
  filesystemRedirect.realpathGates.clear()
  filesystemRedirect.realpathWaitCounts.clear()
  filesystemRedirect.trustedWritableAncestors.clear()
  filesystemRedirect.trustedWritableAncestors.add(tmpdir())
  createExecutableFixtures()
  mockedSpawn.mockReset()
  for (const key of [...reviewedEnvironmentKeys, 'NODE_OPTIONS', 'API_TOKEN']) {
    originalEnvironment.set(key, process.env[key])
    delete process.env[key]
  }
  process.env.LANG = 'C.UTF-8'
  process.env.NODE_OPTIONS = '--require evil'
  process.env.API_TOKEN = 'ambient'

  mockedSpawn.mockImplementation((executable, args, options) => {
    const response = fixtures.shift()
    if (!response) throw new Error('Missing process fixture')
    invocations.push({
      executable,
      args: args ?? [],
      options: options as SpawnInvocation['options'],
    })
    const child = new EventEmitter() as EventEmitter & {
      stdout: PassThrough
      stderr: PassThrough
      kill(signal?: NodeJS.Signals | number): boolean
    }
    child.stdout = new PassThrough()
    child.stderr = new PassThrough()
    child.kill = vi.fn(() => true)
    queueMicrotask(() => {
      child.stdout.end(response.stdout)
      child.stderr.end(response.stderr)
      response.beforeClose?.()
      child.emit('close', response.exitCode, null)
    })
    return child as unknown as ReturnType<typeof spawn>
  })
})

afterEach(() => {
  vi.restoreAllMocks()
  for (const [key, value] of originalEnvironment) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  originalEnvironment.clear()
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, { recursive: true, force: true })
  }
  filesystemRedirect.executablePaths.clear()
})

describe('host package construction boundary', () => {
  it('exports only reviewed public entries and rejects deep package imports', async () => {
    expect(Object.keys(publicAdapters).sort()).toEqual([
      'executeLocalHostCommand',
      'inventoryLocalGitWorktrees',
      'openLocalHostExecutionAuthority',
      'probeLocalHostAdapter',
    ])
    expect(openLocalHostExecutionAuthority).toHaveLength(0)
    for (const forbidden of [
      'buildAllowlistedEnvironment',
      'createInvocation',
      'executePreparedInvocation',
      'ProjectRootPolicy',
      'reviewedCommandProfile',
    ]) {
      expect(publicBridge).not.toHaveProperty(forbidden)
    }

    const packageManifest = JSON.parse(
      readFileSync(resolve(__dirname, '../../package.json'), 'utf8')
    ) as { exports: Record<string, unknown> }
    expect(Object.keys(packageManifest.exports).sort()).toEqual(['.', './bridge'])

    const forbiddenSpecifier = '@sara/dev-control/adapters/src/probe'
    await expect(import(/* @vite-ignore */ forbiddenSpecifier)).rejects.toThrow()
  })

  it('keeps tests and package consumers off bootstrap and internal import paths', () => {
    const packageRoot = resolve(__dirname, '../..')
    const forbiddenImport = /from\s+['"][^'"]*(?:\/internal(?:\/|['"])|\/bootstrap['"])/gu
    const actual = readdirSync(packageRoot, { recursive: true, withFileTypes: true })
      // Installed dependencies are not this package's sources. The scan only became non-empty when
      // `@sara/plugin-sdk` was added for the DEV-401 plugin bundle: the SDK re-exports its own
      // `./bootstrap`, which is legitimate there and says nothing about dev-control's imports.
      .filter((entry) => !entry.parentPath.split(sep).includes('node_modules'))
      .filter((entry) => entry.isFile() && entry.name.endsWith('.ts'))
      .map((entry) => resolve(entry.parentPath, entry.name))
      .flatMap((file) =>
        [...readFileSync(file, 'utf8').matchAll(forbiddenImport)].map(() =>
          file.slice(packageRoot.length + 1)
        )
      )
    expect(actual).toEqual([])
  })

  it('rejects structural authority look-alikes', async () => {
    const configuration = createConfiguration()
    const issued = await openConfiguration(
      configuration.configurationPath,
      configuration.configurationAncestors
    )
    for (const forged of [
      Object.freeze({}),
      Object.assign({}, issued),
      Object.create(issued) as object,
      new Proxy(issued, {}),
    ]) {
      await expect(
        probeLocalHostAdapter(forged as LocalHostExecutionAuthority, 'codex')
      ).rejects.toThrow('was not issued by this package')
      await expect(
        inventoryLocalGitWorktrees(forged as LocalHostExecutionAuthority, 'project')
      ).rejects.toThrow('was not issued by this package')
    }
    expect(mockedSpawn).not.toHaveBeenCalled()
  })

  it('requires a bounded, strict, owner-only, non-symlink local configuration', async () => {
    const permissive = createConfiguration({}, 0o644)
    await expect(
      openConfiguration(permissive.configurationPath, permissive.configurationAncestors)
    ).rejects.toThrow('protection is invalid')

    const extra = createConfiguration({ unexpected: true })
    await expect(
      openConfiguration(extra.configurationPath, extra.configurationAncestors)
    ).rejects.toThrow('configuration is invalid')

    const target = createConfiguration()
    const link = join(dirname(target.configurationPath), 'host-link.json')
    symlinkSync(target.configurationPath, link)
    await expect(openConfiguration(link, target.configurationAncestors)).rejects.toThrow(
      'opened securely'
    )

    const malformed = createConfiguration()
    writeFileSync(malformed.configurationPath, Uint8Array.from([0xc3, 0x28]))
    chmodSync(malformed.configurationPath, 0o600)
    await expect(
      openConfiguration(malformed.configurationPath, malformed.configurationAncestors)
    ).rejects.toThrow('valid UTF-8')

    const oversized = createConfiguration()
    writeFileSync(oversized.configurationPath, Buffer.alloc(64 * 1024 + 1, 0x20))
    chmodSync(oversized.configurationPath, 0o600)
    await expect(
      openConfiguration(oversized.configurationPath, oversized.configurationAncestors)
    ).rejects.toThrow('protection is invalid')
  })

  it('pins configuration file metadata before authority minting', async () => {
    for (const mutation of [
      'wrong_uid',
      'permissive_mode',
      'metadata_after',
      'nlink_after',
    ] as const) {
      const configuration = createConfiguration()
      filesystemRedirect.configurationStatMutation = mutation
      await expect(
        openConfiguration(configuration.configurationPath, configuration.configurationAncestors)
      ).rejects.toThrow(
        mutation === 'wrong_uid' || mutation === 'permissive_mode'
          ? 'protection is invalid'
          : 'changed while it was read'
      )
      filesystemRedirect.configurationStatMutation = 'none'
    }
  })

  it('rejects symlinked, writable, untrusted, or replaced configuration ancestors through root', async () => {
    for (const logicalAncestor of ['/etc/sara/dev-control', '/etc/sara', '/etc', '/']) {
      const linked = createConfiguration()
      const linkedAncestors = new Map(linked.configurationAncestors)
      const physicalAncestor = linkedAncestors.get(logicalAncestor)
      if (physicalAncestor === undefined) throw new Error('Missing configuration ancestor fixture')
      const ancestorLink = join(
        linked.directory,
        `configuration-ancestor-link-${logicalAncestor.replace(/\//gu, '-')}`
      )
      symlinkSync(physicalAncestor, ancestorLink)
      linkedAncestors.set(logicalAncestor, ancestorLink)
      await expect(openConfiguration(linked.configurationPath, linkedAncestors)).rejects.toThrow(
        'ancestry protection is invalid'
      )

      const writable = createConfiguration()
      filesystemRedirect.configurationAncestorMutations.set(logicalAncestor, 'permissive_mode')
      await expect(
        openConfiguration(writable.configurationPath, writable.configurationAncestors)
      ).rejects.toThrow('ancestry protection is invalid')
      filesystemRedirect.configurationAncestorMutations.clear()
    }

    const untrusted = createConfiguration()
    filesystemRedirect.configurationAncestorMutations.set('/etc/sara', 'wrong_uid')
    await expect(
      openConfiguration(untrusted.configurationPath, untrusted.configurationAncestors)
    ).rejects.toThrow('ancestry protection is invalid')
    filesystemRedirect.configurationAncestorMutations.clear()

    for (const logicalAncestor of ['/etc/sara/dev-control', '/etc/sara', '/etc', '/']) {
      const replacedDuringRead = createConfiguration()
      filesystemRedirect.configurationAncestorStatCalls.clear()
      filesystemRedirect.configurationAncestorMutations.set(logicalAncestor, 'identity_after_read')
      await expect(
        openConfiguration(
          replacedDuringRead.configurationPath,
          replacedDuringRead.configurationAncestors
        )
      ).rejects.toThrow('ancestry changed while it was read')
      filesystemRedirect.configurationAncestorMutations.clear()

      const replacedBeforeMint = createConfiguration()
      filesystemRedirect.configurationAncestorStatCalls.clear()
      filesystemRedirect.configurationAncestorMutations.set(logicalAncestor, 'identity_before_mint')
      await expect(
        openConfiguration(
          replacedBeforeMint.configurationPath,
          replacedBeforeMint.configurationAncestors
        )
      ).rejects.toThrow('Configuration authority provenance changed')
      filesystemRedirect.configurationAncestorMutations.clear()
    }
  })

  it('rejects symlinked, writable, or untrusted configured root paths and ancestors', async () => {
    const linked = createConfiguration()
    const target = join(linked.directory, 'target')
    const selected = join(linked.directory, 'selected')
    mkdirSync(target)
    symlinkSync(target, selected)
    writeFileSync(
      linked.configurationPath,
      JSON.stringify({
        schema_version: 1,
        roots: [{ key: 'project', path: selected }],
        registered_secrets: ['process-secret'],
      })
    )
    chmodSync(linked.configurationPath, 0o600)
    await expect(
      openConfiguration(linked.configurationPath, linked.configurationAncestors)
    ).rejects.toMatchObject({ code: 'INVALID_PATH' })

    const writableRoot = createConfiguration()
    chmodSync(writableRoot.root, 0o777)
    await expect(
      openConfiguration(writableRoot.configurationPath, writableRoot.configurationAncestors)
    ).rejects.toMatchObject({ code: 'INVALID_PATH' })

    const writableAncestor = createConfiguration()
    chmodSync(writableAncestor.directory, 0o777)
    await expect(
      openConfiguration(writableAncestor.configurationPath, writableAncestor.configurationAncestors)
    ).rejects.toMatchObject({ code: 'INVALID_PATH' })
  })
})

const inventoryOid = (value: string) => value.repeat(40)
const worktreeRecord = (input: {
  path: string
  oid: string
  branch?: string
  detached?: boolean
  locked?: string
}) =>
  [
    `worktree ${input.path}`,
    `HEAD ${input.oid}`,
    ...(input.branch === undefined ? [] : [`branch refs/heads/${input.branch}`]),
    ...(input.detached === true ? ['detached'] : []),
    ...(input.locked === undefined ? [] : [`locked ${input.locked}`]),
    '',
  ].join('\0')
const worktreeList = (...records: string[]) => `${records.join('\0')}\0`
const statusRecord = (input: {
  oid: string
  branch?: string
  upstream?: string
  ahead?: number
  behind?: number
  changes?: readonly string[]
}) =>
  [
    `# branch.oid ${input.oid}`,
    `# branch.head ${input.branch ?? '(detached)'}`,
    ...(input.upstream === undefined
      ? []
      : [
          `# branch.upstream ${input.upstream}`,
          `# branch.ab +${input.ahead ?? 0} -${input.behind ?? 0}`,
        ]),
    ...(input.changes ?? []),
    '',
  ].join('\0')

describe('public local Git inventory', () => {
  it('canonically inventories normal, dirty, detached, locked, spaced, and Unicode worktrees', async () => {
    const configured = createConfiguration()
    const spaced = join(configured.root, 'linked worktree')
    const unicode = join(configured.root, 'überblick')
    mkdirSync(spaced)
    mkdirSync(unicode)
    createLinkedGitMetadata(configured.root, spaced, 'spaced')
    createLinkedGitMetadata(configured.root, unicode, 'unicode')
    const authority = await openConfiguration(configured.configurationPath)
    const mainOid = inventoryOid('a')
    const dirtyOid = inventoryOid('b')
    const detachedOid = inventoryOid('c')
    const list = worktreeList(
      worktreeRecord({ path: configured.root, oid: mainOid, branch: 'main' }),
      worktreeRecord({ path: spaced, oid: dirtyOid, branch: 'feature/spaces' }),
      worktreeRecord({
        path: unicode,
        oid: detachedOid,
        detached: true,
        locked: 'owned by another session',
      })
    )
    queueProcess(list)
    queueProcess(statusRecord({ oid: mainOid, branch: 'main', upstream: 'origin/main' }))
    queueProcess(
      statusRecord({
        oid: dirtyOid,
        branch: 'feature/spaces',
        changes: [
          '? src/space and ünicode.ts',
          `1 T. N... 100644 100644 100755 ${mainOid} ${dirtyOid} bin/tool`,
          `1 .M S.M. 160000 160000 160000 ${mainOid} ${dirtyOid} modules/example`,
        ],
      })
    )
    queueProcess(statusRecord({ oid: detachedOid }))
    queueProcess(list)

    const result = await inventoryLocalGitWorktrees(authority, 'project')

    expect(result).toEqual({
      schemaVersion: 1,
      rootKey: 'project',
      canonicalRoot: configured.root,
      worktrees: [
        {
          canonicalPath: configured.root,
          headOid: mainOid,
          branch: 'main',
          upstream: 'origin/main',
          ahead: 0,
          behind: 0,
          dirty: false,
          lockedReason: null,
        },
        {
          canonicalPath: spaced,
          headOid: dirtyOid,
          branch: 'feature/spaces',
          upstream: null,
          ahead: 0,
          behind: 0,
          dirty: true,
          lockedReason: null,
        },
        {
          canonicalPath: unicode,
          headOid: detachedOid,
          branch: null,
          upstream: null,
          ahead: 0,
          behind: 0,
          dirty: false,
          lockedReason: 'owned by another session',
        },
      ],
    })
    expect(Object.isFrozen(result)).toBe(true)
    expect(Object.isFrozen(result.worktrees)).toBe(true)
    expect(invocations).toHaveLength(5)
    expect(invocations.every(({ executable }) => executable === '/usr/bin/git')).toBe(true)
    expect(invocations[0]).toMatchObject({
      args: [
        '--no-optional-locks',
        '-c',
        'core.fsmonitor=false',
        '-c',
        'core.untrackedCache=false',
        '-c',
        'core.quotepath=false',
        'worktree',
        'list',
        '--porcelain',
        '-z',
      ],
      options: {
        cwd: configured.root,
        env: { LANG: 'C.UTF-8' },
        shell: false,
        timeout: 10_000,
        killSignal: 'SIGKILL',
      },
    })
  })

  it('keeps inventories scoped to the authority that selected each host root', async () => {
    const first = createConfiguration()
    const second = createConfiguration()
    const firstAuthority = await openConfiguration(first.configurationPath)
    const firstOid = inventoryOid('d')
    const secondOid = inventoryOid('e')
    const firstList = worktreeList(
      worktreeRecord({ path: first.root, oid: firstOid, branch: 'first' })
    )
    const secondList = worktreeList(
      worktreeRecord({ path: second.root, oid: secondOid, branch: 'second' })
    )
    queueProcess(firstList)
    queueProcess(statusRecord({ oid: firstOid, branch: 'first' }))
    queueProcess(firstList)

    await expect(inventoryLocalGitWorktrees(firstAuthority, 'project')).resolves.toMatchObject({
      canonicalRoot: first.root,
      worktrees: [{ canonicalPath: first.root }],
    })

    const secondAuthority = await openConfiguration(second.configurationPath)
    queueProcess(secondList)
    queueProcess(statusRecord({ oid: secondOid, branch: 'second' }))
    queueProcess(secondList)
    await expect(inventoryLocalGitWorktrees(secondAuthority, 'project')).resolves.toMatchObject({
      canonicalRoot: second.root,
      worktrees: [{ canonicalPath: second.root }],
    })
  })

  it('fails closed on escaped paths, malformed NUL metadata, and identity drift', async () => {
    const escaped = createConfiguration()
    const escapedAuthority = await openConfiguration(escaped.configurationPath)
    const outside = join(escaped.directory, 'outside')
    mkdirSync(outside)
    queueProcess(
      worktreeList(worktreeRecord({ path: outside, oid: inventoryOid('1'), branch: 'escape' }))
    )
    await expect(inventoryLocalGitWorktrees(escapedAuthority, 'project')).rejects.toThrow(
      'escaped or duplicated'
    )

    const malformed = createConfiguration()
    const malformedAuthority = await openConfiguration(malformed.configurationPath)
    queueProcess(`worktree ${malformed.root}\nHEAD ${inventoryOid('2')}\n`)
    await expect(inventoryLocalGitWorktrees(malformedAuthority, 'project')).rejects.toThrow(
      'NUL-delimited'
    )

    const truncated = createConfiguration()
    const truncatedAuthority = await openConfiguration(truncated.configurationPath)
    queueProcess(
      worktreeRecord({ path: truncated.root, oid: inventoryOid('7'), branch: 'truncated' })
    )
    await expect(inventoryLocalGitWorktrees(truncatedAuthority, 'project')).rejects.toThrow(
      'final blank record'
    )

    const extraBlank = createConfiguration()
    const extraBlankAuthority = await openConfiguration(extraBlank.configurationPath)
    queueProcess(
      `${worktreeList(
        worktreeRecord({ path: extraBlank.root, oid: inventoryOid('8'), branch: 'extra' })
      )}\0`
    )
    await expect(inventoryLocalGitWorktrees(extraBlankAuthority, 'project')).rejects.toThrow(
      'empty record'
    )

    const malformedStatus = createConfiguration()
    const malformedStatusAuthority = await openConfiguration(malformedStatus.configurationPath)
    const malformedStatusOid = inventoryOid('5')
    queueProcess(
      worktreeList(
        worktreeRecord({
          path: malformedStatus.root,
          oid: malformedStatusOid,
          branch: 'malformed',
        })
      )
    )
    queueProcess(
      `${statusRecord({ oid: malformedStatusOid, branch: 'malformed' }).slice(0, -1)}\0${'1 invalid fields'}\0`
    )
    await expect(inventoryLocalGitWorktrees(malformedStatusAuthority, 'project')).rejects.toThrow(
      'status record is malformed'
    )

    const drifted = createConfiguration()
    const driftedAuthority = await openConfiguration(drifted.configurationPath)
    const initial = worktreeList(
      worktreeRecord({ path: drifted.root, oid: inventoryOid('3'), branch: 'stable' })
    )
    const changed = worktreeList(
      worktreeRecord({ path: drifted.root, oid: inventoryOid('4'), branch: 'stable' })
    )
    queueProcess(initial)
    queueProcess(statusRecord({ oid: inventoryOid('3'), branch: 'stable' }))
    queueProcess(changed)
    await expect(inventoryLocalGitWorktrees(driftedAuthority, 'project')).rejects.toThrow(
      'changed during inventory'
    )

    const replaced = createConfiguration()
    const replacedAuthority = await openConfiguration(replaced.configurationPath)
    const replacedOid = inventoryOid('6')
    const replacedList = worktreeList(
      worktreeRecord({ path: replaced.root, oid: replacedOid, branch: 'identity' })
    )
    queueProcess(replacedList)
    const priorRoot = join(replaced.directory, 'prior-project')
    queueProcessWithCloseMutation(statusRecord({ oid: replacedOid, branch: 'identity' }), () => {
      renameSync(replaced.root, priorRoot)
      mkdirSync(replaced.root)
    })
    await expect(inventoryLocalGitWorktrees(replacedAuthority, 'project')).rejects.toMatchObject({
      code: 'ROOT_ESCAPE',
    })

    await expect(inventoryLocalGitWorktrees(replacedAuthority, '../project')).rejects.toThrow(
      'Root key is invalid'
    )
  })

  it('rejects a linked worktree directory replaced at the same canonical path', async () => {
    const configured = createConfiguration()
    const child = join(configured.root, 'child')
    mkdirSync(child)
    createLinkedGitMetadata(configured.root, child, 'child')
    const authority = await openConfiguration(configured.configurationPath)
    const mainOid = inventoryOid('9')
    const childOid = inventoryOid('a')
    const list = worktreeList(
      worktreeRecord({ path: configured.root, oid: mainOid, branch: 'main' }),
      worktreeRecord({ path: child, oid: childOid, branch: 'child' })
    )
    queueProcess(list)
    queueProcess(statusRecord({ oid: mainOid, branch: 'main' }))
    const priorChild = join(configured.directory, 'prior-child')
    queueProcessWithCloseMutation(statusRecord({ oid: childOid, branch: 'child' }), () => {
      renameSync(child, priorChild)
      mkdirSync(child)
      mkdirSync(join(child, '.git'))
    })
    queueProcess(list)

    await expect(inventoryLocalGitWorktrees(authority, 'project')).rejects.toThrow(
      'filesystem identity changed'
    )
    expect(invocations).toHaveLength(4)
  })

  it('rejects linked-worktree gitdir redirection with unchanged list metadata', async () => {
    const configured = createConfiguration()
    const child = join(configured.root, 'child')
    mkdirSync(child)
    createLinkedGitMetadata(configured.root, child, 'child')
    const redirectedGitDirectory = join(configured.root, '.git', 'worktrees', 'redirected')
    mkdirSync(redirectedGitDirectory)
    writeFileSync(join(redirectedGitDirectory, 'commondir'), '../..\n')
    const authority = await openConfiguration(configured.configurationPath)
    const mainOid = inventoryOid('b')
    const childOid = inventoryOid('c')
    const list = worktreeList(
      worktreeRecord({ path: configured.root, oid: mainOid, branch: 'main' }),
      worktreeRecord({ path: child, oid: childOid, branch: 'child' })
    )
    queueProcess(list)
    queueProcess(statusRecord({ oid: mainOid, branch: 'main' }))
    queueProcessWithCloseMutation(statusRecord({ oid: childOid, branch: 'child' }), () => {
      writeFileSync(join(child, '.git'), `gitdir: ${redirectedGitDirectory}\n`)
    })
    queueProcess(list)

    await expect(inventoryLocalGitWorktrees(authority, 'project')).rejects.toThrow(
      'filesystem identity changed'
    )
    expect(invocations).toHaveLength(4)
  })
})

describe('fail-closed host effect boundary', () => {
  it('does not spawn a probe or mint a grant without kernel-bound containment', async () => {
    const configuration = createConfiguration()
    const authority = await openConfiguration(
      configuration.configurationPath,
      configuration.configurationAncestors
    )
    const killSpy = vi.spyOn(process, 'kill')

    await expect(probeLocalHostAdapter(authority, 'codex')).rejects.toThrow(
      'deployment-owned kernel containment authority'
    )
    expect(mockedSpawn).not.toHaveBeenCalled()
    expect(killSpy).not.toHaveBeenCalled()

    await expect(
      executeLocalHostCommand(authority, {
        command: { type: 'adapter.probe', engine: 'codex' },
        rootKey: 'project',
      })
    ).rejects.toThrow('trusted probe')
    expect(mockedSpawn).not.toHaveBeenCalled()
    expect(killSpy).not.toHaveBeenCalled()
  })

  it('rechecks executable identity before the containment failure', async () => {
    const configuration = createConfiguration()
    const authority = await openConfiguration(
      configuration.configurationPath,
      configuration.configurationAncestors
    )

    const executable = filesystemRedirect.executablePaths.get('/usr/local/bin/codex')
    if (executable === undefined) throw new Error('Missing executable fixture')
    writeFileSync(executable, 'replacement executable with spoofed version evidence\n')
    chmodSync(executable, 0o755)

    await expect(probeLocalHostAdapter(authority, 'codex')).rejects.toThrow(
      'executable identity is unsupported'
    )
    expect(mockedSpawn).not.toHaveBeenCalled()
  })

  it('rejects absent, symlinked, and unknown engine executables before effects', async () => {
    const absent = createConfiguration()
    const absentAuthority = await openConfiguration(
      absent.configurationPath,
      absent.configurationAncestors
    )
    filesystemRedirect.absentExecutablePaths.add('/usr/local/bin/codex')
    await expect(probeLocalHostAdapter(absentAuthority, 'codex')).rejects.toThrow(
      'cannot be opened securely'
    )

    filesystemRedirect.absentExecutablePaths.clear()
    createExecutableFixtures()
    const linked = createConfiguration()
    const linkedAuthority = await openConfiguration(
      linked.configurationPath,
      linked.configurationAncestors
    )
    const directory = mkdtempSync(join(tmpdir(), 'sara-dev-control-fake-'))
    temporaryDirectories.push(directory)
    const target = join(directory, 'fake-codex')
    const link = join(directory, 'codex-link')
    writeFileSync(target, 'spoofed executable\n')
    chmodSync(target, 0o755)
    symlinkSync(target, link)
    filesystemRedirect.executablePaths.set('/usr/local/bin/codex', link)
    await expect(probeLocalHostAdapter(linkedAuthority, 'codex')).rejects.toThrow(
      'cannot be opened securely'
    )

    const unknown = createConfiguration()
    const unknownAuthority = await openConfiguration(
      unknown.configurationPath,
      unknown.configurationAncestors
    )
    await expect(probeLocalHostAdapter(unknownAuthority, 'unknown' as 'codex')).rejects.toThrow(
      'Engine is unsupported'
    )
    expect(mockedSpawn).not.toHaveBeenCalled()
  })

  it('revokes every failed probe attempt without leaving an executable grant', async () => {
    const configuration = createConfiguration()
    const authority = await openConfiguration(
      configuration.configurationPath,
      configuration.configurationAncestors
    )

    for (let attempt = 0; attempt < 2; attempt += 1) {
      await expect(probeLocalHostAdapter(authority, 'codex')).rejects.toThrow(
        'deployment-owned kernel containment authority'
      )
    }
    await expect(
      executeLocalHostCommand(authority, {
        command: { type: 'adapter.probe', engine: 'codex' },
        rootKey: 'project',
      })
    ).rejects.toThrow('trusted probe')
    expect(mockedSpawn).not.toHaveBeenCalled()
  })
})
