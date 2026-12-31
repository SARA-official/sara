import { spawn, type ChildProcess, type SpawnOptions } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { basename, dirname } from 'node:path'
import type { Readable, Writable } from 'node:stream'
import { pathToFileURL } from 'node:url'

import { NodeChildHandle } from '../node-process'
import type {
  ChildContainmentEvidence,
  ChildContainmentPort,
  ChildExit,
  ChildProcessHandle,
  ChildSpawnRequest,
  ProcessPort,
  ProcessTerminationSignal,
} from '../ports'
import { NodeDelegatedCgroupFs, ScopeCgroupMonitor, type DelegatedCgroupFs } from './cgroup'
import {
  DEFAULT_SETPRIV_PATH,
  assertSeparatedFromRunner,
  identityDropArguments,
  type ChildIdentity,
  type RunnerIds,
} from './child-identity'
import {
  ChildContainmentUnavailableError,
  checkRunnerChildLimits,
  type ScopeLimits,
} from './systemd-scope'

/**
 * TD-046 S4: kernel containment for plugin children WITHOUT root (decision D4).
 *
 * The runner is a systemd service with `Delegate=yes`: systemd hands it its own cgroup subtree
 * and nothing else. At start the runner moves itself into the leaf `<service>/runner`, enables the
 * memory, pids and cpu controllers, and creates `<service>/plugins`. Per child it creates
 * `<service>/plugins/<id>` with the S1 limits (memory.max, memory.swap.max 0, pids.max, cpu.max,
 * memory.oom.group 1) and places the child there.
 *
 * ORDERING -- plugin code never runs outside its cgroup. Node's spawn has no pre-exec hook, so the
 * child starts in the runner's leaf. Its argv is `[setpriv <drop> --] node --import=<runner preload>
 * <flags> <entrypoint>`: Node finishes evaluating the preload before it loads the entrypoint, and
 * the preload blocks on the handshake descriptor (fd 5) until the runner has written the pid into
 * the child cgroup, verified `/proc/<pid>/cgroup`, and answered `placed`. A placement that fails or
 * times out kills the child (still a single preload-only process in its own process group) before
 * any plugin module is read.
 *
 * Kill, settle, OOM: as S1. SIGKILL writes `cgroup.kill`; `wait()` resolves only after the main
 * process exited, the cgroup held no process and was removed (rmdir succeeds only when empty);
 * `oom_kill` in the child's memory.events is the only memory-fault evidence. `RuntimeMaxSec` is a
 * runner timer here, and the unit's `KillMode=control-group` is the backstop when the runner dies:
 * systemd kills the whole service cgroup, children included.
 *
 * Refusals (all before any spawn): the runner is root (a root runner uses systemd-scope), its own
 * cgroup is not a `sara-plugin-runner*.service` it alone occupies, the delegated controllers or
 * write access are missing, leftovers cannot be reaped, or a configured child identity is no
 * separation from the runner. There is no fallback.
 */

export interface DelegatedCgroupContainmentConfig {
  /** Absolute path of the only executable a child may be (the runner's Node). */
  readonly nodeExecutable: string
  /** Absolute path of the runner-owned `child-preload.mjs` (readable by the child identity). */
  readonly preloadPath: string
  readonly limits: ScopeLimits
  /** When set, every child is dropped to this identity via setpriv; null = runner's own uid. */
  readonly childIdentity: ChildIdentity | null
  readonly setprivPath?: string
  readonly cgroupRoot?: string
  /** Bound on the preload handshake; the child is killed when placement is not confirmed. */
  readonly handshakeTimeoutMs?: number
  readonly settleTimeoutMs?: number
  readonly pollIntervalMs?: number
  /** Test seam only: the service-name rule for the runner's own cgroup. */
  readonly serviceNamePattern?: RegExp
}

export interface DelegatedCgroupDependencies {
  readonly fs: DelegatedCgroupFs
  /** Always invoked with `shell: false` and an argv array. */
  readonly spawnChild: (
    file: string,
    args: readonly string[],
    options: SpawnOptions
  ) => ChildProcess
  /** The cgroup v2 path (`0::<path>`) of a process; null when it is gone. */
  readonly processCgroup: (pid: number | 'self') => string | null
  readonly selfPid: () => number
  readonly runnerIds: () => RunnerIds
  readonly randomSuffix: () => string
  readonly sleep: (milliseconds: number) => Promise<void>
}

const DEFAULT_CGROUP_ROOT = '/sys/fs/cgroup'
const DEFAULT_HANDSHAKE_TIMEOUT_MS = 10_000
const DEFAULT_SETTLE_TIMEOUT_MS = 5_000
const DEFAULT_POLL_INTERVAL_MS = 20
const CPU_PERIOD_US = 100_000
export const RUNNER_LEAF = 'runner'
export const CHILDREN_PARENT = 'plugins'
export const HANDSHAKE_FD = 5
const SERVICE_NAME = /^sara-plugin-runner(?:-[a-z0-9]+)*\.service$/u
const CONTROLLERS = ['memory', 'pids', 'cpu'] as const
const ATTEMPT_PART = /^[A-Za-z0-9-]{1,64}$/u
const CHILD_CGROUP = /^c-[A-Za-z0-9-]{1,80}$/u

const unavailable = (reason: string): ChildContainmentUnavailableError =>
  new ChildContainmentUnavailableError(reason, 'delegated-cgroup')

interface ResolvedConfig {
  readonly nodeExecutable: string
  readonly preloadPath: string
  readonly limits: ScopeLimits
  readonly childIdentity: ChildIdentity | null
  readonly setprivPath: string
  readonly cgroupRoot: string
  readonly handshakeTimeoutMs: number
  readonly settleTimeoutMs: number
  readonly pollIntervalMs: number
  readonly serviceNamePattern: RegExp
}

const requireAbsolute = (label: string, path: string): void => {
  if (!path.startsWith('/') || path.includes('\0')) throw unavailable(`${label} must be absolute`)
}

export const validateDelegatedConfig = (
  config: DelegatedCgroupContainmentConfig
): ResolvedConfig => {
  checkRunnerChildLimits(config.limits)
  const resolved: ResolvedConfig = {
    nodeExecutable: config.nodeExecutable,
    preloadPath: config.preloadPath,
    limits: { ...config.limits },
    childIdentity: config.childIdentity,
    setprivPath: config.setprivPath ?? DEFAULT_SETPRIV_PATH,
    cgroupRoot: config.cgroupRoot ?? DEFAULT_CGROUP_ROOT,
    handshakeTimeoutMs: config.handshakeTimeoutMs ?? DEFAULT_HANDSHAKE_TIMEOUT_MS,
    settleTimeoutMs: config.settleTimeoutMs ?? DEFAULT_SETTLE_TIMEOUT_MS,
    pollIntervalMs: config.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS,
    serviceNamePattern: config.serviceNamePattern ?? SERVICE_NAME,
  }
  requireAbsolute('node executable', resolved.nodeExecutable)
  requireAbsolute('preload', resolved.preloadPath)
  requireAbsolute('setpriv', resolved.setprivPath)
  requireAbsolute('cgroup root', resolved.cgroupRoot)
  for (const [label, value, maximum] of [
    ['handshake timeout', resolved.handshakeTimeoutMs, 60_000],
    ['settle timeout', resolved.settleTimeoutMs, 60_000],
    ['poll interval', resolved.pollIntervalMs, 1_000],
  ] as const) {
    if (!Number.isSafeInteger(value) || value < 1 || value > maximum) {
      throw unavailable(`${label} must be an integer in [1, ${maximum}]`)
    }
  }
  return resolved
}

/** `0::/a/b` -> `/a/b`; null for anything that is not a single cgroup v2 line. */
export const parseUnifiedCgroup = (text: string | null): string | null => {
  if (text === null) return null
  const lines = text.split('\n').filter((line) => line.trim() !== '')
  if (lines.length !== 1) return null
  const match = /^0::(\/[^\n]*)$/u.exec(lines[0] ?? '')
  return match?.[1] ?? null
}

/** The exact argv (file + arguments) for one child. Never passed to a shell. */
export const buildChildCommand = (
  config: Pick<ResolvedConfig, 'childIdentity' | 'setprivPath' | 'preloadPath'>,
  request: ChildSpawnRequest
): { readonly file: string; readonly args: string[] } => {
  const node = [`--import=${pathToFileURL(config.preloadPath).href}`, ...request.arguments]
  if (config.childIdentity === null) return { file: request.executable, args: node }
  return {
    file: config.setprivPath,
    args: [...identityDropArguments(config.childIdentity), '--', request.executable, ...node],
  }
}

export const cpuMax = (cpuQuotaPercent: number): string =>
  `${Math.round((cpuQuotaPercent * CPU_PERIOD_US) / 100)} ${CPU_PERIOD_US}`

/** The interface files written into a fresh child cgroup, in order. */
export const childLimitWrites = (limits: ScopeLimits): ReadonlyArray<readonly [string, string]> => [
  ['memory.max', String(limits.memoryMaxBytes)],
  ['memory.swap.max', '0'],
  ['memory.oom.group', '1'],
  ['pids.max', String(limits.tasksMax)],
  ['cpu.max', cpuMax(limits.cpuQuotaPercent)],
]

interface Layout {
  /** Absolute cgroupfs directory of the delegated service cgroup. */
  readonly root: string
  /** The service cgroup as /proc/<pid>/cgroup names it. */
  readonly relativeRoot: string
  readonly children: string
}

/**
 * Kills everything in one child cgroup and removes it. True only when the cgroup is proven gone:
 * rmdir succeeds on an empty cgroup and fails (EBUSY) on a populated one.
 */
const settleChildCgroup = async (
  config: ResolvedConfig,
  dependencies: DelegatedCgroupDependencies,
  monitor: ScopeCgroupMonitor
): Promise<boolean> => {
  const deadline = Date.now() + config.settleTimeoutMs
  for (;;) {
    try {
      monitor.sample()
      const procs = monitor.procs()
      if (procs === null) return true
      if (procs.length > 0) monitor.killAll()
      else if (dependencies.fs.removeDirectory(monitor.path)) return true
    } catch {
      // EBUSY while the kernel finishes the kill, or a racing read: not proof either way.
    }
    if (Date.now() >= deadline) return false
    await dependencies.sleep(config.pollIntervalMs)
  }
}

type PlacementState = 'pending' | 'placed' | 'failed'

class DelegatedCgroupChildHandle implements ChildProcessHandle, ChildContainmentPort {
  readonly pid: number
  readonly input: ChildProcessHandle['input']
  readonly resultOutput: ChildProcessHandle['resultOutput']
  readonly logOutput: ChildProcessHandle['logOutput']
  readonly capabilityRequests: ChildProcessHandle['capabilityRequests']
  readonly capabilityResponses: ChildProcessHandle['capabilityResponses']
  readonly containment: ChildContainmentPort = this
  private readonly monitor: ScopeCgroupMonitor
  private sampler: ReturnType<typeof setInterval> | null = null
  private readonly runtimeLimit: ReturnType<typeof setTimeout>
  private placement: PlacementState = 'pending'
  private settled = false
  private readonly exited: Promise<ChildExit>
  /** Resolves once the handshake finished either way; exposed for ordering assertions. */
  readonly placementSettled: Promise<PlacementState>

  constructor(
    private readonly inner: NodeChildHandle,
    handshake: Readable & Writable,
    private readonly config: ResolvedConfig,
    private readonly dependencies: DelegatedCgroupDependencies,
    readonly cgroupPath: string,
    private readonly expectedCgroup: string
  ) {
    this.pid = inner.pid
    this.input = inner.input
    this.resultOutput = inner.resultOutput
    this.logOutput = inner.logOutput
    this.capabilityRequests = inner.capabilityRequests
    this.capabilityResponses = inner.capabilityResponses
    this.monitor = new ScopeCgroupMonitor(dependencies.fs, cgroupPath)
    this.runtimeLimit = setTimeout(
      () => this.killProcessGroup('SIGKILL'),
      config.limits.runtimeMaxSec * 1000
    )
    this.runtimeLimit.unref()
    this.placementSettled = this.handshake(handshake)
    const settle = async (): Promise<void> => {
      clearTimeout(this.runtimeLimit)
      if (this.sampler !== null) clearInterval(this.sampler)
      await this.placementSettled
      try {
        this.settled = await settleChildCgroup(config, dependencies, this.monitor)
      } catch {
        this.settled = false
      } finally {
        this.monitor.close()
      }
    }
    this.exited = inner.wait().then(
      async (exit) => {
        await settle()
        return exit
      },
      async (error: unknown) => {
        await settle()
        throw error
      }
    )
  }

  private async handshake(channel: Readable & Writable): Promise<PlacementState> {
    const deadline = setTimeout(() => channel.destroy(), this.config.handshakeTimeoutMs)
    deadline.unref()
    try {
      const line = await readLine(channel)
      if (line !== `ready ${this.pid}`) throw new Error('unexpected handshake')
      this.dependencies.fs.writeText(`${this.cgroupPath}/cgroup.procs`, String(this.pid))
      const actual = parseUnifiedCgroup(this.dependencies.processCgroup(this.pid))
      if (actual !== this.expectedCgroup) throw new Error('placement not observed')
      this.placement = 'placed'
      this.sampleQuietly()
      this.sampler = setInterval(() => this.sampleQuietly(), this.config.pollIntervalMs)
      this.sampler.unref()
      await new Promise<void>((resolve, reject) =>
        channel.write('placed\n', (error) => (error ? reject(error) : resolve()))
      )
    } catch {
      this.placement = 'failed'
      // Only the preload has run: kill the child (and anything in the cgroup) before plugin code.
      this.killProcessGroup('SIGKILL')
    } finally {
      clearTimeout(deadline)
      channel.destroy()
    }
    return this.placement
  }

  private sampleQuietly(): void {
    try {
      this.monitor.sample()
    } catch {
      // Best-effort telemetry between the authoritative reads in settleChildCgroup.
    }
  }

  wait(): Promise<ChildExit> {
    return this.exited
  }

  killProcessGroup(signal: ProcessTerminationSignal): void {
    if (signal !== 'SIGKILL') {
      this.inner.killProcessGroup(signal)
      return
    }
    try {
      this.monitor.killAll()
    } catch {
      // Falls through to the process-group kill below.
    }
    // Before placement the child is a lone preload in its own process group (detached spawn).
    if (this.placement !== 'placed') this.inner.killProcessGroup('SIGKILL')
  }

  async evidence(): Promise<ChildContainmentEvidence> {
    await this.exited.catch(() => undefined)
    return {
      mechanism: 'delegated-cgroup',
      unit: this.expectedCgroup,
      established: this.placement === 'placed' && this.monitor.wasEstablished,
      oomKills: this.monitor.observedOomKills,
      tasksLimitHits: this.monitor.observedTasksLimitHits,
      settled: this.settled,
    }
  }
}

const readLine = (stream: Readable): Promise<string> =>
  new Promise((resolve, reject) => {
    let text = ''
    const cleanup = (): void => {
      stream.off('data', onData)
      stream.off('end', onEnd)
      stream.off('close', onEnd)
      stream.off('error', onError)
    }
    const onData = (chunk: Buffer): void => {
      text += chunk.toString('latin1')
      const end = text.indexOf('\n')
      if (end >= 0) {
        cleanup()
        resolve(text.slice(0, end))
      } else if (text.length > 64) {
        cleanup()
        reject(new Error('handshake line too long'))
      }
    }
    const onEnd = (): void => {
      cleanup()
      reject(new Error('handshake closed'))
    }
    const onError = (error: Error): void => {
      cleanup()
      reject(error)
    }
    stream.on('data', onData)
    stream.once('end', onEnd)
    stream.once('close', onEnd)
    stream.once('error', onError)
  })

class DelegatedCgroupProcess implements ProcessPort {
  constructor(
    private readonly config: ResolvedConfig,
    private readonly dependencies: DelegatedCgroupDependencies,
    readonly layout: Layout
  ) {}

  spawn(request: ChildSpawnRequest): DelegatedCgroupChildHandle {
    if (request.executable !== this.config.nodeExecutable) {
      throw new Error('Executable is not allowlisted')
    }
    if (this.config.childIdentity !== null) {
      // Re-asserted per spawn: a runner never starts a child as itself under separation.
      assertSeparatedFromRunner(this.config.childIdentity, this.dependencies.runnerIds())
    }
    const attempt = request.environment['SARA_PLUGIN_ATTEMPT_ID']
    const attemptPart = attempt !== undefined && ATTEMPT_PART.test(attempt) ? attempt : 'attempt'
    const suffix = this.dependencies.randomSuffix()
    if (!/^[a-f0-9]{8}$/u.test(suffix)) throw new Error('Cgroup suffix is invalid')
    const name = `c-${attemptPart}-${suffix}`
    const path = `${this.layout.children}/${name}`
    this.dependencies.fs.makeDirectory(path)
    try {
      for (const [file, value] of childLimitWrites(this.config.limits)) {
        this.dependencies.fs.writeText(`${path}/${file}`, value)
      }
    } catch (error) {
      this.dependencies.fs.removeDirectory(path)
      throw error
    }
    const command = buildChildCommand(this.config, request)
    const child = this.dependencies.spawnChild(command.file, command.args, {
      cwd: request.cwd,
      detached: true,
      env: { ...request.environment },
      shell: false,
      stdio: ['pipe', 'pipe', 'pipe', 'pipe', 'pipe', 'pipe'],
      windowsHide: true,
    })
    const handshake = (child.stdio as unknown as ReadonlyArray<unknown>)[HANDSHAKE_FD] as
      | (Readable & Writable)
      | null
      | undefined
    if (handshake === null || handshake === undefined) {
      child.kill('SIGKILL')
      this.dependencies.fs.removeDirectory(path)
      throw new Error('Child process did not expose the handshake channel')
    }
    return new DelegatedCgroupChildHandle(
      new NodeChildHandle(child),
      handshake,
      this.config,
      this.dependencies,
      path,
      `${this.layout.relativeRoot}/${CHILDREN_PARENT}/${name}`
    )
  }

  /** Kills and removes every leftover child cgroup; throws when one remains. */
  async reapLeftovers(): Promise<number> {
    const names = this.dependencies.fs.listDirectories(this.layout.children) ?? []
    const leftovers = names.filter((name) => CHILD_CGROUP.test(name))
    if (leftovers.length !== names.length) {
      throw unavailable('the plugins cgroup holds a directory this runner did not create')
    }
    const results = await Promise.all(
      leftovers.map((name) =>
        settleChildCgroup(
          this.config,
          this.dependencies,
          new ScopeCgroupMonitor(this.dependencies.fs, `${this.layout.children}/${name}`)
        )
      )
    )
    if (results.some((settled) => !settled)) {
      throw unavailable('leftover plugin cgroups could not be reaped')
    }
    return leftovers.length
  }
}

/** Structurally a `ProcessPort`; `spawn` additionally exposes the placement outcome. */
export type DelegatedCgroupProcessPort = {
  readonly layout: Layout
  spawn(request: ChildSpawnRequest): ChildProcessHandle & {
    readonly placementSettled: Promise<'pending' | 'placed' | 'failed'>
  }
  reapLeftovers(): Promise<number>
}

const hasControllers = (text: string | null): boolean => {
  const present = new Set((text ?? '').split(/\s+/u))
  return CONTROLLERS.every((controller) => present.has(controller))
}

/**
 * Proves the delegation and takes it over: the runner leaves the service cgroup for the `runner`
 * leaf, then enables the controllers for its children. Every precondition is checked before the
 * first write, so a refusal changes nothing on the host.
 */
const establishLayout = (
  config: ResolvedConfig,
  dependencies: DelegatedCgroupDependencies
): Layout => {
  const { fs } = dependencies
  if (dependencies.runnerIds().euid === 0) {
    throw unavailable('the runner is root; a root runner uses systemd-scope containment')
  }
  const own = parseUnifiedCgroup(dependencies.processCgroup('self'))
  if (own === null) throw unavailable('the runner is not in a cgroup v2 hierarchy')
  const relativeRoot = basename(own) === RUNNER_LEAF ? dirname(own) : own
  if (!config.serviceNamePattern.test(basename(relativeRoot))) {
    throw unavailable('the runner is not in its own sara-plugin-runner service cgroup')
  }
  const root = `${config.cgroupRoot}${relativeRoot}`
  const leaf = `${root}/${RUNNER_LEAF}`
  const children = `${root}/${CHILDREN_PARENT}`
  if (!hasControllers(fs.readText(`${root}/cgroup.controllers`))) {
    throw unavailable('memory, pids and cpu are not delegated to the service cgroup')
  }
  for (const file of ['cgroup.procs', 'cgroup.subtree_control']) {
    if (!fs.isWritable(`${root}/${file}`)) {
      throw unavailable(`the service cgroup is not delegated to the runner (${file})`)
    }
  }
  if (!fs.exists(`${root}/cgroup.kill`))
    throw unavailable('the kernel does not provide cgroup.kill')
  if (own === relativeRoot) {
    // Only this process may live in the service cgroup: anything else means it is not ours alone.
    const procs = fs.readText(`${root}/cgroup.procs`)
    const pids = (procs ?? '').split('\n').filter((line) => line.trim() !== '')
    if (pids.length !== 1 || pids[0] !== String(dependencies.selfPid())) {
      throw unavailable('the service cgroup holds processes other than the runner')
    }
    fs.makeDirectory(leaf)
    fs.writeText(`${leaf}/cgroup.procs`, String(dependencies.selfPid()))
    if (
      parseUnifiedCgroup(dependencies.processCgroup('self')) !== `${relativeRoot}/${RUNNER_LEAF}`
    ) {
      throw unavailable('the runner could not move itself into its leaf cgroup')
    }
  }
  const enable = CONTROLLERS.map((controller) => `+${controller}`).join(' ')
  fs.writeText(`${root}/cgroup.subtree_control`, enable)
  fs.makeDirectory(children)
  fs.writeText(`${children}/cgroup.subtree_control`, enable)
  return { root, relativeRoot, children }
}

const defaultDependencies = (): DelegatedCgroupDependencies => ({
  fs: new NodeDelegatedCgroupFs(),
  spawnChild: (file, args, options) => spawn(file, [...args], { ...options, shell: false }),
  processCgroup: (pid) => {
    try {
      return readFileSync(`/proc/${pid}/cgroup`, 'utf8')
    } catch {
      return null
    }
  },
  selfPid: () => process.pid,
  runnerIds: () => ({
    uid: process.getuid?.() ?? -1,
    euid: process.geteuid?.() ?? -1,
    gid: process.getgid?.() ?? -1,
    egid: process.getegid?.() ?? -1,
  }),
  randomSuffix: () => randomBytes(4).toString('hex'),
  sleep: (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds)),
})

/**
 * Validates the configuration, proves and takes over the delegated subtree, and reaps leftover
 * child cgroups. Any failure throws: there is no uncontained fallback.
 */
export const createDelegatedCgroupProcess = async (
  config: DelegatedCgroupContainmentConfig,
  dependencies: Partial<DelegatedCgroupDependencies> = {}
): Promise<DelegatedCgroupProcessPort> => {
  const resolved = validateDelegatedConfig(config)
  const composed: DelegatedCgroupDependencies = { ...defaultDependencies(), ...dependencies }
  if (resolved.childIdentity !== null) {
    assertSeparatedFromRunner(resolved.childIdentity, composed.runnerIds())
  }
  for (const [label, path] of [
    ['node executable', resolved.nodeExecutable],
    ['preload', resolved.preloadPath],
    ...(resolved.childIdentity === null ? [] : [['setpriv', resolved.setprivPath] as const]),
  ] as const) {
    const readable = label === 'preload' ? composed.fs.exists(path) : composed.fs.isExecutable(path)
    if (!readable) throw unavailable(`${label} is not available at ${path}`)
  }
  const layout = establishLayout(resolved, composed)
  const port = new DelegatedCgroupProcess(resolved, composed, layout)
  await port.reapLeftovers()
  return port
}
