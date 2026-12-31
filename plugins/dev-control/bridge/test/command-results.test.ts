import { describe, expect, it } from 'vitest'

import {
  CommandResultError,
  CommandResultLedger,
  type DeliveryAdmission,
  type CommandResultRecord,
  type CommandResultStore,
} from '../src/command-results.js'

class DurableMemoryStore implements CommandResultStore {
  private readonly records = new Map<string, CommandResultRecord>()

  async get(commandId: string): Promise<CommandResultRecord | null> {
    return this.records.get(commandId) ?? null
  }

  async findByIdempotencyKey(idempotencyKey: string): Promise<CommandResultRecord | null> {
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

const delivery = (overrides: Partial<Parameters<CommandResultLedger['deliver']>[0]> = {}) => ({
  commandId: 'command-1',
  idempotencyKey: 'idempotency-1',
  payloadSha256: 'a'.repeat(64),
  hostId: 'host-1',
  deliveredAtMs: 1_000,
  ...overrides,
})

describe('DEV-602 command result ledger', () => {
  it('persists delivery separately from application and refuses apply without acknowledgement', async () => {
    const store = new DurableMemoryStore()
    const ledger = new CommandResultLedger(store)

    await expect(ledger.deliver(delivery())).resolves.toBe('created')
    await expect(ledger.apply('command-1', { appliedAtMs: 2_000 })).rejects.toMatchObject({
      code: 'COMMAND_ACK_REQUIRED',
    })
    await expect(store.get('command-1')).resolves.toMatchObject({
      applicationState: 'unapplied',
      terminalOutcome: null,
      deliveryAttempts: 1,
    })

    await ledger.acknowledge('command-1', 1_500)
    await expect(ledger.apply('command-1', { appliedAtMs: 2_000 })).resolves.toMatchObject({
      applicationState: 'applied',
      terminalOutcome: 'applied',
      acknowledgedAtMs: 1_500,
      appliedAtMs: 2_000,
    })
    // Read back through the store boundary: the acceptance facts are persisted, not only returned.
    await expect(store.get('command-1')).resolves.toMatchObject({
      applicationState: 'applied',
      terminalOutcome: 'applied',
    })
  })

  it('keeps duplicate delivery idempotent and rejects a payload conflict', async () => {
    const ledger = new CommandResultLedger(new DurableMemoryStore())
    await expect(ledger.deliver(delivery())).resolves.toBe('created')
    await expect(ledger.deliver(delivery())).resolves.toBe('duplicate')
    await expect(ledger.deliver(delivery({ payloadSha256: 'b'.repeat(64) }))).resolves.toBe(
      'idempotency_conflict'
    )
  })

  it('records an authorised waiver as a distinct terminal outcome', async () => {
    const store = new DurableMemoryStore()
    const ledger = new CommandResultLedger(store)
    await ledger.deliver(delivery())

    await expect(
      ledger.waive('command-1', { actor: 'owner-1', reason: 'host retired' })
    ).resolves.toMatchObject({
      applicationState: 'waived',
      terminalOutcome: 'waived',
      waiverActor: 'owner-1',
      waiverReason: 'host retired',
    })
    await expect(ledger.apply('command-1', { appliedAtMs: 2_000 })).rejects.toMatchObject({
      code: 'COMMAND_ALREADY_TERMINAL',
    })
  })

  it('records retry count and terminal failure from durable state', async () => {
    const store = new DurableMemoryStore()
    const ledger = new CommandResultLedger(store)
    await ledger.deliver(delivery())
    await ledger.acknowledge('command-1', 1_500)
    await ledger.recordFailure('command-1', { failureCode: 'ENGINE_BUSY', terminal: false })
    await expect(ledger.retry('command-1')).resolves.toMatchObject({
      applicationState: 'unapplied',
      retryCount: 1,
      deliveryAttempts: 2,
      terminalOutcome: null,
    })

    await ledger.acknowledge('command-1', 2_500)
    await ledger.recordFailure('command-1', { failureCode: 'ENGINE_GONE', terminal: true })
    await expect(store.get('command-1')).resolves.toMatchObject({
      applicationState: 'failed',
      retryCount: 1,
      terminalOutcome: 'failed',
      failureCode: 'ENGINE_GONE',
    })
    await expect(ledger.retry('command-1')).rejects.toBeInstanceOf(CommandResultError)
  })

  it('serializes competing terminal outcomes without overwriting the winner', async () => {
    const store = new DurableMemoryStore()
    const ledger = new CommandResultLedger(store)
    await ledger.deliver(delivery())
    await ledger.acknowledge('command-1', 1_500)

    const outcomes = await Promise.allSettled([
      ledger.apply('command-1', { appliedAtMs: 2_000 }),
      ledger.waive('command-1', { actor: 'owner-1', reason: 'host retired' }),
    ])

    expect(outcomes.filter(({ status }) => status === 'fulfilled')).toHaveLength(1)
    expect(outcomes.filter(({ status }) => status === 'rejected')).toHaveLength(1)
    await expect(store.get('command-1')).resolves.toMatchObject({
      terminalOutcome: outcomes[0]?.status === 'fulfilled' ? 'applied' : 'waived',
    })
  })

  it('atomically admits one of two concurrent deliveries sharing an idempotency key', async () => {
    const ledger = new CommandResultLedger(new DurableMemoryStore())
    const admissions = await Promise.all([
      ledger.deliver(delivery()),
      ledger.deliver(delivery({ commandId: 'command-2' })),
    ])

    expect(admissions.sort()).toEqual(['created', 'duplicate'])
  })
})
