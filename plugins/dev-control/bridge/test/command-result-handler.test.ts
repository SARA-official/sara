import { generateKeyPairSync, sign } from 'node:crypto'
import { describe, expect, it } from 'vitest'

import {
  buildHostSigningPayload,
  handleCommandResult,
  sha256CanonicalBridgeJson,
  type CommandResultRecord,
  type CommandResultStore,
  type DeliveryAdmission,
  type HostReplayGuard,
} from '../src/index.js'

const NOW = Date.parse('2026-09-23T08:00:00.000Z')
const HOST_ID = '24ed1aa4-3b98-43e2-931c-420b72b7c064'
const COMMAND_ID = '7c407b6d-cf8a-425f-8637-c634588501db'
const PAYLOAD_SHA256 = 'a'.repeat(64)
const keys = generateKeyPairSync('ed25519')
const spki = keys.publicKey.export({ format: 'der', type: 'spki' })
const trustedKey = { keyId: 'host-key', publicKeyBase64: spki.subarray(-32).toString('base64') }

class MemoryReplay implements HostReplayGuard {
  private readonly seen = new Set<string>()

  async reserve(input: { hostId: string; keyId: string; nonce: string }) {
    const key = `${input.hostId}:${input.keyId}:${input.nonce}`
    if (this.seen.has(key)) return 'replay' as const
    this.seen.add(key)
    return 'accepted' as const
  }
}

class MemoryStore implements CommandResultStore {
  readonly records = new Map<string, CommandResultRecord>()

  constructor() {
    this.records.set(COMMAND_ID, {
      commandId: COMMAND_ID,
      idempotencyKey: 'idem-1',
      payloadSha256: PAYLOAD_SHA256,
      hostId: HOST_ID,
      deliveredAtMs: NOW - 1_000,
      applicationState: 'unapplied',
      deliveryAttempts: 1,
      retryCount: 0,
      terminalOutcome: null,
      acknowledgedAtMs: null,
      appliedAtMs: null,
      failureCode: null,
      waiverReason: null,
      waiverActor: null,
    })
  }

  async get(commandId: string) {
    return this.records.get(commandId) ?? null
  }

  async findByIdempotencyKey(idempotencyKey: string) {
    return (
      [...this.records.values()].find((record) => record.idempotencyKey === idempotencyKey) ?? null
    )
  }

  async admit(record: CommandResultRecord): Promise<DeliveryAdmission> {
    const byCommand = this.records.get(record.commandId)
    if (byCommand !== undefined) {
      return byCommand.idempotencyKey === record.idempotencyKey &&
        byCommand.payloadSha256 === record.payloadSha256
        ? 'duplicate'
        : 'idempotency_conflict'
    }
    const byIdempotency =
      [...this.records.values()].find(
        (current) => current.idempotencyKey === record.idempotencyKey
      ) ?? null
    if (byIdempotency !== null) {
      return byIdempotency.payloadSha256 === record.payloadSha256
        ? 'duplicate'
        : 'idempotency_conflict'
    }
    this.records.set(record.commandId, structuredClone(record))
    return 'created'
  }

  async mutate(
    commandId: string,
    mutation: (current: CommandResultRecord | null) => CommandResultRecord
  ): Promise<CommandResultRecord> {
    const next = structuredClone(mutation(this.records.get(commandId) ?? null))
    this.records.set(commandId, next)
    return next
  }
}

let nonce = 0
const signedResult = (
  status: 'accepted' | 'running' | 'succeeded' | 'failed',
  overrides: Record<string, unknown> = {}
) => {
  const timestamp = new Date(NOW).toISOString()
  const body: Record<string, unknown> = {
    message_type: 'command_result',
    host_id: HOST_ID,
    command_id: COMMAND_ID,
    command_payload_sha256: PAYLOAD_SHA256,
    idempotency_key: 'idem-1',
    received_at: timestamp,
    updated_at: timestamp,
    status,
    ...(status === 'accepted' || status === 'running' ? { progress: null } : {}),
    ...(status === 'succeeded'
      ? {
          result: { ok: true },
          result_sha256: sha256CanonicalBridgeJson({ ok: true }),
          completed_at: timestamp,
        }
      : {}),
    ...(status === 'failed'
      ? {
          error: { code: 'ENGINE_BUSY', message: 'busy', retryable: true },
          completed_at: timestamp,
        }
      : {}),
    ...overrides,
  }
  const authBody = {
    protocol_version: 1,
    host_id: String(body.host_id),
    method: 'POST',
    path: '/bridge/v1/commands/result',
    timestamp_unix_ms: NOW,
    nonce: `result-nonce-${String(++nonce).padStart(4, '0')}`,
    body_sha256: sha256CanonicalBridgeJson(body),
    signature_algorithm: 'ed25519',
    key_id: trustedKey.keyId,
  }
  return {
    ...body,
    auth: {
      ...authBody,
      signature: sign(
        null,
        Buffer.from(buildHostSigningPayload(authBody)),
        keys.privateKey
      ).toString('base64'),
    },
  }
}

const context = (store: MemoryStore, replay = new MemoryReplay()) => ({
  now: NOW,
  key: trustedKey,
  replay,
  store,
})

describe('DEV-602 authenticated command-result ingress', () => {
  it('acknowledges accepted and running results without marking the command applied', async () => {
    for (const status of ['accepted', 'running'] as const) {
      const store = new MemoryStore()
      await expect(
        handleCommandResult(signedResult(status), context(store))
      ).resolves.toMatchObject({
        ok: true,
        disposition: 'acknowledged',
        record: { applicationState: 'acknowledged', terminalOutcome: null },
      })
    }
  })

  it('persists succeeded as acknowledgement followed by application and deduplicates repeats', async () => {
    const store = new MemoryStore()
    await expect(
      handleCommandResult(signedResult('succeeded'), context(store))
    ).resolves.toMatchObject({
      ok: true,
      disposition: 'applied',
      record: { applicationState: 'applied', terminalOutcome: 'applied' },
    })
    await expect(
      handleCommandResult(signedResult('succeeded'), context(store))
    ).resolves.toMatchObject({
      ok: true,
      disposition: 'duplicate',
    })
  })

  it('preserves failure retryability in durable terminal state', async () => {
    const retryableStore = new MemoryStore()
    await expect(
      handleCommandResult(signedResult('failed'), context(retryableStore))
    ).resolves.toMatchObject({
      ok: true,
      disposition: 'failure_recorded',
      record: { applicationState: 'failed', terminalOutcome: null, failureCode: 'ENGINE_BUSY' },
    })

    const terminalStore = new MemoryStore()
    await expect(
      handleCommandResult(
        signedResult('failed', {
          error: { code: 'ENGINE_GONE', message: 'gone', retryable: false },
        }),
        context(terminalStore)
      )
    ).resolves.toMatchObject({
      ok: true,
      disposition: 'failure_recorded',
      record: { applicationState: 'failed', terminalOutcome: 'failed', failureCode: 'ENGINE_GONE' },
    })
  })

  it.each([
    ['HOST_MISMATCH', { host_id: '7e5fdbf1-94ec-4b21-8252-913c65d6f100' }],
    ['IDEMPOTENCY_MISMATCH', { idempotency_key: 'other-idem' }],
    ['PAYLOAD_MISMATCH', { command_payload_sha256: 'b'.repeat(64) }],
  ])('rejects signed scope conflict %s before mutation', async (reason, overrides) => {
    const store = new MemoryStore()
    await expect(
      handleCommandResult(signedResult('accepted', overrides), context(store))
    ).resolves.toMatchObject({ ok: false, reason })
    await expect(store.get(COMMAND_ID)).resolves.toMatchObject({ applicationState: 'unapplied' })
  })

  it('rejects invalid authentication and replay without further mutation', async () => {
    const store = new MemoryStore()
    const replay = new MemoryReplay()
    const message = signedResult('accepted')
    await expect(handleCommandResult(message, context(store, replay))).resolves.toMatchObject({
      ok: true,
    })
    await expect(handleCommandResult(message, context(store, replay))).resolves.toEqual({
      ok: false,
      reason: 'REPLAY',
    })

    const tampered = { ...signedResult('accepted'), progress: 0.5 }
    await expect(handleCommandResult(tampered, context(new MemoryStore()))).resolves.toEqual({
      ok: false,
      reason: 'INVALID_ENVELOPE',
    })
  })
})
