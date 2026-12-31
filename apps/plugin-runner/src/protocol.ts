import {
  CapabilityRpcRequestFrameSession,
  MAX_CAPABILITY_FRAME_BYTES,
  MAX_INVOCATION_FRAME_BYTES,
  MAX_LOG_BYTES_PER_ATTEMPT,
  MAX_RPC_PARALLELISM,
  PluginResultLineSession,
  PluginWireProtocolError,
  PluginInvocationEnvelopeSchema,
  encodeCapabilityRpcResponseFrame,
  encodePluginInvocationLine,
  secretReferenceV1MatchesContextShape,
  serializedJsonBytes,
  validateCapabilityRpcResponseV1,
  type CapabilityRpcRequestV1,
  type CapabilityRpcResponse,
  type PluginError,
  type PluginInvocationEnvelope,
  type PluginResultEnvelope,
} from '@sara/plugin-contracts'

import { assertAuthorizationCurrent } from './attestation'
import { buildChildEnvironment } from './environment'
import { RunnerFault, asPluginError, sanitizePluginError } from './fault'
import { SensitiveValueTracker } from './sensitive-values'
import type {
  AttemptLogPort,
  AuditPort,
  CapabilityBrokerPort,
  ChildExit,
  ChildOutputPort,
  ChildProcessHandle,
  ClockPort,
  ProcessPort,
} from './ports'

const CAPABILITY_TOTAL_BYTES = MAX_CAPABILITY_FRAME_BYTES * 16
const CAPABILITY_BROKER_DRAIN_GRACE_MS = 100
const CAPABILITY_RESPONSE_DRAIN_GRACE_MS = 100
const CAPABILITY_EOF_GRACE_MS = 100
const LOG_DRAIN_GRACE_MS = 250
const fatalUtf8 = new TextDecoder('utf-8', { fatal: true })

/**
 * OPS-702: the runner-owned V8 old-space heap ceiling for every plugin child, injected as
 * `--max-old-space-size` (MB). `RunnerSupervisorConfig.memoryLimitMb` is the trusted, validated
 * source of the configured value; this default only covers a caller (e.g. a direct
 * `executeChildInvocation` call, as most of this package's own tests are) that does not resolve
 * one itself.
 *
 * What this bounds: the plugin child's own V8-managed JavaScript heap only.
 *
 * What this does NOT bound, and must not be assumed to:
 * - native/C++ addon memory and `Buffer`/TypedArray allocation, which V8 tracks as external memory
 *   outside old-space and does not count against this ceiling;
 * - memory used by any process the plugin itself spawns -- `--max-old-space-size` only ever
 *   configures the V8 isolate of the process that receives it;
 * - anything before V8 finishes starting, or after this process's own exit is observed.
 *
 * Follow-up: an OS-level limit (cgroup `memory.max` / `prlimit RLIMIT_AS`) is the actual
 * process-wide trust boundary and lands with the dedicated process-isolation work (TD-046). Until
 * then this is a same-process V8 safety net, not a hard ceiling on everything the child can touch.
 */
export const DEFAULT_PLUGIN_MEMORY_LIMIT_MB = 256
export const PLUGIN_MEMORY_LIMIT_MB_MIN = 32
export const PLUGIN_MEMORY_LIMIT_MB_MAX = 2048

/**
 * V8 prints this marker to stderr immediately before it aborts the process on an old-space heap
 * ceiling (`node::OOMErrorHandler`); Node then terminates via `SIGABRT` (surfaced here as exit
 * code 134 -- 128 + SIGABRT's signal number -- on a host that cannot report the signal itself).
 * Classification as a memory-limit fault requires both the marker text and the abnormal exit:
 * matching only the exit shape would also catch an unrelated native abort, and matching only the
 * marker text would let a plugin forge the classification by writing it to its own stderr without
 * ever exhausting the heap.
 */
const V8_HEAP_OOM_MARKER = /FATAL ERROR:[\s\S]*?JavaScript heap out of memory/u

const isPluginMemoryLimitExhaustion = (exit: ChildExit | null, logText: string): boolean => {
  if (exit === null) return false
  const abortedOnHeapCeiling =
    exit.signal === 'SIGABRT' || (exit.signal === null && exit.code === 134)
  return abortedOnHeapCeiling && V8_HEAP_OOM_MARKER.test(logText)
}

const memoryLimitFault = new RunnerFault(
  'PLUGIN_MEMORY_LIMIT',
  'Plugin child exceeded its configured V8 heap memory limit.',
  false
)

/**
 * TD-046 S1: under kernel containment the memory classification comes from the scope's
 * `memory.events` `oom_kill` counter only. The V8 ceiling stays injected as an early warning, but
 * its stderr marker is no longer evidence: a plugin can print it and abort itself, it cannot make
 * the kernel count an OOM kill it did not cause.
 */
const kernelMemoryLimitFault = new RunnerFault(
  'PLUGIN_MEMORY_LIMIT',
  'Plugin child exceeded its kernel memory limit.',
  false
)

const containmentUnsettledError: PluginError = {
  code: 'PLUGIN_RUNNER_CRASH',
  message: 'Plugin child containment did not prove that no descendant remains.',
  retryable: false,
}

interface CollectedOutput {
  readonly bytes: Uint8Array
  readonly truncated: boolean
}

interface BoundedOutputSession {
  readonly completion: Promise<CollectedOutput>
  snapshot(): CollectedOutput
}

interface ChildExecutionRequest {
  readonly executable: string
  readonly entrypointPath: string
  readonly bundleRoot: string
  readonly scratchPath: string
  readonly invocation: PluginInvocationEnvelope
  readonly cancellationSignal: AbortSignal
  /** Runner-owned controller shared with its private per-invocation broker composition. */
  readonly invocationAbort?: AbortController
  readonly process: ProcessPort
  readonly clock: ClockPort
  readonly broker: CapabilityBrokerPort
  readonly audit: AuditPort
  readonly logs: AttemptLogPort
  /**
   * V8 old-space heap ceiling (MB) for this child. Runner-owned and trusted only: it must never be
   * derived from plugin or manifest input. Optional so existing direct callers of
   * `executeChildInvocation` keep compiling; falls back to `DEFAULT_PLUGIN_MEMORY_LIMIT_MB`.
   * `RunnerSupervisor` always resolves and passes an explicit value from
   * `RunnerSupervisorConfig.memoryLimitMb`.
   */
  readonly memoryLimitMb?: number
}

export type ChildExecutionOutcome =
  | {
      readonly kind: 'result'
      readonly result: PluginResultEnvelope
      readonly exit: ChildExit
      readonly startedAt: Date
      readonly finishedAt: Date
    }
  | {
      readonly kind: 'crashed' | 'timed_out' | 'cancelled' | 'protocol_error'
      readonly error: PluginError
      readonly exit: ChildExit | null
      readonly startedAt: Date
      readonly finishedAt: Date
    }

const decodeFatalUtf8 = (bytes: Uint8Array, label: string): string => {
  try {
    return fatalUtf8.decode(bytes)
  } catch {
    throw new RunnerFault(
      'PLUGIN_PROTOCOL_INTEGRITY_INVALID',
      `${label} is not valid UTF-8.`,
      false
    )
  }
}

const collectBounded = (
  output: ChildOutputPort,
  maximumBytes: number,
  label: string
): BoundedOutputSession => {
  const chunks: Uint8Array[] = []
  let retained = 0
  let totalBytes = 0
  const validator = new TextDecoder('utf-8', { fatal: true })
  const snapshot = (): CollectedOutput => {
    let bytes = Buffer.concat(chunks.map((chunk) => Buffer.from(chunk)))
    if (totalBytes > maximumBytes) {
      let boundary = maximumBytes
      while (boundary > Math.max(0, maximumBytes - 4)) {
        try {
          fatalUtf8.decode(bytes.subarray(0, boundary))
          break
        } catch {
          boundary -= 1
        }
      }
      bytes = bytes.subarray(0, boundary)
    }
    return {
      bytes,
      truncated: totalBytes > maximumBytes,
    }
  }
  const completion = (async (): Promise<CollectedOutput> => {
    for await (const rawChunk of output) {
      const chunk = Buffer.from(rawChunk)
      try {
        validator.decode(chunk, { stream: true })
      } catch {
        throw new RunnerFault(
          'PLUGIN_PROTOCOL_INTEGRITY_INVALID',
          `${label} is not valid UTF-8.`,
          false
        )
      }
      totalBytes += chunk.byteLength
      if (retained < maximumBytes + 3) {
        const kept = chunk.subarray(0, maximumBytes + 3 - retained)
        if (kept.byteLength > 0) chunks.push(kept)
        retained += kept.byteLength
      }
    }
    try {
      validator.decode()
    } catch {
      throw new RunnerFault(
        'PLUGIN_PROTOCOL_INTEGRITY_INVALID',
        `${label} is not valid UTF-8.`,
        false
      )
    }
    return snapshot()
  })()
  return { completion, snapshot }
}

type WireOverflowCode = 'PLUGIN_PAYLOAD_LIMIT_EXCEEDED' | 'PLUGIN_RESULT_LIMIT_EXCEEDED'

const asRunnerWireError = (
  error: unknown,
  overflowCode: WireOverflowCode,
  label: string
): unknown =>
  error instanceof PluginWireProtocolError
    ? new RunnerFault(
        error.violation === 'OVERSIZED_FRAME' ? overflowCode : 'PLUGIN_PROTOCOL_INTEGRITY_INVALID',
        `${label} violated the canonical wire protocol.`,
        false
      )
    : error

interface ResultReadSession {
  /** Schema-valid line observed, but intentionally not trusted until completion proves EOF. */
  readonly candidateObserved: Promise<void>
  readonly completion: Promise<PluginResultEnvelope>
}

const readResultLine = (output: ChildOutputPort): ResultReadSession => {
  let resolveCandidate: (() => void) | undefined
  let candidateObserved = false
  const candidate = new Promise<void>((resolve) => {
    resolveCandidate = resolve
  })
  const completion = (async (): Promise<PluginResultEnvelope> => {
    const session = new PluginResultLineSession()
    try {
      for await (const chunk of output) {
        session.push(chunk)
        if (!candidateObserved && chunk.byteLength > 0 && session.bufferedBytes === 0) {
          candidateObserved = true
          resolveCandidate?.()
        }
      }
      return session.finish()
    } catch (error) {
      if (error instanceof PluginWireProtocolError && error.violation === 'MISSING_LF_TERMINATOR') {
        throw new RunnerFault(
          'PLUGIN_RUNNER_CRASH',
          'Plugin exited without a newline-terminated result.',
          true
        )
      }
      throw asRunnerWireError(error, 'PLUGIN_RESULT_LIMIT_EXCEEDED', 'Plugin result')
    }
  })()
  return { candidateObserved: candidate, completion }
}

const safeBrokerFailure = (
  request: CapabilityRpcRequestV1,
  error: unknown
): Extract<CapabilityRpcResponse, { readonly ok: false }> => ({
  v: 1,
  id: request.id,
  ok: false,
  error: asPluginError(error),
})

type GraceResult<T> =
  | { readonly status: 'settled'; readonly value: T }
  | { readonly status: 'timed_out' }

const awaitWithGrace = async <T>(
  task: Promise<T>,
  clock: ClockPort,
  milliseconds: number
): Promise<GraceResult<T>> => {
  const observed = task.then(
    (value) => ({ status: 'fulfilled' as const, value }),
    (error: unknown) => ({ status: 'rejected' as const, error })
  )
  let settled = false
  void observed.then(() => {
    settled = true
  })
  await Promise.resolve()
  await Promise.resolve()
  if (settled) {
    const result = await observed
    if (result.status === 'rejected') throw result.error
    return { status: 'settled', value: result.value }
  }
  const timerAbort = new AbortController()
  const timeout = clock.sleep(milliseconds, timerAbort.signal).then(
    () => ({ status: 'timed_out' as const }),
    () => never()
  )
  const result = await Promise.race([observed, timeout])
  if (result.status === 'timed_out') return result
  timerAbort.abort(new Error('Graceful drain completed.'))
  if (result.status === 'rejected') throw result.error
  return { status: 'settled', value: result.value }
}

interface CapabilitySession {
  readonly failure: Promise<never>
  readonly secrets: SensitiveValueTracker
  stop(reason: Error): Promise<void>
}

interface HandledCapabilityFrame {
  readonly response: CapabilityRpcResponse
  readonly sequencingFailure: RunnerFault | null
}

const startCapabilitySession = (
  child: ChildProcessHandle,
  request: ChildExecutionRequest,
  invocationAbort: AbortController
): CapabilitySession => {
  const secrets = new SensitiveValueTracker()
  const pending = new Set<Promise<HandledCapabilityFrame>>()
  const decoder = new CapabilityRpcRequestFrameSession()
  let stopping = false
  let requestReachedEof = false
  let decoderFailed = false
  let totalBytes = 0
  let writeTail = Promise.resolve()
  let sensitiveRegistrationTail = Promise.resolve()
  let stoppingReason: Error | null = null
  let sessionSecurityFailure: RunnerFault | null = null
  let rejectFailure: (error: unknown) => void = () => undefined
  const failure = new Promise<never>((_resolve, reject) => {
    rejectFailure = reject
  })

  const writeResponse = (
    capabilityRequest: CapabilityRpcRequestV1,
    response: CapabilityRpcResponse
  ): Promise<void> => {
    writeTail = writeTail.then(async () => {
      let frame: Uint8Array
      try {
        frame = encodeCapabilityRpcResponseFrame(capabilityRequest, response)
      } catch (error) {
        throw asRunnerWireError(error, 'PLUGIN_RESULT_LIMIT_EXCEEDED', 'Capability response')
      }
      await child.capabilityResponses.write(frame)
    })
    return writeTail
  }

  const isSessionStopping = (): boolean => stopping || invocationAbort.signal.aborted

  const stableStoppingReason = (): Error => {
    if (stoppingReason !== null) return stoppingReason
    const signalReason = invocationAbort.signal.reason
    stoppingReason =
      signalReason instanceof Error
        ? signalReason
        : new RunnerFault(
            'PLUGIN_DISPATCH_CANCELLED',
            'Capability session is no longer active.',
            false
          )
    return stoppingReason
  }

  const assertSessionActive = (): void => {
    if (isSessionStopping()) throw stableStoppingReason()
  }

  const handleFrame = async (
    capabilityRequest: CapabilityRpcRequestV1,
    precedingSensitiveRegistration: Promise<void>
  ): Promise<HandledCapabilityFrame> => {
    await precedingSensitiveRegistration
    assertSessionActive()
    if (secrets.containsDecodedJson(capabilityRequest)) {
      const failure = new RunnerFault(
        'PLUGIN_SECURITY_VIOLATION',
        'Plugin attempted to reuse brokered secret material in a capability request.',
        false
      )
      sessionSecurityFailure ??= failure
      throw failure
    }
    assertSessionActive()
    await request.audit.record({
      type: 'capability.requested',
      occurredAt: request.clock.now(),
      dispatchId: request.invocation.dispatch_id,
      attemptId: request.invocation.attempt_id,
      details: { id: capabilityRequest.id, method: capabilityRequest.method },
    })
    assertSessionActive()
    let response: CapabilityRpcResponse
    let sequencingFailure: RunnerFault | null = null
    try {
      const brokerResult = await request.broker.handle(capabilityRequest, {
        tenantId: request.invocation.launch_authorization.tenant_id,
        installationId: request.invocation.launch_authorization.installation_id,
        pluginId: request.invocation.launch_authorization.plugin_id,
        pluginSlug: request.invocation.launch_authorization.plugin_slug,
        dispatchId: request.invocation.dispatch_id,
        attemptId: request.invocation.attempt_id,
        actor: request.invocation.actor,
        idempotencyKey: request.invocation.idempotency_key,
        deadlineAt: request.invocation.deadline_at,
        permissionSnapshot: request.invocation.permission_snapshot,
        signal: invocationAbort.signal,
      })
      secrets.add(brokerResult.sensitiveValues)
      assertSessionActive()
      if (brokerResult.response.ok) response = brokerResult.response
      else {
        const error = sanitizePluginError(brokerResult.response.error)
        response = {
          ...brokerResult.response,
          error: { ...error, message: secrets.redact(error.message) },
        }
      }
    } catch (error) {
      if (isSessionStopping()) throw stableStoppingReason()
      response = safeBrokerFailure(capabilityRequest, error)
      sequencingFailure = new RunnerFault(
        response.error.code,
        response.error.message,
        response.error.retryable
      )
    }
    const responseParsed = validateCapabilityRpcResponseV1(capabilityRequest, response)
    if (!responseParsed.success) {
      throw new RunnerFault(
        'PLUGIN_PROTOCOL_INTEGRITY_INVALID',
        'Capability broker returned an invalid response.',
        false
      )
    }
    if (
      capabilityRequest.method === 'secrets.get.v1' &&
      responseParsed.data.ok &&
      !secretReferenceV1MatchesContextShape(responseParsed.data.result, {
        tenant_id: request.invocation.launch_authorization.tenant_id,
        installation_id: request.invocation.launch_authorization.installation_id,
        attempt_id: request.invocation.attempt_id,
        permission_epoch: request.invocation.permission_snapshot.permission_epoch,
      })
    ) {
      throw new RunnerFault(
        'PLUGIN_PROTOCOL_INTEGRITY_INVALID',
        'Capability broker returned a secret reference for a different invocation context.',
        false
      )
    }
    if (responseParsed.data.ok && secrets.containsDecodedJson(responseParsed.data.result)) {
      throw new RunnerFault(
        'PLUGIN_SECURITY_VIOLATION',
        'Capability broker attempted to serialize sensitive material to the plugin.',
        false
      )
    }
    assertSessionActive()
    await request.audit.record({
      type: 'capability.responded',
      occurredAt: request.clock.now(),
      dispatchId: request.invocation.dispatch_id,
      attemptId: request.invocation.attempt_id,
      details: { id: capabilityRequest.id, ok: responseParsed.data.ok },
    })
    assertSessionActive()
    return { response: responseParsed.data, sequencingFailure }
  }

  const loop = (async (): Promise<void> => {
    try {
      for await (const chunk of child.capabilityRequests) {
        totalBytes += chunk.byteLength
        if (totalBytes > CAPABILITY_TOTAL_BYTES) {
          throw new RunnerFault(
            'PLUGIN_PAYLOAD_LIMIT_EXCEEDED',
            'Capability transport exceeds attempt limit.',
            false
          )
        }
        let capabilityRequests: readonly CapabilityRpcRequestV1[]
        try {
          capabilityRequests = decoder.push(chunk)
        } catch (error) {
          decoderFailed = true
          throw asRunnerWireError(error, 'PLUGIN_PAYLOAD_LIMIT_EXCEEDED', 'Capability request')
        }
        if (stopping && capabilityRequests.length > 0) {
          throw new RunnerFault(
            'PLUGIN_PROTOCOL_INTEGRITY_INVALID',
            'Capability request arrived after the plugin result.',
            false
          )
        }
        for (const capabilityRequest of capabilityRequests) {
          const precedingSensitiveRegistration = sensitiveRegistrationTail
          const task = handleFrame(capabilityRequest, precedingSensitiveRegistration)
          sensitiveRegistrationTail = task.then(({ sequencingFailure }) => {
            if (sequencingFailure !== null) throw sequencingFailure
          })
          void sensitiveRegistrationTail.catch(() => undefined)
          pending.add(task)
          task.then(
            ({ response }) => {
              pending.delete(task)
              if (!stopping) void writeResponse(capabilityRequest, response).catch(rejectFailure)
            },
            (error) => {
              pending.delete(task)
              if (!stopping) rejectFailure(error)
            }
          )
          if (pending.size >= MAX_RPC_PARALLELISM) await Promise.race(pending)
        }
      }
      requestReachedEof = true
    } catch (error) {
      if (!stopping || error instanceof RunnerFault) throw error
    }
    if (!decoderFailed) {
      try {
        decoder.finish()
      } catch (error) {
        throw asRunnerWireError(error, 'PLUGIN_PAYLOAD_LIMIT_EXCEEDED', 'Capability request')
      }
    }
  })()
  void loop.catch((error: unknown) => {
    if (!stopping) rejectFailure(error)
  })

  let stopPromise: Promise<void> | null = null
  return {
    failure,
    secrets,
    stop: (reason): Promise<void> => {
      if (stopPromise !== null) return stopPromise
      stoppingReason ??= reason
      stopPromise = (async (): Promise<void> => {
        stopping = true
        if (!invocationAbort.signal.aborted) invocationAbort.abort(reason)
        let containmentFailure: RunnerFault | null = null
        const recordContainmentFailure = async (stage: 'broker' | 'response'): Promise<void> => {
          containmentFailure ??= new RunnerFault(
            'PLUGIN_PROTOCOL_INTEGRITY_INVALID',
            'Capability work did not settle within the bounded shutdown drain.',
            true
          )
          await request.audit.record({
            type: 'capability.containment_failed',
            occurredAt: request.clock.now(),
            dispatchId: request.invocation.dispatch_id,
            attemptId: request.invocation.attempt_id,
            details: { stage },
          })
        }
        const brokerDrain = await awaitWithGrace(
          Promise.allSettled([...pending]),
          request.clock,
          CAPABILITY_BROKER_DRAIN_GRACE_MS
        )
        if (brokerDrain.status === 'timed_out') await recordContainmentFailure('broker')
        let responseTransportFailed = false
        try {
          const responseDrain = await awaitWithGrace(
            writeTail,
            request.clock,
            CAPABILITY_RESPONSE_DRAIN_GRACE_MS
          )
          if (responseDrain.status === 'timed_out') {
            responseTransportFailed = true
            await recordContainmentFailure('response')
          }
        } catch {
          responseTransportFailed = true
          await recordContainmentFailure('response')
        }
        let responseEndFailed = false
        if (!responseTransportFailed) {
          try {
            const endDrain = await awaitWithGrace(
              child.capabilityResponses.end(),
              request.clock,
              CAPABILITY_RESPONSE_DRAIN_GRACE_MS
            )
            if (endDrain.status === 'timed_out') {
              responseEndFailed = true
            }
          } catch {
            responseEndFailed = true
          }
        }
        if (responseTransportFailed || responseEndFailed) {
          child.capabilityResponses.abort(
            new RunnerFault('PLUGIN_RUNNER_CRASH', 'Capability response transport failed.', true)
          )
        }
        const gracefulEof = await awaitWithGrace(loop, request.clock, CAPABILITY_EOF_GRACE_MS)
        if (gracefulEof.status === 'timed_out') {
          await child.capabilityRequests.close()
          await loop
        }
        if (responseEndFailed && !requestReachedEof) {
          await recordContainmentFailure('response')
        }
        if (sessionSecurityFailure !== null) throw sessionSecurityFailure
        if (containmentFailure !== null) throw containmentFailure
      })()
      return stopPromise
    },
  }
}

interface TerminationResult {
  readonly exit: ChildExit
  readonly finishedAt: Date
}

const finishTermination = async (
  child: ChildProcessHandle,
  clock: ClockPort,
  scheduleSignal: AbortSignal,
  closeProtocolOutputs: () => Promise<void>
): Promise<TerminationResult> => {
  await clock.sleep(500, scheduleSignal)
  child.killProcessGroup('SIGTERM')
  await clock.sleep(500, scheduleSignal)
  child.killProcessGroup('SIGKILL')
  await clock.sleep(500, scheduleSignal)
  await closeProtocolOutputs()
  const exit = await child.wait()
  return { exit, finishedAt: clock.now() }
}

const never = (): Promise<never> => new Promise(() => undefined)

export const executeChildInvocation = async (
  request: ChildExecutionRequest
): Promise<ChildExecutionOutcome> => {
  const invocationBytes = serializedJsonBytes(request.invocation)
  if (Number.isFinite(invocationBytes) && invocationBytes > MAX_INVOCATION_FRAME_BYTES) {
    throw new RunnerFault('PLUGIN_PAYLOAD_LIMIT_EXCEEDED', 'Invocation exceeds frame limit.', false)
  }
  const parsed = PluginInvocationEnvelopeSchema.safeParse(request.invocation)
  if (!parsed.success || parsed.data === undefined) {
    throw new RunnerFault(
      'PLUGIN_PROTOCOL_INTEGRITY_INVALID',
      'Invocation does not satisfy the public contract.',
      false
    )
  }
  const invocation = parsed.data
  let invocationPayload: Uint8Array
  try {
    invocationPayload = encodePluginInvocationLine(invocation)
  } catch (error) {
    throw asRunnerWireError(error, 'PLUGIN_PAYLOAD_LIMIT_EXCEEDED', 'Plugin invocation')
  }
  assertAuthorizationCurrent(invocation.launch_authorization, request.clock)
  if (request.cancellationSignal.aborted) {
    throw new RunnerFault('PLUGIN_DISPATCH_CANCELLED', 'Plugin invocation was cancelled.', false)
  }
  const deadlineAt = Date.parse(invocation.deadline_at)
  if (deadlineAt <= request.clock.now().getTime()) {
    throw new RunnerFault('PLUGIN_DISPATCH_TIMEOUT', 'Plugin deadline elapsed before spawn.', true)
  }
  const invocationAbort = request.invocationAbort ?? new AbortController()
  if (!(invocationAbort instanceof AbortController)) {
    throw new RunnerFault(
      'PLUGIN_PROTOCOL_INTEGRITY_INVALID',
      'Runner broker lifecycle controller is invalid.',
      false
    )
  }

  const startedAt = request.clock.now()
  const memoryLimitMb = request.memoryLimitMb ?? DEFAULT_PLUGIN_MEMORY_LIMIT_MB
  const child = request.process.spawn({
    executable: request.executable,
    // The heap ceiling is a Node engine flag and MUST precede the entrypoint path: after it,
    // `node` would treat it as a script argument (`process.argv`) rather than a V8 option. This is
    // the only place `arguments` is built; no plugin- or manifest-supplied value ever reaches it.
    arguments: [`--max-old-space-size=${memoryLimitMb}`, request.entrypointPath],
    cwd: request.bundleRoot,
    environment: buildChildEnvironment(invocation, request.scratchPath),
  })
  const scheduleAbort = new AbortController()
  let terminationClaimed = false
  let observedExit: ChildExit | null = null
  const exitTask = child.wait()
  void exitTask.then((exit) => {
    observedExit = exit
  })
  const resultRead = readResultLine(child.resultOutput)
  const logRead = collectBounded(child.logOutput, MAX_LOG_BYTES_PER_ATTEMPT, 'Plugin log output')
  const logTask = logRead.completion
  const capabilities = startCapabilitySession(
    child,
    Object.freeze({ ...request, invocation }),
    invocationAbort
  )
  let protocolOutputsClose: Promise<void> | null = null
  const closeProtocolOutputs = (): Promise<void> => {
    protocolOutputsClose ??= Promise.all([
      child.resultOutput.close(),
      child.capabilityRequests.close(),
    ]).then(() => undefined)
    return protocolOutputsClose
  }

  const beginTermination = async (
    delayMs: number,
    reason: RunnerFault
  ): Promise<{ readonly completion: Promise<TerminationResult> }> => {
    await request.clock.sleep(delayMs, scheduleAbort.signal)
    if (terminationClaimed) throw reason
    terminationClaimed = true
    if (!invocationAbort.signal.aborted) invocationAbort.abort(reason)
    return {
      completion: finishTermination(
        child,
        request.clock,
        scheduleAbort.signal,
        closeProtocolOutputs
      ),
    }
  }

  const deadlineFault = new RunnerFault(
    'PLUGIN_DISPATCH_TIMEOUT',
    'Plugin deadline exceeded.',
    true
  )
  const deadlineTask = beginTermination(
    Math.max(0, deadlineAt - startedAt.getTime()),
    deadlineFault
  ).then(({ completion }) => ({ kind: 'timed_out' as const, completion }))
  const cancellationFault = new RunnerFault(
    'PLUGIN_DISPATCH_CANCELLED',
    'Plugin invocation was cancelled.',
    false
  )
  let cancellationListener: (() => void) | null = null
  const cancellationTask = new Promise<{
    readonly kind: 'cancelled'
    readonly completion: Promise<TerminationResult>
  }>((resolve, reject) => {
    const cancel = (): void => {
      void beginTermination(0, cancellationFault).then(
        ({ completion }) => resolve({ kind: 'cancelled', completion }),
        reject
      )
    }
    if (request.cancellationSignal.aborted) cancel()
    else {
      cancellationListener = cancel
      request.cancellationSignal.addEventListener('abort', cancel, { once: true })
    }
  })
  const terminateForProtocolError = async (error: unknown) => ({
    kind: 'protocol_error' as const,
    error: asPluginError(error),
    completion:
      observedExit === null
        ? (
            await beginTermination(
              0,
              error instanceof RunnerFault
                ? error
                : new RunnerFault('PLUGIN_RUNNER_CRASH', 'Plugin transport failed.', true)
            )
          ).completion
        : Promise.resolve({ exit: observedExit, finishedAt: request.clock.now() }),
  })
  const capabilityFailure = capabilities.failure.catch(terminateForProtocolError)
  const logFailure = logTask.then(never, terminateForProtocolError)
  const inputFailure = (async (): Promise<void> => {
    await child.input.write(invocationPayload)
    await child.input.end()
  })().then(() => never(), terminateForProtocolError)
  const resultCandidate = resultRead.candidateObserved.then(() => ({
    kind: 'result_line_candidate' as const,
  }))
  const resultComplete = resultRead.completion.then(
    (result) => ({ kind: 'result_complete' as const, result }),
    never
  )
  const resultFailure = resultRead.completion.then(never, terminateForProtocolError)

  type RaceWinner =
    | Awaited<typeof deadlineTask>
    | Awaited<typeof cancellationTask>
    | Awaited<typeof capabilityFailure>
    | Awaited<typeof inputFailure>
    | Awaited<typeof resultCandidate>
    | Awaited<typeof resultComplete>
    | Awaited<typeof resultFailure>
    | Awaited<typeof logFailure>
    | { readonly kind: 'exit'; readonly exit: ChildExit }

  let winner: RaceWinner = await Promise.race([
    exitTask.then((exit) => ({ kind: 'exit' as const, exit })),
    deadlineTask,
    cancellationTask,
    capabilityFailure,
    inputFailure,
    resultCandidate,
    resultFailure,
    logFailure,
  ])

  if (winner.kind === 'exit' && winner.exit.code === 0 && winner.exit.signal === null) {
    observedExit ??= winner.exit
    winner = await Promise.race([
      deadlineTask,
      cancellationTask,
      capabilityFailure,
      inputFailure,
      resultCandidate,
      resultFailure,
      logFailure,
    ])
  }

  if (winner.kind === 'result_line_candidate') {
    if (request.cancellationSignal.aborted) {
      winner = await cancellationTask
    } else if (request.clock.now().getTime() >= deadlineAt) {
      winner = await deadlineTask
    } else {
      const stopped = capabilities
        .stop(new RunnerFault('PLUGIN_DISPATCH_CANCELLED', 'Capability session completed.', false))
        .then(() => ({ kind: 'capabilities_stopped' as const }), terminateForProtocolError)
      const afterDrain = await Promise.race([
        stopped,
        deadlineTask,
        cancellationTask,
        resultFailure,
        logFailure,
      ])
      if (afterDrain.kind !== 'capabilities_stopped') winner = afterDrain
      else if (request.cancellationSignal.aborted) winner = await cancellationTask
      else if (request.clock.now().getTime() >= deadlineAt) winner = await deadlineTask
      else {
        const afterEof = await Promise.race([
          resultComplete,
          deadlineTask,
          cancellationTask,
          resultFailure,
          logFailure,
        ])
        if (afterEof.kind !== 'result_complete') winner = afterEof
        else if (request.cancellationSignal.aborted) winner = await cancellationTask
        else if (request.clock.now().getTime() >= deadlineAt) winner = await deadlineTask
        else {
          const afterExit = await Promise.race([
            exitTask.then((exit) => ({ kind: 'exit' as const, exit })),
            deadlineTask,
            cancellationTask,
            logFailure,
          ])
          if (afterExit.kind !== 'exit') winner = afterExit
          else {
            observedExit ??= afterExit.exit
            winner = afterEof
          }
        }
      }
    }
  }

  if (winner.kind === 'exit' && observedExit === null) observedExit = winner.exit
  let capabilityStopError: PluginError | null = null
  if (winner.kind !== 'result_complete') {
    const reason =
      winner.kind === 'timed_out'
        ? deadlineFault
        : winner.kind === 'cancelled'
          ? cancellationFault
          : winner.kind === 'protocol_error'
            ? new RunnerFault(winner.error.code, winner.error.message, winner.error.retryable)
            : new RunnerFault(
                'PLUGIN_RUNNER_CRASH',
                'Plugin exited before returning a result.',
                true
              )
    try {
      await capabilities.stop(reason)
    } catch (error) {
      capabilityStopError = asPluginError(error)
    }
  }

  let exit: ChildExit | null = observedExit
  let finishedAt = request.clock.now()
  if (
    winner.kind === 'timed_out' ||
    winner.kind === 'cancelled' ||
    winner.kind === 'protocol_error'
  ) {
    const termination = await winner.completion
    exit = termination.exit
    finishedAt = termination.finishedAt
  } else if (winner.kind === 'exit') {
    exit = winner.exit
  } else {
    exit = await exitTask
    finishedAt = request.clock.now()
  }
  scheduleAbort.abort(new Error('Execution settled.'))
  if (cancellationListener !== null) {
    request.cancellationSignal.removeEventListener('abort', cancellationListener)
  }
  let rawLog: CollectedOutput
  let logDrainError: PluginError | null = null
  let logOutputClose: Promise<void> | null = null
  const closeLogOutput = (): Promise<void> => {
    logOutputClose ??= child.logOutput.close()
    return logOutputClose
  }
  try {
    const drain = await awaitWithGrace(logTask, request.clock, LOG_DRAIN_GRACE_MS)
    if (drain.status === 'settled') rawLog = drain.value
    else {
      await closeLogOutput()
      try {
        rawLog = await logTask
      } catch {
        rawLog = logRead.snapshot()
      }
      rawLog = { ...rawLog, truncated: true }
      logDrainError = {
        code: 'PLUGIN_PROTOCOL_INTEGRITY_INVALID',
        message: 'Plugin log transport did not reach EOF within the bounded drain.',
        retryable: true,
      }
    }
  } catch (error) {
    return { kind: 'protocol_error', error: asPluginError(error), exit, startedAt, finishedAt }
  } finally {
    await Promise.allSettled([closeLogOutput(), closeProtocolOutputs()])
  }
  let logText: string
  try {
    logText = decodeFatalUtf8(rawLog.bytes, 'Plugin log output')
  } catch (error) {
    return {
      kind: 'protocol_error',
      error: asPluginError(error),
      exit,
      startedAt,
      finishedAt,
    }
  }
  // Computed once, on the final decoded log text and the final observed exit, and reused by every
  // branch below that would otherwise classify this termination as a generic `PLUGIN_RUNNER_CRASH`.
  const containment = child.containment === undefined ? null : await child.containment.evidence()
  const memoryLimitExceeded =
    containment === null
      ? isPluginMemoryLimitExhaustion(exit, logText)
      : (containment.oomKills ?? 0) > 0
  const memoryFault = containment === null ? memoryLimitFault : kernelMemoryLimitFault
  const leakedInLog = capabilities.secrets.contains(logText)
  await request.logs.writeRedacted({
    dispatchId: invocation.dispatch_id,
    attemptId: invocation.attempt_id,
    utf8: capabilities.secrets.redact(logText),
    truncated: rawLog.truncated,
  })

  if (leakedInLog) {
    return {
      kind: 'protocol_error',
      error: {
        code: 'PLUGIN_SECURITY_VIOLATION',
        message: 'Plugin attempted to expose brokered secret material.',
        retryable: false,
      },
      exit,
      startedAt,
      finishedAt,
    }
  }
  if (capabilityStopError !== null) {
    return {
      kind: 'protocol_error',
      error: capabilityStopError,
      exit,
      startedAt,
      finishedAt,
    }
  }
  if (logDrainError !== null) {
    return {
      kind: 'protocol_error',
      error: logDrainError,
      exit,
      startedAt,
      finishedAt,
    }
  }

  if (containment !== null && !containment.settled) {
    return {
      kind: 'crashed',
      error: containmentUnsettledError,
      exit,
      startedAt,
      finishedAt,
    }
  }

  if (winner.kind === 'timed_out') {
    if (exit?.signal === null || exit === null) {
      return {
        kind: 'protocol_error',
        error: {
          code: 'PLUGIN_PROTOCOL_INTEGRITY_INVALID',
          message: 'Timed-out child has no termination signal evidence.',
          retryable: true,
        },
        exit,
        startedAt,
        finishedAt,
      }
    }
    return { kind: 'timed_out', error: deadlineFault.pluginError, exit, startedAt, finishedAt }
  }
  if (winner.kind === 'cancelled') {
    return { kind: 'cancelled', error: cancellationFault.pluginError, exit, startedAt, finishedAt }
  }
  if (winner.kind === 'protocol_error') {
    if (winner.error.code === 'PLUGIN_RUNNER_CRASH') {
      return {
        kind: 'crashed',
        error: memoryLimitExceeded ? memoryFault.pluginError : winner.error,
        exit,
        startedAt,
        finishedAt,
      }
    }
    return { kind: 'protocol_error', error: winner.error, exit, startedAt, finishedAt }
  }
  if (winner.kind === 'exit') {
    return {
      kind: 'crashed',
      error: memoryLimitExceeded
        ? memoryFault.pluginError
        : {
            code: 'PLUGIN_RUNNER_CRASH',
            message: 'Plugin exited before returning a result.',
            retryable: true,
          },
      exit,
      startedAt,
      finishedAt,
    }
  }

  if (capabilities.secrets.containsDecodedJson(winner.result)) {
    return {
      kind: 'protocol_error',
      error: {
        code: 'PLUGIN_SECURITY_VIOLATION',
        message: 'Plugin attempted to expose brokered secret material.',
        retryable: false,
      },
      exit,
      startedAt,
      finishedAt,
    }
  }
  if (
    winner.result.dispatch_id !== invocation.dispatch_id ||
    winner.result.attempt_id !== invocation.attempt_id
  ) {
    return {
      kind: 'protocol_error',
      error: {
        code: 'PLUGIN_PROTOCOL_INTEGRITY_INVALID',
        message: 'Plugin result does not match the invocation.',
        retryable: false,
      },
      exit,
      startedAt,
      finishedAt,
    }
  }
  if (exit === null || exit.code !== 0 || exit.signal !== null) {
    return {
      kind: 'crashed',
      error: memoryLimitExceeded
        ? memoryFault.pluginError
        : {
            code: 'PLUGIN_RUNNER_CRASH',
            message: 'Plugin child crashed.',
            retryable: true,
          },
      exit,
      startedAt,
      finishedAt,
    }
  }
  if (request.cancellationSignal.aborted) {
    return {
      kind: 'cancelled',
      error: cancellationFault.pluginError,
      exit,
      startedAt,
      finishedAt,
    }
  }
  return { kind: 'result', result: winner.result, exit, startedAt, finishedAt }
}
