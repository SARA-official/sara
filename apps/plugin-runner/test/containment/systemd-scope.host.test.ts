import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'

import {
  createSystemdScopeProcess,
  type SystemdScopeProcessPort,
} from '../../src/containment/systemd-scope'
import { DetachedNodeProcess } from '../../src/node-process'
import type { ChildProcessHandle, ProcessPort } from '../../src/ports'
import { executeChildInvocation } from '../../src/protocol'
import { executionPorts, fixturePath, invocation } from '../helpers'

// TD-046 S1 host-gated suite: proves kernel containment on a real systemd + cgroup v2 host.
// Runs only with SARA_PLUGIN_CONTAINMENT_HOST_TESTS=1 AND root AND systemd + cgroup v2.
// Host-safety rule (production host): every scope is `sara-plugin-test-*`, MemoryMax 128M,
// TasksMax 32, RuntimeMaxSec 60 (the port refuses anything larger for the test prefix), and every
// case is followed by a reap plus an assertion that no `sara-plugin-test-*` unit remains.

const hostGate = (): string | null => {
  // Every lane on the shared host runs as root, so root alone must never start this suite.
  if (process.env.SARA_PLUGIN_CONTAINMENT_HOST_TESTS !== '1') {
    return 'SARA_PLUGIN_CONTAINMENT_HOST_TESTS=1 is not set (explicit opt-in required)'
  }
  if (process.platform !== 'linux') return 'not Linux'
  if (typeof process.geteuid !== 'function' || process.geteuid() !== 0) {
    return 'not root — transient system scopes need the system manager (CI runners are not root)'
  }
  if (!existsSync('/run/systemd/system')) return 'systemd is not the init system'
  if (!existsSync('/usr/bin/systemd-run')) return 'no /usr/bin/systemd-run'
  if (!existsSync('/sys/fs/cgroup/cgroup.controllers')) return 'no cgroup v2 hierarchy'
  return null
}

const skipReason = hostGate()
if (skipReason !== null) {
  console.warn(`\n[TD-046 host-gated kernel containment suite] SKIPPED: ${skipReason}\n`)
}

const MIB = 1024 * 1024
const OWNER = `t${process.pid.toString(36)}`

const listTestScopes = (): string =>
  execFileSync(
    '/usr/bin/systemctl',
    ['list-units', '--all', '--plain', '--no-legend', '--no-pager', '--', 'sara-plugin-test-*'],
    { encoding: 'utf8' }
  ).trim()

const testScopeDirectories = (): string[] =>
  readdirSync('/sys/fs/cgroup/system.slice').filter((name) => name.startsWith('sara-plugin-test-'))

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ESRCH') return false
    throw error
  }
  // A zombie still answers signal 0; it is not running anything.
  try {
    return !/^State:\s+Z/mu.test(readFileSync(`/proc/${pid}/status`, 'utf8'))
  } catch {
    return false
  }
}

const until = async (condition: () => boolean, timeoutMs: number): Promise<boolean> => {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (condition()) return true
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
  return condition()
}

const recording = (port: ProcessPort) => {
  const handles: ChildProcessHandle[] = []
  return {
    handles,
    port: {
      spawn: (request) => {
        const handle = port.spawn(request)
        handles.push(handle)
        return handle
      },
    } satisfies ProcessPort,
  }
}

const temporaryPaths: string[] = []
const temporaryDirectory = async (): Promise<string> => {
  const path = await mkdtemp(join(tmpdir(), 'plugin-runner-scope-host-'))
  temporaryPaths.push(path)
  return path
}

const spawnDirect = (
  port: ProcessPort,
  fixture: string,
  environment: Record<string, string> = {}
): ChildProcessHandle => {
  const handle = port.spawn({
    executable: process.execPath,
    arguments: [fixturePath(fixture)],
    cwd: fixturePath('.'),
    environment,
  })
  void handle.input.end().catch(() => undefined)
  return handle
}

const closeOutputs = async (handle: ChildProcessHandle): Promise<void> => {
  await Promise.allSettled([
    handle.resultOutput.close(),
    handle.logOutput.close(),
    handle.capabilityRequests.close(),
  ])
}

describe.skipIf(skipReason !== null)(
  `kernel containment on this host${skipReason === null ? '' : ` [SKIPPED: ${skipReason}]`}`,
  () => {
    let port: SystemdScopeProcessPort

    beforeAll(async () => {
      port = await createSystemdScopeProcess({
        nodeExecutable: process.execPath,
        unitPrefix: 'sara-plugin-test-',
        ownerKey: OWNER,
        limits: {
          memoryMaxBytes: 128 * MIB,
          tasksMax: 32,
          cpuQuotaPercent: 100,
          runtimeMaxSec: 60,
        },
      })
    })

    afterEach(async () => {
      await port.reapLeftovers()
      expect(listTestScopes()).toBe('')
      expect(testScopeDirectories()).toEqual([])
      await Promise.all(
        temporaryPaths.splice(0).map((path) => rm(path, { recursive: true, force: true }))
      )
    })

    afterAll(() => {
      const units = listTestScopes()
      const directories = testScopeDirectories()
      console.info(
        `[TD-046 host-gated] leftover sara-plugin-test-* units: ${units === '' ? 'none' : units}; ` +
          `cgroup directories: ${directories.length === 0 ? 'none' : directories.join(', ')}`
      )
      expect(units).toBe('')
      expect(directories).toEqual([])
    })

    const runProtocol = async (fixture: string) => {
      const recorder = recording(port)
      const ports = executionPorts()
      const outcome = await executeChildInvocation({
        executable: process.execPath,
        entrypointPath: fixturePath(fixture),
        bundleRoot: fixturePath('.'),
        scratchPath: await temporaryDirectory(),
        invocation: invocation(new Date(Date.now() + 20_000)),
        cancellationSignal: new AbortController().signal,
        broker: ports.broker,
        audit: ports.audit,
        logs: ports.logs,
        clock: ports.clock,
        process: recorder.port,
      })
      const [handle] = recorder.handles
      if (handle?.containment === undefined) throw new Error('child was not contained')
      return { outcome, evidence: await handle.containment.evidence(), logs: ports.logRecords }
    }

    it('runs a well-behaved plugin to a result through systemd-run with all five channels', async () => {
      const { outcome, evidence } = await runProtocol('success.mjs')
      expect(outcome.kind).toBe('result')
      expect(evidence).toMatchObject({ established: true, oomKills: 0, settled: true })
      console.info(`[TD-046 host-gated] success: ${JSON.stringify(evidence)}`)
    }, 30_000)

    it('kills a Buffer allocation beyond MemoryMax and classifies it from oom_kill', async () => {
      const { outcome, evidence } = await runProtocol('kernel-buffer-hog.mjs')
      console.info(
        `[TD-046 host-gated] buffer hog: kind=${outcome.kind} exit=${JSON.stringify(outcome.exit)} ` +
          `evidence=${JSON.stringify(evidence)}`
      )
      expect(evidence.oomKills).toBeGreaterThanOrEqual(1)
      expect(evidence.settled).toBe(true)
      expect(outcome.kind).toBe('crashed')
      if (outcome.kind !== 'crashed') throw new Error(JSON.stringify(outcome))
      expect(outcome.error).toEqual({
        code: 'PLUGIN_MEMORY_LIMIT',
        message: 'Plugin child exceeded its kernel memory limit.',
        retryable: false,
      })
      expect(outcome.exit?.signal).not.toBeNull()
    }, 30_000)

    it('does not classify a forged OOM marker with oom_kill=0 as a memory fault', async () => {
      const { outcome, evidence, logs } = await runProtocol('forged-oom-exit.mjs')
      console.info(`[TD-046 host-gated] forged marker: evidence=${JSON.stringify(evidence)}`)
      expect(logs.some((record) => record.utf8.includes('JavaScript heap out of memory'))).toBe(
        true
      )
      expect(evidence).toMatchObject({ oomKills: 0, settled: true })
      expect(outcome.kind).toBe('crashed')
      if (outcome.kind !== 'crashed') throw new Error(JSON.stringify(outcome))
      expect(outcome.error.code).toBe('PLUGIN_RUNNER_CRASH')
      expect(outcome.exit).toEqual({ code: 134, signal: null })
    }, 30_000)

    it('a setsid double-forked grandchild survives a process-group kill but not cgroup.kill', async () => {
      const directory = await temporaryDirectory()

      // Pole 1, uncontained: the process-group kill misses the grandchild.
      const baselinePidFile = join(directory, 'baseline.pid')
      const baseline = spawnDirect(
        new DetachedNodeProcess(process.execPath),
        'setsid-double-fork.mjs',
        { SARA_TEST_PID_FILE: baselinePidFile }
      )
      expect(await until(() => existsSync(baselinePidFile), 10_000)).toBe(true)
      const baselineGrandchild = Number(readFileSync(baselinePidFile, 'utf8'))
      baseline.killProcessGroup('SIGKILL')
      await baseline.wait()
      await closeOutputs(baseline)
      await new Promise((resolve) => setTimeout(resolve, 200))
      const survivedGroupKill = alive(baselineGrandchild)
      if (survivedGroupKill) process.kill(baselineGrandchild, 'SIGKILL') // our own resolved pid
      expect(survivedGroupKill).toBe(true)
      expect(await until(() => !alive(baselineGrandchild), 5_000)).toBe(true)

      // Pole 2, contained: the same process-group kill, then the scope settles.
      const pidFile = join(directory, 'contained.pid')
      const contained = spawnDirect(port, 'setsid-double-fork.mjs', { SARA_TEST_PID_FILE: pidFile })
      expect(await until(() => existsSync(pidFile), 10_000)).toBe(true)
      const grandchild = Number(readFileSync(pidFile, 'utf8'))
      const scopeOf = (pid: number): string => readFileSync(`/proc/${pid}/cgroup`, 'utf8').trim()
      expect(scopeOf(grandchild)).toBe(scopeOf(contained.pid))
      expect(scopeOf(grandchild)).toMatch(/\/system\.slice\/sara-plugin-test-[^/]+\.scope$/u)
      process.kill(-contained.pid, 'SIGKILL')
      await contained.wait()
      await closeOutputs(contained)
      const evidence = await contained.containment?.evidence()
      console.info(
        `[TD-046 host-gated] double fork: baseline grandchild survived group kill=${survivedGroupKill}; ` +
          `contained grandchild alive after settle=${alive(grandchild)}; evidence=${JSON.stringify(evidence)}`
      )
      expect(alive(grandchild)).toBe(false)
      expect(evidence?.settled).toBe(true)
    }, 40_000)

    it('stops a fork loop at TasksMax', async () => {
      const handle = spawnDirect(port, 'fork-loop.mjs')
      let line = ''
      for await (const chunk of handle.resultOutput) {
        line += Buffer.from(chunk).toString('utf8')
        if (line.includes('\n')) break
      }
      const report = JSON.parse(line.trim()) as {
        started: number
        refused: number
        codes: string[]
      }
      handle.killProcessGroup('SIGKILL')
      await handle.wait()
      await closeOutputs(handle)
      const evidence = await handle.containment?.evidence()
      console.info(
        `[TD-046 host-gated] fork loop: ${JSON.stringify(report)} evidence=${JSON.stringify(evidence)}`
      )
      expect(report.refused).toBeGreaterThan(0)
      expect(report.started).toBeLessThan(32)
      expect(report.codes).toContain('EAGAIN')
      expect(evidence?.tasksLimitHits).toBeGreaterThan(0)
      expect(evidence?.settled).toBe(true)
    }, 30_000)
  }
)
