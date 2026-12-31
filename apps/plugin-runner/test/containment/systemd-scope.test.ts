import type { ChildProcess, SpawnOptions } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'

import { afterEach, describe, expect, it, vi } from 'vitest'

import type { CgroupFs } from '../../src/containment/cgroup'
import {
  ChildContainmentUnavailableError,
  createSystemdScopeProcess,
  type SystemdScopeContainmentConfig,
  type SystemdScopeDependencies,
} from '../../src/containment/systemd-scope'
import { DetachedNodeProcess } from '../../src/node-process'
import type {
  ChildContainmentEvidence,
  ChildProcessHandle,
  ChildSpawnRequest,
  ProcessPort,
} from '../../src/ports'
import { executeChildInvocation } from '../../src/protocol'
import { executionPorts, fixturePath, invocation } from '../helpers'

// TD-046 S1 unit suite: the systemd-scope process port against a fake cgroupfs and a fake
// executor. Nothing here touches systemd or the host cgroup tree; the host-gated proof lives in
// systemd-scope.host.test.ts.

const ROOT = '/fake/cgroup'
const SLICE = `${ROOT}/system.slice`
const NODE = '/opt/node/bin/node'
const MIB = 1024 * 1024

interface FakeScope {
  procs: number[]
  oomKills: number
  tasksMaxHits: number
  /** When false, writing cgroup.kill does not empty the scope (an unkillable descendant). */
  killable: boolean
  loaded: boolean
}

class FakeHost implements CgroupFs {
  readonly scopes = new Map<string, FakeScope>()
  readonly kills: string[] = []
  readonly writes: Array<{ path: string; text: string }> = []
  readonly executables = new Set([NODE, '/usr/bin/systemd-run', '/usr/bin/systemctl'])
  controllers: string | null = 'cpuset cpu io memory pids'
  sliceControl: string | null = 'cpu memory pids'
  cgroupKill = true

  addScope(unit: string, scope: Partial<FakeScope> = {}): FakeScope {
    const value: FakeScope = {
      procs: [],
      oomKills: 0,
      tasksMaxHits: 0,
      killable: true,
      loaded: true,
      ...scope,
    }
    this.scopes.set(unit, value)
    return value
  }

  private scopeAt(path: string): [string, FakeScope] | null {
    const match = /^\/fake\/cgroup\/system\.slice\/([^/]+)\.scope(?:\/|$)/u.exec(path)
    const unit = match?.[1]
    if (unit === undefined) return null
    const scope = this.scopes.get(unit)
    return scope === undefined || !scope.loaded ? null : [unit, scope]
  }

  exists(path: string): boolean {
    if (path === `${SLICE}/cgroup.kill`) return this.cgroupKill
    return this.scopeAt(path) !== null
  }

  readText(path: string): string | null {
    if (path === `${ROOT}/cgroup.controllers`) return this.controllers
    if (path === `${SLICE}/cgroup.subtree_control`) return this.sliceControl
    const found = this.scopeAt(path)
    if (found === null) return null
    const [, scope] = found
    if (path.endsWith('/memory.events')) {
      return `low 0\nhigh 0\nmax 3\noom 1\noom_kill ${scope.oomKills}\noom_group_kill 0\n`
    }
    if (path.endsWith('/pids.events')) return `max ${scope.tasksMaxHits}\n`
    if (path.endsWith('/cgroup.procs')) return scope.procs.map((pid) => `${pid}\n`).join('')
    return null
  }

  writeText(path: string, text: string): void {
    this.writes.push({ path, text })
    const found = this.scopeAt(path)
    if (found === null || !path.endsWith('/cgroup.kill')) throw new Error(`unexpected ${path}`)
    const [unit, scope] = found
    this.kills.push(unit)
    if (scope.killable) {
      scope.procs = []
      scope.loaded = false
    }
  }

  isExecutable(path: string): boolean {
    return this.executables.has(path)
  }

  watch(): null {
    return null
  }
}

class FakeChild extends EventEmitter {
  readonly stdio = [
    new PassThrough(),
    new PassThrough(),
    new PassThrough(),
    new PassThrough(),
    new PassThrough(),
  ]

  constructor(readonly pid: number) {
    super()
  }

  exit(code: number | null, signal: NodeJS.Signals | null): void {
    for (const stream of this.stdio) stream.end()
    this.emit('exit', code, signal)
  }
}

interface Spawned {
  readonly file: string
  readonly args: readonly string[]
  readonly options: SpawnOptions
  readonly child: FakeChild
}

const fakeDependencies = (host: FakeHost) => {
  const spawned: Spawned[] = []
  const commands: Array<{ file: string; args: readonly string[] }> = []
  let nextPid = 4_000_000
  let listing = ''
  const state = { showAlwaysLoaded: false }
  const dependencies: SystemdScopeDependencies = {
    fs: host,
    spawnChild: (file, args, options) => {
      const child = new FakeChild(nextPid++)
      spawned.push({ file, args, options, child })
      return child as unknown as ChildProcess
    },
    runCommand: async (file, args) => {
      commands.push({ file, args })
      if (args[0] === 'list-units') {
        const pattern = args[args.length - 1] ?? ''
        const prefix = pattern.replace('*.scope', '')
        const names = [...host.scopes.entries()]
          .filter(([unit, scope]) => scope.loaded && unit.startsWith(prefix))
          .map(([unit]) => `${unit}.scope loaded active running Test scope`)
        return { code: 0, stdout: `${[listing, ...names].filter(Boolean).join('\n')}\n` }
      }
      if (args[0] === 'show') {
        const unit = (args[args.length - 1] ?? '').replace(/\.scope$/u, '')
        const scope = host.scopes.get(unit)
        const loaded = state.showAlwaysLoaded || scope?.loaded === true
        return { code: 0, stdout: loaded ? 'loaded\n' : 'not-found\n' }
      }
      return { code: 1, stdout: '' }
    },
    effectiveUid: () => 0,
    randomSuffix: () => 'abcdef01',
    sleep: (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds)),
  }
  return {
    dependencies,
    spawned,
    commands,
    state,
    setForeignListing: (text: string) => {
      listing = text
    },
  }
}

const config = (
  overrides: Partial<SystemdScopeContainmentConfig> = {}
): SystemdScopeContainmentConfig => ({
  nodeExecutable: NODE,
  unitPrefix: 'sara-plugin-',
  ownerKey: 'core1',
  limits: { memoryMaxBytes: 256 * MIB, tasksMax: 64, cpuQuotaPercent: 100, runtimeMaxSec: 120 },
  cgroupRoot: ROOT,
  settleTimeoutMs: 200,
  pollIntervalMs: 5,
  ...overrides,
})

const request = (overrides: Partial<ChildSpawnRequest> = {}): ChildSpawnRequest => ({
  executable: NODE,
  arguments: ['--max-old-space-size=256', '/bundle/entry.mjs'],
  cwd: '/bundle',
  environment: { NODE_ENV: 'production', SARA_PLUGIN_ATTEMPT_ID: 'attempt-1' },
  ...overrides,
})

const UNIT = 'sara-plugin-core1-attempt-1-abcdef01'

describe('systemd-scope process port: argv and limits', () => {
  it('spawns systemd-run with the exact argv array, no shell, and the unchanged environment', async () => {
    const host = new FakeHost()
    const fake = fakeDependencies(host)
    const port = await createSystemdScopeProcess(config(), fake.dependencies)
    port.spawn(request())
    expect(fake.spawned).toHaveLength(1)
    const [spawned] = fake.spawned
    expect(spawned?.file).toBe('/usr/bin/systemd-run')
    expect(spawned?.args).toEqual([
      '--scope',
      '--collect',
      '--quiet',
      `--unit=${UNIT}`,
      '--slice=system.slice',
      '--property',
      `MemoryMax=${256 * MIB}`,
      '--property',
      'MemorySwapMax=0',
      '--property',
      'TasksMax=64',
      '--property',
      'CPUQuota=100%',
      '--property',
      'RuntimeMaxSec=120',
      '--property',
      'OOMPolicy=stop',
      '--',
      NODE,
      '--max-old-space-size=256',
      '/bundle/entry.mjs',
    ])
    expect(spawned?.options).toMatchObject({
      cwd: '/bundle',
      detached: true,
      shell: false,
      stdio: ['pipe', 'pipe', 'pipe', 'pipe', 'pipe'],
    })
    expect(spawned?.options.env).toEqual(request().environment)
  })

  it('keeps a hostile attempt id out of the unit name', async () => {
    const host = new FakeHost()
    const fake = fakeDependencies(host)
    const port = await createSystemdScopeProcess(config(), fake.dependencies)
    port.spawn(
      request({ environment: { SARA_PLUGIN_ATTEMPT_ID: 'x --property=MemoryMax=infinity' } })
    )
    expect(fake.spawned[0]?.args[3]).toBe('--unit=sara-plugin-core1-attempt-abcdef01')
  })

  it('refuses an executable other than the configured node', async () => {
    const host = new FakeHost()
    const fake = fakeDependencies(host)
    const port = await createSystemdScopeProcess(config(), fake.dependencies)
    expect(() => port.spawn(request({ executable: '/bin/sh' }))).toThrow(/not allowlisted/u)
    expect(fake.spawned).toHaveLength(0)
  })

  it.each([
    ['unit prefix', { unitPrefix: 'other-' as never }],
    ['owner key', { ownerKey: 'Core_1' }],
    ['relative node', { nodeExecutable: 'node' }],
    ['relative cgroup root', { cgroupRoot: 'sys/fs/cgroup' }],
    [
      'memory below minimum',
      { limits: { memoryMaxBytes: MIB, tasksMax: 64, cpuQuotaPercent: 100, runtimeMaxSec: 60 } },
    ],
    [
      'fractional tasks',
      {
        limits: {
          memoryMaxBytes: 64 * MIB,
          tasksMax: 8.5,
          cpuQuotaPercent: 100,
          runtimeMaxSec: 60,
        },
      },
    ],
    [
      'test scope above host-safety memory',
      {
        unitPrefix: 'sara-plugin-test-' as const,
        limits: {
          memoryMaxBytes: 256 * MIB,
          tasksMax: 32,
          cpuQuotaPercent: 100,
          runtimeMaxSec: 60,
        },
      },
    ],
    [
      'test scope above host-safety tasks',
      {
        unitPrefix: 'sara-plugin-test-' as const,
        limits: { memoryMaxBytes: 64 * MIB, tasksMax: 33, cpuQuotaPercent: 100, runtimeMaxSec: 60 },
      },
    ],
    [
      'test scope above host-safety runtime',
      {
        unitPrefix: 'sara-plugin-test-' as const,
        limits: { memoryMaxBytes: 64 * MIB, tasksMax: 32, cpuQuotaPercent: 100, runtimeMaxSec: 61 },
      },
    ],
  ])('rejects an invalid configuration (%s) before probing', async (_label, overrides) => {
    const host = new FakeHost()
    const fake = fakeDependencies(host)
    await expect(createSystemdScopeProcess(config(overrides), fake.dependencies)).rejects.toThrow(
      ChildContainmentUnavailableError
    )
    expect(fake.commands).toHaveLength(0)
    expect(fake.spawned).toHaveLength(0)
  })
})

describe('systemd-scope process port: fails closed', () => {
  it.each([
    [
      'not root',
      (host: FakeHost, deps: SystemdScopeDependencies) => ({ ...deps, effectiveUid: () => 1000 }),
    ],
    [
      'no systemd-run',
      (host: FakeHost, deps: SystemdScopeDependencies) => {
        host.executables.delete('/usr/bin/systemd-run')
        return deps
      },
    ],
    [
      'no cgroup v2',
      (host: FakeHost, deps: SystemdScopeDependencies) => {
        host.controllers = null
        return deps
      },
    ],
    [
      'pids not delegated',
      (host: FakeHost, deps: SystemdScopeDependencies) => {
        host.sliceControl = 'cpu memory'
        return deps
      },
    ],
    [
      'no cgroup.kill',
      (host: FakeHost, deps: SystemdScopeDependencies) => {
        host.cgroupKill = false
        return deps
      },
    ],
  ])('throws when %s, before any spawn and without a fallback', async (_label, mutate) => {
    const host = new FakeHost()
    const fake = fakeDependencies(host)
    await expect(
      createSystemdScopeProcess(config(), mutate(host, fake.dependencies))
    ).rejects.toThrow(ChildContainmentUnavailableError)
    expect(fake.spawned).toHaveLength(0)
  })

  it('reaps only this owner’s leftover scopes at start', async () => {
    const host = new FakeHost()
    host.addScope('sara-plugin-core1-old-1-00000001', { procs: [11, 12] })
    host.addScope('sara-plugin-core1-old-2-00000002', { procs: [13] })
    const foreign = host.addScope('sara-plugin-core2-live-00000003', { procs: [14] })
    const fake = fakeDependencies(host)
    const port = await createSystemdScopeProcess(config(), fake.dependencies)
    expect(host.kills.sort()).toEqual([
      'sara-plugin-core1-old-1-00000001',
      'sara-plugin-core1-old-2-00000002',
    ])
    expect(foreign.loaded).toBe(true)
    expect(await port.listOwnedUnits()).toEqual([])
    expect(port.unitPattern).toBe('sara-plugin-core1-*')
  })

  it('refuses to start when a leftover scope cannot be reaped', async () => {
    const host = new FakeHost()
    host.addScope('sara-plugin-core1-stuck-00000001', { procs: [21], killable: false })
    const fake = fakeDependencies(host)
    await expect(createSystemdScopeProcess(config(), fake.dependencies)).rejects.toThrow(
      /could not be reaped/u
    )
  })

  it('ignores listing lines that do not name one of this owner’s scopes', async () => {
    const host = new FakeHost()
    const fake = fakeDependencies(host)
    fake.setForeignListing('sshd.service loaded active running\nsara-plugin-core1-$(x).scope')
    const port = await createSystemdScopeProcess(config(), fake.dependencies)
    expect(await port.listOwnedUnits()).toEqual([])
  })
})

describe('systemd-scope child handle: kill and settle', () => {
  it('kills a surviving descendant through cgroup.kill after the main process exits', async () => {
    const host = new FakeHost()
    const fake = fakeDependencies(host)
    const port = await createSystemdScopeProcess(config(), fake.dependencies)
    const handle = port.spawn(request())
    const scope = host.addScope(UNIT, { procs: [fake.spawned[0]?.child.pid ?? 0, 777] })
    await new Promise((resolve) => setTimeout(resolve, 15))
    scope.procs = [777] // main exited; a setsid grandchild remains
    fake.spawned[0]?.child.exit(0, null)
    await expect(handle.wait()).resolves.toEqual({ code: 0, signal: null })
    expect(host.kills).toEqual([UNIT])
    expect(await handle.containment?.evidence()).toEqual({
      mechanism: 'systemd-scope',
      unit: `${UNIT}.scope`,
      established: true,
      oomKills: 0,
      tasksLimitHits: 0,
      settled: true,
    } satisfies ChildContainmentEvidence)
  })

  it('keeps the oom_kill counter observed before systemd removed the scope', async () => {
    const host = new FakeHost()
    const fake = fakeDependencies(host)
    const port = await createSystemdScopeProcess(config(), fake.dependencies)
    const handle = port.spawn(request())
    const scope = host.addScope(UNIT, { procs: [1], oomKills: 1, tasksMaxHits: 2 })
    await new Promise((resolve) => setTimeout(resolve, 15))
    scope.loaded = false // systemd collected the scope before the runner saw the exit
    fake.spawned[0]?.child.exit(null, 'SIGKILL')
    await handle.wait()
    const evidence = await handle.containment?.evidence()
    expect(evidence?.oomKills).toBe(1)
    expect(evidence?.tasksLimitHits).toBe(2)
    expect(evidence?.settled).toBe(true)
    expect(host.kills).toEqual([])
  })

  it('reports an unsettled scope when a descendant survives cgroup.kill within the bound', async () => {
    const host = new FakeHost()
    const fake = fakeDependencies(host)
    const port = await createSystemdScopeProcess(config(), fake.dependencies)
    const handle = port.spawn(request())
    host.addScope(UNIT, { procs: [777], killable: false })
    fake.spawned[0]?.child.exit(0, null)
    await handle.wait()
    const evidence = await handle.containment?.evidence()
    expect(evidence?.settled).toBe(false)
    expect(host.kills.length).toBeGreaterThan(1)
  })

  it('reports an unsettled scope while systemd still has the unit loaded', async () => {
    const host = new FakeHost()
    const fake = fakeDependencies(host)
    const port = await createSystemdScopeProcess(config(), fake.dependencies)
    const handle = port.spawn(request())
    fake.state.showAlwaysLoaded = true
    fake.spawned[0]?.child.exit(0, null)
    await handle.wait()
    expect((await handle.containment?.evidence())?.settled).toBe(false)
  })

  it('SIGKILL goes to cgroup.kill; before the scope exists it falls back to the process group', async () => {
    const host = new FakeHost()
    const fake = fakeDependencies(host)
    const port = await createSystemdScopeProcess(config(), fake.dependencies)
    const kill = vi.spyOn(process, 'kill').mockImplementation(() => true)
    try {
      const early = port.spawn(request())
      early.killProcessGroup('SIGKILL')
      expect(kill).toHaveBeenCalledWith(-early.pid, 'SIGKILL')
      expect(host.kills).toEqual([])
      kill.mockClear()
      host.addScope(UNIT, { procs: [early.pid] })
      early.killProcessGroup('SIGKILL')
      expect(host.kills).toEqual([UNIT])
      expect(kill).not.toHaveBeenCalled()
      early.killProcessGroup('SIGTERM')
      expect(kill).toHaveBeenCalledWith(-early.pid, 'SIGTERM')
      fake.spawned[0]?.child.exit(null, 'SIGKILL')
      await early.wait()
    } finally {
      kill.mockRestore()
    }
  })
})

// ---------------------------------------------------------------------------------------------
// Protocol classification: kernel evidence wins over the stderr marker in both directions.

const temporaryPaths: string[] = []
afterEach(async () => {
  await Promise.all(
    temporaryPaths.splice(0).map((path) => rm(path, { recursive: true, force: true }))
  )
})

/** Real child process, with kernel evidence supplied by the test. */
const evidenceProcess = (
  evidence: Omit<ChildContainmentEvidence, 'mechanism' | 'unit'>
): ProcessPort => {
  const real = new DetachedNodeProcess(process.execPath)
  return {
    spawn: (spawnRequest): ChildProcessHandle => {
      const inner = real.spawn(spawnRequest)
      return {
        pid: inner.pid,
        input: inner.input,
        resultOutput: inner.resultOutput,
        logOutput: inner.logOutput,
        capabilityRequests: inner.capabilityRequests,
        capabilityResponses: inner.capabilityResponses,
        wait: () => inner.wait(),
        killProcessGroup: (signal) => inner.killProcessGroup(signal),
        containment: {
          evidence: async () => ({ mechanism: 'systemd-scope', unit: 'fake.scope', ...evidence }),
        },
      }
    },
  }
}

const run = async (fixture: string, port: ProcessPort) => {
  const scratchPath = await mkdtemp(join(tmpdir(), 'plugin-runner-scope-unit-'))
  temporaryPaths.push(scratchPath)
  const ports = executionPorts()
  return executeChildInvocation({
    executable: process.execPath,
    entrypointPath: fixturePath(fixture),
    bundleRoot: fixturePath('.'),
    scratchPath,
    invocation: invocation(new Date(Date.now() + 5_000)),
    cancellationSignal: new AbortController().signal,
    broker: ports.broker,
    audit: ports.audit,
    logs: ports.logs,
    clock: ports.clock,
    process: port,
  })
}

const settledEvidence = { established: true, oomKills: 0, tasksLimitHits: 0, settled: true }

describe('protocol classification under kernel containment', () => {
  it('uncontained pole: the forged marker + exit 134 IS classified as memory by the stderr classifier', async () => {
    const outcome = await run('forged-oom-exit.mjs', new DetachedNodeProcess(process.execPath))
    expect(outcome.kind).toBe('crashed')
    expect(outcome.kind === 'crashed' ? outcome.error.code : null).toBe('PLUGIN_MEMORY_LIMIT')
  })

  it('contained pole: the same forgery with oom_kill=0 is NOT a memory fault', async () => {
    const outcome = await run('forged-oom-exit.mjs', evidenceProcess(settledEvidence))
    expect(outcome.kind).toBe('crashed')
    if (outcome.kind !== 'crashed') throw new Error(JSON.stringify(outcome))
    expect(outcome.error.code).toBe('PLUGIN_RUNNER_CRASH')
    expect(outcome.exit).toEqual({ code: 134, signal: null })
  })

  it('an oom_kill counter classifies a crash as a non-retryable kernel memory fault', async () => {
    const outcome = await run('crash.mjs', evidenceProcess({ ...settledEvidence, oomKills: 1 }))
    expect(outcome.kind).toBe('crashed')
    if (outcome.kind !== 'crashed') throw new Error(JSON.stringify(outcome))
    expect(outcome.error).toEqual({
      code: 'PLUGIN_MEMORY_LIMIT',
      message: 'Plugin child exceeded its kernel memory limit.',
      retryable: false,
    })
  })

  it('refuses to settle a successful result when containment did not prove the scope empty', async () => {
    const outcome = await run(
      'success.mjs',
      evidenceProcess({ ...settledEvidence, settled: false })
    )
    expect(outcome.kind).toBe('crashed')
    if (outcome.kind !== 'crashed') throw new Error(JSON.stringify(outcome))
    expect(outcome.error).toEqual({
      code: 'PLUGIN_RUNNER_CRASH',
      message: 'Plugin child containment did not prove that no descendant remains.',
      retryable: false,
    })
  })

  it('leaves a settled successful child a result', async () => {
    const outcome = await run('success.mjs', evidenceProcess(settledEvidence))
    expect(outcome.kind).toBe('result')
  })
})
