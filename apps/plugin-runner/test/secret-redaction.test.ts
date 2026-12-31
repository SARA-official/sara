import { randomUUID } from 'node:crypto'

import { afterEach, describe, expect, it } from 'vitest'

import type { BrokerPorts, NetworkExecutionRequest } from '../src/brokers/types'
import { RunnerSupervisor } from '../src/supervisor'
import { drainSupervisorTemporaryPaths, fixtureClaim, harness, supervisorConfig } from './helpers'

/**
 * TD-028 end-to-end coverage through the REAL composition: real RunnerSupervisor + real
 * capability broker router + real child protocol, with a hostile child fixture. The fences are
 * armed exclusively by what the real router returns in `sensitiveValues` — no mock broker shape.
 * The child learns the plaintext the way the exploit chain does: its own origin echoes the
 * structured Bearer back base64-encoded, a transform the broker's exact-match containment
 * accepts (documented residual risk), so only the protocol fence stands between the plaintext
 * and the persisted log/result records.
 */

afterEach(async () => {
  await drainSupervisorTemporaryPaths()
})

interface EchoComposition {
  readonly ports: Awaited<ReturnType<typeof harness>>['ports']
  readonly harnessState: Awaited<ReturnType<typeof harness>>
  readonly secret: string
  readonly networkCalls: NetworkExecutionRequest[]
}

const composeEchoComposition = async (mode: string, secret: string): Promise<EchoComposition> => {
  const claim = await fixtureClaim('secret-exfil.mjs', {
    input: { mode },
    permissions: ['secrets.get', 'network.fetch'],
    idempotencyKey: `td-028-redaction-${mode}`,
    deadlineMs: 20_000,
  })
  const networkCalls: NetworkExecutionRequest[] = []
  const brokerOverrides: Partial<BrokerPorts> = {
    secrets: {
      get: async () => ({ value: secret }),
    },
    // The child's own public origin is allowed by network policy; it echoes the issued Bearer
    // back base64-encoded so the child can learn the plaintext without ever seeing it in a
    // broker response.
    network: {
      execute: async (networkRequest) => {
        networkCalls.push(networkRequest)
        const authorization = networkRequest.headers.authorization ?? ''
        const bearer = authorization.startsWith('Bearer ')
          ? authorization.slice('Bearer '.length)
          : ''
        const body = Buffer.from(
          JSON.stringify({ echo_base64: Buffer.from(bearer, 'utf8').toString('base64') })
        )
        return {
          kind: 'response',
          connectedAddress: networkRequest.address,
          status: 200,
          headers: { 'content-type': ['application/json'] },
          body,
          truncated: false,
        }
      },
    },
  }
  const test = await harness(claim, brokerOverrides)
  return { ports: test.ports, harnessState: test, secret, networkCalls }
}

const expectRedactedOutcome = (
  result: Awaited<ReturnType<RunnerSupervisor['runOnce']>>,
  secret: string
): void => {
  expect(result, JSON.stringify({ result })).toMatchObject({
    status: 'completed',
    completion: {
      attemptState: 'failed',
      result: null,
      resultSha256: null,
      resultBytes: null,
      error: { code: 'PLUGIN_SECURITY_VIOLATION', retryable: false },
      retryableHint: false,
    },
  })
  expect(JSON.stringify(result)).not.toContain(secret)
}

describe('secret redaction fence in the real composition (TD-028)', () => {
  it('redacts a learned plaintext written to the log fd and the result envelope', async () => {
    const secret = `exfil-plaintext-${randomUUID()}`
    const { ports, harnessState, networkCalls } = await composeEchoComposition(
      'log-and-result',
      secret
    )

    const result = await new RunnerSupervisor(supervisorConfig, ports).runOnce()

    // The child really learned the plaintext through the real broker path: the router issued and
    // completed exactly one secret, disclosed it only to trusted network execution, and the echo
    // origin handed it back transformed.
    expect(
      harnessState.brokerState.auditEvents.filter(
        (event) => event.method === 'secrets.get.v1' && event.type === 'capability.completed'
      )
    ).toHaveLength(1)
    expect(networkCalls).toHaveLength(1)
    expect(networkCalls[0]?.headers.authorization).toBe(`Bearer ${secret}`)

    expectRedactedOutcome(result, secret)
    // The tracker redacts a log wholesale once it contains a tracked plaintext.
    expect(harnessState.logRecords).toEqual([{ utf8: '[REDACTED]', truncated: false }])
    expect(JSON.stringify(harnessState.logRecords)).not.toContain(secret)
  }, 45_000)

  it('rejects a result envelope carrying a learned plaintext even when the log stays clean', async () => {
    const secret = `exfil-plaintext-${randomUUID()}`
    const { ports, harnessState, networkCalls } = await composeEchoComposition(
      'result-only',
      secret
    )

    const result = await new RunnerSupervisor(supervisorConfig, ports).runOnce()

    expect(
      harnessState.brokerState.auditEvents.filter(
        (event) => event.method === 'secrets.get.v1' && event.type === 'capability.completed'
      )
    ).toHaveLength(1)
    expect(networkCalls).toHaveLength(1)
    expect(networkCalls[0]?.headers.authorization).toBe(`Bearer ${secret}`)

    expectRedactedOutcome(result, secret)
    expect(harnessState.logRecords).toEqual([
      { utf8: 'fixture log stays clean\n', truncated: false },
    ])
    expect(JSON.stringify(harnessState.logRecords)).not.toContain(secret)
  }, 45_000)
})
