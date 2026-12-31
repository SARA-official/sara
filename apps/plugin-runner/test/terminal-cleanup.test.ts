import { readdir } from 'node:fs/promises'

import { type CapabilityRpcRequestV1, type SecretReferenceV1 } from '@sara/plugin-contracts'
import { afterEach, describe, expect, it, vi } from 'vitest'

import type { BrokerInvocationContext, BrokerPorts } from '../src/brokers/types'
import type { DispatchAttemptRepositoryPort } from '../src/ports'
import { RunnerSupervisor } from '../src/supervisor'
import {
  drainSupervisorTemporaryPaths,
  fixtureClaim,
  harness,
  IDS,
  supervisorConfig,
  type RunnerSupervisorPorts,
} from './helpers'

/**
 * Observed router-level destroyInvocations. The supervisor composes one broker invocation per
 * attempt and its terminal cleanup must run `destroy()` exactly once; the registry additionally
 * self-destroys on abort via a listener that bypasses the router wrapper, so this spy isolates the
 * runner-owned explicit destroy path.
 */
const destroyObservations = vi.hoisted(() => ({
  calls: [] as Array<{ readonly dispatchId: string; readonly attemptId: string }>,
}))

vi.mock('../src/brokers/router', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/brokers/router')>()
  return {
    ...actual,
    createCapabilityBrokerRouter: (
      ports: Parameters<(typeof actual)['createCapabilityBrokerRouter']>[0]
    ) => {
      const router = actual.createCapabilityBrokerRouter(ports)
      return {
        route: (value: unknown, context: BrokerInvocationContext) => router.route(value, context),
        destroyInvocation: (context: BrokerInvocationContext) => {
          destroyObservations.calls.push({
            dispatchId: context.dispatchId,
            attemptId: context.attemptId,
          })
          router.destroyInvocation(context)
        },
      }
    },
  }
})

afterEach(async () => {
  await drainSupervisorTemporaryPaths()
  destroyObservations.calls.length = 0
})

const expectDestroyExactlyOnce = (): void => {
  expect(destroyObservations.calls).toEqual([{ dispatchId: IDS.dispatch, attemptId: IDS.attempt }])
}

const expectNoBrokerInvocationCreated = (): void => {
  expect(destroyObservations.calls).toEqual([])
}

interface RequestRecorder {
  readonly override: Pick<BrokerPorts, 'sensitiveValues'>
  readonly requests: CapabilityRpcRequestV1[]
  waitFor(predicate: () => boolean): Promise<void>
}

const createRequestRecorder = (): RequestRecorder => {
  const requests: CapabilityRpcRequestV1[] = []
  const registeredSecrets: string[] = []
  return {
    requests,
    override: {
      sensitiveValues: {
        assertRequestSafe: async (request) => {
          requests.push(structuredClone(request))
          return !registeredSecrets.some((secret) => JSON.stringify(request).includes(secret))
        },
        register: async (values) => {
          registeredSecrets.push(...values)
        },
      },
    },
    waitFor: async (predicate) => {
      const deadline = Date.now() + 10_000
      while (!predicate()) {
        if (Date.now() > deadline) throw new Error('Timed out waiting for a capability request.')
        await new Promise((resolve) => setTimeout(resolve, 10))
      }
    },
  }
}

const capturedReference = (requests: CapabilityRpcRequestV1[]): SecretReferenceV1 => {
  const networkRequest = requests.find((request) => request.method === 'network.fetch.v1')
  if (networkRequest?.method !== 'network.fetch.v1') throw new Error('Missing network request')
  const reference = networkRequest.params.authorization?.secret_reference
  if (reference === undefined) throw new Error('Missing opaque secret reference')
  return reference as SecretReferenceV1
}

let replaySequence = 0

/** Replay an issued reference in a fresh invocation; destroyed broker state must not resolve it. */
const expectReferenceUnresolvableAfterTerminal = async (
  reference: SecretReferenceV1
): Promise<void> => {
  replaySequence += 1
  const replayClaim = await fixtureClaim('broker-probe.mjs', {
    input: { mode: 'replay', secretReference: reference },
    permissions: ['network.fetch'],
    idempotencyKey: `terminal-cleanup-replay-${replaySequence}`,
    deadlineMs: 20_000,
  })
  const replay = await harness(replayClaim)
  const result = await new RunnerSupervisor(supervisorConfig, replay.ports).runOnce()
  expect(
    result,
    JSON.stringify({ result, brokerState: replay.brokerState, audit: replay.auditEvents })
  ).toMatchObject({ status: 'completed', completion: { attemptState: 'failed' } })
  expect(replay.brokerState.dnsCalls).toEqual([])
  expect(replay.brokerState.networkCalls).toEqual([])
}

const brokerProbeClaim = (options: {
  readonly mode: string
  readonly idempotencyKey: string
  readonly deadlineMs?: number
}) =>
  fixtureClaim('broker-probe.mjs', {
    input: { mode: options.mode },
    permissions: ['secrets.get', 'network.fetch'],
    idempotencyKey: options.idempotencyKey,
    deadlineMs: options.deadlineMs ?? 20_000,
  })

describe('broker cleanup on every terminal path', () => {
  it('destroys the broker invocation once at successful completion', async () => {
    const recorder = createRequestRecorder()
    const claim = await brokerProbeClaim({
      mode: 'complete',
      idempotencyKey: 'terminal-cleanup-success',
    })
    const test = await harness(claim, recorder.override)
    const result = await new RunnerSupervisor(supervisorConfig, test.ports).runOnce()

    expect(result).toMatchObject({
      status: 'completed',
      completion: { attemptState: 'succeeded', error: null },
    })
    expect(test.brokerState.secretCalls).toBe(1)
    expect(test.brokerState.networkCalls).toHaveLength(1)
    expectDestroyExactlyOnce()

    await expectReferenceUnresolvableAfterTerminal(capturedReference(recorder.requests))
  })

  it('destroys the broker invocation once when child execution fails the wire protocol', async () => {
    const recorder = createRequestRecorder()
    const claim = await brokerProbeClaim({
      mode: 'corrupt-result',
      idempotencyKey: 'terminal-cleanup-protocol-error',
    })
    const test = await harness(claim, recorder.override)
    const result = await new RunnerSupervisor(supervisorConfig, test.ports).runOnce()

    expect(result).toMatchObject({
      status: 'completed',
      completion: {
        attemptState: 'failed',
        error: { code: 'PLUGIN_PROTOCOL_INTEGRITY_INVALID', retryable: false },
        retryableHint: false,
      },
    })
    expect(test.brokerState.secretCalls).toBe(1)
    expect(test.brokerState.networkCalls).toHaveLength(1)
    expectDestroyExactlyOnce()

    await expectReferenceUnresolvableAfterTerminal(capturedReference(recorder.requests))
  })

  it('rejects an oversized result and cleans up the broker invocation exactly once', async () => {
    const recorder = createRequestRecorder()
    const claim = await brokerProbeClaim({
      mode: 'oversized-result',
      idempotencyKey: 'terminal-cleanup-oversized-result',
    })
    const test = await harness(claim, recorder.override)
    const result = await new RunnerSupervisor(supervisorConfig, test.ports).runOnce()

    expect(result).toMatchObject({
      status: 'completed',
      completion: {
        attemptState: 'failed',
        error: { code: 'PLUGIN_RESULT_LIMIT_EXCEEDED', retryable: false },
        retryableHint: false,
      },
    })
    expect(test.brokerState.secretCalls).toBe(1)
    expect(test.brokerState.networkCalls).toHaveLength(1)
    expectDestroyExactlyOnce()

    await expectReferenceUnresolvableAfterTerminal(capturedReference(recorder.requests))
  })

  it('destroys the broker invocation once when cancellation wins during execution', async () => {
    const recorder = createRequestRecorder()
    const claim = await brokerProbeClaim({
      mode: 'stall',
      idempotencyKey: 'terminal-cleanup-cancelled',
    })
    const test = await harness(claim, recorder.override)
    let releaseRenewal: () => void = () => undefined
    const gate = new Promise<void>((resolve) => {
      releaseRenewal = resolve
    })
    const renewLease: DispatchAttemptRepositoryPort['renewLease'] = async () => {
      await gate
      return { status: 'cancelled', reason: 'user_requested' }
    }
    test.setRenewLease(renewLease)

    const runOnce = new RunnerSupervisor(supervisorConfig, test.ports).runOnce()
    await recorder.waitFor(() =>
      recorder.requests.some((request) => request.method === 'network.fetch.v1')
    )
    releaseRenewal()
    const result = await runOnce

    expect(result).toMatchObject({
      status: 'completed',
      completion: {
        attemptState: 'cancelled',
        cancellationReason: 'user_requested',
        error: { code: 'PLUGIN_DISPATCH_CANCELLED' },
      },
    })
    expect(test.brokerState.secretCalls).toBe(1)
    expect(test.brokerState.networkCalls).toHaveLength(1)
    expectDestroyExactlyOnce()

    await expectReferenceUnresolvableAfterTerminal(capturedReference(recorder.requests))
  })

  it('destroys the broker invocation once when the claim lease is lost mid-execution', async () => {
    const recorder = createRequestRecorder()
    const claim = await brokerProbeClaim({
      mode: 'stall',
      idempotencyKey: 'terminal-cleanup-lease-lost',
    })
    const test = await harness(claim, recorder.override)
    let releaseRenewal: () => void = () => undefined
    const gate = new Promise<void>((resolve) => {
      releaseRenewal = resolve
    })
    const renewLease: DispatchAttemptRepositoryPort['renewLease'] = async () => {
      await gate
      return { status: 'lost' }
    }
    test.setRenewLease(renewLease)

    const runOnce = new RunnerSupervisor(supervisorConfig, test.ports).runOnce()
    await recorder.waitFor(() =>
      recorder.requests.some((request) => request.method === 'network.fetch.v1')
    )
    releaseRenewal()
    const result = await runOnce

    expect(result).toEqual({ status: 'claim_lost' })
    expect(test.completion()).toBeNull()
    expect(await readdir(test.scratchRoot)).toEqual([])
    expect(test.auditEvents).toContain('attempt.lease_lost')
    expect(test.brokerState.secretCalls).toBe(1)
    expect(test.brokerState.networkCalls).toHaveLength(1)
    expectDestroyExactlyOnce()

    await expectReferenceUnresolvableAfterTerminal(capturedReference(recorder.requests))
  })

  it('destroys the broker invocation once when the deadline terminates the child', async () => {
    const recorder = createRequestRecorder()
    const claim = await brokerProbeClaim({
      mode: 'stall',
      idempotencyKey: 'terminal-cleanup-deadline',
      deadlineMs: 2_000,
    })
    const test = await harness(claim, recorder.override)
    const result = await new RunnerSupervisor(supervisorConfig, test.ports).runOnce()

    expect(result).toMatchObject({
      status: 'completed',
      completion: {
        attemptState: 'timed_out',
        error: { code: 'PLUGIN_DISPATCH_TIMEOUT', retryable: true },
        retryableHint: true,
      },
    })
    expect(test.brokerState.secretCalls).toBe(1)
    expect(test.brokerState.networkCalls).toHaveLength(1)
    expectDestroyExactlyOnce()

    await expectReferenceUnresolvableAfterTerminal(capturedReference(recorder.requests))
  })

  it('creates no broker invocation for pre-start cancellation', async () => {
    const claim = await brokerProbeClaim({
      mode: 'complete',
      idempotencyKey: 'terminal-cleanup-pre-start',
    })
    const test = await harness(claim)
    test.setMarkRunning({ status: 'cancelled', reason: 'requested_before_start' })
    let spawned = false
    test.ports.process.spawn = () => {
      spawned = true
      throw new Error('not reached')
    }
    const result = await new RunnerSupervisor(supervisorConfig, test.ports).runOnce()

    expect(result).toMatchObject({
      status: 'completed',
      completion: {
        attemptState: 'cancelled',
        cancellationReason: 'requested_before_start',
        durationMs: 0,
      },
    })
    expect(spawned).toBe(false)
    expect(test.brokerState.secretCalls).toBe(0)
    expect(test.brokerState.authorizationCalls).toBe(0)
    expect(test.brokerState.networkCalls).toEqual([])
    expect(test.brokerState.auditEvents).toEqual([])
    expectNoBrokerInvocationCreated()
  })

  it('creates no broker invocation when preparation fails before execution', async () => {
    const claim = await brokerProbeClaim({
      mode: 'complete',
      idempotencyKey: 'terminal-cleanup-preparation',
    })
    const test = await harness(claim)
    let spawned = false
    const ports: RunnerSupervisorPorts = {
      ...test.ports,
      releases: {
        resolve: async () => {
          throw new Error('Release resolution failed.')
        },
      },
      process: {
        spawn: () => {
          spawned = true
          throw new Error('not reached')
        },
      },
    }
    const result = await new RunnerSupervisor(supervisorConfig, ports).runOnce()

    expect(result).toMatchObject({
      status: 'completed',
      completion: {
        attemptState: 'failed',
        error: { code: 'PLUGIN_RUNNER_CRASH', retryable: true },
        retryableHint: true,
      },
    })
    expect(spawned).toBe(false)
    expect(test.brokerState.secretCalls).toBe(0)
    expect(test.brokerState.authorizationCalls).toBe(0)
    expect(test.brokerState.auditEvents).toEqual([])
    expect(test.released()).toBe(true)
    expectNoBrokerInvocationCreated()
  })

  it('creates no broker invocation when the claim is lost at mark running', async () => {
    const claim = await brokerProbeClaim({
      mode: 'complete',
      idempotencyKey: 'terminal-cleanup-mark-lost',
    })
    const test = await harness(claim)
    test.setMarkRunning({ status: 'lost' })
    const result = await new RunnerSupervisor(supervisorConfig, test.ports).runOnce()

    expect(result).toEqual({ status: 'claim_lost' })
    expect(test.completion()).toBeNull()
    expect(await readdir(test.scratchRoot)).toEqual([])
    expect(test.brokerState.secretCalls).toBe(0)
    expect(test.brokerState.auditEvents).toEqual([])
    expect(test.released()).toBe(true)
    expectNoBrokerInvocationCreated()
  })

  it('creates no broker invocation for idle and concurrency-deferred polls', async () => {
    const claim = await brokerProbeClaim({
      mode: 'complete',
      idempotencyKey: 'terminal-cleanup-idle-deferred',
    })
    const idleTest = await harness(claim)
    const idlePorts: RunnerSupervisorPorts = {
      ...idleTest.ports,
      repository: {
        ...idleTest.ports.repository,
        claimNext: async () => null,
      },
    }
    expect(await new RunnerSupervisor(supervisorConfig, idlePorts).runOnce()).toEqual({
      status: 'idle',
    })

    const deferredTest = await harness(claim)
    let deferred = false
    const deferredPorts: RunnerSupervisorPorts = {
      ...deferredTest.ports,
      concurrency: { acquire: async () => null },
      repository: {
        ...deferredTest.ports.repository,
        deferForConcurrency: async () => {
          deferred = true
        },
      },
    }
    expect(await new RunnerSupervisor(supervisorConfig, deferredPorts).runOnce()).toEqual({
      status: 'deferred',
    })
    expect(deferred).toBe(true)
    expectNoBrokerInvocationCreated()
  })
})
