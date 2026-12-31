import { spawn } from 'node:child_process'
import { appendFileSync, readFileSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import type { DelegatedCgroupFs } from '../../src/containment/cgroup'
import type { ChildIdentity, RunnerIds } from '../../src/containment/child-identity'
import {
  buildChildCommand,
  childLimitWrites,
  cpuMax,
  createDelegatedCgroupProcess,
  parseUnifiedCgroup,
  type DelegatedCgroupContainmentConfig,
  type DelegatedCgroupDependencies,
} from '../../src/containment/delegated-cgroup'
import { ChildContainmentUnavailableError } from '../../src/containment/systemd-scope'
import type { ChildSpawnRequest } from '../../src/ports'
import { executeChildInvocation } from '../../src/protocol'
import { executionPorts, fixturePath, invocation } from '../helpers'

// TD-046 S4 unit suite: the delegated-cgroup process port against a fake cgroupfs. The children in
// the ordering cases are REAL Node processes running the real runner preload
// (src/containment/child-preload.mjs); only the cgroup tree is fake. Nothing here writes to
// /sys/fs/cgroup or switches users; the host-gated proof lives in runner-identity.host.test.ts.

const ROOT = '/fake/cgroup'
const SERVICE = '/system.slice/sara-plugin-runner-dev-preview.service'
const SERVICE_DIR = `${ROOT}${SERVICE}`
const MIB = 1024 * 1024
const PRELOAD = resolve(__dirname, '../../src/containment/child-preload.mjs')
const RUNNER: RunnerIds = { uid: 990, euid: 990, gid: 990, egid: 990 }
const CHILD: ChildIdentity = { user: 'sara-plugin', uid: 991, gid: 991 }
const LIMITS = {
  memoryMaxBytes: 64 * MIB,
  tasksMax: 16,
  cpuQuotaPercent: 50,
  runtimeMaxSec: 30,
}

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

/**
 * A delegated service cgroup in memory. Placing a pid (writing a child's cgroup.procs) also moves
 * it for `processCgroup`, like the kernel does; `cgroup.kill` SIGKILLs the placed real processes.
 */
class FakeDelegation implements DelegatedCgroupFs {
  readonly directories = new Set<string>([SERVICE_DIR])
  readonly writes: Array<{ path: string; text: string }> = []
  readonly membership = new Map<number | 'self', string>()
  readonly placed = new Map<string, Set<number>>()
  readonly executables = new Set([process.execPath, '/usr/bin/setpriv'])
  readonly writable = new Set([
    `${SERVICE_DIR}/cgroup.procs`,
    `${SERVICE_DIR}/cgroup.subtree_control`,
  ])
  controllers = 'cpuset cpu io memory pids'
  serviceProcs = '4242\n'
  /** Written into the ordering log at the moment a pid is placed. */
  orderLog: string | null = null
  failPlacement = false
  oomKills = 0

  constructor(own: string = SERVICE) {
    this.membership.set('self', own)
  }

  exists(path: string): boolean {
    if (path === PRELOAD || path.endsWith('.mjs')) return true
    if (path.endsWith('/cgroup.kill')) return this.directories.has(path.slice(0, -12))
    return this.directories.has(path)
  }

  readText(path: string): string | null {
    if (path === `${SERVICE_DIR}/cgroup.controllers`) return this.controllers
    if (path === `${SERVICE_DIR}/cgroup.procs`) return this.serviceProcs
    const directory = path.slice(0, path.lastIndexOf('/'))
    if (!this.directories.has(directory)) return null
    const pids = [...(this.placed.get(directory) ?? [])].filter(alive)
    if (path.endsWith('/cgroup.procs')) return pids.map((pid) => `${pid}\n`).join('')
    if (path.endsWith('/memory.events')) return `oom 0\noom_kill ${this.oomKills}\n`
    if (path.endsWith('/pids.events')) return 'max 0\n'
    return ''
  }

  writeText(path: string, text: string): void {
    this.writes.push({ path, text })
    const directory = path.slice(0, path.lastIndexOf('/'))
    if (!this.directories.has(directory)) throw Object.assign(new Error('gone'), { code: 'ENOENT' })
    if (path.endsWith('/cgroup.procs')) {
      if (this.failPlacement && directory.includes('/plugins/')) {
        throw Object.assign(new Error('denied'), { code: 'EACCES' })
      }
      const pid = Number(text)
      const relative = directory.slice(ROOT.length)
      if (pid === 4242) this.membership.set('self', relative)
      else this.membership.set(pid, relative)
      const set = this.placed.get(directory) ?? new Set<number>()
      set.add(pid)
      this.placed.set(directory, set)
      if (this.orderLog !== null) appendFileSync(this.orderLog, 'placed\n')
    }
    if (path.endsWith('/cgroup.kill')) {
      for (const pid of this.placed.get(directory) ?? []) {
        try {
          process.kill(pid, 'SIGKILL')
        } catch {
          // already gone
        }
      }
    }
  }

  isExecutable(path: string): boolean {
    return this.executables.has(path)
  }

  isWritable(path: string): boolean {
    return this.writable.has(path)
  }

  makeDirectory(path: string): void {
    this.directories.add(path)
  }

  removeDirectory(path: string): boolean {
    if (!this.directories.has(path)) return false
    if ([...(this.placed.get(path) ?? [])].some(alive)) {
      throw Object.assign(new Error('busy'), { code: 'EBUSY' })
    }
    this.directories.delete(path)
    return true
  }

  listDirectories(path: string): string[] | null {
    if (!this.directories.has(path)) return null
    return [...this.directories]
      .filter(
        (entry) => entry.startsWith(`${path}/`) && !entry.slice(path.length + 1).includes('/')
      )
      .map((entry) => entry.slice(path.length + 1))
  }

  watch(): null {
    return null
  }
}

const dependencies = (
  fs: FakeDelegation,
  overrides: Partial<DelegatedCgroupDependencies> = {}
): Partial<DelegatedCgroupDependencies> => ({
  fs,
  processCgroup: (pid) => {
    const path = fs.membership.get(pid)
    return path === undefined ? null : `0::${path}\n`
  },
  selfPid: () => 4242,
  runnerIds: () => RUNNER,
  randomSuffix: () => 'abcdef01',
  sleep: (milliseconds) => new Promise((done) => setTimeout(done, milliseconds)),
  ...overrides,
})

const config = (
  overrides: Partial<DelegatedCgroupContainmentConfig> = {}
): DelegatedCgroupContainmentConfig => ({
  nodeExecutable: process.execPath,
  preloadPath: PRELOAD,
  limits: LIMITS,
  childIdentity: null,
  cgroupRoot: ROOT,
  handshakeTimeoutMs: 5_000,
  settleTimeoutMs: 2_000,
  pollIntervalMs: 10,
  ...overrides,
})

const request = (
  entrypoint: string,
  environment: Record<string, string> = {}
): ChildSpawnRequest => ({
  executable: process.execPath,
  arguments: ['--max-old-space-size=64', entrypoint],
  cwd: fixturePath('.'),
  environment: { SARA_PLUGIN_ATTEMPT_ID: 'attempt-1', ...environment },
})

/**
 * The ordering detector: plugin code must not have run before the child was placed. Returns the
 * violation, or null when every `plugin` line follows a `placed` line.
 */
const orderingViolation = (log: string): string | null => {
  const lines = log.split('\n').filter((line) => line !== '')
  const plugin = lines.indexOf('plugin')
  if (plugin === -1) return null
  const placed = lines.indexOf('placed')
  return placed === -1 || placed > plugin ? 'plugin code ran before placement' : null
}

const temporary: string[] = []
afterEach(async () => {
  await Promise.all(temporary.splice(0).map((path) => rm(path, { recursive: true, force: true })))
})

const orderLog = async (): Promise<string> => {
  const directory = await mkdtemp(join(tmpdir(), 'plugin-runner-placement-'))
  temporary.push(directory)
  const path = join(directory, 'order.log')
  appendFileSync(path, '')
  return path
}

describe('delegated-cgroup: argv and limits', () => {
  it('drops the child with setpriv before Node and loads the runner preload first', () => {
    const command = buildChildCommand(
      {
        childIdentity: CHILD,
        setprivPath: '/usr/bin/setpriv',
        preloadPath: '/opt/r/child-preload.mjs',
      },
      request('/opt/sara/plugins/p/index.mjs')
    )
    expect(command).toEqual({
      file: '/usr/bin/setpriv',
      args: [
        '--reuid=991',
        '--regid=991',
        '--clear-groups',
        '--no-new-privs',
        '--inh-caps=-all',
        '--ambient-caps=-all',
        '--',
        process.execPath,
        '--import=file:///opt/r/child-preload.mjs',
        '--max-old-space-size=64',
        '/opt/sara/plugins/p/index.mjs',
      ],
    })
  })

  it('without an identity the child is Node itself, still preload-first', () => {
    const command = buildChildCommand(
      {
        childIdentity: null,
        setprivPath: '/usr/bin/setpriv',
        preloadPath: '/opt/r/child-preload.mjs',
      },
      request('/x/entry.mjs')
    )
    expect(command.file).toBe(process.execPath)
    expect(command.args[0]).toBe('--import=file:///opt/r/child-preload.mjs')
  })

  it('writes the S1 limit set into every child cgroup', () => {
    expect(childLimitWrites(LIMITS)).toEqual([
      ['memory.max', String(64 * MIB)],
      ['memory.swap.max', '0'],
      ['memory.oom.group', '1'],
      ['pids.max', '16'],
      ['cpu.max', '50000 100000'],
    ])
    expect(cpuMax(200)).toBe('200000 100000')
  })

  it('parses only a single unified cgroup line', () => {
    expect(parseUnifiedCgroup('0::/a/b\n')).toBe('/a/b')
    expect(parseUnifiedCgroup('1:name=systemd:/a\n0::/a\n')).toBeNull()
    expect(parseUnifiedCgroup(null)).toBeNull()
  })
})

describe('delegated-cgroup: taking over the delegated subtree', () => {
  it('moves itself into the runner leaf BEFORE enabling controllers, then creates plugins/', async () => {
    const fs = new FakeDelegation()
    const port = await createDelegatedCgroupProcess(config(), dependencies(fs))
    expect(port.layout).toEqual({
      root: SERVICE_DIR,
      relativeRoot: SERVICE,
      children: `${SERVICE_DIR}/plugins`,
    })
    expect(fs.writes).toEqual([
      { path: `${SERVICE_DIR}/runner/cgroup.procs`, text: '4242' },
      { path: `${SERVICE_DIR}/cgroup.subtree_control`, text: '+memory +pids +cpu' },
      { path: `${SERVICE_DIR}/plugins/cgroup.subtree_control`, text: '+memory +pids +cpu' },
    ])
  })

  it('accepts a runner that already sits in its leaf (no second move)', async () => {
    const fs = new FakeDelegation(`${SERVICE}/runner`)
    fs.makeDirectory(`${SERVICE_DIR}/runner`)
    await createDelegatedCgroupProcess(config(), dependencies(fs))
    expect(fs.writes.some((write) => write.path.endsWith('/runner/cgroup.procs'))).toBe(false)
  })

  const refusals: Array<[string, (fs: FakeDelegation) => Partial<DelegatedCgroupDependencies>]> = [
    ['a root runner', (fs) => dependencies(fs, { runnerIds: () => ({ ...RUNNER, euid: 0 }) })],
    [
      'a cgroup that is not a sara-plugin-runner service (e.g. the PM2 tmux scope)',
      (fs) => {
        fs.membership.set('self', '/user.slice/user-0.slice/' + 'user' + '@0.service/tmux-spawn-x.scope')
        return dependencies(fs)
      },
    ],
    [
      'a service cgroup shared with another process',
      (fs) => {
        fs.serviceProcs = '4242\n777\n'
        return dependencies(fs)
      },
    ],
    [
      'missing delegated controllers',
      (fs) => {
        fs.controllers = 'cpu io'
        return dependencies(fs)
      },
    ],
    [
      'a service cgroup that is not writable (no Delegate=yes)',
      (fs) => {
        fs.writable.clear()
        return dependencies(fs)
      },
    ],
  ]

  it.each(refusals)('refuses %s before writing anything', async (_label, arrange) => {
    const fs = new FakeDelegation()
    const deps = arrange(fs)
    await expect(createDelegatedCgroupProcess(config(), deps)).rejects.toBeInstanceOf(
      ChildContainmentUnavailableError
    )
    expect(fs.writes).toEqual([])
  })

  it('refuses a child identity that is the runner itself, or root', async () => {
    for (const identity of [
      { user: 'sara-plugin-runner', uid: RUNNER.uid, gid: 995 },
      { user: 'root', uid: 0, gid: 0 },
      { user: 'shared-group', uid: 991, gid: RUNNER.gid },
    ]) {
      const fs = new FakeDelegation()
      await expect(
        createDelegatedCgroupProcess(config({ childIdentity: identity }), dependencies(fs))
      ).rejects.toThrow(/identity/u)
      expect(fs.writes).toEqual([])
    }
  })

  it('reaps a leftover child cgroup and refuses a directory it did not create', async () => {
    const fs = new FakeDelegation()
    fs.makeDirectory(`${SERVICE_DIR}/plugins`)
    fs.makeDirectory(`${SERVICE_DIR}/plugins/c-old-12345678`)
    await createDelegatedCgroupProcess(config(), dependencies(fs))
    expect(fs.directories.has(`${SERVICE_DIR}/plugins/c-old-12345678`)).toBe(false)

    const foreign = new FakeDelegation()
    foreign.makeDirectory(`${SERVICE_DIR}/plugins`)
    foreign.makeDirectory(`${SERVICE_DIR}/plugins/not-ours`)
    await expect(createDelegatedCgroupProcess(config(), dependencies(foreign))).rejects.toThrow(
      /did not create/u
    )
  })
})

describe('delegated-cgroup: placement before plugin code (real child, real preload)', () => {
  it('positive pole: the child is placed, THEN plugin code runs; settled and removed', async () => {
    const fs = new FakeDelegation()
    const log = await orderLog()
    const port = await createDelegatedCgroupProcess(config(), dependencies(fs))
    fs.orderLog = log
    const child = port.spawn(
      request(fixturePath('placement-probe.mjs'), { SARA_TEST_ORDER_LOG: log })
    )
    expect(await child.placementSettled).toBe('placed')
    const exit = await child.wait()
    expect(exit).toEqual({ code: 0, signal: null })
    expect(readFileSync(log, 'utf8')).toBe('placed\nplugin\n')
    expect(orderingViolation(readFileSync(log, 'utf8'))).toBeNull()
    const evidence = await child.containment?.evidence()
    expect(evidence).toMatchObject({
      mechanism: 'delegated-cgroup',
      unit: `${SERVICE}/plugins/c-attempt-1-abcdef01`,
      established: true,
      oomKills: 0,
      settled: true,
    })
    expect(fs.directories.has(`${SERVICE_DIR}/plugins/c-attempt-1-abcdef01`)).toBe(false)
    const limitWrites = fs.writes
      .filter((write) => write.path.includes('/plugins/c-attempt-1-abcdef01/'))
      .map((write) => write.path.split('/').pop())
    // Limits first, placement after: the child never sits in an unlimited cgroup.
    expect(limitWrites).toEqual([
      'memory.max',
      'memory.swap.max',
      'memory.oom.group',
      'pids.max',
      'cpu.max',
      'cgroup.procs',
    ])
  })

  it('negative pole: a preload that does not wait lets plugin code run before placement', async () => {
    const fs = new FakeDelegation()
    const log = await orderLog()
    const port = await createDelegatedCgroupProcess(
      config({ preloadPath: fixturePath('no-wait-preload.mjs'), handshakeTimeoutMs: 1_500 }),
      dependencies(fs)
    )
    fs.orderLog = log
    const child = port.spawn(
      request(fixturePath('placement-probe.mjs'), {
        SARA_TEST_ORDER_LOG: log,
        SARA_TEST_LINGER: '1',
      })
    )
    expect(await child.placementSettled).toBe('failed')
    const exit = await child.wait()
    expect(exit.signal).toBe('SIGKILL')
    // The detector fires: this is exactly the ordering the runner preload exists to prevent.
    expect(orderingViolation(readFileSync(log, 'utf8'))).toBe('plugin code ran before placement')
    expect((await child.containment?.evidence())?.established).toBe(false)
  })

  it('a placement the kernel refuses kills the child before any plugin code', async () => {
    const fs = new FakeDelegation()
    fs.failPlacement = true
    const log = await orderLog()
    const port = await createDelegatedCgroupProcess(config(), dependencies(fs))
    const child = port.spawn(
      request(fixturePath('placement-probe.mjs'), { SARA_TEST_ORDER_LOG: log })
    )
    expect(await child.placementSettled).toBe('failed')
    const exit = await child.wait()
    expect(exit.code === 70 || exit.signal === 'SIGKILL').toBe(true)
    expect(readFileSync(log, 'utf8')).toBe('')
    const evidence = await child.containment?.evidence()
    expect(evidence).toMatchObject({ established: false, settled: true })
  })

  it('a placement that /proc does not confirm is treated as not placed', async () => {
    const fs = new FakeDelegation()
    const log = await orderLog()
    const port = await createDelegatedCgroupProcess(
      config(),
      dependencies(fs, {
        processCgroup: (pid) =>
          pid === 'self' ? `0::${SERVICE}/runner\n` : `0::${SERVICE}/runner\n`,
      })
    )
    const child = port.spawn(
      request(fixturePath('placement-probe.mjs'), { SARA_TEST_ORDER_LOG: log })
    )
    expect(await child.placementSettled).toBe('failed')
    await child.wait()
    expect(readFileSync(log, 'utf8')).toBe('')
  })

  it('a preload answered with anything but "placed" exits 70 before plugin code', async () => {
    const log = await orderLog()
    const child = spawn(
      process.execPath,
      [`--import=${PRELOAD}`, fixturePath('placement-probe.mjs')],
      {
        env: { SARA_TEST_ORDER_LOG: log },
        stdio: ['ignore', 'ignore', 'ignore', 'ignore', 'ignore', 'pipe'],
      }
    )
    const channel = (
      child.stdio as unknown as NodeJS.ReadWriteStream[]
    )[5] as NodeJS.ReadWriteStream
    channel.once('data', () => channel.write('nope\n'))
    const code = await new Promise<number | null>((done) => child.once('exit', done))
    expect(code).toBe(70)
    expect(readFileSync(log, 'utf8')).toBe('')
  })

  it('SIGKILL after placement is cgroup.kill; the protocol runs unchanged through the preload', async () => {
    const fs = new FakeDelegation()
    const port = await createDelegatedCgroupProcess(config(), dependencies(fs))
    const scratchPath = await mkdtemp(join(tmpdir(), 'plugin-runner-delegated-unit-'))
    temporary.push(scratchPath)
    const ports = executionPorts()
    const outcome = await executeChildInvocation({
      executable: process.execPath,
      entrypointPath: fixturePath('success.mjs'),
      bundleRoot: fixturePath('.'),
      scratchPath,
      invocation: invocation(new Date(Date.now() + 10_000)),
      cancellationSignal: new AbortController().signal,
      broker: ports.broker,
      audit: ports.audit,
      logs: ports.logs,
      clock: ports.clock,
      process: port,
    })
    expect(outcome.kind).toBe('result')

    const looping = port.spawn(request(fixturePath('loop.mjs')))
    expect(await looping.placementSettled).toBe('placed')
    looping.killProcessGroup('SIGKILL')
    expect((await looping.wait()).signal).toBe('SIGKILL')
    expect(fs.writes.some((write) => write.path.endsWith('/cgroup.kill'))).toBe(true)
    expect(await looping.containment?.evidence()).toMatchObject({
      established: true,
      settled: true,
    })
  })

  it('refuses at spawn when the configured identity has become the runner uid', async () => {
    const fs = new FakeDelegation()
    let runner = RUNNER
    const port = await createDelegatedCgroupProcess(
      config({ childIdentity: CHILD }),
      dependencies(fs, { runnerIds: () => runner })
    )
    runner = { ...RUNNER, uid: CHILD.uid, euid: CHILD.uid }
    expect(() => port.spawn(request(fixturePath('success.mjs')))).toThrow(/as itself/u)
  })
})
