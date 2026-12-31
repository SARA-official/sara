import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { MAX_LOG_BYTES_PER_ATTEMPT, encodeCapabilityRpcRequestFrame } from '@sara/plugin-contracts'
import { afterEach, describe, expect, it } from 'vitest'

import { DetachedNodeProcess } from '../src/node-process'
import type {
  ChildInputPort,
  ChildOutputPort,
  ChildProcessHandle,
  ClockPort,
  ProcessPort,
  ProcessTerminationSignal,
} from '../src/ports'
import { executeChildInvocation } from '../src/protocol'
import { compiledFixture, executionPorts, fixturePath, IDS, invocation } from './helpers'

const temporaryPaths: string[] = []
const SECRET_HANDLE_ID = 'sr1_AQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQE'

// Schema-only broker fixture; it does not establish issuance or expose a runner mint.
const secretReferenceFixture = (
  rpcId: string,
  overrides: Partial<{
    tenant_id: string
    installation_id: string
    attempt_id: string
    permission_epoch: number
  }> = {}
) => ({
  reference_version: 1 as const,
  kind: 'secret_handle' as const,
  handle_id: SECRET_HANDLE_ID,
  issued_for_rpc_id: rpcId,
  tenant_id: IDS.tenant,
  installation_id: IDS.installation,
  attempt_id: IDS.attempt,
  permission_epoch: 1,
  ...overrides,
})

const temporaryDirectory = async (): Promise<string> => {
  const path = await mkdtemp(join(tmpdir(), 'plugin-runner-test-'))
  temporaryPaths.push(path)
  return path
}

afterEach(async () => {
  await Promise.all(
    temporaryPaths.splice(0).map((path) => rm(path, { recursive: true, force: true }))
  )
})

const runFixture = async (
  name: string,
  deadlineMs = 5_000,
  options: { readonly input?: string | Record<string, boolean> } = {}
) => {
  const scratchPath = await temporaryDirectory()
  const ports = executionPorts()
  const executable = process.execPath
  const result = await executeChildInvocation({
    executable,
    entrypointPath: fixturePath(name),
    bundleRoot: fixturePath('.'),
    scratchPath,
    invocation: invocation(new Date(Date.now() + deadlineMs), options.input ?? { fixture: true }),
    cancellationSignal: new AbortController().signal,
    ...ports,
    process: new DetachedNodeProcess(executable),
  })
  return { result, scratchPath, ports }
}

describe('child protocol', () => {
  it('passes only the explicit child environment and captures bounded logs', async () => {
    const { result, ports } = await runFixture('success.mjs')
    expect(
      result.kind,
      JSON.stringify({ result, audit: ports.auditEvents, logs: ports.logRecords })
    ).toBe('result')
    if (result.kind !== 'result' || !result.result.ok) {
      throw new Error(JSON.stringify({ result, audit: ports.auditEvents, logs: ports.logRecords }))
    }
    expect(result.result.result).toMatchObject({ input: { fixture: true } })
    expect((result.result.result as { environment_keys: string[] }).environment_keys).toEqual([
      'NODE_ENV',
      'SARA_PLUGIN_ATTEMPT_ID',
      'SARA_PLUGIN_CAPABILITY_REQUEST_FD',
      'SARA_PLUGIN_CAPABILITY_RESPONSE_FD',
      'SARA_PLUGIN_DISPATCH_ID',
      'SARA_PLUGIN_INSTALLATION_ID',
      'SARA_PLUGIN_RUNTIME_API_VERSION',
      'SARA_PLUGIN_SCRATCH',
      'TZ',
    ])
    expect(ports.logRecords).toEqual([{ utf8: 'fixture log\n', truncated: false }])
  })

  it('classifies a non-zero child exit as a crash', async () => {
    const { result } = await runFixture('crash.mjs')
    expect(result, JSON.stringify(result)).toMatchObject({
      kind: 'crashed',
      error: { code: 'PLUGIN_RUNNER_CRASH', retryable: true },
      exit: { code: 23 },
    })
  })

  it('times out an infinite child loop', async () => {
    const { result } = await runFixture('loop.mjs', 1_000)
    expect(result, JSON.stringify(result)).toMatchObject({
      kind: 'timed_out',
      error: { code: 'PLUGIN_DISPATCH_TIMEOUT' },
    })
  })

  it('rejects result output beyond the public limit', async () => {
    const { result } = await runFixture('oversized.mjs')
    expect(result).toMatchObject({
      kind: 'protocol_error',
      error: { code: 'PLUGIN_RESULT_LIMIT_EXCEEDED', retryable: false },
    })
  })

  it('rejects an oversized invocation before spawning a child', async () => {
    let spawned = false
    const ports = executionPorts()
    await expect(
      executeChildInvocation({
        executable: process.execPath,
        entrypointPath: fixturePath('success.mjs'),
        bundleRoot: fixturePath('.'),
        scratchPath: await temporaryDirectory(),
        invocation: invocation(new Date(Date.now() + 5_000), 'i'.repeat(140_000)),
        cancellationSignal: new AbortController().signal,
        process: {
          spawn: () => {
            spawned = true
            throw new Error('must not spawn')
          },
        },
        clock: ports.clock,
        broker: ports.broker,
        audit: ports.audit,
        logs: ports.logs,
      })
    ).rejects.toMatchObject({ pluginError: { code: 'PLUGIN_PAYLOAD_LIMIT_EXCEEDED' } })
    expect(spawned).toBe(false)
  })

  it('rechecks cancellation immediately before spawning', async () => {
    let spawned = false
    const ports = executionPorts()
    const cancellation = new AbortController()
    cancellation.abort(new Error('cancelled before spawn'))
    await expect(
      executeChildInvocation({
        executable: process.execPath,
        entrypointPath: fixturePath('success.mjs'),
        bundleRoot: fixturePath('.'),
        scratchPath: await temporaryDirectory(),
        invocation: invocation(new Date(Date.now() + 5_000)),
        cancellationSignal: cancellation.signal,
        process: {
          spawn: () => {
            spawned = true
            throw new Error('must not spawn')
          },
        },
        clock: ports.clock,
        broker: ports.broker,
        audit: ports.audit,
        logs: ports.logs,
      })
    ).rejects.toMatchObject({ pluginError: { code: 'PLUGIN_DISPATCH_CANCELLED' } })
    expect(spawned).toBe(false)
  })

  it('truncates log storage while draining the child pipe', async () => {
    const { result, ports } = await runFixture('log-flood.mjs')
    expect(result.kind, JSON.stringify(result)).toBe('result')
    expect(ports.logRecords).toHaveLength(1)
    expect(Buffer.byteLength(ports.logRecords[0].utf8)).toBe(MAX_LOG_BYTES_PER_ATTEMPT)
    expect(ports.logRecords[0].truncated).toBe(true)
  })

  it('executes the real plugin SDK over framed fd3/fd4 RPC and closes both channels', async () => {
    const { result, ports } = await runFixture(compiledFixture('sdk-plugin.ts'), 5_000)
    expect(
      result.kind,
      JSON.stringify({ result, audit: ports.auditEvents, logs: ports.logRecords })
    ).toBe('result')
    if (result.kind !== 'result' || !result.result.ok) {
      throw new Error(JSON.stringify({ result, audit: ports.auditEvents, logs: ports.logRecords }))
    }
    expect(result.result.result).toEqual({ accepted: true })
    expect(ports.auditEvents).toEqual(['capability.requested', 'capability.responded'])
  })

  it('bounds a broker that ignores abort after the SDK handler returns a result', async () => {
    const scratchPath = await temporaryDirectory()
    const ports = executionPorts()
    ports.broker.handle = async () => new Promise(() => undefined)
    const executable = process.execPath
    const entrypointPath = fixturePath(compiledFixture('sdk-plugin.ts'))
    const result = await executeChildInvocation({
      executable,
      entrypointPath,
      bundleRoot: fixturePath('.'),
      scratchPath,
      invocation: invocation(new Date(Date.now() + 10_000), { unsettledCapability: true }),
      cancellationSignal: new AbortController().signal,
      ...ports,
      process: new DetachedNodeProcess(executable),
    })
    expect(result).toMatchObject({
      kind: 'protocol_error',
      error: { code: 'PLUGIN_PROTOCOL_INTEGRITY_INVALID', retryable: true },
    })
    expect(ports.auditEvents).toContain('capability.requested')
    expect(ports.auditEvents).toContain('capability.containment_failed')
  })

  it('passes an opaque secret reference through the SDK only in structured network authorization', async () => {
    const plaintext = 'fixture_secret_value_123456'
    const scratchPath = await temporaryDirectory()
    const ports = executionPorts()
    const brokerRequests: unknown[] = []
    ports.broker.handle = async (request) => {
      brokerRequests.push(request)
      if (request.method === 'secrets.get.v1') {
        return {
          response: {
            v: 1,
            id: request.id,
            ok: true,
            result: secretReferenceFixture(request.id),
          },
          sensitiveValues: [plaintext],
        }
      }
      if (request.method === 'network.fetch.v1') {
        return {
          response: {
            v: 1,
            id: request.id,
            ok: true,
            result: { status: 204, headers: {}, body_base64: '', truncated: false },
          },
          sensitiveValues: [],
        }
      }
      throw new Error(`Unexpected capability method: ${request.method}`)
    }
    const executable = process.execPath
    const entrypointPath = fixturePath(compiledFixture('sdk-plugin.ts'))
    const result = await executeChildInvocation({
      executable,
      entrypointPath,
      bundleRoot: fixturePath('.'),
      scratchPath,
      invocation: invocation(new Date(Date.now() + 5_000), { useOpaqueSecretBearer: true }),
      cancellationSignal: new AbortController().signal,
      ...ports,
      process: new DetachedNodeProcess(executable),
    })
    expect(result.kind, JSON.stringify(result)).toBe('result')
    expect(brokerRequests).toHaveLength(2)
    expect(brokerRequests[1]).toMatchObject({
      method: 'network.fetch.v1',
      params: {
        authorization: {
          scheme: 'bearer',
          secret_reference: secretReferenceFixture(
            (brokerRequests[0] as { readonly id: string }).id
          ),
        },
      },
    })
    expect(JSON.stringify({ result, logs: ports.logRecords })).not.toContain(plaintext)
  })

  it('rejects invalid UTF-8 result output', async () => {
    const { result } = await runFixture('invalid-utf8.mjs')
    expect(result).toMatchObject({
      kind: 'protocol_error',
      error: { code: 'PLUGIN_PROTOCOL_INTEGRITY_INVALID' },
    })
  })

  it('rejects invalid UTF-8 log output', async () => {
    const { result } = await runFixture('invalid-log-utf8.mjs')
    expect(result).toMatchObject({
      kind: 'protocol_error',
      error: { code: 'PLUGIN_PROTOCOL_INTEGRITY_INVALID' },
    })
  })

  it('kills the detached process group only after the descendant readiness file exists', async () => {
    const scratchPath = await temporaryDirectory()
    const ports = executionPorts()
    const cancellation = new AbortController()
    const execution = executeChildInvocation({
      executable: process.execPath,
      entrypointPath: fixturePath('tree.mjs'),
      bundleRoot: fixturePath('.'),
      scratchPath,
      invocation: invocation(new Date(Date.now() + 10_000)),
      cancellationSignal: cancellation.signal,
      ...ports,
    })
    const pidPath = join(scratchPath, 'grandchild.pid')
    let grandchildPid = 0
    for (let attempt = 0; attempt < 500; attempt += 1) {
      const rawPid = await readFile(pidPath, 'utf8').catch(() => '')
      if (rawPid !== '') {
        grandchildPid = Number(rawPid)
        break
      }
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
    expect(grandchildPid).toBeGreaterThan(0)
    cancellation.abort(new Error('Tree fixture is ready.'))
    const result = await execution
    expect(result.kind, JSON.stringify(result)).toBe('cancelled')
    const state = await readFile(`/proc/${grandchildPid}/stat`, 'utf8').catch(() => '')
    expect(state === '' || state.split(' ')[2] === 'Z').toBe(true)
  })
})

class ImmediateClock implements ClockPort {
  milliseconds: number

  constructor(start: number) {
    this.milliseconds = start
  }

  now(): Date {
    return new Date(this.milliseconds)
  }

  async sleep(milliseconds: number, signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) throw signal.reason
    this.milliseconds += milliseconds
    await Promise.resolve()
    if (signal?.aborted) throw signal.reason
  }
}

const emptyOutput = (): ChildOutputPort => ({
  async *[Symbol.asyncIterator]() {
    // Intentionally empty.
  },
  close: async () => undefined,
})

const pendingOutput = (): ChildOutputPort => {
  let close: (() => void) | undefined
  const closed = new Promise<void>((resolve) => {
    close = resolve
  })
  return {
    async *[Symbol.asyncIterator]() {
      await closed
      yield* []
    },
    close: async () => close?.(),
  }
}

const acceptingInput = (): ChildInputPort => ({
  write: async () => undefined,
  end: async () => undefined,
  abort: () => undefined,
})

it('uses the exact deadline escalation timeline', async () => {
  const start = Date.now()
  const clock = new ImmediateClock(start)
  const events: Array<{ signal: ProcessTerminationSignal | 'reap'; at: number }> = []
  let resolveExit: ((exit: { code: null; signal: 'SIGKILL' }) => void) | undefined
  const exit = new Promise<{ code: null; signal: 'SIGKILL' }>((resolve) => {
    resolveExit = resolve
  })
  const child: ChildProcessHandle = {
    pid: 101,
    input: acceptingInput(),
    resultOutput: pendingOutput(),
    logOutput: pendingOutput(),
    capabilityRequests: emptyOutput(),
    capabilityResponses: acceptingInput(),
    wait: () => exit,
    killProcessGroup: (signal) => {
      events.push({ signal, at: clock.milliseconds - start })
      if (signal === 'SIGKILL') {
        void child.logOutput.close()
        resolveExit?.({ code: null, signal: 'SIGKILL' })
      }
    },
  }
  const closeResultOutput = child.resultOutput.close
  child.resultOutput.close = async () => {
    await closeResultOutput()
    events.push({ signal: 'reap', at: clock.milliseconds - start })
  }
  const processPort: ProcessPort = { spawn: () => child }
  const ports = executionPorts()
  const result = await executeChildInvocation({
    executable: process.execPath,
    entrypointPath: fixturePath('loop.mjs'),
    bundleRoot: fixturePath('.'),
    scratchPath: await temporaryDirectory(),
    invocation: invocation(new Date(start + 100)),
    cancellationSignal: new AbortController().signal,
    process: processPort,
    clock,
    broker: ports.broker,
    audit: ports.audit,
    logs: ports.logs,
  })
  expect(result.kind).toBe('timed_out')
  expect(events).toEqual([
    { signal: 'SIGTERM', at: 600 },
    { signal: 'SIGKILL', at: 1_100 },
    { signal: 'reap', at: 1_600 },
  ])
})

const resultEnvelopeBytes = (deadline: Date): Buffer => {
  const pluginInvocation = invocation(deadline)
  return Buffer.from(
    `${JSON.stringify({
      schema_version: 1,
      runtime_api_version: 1,
      dispatch_id: pluginInvocation.dispatch_id,
      attempt_id: pluginInvocation.attempt_id,
      ok: true,
      result: null,
    })}\n`
  )
}

it('writes exactly one newline-terminated invocation before ending stdin', async () => {
  const deadline = new Date(Date.now() + 5_000)
  const written: Buffer[] = []
  let inputEnded = false
  let resolveExit: ((exit: { code: 0; signal: null }) => void) | undefined
  const exit = new Promise<{ code: 0; signal: null }>((resolve) => {
    resolveExit = resolve
  })
  const resultOutput: ChildOutputPort = {
    async *[Symbol.asyncIterator]() {
      yield resultEnvelopeBytes(deadline)
      resolveExit?.({ code: 0, signal: null })
    },
    close: async () => undefined,
  }
  const child: ChildProcessHandle = {
    pid: 202,
    input: {
      write: async (bytes) => {
        written.push(Buffer.from(bytes))
      },
      end: async () => {
        inputEnded = true
      },
      abort: () => undefined,
    },
    resultOutput,
    logOutput: emptyOutput(),
    capabilityRequests: emptyOutput(),
    capabilityResponses: acceptingInput(),
    wait: () => exit,
    killProcessGroup: () => undefined,
  }
  const ports = executionPorts()
  const result = await executeChildInvocation({
    executable: process.execPath,
    entrypointPath: fixturePath('success.mjs'),
    bundleRoot: fixturePath('.'),
    scratchPath: await temporaryDirectory(),
    invocation: invocation(deadline),
    cancellationSignal: new AbortController().signal,
    process: { spawn: () => child },
    clock: ports.clock,
    broker: ports.broker,
    audit: ports.audit,
    logs: ports.logs,
  })
  expect(result.kind).toBe('result')
  expect(inputEnded).toBe(true)
  const raw = Buffer.concat(written)
  expect(raw[raw.byteLength - 1]).toBe(0x0a)
  expect([...raw].filter((byte) => byte === 0x0a)).toHaveLength(1)
  expect(raw.includes(0x0d)).toBe(false)
  expect(JSON.parse(raw.subarray(0, -1).toString('utf8'))).toMatchObject({
    dispatch_id: IDS.dispatch,
    attempt_id: IDS.attempt,
  })
})

it('rejects a second result line arriving in a later output chunk', async () => {
  const deadline = new Date(Date.now() + 5_000)
  const line = resultEnvelopeBytes(deadline)
  let resolveExit: ((exit: { code: null; signal: 'SIGKILL' }) => void) | undefined
  const exit = new Promise<{ code: null; signal: 'SIGKILL' }>((resolve) => {
    resolveExit = resolve
  })
  const resultOutput: ChildOutputPort = {
    async *[Symbol.asyncIterator]() {
      yield line
      await Promise.resolve()
      yield line
    },
    close: async () => undefined,
  }
  const child: ChildProcessHandle = {
    pid: 303,
    input: acceptingInput(),
    resultOutput,
    logOutput: emptyOutput(),
    capabilityRequests: emptyOutput(),
    capabilityResponses: acceptingInput(),
    wait: () => exit,
    killProcessGroup: (signal) => {
      if (signal === 'SIGKILL') resolveExit?.({ code: null, signal: 'SIGKILL' })
    },
  }
  const ports = executionPorts()
  const result = await executeChildInvocation({
    executable: process.execPath,
    entrypointPath: fixturePath('success.mjs'),
    bundleRoot: fixturePath('.'),
    scratchPath: await temporaryDirectory(),
    invocation: invocation(deadline),
    cancellationSignal: new AbortController().signal,
    process: { spawn: () => child },
    clock: ports.clock,
    broker: ports.broker,
    audit: ports.audit,
    logs: ports.logs,
  })
  expect(result).toMatchObject({
    kind: 'protocol_error',
    error: { code: 'PLUGIN_PROTOCOL_INTEGRITY_INVALID', retryable: false },
  })
})

const childWithCapabilityFrame = (
  frame: Uint8Array,
  capabilityResponses: ChildInputPort = acceptingInput()
): ChildProcessHandle => {
  let closeCapabilityRequests: (() => void) | undefined
  const capabilityRequestsClosed = new Promise<void>((resolve) => {
    closeCapabilityRequests = resolve
  })
  let resolveExit: ((exit: { code: null; signal: 'SIGKILL' }) => void) | undefined
  const exit = new Promise<{ code: null; signal: 'SIGKILL' }>((resolve) => {
    resolveExit = resolve
  })
  return {
    pid: 353,
    input: acceptingInput(),
    resultOutput: pendingOutput(),
    logOutput: emptyOutput(),
    capabilityRequests: {
      async *[Symbol.asyncIterator]() {
        yield frame
        await capabilityRequestsClosed
      },
      close: async () => closeCapabilityRequests?.(),
    },
    capabilityResponses,
    wait: () => exit,
    killProcessGroup: (signal) => {
      if (signal === 'SIGKILL') resolveExit?.({ code: null, signal: 'SIGKILL' })
    },
  }
}

const invalidCapabilityFrame = (value: unknown): Buffer => {
  const payload = Buffer.from(JSON.stringify(value))
  const frame = Buffer.alloc(4 + payload.byteLength)
  frame.writeUInt32BE(payload.byteLength, 0)
  payload.copy(frame, 4)
  return frame
}

it('rejects a legacy-permissive capability request before audit or broker', async () => {
  const frame = invalidCapabilityFrame({
    v: 1,
    id: 'rpc_invalid_envelope_12345678',
    method: 'runtime.log.v1',
    params: {},
  })
  const ports = executionPorts()
  let brokerCalls = 0
  ports.broker.handle = async (request) => {
    brokerCalls += 1
    return {
      response: { v: 1, id: request.id, ok: true, result: null },
      sensitiveValues: [],
    }
  }
  const result = await executeChildInvocation({
    executable: process.execPath,
    entrypointPath: fixturePath('success.mjs'),
    bundleRoot: fixturePath('.'),
    scratchPath: await temporaryDirectory(),
    invocation: invocation(new Date(Date.now() + 5_000)),
    cancellationSignal: new AbortController().signal,
    process: { spawn: () => childWithCapabilityFrame(frame) },
    clock: ports.clock,
    broker: ports.broker,
    audit: ports.audit,
    logs: ports.logs,
  })
  expect(result).toMatchObject({
    kind: 'protocol_error',
    error: { code: 'PLUGIN_PROTOCOL_INTEGRITY_INVALID', retryable: false },
  })
  expect(brokerCalls).toBe(0)
  expect(ports.auditEvents).toEqual([])
})

it('rejects a legacy plaintext secret response without writing it to the child', async () => {
  const plaintext = 'must_never_reach_child_123456'
  const capabilityRequest = {
    v: 1 as const,
    id: 'rpc_plaintext_secret_response_1234',
    method: 'secrets.get.v1' as const,
    params: { key: 'FIXTURE_SECRET' },
  }
  const ports = executionPorts()
  const responseWrites: Buffer[] = []
  ports.broker.handle = async (request) => ({
    response: { v: 1, id: request.id, ok: true, result: { value: plaintext } },
    sensitiveValues: [plaintext],
  })
  const result = await executeChildInvocation({
    executable: process.execPath,
    entrypointPath: fixturePath('success.mjs'),
    bundleRoot: fixturePath('.'),
    scratchPath: await temporaryDirectory(),
    invocation: invocation(new Date(Date.now() + 5_000)),
    cancellationSignal: new AbortController().signal,
    process: {
      spawn: () =>
        childWithCapabilityFrame(encodeCapabilityRpcRequestFrame(capabilityRequest), {
          write: async (bytes) => {
            responseWrites.push(Buffer.from(bytes))
          },
          end: async () => undefined,
          abort: () => undefined,
        }),
    },
    clock: ports.clock,
    broker: ports.broker,
    audit: ports.audit,
    logs: ports.logs,
  })
  expect(result).toMatchObject({
    kind: 'protocol_error',
    error: { code: 'PLUGIN_PROTOCOL_INTEGRITY_INVALID', retryable: false },
  })
  expect(responseWrites).toEqual([])
  expect(JSON.stringify(result)).not.toContain(plaintext)
})

it('rejects broker-declared plaintext in any successful response before child output', async () => {
  const plaintext = 'broker_internal_plaintext_123456'
  const capabilityRequest = {
    v: 1 as const,
    id: 'rpc_sensitive_core_response_12345',
    method: 'core.tasks.read.v1' as const,
    params: { input: { task_id: 'task_123' } },
  }
  const ports = executionPorts()
  let responseWrites = 0
  ports.broker.handle = async (request) => ({
    response: { v: 1, id: request.id, ok: true, result: { value: plaintext } },
    sensitiveValues: [plaintext],
  })
  const result = await executeChildInvocation({
    executable: process.execPath,
    entrypointPath: fixturePath('success.mjs'),
    bundleRoot: fixturePath('.'),
    scratchPath: await temporaryDirectory(),
    invocation: invocation(new Date(Date.now() + 5_000)),
    cancellationSignal: new AbortController().signal,
    process: {
      spawn: () =>
        childWithCapabilityFrame(encodeCapabilityRpcRequestFrame(capabilityRequest), {
          write: async () => {
            responseWrites += 1
          },
          end: async () => undefined,
          abort: () => undefined,
        }),
    },
    clock: ports.clock,
    broker: ports.broker,
    audit: ports.audit,
    logs: ports.logs,
  })
  expect(result).toMatchObject({
    kind: 'protocol_error',
    error: { code: 'PLUGIN_SECURITY_VIOLATION', retryable: false },
  })
  expect(responseWrites).toBe(0)
  expect(JSON.stringify(result)).not.toContain(plaintext)
})

it.each([
  ['tenant_id', IDS.plugin],
  ['installation_id', IDS.plugin],
  ['attempt_id', IDS.plugin],
  ['permission_epoch', 2],
] as const)(
  'rejects an opaque secret reference with forged or mismatched %s before child output',
  async (field, mismatchedValue) => {
    const capabilityRequest = {
      v: 1 as const,
      id: `rpc_mismatched_${field}_12345678`,
      method: 'secrets.get.v1' as const,
      params: { key: 'FIXTURE_SECRET' },
    }
    const ports = executionPorts()
    let responseWrites = 0
    ports.broker.handle = async (request) => ({
      response: {
        v: 1,
        id: request.id,
        ok: true,
        result: secretReferenceFixture(request.id, { [field]: mismatchedValue }),
      },
      sensitiveValues: [],
    })
    const result = await executeChildInvocation({
      executable: process.execPath,
      entrypointPath: fixturePath('success.mjs'),
      bundleRoot: fixturePath('.'),
      scratchPath: await temporaryDirectory(),
      invocation: invocation(new Date(Date.now() + 5_000)),
      cancellationSignal: new AbortController().signal,
      process: {
        spawn: () =>
          childWithCapabilityFrame(encodeCapabilityRpcRequestFrame(capabilityRequest), {
            write: async () => {
              responseWrites += 1
            },
            end: async () => undefined,
            abort: () => undefined,
          }),
      },
      clock: ports.clock,
      broker: ports.broker,
      audit: ports.audit,
      logs: ports.logs,
    })
    expect(result).toMatchObject({
      kind: 'protocol_error',
      error: { code: 'PLUGIN_PROTOCOL_INTEGRITY_INVALID', retryable: false },
    })
    expect(responseWrites).toBe(0)
  }
)

it.each([
  ['runtime.log.v1', { level: 'info', message: SECRET_HANDLE_ID }],
  ['storage.query.v1', { sql: 'select 1', parameters: [SECRET_HANDLE_ID] }],
  [
    'core.tasks.command.v1',
    { input: { secret_reference: secretReferenceFixture('rpc_fake_12345678') } },
  ],
] as const)(
  'rejects a secret handle in forbidden %s parameters before broker',
  async (method, params) => {
    const ports = executionPorts()
    let brokerCalls = 0
    ports.broker.handle = async (request) => {
      brokerCalls += 1
      return { response: { v: 1, id: request.id, ok: true, result: null }, sensitiveValues: [] }
    }
    const frame = invalidCapabilityFrame({
      v: 1,
      id: `rpc_forbidden_handle_${brokerCalls}_12345678`,
      method,
      params,
    })
    const result = await executeChildInvocation({
      executable: process.execPath,
      entrypointPath: fixturePath('success.mjs'),
      bundleRoot: fixturePath('.'),
      scratchPath: await temporaryDirectory(),
      invocation: invocation(new Date(Date.now() + 5_000)),
      cancellationSignal: new AbortController().signal,
      process: { spawn: () => childWithCapabilityFrame(frame) },
      clock: ports.clock,
      broker: ports.broker,
      audit: ports.audit,
      logs: ports.logs,
    })
    expect(result).toMatchObject({
      kind: 'protocol_error',
      error: { code: 'PLUGIN_PROTOCOL_INTEGRITY_INVALID', retryable: false },
    })
    expect(brokerCalls).toBe(0)
    expect(ports.auditEvents).toEqual([])
  }
)

it('rejects a method-invalid broker response before writing it to the child', async () => {
  const capabilityRequest = {
    v: 1 as const,
    id: 'rpc_method_bound_response_12345678',
    method: 'storage.query.v1' as const,
    params: { sql: 'select 1', max_rows: 1 },
  }
  const frame = encodeCapabilityRpcRequestFrame(capabilityRequest)
  const ports = executionPorts()
  let brokerCalls = 0
  ports.broker.handle = async (request) => {
    brokerCalls += 1
    return {
      response: { v: 1, id: request.id, ok: true, result: null },
      sensitiveValues: [],
    }
  }
  const result = await executeChildInvocation({
    executable: process.execPath,
    entrypointPath: fixturePath('success.mjs'),
    bundleRoot: fixturePath('.'),
    scratchPath: await temporaryDirectory(),
    invocation: invocation(new Date(Date.now() + 5_000)),
    cancellationSignal: new AbortController().signal,
    process: { spawn: () => childWithCapabilityFrame(frame) },
    clock: ports.clock,
    broker: ports.broker,
    audit: ports.audit,
    logs: ports.logs,
  })
  expect(result).toMatchObject({
    kind: 'protocol_error',
    error: { code: 'PLUGIN_PROTOCOL_INTEGRITY_INVALID', retryable: false },
  })
  expect(brokerCalls).toBe(1)
  expect(ports.auditEvents).toEqual(['capability.requested'])
})

const delayedSensitiveReplayCases = [
  {
    label: 'raw log value',
    secret: 'coalesced_secret_value_123456',
    replayRequest: {
      v: 1,
      id: 'rpc_coalesced_log_replay_12345',
      method: 'runtime.log.v1',
      params: { level: 'info', message: 'coalesced_secret_value_123456' },
    },
  },
  {
    label: 'Core value',
    secret: 'core_value_secret_123456',
    replayRequest: {
      v: 1,
      id: 'rpc_coalesced_core_value_1234',
      method: 'core.tasks.command.v1',
      params: { input: { value: 'core_value_secret_123456' } },
    },
  },
  {
    label: 'Core key',
    secret: 'core_key_secret_123456',
    replayRequest: {
      v: 1,
      id: 'rpc_coalesced_core_key_123456',
      method: 'core.tasks.command.v1',
      params: { input: { core_key_secret_123456: true } },
    },
  },
  {
    label: 'JSON-escaped value',
    secret: 'line one\n"quote"\\snowman:\u2603',
    replayRequest: {
      v: 1,
      id: 'rpc_coalesced_escaped_1234567',
      method: 'core.tasks.command.v1',
      params: { input: { value: 'line one\\n\\"quote\\"\\\\snowman:\\u2603' } },
    },
  },
  {
    label: 'percent-encoded value',
    secret: 'percent / secret?value=yes',
    replayRequest: {
      v: 1,
      id: 'rpc_coalesced_percent_1234567',
      method: 'core.tasks.command.v1',
      params: { input: { value: 'percent%20%2F%20secret%3Fvalue%3Dyes' } },
    },
  },
  {
    label: 'canonical object form',
    secret: '"a":1',
    replayRequest: {
      v: 1,
      id: 'rpc_coalesced_canonical_12345',
      method: 'core.tasks.command.v1',
      params: { input: { a: 1 } },
    },
  },
  {
    label: 'Unicode-normalized value',
    secret: 'caf\u00e9_secret_123456',
    replayRequest: {
      v: 1,
      id: 'rpc_coalesced_normalized_1234',
      method: 'core.tasks.command.v1',
      params: { input: { value: 'cafe\u0301_secret_123456' } },
    },
  },
] as const

it.each(delayedSensitiveReplayCases)(
  'serializes a coalesced $label request behind delayed sensitive registration',
  async ({ secret, replayRequest }) => {
    const secretRequest = {
      v: 1 as const,
      id: 'rpc_coalesced_secret_12345678',
      method: 'secrets.get.v1' as const,
      params: { key: 'FIXTURE_SECRET' },
    }
    const frame = Buffer.concat([
      encodeCapabilityRpcRequestFrame(secretRequest),
      encodeCapabilityRpcRequestFrame(replayRequest),
    ])
    const ports = executionPorts()
    const brokerMethods: string[] = []
    ports.broker.handle = async (request) => {
      brokerMethods.push(request.method)
      if (request.method === 'secrets.get.v1') {
        await new Promise((resolve) => setTimeout(resolve, 10))
        return {
          response: {
            v: 1,
            id: request.id,
            ok: true,
            result: secretReferenceFixture(request.id),
          },
          sensitiveValues: [secret],
        }
      }
      return {
        response: { v: 1, id: request.id, ok: true, result: null },
        sensitiveValues: [],
      }
    }
    const result = await executeChildInvocation({
      executable: process.execPath,
      entrypointPath: fixturePath('success.mjs'),
      bundleRoot: fixturePath('.'),
      scratchPath: await temporaryDirectory(),
      invocation: invocation(new Date(Date.now() + 5_000)),
      cancellationSignal: new AbortController().signal,
      process: { spawn: () => childWithCapabilityFrame(frame) },
      clock: ports.clock,
      broker: ports.broker,
      audit: ports.audit,
      logs: ports.logs,
    })
    expect(result).toMatchObject({
      kind: 'protocol_error',
      error: { code: 'PLUGIN_SECURITY_VIOLATION', retryable: false },
    })
    expect(brokerMethods).toEqual(['secrets.get.v1'])
    expect(ports.auditEvents).toEqual(['capability.requested', 'capability.responded'])
  }
)

it('serializes coalesced requests behind sensitive values from every broker method', async () => {
  const secret = 'core_sensitive_value_123456'
  const coreRequest = {
    v: 1 as const,
    id: 'rpc_coalesced_core_12345678',
    method: 'core.tasks.read.v1' as const,
    params: { input: { task_id: 'task_123' } },
  }
  const replayRequest = {
    v: 1 as const,
    id: 'rpc_coalesced_core_replay_1234',
    method: 'runtime.log.v1' as const,
    params: { level: 'info' as const, message: secret },
  }
  const frame = Buffer.concat([
    encodeCapabilityRpcRequestFrame(coreRequest),
    encodeCapabilityRpcRequestFrame(replayRequest),
  ])
  const ports = executionPorts()
  const brokerMethods: string[] = []
  ports.broker.handle = async (request) => {
    brokerMethods.push(request.method)
    if (request.method === 'core.tasks.read.v1') {
      await new Promise((resolve) => setTimeout(resolve, 10))
      return {
        response: { v: 1, id: request.id, ok: true, result: { ok: true } },
        sensitiveValues: [secret],
      }
    }
    return {
      response: { v: 1, id: request.id, ok: true, result: null },
      sensitiveValues: [],
    }
  }
  const result = await executeChildInvocation({
    executable: process.execPath,
    entrypointPath: fixturePath('success.mjs'),
    bundleRoot: fixturePath('.'),
    scratchPath: await temporaryDirectory(),
    invocation: invocation(new Date(Date.now() + 5_000)),
    cancellationSignal: new AbortController().signal,
    process: { spawn: () => childWithCapabilityFrame(frame) },
    clock: ports.clock,
    broker: ports.broker,
    audit: ports.audit,
    logs: ports.logs,
  })
  expect(result).toMatchObject({
    kind: 'protocol_error',
    error: { code: 'PLUGIN_SECURITY_VIOLATION', retryable: false },
  })
  expect(brokerMethods).toEqual(['core.tasks.read.v1'])
  expect(ports.auditEvents).toEqual(['capability.requested', 'capability.responded'])
})

it('does not dispatch a coalesced request after a prior broker result fails validation', async () => {
  const queryRequest = {
    v: 1 as const,
    id: 'rpc_invalid_query_result_12345',
    method: 'storage.query.v1' as const,
    params: { sql: 'select 1', max_rows: 1 },
  }
  const laterRequest = {
    v: 1 as const,
    id: 'rpc_after_invalid_result_1234',
    method: 'runtime.log.v1' as const,
    params: { level: 'info' as const, message: 'must not run' },
  }
  const frame = Buffer.concat([
    encodeCapabilityRpcRequestFrame(queryRequest),
    encodeCapabilityRpcRequestFrame(laterRequest),
  ])
  const ports = executionPorts()
  const brokerMethods: string[] = []
  ports.broker.handle = async (request) => {
    brokerMethods.push(request.method)
    return {
      response: { v: 1, id: request.id, ok: true, result: null },
      sensitiveValues: [],
    }
  }
  const result = await executeChildInvocation({
    executable: process.execPath,
    entrypointPath: fixturePath('success.mjs'),
    bundleRoot: fixturePath('.'),
    scratchPath: await temporaryDirectory(),
    invocation: invocation(new Date(Date.now() + 5_000)),
    cancellationSignal: new AbortController().signal,
    process: { spawn: () => childWithCapabilityFrame(frame) },
    clock: ports.clock,
    broker: ports.broker,
    audit: ports.audit,
    logs: ports.logs,
  })
  expect(result).toMatchObject({
    kind: 'protocol_error',
    error: { code: 'PLUGIN_PROTOCOL_INTEGRITY_INVALID', retryable: false },
  })
  expect(brokerMethods).toEqual(['storage.query.v1'])
  expect(ports.auditEvents).toEqual(['capability.requested'])
})

it('poisons queued capability work after an unexpected predecessor broker rejection', async () => {
  const firstRequest = {
    v: 1 as const,
    id: 'rpc_rejected_predecessor_1234',
    method: 'runtime.log.v1' as const,
    params: { level: 'info' as const, message: 'first' },
  }
  const laterRequest = {
    v: 1 as const,
    id: 'rpc_after_rejected_request_1234',
    method: 'runtime.log.v1' as const,
    params: { level: 'info' as const, message: 'must not run' },
  }
  const frame = Buffer.concat([
    encodeCapabilityRpcRequestFrame(firstRequest),
    encodeCapabilityRpcRequestFrame(laterRequest),
  ])
  const ports = executionPorts()
  const brokerMethods: string[] = []
  let responseWrites = 0
  ports.broker.handle = async (request) => {
    brokerMethods.push(request.method)
    throw new Error('broker unavailable')
  }
  const result = await executeChildInvocation({
    executable: process.execPath,
    entrypointPath: fixturePath('success.mjs'),
    bundleRoot: fixturePath('.'),
    scratchPath: await temporaryDirectory(),
    invocation: invocation(new Date(Date.now() + 5_000)),
    cancellationSignal: new AbortController().signal,
    process: {
      spawn: () =>
        childWithCapabilityFrame(frame, {
          write: async () => {
            responseWrites += 1
          },
          end: async () => undefined,
          abort: () => undefined,
        }),
    },
    clock: ports.clock,
    broker: ports.broker,
    audit: ports.audit,
    logs: ports.logs,
  })
  expect(result).toMatchObject({
    kind: 'crashed',
    error: { code: 'PLUGIN_RUNNER_CRASH', retryable: true },
  })
  expect(brokerMethods).toEqual(['runtime.log.v1'])
  expect(ports.auditEvents).toEqual(['capability.requested', 'capability.responded'])
  expect(responseWrites).toBe(1)
})

it('does not dispatch queued capability work when result shutdown aborts its predecessor', async () => {
  const deadline = new Date(Date.now() + 5_000)
  const pluginInvocation = invocation(deadline)
  const firstRequest = {
    v: 1 as const,
    id: 'rpc_aborted_predecessor_12345',
    method: 'runtime.log.v1' as const,
    params: { level: 'info' as const, message: 'first' },
  }
  const laterRequest = {
    v: 1 as const,
    id: 'rpc_after_aborted_request_12345',
    method: 'runtime.log.v1' as const,
    params: { level: 'info' as const, message: 'must not run' },
  }
  const frame = Buffer.concat([
    encodeCapabilityRpcRequestFrame(firstRequest),
    encodeCapabilityRpcRequestFrame(laterRequest),
  ])
  let firstBrokerStarted: (() => void) | undefined
  const brokerStarted = new Promise<void>((resolve) => {
    firstBrokerStarted = resolve
  })
  let closeCapabilityRequests: (() => void) | undefined
  const capabilityRequestsClosed = new Promise<void>((resolve) => {
    closeCapabilityRequests = resolve
  })
  let resolveExit: ((exit: { code: 0; signal: null }) => void) | undefined
  const exit = new Promise<{ code: 0; signal: null }>((resolve) => {
    resolveExit = resolve
  })
  let responseWrites = 0
  const child: ChildProcessHandle = {
    pid: 434,
    input: acceptingInput(),
    resultOutput: {
      async *[Symbol.asyncIterator]() {
        await brokerStarted
        yield resultEnvelopeBytes(deadline)
        resolveExit?.({ code: 0, signal: null })
      },
      close: async () => undefined,
    },
    logOutput: emptyOutput(),
    capabilityRequests: {
      async *[Symbol.asyncIterator]() {
        yield frame
        await capabilityRequestsClosed
      },
      close: async () => closeCapabilityRequests?.(),
    },
    capabilityResponses: {
      write: async () => {
        responseWrites += 1
      },
      end: async () => undefined,
      abort: () => undefined,
    },
    wait: () => exit,
    killProcessGroup: () => undefined,
  }
  const ports = executionPorts()
  const brokerMethods: string[] = []
  ports.broker.handle = async (request, context) => {
    brokerMethods.push(request.method)
    firstBrokerStarted?.()
    return new Promise((_resolve, reject) => {
      const rejectForAbort = (): void => reject(context.signal.reason)
      if (context.signal.aborted) rejectForAbort()
      else context.signal.addEventListener('abort', rejectForAbort, { once: true })
    })
  }
  const result = await executeChildInvocation({
    executable: process.execPath,
    entrypointPath: fixturePath('success.mjs'),
    bundleRoot: fixturePath('.'),
    scratchPath: await temporaryDirectory(),
    invocation: pluginInvocation,
    cancellationSignal: new AbortController().signal,
    process: { spawn: () => child },
    clock: ports.clock,
    broker: ports.broker,
    audit: ports.audit,
    logs: ports.logs,
  })
  expect(result).toMatchObject({ kind: 'result', result: { ok: true } })
  expect(brokerMethods).toEqual(['runtime.log.v1'])
  expect(ports.auditEvents).toEqual(['capability.requested'])
  expect(responseWrites).toBe(0)
})

it('bounds shutdown while a later coalesced request waits behind a stuck broker', async () => {
  const deadline = new Date(Date.now() + 5_000)
  const firstRequest = {
    v: 1 as const,
    id: 'rpc_stuck_core_request_123456',
    method: 'core.tasks.read.v1' as const,
    params: { input: { task_id: 'task_123' } },
  }
  const laterRequest = {
    v: 1 as const,
    id: 'rpc_after_stuck_request_12345',
    method: 'runtime.log.v1' as const,
    params: { level: 'info' as const, message: 'must not run' },
  }
  const frame = Buffer.concat([
    encodeCapabilityRpcRequestFrame(firstRequest),
    encodeCapabilityRpcRequestFrame(laterRequest),
  ])
  let firstBrokerStarted: (() => void) | undefined
  const brokerStarted = new Promise<void>((resolve) => {
    firstBrokerStarted = resolve
  })
  let closeCapabilityRequests: (() => void) | undefined
  const capabilityRequestsClosed = new Promise<void>((resolve) => {
    closeCapabilityRequests = resolve
  })
  let resolveExit: ((exit: { code: null; signal: 'SIGKILL' }) => void) | undefined
  const exit = new Promise<{ code: null; signal: 'SIGKILL' }>((resolve) => {
    resolveExit = resolve
  })
  const child: ChildProcessHandle = {
    pid: 454,
    input: acceptingInput(),
    resultOutput: {
      async *[Symbol.asyncIterator]() {
        await brokerStarted
        yield resultEnvelopeBytes(deadline)
      },
      close: async () => undefined,
    },
    logOutput: emptyOutput(),
    capabilityRequests: {
      async *[Symbol.asyncIterator]() {
        yield frame
        await capabilityRequestsClosed
      },
      close: async () => closeCapabilityRequests?.(),
    },
    capabilityResponses: acceptingInput(),
    wait: () => exit,
    killProcessGroup: (signal) => {
      if (signal === 'SIGKILL') resolveExit?.({ code: null, signal: 'SIGKILL' })
    },
  }
  const ports = executionPorts()
  const brokerMethods: string[] = []
  ports.broker.handle = async (request) => {
    brokerMethods.push(request.method)
    firstBrokerStarted?.()
    return new Promise(() => undefined)
  }
  const result = await executeChildInvocation({
    executable: process.execPath,
    entrypointPath: fixturePath('success.mjs'),
    bundleRoot: fixturePath('.'),
    scratchPath: await temporaryDirectory(),
    invocation: invocation(deadline),
    cancellationSignal: new AbortController().signal,
    process: { spawn: () => child },
    clock: ports.clock,
    broker: ports.broker,
    audit: ports.audit,
    logs: ports.logs,
  })
  expect(result).toMatchObject({
    kind: 'protocol_error',
    error: { code: 'PLUGIN_PROTOCOL_INTEGRITY_INVALID', retryable: true },
  })
  expect(brokerMethods).toEqual(['core.tasks.read.v1'])
  expect(ports.auditEvents).toEqual(['capability.requested', 'capability.containment_failed'])
})

it('rejects a result followed by an incomplete capability frame at runner shutdown', async () => {
  const deadline = new Date(Date.now() + 5_000)
  let closeCapabilityRequests: (() => void) | undefined
  const capabilityRequestsClosed = new Promise<void>((resolve) => {
    closeCapabilityRequests = resolve
  })
  const capabilityRequests: ChildOutputPort = {
    async *[Symbol.asyncIterator]() {
      yield Buffer.from([0x00, 0x00, 0x00, 0x08, 0x7b])
      await capabilityRequestsClosed
    },
    close: async () => closeCapabilityRequests?.(),
  }
  let resolveExit: ((exit: { code: null; signal: 'SIGKILL' }) => void) | undefined
  const exit = new Promise<{ code: null; signal: 'SIGKILL' }>((resolve) => {
    resolveExit = resolve
  })
  const child: ChildProcessHandle = {
    pid: 404,
    input: acceptingInput(),
    resultOutput: {
      async *[Symbol.asyncIterator]() {
        yield resultEnvelopeBytes(deadline)
      },
      close: async () => undefined,
    },
    logOutput: emptyOutput(),
    capabilityRequests,
    capabilityResponses: acceptingInput(),
    wait: () => exit,
    killProcessGroup: (signal) => {
      if (signal === 'SIGKILL') resolveExit?.({ code: null, signal: 'SIGKILL' })
    },
  }
  const ports = executionPorts()
  const result = await executeChildInvocation({
    executable: process.execPath,
    entrypointPath: fixturePath('success.mjs'),
    bundleRoot: fixturePath('.'),
    scratchPath: await temporaryDirectory(),
    invocation: invocation(deadline),
    cancellationSignal: new AbortController().signal,
    process: { spawn: () => child },
    clock: ports.clock,
    broker: ports.broker,
    audit: ports.audit,
    logs: ports.logs,
  })
  expect(result).toMatchObject({
    kind: 'protocol_error',
    error: { code: 'PLUGIN_PROTOCOL_INTEGRITY_INVALID', retryable: false },
    exit: { signal: 'SIGKILL' },
  })
})

it('fails closed after a bounded log abort while preserving buffered log bytes', async () => {
  const deadline = new Date(Date.now() + 5_000)
  let closeLogOutput: (() => void) | undefined
  const logClosed = new Promise<void>((resolve) => {
    closeLogOutput = resolve
  })
  let resolveExit: ((exit: { code: 0; signal: null }) => void) | undefined
  const exit = new Promise<{ code: 0; signal: null }>((resolve) => {
    resolveExit = resolve
  })
  const child: ChildProcessHandle = {
    pid: 505,
    input: acceptingInput(),
    resultOutput: {
      async *[Symbol.asyncIterator]() {
        yield resultEnvelopeBytes(deadline)
        resolveExit?.({ code: 0, signal: null })
      },
      close: async () => undefined,
    },
    logOutput: {
      async *[Symbol.asyncIterator]() {
        yield Buffer.from('buffered before stalled EOF\n')
        await logClosed
      },
      close: async () => closeLogOutput?.(),
    },
    capabilityRequests: emptyOutput(),
    capabilityResponses: acceptingInput(),
    wait: () => exit,
    killProcessGroup: () => undefined,
  }
  const ports = executionPorts()
  const result = await executeChildInvocation({
    executable: process.execPath,
    entrypointPath: fixturePath('success.mjs'),
    bundleRoot: fixturePath('.'),
    scratchPath: await temporaryDirectory(),
    invocation: invocation(deadline),
    cancellationSignal: new AbortController().signal,
    process: { spawn: () => child },
    clock: ports.clock,
    broker: ports.broker,
    audit: ports.audit,
    logs: ports.logs,
  })
  expect(result).toMatchObject({
    kind: 'protocol_error',
    error: { code: 'PLUGIN_PROTOCOL_INTEGRITY_INVALID', retryable: true },
  })
  expect(ports.logRecords).toEqual([{ utf8: 'buffered before stalled EOF\n', truncated: true }])
})

it('bounds a backpressured capability response before terminating the child', async () => {
  const deadline = new Date(Date.now() + 5_000)
  const requestPayload = Buffer.from(
    JSON.stringify({
      v: 1,
      id: 'rpc_backpressure_12345678',
      method: 'runtime.log.v1',
      params: { level: 'info', message: 'blocked response' },
    })
  )
  const requestFrame = Buffer.alloc(4 + requestPayload.byteLength)
  requestFrame.writeUInt32BE(requestPayload.byteLength, 0)
  requestPayload.copy(requestFrame, 4)
  let closeCapabilityRequests: (() => void) | undefined
  const capabilityRequestsClosed = new Promise<void>((resolve) => {
    closeCapabilityRequests = resolve
  })
  let responseWriteStarted: (() => void) | undefined
  const responseWriting = new Promise<void>((resolve) => {
    responseWriteStarted = resolve
  })
  let resolveExit: ((exit: { code: null; signal: 'SIGKILL' }) => void) | undefined
  const exit = new Promise<{ code: null; signal: 'SIGKILL' }>((resolve) => {
    resolveExit = resolve
  })
  const child: ChildProcessHandle = {
    pid: 606,
    input: acceptingInput(),
    resultOutput: {
      async *[Symbol.asyncIterator]() {
        await responseWriting
        yield resultEnvelopeBytes(deadline)
      },
      close: async () => undefined,
    },
    logOutput: emptyOutput(),
    capabilityRequests: {
      async *[Symbol.asyncIterator]() {
        yield requestFrame
        await capabilityRequestsClosed
      },
      close: async () => closeCapabilityRequests?.(),
    },
    capabilityResponses: {
      write: async () => {
        responseWriteStarted?.()
        return new Promise(() => undefined)
      },
      end: async () => undefined,
      abort: () => undefined,
    },
    wait: () => exit,
    killProcessGroup: (signal) => {
      if (signal === 'SIGKILL') resolveExit?.({ code: null, signal: 'SIGKILL' })
    },
  }
  const ports = executionPorts()
  const result = await executeChildInvocation({
    executable: process.execPath,
    entrypointPath: fixturePath('success.mjs'),
    bundleRoot: fixturePath('.'),
    scratchPath: await temporaryDirectory(),
    invocation: invocation(deadline),
    cancellationSignal: new AbortController().signal,
    process: { spawn: () => child },
    clock: ports.clock,
    broker: ports.broker,
    audit: ports.audit,
    logs: ports.logs,
  })
  expect(result).toMatchObject({
    kind: 'protocol_error',
    error: { code: 'PLUGIN_PROTOCOL_INTEGRITY_INVALID', retryable: true },
    exit: { signal: 'SIGKILL' },
  })
  expect(ports.auditEvents).toContain('capability.containment_failed')
})
