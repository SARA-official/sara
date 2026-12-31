import { randomBytes } from 'node:crypto'

import {
  handleCommandResult,
  type CommandResultIngressError,
  type CommandResultIngressResult,
} from './command-result-handler.js'
import {
  CommandResultError,
  CommandResultLedger,
  type CommandResultRecord,
  type CommandResultStore,
} from './command-results.js'
import {
  buildHostSigningPayload,
  isRecord,
  sha256CanonicalBridgeJson,
  type ContractRecord,
} from './protocol-contract-adapter.js'
import type { SpoolRecord } from './spool.js'
import type { Clock, EngineKind } from './types.js'
import {
  verifyCommandEnvelope,
  type CommandAuthorityPort,
  type CommandReservationPort,
  type HostReplayGuard,
  type TrustedSigningKey,
  type VerificationFailure,
} from './verification.js'

/**
 * The bridge's command path: one signed command in, one durable ledger, results out.
 *
 * `receive` admits a Core-signed command envelope. Authenticity and authority are checked by
 * `verifyCommandEnvelope`; the reservation that makes a command "delivered" is the ledger's own
 * durable `admit`, so an unauthorised or unsupported command never becomes a delivery record.
 *
 * Engine adapters (Claude Code, Codex) receive the command with its dispatch identity and report
 * back through `report`. That is the single entry for adapter results: every report is turned into
 * a host-signed `command_result` message and passed through `handleCommandResult`, which
 * authenticates it and applies it transactionally to the command-result store. Only a result the
 * handler records is queued upstream, so the upstream spool never carries a result the ledger
 * refused. Delivered (admitted), acknowledged (adapter accepted) and applied (adapter succeeded)
 * stay three separate durable facts; this module never promotes one to another.
 *
 * Retry policy is the handler's: a failure the adapter marks retryable is recorded non-terminal,
 * and the dispatcher re-dispatches it as a new attempt until `maxAttempts`, then records the
 * terminal `RETRY_EXHAUSTED`. A report for any attempt other than the current one is refused, so a
 * late result from a superseded run cannot land on the current one.
 *
 * Cancellation is recorded as the terminal failure `CANCELLED` through the same handler, so a late
 * result is refused by the ledger's terminal rule rather than by anything this module remembers.
 * Waivers are refused unless a trusted waiver authority authorises them; without one, every waiver
 * is refused.
 *
 * Per-command work is serialised in process, so a report cannot interleave with a retry of the same
 * command. Nothing about command state is cached: every decision reads the store.
 */

export const COMMAND_RESULT_PATH = '/bridge/v1/commands/result'
export const CANCELLED_FAILURE_CODE = 'CANCELLED'
export const RETRY_EXHAUSTED_FAILURE_CODE = 'RETRY_EXHAUSTED'
export const BRIDGE_RESTARTED_FAILURE_CODE = 'BRIDGE_RESTARTED'
export const ADAPTER_DISPATCH_FAILURE_CODE = 'ADAPTER_DISPATCH_FAILED'

/** The spool identity of a command's terminal result; stable across restarts. */
export const terminalResultSpoolId = (commandId: string): string =>
  `command-result:terminal:${commandId}`

const DISPATCHABLE_COMMAND_TYPES = new Set(['adapter.probe', 'session.start', 'session.message'])
const DEFAULT_MAX_ATTEMPTS = 3
const REPLAY_WINDOW_MS = 300_000

/** The identity an adapter must echo back with every report for the command it was handed. */
export interface CommandDispatchIdentity {
  readonly commandId: string
  readonly idempotencyKey: string
  readonly payloadSha256: string
  /** The ledger's delivery attempt this dispatch belongs to; a new attempt is a new run. */
  readonly attempt: number
}

export interface DispatchedCommand extends CommandDispatchIdentity {
  readonly engine: EngineKind
  readonly commandType: string
  readonly sessionKey: string | null
  readonly payload: ContractRecord
}

/**
 * One engine adapter. `dispatch` hands the command over and returns; the adapter reports progress
 * and outcome later through `BridgeCommandDispatcher.report`. The signal aborts on cancel or waiver.
 */
export interface EngineAdapterPort {
  readonly engine: EngineKind
  dispatch(command: DispatchedCommand, signal: AbortSignal): Promise<void>
}

export type AdapterOutcome =
  | { readonly status: 'accepted' }
  | { readonly status: 'succeeded'; readonly result: ContractRecord }
  | {
      readonly status: 'failed'
      readonly code: string
      readonly message: string
      readonly retryable: boolean
    }

export interface AdapterResultReport extends CommandDispatchIdentity {
  readonly outcome: AdapterOutcome
}

/** The host's own signing key. The private half never leaves the implementation. */
export interface HostResultSigner {
  readonly keyId: string
  readonly publicKeyBase64: string
  /** Returns the base64 Ed25519 signature over `buildHostSigningPayload(auth)`. */
  sign(signingPayload: string): Promise<string>
}

export type WaiverAuthorityDecision =
  | { readonly outcome: 'authorised' }
  | { readonly outcome: 'refused'; readonly reason: string }

/** Resolves waiver authority from trusted local state; `actor` is a claim, never the authority. */
export interface WaiverAuthorityPort {
  authoriseWaiver(input: {
    readonly commandId: string
    readonly hostId: string
    readonly actor: string
    readonly reason: string
    readonly record: CommandResultRecord
  }): Promise<WaiverAuthorityDecision>
}

/** The upstream outbound spool; the production implementation is `openSqliteDurableSpool`. */
export interface UpstreamResultSink {
  enqueue(
    record: SpoolRecord<ContractRecord>
  ): Promise<'created' | 'duplicate' | 'idempotency_conflict'>
}

export interface BridgeCommandDispatcherOptions {
  readonly hostId: string
  readonly projectKey: string
  readonly clock: Clock
  /** Core's command-signing key, used to verify inbound command envelopes. */
  readonly commandKey: TrustedSigningKey
  readonly commandAuthority: CommandAuthorityPort
  readonly hostSigner: HostResultSigner
  readonly store: CommandResultStore
  readonly upstream: UpstreamResultSink
  readonly adapters: readonly EngineAdapterPort[]
  /** Absent means every waiver is refused. */
  readonly waiverAuthority?: WaiverAuthorityPort
  readonly maxAttempts?: number
  readonly replay?: HostReplayGuard
  readonly nonce?: () => string
}

export type ReceiveResult =
  | {
      readonly ok: true
      readonly disposition: 'dispatched' | 'resumed' | 'duplicate' | 'already_terminal'
      readonly record: CommandResultRecord
    }
  | {
      readonly ok: false
      readonly reason: VerificationFailure | 'DUPLICATE_OF_OTHER_COMMAND' | 'STATE_CONFLICT'
    }

export type ReportResult =
  | CommandResultIngressResult
  | { readonly ok: false; readonly reason: 'STALE_ATTEMPT'; readonly currentAttempt: number }

export type ControlResult =
  | { readonly ok: true; readonly record: CommandResultRecord }
  | {
      readonly ok: false
      readonly reason:
        | 'COMMAND_NOT_FOUND'
        | 'ALREADY_TERMINAL'
        | 'WAIVER_UNAUTHORIZED'
        | 'STATE_CONFLICT'
        | CommandResultIngressError
      readonly detail?: string
    }

class ExpiringReplayGuard implements HostReplayGuard {
  private readonly seen = new Map<string, number>()

  constructor(private readonly clock: Clock) {}

  async reserve(input: {
    readonly hostId: string
    readonly keyId: string
    readonly nonce: string
    readonly expiresAt: number
  }): Promise<'accepted' | 'replay'> {
    const now = this.clock.now()
    for (const [key, expiresAt] of this.seen) if (expiresAt < now) this.seen.delete(key)
    const key = `${input.hostId}\n${input.keyId}\n${input.nonce}`
    if (this.seen.has(key)) return 'replay'
    this.seen.set(key, input.expiresAt)
    return 'accepted'
  }
}

const iso = (ms: number): string => new Date(ms).toISOString()

/** An adapter hand-off decided under the command lock and performed after it is released. */
interface Launch {
  readonly record: CommandResultRecord
  readonly envelope: ContractRecord
  readonly adapter: EngineAdapterPort
  readonly controller: AbortController
}

export class BridgeCommandDispatcher {
  private readonly ledger: CommandResultLedger
  private readonly adapters: ReadonlyMap<EngineKind, EngineAdapterPort>
  private readonly maxAttempts: number
  private readonly replay: HostReplayGuard
  private readonly nonce: () => string
  private readonly locks = new Map<string, Promise<unknown>>()
  /** Live runs in this process. Command state itself is never cached; it is read from the store. */
  private readonly running = new Map<string, AbortController>()
  private readonly envelopes = new Map<string, ContractRecord>()

  constructor(private readonly options: BridgeCommandDispatcherOptions) {
    const adapters = new Map<EngineKind, EngineAdapterPort>()
    for (const adapter of options.adapters) {
      if (adapters.has(adapter.engine))
        throw new TypeError(`Engine ${adapter.engine} has more than one adapter.`)
      adapters.set(adapter.engine, adapter)
    }
    const maxAttempts = options.maxAttempts ?? DEFAULT_MAX_ATTEMPTS
    if (!Number.isSafeInteger(maxAttempts) || maxAttempts < 1)
      throw new TypeError('maxAttempts must be a positive integer.')
    this.ledger = new CommandResultLedger(options.store)
    this.adapters = adapters
    this.maxAttempts = maxAttempts
    this.replay = options.replay ?? new ExpiringReplayGuard(options.clock)
    this.nonce = options.nonce ?? (() => randomBytes(16).toString('hex'))
  }

  /** Admits one Core-signed command envelope and dispatches it to its engine adapter. */
  async receive(envelope: unknown): Promise<ReceiveResult> {
    const now = this.options.clock.now()
    const verified = await verifyCommandEnvelope(envelope, {
      now,
      hostId: this.options.hostId,
      projectKey: this.options.projectKey,
      sessionKey:
        isRecord(envelope) && typeof envelope.session_key === 'string'
          ? envelope.session_key
          : null,
      key: this.options.commandKey,
      commandAuthority: this.dispatchableAuthority(),
      reservations: this.ledgerReservations(now),
    })
    if (!verified.ok) return verified
    // verifyCommandEnvelope only succeeds for a validated envelope; re-narrow without a cast.
    if (!isRecord(envelope) || !isRecord(envelope.payload))
      return { ok: false, reason: 'INVALID_ENVELOPE' }
    const commandId = String(envelope.command_id)

    let launch: Launch | null = null
    const result = await this.withLock(commandId, async (): Promise<ReceiveResult> => {
      const record = await this.options.store.get(commandId)
      if (record === null) return { ok: false, reason: 'DUPLICATE_OF_OTHER_COMMAND' }
      if (verified.disposition === 'execute') {
        launch = this.prepareLaunch(record, envelope)
        return { ok: true, disposition: 'dispatched', record }
      }
      if (record.terminalOutcome !== null)
        return { ok: true, disposition: 'already_terminal', record }
      if (this.running.has(commandId)) return { ok: true, disposition: 'duplicate', record }
      // A redelivered, unfinished command with no live run in this process: that run was lost
      // (restart). Close the lost attempt as a retryable failure so its late reports go stale, then
      // resume under the ordinary retry policy.
      const resumed = await this.resume(record, envelope)
      launch = resumed.launch
      return resumed.result
    })
    if (launch !== null) await this.launch(launch)
    return result
  }

  /** The single entry for Claude Code and Codex adapter results. */
  async report(report: AdapterResultReport): Promise<ReportResult> {
    let launch: Launch | null = null
    const result = await this.withLock(report.commandId, async () => {
      const applied = await this.applyReport(report)
      launch = applied.launch
      return applied.result
    })
    if (launch !== null) await this.launch(launch)
    return result
  }

  /** Records a terminal `CANCELLED`; late results are then refused by the ledger. */
  async cancel(commandId: string, reason: string): Promise<ControlResult> {
    return this.withLock(commandId, async (): Promise<ControlResult> => {
      const record = await this.options.store.get(commandId)
      if (record === null) return { ok: false, reason: 'COMMAND_NOT_FOUND' }
      if (record.terminalOutcome !== null) return { ok: false, reason: 'ALREADY_TERMINAL' }
      const result = await this.ingest(record, {
        status: 'failed',
        code: CANCELLED_FAILURE_CODE,
        message: reason,
        retryable: false,
      })
      if (!result.ok) return { ok: false, reason: result.reason, detail: result.stateError }
      return { ok: true, record: result.record }
    })
  }

  /** Records a waiver only when the trusted waiver authority authorises it. */
  async waive(input: {
    readonly commandId: string
    readonly actor: string
    readonly reason: string
  }): Promise<ControlResult> {
    return this.withLock(input.commandId, async (): Promise<ControlResult> => {
      const record = await this.options.store.get(input.commandId)
      if (record === null) return { ok: false, reason: 'COMMAND_NOT_FOUND' }
      const decision: WaiverAuthorityDecision = this.options.waiverAuthority
        ? await this.options.waiverAuthority.authoriseWaiver({
            commandId: input.commandId,
            hostId: record.hostId,
            actor: input.actor,
            reason: input.reason,
            record,
          })
        : { outcome: 'refused', reason: 'no waiver authority is configured' }
      if (decision.outcome !== 'authorised')
        return { ok: false, reason: 'WAIVER_UNAUTHORIZED', detail: decision.reason }
      try {
        const waived = await this.ledger.waive(input.commandId, {
          actor: input.actor,
          reason: input.reason,
        })
        this.settle(input.commandId)
        return { ok: true, record: waived }
      } catch (error) {
        if (error instanceof CommandResultError)
          return { ok: false, reason: 'STATE_CONFLICT', detail: error.code }
        throw error
      }
    })
  }

  private async applyReport(
    report: AdapterResultReport
  ): Promise<{ readonly result: ReportResult; readonly launch: Launch | null }> {
    const current = await this.options.store.get(report.commandId)
    if (current !== null && report.attempt !== current.deliveryAttempts)
      return {
        result: { ok: false, reason: 'STALE_ATTEMPT', currentAttempt: current.deliveryAttempts },
        launch: null,
      }
    const result = await this.ingestBody(
      this.resultBody(report, current?.deliveredAtMs ?? this.options.clock.now())
    )
    if (
      result.ok &&
      result.disposition === 'failure_recorded' &&
      result.record.terminalOutcome === null
    ) {
      const next = await this.retryOrExhaust(result.record)
      return { result: next.result ?? result, launch: next.launch }
    }
    return { result, launch: null }
  }

  /** The handler's retry policy: a non-terminal failure is retried until `maxAttempts`. */
  private async retryOrExhaust(failed: CommandResultRecord): Promise<{
    readonly result: CommandResultIngressResult | null
    readonly launch: Launch | null
  }> {
    this.running.delete(failed.commandId)
    if (failed.deliveryAttempts >= this.maxAttempts) {
      const exhausted = await this.ingest(failed, {
        status: 'failed',
        code: RETRY_EXHAUSTED_FAILURE_CODE,
        message: `Command failed ${String(failed.deliveryAttempts)} attempt(s).`,
        retryable: false,
      })
      return { result: exhausted, launch: null }
    }
    const retried = await this.ledger.retry(failed.commandId)
    const envelope = this.envelopes.get(failed.commandId)
    // Without the envelope (a new process), the next redelivery resumes the command.
    return { result: null, launch: envelope ? this.prepareLaunch(retried, envelope) : null }
  }

  private async resume(
    record: CommandResultRecord,
    envelope: ContractRecord
  ): Promise<{ readonly result: ReceiveResult; readonly launch: Launch | null }> {
    this.envelopes.set(record.commandId, envelope)
    let failed = record
    if (record.applicationState !== 'failed') {
      const closed = await this.ingest(record, {
        status: 'failed',
        code: BRIDGE_RESTARTED_FAILURE_CODE,
        message: 'The bridge restarted before this attempt reported a terminal result.',
        retryable: true,
      })
      if (!closed.ok) return { result: { ok: false, reason: 'STATE_CONFLICT' }, launch: null }
      failed = closed.record
    }
    const next = await this.retryOrExhaust(failed)
    if (next.launch === null) {
      const settled = next.result
      if (settled === null || !settled.ok)
        return { result: { ok: false, reason: 'STATE_CONFLICT' }, launch: null }
      return {
        result: { ok: true, disposition: 'already_terminal', record: settled.record },
        launch: null,
      }
    }
    return {
      result: { ok: true, disposition: 'resumed', record: next.launch.record },
      launch: next.launch,
    }
  }

  private prepareLaunch(record: CommandResultRecord, envelope: ContractRecord): Launch {
    const payload = envelope.payload
    const adapter = isRecord(payload) ? this.adapters.get(payload.engine as EngineKind) : undefined
    // dispatchableAuthority refused every envelope without an adapter before delivery.
    if (adapter === undefined) throw new TypeError('Dispatchable command has no adapter.')
    const controller = new AbortController()
    this.envelopes.set(record.commandId, envelope)
    this.running.set(record.commandId, controller)
    return { record, envelope, adapter, controller }
  }

  /** Hands the command to its adapter outside the lock, so an adapter may report at once. */
  private async launch(launch: Launch): Promise<void> {
    const { record, envelope, adapter, controller } = launch
    const payload = envelope.payload as ContractRecord
    try {
      await adapter.dispatch(
        Object.freeze({
          commandId: record.commandId,
          idempotencyKey: record.idempotencyKey,
          payloadSha256: record.payloadSha256,
          attempt: record.deliveryAttempts,
          engine: adapter.engine,
          commandType: String(envelope.command_type),
          sessionKey: typeof envelope.session_key === 'string' ? envelope.session_key : null,
          payload,
        }),
        controller.signal
      )
    } catch {
      if (controller.signal.aborted) return
      await this.report({
        commandId: record.commandId,
        idempotencyKey: record.idempotencyKey,
        payloadSha256: record.payloadSha256,
        attempt: record.deliveryAttempts,
        outcome: {
          status: 'failed',
          code: ADAPTER_DISPATCH_FAILURE_CODE,
          message: 'The engine adapter refused the dispatch.',
          retryable: true,
        },
      })
    }
  }

  private settle(commandId: string): void {
    this.running.get(commandId)?.abort()
    this.running.delete(commandId)
    this.envelopes.delete(commandId)
  }

  private async ingest(
    record: CommandResultRecord,
    outcome: AdapterOutcome
  ): Promise<CommandResultIngressResult> {
    return this.ingestBody(
      this.resultBody(
        {
          commandId: record.commandId,
          idempotencyKey: record.idempotencyKey,
          payloadSha256: record.payloadSha256,
          attempt: record.deliveryAttempts,
          outcome,
        },
        record.deliveredAtMs
      )
    )
  }

  /** Signs, authenticates, records and — only when recorded — queues one result upstream. */
  private async ingestBody(body: ContractRecord): Promise<CommandResultIngressResult> {
    const now = this.options.clock.now()
    const authBody: ContractRecord = {
      protocol_version: 1,
      host_id: this.options.hostId,
      method: 'POST',
      path: COMMAND_RESULT_PATH,
      timestamp_unix_ms: now,
      nonce: this.nonce(),
      body_sha256: sha256CanonicalBridgeJson(body),
      signature_algorithm: 'ed25519',
      key_id: this.options.hostSigner.keyId,
    }
    const message = {
      ...body,
      auth: {
        ...authBody,
        signature: await this.options.hostSigner.sign(buildHostSigningPayload(authBody)),
      },
    }
    const result = await handleCommandResult(message, {
      now,
      maximumClockSkewMs: REPLAY_WINDOW_MS,
      key: {
        keyId: this.options.hostSigner.keyId,
        publicKeyBase64: this.options.hostSigner.publicKeyBase64,
      },
      replay: this.replay,
      store: this.options.store,
    })
    if (!result.ok || result.disposition === 'duplicate') return result
    if (result.record.terminalOutcome !== null) this.settle(result.record.commandId)
    const sha = sha256CanonicalBridgeJson(body)
    // A terminal result is spooled under an identity derived from the command alone, so a restart
    // can ask the spool whether the terminal result of a command was ever queued
    // (`reconcileTerminalResults`) and close the window between the ledger commit above and this
    // enqueue. Non-terminal results stay content-addressed: a command may report several.
    const spoolId =
      result.record.terminalOutcome !== null
        ? terminalResultSpoolId(result.record.commandId)
        : `command-result:${sha}`
    await this.options.upstream.enqueue({
      id: spoolId,
      idempotencyKey: spoolId,
      payloadSha256: sha,
      payload: body,
      state: 'pending',
      attempts: 0,
      availableAt: now,
      leaseId: null,
      leaseExpiresAt: null,
      fencingToken: 0,
      failureCode: null,
    })
    return result
  }

  private resultBody(report: AdapterResultReport, deliveredAtMs: number): ContractRecord {
    const updatedAt = iso(Math.max(this.options.clock.now(), deliveredAtMs))
    const base: ContractRecord = {
      message_type: 'command_result',
      host_id: this.options.hostId,
      command_id: report.commandId,
      command_payload_sha256: report.payloadSha256,
      idempotency_key: report.idempotencyKey,
      received_at: iso(deliveredAtMs),
      updated_at: updatedAt,
    }
    const outcome = report.outcome
    if (outcome.status === 'accepted') return { ...base, status: 'accepted', progress: null }
    if (outcome.status === 'succeeded')
      return {
        ...base,
        status: 'succeeded',
        result: outcome.result,
        result_sha256: sha256CanonicalBridgeJson(outcome.result),
        completed_at: updatedAt,
      }
    return {
      ...base,
      status: 'failed',
      error: { code: outcome.code, message: outcome.message, retryable: outcome.retryable },
      completed_at: updatedAt,
    }
  }

  /** Refuses command types and engines this bridge cannot dispatch, then delegates authority. */
  private dispatchableAuthority(): CommandAuthorityPort {
    return {
      authorise: (input) => {
        if (!DISPATCHABLE_COMMAND_TYPES.has(input.commandType))
          return { outcome: 'refused', reason: 'command type is not dispatchable by this bridge' }
        if (!isRecord(input.payload) || !this.adapters.has(input.payload.engine as EngineKind))
          return { outcome: 'refused', reason: 'no adapter is registered for this engine' }
        return this.options.commandAuthority.authorise(input)
      },
    }
  }

  /** Delivery is the ledger's durable admission; it is also the envelope reservation. */
  private ledgerReservations(now: number): CommandReservationPort {
    return {
      reserveAtomically: async (input) => {
        const admission = await this.ledger.deliver({
          commandId: input.commandId,
          idempotencyKey: input.idempotencyKey,
          payloadSha256: input.payloadSha256,
          hostId: input.hostId,
          deliveredAtMs: now,
        })
        if (admission === 'created') return 'accepted'
        return admission === 'duplicate' ? 'duplicate' : 'conflict'
      },
    }
  }

  private async withLock<T>(commandId: string, work: () => Promise<T>): Promise<T> {
    const previous = this.locks.get(commandId) ?? Promise.resolve()
    const next = previous.catch(() => undefined).then(work)
    this.locks.set(commandId, next)
    try {
      return await next
    } finally {
      if (this.locks.get(commandId) === next) this.locks.delete(commandId)
    }
  }
}
