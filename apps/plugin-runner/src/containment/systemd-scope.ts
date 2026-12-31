import { execFile, spawn, type ChildProcess, type SpawnOptions } from 'node:child_process'
import { randomBytes } from 'node:crypto'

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
import { NodeCgroupFs, ScopeCgroupMonitor, type CgroupFs } from './cgroup'

/**
 * TD-046 S1: kernel-bound containment for plugin children.
 *
 * Every child is started as `systemd-run --scope … -- <node> <args>`: systemd-run asks the system
 * manager for a transient scope unit with the limits below, moves itself into the scope's cgroup,
 * and only then execs Node. A child therefore never runs a single instruction outside its cgroup;
 * if the scope cannot be created, systemd-run exits without exec'ing anything.
 *
 * - `MemoryMax` + `MemorySwapMax=0`: the kernel OOM-kills inside the scope; the counter in the
 *   scope's `memory.events` (`oom_kill`) is the only memory-fault evidence the protocol accepts.
 * - `TasksMax`: bounds processes *and threads*; a fork loop fails with EAGAIN at the limit.
 * - `CPUQuota`, `RuntimeMaxSec`: CPU share and a kernel-side lifetime backstop that holds even
 *   when this runner crashes and nobody reaps the scope.
 * - Termination writes `cgroup.kill`, which a `setsid` double-forked grandchild cannot escape.
 * - `wait()` resolves only after the main process exited, every process in the cgroup was killed,
 *   the cgroup is gone and systemd no longer knows the unit. Evidence says whether that happened.
 *
 * Opt-in only (`SARA_PLUGIN_CHILD_CONTAINMENT=systemd-scope` in the runner host). There is no
 * fallback: when requested but unavailable, `createSystemdScopeProcess` throws before any spawn.
 */

export type ScopeUnitPrefix = 'sara-plugin-' | 'sara-plugin-test-'

export interface ScopeLimits {
  readonly memoryMaxBytes: number
  readonly tasksMax: number
  readonly cpuQuotaPercent: number
  readonly runtimeMaxSec: number
}

export interface SystemdScopeContainmentConfig {
  /** Absolute path of the only executable a child may be (the runner's Node). */
  readonly nodeExecutable: string
  /** `sara-plugin-` for runners; `sara-plugin-test-` for the host-gated test suite only. */
  readonly unitPrefix: ScopeUnitPrefix
  /** Identifies this runner's scopes; only scopes carrying it are reaped at start. */
  readonly ownerKey: string
  readonly limits: ScopeLimits
  readonly systemdRunPath?: string
  readonly systemctlPath?: string
  readonly cgroupRoot?: string
  /** Bound on proving the scope empty and gone after the main process exited. */
  readonly settleTimeoutMs?: number
  readonly pollIntervalMs?: number
}

export interface CommandResult {
  readonly code: number | null
  readonly stdout: string
}

export interface SystemdScopeDependencies {
  readonly fs: CgroupFs
  /** Always invoked with `shell: false` and an argv array. */
  readonly spawnChild: (
    file: string,
    args: readonly string[],
    options: SpawnOptions
  ) => ChildProcess
  readonly runCommand: (file: string, args: readonly string[]) => Promise<CommandResult>
  readonly effectiveUid: () => number
  readonly randomSuffix: () => string
  readonly sleep: (milliseconds: number) => Promise<void>
}

export class ChildContainmentUnavailableError extends Error {
  constructor(reason: string, mechanism: 'systemd-scope' | 'delegated-cgroup' = 'systemd-scope') {
    super(`Plugin child containment (${mechanism}) is unavailable: ${reason}`)
    this.name = 'ChildContainmentUnavailableError'
  }
}

export const SCOPE_SLICE = 'system.slice'
const DEFAULT_SYSTEMD_RUN = '/usr/bin/systemd-run'
const DEFAULT_SYSTEMCTL = '/usr/bin/systemctl'
const DEFAULT_CGROUP_ROOT = '/sys/fs/cgroup'
const DEFAULT_SETTLE_TIMEOUT_MS = 5_000
const DEFAULT_POLL_INTERVAL_MS = 20
const MIB = 1024 * 1024

interface LimitBounds {
  readonly memoryMaxBytes: readonly [number, number]
  readonly tasksMax: readonly [number, number]
  readonly cpuQuotaPercent: readonly [number, number]
  readonly runtimeMaxSec: readonly [number, number]
}

const RUNNER_BOUNDS: LimitBounds = {
  memoryMaxBytes: [32 * MIB, 4096 * MIB],
  tasksMax: [8, 4096],
  cpuQuotaPercent: [1, 1600],
  runtimeMaxSec: [1, 3600],
}

/** Host-safety rule for this production host: test scopes stay small and short-lived. */
const TEST_BOUNDS: LimitBounds = {
  memoryMaxBytes: [32 * MIB, 128 * MIB],
  tasksMax: [8, 32],
  cpuQuotaPercent: [1, 100],
  runtimeMaxSec: [1, 60],
}

const OWNER_KEY = /^[a-z0-9]{1,16}$/u
const ATTEMPT_PART = /^[A-Za-z0-9-]{1,64}$/u

const requireAbsolute = (label: string, path: string): void => {
  if (!path.startsWith('/') || path.includes('\0')) {
    throw new ChildContainmentUnavailableError(`${label} must be an absolute path`)
  }
}

interface ResolvedConfig {
  readonly nodeExecutable: string
  readonly unitPrefix: ScopeUnitPrefix
  readonly ownerKey: string
  readonly limits: ScopeLimits
  readonly systemdRunPath: string
  readonly systemctlPath: string
  readonly cgroupRoot: string
  readonly settleTimeoutMs: number
  readonly pollIntervalMs: number
}

const checkLimits = (limits: ScopeLimits, bounds: LimitBounds): void => {
  for (const key of Object.keys(bounds) as (keyof ScopeLimits)[]) {
    const value = limits[key]
    const [minimum, maximum] = bounds[key]
    if (!Number.isSafeInteger(value) || value < minimum || value > maximum) {
      throw new ChildContainmentUnavailableError(
        `limit ${key} must be an integer in [${minimum}, ${maximum}]`
      )
    }
  }
}

/** TD-046 S4: the same per-child bounds for the delegated-cgroup backend (runner limits). */
export const checkRunnerChildLimits = (limits: ScopeLimits): void =>
  checkLimits(limits, RUNNER_BOUNDS)

export const validateScopeConfig = (config: SystemdScopeContainmentConfig): ResolvedConfig => {
  if (config.unitPrefix !== 'sara-plugin-' && config.unitPrefix !== 'sara-plugin-test-') {
    throw new ChildContainmentUnavailableError('unit prefix is not an allowed sara-plugin prefix')
  }
  if (!OWNER_KEY.test(config.ownerKey)) {
    throw new ChildContainmentUnavailableError('owner key must match [a-z0-9]{1,16}')
  }
  checkLimits(
    config.limits,
    config.unitPrefix === 'sara-plugin-test-' ? TEST_BOUNDS : RUNNER_BOUNDS
  )
  const resolved: ResolvedConfig = {
    nodeExecutable: config.nodeExecutable,
    unitPrefix: config.unitPrefix,
    ownerKey: config.ownerKey,
    limits: { ...config.limits },
    systemdRunPath: config.systemdRunPath ?? DEFAULT_SYSTEMD_RUN,
    systemctlPath: config.systemctlPath ?? DEFAULT_SYSTEMCTL,
    cgroupRoot: config.cgroupRoot ?? DEFAULT_CGROUP_ROOT,
    settleTimeoutMs: config.settleTimeoutMs ?? DEFAULT_SETTLE_TIMEOUT_MS,
    pollIntervalMs: config.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS,
  }
  requireAbsolute('node executable', resolved.nodeExecutable)
  requireAbsolute('systemd-run', resolved.systemdRunPath)
  requireAbsolute('systemctl', resolved.systemctlPath)
  requireAbsolute('cgroup root', resolved.cgroupRoot)
  for (const [label, value, maximum] of [
    ['settle timeout', resolved.settleTimeoutMs, 60_000],
    ['poll interval', resolved.pollIntervalMs, 1_000],
  ] as const) {
    if (!Number.isSafeInteger(value) || value < 1 || value > maximum) {
      throw new ChildContainmentUnavailableError(`${label} must be an integer in [1, ${maximum}]`)
    }
  }
  return resolved
}

/** The exact systemd-run argv (after the executable) for one child. Never passed to a shell. */
export const buildSystemdRunArguments = (
  config: Pick<ResolvedConfig, 'limits'>,
  unit: string,
  request: ChildSpawnRequest
): string[] => [
  '--scope',
  '--collect',
  '--quiet',
  `--unit=${unit}`,
  `--slice=${SCOPE_SLICE}`,
  '--property',
  `MemoryMax=${config.limits.memoryMaxBytes}`,
  '--property',
  'MemorySwapMax=0',
  '--property',
  `TasksMax=${config.limits.tasksMax}`,
  '--property',
  `CPUQuota=${config.limits.cpuQuotaPercent}%`,
  '--property',
  `RuntimeMaxSec=${config.limits.runtimeMaxSec}`,
  '--property',
  'OOMPolicy=stop',
  '--',
  request.executable,
  ...request.arguments,
]

export const scopeCgroupPath = (cgroupRoot: string, unit: string): string =>
  `${cgroupRoot}/${SCOPE_SLICE}/${unit}.scope`

const unitGone = async (
  config: ResolvedConfig,
  dependencies: SystemdScopeDependencies,
  unit: string
): Promise<boolean> => {
  const result = await dependencies.runCommand(config.systemctlPath, [
    'show',
    '--property=LoadState',
    '--value',
    '--',
    `${unit}.scope`,
  ])
  return result.code === 0 && result.stdout.trim() === 'not-found'
}

/**
 * Kills everything in the scope and waits until its cgroup is gone and systemd no longer knows
 * the unit. Returns false when that could not be proven within the bound.
 */
const settleScope = async (
  config: ResolvedConfig,
  dependencies: SystemdScopeDependencies,
  monitor: ScopeCgroupMonitor,
  unit: string
): Promise<boolean> => {
  const deadline = Date.now() + config.settleTimeoutMs
  for (;;) {
    let procs: readonly number[] | null = null
    try {
      monitor.sample()
      procs = monitor.procs()
      if (procs !== null && procs.length > 0) monitor.killAll()
    } catch {
      procs = [] // unreadable is not proof of absence; keep polling until the bound
    }
    if (procs === null && (await unitGone(config, dependencies, unit))) return true
    if (Date.now() >= deadline) return false
    await dependencies.sleep(config.pollIntervalMs)
  }
}

class SystemdScopeChildHandle implements ChildProcessHandle, ChildContainmentPort {
  readonly pid: number
  readonly input: ChildProcessHandle['input']
  readonly resultOutput: ChildProcessHandle['resultOutput']
  readonly logOutput: ChildProcessHandle['logOutput']
  readonly capabilityRequests: ChildProcessHandle['capabilityRequests']
  readonly capabilityResponses: ChildProcessHandle['capabilityResponses']
  readonly containment: ChildContainmentPort = this
  private readonly monitor: ScopeCgroupMonitor
  private readonly sampler: ReturnType<typeof setInterval>
  private settled = false
  private readonly exited: Promise<ChildExit>

  constructor(
    private readonly inner: NodeChildHandle,
    private readonly config: ResolvedConfig,
    private readonly dependencies: SystemdScopeDependencies,
    readonly unit: string
  ) {
    this.pid = inner.pid
    this.input = inner.input
    this.resultOutput = inner.resultOutput
    this.logOutput = inner.logOutput
    this.capabilityRequests = inner.capabilityRequests
    this.capabilityResponses = inner.capabilityResponses
    this.monitor = new ScopeCgroupMonitor(dependencies.fs, scopeCgroupPath(config.cgroupRoot, unit))
    this.sampler = setInterval(() => this.sampleQuietly(), config.pollIntervalMs)
    this.sampler.unref()
    this.sampleQuietly()
    const settle = async (): Promise<void> => {
      clearInterval(this.sampler)
      try {
        this.settled = await settleScope(config, dependencies, this.monitor, unit)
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

  private sampleQuietly(): void {
    try {
      this.monitor.sample()
    } catch {
      // Sampling is best-effort telemetry between the authoritative reads in settleScope.
    }
  }

  wait(): Promise<ChildExit> {
    return this.exited
  }

  killProcessGroup(signal: ProcessTerminationSignal): void {
    if (signal === 'SIGKILL') {
      let killed = false
      try {
        killed = this.monitor.killAll()
      } catch {
        killed = false
      }
      // Before the scope exists the child is still systemd-run in its own session: the process
      // group is exactly that process, and nothing has been exec'd yet.
      if (!killed) this.inner.killProcessGroup('SIGKILL')
      return
    }
    this.inner.killProcessGroup(signal)
  }

  async evidence(): Promise<ChildContainmentEvidence> {
    await this.exited.catch(() => undefined)
    return {
      mechanism: 'systemd-scope',
      unit: `${this.unit}.scope`,
      established: this.monitor.wasEstablished,
      oomKills: this.monitor.observedOomKills,
      tasksLimitHits: this.monitor.observedTasksLimitHits,
      settled: this.settled,
    }
  }
}

class SystemdScopeProcess implements ProcessPort {
  constructor(
    private readonly config: ResolvedConfig,
    private readonly dependencies: SystemdScopeDependencies
  ) {}

  get unitPattern(): string {
    return `${this.config.unitPrefix}${this.config.ownerKey}-*`
  }

  spawn(request: ChildSpawnRequest): ChildProcessHandle {
    if (request.executable !== this.config.nodeExecutable) {
      throw new Error('Executable is not allowlisted')
    }
    const attempt = request.environment['SARA_PLUGIN_ATTEMPT_ID']
    const attemptPart = attempt !== undefined && ATTEMPT_PART.test(attempt) ? attempt : 'attempt'
    const suffix = this.dependencies.randomSuffix()
    if (!/^[a-f0-9]{8}$/u.test(suffix)) throw new Error('Scope suffix is invalid')
    const unit = `${this.config.unitPrefix}${this.config.ownerKey}-${attemptPart}-${suffix}`
    const child = this.dependencies.spawnChild(
      this.config.systemdRunPath,
      buildSystemdRunArguments(this.config, unit, request),
      {
        cwd: request.cwd,
        detached: true,
        env: { ...request.environment },
        shell: false,
        stdio: ['pipe', 'pipe', 'pipe', 'pipe', 'pipe'],
        windowsHide: true,
      }
    )
    return new SystemdScopeChildHandle(
      new NodeChildHandle(child),
      this.config,
      this.dependencies,
      unit
    )
  }

  /** Units of this owner that systemd currently knows (any state). */
  async listOwnedUnits(): Promise<string[]> {
    const result = await this.dependencies.runCommand(this.config.systemctlPath, [
      'list-units',
      '--type=scope',
      '--all',
      '--plain',
      '--no-legend',
      '--no-pager',
      '--',
      `${this.unitPattern}.scope`,
    ])
    if (result.code !== 0) {
      throw new ChildContainmentUnavailableError('systemctl could not list scope units')
    }
    const prefix = `${this.config.unitPrefix}${this.config.ownerKey}-`
    return result.stdout
      .split('\n')
      .map((line) => line.trim().split(/\s+/u)[0] ?? '')
      .filter((name) => name.startsWith(prefix) && name.endsWith('.scope'))
      .map((name) => name.slice(0, -'.scope'.length))
      .filter((name) => /^[A-Za-z0-9-]+$/u.test(name))
  }

  /** Kills and waits out every leftover scope of this owner; throws when one remains. */
  async reapLeftovers(): Promise<number> {
    const leftovers = await this.listOwnedUnits()
    const results = await Promise.all(
      leftovers.map((unit) =>
        settleScope(
          this.config,
          this.dependencies,
          new ScopeCgroupMonitor(
            this.dependencies.fs,
            scopeCgroupPath(this.config.cgroupRoot, unit)
          ),
          unit
        )
      )
    )
    if (results.some((settled) => !settled) || (await this.listOwnedUnits()).length > 0) {
      throw new ChildContainmentUnavailableError('leftover plugin scopes could not be reaped')
    }
    return leftovers.length
  }
}

export type SystemdScopeProcessPort = ProcessPort & {
  readonly unitPattern: string
  listOwnedUnits(): Promise<string[]>
  reapLeftovers(): Promise<number>
}

const REQUIRED_CONTROLLERS = ['memory', 'pids', 'cpu'] as const

const probeHost = (config: ResolvedConfig, dependencies: SystemdScopeDependencies): void => {
  if (dependencies.effectiveUid() !== 0) {
    throw new ChildContainmentUnavailableError(
      'the runner is not root; transient system scopes need the system manager'
    )
  }
  for (const [label, path] of [
    ['systemd-run', config.systemdRunPath],
    ['systemctl', config.systemctlPath],
    ['node executable', config.nodeExecutable],
  ] as const) {
    if (!dependencies.fs.isExecutable(path)) {
      throw new ChildContainmentUnavailableError(`${label} is not executable at ${path}`)
    }
  }
  const controllers = dependencies.fs.readText(`${config.cgroupRoot}/cgroup.controllers`)
  if (controllers === null) {
    throw new ChildContainmentUnavailableError('no cgroup v2 hierarchy at the cgroup root')
  }
  const sliceControl = dependencies.fs.readText(
    `${config.cgroupRoot}/${SCOPE_SLICE}/cgroup.subtree_control`
  )
  for (const controller of REQUIRED_CONTROLLERS) {
    const enabled = (text: string | null) => text?.split(/\s+/u).includes(controller) === true
    if (!enabled(controllers) || !enabled(sliceControl)) {
      throw new ChildContainmentUnavailableError(
        `cgroup controller ${controller} is not delegated to ${SCOPE_SLICE}`
      )
    }
  }
  if (!dependencies.fs.exists(`${config.cgroupRoot}/${SCOPE_SLICE}/cgroup.kill`)) {
    throw new ChildContainmentUnavailableError('the kernel does not provide cgroup.kill')
  }
}

const defaultDependencies = (): SystemdScopeDependencies => ({
  fs: new NodeCgroupFs(),
  spawnChild: (file, args, options) => spawn(file, [...args], { ...options, shell: false }),
  runCommand: (file, args) =>
    new Promise((resolve) => {
      execFile(
        file,
        [...args],
        { shell: false, timeout: 10_000, maxBuffer: 1024 * 1024, env: { LANG: 'C' } },
        (error, stdout) => {
          const code = error === null ? 0 : typeof error.code === 'number' ? error.code : null
          resolve({ code, stdout: String(stdout) })
        }
      )
    }),
  effectiveUid: () => (typeof process.geteuid === 'function' ? process.geteuid() : -1),
  randomSuffix: () => randomBytes(4).toString('hex'),
  sleep: (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds)),
})

/**
 * Validates the configuration, proves the host can contain a child (root, systemd-run, cgroup v2
 * with memory/pids/cpu delegated to system.slice, cgroup.kill), and reaps this owner's leftover
 * scopes. Any failure throws: there is no uncontained fallback.
 */
export const createSystemdScopeProcess = async (
  config: SystemdScopeContainmentConfig,
  dependencies: Partial<SystemdScopeDependencies> = {}
): Promise<SystemdScopeProcessPort> => {
  const resolved = validateScopeConfig(config)
  const composed: SystemdScopeDependencies = { ...defaultDependencies(), ...dependencies }
  probeHost(resolved, composed)
  const port = new SystemdScopeProcess(resolved, composed)
  await port.reapLeftovers()
  return port
}
