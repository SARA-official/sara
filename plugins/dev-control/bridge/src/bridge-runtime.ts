import { randomBytes } from 'node:crypto'

import {
  terminalResultSpoolId,
  type AdapterResultReport,
  type DispatchedCommand,
  type EngineAdapterPort,
  type HostResultSigner,
  type ReceiveResult,
  type ReportResult,
} from './command-dispatcher.js'
import type { CommandResultRecord, TerminalCommandResultSource } from './command-results.js'
import {
  buildHostSigningPayload,
  sha256CanonicalBridgeJson,
  type ContractRecord,
} from './protocol-contract-adapter.js'
import type { DurableSpool, SequencedSpoolRecord } from './spool.js'
import { DurableSpoolStorageError, retryDelayMilliseconds } from './sqlite-spool.js'
import type { Clock, EngineKind } from './types.js'

// Re-exported for compatibility: every current caller (main.ts, the sqlite round trip, and the
// Core-side round-trip test) imports the bridge's command authority from this module, not from
// `./command-catalogue.js`, where the closed catalogue that now decides it is defined.
export { probeOnlyCommandAuthority } from './command-catalogue.js'

/**
 * The bridge's network loop: poll Core for signed commands, hand them to the dispatcher, and drain
 * the durable spool of results back to Core.
 *
 * The poll is the protocol's own host-signed heartbeat (`/bridge/v1/heartbeat`), answered with the
 * host's pending command envelopes; no request type outside `@sara/plugin-contracts` is invented
 * for it. Every outbound request is signed at send time with a fresh nonce, so a retried result is a
 * new request to Core's replay guard and the same result to Core's command record.
 *
 * Spool records are acknowledged only on a 2xx answer. A refusal that cannot change on retry
 * (malformed, forbidden, unknown command, conflicting result) moves the record to the dead letter
 * with the refusal code; everything else — Core down, 5xx, an unenrolled host that an operator may
 * still enroll — is retried with the spool's deterministic backoff. A spool storage error stops the
 * loop: the spool's own contract is that the caller reopens and reconciles rather than retrying.
 */

export const HEARTBEAT_PATH = '/bridge/v1/heartbeat'
export const RESULT_PATH = '/bridge/v1/commands/result'
export const BRIDGE_VERSION = '0.1.0'
export const ADAPTER_UNAVAILABLE_FAILURE_CODE = 'ADAPTER_UNAVAILABLE'
export const RECOVERED_RESULT_MESSAGE =
  'Recovered from the bridge ledger after a restart; the original result detail was not retained.'

const PERMANENT_REFUSAL_STATUSES = new Set([400, 403, 404, 409, 413, 422])
const MAXIMUM_COMMANDS_PER_POLL = 10

export interface HostTransportResponse {
  readonly status: number
  readonly body: unknown
}

/** One POST of a signed host message to Core. The production transport is `fetchHostTransport`. */
export interface HostTransport {
  post(path: string, message: ContractRecord): Promise<HostTransportResponse>
}

export const fetchHostTransport = (
  coreUrl: string,
  options: { readonly timeoutMs?: number; readonly fetch?: typeof fetch } = {}
): HostTransport => {
  const fetchImplementation = options.fetch ?? fetch
  const timeoutMs = options.timeoutMs ?? 10_000
  return {
    async post(path, message) {
      const response = await fetchImplementation(new URL(path, coreUrl), {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(message),
        redirect: 'error',
        signal: AbortSignal.timeout(timeoutMs),
      })
      const text = await response.text()
      let body: unknown = null
      try {
        body = text.length > 0 ? JSON.parse(text) : null
      } catch {
        body = null
      }
      return { status: response.status, body }
    },
  }
}

/** Wraps a body in a freshly signed host `auth` block for `path`. */
export const signHostRequest = async (
  body: ContractRecord,
  input: {
    readonly hostId: string
    readonly path: string
    readonly signer: HostResultSigner
    readonly now: number
    readonly nonce: string
  }
): Promise<ContractRecord> => {
  const auth: ContractRecord = {
    protocol_version: 1,
    host_id: input.hostId,
    method: 'POST',
    path: input.path,
    timestamp_unix_ms: input.now,
    nonce: input.nonce,
    body_sha256: sha256CanonicalBridgeJson(body),
    signature_algorithm: 'ed25519',
    key_id: input.signer.keyId,
  }
  return {
    ...body,
    auth: { ...auth, signature: await input.signer.sign(buildHostSigningPayload(auth)) },
  }
}

/**
 * An engine adapter that grants nothing. Engine execution stays unavailable until the containment
 * authority in `adapters/FOUNDATION.md` exists, so every dispatch reports the deterministic terminal
 * failure `ADAPTER_UNAVAILABLE` and spawns nothing.
 */
export class FailClosedEngineAdapter implements EngineAdapterPort {
  constructor(
    readonly engine: EngineKind,
    private readonly report: (report: AdapterResultReport) => Promise<ReportResult>
  ) {}

  async dispatch(command: DispatchedCommand): Promise<void> {
    await this.report({
      commandId: command.commandId,
      idempotencyKey: command.idempotencyKey,
      payloadSha256: command.payloadSha256,
      attempt: command.attempt,
      outcome: {
        status: 'failed',
        code: ADAPTER_UNAVAILABLE_FAILURE_CODE,
        message: `The ${command.engine} adapter is fail-closed on this host: no containment authority is configured, so nothing was executed.`,
        retryable: false,
      },
    })
  }
}

const iso = (ms: number): string => new Date(ms).toISOString()

/**
 * Rebuilds the result message for a terminal ledger record. Only the ledger's facts survive a
 * crash, so the error message and any success detail are replaced by an explicit recovery marker.
 * A waiver has no protocol result message and is not reconstructed.
 */
export const recoveredTerminalResultBody = (record: CommandResultRecord): ContractRecord | null => {
  const receivedAt = record.deliveredAtMs
  const updatedAt = Math.max(receivedAt, record.acknowledgedAtMs ?? receivedAt)
  const base: ContractRecord = {
    message_type: 'command_result',
    host_id: record.hostId,
    command_id: record.commandId,
    command_payload_sha256: record.payloadSha256,
    idempotency_key: record.idempotencyKey,
    received_at: iso(receivedAt),
    updated_at: iso(updatedAt),
  }
  if (record.terminalOutcome === 'failed')
    return {
      ...base,
      status: 'failed',
      error: {
        code: record.failureCode ?? 'UNKNOWN_FAILURE',
        message: RECOVERED_RESULT_MESSAGE,
        retryable: false,
      },
      completed_at: iso(updatedAt),
    }
  if (record.terminalOutcome === 'applied') {
    const result = { recovered_from_ledger: true }
    return {
      ...base,
      status: 'succeeded',
      result,
      result_sha256: sha256CanonicalBridgeJson(result),
      completed_at: iso(Math.max(updatedAt, record.appliedAtMs ?? updatedAt)),
    }
  }
  return null
}

/**
 * Closes the crash window between the dispatcher's ledger commit and its spool enqueue: every
 * terminal ledger record whose terminal spool identity is absent is enqueued from the ledger.
 * Idempotent — a second run finds every identity present — and Core treats a resent terminal
 * result with the same status and failure code as a duplicate.
 */
export const reconcileTerminalResults = async (input: {
  readonly ledger: TerminalCommandResultSource
  readonly spool: Pick<DurableSpool<ContractRecord>, 'enqueue' | 'reconcile'>
  readonly clock: Clock
  readonly limit?: number
}): Promise<{ readonly examined: number; readonly enqueued: readonly string[] }> => {
  const records = await input.ledger.listTerminal(input.limit ?? 1_000)
  const enqueued: string[] = []
  for (const record of records) {
    const id = terminalResultSpoolId(record.commandId)
    if ((await input.spool.reconcile(id)) !== null) continue
    const body = recoveredTerminalResultBody(record)
    if (body === null) continue
    const sha = sha256CanonicalBridgeJson(body)
    const outcome = await input.spool.enqueue({
      id,
      idempotencyKey: id,
      payloadSha256: sha,
      payload: body,
      state: 'pending',
      attempts: 0,
      availableAt: input.clock.now(),
      leaseId: null,
      leaseExpiresAt: null,
      fencingToken: 0,
      failureCode: null,
    })
    if (outcome === 'created') enqueued.push(record.commandId)
  }
  return { examined: records.length, enqueued }
}

export interface BridgeRuntimeOptions {
  readonly hostId: string
  readonly clock: Clock
  readonly signer: HostResultSigner
  readonly transport: HostTransport
  readonly dispatcher: { receive(envelope: unknown): Promise<ReceiveResult> }
  readonly spool: Pick<DurableSpool<ContractRecord>, 'claim' | 'transition' | 'depth'>
  readonly buildSha256: string
  readonly pollIntervalMs?: number
  readonly drainBatch?: number
  readonly leaseMs?: number
  readonly nonce?: () => string
  readonly log?: (event: string, detail: Readonly<Record<string, unknown>>) => void
}

export interface PollReport {
  readonly status: number | null
  readonly received: readonly { readonly commandId: string; readonly outcome: string }[]
}

export interface DrainReport {
  readonly acknowledged: number
  readonly retried: number
  readonly deadLettered: number
}

const boundedCode = (value: string): string => value.slice(0, 200)

const refusalCode = (body: unknown): string =>
  body !== null && typeof body === 'object' && typeof (body as { code?: unknown }).code === 'string'
    ? String((body as { code: string }).code)
    : 'UNKNOWN'

export class BridgeRuntime {
  private readonly startedAt: number
  private readonly nonce: () => string
  private readonly log: NonNullable<BridgeRuntimeOptions['log']>
  private lastError: string | null = null
  private timer: NodeJS.Timeout | null = null
  private current: Promise<void> | null = null
  private stopped = true

  constructor(private readonly options: BridgeRuntimeOptions) {
    this.startedAt = options.clock.now()
    this.nonce = options.nonce ?? (() => randomBytes(16).toString('hex'))
    this.log = options.log ?? (() => undefined)
  }

  /** One signed heartbeat; every returned envelope goes through the dispatcher's verification. */
  async pollOnce(): Promise<PollReport> {
    const now = this.options.clock.now()
    const spoolDepth = await this.options.spool.depth(['pending', 'in_flight'])
    const heartbeat: ContractRecord = {
      message_type: 'heartbeat',
      host_id: this.options.hostId,
      sent_at: iso(now),
      status: this.lastError === null ? 'ready' : 'degraded',
      bridge_version: BRIDGE_VERSION,
      build_sha256: this.options.buildSha256,
      uptime_seconds: Math.max(0, Math.floor((now - this.startedAt) / 1000)),
      active_projects: 1,
      active_sessions: 0,
      spool_depth: Math.min(spoolDepth, 1_000_000),
      last_inventory_at: null,
      clock_offset_ms: 0,
      error_summary: this.lastError === null ? null : this.lastError.slice(0, 1000),
    }
    let response: HostTransportResponse
    try {
      response = await this.options.transport.post(
        HEARTBEAT_PATH,
        await signHostRequest(heartbeat, {
          hostId: this.options.hostId,
          path: HEARTBEAT_PATH,
          signer: this.options.signer,
          now,
          nonce: this.nonce(),
        })
      )
    } catch (error) {
      this.lastError = `heartbeat transport failed: ${error instanceof Error ? error.name : 'error'}`
      this.log('heartbeat.transport_failed', { error: this.lastError })
      return { status: null, received: [] }
    }
    if (response.status !== 200) {
      this.lastError = `heartbeat refused: ${String(response.status)} ${refusalCode(response.body)}`
      this.log('heartbeat.refused', { status: response.status, code: refusalCode(response.body) })
      return { status: response.status, received: [] }
    }
    this.lastError = null
    const body = response.body
    const commands =
      body !== null &&
      typeof body === 'object' &&
      Array.isArray((body as { commands?: unknown }).commands)
        ? ((body as { commands: unknown[] }).commands.slice(
            0,
            MAXIMUM_COMMANDS_PER_POLL
          ) as unknown[])
        : []
    const received: { commandId: string; outcome: string }[] = []
    for (const envelope of commands) {
      const commandId =
        envelope !== null && typeof envelope === 'object'
          ? String((envelope as { command_id?: unknown }).command_id)
          : 'unknown'
      const outcome = await this.options.dispatcher.receive(envelope)
      const label = outcome.ok ? outcome.disposition : `refused:${outcome.reason}`
      received.push({ commandId, outcome: label })
      this.log('command.received', { command_id: commandId, outcome: label })
    }
    return { status: response.status, received }
  }

  /** Sends one claimed batch of spooled results; each record is acknowledged, retried or dead. */
  async drainOnce(): Promise<DrainReport> {
    const now = this.options.clock.now()
    const leaseId = `drain:${this.nonce()}`
    const claimed = await this.options.spool.claim({
      now,
      limit: this.options.drainBatch ?? 20,
      leaseId,
      leaseExpiresAt: now + (this.options.leaseMs ?? 60_000),
    })
    let acknowledged = 0
    let retried = 0
    let deadLettered = 0
    for (const record of claimed) {
      const outcome = await this.send(record)
      const at = this.options.clock.now()
      if (outcome.kind === 'acknowledge') {
        await this.options.spool.transition(record.id, {
          type: 'acknowledge',
          now: at,
          leaseId,
          fencingToken: record.fencingToken,
        })
        acknowledged += 1
      } else if (outcome.kind === 'dead_letter') {
        await this.options.spool.transition(record.id, {
          type: 'dead_letter',
          now: at,
          leaseId,
          fencingToken: record.fencingToken,
          failureCode: boundedCode(outcome.code),
        })
        deadLettered += 1
        this.log('result.dead_lettered', { spool_id: record.id, code: outcome.code })
      } else {
        await this.options.spool.transition(record.id, {
          type: 'retry',
          now: at,
          leaseId,
          fencingToken: record.fencingToken,
          availableAt: at + retryDelayMilliseconds(Math.max(1, record.attempts)),
          failureCode: boundedCode(outcome.code),
        })
        retried += 1
        this.log('result.retry_scheduled', { spool_id: record.id, code: outcome.code })
      }
    }
    return { acknowledged, retried, deadLettered }
  }

  async tick(): Promise<{ readonly poll: PollReport; readonly drain: DrainReport }> {
    const poll = await this.pollOnce()
    const drain = await this.drainOnce()
    return { poll, drain }
  }

  /** Runs `tick` every `pollIntervalMs` until `stop`; a spool storage error stops the loop. */
  start(onFatal: (error: unknown) => void): void {
    if (!this.stopped) return
    this.stopped = false
    const interval = this.options.pollIntervalMs ?? 5_000
    const run = (): void => {
      this.current = this.tick()
        .then(() => undefined)
        .catch((error: unknown) => {
          if (error instanceof DurableSpoolStorageError) {
            this.stopped = true
            onFatal(error)
            return
          }
          this.lastError = `tick failed: ${error instanceof Error ? error.name : 'error'}`
          this.log('tick.failed', { error: this.lastError })
        })
        .finally(() => {
          this.current = null
          if (!this.stopped) this.timer = setTimeout(run, interval)
        })
    }
    run()
  }

  /** Stops scheduling and waits for the tick in flight, so no spool write is cut in half. */
  async stop(): Promise<void> {
    this.stopped = true
    if (this.timer !== null) clearTimeout(this.timer)
    this.timer = null
    if (this.current !== null) await this.current
  }

  private async send(
    record: SequencedSpoolRecord<ContractRecord>
  ): Promise<
    | { readonly kind: 'acknowledge' }
    | { readonly kind: 'retry'; readonly code: string }
    | { readonly kind: 'dead_letter'; readonly code: string }
  > {
    let response: HostTransportResponse
    try {
      response = await this.options.transport.post(
        RESULT_PATH,
        await signHostRequest(record.payload, {
          hostId: this.options.hostId,
          path: RESULT_PATH,
          signer: this.options.signer,
          now: this.options.clock.now(),
          nonce: this.nonce(),
        })
      )
    } catch (error) {
      return {
        kind: 'retry',
        code: `TRANSPORT_${error instanceof Error ? error.name : 'ERROR'}`.toUpperCase(),
      }
    }
    if (response.status >= 200 && response.status < 300) return { kind: 'acknowledge' }
    const code = `CORE_${String(response.status)}_${refusalCode(response.body)}`
    return PERMANENT_REFUSAL_STATUSES.has(response.status)
      ? { kind: 'dead_letter', code }
      : { kind: 'retry', code }
  }
}
