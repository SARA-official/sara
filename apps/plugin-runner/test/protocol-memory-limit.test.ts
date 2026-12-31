import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import type { JsonValue } from '@sara/plugin-contracts'
import { describe, expect, it, afterEach } from 'vitest'

import { DetachedNodeProcess } from '../src/node-process'
import type { ChildSpawnRequest, ProcessPort } from '../src/ports'
import {
  DEFAULT_PLUGIN_MEMORY_LIMIT_MB,
  executeChildInvocation,
  type ChildExecutionOutcome,
} from '../src/protocol'
import { executionPorts, fixturePath, invocation } from './helpers'

// OPS-702: proves the memory-ceiling contract at the single-invocation (`executeChildInvocation`)
// layer -- flag injection (default and configured), that no plugin-controlled value can reach
// `arguments`, and that a real V8 heap-limit kill is classified as the distinct, non-retryable
// `PLUGIN_MEMORY_LIMIT` fault while an unrelated abnormal exit is not. `supervisor-memory-limit.
// test.ts` proves the same guarantees survive the supervisor's commit path.

const temporaryPaths: string[] = []

afterEach(async () => {
  await Promise.all(
    temporaryPaths.splice(0).map((path) => rm(path, { recursive: true, force: true }))
  )
})

const temporaryDirectory = async (): Promise<string> => {
  const path = await mkdtemp(join(tmpdir(), 'plugin-runner-memcap-test-'))
  temporaryPaths.push(path)
  return path
}

/** Wraps the real spawn path so a test can inspect exactly what was passed to `spawn()`. */
const recordingProcess = (
  executable: string
): { readonly port: ProcessPort; readonly requests: ChildSpawnRequest[] } => {
  const requests: ChildSpawnRequest[] = []
  const real = new DetachedNodeProcess(executable)
  return {
    requests,
    port: {
      spawn: (request) => {
        requests.push(request)
        return real.spawn(request)
      },
    },
  }
}

interface RunOptions {
  readonly memoryLimitMb?: number
  readonly deadlineMs?: number
  readonly input?: JsonValue
}

const runFixture = async (
  name: string,
  options: RunOptions = {}
): Promise<{
  readonly result: ChildExecutionOutcome
  readonly requests: ChildSpawnRequest[]
}> => {
  const scratchPath = await temporaryDirectory()
  const ports = executionPorts()
  const executable = process.execPath
  const recording = recordingProcess(executable)
  const result = await executeChildInvocation({
    executable,
    entrypointPath: fixturePath(name),
    bundleRoot: fixturePath('.'),
    scratchPath,
    invocation: invocation(
      new Date(Date.now() + (options.deadlineMs ?? 5_000)),
      options.input ?? { fixture: true }
    ),
    cancellationSignal: new AbortController().signal,
    broker: ports.broker,
    audit: ports.audit,
    logs: ports.logs,
    clock: ports.clock,
    process: recording.port,
    ...(options.memoryLimitMb === undefined ? {} : { memoryLimitMb: options.memoryLimitMb }),
  })
  return { result, requests: recording.requests }
}

describe('plugin child memory ceiling', () => {
  it('injects the default heap ceiling ahead of the entrypoint when none is configured', async () => {
    const { result, requests } = await runFixture('success.mjs')
    expect(result.kind).toBe('result')
    expect(requests).toHaveLength(1)
    expect(requests[0]?.arguments).toEqual([
      `--max-old-space-size=${DEFAULT_PLUGIN_MEMORY_LIMIT_MB}`,
      fixturePath('success.mjs'),
    ])
  })

  it('injects the configured heap ceiling instead of the default', async () => {
    const { result, requests } = await runFixture('success.mjs', { memoryLimitMb: 64 })
    expect(result.kind).toBe('result')
    expect(requests[0]?.arguments).toEqual(['--max-old-space-size=64', fixturePath('success.mjs')])
  })

  it('never lets plugin-controlled invocation data reach the spawned argument list', async () => {
    // The invocation `input` is data delivered over stdin (see every fixture's `readFileSync(0)`),
    // never CLI argv -- but this proves it directly: crafting input that *looks* like an argv
    // override has zero effect on what actually gets spawned. `arguments` is built exclusively
    // from the runner's own memory-limit flag and the attested entrypoint path.
    const { result, requests } = await runFixture('success.mjs', {
      memoryLimitMb: 40,
      input: {
        arguments: ['--max-old-space-size=99999', '--expose-gc'],
        'max-old-space-size': 99999,
      },
    })
    expect(result.kind).toBe('result')
    expect(requests).toHaveLength(1)
    expect(requests[0]?.arguments).toEqual(['--max-old-space-size=40', fixturePath('success.mjs')])
  })

  it('classifies a real V8 heap-limit kill as a non-retryable PLUGIN_MEMORY_LIMIT crash and never yields a result', async () => {
    const { result, requests } = await runFixture('memory-hog.mjs', {
      memoryLimitMb: 32,
      deadlineMs: 15_000,
    })
    expect(requests[0]?.arguments).toEqual([
      '--max-old-space-size=32',
      fixturePath('memory-hog.mjs'),
    ])
    expect(result.kind).toBe('crashed')
    if (result.kind !== 'crashed') throw new Error(JSON.stringify(result))
    expect(result.error).toEqual({
      code: 'PLUGIN_MEMORY_LIMIT',
      message: expect.any(String),
      retryable: false,
    })
    expect(result.exit?.signal === 'SIGABRT' || result.exit?.code === 134).toBe(true)
  }, 20_000)

  it('leaves a plugin comfortably under the limit unaffected', async () => {
    const { result } = await runFixture('success.mjs', { memoryLimitMb: 32 })
    expect(result.kind).toBe('result')
    if (result.kind !== 'result' || !result.result.ok) throw new Error(JSON.stringify(result))
    expect(result.result.result).toMatchObject({ input: { fixture: true } })
  })

  it('does not classify a same-signal crash as memory-limit when the V8 marker is absent', async () => {
    // Negative pole for the signal half of the detector: SIGABRT alone is not sufficient evidence.
    const { result } = await runFixture('abort-no-marker.mjs', { memoryLimitMb: 32 })
    expect(result.kind).toBe('crashed')
    if (result.kind !== 'crashed') throw new Error(JSON.stringify(result))
    expect(result.error.code).toBe('PLUGIN_RUNNER_CRASH')
    expect(result.exit?.signal).toBe('SIGABRT')
  })

  it('does not classify a forged marker as memory-limit when the exit is not an abnormal V8 abort', async () => {
    // Negative pole for the marker-text half of the detector: a plugin cannot buy the
    // non-retryable classification just by printing the marker to its own stderr.
    const { result } = await runFixture('fake-oom-marker.mjs', { memoryLimitMb: 32 })
    expect(result.kind).toBe('crashed')
    if (result.kind !== 'crashed') throw new Error(JSON.stringify(result))
    expect(result.error.code).toBe('PLUGIN_RUNNER_CRASH')
    expect(result.exit?.code).toBe(23)
    expect(result.exit?.signal).toBeNull()
  })
})
