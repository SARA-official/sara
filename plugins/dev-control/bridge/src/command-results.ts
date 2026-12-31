/**
 * Durable command-distribution state owned by the Development Control bridge.
 *
 * Delivery and application are deliberately separate facts. A command reaching a host does not
 * mean that the host accepted it, and an acceptance does not mean that the requested operation
 * was applied. The ledger therefore persists both sides and refuses to manufacture an applied
 * result when the host has not acknowledged the command. A waiver is recorded as a terminal
 * caller-supplied fact; authentication and authorization of that caller belong to the transport
 * boundary and are intentionally outside this state-machine slice.
 *
 * This module owns the state machine and its persistence boundary. A production bridge supplies a
 * durable store (the local SQLite store is the intended implementation); tests can use any store
 * that round-trips the records. No process-local cache is used by the ledger itself.
 */

export type CommandApplicationState = 'unapplied' | 'acknowledged' | 'applied' | 'waived' | 'failed'

export type CommandTerminalOutcome = 'applied' | 'waived' | 'failed'

export interface CommandResultRecord {
  readonly commandId: string
  readonly idempotencyKey: string
  readonly payloadSha256: string
  readonly hostId: string
  readonly deliveredAtMs: number
  readonly applicationState: CommandApplicationState
  readonly deliveryAttempts: number
  readonly retryCount: number
  readonly terminalOutcome: CommandTerminalOutcome | null
  readonly acknowledgedAtMs: number | null
  readonly appliedAtMs: number | null
  readonly failureCode: string | null
  readonly waiverReason: string | null
  readonly waiverActor: string | null
}

export type DeliveryAdmission = 'created' | 'duplicate' | 'idempotency_conflict'

export interface CommandResultStore {
  /** Read the current durable record for one command. */
  get(commandId: string): Promise<CommandResultRecord | null>
  /** Find a command by its idempotency key before accepting a new delivery. */
  findByIdempotencyKey(idempotencyKey: string): Promise<CommandResultRecord | null>
  /** Atomically admit a delivery after checking both durable uniqueness identities. */
  admit(record: CommandResultRecord): Promise<DeliveryAdmission>
  /** Atomically read, validate and replace one command record. */
  mutate(
    commandId: string,
    mutation: (current: CommandResultRecord | null) => CommandResultRecord
  ): Promise<CommandResultRecord>
}

/**
 * Lists commands whose terminal outcome is recorded, newest delivery first. Used after a restart to
 * find terminal results that were committed to the ledger but may never have reached the spool.
 */
export interface TerminalCommandResultSource {
  listTerminal(limit: number): Promise<readonly CommandResultRecord[]>
}

export interface CommandDelivery {
  readonly commandId: string
  readonly idempotencyKey: string
  readonly payloadSha256: string
  readonly hostId: string
  readonly deliveredAtMs: number
}

export type CommandResultErrorCode =
  | 'COMMAND_NOT_FOUND'
  | 'COMMAND_ALREADY_TERMINAL'
  | 'COMMAND_ACK_REQUIRED'
  | 'COMMAND_WAIVER_INVALID'
  | 'COMMAND_RETRY_NOT_ALLOWED'

export class CommandResultError extends Error {
  override readonly name = 'CommandResultError'

  constructor(
    readonly code: CommandResultErrorCode,
    message: string
  ) {
    super(message)
  }
}

const requireRecord = (
  record: CommandResultRecord | null,
  commandId: string
): CommandResultRecord => {
  if (record === null) {
    throw new CommandResultError('COMMAND_NOT_FOUND', `Command ${commandId} has no durable record.`)
  }
  return record
}

const assertPositiveText = (value: string, label: string): void => {
  if (value.trim().length === 0) throw new TypeError(`${label} must not be empty.`)
}

const assertNonNegativeInteger = (value: number, label: string): void => {
  if (!Number.isSafeInteger(value) || value < 0)
    throw new TypeError(`${label} must be non-negative.`)
}

/**
 * Applies deterministic acknowledgement, waiver, retry and terminal-result transitions.
 *
 * Every operation reads and writes through the supplied store. Re-opening a durable store and
 * reading the record therefore exposes the same delivery/application distinction, retry counter,
 * and terminal outcome that the mutation committed.
 */
export class CommandResultLedger {
  constructor(private readonly store: CommandResultStore) {}

  async deliver(input: CommandDelivery): Promise<DeliveryAdmission> {
    assertPositiveText(input.commandId, 'commandId')
    assertPositiveText(input.idempotencyKey, 'idempotencyKey')
    assertPositiveText(input.payloadSha256, 'payloadSha256')
    assertPositiveText(input.hostId, 'hostId')
    assertNonNegativeInteger(input.deliveredAtMs, 'deliveredAtMs')

    return this.store.admit({
      commandId: input.commandId,
      idempotencyKey: input.idempotencyKey,
      payloadSha256: input.payloadSha256,
      hostId: input.hostId,
      deliveredAtMs: input.deliveredAtMs,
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

  async acknowledge(commandId: string, acknowledgedAtMs: number): Promise<CommandResultRecord> {
    assertNonNegativeInteger(acknowledgedAtMs, 'acknowledgedAtMs')
    return this.store.mutate(commandId, (record) => {
      const current = requireRecord(record, commandId)
      if (current.terminalOutcome !== null) {
        throw new CommandResultError(
          'COMMAND_ALREADY_TERMINAL',
          `Command ${commandId} already has terminal outcome ${current.terminalOutcome}.`
        )
      }
      return {
        ...current,
        applicationState: 'acknowledged',
        acknowledgedAtMs,
      }
    })
  }

  async apply(
    commandId: string,
    input: { readonly appliedAtMs: number; readonly resultCode?: string }
  ): Promise<CommandResultRecord> {
    assertNonNegativeInteger(input.appliedAtMs, 'appliedAtMs')
    return this.store.mutate(commandId, (record) => {
      const current = requireRecord(record, commandId)
      if (current.terminalOutcome !== null) {
        throw new CommandResultError(
          'COMMAND_ALREADY_TERMINAL',
          `Command ${commandId} already has terminal outcome ${current.terminalOutcome}.`
        )
      }
      if (current.applicationState !== 'acknowledged') {
        throw new CommandResultError(
          'COMMAND_ACK_REQUIRED',
          `Command ${commandId} cannot be applied before acknowledgement.`
        )
      }
      return {
        ...current,
        applicationState: 'applied',
        terminalOutcome: 'applied',
        appliedAtMs: input.appliedAtMs,
        failureCode: input.resultCode ?? null,
      }
    })
  }

  async acknowledgeAndApply(
    commandId: string,
    input: { readonly acknowledgedAtMs: number; readonly appliedAtMs: number }
  ): Promise<CommandResultRecord> {
    assertNonNegativeInteger(input.acknowledgedAtMs, 'acknowledgedAtMs')
    assertNonNegativeInteger(input.appliedAtMs, 'appliedAtMs')
    return this.store.mutate(commandId, (record) => {
      const current = requireRecord(record, commandId)
      if (current.terminalOutcome !== null) {
        throw new CommandResultError(
          'COMMAND_ALREADY_TERMINAL',
          `Command ${commandId} already has terminal outcome ${current.terminalOutcome}.`
        )
      }
      return {
        ...current,
        applicationState: 'applied',
        terminalOutcome: 'applied',
        acknowledgedAtMs: input.acknowledgedAtMs,
        appliedAtMs: input.appliedAtMs,
        failureCode: null,
      }
    })
  }

  async waive(
    commandId: string,
    input: { readonly actor: string; readonly reason: string }
  ): Promise<CommandResultRecord> {
    assertPositiveText(input.actor, 'waiver actor')
    assertPositiveText(input.reason, 'waiver reason')
    return this.store.mutate(commandId, (record) => {
      const current = requireRecord(record, commandId)
      if (current.terminalOutcome !== null || current.applicationState === 'applied') {
        throw new CommandResultError(
          'COMMAND_ALREADY_TERMINAL',
          `Command ${commandId} cannot be waived after a terminal result.`
        )
      }
      return {
        ...current,
        applicationState: 'waived',
        terminalOutcome: 'waived',
        waiverActor: input.actor,
        waiverReason: input.reason,
      }
    })
  }

  async retry(commandId: string): Promise<CommandResultRecord> {
    return this.store.mutate(commandId, (record) => {
      const current = requireRecord(record, commandId)
      if (current.terminalOutcome !== null || current.applicationState !== 'failed') {
        throw new CommandResultError(
          'COMMAND_RETRY_NOT_ALLOWED',
          `Command ${commandId} can only retry after a non-terminal failure.`
        )
      }
      return {
        ...current,
        applicationState: 'unapplied',
        deliveryAttempts: current.deliveryAttempts + 1,
        retryCount: current.retryCount + 1,
        failureCode: null,
      }
    })
  }

  async recordFailure(
    commandId: string,
    input: { readonly failureCode: string; readonly terminal: boolean }
  ): Promise<CommandResultRecord> {
    assertPositiveText(input.failureCode, 'failureCode')
    return this.store.mutate(commandId, (record) => {
      const current = requireRecord(record, commandId)
      if (current.terminalOutcome !== null) {
        throw new CommandResultError(
          'COMMAND_ALREADY_TERMINAL',
          `Command ${commandId} already has terminal outcome ${current.terminalOutcome}.`
        )
      }
      return {
        ...current,
        applicationState: 'failed',
        terminalOutcome: input.terminal ? 'failed' : null,
        failureCode: input.failureCode,
      }
    })
  }
}
