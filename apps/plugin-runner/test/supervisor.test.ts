import { readFile, readdir } from 'node:fs/promises'
import { resolve } from 'node:path'

import {
  type CapabilityRpcRequestV1,
  type JsonValue,
  type SecretReferenceV1,
} from '@sara/plugin-contracts'
import { afterEach, describe, expect, it } from 'vitest'
import * as publicRunner from '../src'

import type { AttemptCompletion, ClaimedAttempt } from '../src/ports'
import { RunnerSupervisor, assertClaimIntegrity } from '../src/supervisor'
import {
  compiledFixture,
  drainSupervisorTemporaryPaths,
  fixtureClaim,
  harness,
  HASH_B,
  HASH_C,
  IDS,
  RUNNER_ID,
  supervisorConfig,
  type RunnerSupervisorPorts,
} from './helpers'

afterEach(async () => {
  await drainSupervisorTemporaryPaths()
})

describe('supervisor lifecycle', () => {
  it('keeps every authority-bearing runner primitive outside the public package surface', async () => {
    // The package root was empty until the reviewed seam opened on 2026-08-17 (PLG-002, TD-046).
    // These assertions are exact-set equality, not "contains" — a sixth export fails them, which is
    // the property that made the original emptiness assertion worth having.
    // PLAT-104 S4 (2026-09-28) added the storage-authority mint; its Core caller is fixed by the
    // STORAGE_AUTHORITY_MINT rule in scripts/plugin-platform/boundary.mjs.
    // TD-046 S1 added the opt-in contained ProcessPort factory and its refusal error; TD-046 S2
    // the Core RPC client (supervisor and Core-owned broker ports served by Core over loopback).
    const reviewedRuntimeExports = [
      'ChildContainmentUnavailableError',
      'CoreRpcError',
      'DetachedNodeProcess',
      'RunnerSupervisor',
      'SystemClock',
      'composeTrustedStorageAuthority',
      'createCoreRpcRunnerPorts',
      'createSystemdScopeProcess',
    ]
    expect(Object.keys(publicRunner).sort()).toEqual(reviewedRuntimeExports)
    const publicPackageSpecifier = '@sara/plugin-runner'
    const packageRoot = await import(/* @vite-ignore */ publicPackageSpecifier)
    expect(Object.keys(packageRoot).sort()).toEqual(reviewedRuntimeExports)

    const packageJson = JSON.parse(
      await readFile(resolve(__dirname, '../package.json'), 'utf8')
    ) as {
      readonly exports: Readonly<Record<string, unknown>>
    }
    expect(packageJson.exports).toEqual({
      '.': { types: './src/index.ts', default: './src/index.ts' },
    })
    const publicSource = await readFile(resolve(__dirname, '../src/index.ts'), 'utf8')
    // `Object.keys` above cannot see a type-only export: `export type { … }` produces no runtime
    // key, so a key-set assertion alone would pass while the surface widens. This reads the source
    // so the type exports are covered too, and it is the only assertion here that can see them.
    expect(publicSource).not.toMatch(/export\s+\*/u)
    const exportedIdentifiers = [...publicSource.matchAll(/export\s+(?:type\s+)?\{([^}]*)\}/gu)]
      .flatMap(([, names]) => names.split(','))
      .map(
        (name) =>
          name
            .trim()
            .split(/\s+as\s+/u)
            .pop()
            ?.trim() ?? ''
      )
      .filter((name) => name.length > 0)
      .sort()
    expect(exportedIdentifiers).toEqual([
      'BrokerPorts',
      'BrokerVerifiedSubject',
      'ChildContainmentUnavailableError',
      'CoreOwnedBrokerPortsOverRpc',
      'CoreRpcError',
      'CoreRpcRunnerPorts',
      'CoreRpcRunnerPortsOptions',
      'DetachedNodeProcess',
      'RunOnceResult',
      'RunnerSupervisor',
      'RunnerSupervisorConfig',
      'RunnerSupervisorPorts',
      'ScopeLimits',
      'StorageExecutionPort',
      'StorageScope',
      'StorageScopeEligibilityPort',
      'SystemClock',
      'SystemdScopeContainmentConfig',
      'SystemdScopeProcessPort',
      'TrustedStorageAuthority',
      'composeTrustedStorageAuthority',
      'createCoreRpcRunnerPorts',
      'createSystemdScopeProcess',
    ])

    const internalPaths = [
      'attestation',
      'brokers/authorization',
      'brokers/network-policy',
      'brokers/router',
      'brokers/storage-policy',
      'brokers/types',
      'clock',
      'environment',
      'fault',
      'node-process',
      'ports',
      'protocol',
      'sensitive-values',
      'service/core-client/client',
      'service/core-client/storage',
      'service/core-client/transport',
      'supervisor',
    ]
    for (const internalPath of internalPaths) {
      for (const specifier of [
        `@sara/plugin-runner/${internalPath}`,
        `@sara/plugin-runner/src/${internalPath}`,
        `@sara/plugin-runner/src/${internalPath}.ts`,
        `@sara/plugin-runner/dist/${internalPath}`,
        `@sara/plugin-runner/dist/${internalPath}.js`,
      ]) {
        await expect(import(/* @vite-ignore */ specifier), specifier).rejects.toThrow()
      }
    }
    const testInternalSpecifier = '@sara/plugin-runner/test/brokers/helpers'
    await expect(
      import(/* @vite-ignore */ testInternalSpecifier),
      testInternalSpecifier
    ).rejects.toThrow()
  })

  it('atomically persists success and removes scratch before terminalization', async () => {
    const claim = await fixtureClaim('success.mjs')
    const test = await harness(claim)
    const result = await new RunnerSupervisor(supervisorConfig, test.ports).runOnce()
    expect(result.status).toBe('completed')
    expect(test.completion()).toMatchObject({
      attemptState: 'succeeded',
      error: null,
      retryableHint: false,
    })
    expect(await readdir(test.scratchRoot)).toEqual([])
    expect(test.released()).toBe(true)
  })

  it('composes one opaque-secret registry and destroys it at terminal completion', async () => {
    const checkedRequests: CapabilityRpcRequestV1[] = []
    const registeredSecrets: string[] = []
    const claim = await fixtureClaim(compiledFixture('sdk-plugin.ts'), {
      input: { useOpaqueSecretBearer: true },
      permissions: ['secrets.get', 'network.fetch'],
      idempotencyKey: 'opaque-e2e',
      deadlineMs: 20_000,
    })
    const test = await harness(claim, {
      sensitiveValues: {
        assertRequestSafe: async (request) => {
          checkedRequests.push(structuredClone(request))
          return !registeredSecrets.some((secret) => JSON.stringify(request).includes(secret))
        },
        register: async (values) => {
          registeredSecrets.push(...values)
        },
      },
    })
    const result = await new RunnerSupervisor(supervisorConfig, test.ports).runOnce()

    expect(
      result,
      JSON.stringify({
        result,
        brokerAudit: test.brokerState.auditEvents,
        authorizationCalls: test.brokerState.authorizationCalls,
        permissions: claim.invocation.permission_snapshot,
        runnerAudit: test.auditEvents,
        logs: test.logRecords,
      })
    ).toMatchObject({ status: 'completed', completion: { attemptState: 'succeeded' } })
    expect(test.brokerState.secretCalls).toBe(1)
    expect(test.brokerState.networkCalls).toHaveLength(1)
    expect(test.brokerState.networkCalls[0]?.headers.authorization).toBe(
      'Bearer exact-secret-value'
    )
    const networkRequest = checkedRequests.find((request) => request.method === 'network.fetch.v1')
    if (networkRequest?.method !== 'network.fetch.v1') throw new Error('Missing network request')
    const reference = networkRequest.params.authorization?.secret_reference
    if (reference === undefined) throw new Error('Missing opaque secret reference')
    expect(
      JSON.stringify({
        result,
        checkedRequests,
        brokerAudit: test.brokerState.auditEvents,
        runnerAudit: test.auditEvents,
        logs: test.logRecords,
      })
    ).not.toContain('exact-secret-value')

    const replayClaim = await fixtureClaim(compiledFixture('sdk-plugin.ts'), {
      input: {
        useProvidedSecretBearer: true,
        secretReference: reference as SecretReferenceV1,
      },
      permissions: ['network.fetch'],
      idempotencyKey: 'opaque-e2e-reuse',
      deadlineMs: 20_000,
    })
    const replay = await harness(replayClaim)
    const replayResult = await new RunnerSupervisor(supervisorConfig, replay.ports).runOnce()
    expect(replayResult).toMatchObject({
      status: 'completed',
      completion: { attemptState: 'failed' },
    })
    expect(replay.brokerState.dnsCalls).toEqual([])
    expect(replay.brokerState.networkCalls).toEqual([])
  }, 45_000)

  it('emits only a retry hint for a crash and leaves scheduling to the atomic port', async () => {
    const claim = await fixtureClaim('crash.mjs')
    const test = await harness(claim)
    await new RunnerSupervisor(supervisorConfig, test.ports).runOnce()
    expect(test.completion()).toMatchObject({
      attemptState: 'crashed',
      error: { code: 'PLUGIN_RUNNER_CRASH', retryable: true },
      retryableHint: true,
    })
    expect(test.completion()).not.toHaveProperty('dispatchState')
    expect(test.completion()).not.toHaveProperty('retryAt')
  })

  it('bounds a runner-level infinite loop to a durable timed-out completion with a retry hint', async () => {
    // OPS-702: protocol.test.ts proves the deadline at the single-invocation (executeChildInvocation)
    // layer; this proves the same guarantee survives one level up, through the supervisor's own
    // commit path (`outcomes.commit`), which is what actually makes the outcome durable to the
    // dispatch repository. Without this, a fixed protocol-layer timeout could still be lost if the
    // supervisor failed to translate `timed_out` into a committed completion.
    const claim = await fixtureClaim('loop.mjs', { deadlineMs: 300 })
    const test = await harness(claim)
    await new RunnerSupervisor(supervisorConfig, test.ports).runOnce()
    expect(test.completion()).toMatchObject({
      attemptState: 'timed_out',
      error: { code: 'PLUGIN_DISPATCH_TIMEOUT', retryable: true },
      retryableHint: true,
    })
    // Controlled backpressure, not a silent hang: the concurrency lease used to bound how many
    // plugin children may run at once is released so a capacity-limited runner can pick up work.
    expect(test.released()).toBe(true)
  })

  it('bounds an oversized runner result to a durable, non-retryable completion instead of dropping it', async () => {
    // OPS-702: same rationale as the loop proof above, for the output-cap guarantee.
    const claim = await fixtureClaim('oversized.mjs')
    const test = await harness(claim)
    await new RunnerSupervisor(supervisorConfig, test.ports).runOnce()
    expect(test.completion()).toMatchObject({
      attemptState: 'failed',
      error: { code: 'PLUGIN_RESULT_LIMIT_EXCEEDED', retryable: false },
      retryableHint: false,
    })
    expect(test.released()).toBe(true)
  })

  it('enforces scratch quota and converts overflow to a security violation', async () => {
    const claim = await fixtureClaim('scratch-flood.mjs', { scratchQuotaBytes: 32 })
    const test = await harness(claim)
    await new RunnerSupervisor(supervisorConfig, test.ports).runOnce()
    expect(test.completion()).toMatchObject({
      attemptState: 'failed',
      error: { code: 'PLUGIN_SECURITY_VIOLATION', retryable: false },
    })
    expect(await readdir(test.scratchRoot)).toEqual([])
  })

  it('rejects absent and legacy sampling allocators regardless of structural claims', async () => {
    const claim = await fixtureClaim('success.mjs')
    const test = await harness(claim)
    let spawned = false
    const create = test.ports.scratch.allocateEnforced.bind(test.ports.scratch)
    for (const scratch of [undefined, { enforced: false, create }, { enforced: true, create }]) {
      const ports = {
        ...test.ports,
        process: {
          spawn: () => {
            spawned = true
            throw new Error('must not spawn')
          },
        },
        scratch,
      } as unknown as RunnerSupervisorPorts
      expect(() => new RunnerSupervisor(supervisorConfig, ports)).toThrow(
        'configured hard-quota scratch port'
      )
    }
    expect(spawned).toBe(false)
  })

  it('applies the file-count limit as defense in depth', async () => {
    const claim = await fixtureClaim('scratch-files.mjs', { scratchQuotaFiles: 1 })
    const test = await harness(claim)
    await new RunnerSupervisor(supervisorConfig, test.ports).runOnce()
    expect(test.completion()).toMatchObject({
      attemptState: 'failed',
      error: { code: 'PLUGIN_SECURITY_VIOLATION', retryable: false },
    })
    expect(await readdir(test.scratchRoot)).toEqual([])
  })

  it('persists pre-start cancellation without spawning', async () => {
    const claim = await fixtureClaim('success.mjs')
    const test = await harness(claim)
    test.setMarkRunning({ status: 'cancelled', reason: 'requested_before_start' })
    let spawned = false
    test.ports.process.spawn = () => {
      spawned = true
      throw new Error('not reached')
    }
    const result = await new RunnerSupervisor(supervisorConfig, test.ports).runOnce()
    expect(result.status).toBe('completed')
    expect(test.completion()).toMatchObject({
      attemptState: 'cancelled',
      cancellationReason: 'requested_before_start',
      durationMs: 0,
      exit: null,
    })
    expect(spawned).toBe(false)
  })

  it('lets atomic cancellation arbitration override a successful process result', async () => {
    const claim = await fixtureClaim('success.mjs')
    const test = await harness(claim)
    test.setOutcome({
      commit: async (input) => {
        const completion: AttemptCompletion = {
          ...input.proposedCompletion,
          attemptState: 'cancelled',
          result: null,
          resultSha256: null,
          resultBytes: null,
          error: {
            code: 'PLUGIN_DISPATCH_CANCELLED',
            message: 'Plugin invocation was cancelled.',
            retryable: false,
          },
          cancellationReason: 'user_requested',
          retryableHint: false,
        }
        return { status: 'cancelled', completion }
      },
    })
    const result = await new RunnerSupervisor(supervisorConfig, test.ports).runOnce()
    expect(result).toMatchObject({
      status: 'completed',
      completion: { attemptState: 'cancelled', cancellationReason: 'user_requested' },
    })
  })

  it('converts a successful child result when cancellation wins during cleanup', async () => {
    const claim = await fixtureClaim('success.mjs')
    const test = await harness(claim)
    const realScratch = test.ports.scratch
    let cleanupStarted = false
    test.setRenewLease(async ({ leaseExpiresAt }) =>
      cleanupStarted
        ? { status: 'cancelled', reason: 'user_requested' }
        : { status: 'renewed', leaseExpiresAt }
    )
    const ports: RunnerSupervisorPorts = {
      ...test.ports,
      scratch: {
        allocateEnforced: async (input) => {
          const directory = await realScratch.allocateEnforced(input)
          return {
            path: directory.path,
            measureUsage: () => directory.measureUsage(),
            cleanup: async () => {
              cleanupStarted = true
              await new Promise((resolve) => setTimeout(resolve, 20))
              await directory.cleanup()
            },
          }
        },
      },
    }
    const result = await new RunnerSupervisor(
      { ...supervisorConfig, leaseDurationMs: 100, leaseRenewalMs: 1 },
      ports
    ).runOnce()
    expect(result).toMatchObject({
      status: 'completed',
      completion: {
        attemptState: 'cancelled',
        result: null,
        cancellationReason: 'user_requested',
      },
    })
    expect(test.completion()).toMatchObject({
      attemptState: 'cancelled',
      result: null,
      cancellationReason: 'user_requested',
    })
    expect(test.released()).toBe(true)
  })

  it('retries scratch cleanup before committing and releases concurrency', async () => {
    const claim = await fixtureClaim('success.mjs')
    const test = await harness(claim)
    const realScratch = test.ports.scratch
    let cleanupCalls = 0
    const ports: RunnerSupervisorPorts = {
      ...test.ports,
      scratch: {
        allocateEnforced: async (input) => {
          const directory = await realScratch.allocateEnforced(input)
          return {
            path: directory.path,
            measureUsage: () => directory.measureUsage(),
            cleanup: async () => {
              cleanupCalls += 1
              if (cleanupCalls < 3) throw new Error('transient cleanup failure')
              await directory.cleanup()
            },
          }
        },
      },
    }
    const result = await new RunnerSupervisor(supervisorConfig, ports).runOnce()
    expect(result.status).toBe('completed')
    expect(cleanupCalls).toBe(3)
    expect(test.completion()?.attemptState).toBe('succeeded')
    expect(test.released()).toBe(true)
    expect(test.auditEvents).not.toContain('attempt.cleanup_failed')
  })

  it('surfaces exhausted cleanup separately and still releases concurrency', async () => {
    const claim = await fixtureClaim('success.mjs')
    const test = await harness(claim)
    const realScratch = test.ports.scratch
    let cleanupCalls = 0
    const ports: RunnerSupervisorPorts = {
      ...test.ports,
      scratch: {
        allocateEnforced: async (input) => {
          const directory = await realScratch.allocateEnforced(input)
          return {
            path: directory.path,
            measureUsage: () => directory.measureUsage(),
            cleanup: async () => {
              cleanupCalls += 1
              throw new Error('/private/host/path cleanup failure')
            },
          }
        },
      },
    }
    await expect(new RunnerSupervisor(supervisorConfig, ports).runOnce()).rejects.toMatchObject({
      pluginError: {
        code: 'PLUGIN_RUNNER_CRASH',
        message: 'Scratch cleanup failed after retries.',
        retryable: true,
      },
    })
    expect(cleanupCalls).toBe(3)
    expect(test.completion()).toBeNull()
    expect(test.released()).toBe(true)
    expect(test.auditEvents).toContain('attempt.cleanup_failed')
  })
})

describe('claim integrity binding', () => {
  it('rejects every security-relevant mismatch before process launch', async () => {
    const base = await fixtureClaim('success.mjs')
    assertClaimIntegrity(base, RUNNER_ID)
    const mutations: Array<readonly [string, (claim: ClaimedAttempt) => void]> = [
      [
        'tenant',
        (claim) => ((claim.dispatchEnvelope as { tenant_id: string }).tenant_id = IDS.plugin),
      ],
      [
        'plugin version',
        (claim) =>
          ((
            claim.invocation.launch_authorization as { plugin_version_id: string }
          ).plugin_version_id = IDS.plugin),
      ],
      [
        'invocation type',
        (claim) =>
          ((claim.invocation as { invocation_type: 'schedule' }).invocation_type = 'schedule'),
      ],
      [
        'idempotency key',
        (claim) =>
          ((claim.invocation as { idempotency_key: string | null }).idempotency_key = 'drift'),
      ],
      [
        'actor',
        (claim) =>
          ((claim.invocation as { actor: ClaimedAttempt['invocation']['actor'] }).actor = {
            ...claim.invocation.actor,
            actor_type: 'host',
          }),
      ],
      [
        'permission epoch',
        (claim) =>
          ((claim.invocation.permission_snapshot as { permission_epoch: number }).permission_epoch =
            2),
      ],
      ['input', (claim) => ((claim.invocation as { input: JsonValue }).input = { changed: true })],
      [
        'payload bytes',
        (claim) => ((claim.dispatch as { payload_bytes: number }).payload_bytes += 1),
      ],
      ['settings hash', (claim) => ((claim as { settingsSha256: string }).settingsSha256 = HASH_B)],
      ['plugin id', (claim) => ((claim as { pluginId: string }).pluginId = HASH_C)],
    ]
    for (const [field, mutate] of mutations) {
      const claim = structuredClone(base) as ClaimedAttempt
      mutate(claim)
      expect(() => assertClaimIntegrity(claim, RUNNER_ID), field).toThrow()
    }
  })
})
