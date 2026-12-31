import { chmod, lstat, mkdir, mkdtemp, opendir, realpath, rm, stat } from 'node:fs/promises'
import { isAbsolute, join, relative } from 'node:path'

import type {
  BrokerPorts,
  DnsResolutionPort,
  NetworkExecutionPort,
  SensitiveValueContainmentPort,
} from '../brokers/types'
import type {
  ClockPort,
  ConcurrencyPort,
  HardQuotaScratchPort,
  RunnerConcurrencyLease,
  RunnerConcurrencyRequest,
  ScratchDirectory,
  ScratchUsage,
} from '../ports'

import { announceStandIn } from './announce'

/**
 * TD-046 S3: the ports the runner SERVICE owns locally (decision D5) -- everything the supervisor
 * needs that Core does not serve over the runner RPC. Each is the development counterpart of the
 * adapter Core composed while the runner lived in Core's process, moved here unchanged in
 * behaviour, and each announces what it bypasses.
 */

/** Per-installation concurrency inside this one runner process. */
export class LocalConcurrency implements ConcurrencyPort {
  private readonly active = new Map<string, number>()

  async acquire(request: RunnerConcurrencyRequest): Promise<RunnerConcurrencyLease | null> {
    const key = request.installationId
    const current = this.active.get(key) ?? 0
    if (current >= request.maximumConcurrent) {
      announceStandIn(
        'Runner service refused a concurrency lease using a process-local counter',
        'installation-wide concurrency arbitration across runner processes',
        { installation_id: key, active: current }
      )
      return null
    }
    this.active.set(key, current + 1)
    announceStandIn(
      'Runner service granted a concurrency lease that binds only this process',
      'installation-wide concurrency arbitration across runner processes',
      {
        installation_id: key,
        handler: request.handlerKey,
        maximum_concurrent: request.maximumConcurrent,
        active: current + 1,
      }
    )
    let released = false
    return {
      id: `runner-service-lease-${key}-${current + 1}`,
      renew: async () => true,
      release: async () => {
        if (released) return
        released = true
        const now = (this.active.get(key) ?? 1) - 1
        if (now <= 0) this.active.delete(key)
        else this.active.set(key, now)
      },
    }
  }
}

const isDirectChild = (root: string, candidate: string): boolean => {
  const path = relative(root, candidate)
  return path.length > 0 && !path.startsWith('..') && !isAbsolute(path) && !path.includes('/')
}

/** Walks the allocated tree. Telemetry only -- nothing here stops a write. */
const measureTree = async (root: string): Promise<ScratchUsage> => {
  let bytes = 0
  let files = 0
  const pending = [root]
  while (pending.length > 0) {
    const directory = pending.pop()
    if (directory === undefined) break
    let entries: Awaited<ReturnType<typeof opendir>>
    try {
      entries = await opendir(directory)
    } catch (error) {
      // Under identity separation (TD-046 S4) a child may close a directory it created (0700);
      // the runner holds no DAC override. Telemetry undercounts rather than fails.
      if ((error as NodeJS.ErrnoException).code === 'EACCES') continue
      throw error
    }
    for await (const entry of entries) {
      const path = join(directory, entry.name)
      const stat = await lstat(path)
      if (stat.isDirectory()) pending.push(path)
      else if (stat.isFile()) {
        files += 1
        bytes += stat.size
      }
    }
  }
  return { bytes, files }
}

/**
 * Development scratch that satisfies `HardQuotaScratchPort` structurally and does NOT enforce the
 * quota it is handed -- exactly the shortcut Core's `DevelopmentScratchSpace` took, now in the
 * runner's process. A plugin that fills it fills the host's filesystem; it announces itself on
 * every allocation (TD-046).
 */
/**
 * TD-046 S4: scratch shared with a child that runs under its own identity. The scratch root is
 * prepared by the host ceremony as `sara-plugin-runner:sara-plugin` mode 2710 (setgid, group may
 * only traverse), so each attempt directory the runner creates inherits the child's group and is
 * opened to it (2770) -- and to nobody else. What the child leaves behind belongs to the child uid,
 * so `reap` removes it AS the child before the runner removes the directory itself.
 */
export interface ScratchChildAccess {
  readonly gid: number
  readonly reap: (directory: string) => Promise<void>
}

const SCRATCH_ROOT_MODE = 0o2710
const SCRATCH_ATTEMPT_MODE = 0o2770

export class LocalScratchSpace implements HardQuotaScratchPort {
  private readonly live = new Set<string>()

  constructor(
    private readonly configuredRoot: string,
    private readonly childAccess: ScratchChildAccess | null = null
  ) {
    if (!isAbsolute(configuredRoot)) throw new Error('Scratch root must be an absolute path.')
  }

  /** Fails closed unless the ceremony-prepared root has exactly the shape described above. */
  private async assertSharedRoot(root: string, access: ScratchChildAccess): Promise<void> {
    const info = await stat(root)
    const runnerUid = process.geteuid?.() ?? -1
    if (
      !info.isDirectory() ||
      info.uid !== runnerUid ||
      info.gid !== access.gid ||
      (info.mode & 0o7777) !== SCRATCH_ROOT_MODE
    ) {
      throw new Error(
        'Scratch root must be a directory owned by the runner, group of the child identity, mode 2710.'
      )
    }
  }

  async allocateEnforced(input: {
    readonly attemptId: string
    readonly quotaBytes: number
    readonly quotaFiles: number
  }): Promise<ScratchDirectory> {
    if (this.childAccess === null) {
      await mkdir(this.configuredRoot, { recursive: true, mode: 0o700 })
    }
    const root = await realpath(this.configuredRoot)
    if (this.childAccess !== null) await this.assertSharedRoot(root, this.childAccess)
    const safeAttempt = input.attemptId.replace(/[^A-Za-z0-9_-]/gu, '_').slice(0, 80)
    const path = await mkdtemp(join(root, `${safeAttempt}-`))
    if (!isDirectChild(root, path)) throw new Error('Scratch directory escaped its root.')
    if (this.childAccess !== null) {
      await chmod(path, SCRATCH_ATTEMPT_MODE)
      if ((await stat(path)).gid !== this.childAccess.gid) {
        await rm(path, { recursive: true, force: true })
        throw new Error('Scratch directory did not inherit the child group.')
      }
    }
    this.live.add(path)
    announceStandIn(
      'Runner service allocated an unenforced scratch directory',
      'hard-quota scratch (no byte or inode limit is established)',
      {
        attempt_id: input.attemptId,
        requested_quota_bytes: input.quotaBytes,
        requested_quota_files: input.quotaFiles,
        enforced: false,
        path,
      }
    )
    let cleaned = false
    return {
      path,
      measureUsage: () => measureTree(path),
      cleanup: async (): Promise<void> => {
        if (cleaned) return
        if (!this.live.has(path)) throw new Error('Scratch directory is not owned by this runner.')
        if (this.childAccess !== null) await this.childAccess.reap(path)
        await rm(path, { recursive: true, force: true })
        this.live.delete(path)
        cleaned = true
      },
    }
  }
}

class UncomposedCapabilityAuthorityError extends Error {
  readonly name = 'UncomposedCapabilityAuthorityError'

  constructor(capability: string) {
    super(`No ${capability} authority is composed in this runner.`)
  }
}

/**
 * Tracks the secret plaintexts issued during this process so a request carrying one back is
 * refused. Core serves no secret plaintext over the RPC before S4, so the set stays empty; it is
 * real logic because an always-"safe" containment port is the one stand-in that would turn
 * dangerous the moment a secret adapter is composed above it.
 */
class ProcessSensitiveValueTracker implements SensitiveValueContainmentPort {
  private readonly values = new Set<string>()

  async assertRequestSafe(request: unknown): Promise<boolean> {
    if (this.values.size === 0) return true
    const serialized = JSON.stringify(request)
    for (const value of this.values) {
      if (value.length > 0 && serialized.includes(value)) return false
    }
    return true
  }

  async register(values: readonly string[]): Promise<void> {
    for (const value of values) this.values.add(value)
  }
}

export type RunnerLocalBrokerPorts = Pick<
  BrokerPorts,
  'dns' | 'network' | 'clock' | 'sensitiveValues'
>

/** DNS and egress have no authority composed (fail closed); clock and the fence are real. */
export const createLocalBrokerPorts = (clock: ClockPort): RunnerLocalBrokerPorts => {
  const dns: DnsResolutionPort = {
    resolve: async () => {
      throw new UncomposedCapabilityAuthorityError('DNS resolution')
    },
  }
  const network: NetworkExecutionPort = {
    execute: async () => {
      throw new UncomposedCapabilityAuthorityError('egress network')
    },
  }
  return {
    dns,
    network,
    clock: { now: () => clock.now() },
    sensitiveValues: new ProcessSensitiveValueTracker(),
  }
}
