import type { CapabilityRpcRequestV1 } from '@sara/plugin-contracts'
import { afterEach, describe, expect, it } from 'vitest'

import type {
  BrokerAuditEvent,
  BrokerHandlerResult,
  BrokerIdempotencyPort,
  BrokerPorts,
} from '../src/brokers/types'
import { RunnerSupervisor } from '../src/supervisor'
import {
  compiledFixture,
  drainSupervisorTemporaryPaths,
  fixtureClaim,
  harness,
  supervisorConfig,
} from './helpers'

/**
 * F-1 (PLAT-204 broker review) end-to-end coverage through the REAL composition: real
 * RunnerSupervisor + real capability broker router + real SDK child speaking the fd3/fd4 wire
 * protocol. The broker's replay-stable idempotency key now carries request-scoped identity via
 * the child-stable operation tag (decided 2026-08-16T03:15Z, option (a)): the SDK tags
 * every issued call with a per-method sequence, so TWO DIFFERENT same-method calls in one
 * invocation are independent operations, and a deterministic re-execution after an attempt retry
 * reissues the same tags and replays the committed results without duplicate side effects. No
 * mock broker shape: the router's record construction, stable-key hashing, atomic commit/replay
 * state machine, and strict replay-evidence validation all run exactly as composed by the
 * supervisor; only the leaf ports (including the durable atomic-idempotency adapter, shared
 * across the two attempts below exactly as Track A would share it) are test implementations.
 */

afterEach(async () => {
  await drainSupervisorTemporaryPaths()
})

interface AtomicEntry {
  readonly digest: string
  readonly result: BrokerHandlerResult
  readonly terminalAudit: BrokerAuditEvent & { readonly type: 'capability.completed' }
}

interface SharedAtomicStore {
  readonly port: BrokerIdempotencyPort
  readonly committed: ReadonlyMap<string, AtomicEntry>
  readonly inputs: ReadonlyArray<Parameters<BrokerIdempotencyPort['executeAndCommit']>[0]>
  readonly replayCalls: () => number
}

/**
 * Durable atomic-idempotency adapter shared across both attempts of the invocation, with the
 * exact port-contract semantics of the broker test helper: a stable-key digest mismatch is a
 * conflict, and a replay returns the previously committed result/audit without invoking the
 * operation. All replay identity work (record, key, digests, evidence validation) stays in the
 * real router.
 */
const createSharedAtomicStore = (): SharedAtomicStore => {
  const committed = new Map<string, AtomicEntry>()
  const inputs: Array<Parameters<BrokerIdempotencyPort['executeAndCommit']>[0]> = []
  let replays = 0
  const port: BrokerIdempotencyPort = {
    executeAndCommit: async (input) => {
      inputs.push(input)
      const existing = committed.get(input.key)
      if (existing !== undefined) {
        if (existing.digest !== input.recordSha256) throw new Error('idempotency conflict')
        replays += 1
        return {
          status: 'replayed',
          recordSha256: existing.digest,
          result: existing.result,
          terminalAudit: existing.terminalAudit,
        }
      }
      const result = await input.operation()
      const entry: AtomicEntry = {
        digest: input.recordSha256,
        result,
        terminalAudit: input.requiredTerminalAudit,
      }
      committed.set(input.key, entry)
      return {
        status: 'committed',
        recordSha256: input.recordSha256,
        result,
        terminalAudit: input.requiredTerminalAudit,
      }
    },
  }
  return { port, committed, inputs, replayCalls: () => replays }
}

interface RequestRecorder {
  readonly override: Pick<BrokerPorts, 'sensitiveValues'>
  readonly requests: CapabilityRpcRequestV1[]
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
  }
}

const RETRY_ATTEMPT_ID = '00000000-0000-4000-8000-000000000014'

describe('request-scoped replay identity in the real composition (F-1)', () => {
  it('commits two different same-method SDK calls separately and replays both on retry', async () => {
    const store = createSharedAtomicStore()
    const recorder = createRequestRecorder()
    const brokerOverrides: Partial<BrokerPorts> = {
      idempotency: store.port,
      ...recorder.override,
    }

    // Attempt 1: a real SDK child emits two DIFFERENT runtime.log.v1 lines — the sanctioned
    // usage model that the method-only stable key used to reject on the second call.
    const claim = await fixtureClaim(compiledFixture('two-logs-plugin.ts'), {
      input: {},
      permissions: [],
      idempotencyKey: 'f1-replay-identity',
      deadlineMs: 20_000,
    })
    const first = await harness(claim, brokerOverrides)
    const result = await new RunnerSupervisor(supervisorConfig, first.ports).runOnce()

    expect(
      result,
      JSON.stringify({
        result,
        brokerAudit: first.brokerState.auditEvents,
        coreCalls: first.brokerState.coreCalls,
        logs: first.logRecords,
      })
    ).toMatchObject({ status: 'completed', completion: { attemptState: 'succeeded', error: null } })

    // Both different same-method calls executed — two distinct side effects, two distinct keys.
    expect(first.brokerState.coreCalls.map((call) => call.method)).toEqual([
      'runtime.log.v1',
      'runtime.log.v1',
    ])
    expect(
      first.brokerState.coreCalls.map((call) => (call.input as { message: string }).message)
    ).toEqual(['first distinct log line', 'second distinct log line'])
    expect(store.committed.size).toBe(2)
    expect([...store.committed.keys()].sort()).toEqual(
      store.inputs.map((input) => input.key).sort()
    )
    expect(store.inputs[0]?.key).not.toBe(store.inputs[1]?.key)
    // The committed records carry the child-stable tags, one per operation.
    expect(store.inputs.map((input) => input.record.operation_sequence)).toEqual([1, 2])

    // The SDK really tagged the wire requests: per-method sequence 1 and 2 on the fd3 frames.
    expect(recorder.requests.map((request) => request.method)).toEqual([
      'runtime.log.v1',
      'runtime.log.v1',
    ])
    expect(
      recorder.requests.map((request) =>
        request.method === 'runtime.log.v1' ? request.operation_sequence : null
      )
    ).toEqual([1, 2])

    // Attempt 2 (retry): new attempt id, new child process, new rpc ids — the deterministic
    // child reissues the same tagged sequence and the broker replays both committed results.
    const retryBase = await fixtureClaim(compiledFixture('two-logs-plugin.ts'), {
      input: {},
      permissions: [],
      idempotencyKey: 'f1-replay-identity',
      deadlineMs: 20_000,
    })
    const retryClaim = {
      ...retryBase,
      attempt: { ...retryBase.attempt, id: RETRY_ATTEMPT_ID, attempt: 2 },
      invocation: { ...retryBase.invocation, attempt_id: RETRY_ATTEMPT_ID },
    }
    const retry = await harness(retryClaim, brokerOverrides)
    const retryResult = await new RunnerSupervisor(supervisorConfig, retry.ports).runOnce()

    expect(
      retryResult,
      JSON.stringify({
        retryResult,
        brokerAudit: retry.brokerState.auditEvents,
        coreCalls: retry.brokerState.coreCalls,
        logs: retry.logRecords,
      })
    ).toMatchObject({ status: 'completed', completion: { attemptState: 'succeeded', error: null } })

    // No duplicate side effects: the retry returned stored results without invoking operations.
    expect(retry.brokerState.coreCalls).toEqual([])
    expect(store.committed.size).toBe(2)
    expect(store.replayCalls()).toBe(2)
    expect(store.inputs).toHaveLength(4)

    // The replay keys are exactly the committed keys: identity is tag-stable across attempts and
    // independent of the rpc ids the new child generated.
    expect(store.inputs.slice(2).map((input) => input.key)).toEqual(
      store.inputs.slice(0, 2).map((input) => input.key)
    )
    expect(store.inputs.slice(2).map((input) => input.recordSha256)).toEqual(
      store.inputs.slice(0, 2).map((input) => input.recordSha256)
    )
    expect(store.inputs.slice(2).map((input) => input.record.operation_sequence)).toEqual([1, 2])
    expect(
      recorder.requests
        .slice(2)
        .map((request) => (request.method === 'runtime.log.v1' ? request.operation_sequence : null))
    ).toEqual([1, 2])
  }, 45_000)
})
