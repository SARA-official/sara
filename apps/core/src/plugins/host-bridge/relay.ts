import { createPublicKey, randomUUID, sign, verify, type KeyObject } from 'node:crypto'

import {
  distributionCoverage,
  nextAttemptAtMs,
  validateWaiver,
  type ApplyReport,
  type DeliveryReceipt,
  type Distribution,
  type HostDistributionState,
  type Waiver,
  HostCommandEnvelopeSchema,
  HostCommandResultSchema,
  HostHeartbeatSchema,
  canonicalizeJson,
  sha256CanonicalJson,
  validateHostAuthenticatedMessageIntegrity,
  type HostCommandEnvelope,
  type JsonValue,
} from '@sara/plugin-contracts'
import type { z } from 'zod'

/**
 * The Core half of the plugin host bridge round trip, and nothing more.
 *
 * Core issues a signed `adapter.probe` command for one enrolled host, hands it to that host when the
 * host polls with a signed heartbeat, and records the signed `command_result` the host reports back.
 * Every inbound host message is checked in this order: exact contract shape, clock window and body
 * digest (`validateHostAuthenticatedMessageIntegrity`), enrolled host and key, Ed25519 signature,
 * then the nonce reservation. The nonce is reserved only after the signature verifies, so an
 * unsigned request cannot fill the replay guard.
 *
 * **Nothing here is durable.** Commands, results, heartbeats and nonces live in this process and are
 * bounded; a Core restart forgets all of them, and a second Core instance would see none of them.
 * That is acceptable only on the development deployment this is gated to — the route decides that,
 * not this module — and it is why no command type other than the read-only `adapter.probe` can be
 * issued through it. The durable command store is schema work that belongs to the migration owner.
 *
 * **Delivered is not applied (DEV-602).** Handing a command to a host in a heartbeat answer is a
 * delivery and nothing more. A command counts as applied only when the host reports a terminal
 * `succeeded`; every roll-up (`readiness` on each view) is computed by the shared
 * `distributionCoverage` from `@sara/plugin-contracts`, so this module cannot promote one fact to
 * the other. Redelivery is bounded and deterministic: a command is handed out at most
 * `maximumDeliveries` times, the next delivery is due at `nextAttemptAtMs` (exponential, no jitter),
 * and a command every delivery of which went unacknowledged closes as `unacknowledged` — a failure,
 * never a success. An operator may `cancel` an open command or `waive` it; both require an
 * authenticated actor and a reason, a waiver additionally passes `validateWaiver`, and a waiver is
 * counted apart from an apply. Once a command is closed by Core (cancelled, waived, unacknowledged),
 * a later host result is refused rather than recorded over the decision, and counted as a stale
 * result on the view. Every transition is one synchronous step on the single event loop, so a
 * reader never observes half of one.
 */

const SPKI_ED25519_PREFIX = Buffer.from('302a300506032b6570032100', 'hex')
const MAXIMUM_COMMAND_LIFETIME_MS = 5 * 60_000
const DEFAULT_MAXIMUM_CLOCK_SKEW_MS = 5 * 60_000
const DEFAULT_MAXIMUM_DELIVERIES = 5
const DEFAULT_REDELIVERY_BACKOFF_MS = 2_000

/**
 * What each command type demands before it counts as done. Only the read-only probe exists; it
 * requires the host's acknowledgement (a terminal result) and may be waived by an operator.
 */
const COMMAND_POLICY: Readonly<
  Record<string, { readonly requiresAck: boolean; readonly waivable: boolean }>
> = {
  'adapter.probe': { requiresAck: true, waivable: true },
}

export const PROBE_ENGINES = ['claude_code', 'codex'] as const
export type ProbeEngine = (typeof PROBE_ENGINES)[number]

export interface EnrolledBridgeHost {
  readonly hostId: string
  readonly projectKey: string
  readonly keyId: string
  readonly publicKeyBase64: string
}

export interface CommandSigningKey {
  readonly keyId: string
  readonly privateKey: KeyObject
}

export interface HostBridgeRelayOptions {
  readonly hosts: readonly EnrolledBridgeHost[]
  readonly commandKey: CommandSigningKey
  readonly now?: () => number
  readonly maximumCommands?: number
  readonly maximumReplayEntries?: number
  readonly maximumCommandsPerPoll?: number
  readonly commandLifetimeMs?: number
  readonly maximumClockSkewMs?: number
  /** Deliveries of one command before an unacknowledged command closes as failed. */
  readonly maximumDeliveries?: number
  /** Base of the deterministic exponential redelivery backoff. */
  readonly redeliveryBackoffMs?: number
}

export type HostRequestRefusalCode =
  | 'INVALID_MESSAGE'
  | 'UNKNOWN_HOST'
  | 'INVALID_SIGNATURE'
  | 'REPLAY'
  | 'REPLAY_CAPACITY'

export type ResultRefusalCode =
  | HostRequestRefusalCode
  | 'COMMAND_NOT_FOUND'
  | 'HOST_MISMATCH'
  | 'IDEMPOTENCY_MISMATCH'
  | 'PAYLOAD_MISMATCH'
  | 'RESULT_CONFLICT'
  | 'COMMAND_CANCELLED'
  | 'COMMAND_WAIVED'
  | 'COMMAND_UNACKNOWLEDGED'

export type ControlRefusalCode =
  | 'COMMAND_NOT_FOUND'
  | 'ACTOR_REQUIRED'
  | 'REASON_REQUIRED'
  | 'ALREADY_TERMINAL'
  | 'ALREADY_CLOSED'
  | 'NOT_WAIVABLE'
  | 'ALREADY_APPLIED'

export interface Refusal<TCode extends string> {
  readonly ok: false
  readonly status: number
  readonly code: TCode
}

type CommandResultMessage = z.infer<typeof HostCommandResultSchema>

interface RecordedResult {
  readonly status: CommandResultMessage['status']
  readonly terminal: boolean
  readonly receivedAt: string
  readonly updatedAt: string
  readonly completedAt: string | null
  readonly result: JsonValue | null
  readonly resultSha256: string | null
  readonly error: {
    readonly code: string
    readonly message: string
    readonly retryable: boolean
  } | null
  readonly recordedAtMs: number
}

/** A decision Core took about a command; it closes the command to further host results. */
interface Closure {
  readonly kind: 'cancelled' | 'waived'
  readonly actor: string
  readonly reason: string
  readonly atMs: number
}

interface CommandEntry {
  readonly envelope: HostCommandEnvelope
  readonly distribution: Distribution
  readonly issuedBy: string | null
  readonly issuedAtMs: number
  readonly expiresAtMs: number
  /** One timestamp per delivery; bounded by `maximumDeliveries`. */
  readonly deliveries: number[]
  results: RecordedResult[]
  closure: Closure | null
  staleResults: number
}

interface HeartbeatEntry {
  readonly receivedAtMs: number
  readonly status: string
  readonly bridgeVersion: string
  readonly spoolDepth: number
  readonly errorSummary: string | null
}

export type CommandState =
  | 'issued'
  | 'delivered'
  | 'accepted'
  | 'running'
  | 'succeeded'
  | 'failed'
  | 'failed_retrying'
  | 'rejected'
  | 'expired'
  | 'expired_without_result'
  | 'unacknowledged'
  | 'cancelled'
  | 'waived'

/** The DEV-602 roll-up of one command, computed by the shared `distributionCoverage`. */
export interface CommandReadiness {
  readonly host_state: HostDistributionState
  readonly requires_ack: boolean
  readonly acknowledged: boolean
  readonly delivered: boolean
  readonly applied: boolean
  readonly waived: boolean
  readonly failed: boolean
  /** True only when the host applied the command or an operator waived it. */
  readonly complete: boolean
  readonly next_delivery_at: string | null
}

export interface CommandView {
  readonly command_id: string
  readonly command_type: string
  readonly host_id: string
  readonly project_key: string
  readonly payload: JsonValue
  readonly issued_by: string | null
  readonly issued_at: string
  readonly expires_at: string
  readonly state: CommandState
  readonly readiness: CommandReadiness
  readonly delivery_count: number
  readonly maximum_deliveries: number
  readonly first_delivered_at: string | null
  readonly last_delivered_at: string | null
  readonly closure: {
    readonly kind: Closure['kind']
    readonly actor: string
    readonly reason: string
    readonly at: string
  } | null
  readonly stale_results_refused: number
  readonly results: readonly {
    readonly status: string
    readonly terminal: boolean
    readonly recorded_at: string
    readonly completed_at: string | null
    readonly result: JsonValue | null
    readonly error: RecordedResult['error']
  }[]
}

export interface HostView {
  readonly host_id: string
  readonly project_key: string
  readonly key_id: string
  readonly last_heartbeat_at: string | null
  readonly last_heartbeat_status: string | null
  readonly bridge_version: string | null
  readonly spool_depth: number | null
  readonly error_summary: string | null
}

const iso = (ms: number): string => new Date(ms).toISOString()

const positiveInteger = (value: number | undefined, fallback: number, label: string): number => {
  const resolved = value ?? fallback
  if (!Number.isSafeInteger(resolved) || resolved < 1) {
    throw new TypeError(`${label} must be a positive integer.`)
  }
  return resolved
}

const ed25519PublicKey = (publicKeyBase64: string): KeyObject => {
  const raw = Buffer.from(publicKeyBase64, 'base64')
  if (raw.length !== 32 || raw.toString('base64') !== publicKeyBase64) {
    throw new TypeError('An enrolled host key must be a canonical base64 Ed25519 public key.')
  }
  return createPublicKey({
    key: Buffer.concat([SPKI_ED25519_PREFIX, raw]),
    format: 'der',
    type: 'spki',
  })
}

const isTerminal = (result: CommandResultMessage): boolean =>
  result.status === 'succeeded' ||
  result.status === 'rejected' ||
  result.status === 'expired' ||
  (result.status === 'failed' && !result.error.retryable)

const sameTerminalResult = (recorded: RecordedResult, incoming: CommandResultMessage): boolean => {
  if (recorded.status !== incoming.status) return false
  if (incoming.status === 'succeeded') return recorded.resultSha256 === incoming.result_sha256
  if ('error' in incoming) return recorded.error?.code === incoming.error.code
  return false
}

/** Bounded, expiring nonce reservation. A full guard refuses rather than forgetting live nonces. */
class BoundedReplayGuard {
  private readonly seen = new Map<string, number>()

  constructor(private readonly maximumEntries: number) {}

  reserve(key: string, expiresAtMs: number, nowMs: number): 'accepted' | 'replay' | 'full' {
    for (const [entry, expiry] of this.seen) if (expiry < nowMs) this.seen.delete(entry)
    if (this.seen.has(key)) return 'replay'
    if (this.seen.size >= this.maximumEntries) return 'full'
    this.seen.set(key, expiresAtMs)
    return 'accepted'
  }
}

export class HostBridgeRelay {
  private readonly hosts: ReadonlyMap<string, EnrolledBridgeHost & { readonly key: KeyObject }>
  private readonly commands = new Map<string, CommandEntry>()
  private readonly heartbeats = new Map<string, HeartbeatEntry>()
  private readonly replay: BoundedReplayGuard
  private readonly now: () => number
  private readonly maximumCommands: number
  private readonly maximumCommandsPerPoll: number
  private readonly commandLifetimeMs: number
  private readonly maximumClockSkewMs: number
  private readonly maximumDeliveries: number
  private readonly redeliveryBackoffMs: number

  constructor(private readonly options: HostBridgeRelayOptions) {
    const hosts = new Map<string, EnrolledBridgeHost & { readonly key: KeyObject }>()
    for (const host of options.hosts) {
      if (hosts.has(host.hostId)) throw new TypeError(`Host ${host.hostId} is enrolled twice.`)
      hosts.set(host.hostId, { ...host, key: ed25519PublicKey(host.publicKeyBase64) })
    }
    if (options.commandKey.privateKey.asymmetricKeyType !== 'ed25519') {
      throw new TypeError('The command signing key must be an Ed25519 private key.')
    }
    this.hosts = hosts
    this.now = options.now ?? Date.now
    this.maximumCommands = positiveInteger(options.maximumCommands, 200, 'maximumCommands')
    this.maximumCommandsPerPoll = positiveInteger(
      options.maximumCommandsPerPoll,
      10,
      'maximumCommandsPerPoll'
    )
    this.commandLifetimeMs = positiveInteger(
      options.commandLifetimeMs,
      MAXIMUM_COMMAND_LIFETIME_MS,
      'commandLifetimeMs'
    )
    if (this.commandLifetimeMs > MAXIMUM_COMMAND_LIFETIME_MS) {
      throw new TypeError('commandLifetimeMs exceeds the protocol maximum of five minutes.')
    }
    this.maximumClockSkewMs = positiveInteger(
      options.maximumClockSkewMs,
      DEFAULT_MAXIMUM_CLOCK_SKEW_MS,
      'maximumClockSkewMs'
    )
    this.maximumDeliveries = positiveInteger(
      options.maximumDeliveries,
      DEFAULT_MAXIMUM_DELIVERIES,
      'maximumDeliveries'
    )
    this.redeliveryBackoffMs = positiveInteger(
      options.redeliveryBackoffMs,
      DEFAULT_REDELIVERY_BACKOFF_MS,
      'redeliveryBackoffMs'
    )
    this.replay = new BoundedReplayGuard(
      positiveInteger(options.maximumReplayEntries, 10_000, 'maximumReplayEntries')
    )
  }

  /** Issues one signed, read-only `adapter.probe` command for an enrolled host. */
  issueProbe(input: {
    readonly engine: ProbeEngine
    readonly hostId?: string
    readonly issuedBy: string | null
  }):
    | { readonly ok: true; readonly command: CommandView }
    | Refusal<'UNKNOWN_HOST' | 'HOST_REQUIRED' | 'CAPACITY'> {
    const host =
      input.hostId !== undefined
        ? this.hosts.get(input.hostId)
        : this.hosts.size === 1
          ? [...this.hosts.values()][0]
          : undefined
    if (host === undefined) {
      return input.hostId === undefined && this.hosts.size > 1
        ? { ok: false, status: 400, code: 'HOST_REQUIRED' }
        : { ok: false, status: 404, code: 'UNKNOWN_HOST' }
    }
    const now = this.now()
    if (!this.makeRoom(now)) return { ok: false, status: 503, code: 'CAPACITY' }

    const commandId = randomUUID()
    const payload = { engine: input.engine }
    const unsigned = {
      message_type: 'command' as const,
      schema_version: 1 as const,
      command_id: commandId,
      issued_at: iso(now),
      expires_at: iso(now + this.commandLifetimeMs),
      host_id: host.hostId,
      project_key: host.projectKey,
      // The signed authority is a claim the bridge maps onto its own local policy; a probe is
      // read-only, so it is issued at the lowest authority the contract names.
      authority: 'operator' as const,
      idempotency_key: `adapter.probe:${commandId}`,
      payload_sha256: sha256CanonicalJson(payload),
      signature_algorithm: 'ed25519' as const,
      key_id: this.options.commandKey.keyId,
      command_type: 'adapter.probe' as const,
      session_key: null,
      payload,
    }
    const envelope = HostCommandEnvelopeSchema.parse({
      ...unsigned,
      signed_body_sha256: sha256CanonicalJson(unsigned),
      signature: sign(
        null,
        Buffer.from(canonicalizeJson(unsigned), 'utf8'),
        this.options.commandKey.privateKey
      ).toString('base64'),
    })
    const policy = COMMAND_POLICY[envelope.command_type] ?? { requiresAck: true, waivable: false }
    const entry: CommandEntry = {
      envelope,
      distribution: {
        id: commandId,
        commandType: envelope.command_type,
        payloadSha256: envelope.payload_sha256,
        targets: [host.hostId],
        requiresAck: policy.requiresAck,
        waivable: policy.waivable,
        issuedAtMs: now,
        maxAttempts: this.maximumDeliveries,
        baseBackoffMs: this.redeliveryBackoffMs,
      },
      issuedBy: input.issuedBy,
      issuedAtMs: now,
      expiresAtMs: now + this.commandLifetimeMs,
      deliveries: [],
      results: [],
      closure: null,
      staleResults: 0,
    }
    this.commands.set(commandId, entry)
    return { ok: true, command: this.view(entry, now) }
  }

  /**
   * A signed heartbeat is the bridge's poll: it is answered with the host's open commands whose next
   * delivery is due. A command is handed out again — on the deterministic backoff, at most
   * `maximumDeliveries` times — until a terminal result arrives, because the bridge's ledger, not
   * this relay, decides whether a redelivery is a duplicate, and a redelivery is how a restarted
   * bridge resumes a lost run.
   */
  acceptHeartbeat(
    message: unknown
  ):
    | { readonly ok: true; readonly commands: readonly HostCommandEnvelope[] }
    | Refusal<HostRequestRefusalCode> {
    const parsed = HostHeartbeatSchema.safeParse(message)
    if (!parsed.success) return { ok: false, status: 400, code: 'INVALID_MESSAGE' }
    const now = this.now()
    const authenticated = this.authenticate(parsed.data, now)
    if (!authenticated.ok) return authenticated
    const heartbeat = parsed.data
    this.heartbeats.set(heartbeat.host_id, {
      receivedAtMs: now,
      status: heartbeat.status,
      bridgeVersion: heartbeat.bridge_version,
      spoolDepth: heartbeat.spool_depth,
      errorSummary: heartbeat.error_summary,
    })
    const commands: HostCommandEnvelope[] = []
    for (const entry of this.commands.values()) {
      if (commands.length >= this.maximumCommandsPerPoll) break
      if (entry.envelope.host_id !== heartbeat.host_id) continue
      if (this.isClosed(entry, now) || !this.deliveryDue(entry, now)) continue
      entry.deliveries.push(now)
      commands.push(entry.envelope)
    }
    return { ok: true, commands }
  }

  /** Records one host-signed `command_result` against the command this relay issued. */
  acceptResult(
    message: unknown
  ):
    | { readonly ok: true; readonly disposition: 'recorded' | 'duplicate' }
    | Refusal<ResultRefusalCode> {
    const parsed = HostCommandResultSchema.safeParse(message)
    if (!parsed.success) return { ok: false, status: 400, code: 'INVALID_MESSAGE' }
    const now = this.now()
    const authenticated = this.authenticate(parsed.data, now)
    if (!authenticated.ok) return authenticated
    const result = parsed.data
    const entry = this.commands.get(result.command_id)
    if (entry === undefined) return { ok: false, status: 404, code: 'COMMAND_NOT_FOUND' }
    if (entry.envelope.host_id !== result.host_id) {
      return { ok: false, status: 403, code: 'HOST_MISMATCH' }
    }
    if (entry.envelope.idempotency_key !== result.idempotency_key) {
      return { ok: false, status: 409, code: 'IDEMPOTENCY_MISMATCH' }
    }
    if (entry.envelope.payload_sha256 !== result.command_payload_sha256) {
      return { ok: false, status: 409, code: 'PAYLOAD_MISMATCH' }
    }
    // Core already decided this command. A late host result is refused, not recorded over the
    // decision; it is counted so the operator can see the host was still working on it.
    const closedBy = this.coreClosure(entry, now)
    if (closedBy !== null) {
      entry.staleResults += 1
      return { ok: false, status: 409, code: closedBy }
    }
    const terminal = entry.results.find((recorded) => recorded.terminal)
    if (terminal !== undefined) {
      return sameTerminalResult(terminal, result)
        ? { ok: true, disposition: 'duplicate' }
        : { ok: false, status: 409, code: 'RESULT_CONFLICT' }
    }
    entry.results.push({
      status: result.status,
      terminal: isTerminal(result),
      receivedAt: result.received_at,
      updatedAt: result.updated_at,
      completedAt: 'completed_at' in result ? result.completed_at : null,
      result: result.status === 'succeeded' ? (result.result as JsonValue) : null,
      resultSha256: result.status === 'succeeded' ? result.result_sha256 : null,
      error: 'error' in result ? { ...result.error } : null,
      recordedAtMs: now,
    })
    // A command's result history is bounded like the command set: a host cannot grow it forever.
    if (entry.results.length > 20) entry.results.splice(0, entry.results.length - 20)
    return { ok: true, disposition: 'recorded' }
  }

  /**
   * Cancels an open command: it is not delivered again, and a later host result is refused. The
   * route supplies the authenticated platform admin as `actor`; an anonymous cancel is refused.
   */
  cancel(input: {
    readonly commandId: string
    readonly actor: string | null
    readonly reason: string
  }): { readonly ok: true; readonly command: CommandView } | Refusal<ControlRefusalCode> {
    const now = this.now()
    const checked = this.controllable(input, now)
    if (!checked.ok) return checked
    checked.entry.closure = {
      kind: 'cancelled',
      actor: checked.actor,
      reason: input.reason.trim(),
      atMs: now,
    }
    return { ok: true, command: this.view(checked.entry, now) }
  }

  /**
   * Waives a command for its host: an operator excuses the host from applying it. A waiver needs an
   * authenticated actor, a reason and a waivable command type, and is refused once the host applied
   * (`validateWaiver`) — an excuse never overwrites a fact. It is counted apart from an apply.
   */
  waive(input: {
    readonly commandId: string
    readonly actor: string | null
    readonly reason: string
  }): { readonly ok: true; readonly command: CommandView } | Refusal<ControlRefusalCode> {
    const now = this.now()
    const entry = this.commands.get(input.commandId)
    if (entry !== undefined && !entry.distribution.waivable) {
      return { ok: false, status: 409, code: 'NOT_WAIVABLE' }
    }
    const checked = this.controllable(input, now)
    if (!checked.ok) return checked
    const waiver: Waiver = {
      distributionId: checked.entry.distribution.id,
      hostId: checked.entry.envelope.host_id,
      waivedBy: checked.actor,
      reason: input.reason,
      atMs: now,
    }
    const refusal = validateWaiver(
      checked.entry.distribution,
      waiver,
      this.applyReports(checked.entry, now)
    )
    if (refusal === 'NOT_WAIVABLE') return { ok: false, status: 409, code: 'NOT_WAIVABLE' }
    if (refusal === 'ALREADY_APPLIED') return { ok: false, status: 409, code: 'ALREADY_APPLIED' }
    if (refusal !== null) return { ok: false, status: 400, code: 'REASON_REQUIRED' }
    checked.entry.closure = {
      kind: 'waived',
      actor: checked.actor,
      reason: input.reason.trim(),
      atMs: now,
    }
    return { ok: true, command: this.view(checked.entry, now) }
  }

  /** The public half of the command key: what a bridge's configuration must name to verify. */
  get commandKey(): { readonly key_id: string; readonly public_key_base64: string } {
    return {
      key_id: this.options.commandKey.keyId,
      public_key_base64: createPublicKey(this.options.commandKey.privateKey)
        .export({ format: 'der', type: 'spki' })
        .subarray(-32)
        .toString('base64'),
    }
  }

  list(): {
    readonly command_key: { readonly key_id: string; readonly public_key_base64: string }
    readonly hosts: readonly HostView[]
    readonly commands: readonly CommandView[]
  } {
    const now = this.now()
    return {
      command_key: this.commandKey,
      hosts: [...this.hosts.values()].map((host) => {
        const heartbeat = this.heartbeats.get(host.hostId)
        return {
          host_id: host.hostId,
          project_key: host.projectKey,
          key_id: host.keyId,
          last_heartbeat_at: heartbeat ? iso(heartbeat.receivedAtMs) : null,
          last_heartbeat_status: heartbeat?.status ?? null,
          bridge_version: heartbeat?.bridgeVersion ?? null,
          spool_depth: heartbeat?.spoolDepth ?? null,
          error_summary: heartbeat?.errorSummary ?? null,
        }
      }),
      commands: [...this.commands.values()].reverse().map((entry) => this.view(entry, now)),
    }
  }

  get(commandId: string): CommandView | null {
    const entry = this.commands.get(commandId)
    return entry === undefined ? null : this.view(entry, this.now())
  }

  private authenticate(
    message: {
      readonly auth: {
        readonly host_id: string
        readonly key_id: string
        readonly nonce: string
        readonly signature: string
      }
    },
    now: number
  ): { readonly ok: true } | Refusal<HostRequestRefusalCode> {
    const integrity = validateHostAuthenticatedMessageIntegrity(
      message,
      now,
      this.maximumClockSkewMs
    )
    if (!integrity.success) return { ok: false, status: 400, code: 'INVALID_MESSAGE' }
    const host = this.hosts.get(message.auth.host_id)
    if (host === undefined || host.keyId !== message.auth.key_id) {
      return { ok: false, status: 401, code: 'UNKNOWN_HOST' }
    }
    const auth = message.auth
    let signatureValid = false
    try {
      signatureValid = verify(
        null,
        Buffer.from(integrity.signingPayload, 'utf8'),
        host.key,
        Buffer.from(auth.signature, 'base64')
      )
    } catch {
      signatureValid = false
    }
    if (!signatureValid) return { ok: false, status: 401, code: 'INVALID_SIGNATURE' }
    const reserved = this.replay.reserve(
      `${host.hostId}\n${host.keyId}\n${auth.nonce}`,
      now + 2 * this.maximumClockSkewMs,
      now
    )
    if (reserved === 'replay') return { ok: false, status: 409, code: 'REPLAY' }
    if (reserved === 'full') return { ok: false, status: 503, code: 'REPLAY_CAPACITY' }
    return { ok: true }
  }

  /** Shared preconditions of cancel and waive: a known, open command and an accountable actor. */
  private controllable(
    input: { readonly commandId: string; readonly actor: string | null; readonly reason: string },
    now: number
  ):
    | { readonly ok: true; readonly entry: CommandEntry; readonly actor: string }
    | Refusal<ControlRefusalCode> {
    const entry = this.commands.get(input.commandId)
    if (entry === undefined) return { ok: false, status: 404, code: 'COMMAND_NOT_FOUND' }
    const actor = input.actor?.trim() ?? ''
    if (actor.length === 0) return { ok: false, status: 403, code: 'ACTOR_REQUIRED' }
    if (input.reason.trim().length === 0) return { ok: false, status: 400, code: 'REASON_REQUIRED' }
    if (entry.results.some((result) => result.terminal)) {
      const applied = entry.results.some(
        (result) => result.terminal && result.status === 'succeeded'
      )
      return { ok: false, status: 409, code: applied ? 'ALREADY_APPLIED' : 'ALREADY_TERMINAL' }
    }
    if (this.isClosed(entry, now)) return { ok: false, status: 409, code: 'ALREADY_CLOSED' }
    return { ok: true, entry, actor }
  }

  /** Core's own closing decision, if any, as the refusal a late host result receives. */
  private coreClosure(
    entry: CommandEntry,
    now: number
  ): 'COMMAND_CANCELLED' | 'COMMAND_WAIVED' | 'COMMAND_UNACKNOWLEDGED' | null {
    if (entry.closure?.kind === 'cancelled') return 'COMMAND_CANCELLED'
    if (entry.closure?.kind === 'waived') return 'COMMAND_WAIVED'
    return this.unacknowledged(entry, now) ? 'COMMAND_UNACKNOWLEDGED' : null
  }

  /**
   * Every allowed delivery went out, none was acknowledged by any host result, and the window in
   * which the last one could have been acknowledged — the slot the next attempt would have had —
   * has passed. Deterministic from the delivery record alone.
   */
  private unacknowledged(entry: CommandEntry, now: number): boolean {
    const count = entry.deliveries.length
    if (count < this.maximumDeliveries || entry.results.length > 0) return false
    const last = entry.deliveries[count - 1] as number
    return now >= last + this.redeliveryBackoffMs * 2 ** (count - 1)
  }

  private isClosed(entry: CommandEntry, now: number): boolean {
    return (
      now >= entry.expiresAtMs ||
      entry.closure !== null ||
      entry.results.some((result) => result.terminal) ||
      this.unacknowledged(entry, now)
    )
  }

  /** When the next delivery of an open command is due, or `null` when the deliveries are spent. */
  private nextDeliveryAtMs(entry: CommandEntry): number | null {
    const count = entry.deliveries.length
    if (count === 0) return entry.issuedAtMs
    return nextAttemptAtMs(entry.distribution, count, entry.deliveries[count - 1] as number)
  }

  private deliveryDue(entry: CommandEntry, now: number): boolean {
    const due = this.nextDeliveryAtMs(entry)
    return due !== null && now >= due
  }

  /** The host facts in the shared contract's terms: a terminal result is the only apply report. */
  private applyReports(entry: CommandEntry, now: number): ApplyReport[] {
    const hostId = entry.envelope.host_id
    const terminal = entry.results.find((result) => result.terminal)
    if (terminal !== undefined) {
      return [
        {
          distributionId: entry.distribution.id,
          hostId,
          outcome: terminal.status === 'succeeded' ? 'applied' : 'failed',
          atMs: terminal.recordedAtMs,
          detail: terminal.error?.code ?? terminal.status,
        },
      ]
    }
    // Core's own closing failures. A waiver is not one: it is passed to the roll-up as a waiver.
    const failure =
      entry.closure?.kind === 'cancelled'
        ? 'CANCELLED'
        : this.unacknowledged(entry, now)
          ? 'UNACKNOWLEDGED'
          : entry.closure === null && now >= entry.expiresAtMs
            ? 'EXPIRED_WITHOUT_RESULT'
            : null
    return failure === null
      ? []
      : [
          {
            distributionId: entry.distribution.id,
            hostId,
            outcome: 'failed',
            atMs: now,
            detail: failure,
          },
        ]
  }

  private readiness(entry: CommandEntry, now: number): CommandReadiness {
    const hostId = entry.envelope.host_id
    const receipts: DeliveryReceipt[] = entry.deliveries.map((deliveredAtMs, index) => ({
      distributionId: entry.distribution.id,
      hostId,
      attempt: index + 1,
      deliveredAtMs,
    }))
    const waivers: Waiver[] =
      entry.closure?.kind === 'waived'
        ? [
            {
              distributionId: entry.distribution.id,
              hostId,
              waivedBy: entry.closure.actor,
              reason: entry.closure.reason,
              atMs: entry.closure.atMs,
            },
          ]
        : []
    const coverage = distributionCoverage(
      entry.distribution,
      receipts,
      this.applyReports(entry, now),
      waivers
    )
    const hostState = coverage.byHost.get(hostId) ?? 'pending'
    const next = this.isClosed(entry, now) ? null : this.nextDeliveryAtMs(entry)
    return {
      host_state: hostState,
      requires_ack: entry.distribution.requiresAck,
      acknowledged: entry.results.length > 0,
      delivered: entry.deliveries.length > 0,
      applied: coverage.appliedCount === 1,
      waived: coverage.waivedCount === 1,
      failed: coverage.failedCount === 1,
      complete: coverage.complete,
      next_delivery_at: next === null ? null : iso(next),
    }
  }

  /** Evicts the oldest finished command when full; refuses rather than drop a live one. */
  private makeRoom(now: number): boolean {
    if (this.commands.size < this.maximumCommands) return true
    for (const [commandId, entry] of this.commands) {
      if (this.isClosed(entry, now)) {
        this.commands.delete(commandId)
        return true
      }
    }
    return false
  }

  private view(entry: CommandEntry, now: number): CommandView {
    const latest = entry.results.at(-1)
    const deliveryCount = entry.deliveries.length
    let state: CommandState
    if (latest?.terminal) state = latest.status as CommandState
    else if (entry.closure !== null) state = entry.closure.kind
    else if (this.unacknowledged(entry, now)) state = 'unacknowledged'
    else if (now >= entry.expiresAtMs) state = 'expired_without_result'
    else if (latest?.status === 'failed') state = 'failed_retrying'
    else if (latest !== undefined) state = latest.status as CommandState
    else state = deliveryCount > 0 ? 'delivered' : 'issued'
    const first = entry.deliveries[0]
    const last = entry.deliveries[deliveryCount - 1]
    return {
      command_id: entry.envelope.command_id,
      command_type: entry.envelope.command_type,
      host_id: entry.envelope.host_id,
      project_key: entry.envelope.project_key,
      payload: entry.envelope.payload as JsonValue,
      issued_by: entry.issuedBy,
      issued_at: entry.envelope.issued_at,
      expires_at: entry.envelope.expires_at,
      state,
      readiness: this.readiness(entry, now),
      delivery_count: deliveryCount,
      maximum_deliveries: this.maximumDeliveries,
      first_delivered_at: first === undefined ? null : iso(first),
      last_delivered_at: last === undefined ? null : iso(last),
      closure:
        entry.closure === null
          ? null
          : {
              kind: entry.closure.kind,
              actor: entry.closure.actor,
              reason: entry.closure.reason,
              at: iso(entry.closure.atMs),
            },
      stale_results_refused: entry.staleResults,
      results: entry.results.map((result) => ({
        status: result.status,
        terminal: result.terminal,
        recorded_at: iso(result.recordedAtMs),
        completed_at: result.completedAt,
        result: result.result,
        error: result.error,
      })),
    }
  }
}
