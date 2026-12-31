import {
  accessSync,
  constants as fsConstants,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmdirSync,
  watch,
  writeFileSync,
} from 'node:fs'

/**
 * TD-046 S1: the narrow cgroup v2 filesystem surface the kernel-contained process port uses.
 * Injected so the unit suite runs against a fake cgroupfs; the real one is `NodeCgroupFs`.
 *
 * Reads are synchronous on purpose: `memory.events` is read from inside an inotify callback, and
 * the scope's cgroup can be removed by systemd a few milliseconds after its last process exits.
 * Deferring the read to a later tick is what would lose the `oom_kill` evidence.
 */
export interface CgroupFs {
  exists(path: string): boolean
  /** Returns null when the file does not exist (the cgroup is gone), throws on any other error. */
  readText(path: string): string | null
  writeText(path: string, text: string): void
  isExecutable(path: string): boolean
  /** Watches a cgroup interface file for kernel change notifications; null when unsupported. */
  watch(path: string, onChange: () => void): { close(): void } | null
}

const isGone = (error: unknown): boolean => {
  const code = (error as NodeJS.ErrnoException).code
  return code === 'ENOENT' || code === 'ENODEV' || code === 'ENOTDIR'
}

export class NodeCgroupFs implements CgroupFs {
  exists(path: string): boolean {
    return existsSync(path)
  }

  readText(path: string): string | null {
    try {
      return readFileSync(path, 'utf8')
    } catch (error) {
      if (isGone(error)) return null
      throw error
    }
  }

  writeText(path: string, text: string): void {
    writeFileSync(path, text, { flag: 'w' })
  }

  isExecutable(path: string): boolean {
    try {
      accessSync(path, fsConstants.X_OK)
      return true
    } catch {
      return false
    }
  }

  watch(path: string, onChange: () => void): { close(): void } | null {
    try {
      const watcher = watch(path, { persistent: false }, () => onChange())
      watcher.on('error', () => watcher.close())
      return watcher
    } catch {
      return null
    }
  }
}

/**
 * TD-046 S4: the extra cgroupfs surface a runner needs when it OWNS a delegated subtree (systemd
 * `Delegate=yes`) instead of asking the system manager for scopes: create and remove child cgroups,
 * list them, and check write access before the first write.
 */
export interface DelegatedCgroupFs extends CgroupFs {
  isWritable(path: string): boolean
  /** Creates one directory (never recursive); an existing directory is not an error. */
  makeDirectory(path: string): void
  /** rmdir; false when it is already gone, throws on anything else (EBUSY: still populated). */
  removeDirectory(path: string): boolean
  /** Names of the sub-directories (child cgroups); null when the directory is gone. */
  listDirectories(path: string): string[] | null
}

export class NodeDelegatedCgroupFs extends NodeCgroupFs implements DelegatedCgroupFs {
  isWritable(path: string): boolean {
    try {
      accessSync(path, fsConstants.W_OK)
      return true
    } catch {
      return false
    }
  }

  makeDirectory(path: string): void {
    try {
      mkdirSync(path, { mode: 0o755 })
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
    }
  }

  removeDirectory(path: string): boolean {
    try {
      rmdirSync(path)
      return true
    } catch (error) {
      if (isGone(error)) return false
      throw error
    }
  }

  listDirectories(path: string): string[] | null {
    try {
      return readdirSync(path, { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .map((entry) => entry.name)
    } catch (error) {
      if (isGone(error)) return null
      throw error
    }
  }
}

/** Parses a flat-keyed cgroup file (`memory.events`, `pids.events`) into counters. */
export const parseFlatKeyed = (text: string): ReadonlyMap<string, number> => {
  const counters = new Map<string, number>()
  for (const line of text.split('\n')) {
    const match = /^([a-z_]+) (\d+)$/u.exec(line.trim())
    if (match?.[1] !== undefined && match[2] !== undefined) {
      counters.set(match[1], Number(match[2]))
    }
  }
  return counters
}

export const parseCgroupProcs = (text: string): readonly number[] =>
  text
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => /^\d+$/u.test(line))
    .map(Number)

/**
 * Observes one scope's cgroup: caches the highest `oom_kill` and `pids` `max` counters the kernel
 * reported while the cgroup existed, and kills every process in it through `cgroup.kill`.
 */
export class ScopeCgroupMonitor {
  private established = false
  private oomKills: number | null = null
  private tasksLimitHits: number | null = null
  private watcher: { close(): void } | null = null

  constructor(
    private readonly fs: CgroupFs,
    readonly path: string
  ) {}

  get wasEstablished(): boolean {
    return this.established
  }

  get observedOomKills(): number | null {
    return this.oomKills
  }

  get observedTasksLimitHits(): number | null {
    return this.tasksLimitHits
  }

  /** Samples the counters; returns whether the cgroup currently exists. */
  sample(): boolean {
    const memory = this.fs.readText(`${this.path}/memory.events`)
    if (memory === null) return false
    this.established = true
    const oom = parseFlatKeyed(memory).get('oom_kill')
    if (oom !== undefined) this.oomKills = Math.max(this.oomKills ?? 0, oom)
    const pids = this.fs.readText(`${this.path}/pids.events`)
    if (pids !== null) {
      const max = parseFlatKeyed(pids).get('max')
      if (max !== undefined) this.tasksLimitHits = Math.max(this.tasksLimitHits ?? 0, max)
    }
    if (this.watcher === null) {
      this.watcher = this.fs.watch(`${this.path}/memory.events`, () => {
        try {
          this.sample()
        } catch {
          // A read racing the cgroup's removal is not evidence either way.
        }
      })
    }
    return true
  }

  /** Current processes, or null when the cgroup no longer exists. */
  procs(): readonly number[] | null {
    const text = this.fs.readText(`${this.path}/cgroup.procs`)
    return text === null ? null : parseCgroupProcs(text)
  }

  /**
   * Writes `1` to `cgroup.kill`: SIGKILL to every process in the cgroup and its descendants, in
   * one kernel operation that a double-forked, `setsid` grandchild cannot escape. Returns false
   * when the cgroup no longer exists.
   */
  killAll(): boolean {
    if (!this.fs.exists(this.path)) return false
    try {
      this.fs.writeText(`${this.path}/cgroup.kill`, '1')
      return true
    } catch (error) {
      if (isGone(error)) return false
      throw error
    }
  }

  close(): void {
    this.watcher?.close()
    this.watcher = null
  }
}
