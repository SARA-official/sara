import { randomUUID } from 'node:crypto'

import {
  RunnerAuditAppendRequestSchema,
  RunnerClaimNextRequestSchema,
  RunnerCoreExecuteRequestSchema,
  RunnerDeferRequestSchema,
  RunnerIdempotencyCommitRequestSchema,
  RunnerIdempotencyReserveRequestSchema,
  RunnerLeaseRenewRequestSchema,
  RunnerLogAppendRequestSchema,
  RunnerMarkRunningRequestSchema,
  RunnerOutcomeCommitRequestSchema,
  RunnerPermissionReauthorizeRequestSchema,
  RunnerSecretsGetRequestSchema,
  RunnerStorageQueryRequestSchema,
  RunnerStorageScopeRequestSchema,
  RunnerStorageTransactionRequestSchema,
  sha256CanonicalJson,
  type JsonValue,
  type RunnerClaimCredential,
  type RunnerRpcErrorCode,
  type RunnerRpcRouteName,
  type RunnerRpcSubject,
  type RunnerWireBrokerAudit,
  type RunnerWireClaim,
  type RunnerWireCompletion,
} from '@sara/plugin-contracts'
import type { StorageScope } from '@sara/plugin-runner'

import type { AttemptCompletion, BrokerVerifiedSubject } from '../runner-host/runner-ports'
import { announceStandIn } from '../runner-host/stub-announcement'

import {
  RunnerSessionRegistry,
  type RunnerClaimEntry,
  type RunnerClaimRefusal,
  type RunnerClaimSubject,
} from './session-registry'
import type { InMemoryRunnerWorkQueue } from './work-queue'

/**
 * TD-046 S2: Core's side of the runner RPC (`@sara/plugin-contracts` `runner-rpc.ts`).
 *
 * Transport-agnostic: the route (`routes/plugins-runner-internal.ts`) authenticates the runner
 * PROCESS and hands the parsed JSON body here; this service authenticates the CLAIM on every call
 * and serves exactly one Core-owned port per call. It never takes authority from a request:
 *
 * - the subject every broker port sees is rebuilt from the registry entry the claim token names;
 * - a request whose `subject` (or audit identity, or idempotency record identity) differs from
 *   that entry in any field is refused `403 subject_mismatch` and recorded as a security event;
 * - a dead token (terminal commit, deferral, expired lease), a wrong token or a wrong fence is
 *   `409 claim_rejected`, also recorded.
 *
 * Overload: two in-flight limiters. Lease renewal has its own, so a saturated capability surface
 * answers `503` + `Retry-After` while renewals keep succeeding -- starving renewal would turn load
 * into lost leases and killed children.
 */

export type RunnerRpcOutcome =
  | { readonly status: 200; readonly body: unknown }
  | {
      readonly status: 400 | 403 | 409 | 422 | 503
      readonly body: { readonly error: RunnerRpcErrorCode; readonly indeterminate?: boolean }
      readonly retryAfterSeconds?: number
    }

export type RunnerServiceEvent =
  | {
      readonly type: 'runner_rpc.claim_rejected'
      readonly route: RunnerRpcRouteName
      readonly attemptId: string
      readonly reason: RunnerClaimRefusal
    }
  | {
      readonly type: 'runner_rpc.subject_mismatch'
      readonly route: RunnerRpcRouteName
      readonly attemptId: string
      readonly dispatchId: string
      readonly fields: readonly string[]
    }
  | {
      readonly type:
        | 'runner_rpc.claim_issued'
        | 'runner_rpc.claim_settled'
        | 'runner_rpc.commit_replayed'
      readonly attemptId: string
      readonly dispatchId: string
      readonly fence: number
      readonly state?: string
    }
  | {
      readonly type: 'runner.audit'
      readonly attemptId: string
      readonly dispatchId: string
      readonly event: string
      readonly details: Readonly<Record<string, JsonValue>>
    }
  | {
      readonly type: 'broker.audit'
      readonly attemptId: string
      readonly dispatchId: string
      readonly event: string
      readonly method: string
      readonly code: string | null
    }
  | {
      readonly type: 'attempt.log'
      readonly attemptId: string
      readonly dispatchId: string
      readonly bytes: number
      readonly truncated: boolean
    }

export interface RunnerServiceAuditSink {
  record(event: RunnerServiceEvent): void
}

/** Default sink: the process log, announced like every other stand-in of this host. */
export const processLogRunnerServiceAudit: RunnerServiceAuditSink = {
  record: (event) =>
    announceStandIn(
      'Runner RPC event written to the process log instead of the audit store',
      'durable, queryable runner and capability audit',
      { ...event }
    ),
}

export interface RunnerRpcServiceOptions {
  readonly queue: InMemoryRunnerWorkQueue
  readonly clock?: { now(): Date }
  /** Ceiling of any lease Core grants. */
  readonly maxLeaseMs?: number
  readonly audit?: RunnerServiceAuditSink
  /** In-flight ceiling for every route except lease renewal. */
  readonly maxInFlight?: number
  /** In-flight ceiling for lease renewal alone. */
  readonly maxRenewalsInFlight?: number
  readonly retryAfterSeconds?: number
}

export interface RunnerRpcService {
  handle(route: RunnerRpcRouteName, body: unknown, signal: AbortSignal): Promise<RunnerRpcOutcome>
  cancel(dispatchId: string, reason: 'user_requested' | 'system_shutdown'): boolean
  /**
   * TD-046 S3: settles every claim whose lease has passed as `lost` and returns how many. A runner
   * process that was killed never calls again; without this sweep its work would never settle.
   */
  sweepExpiredLeases(): number
  readonly registry: RunnerSessionRegistry
}

class InFlightLimiter {
  private active = 0

  constructor(private readonly maximum: number) {}

  tryAcquire(): (() => void) | null {
    if (this.active >= this.maximum) return null
    this.active += 1
    let released = false
    return () => {
      if (released) return
      released = true
      this.active -= 1
    }
  }
}

class RpcRefusal extends Error {
  constructor(readonly outcome: RunnerRpcOutcome) {
    super('runner rpc refused')
  }
}

const refuse = (
  status: 400 | 403 | 409 | 422 | 503,
  error: RunnerRpcErrorCode,
  indeterminate?: boolean
): never => {
  throw new RpcRefusal({
    status,
    body: indeterminate === undefined ? { error } : { error, indeterminate },
  })
}

const ok = (body: unknown): RunnerRpcOutcome => ({ status: 200, body })

const parse = <T>(
  schema: { safeParse(value: unknown): { success: boolean; data?: T } },
  body: unknown
): T => {
  const parsed = schema.safeParse(body)
  if (!parsed.success || parsed.data === undefined) return refuse(400, 'invalid_request')
  return parsed.data
}

const sameJson = (left: unknown, right: unknown): boolean =>
  sha256CanonicalJson(JSON.parse(JSON.stringify(left)) as JsonValue) ===
  sha256CanonicalJson(JSON.parse(JSON.stringify(right)) as JsonValue)

const toBrokerSubject = (subject: RunnerClaimSubject): BrokerVerifiedSubject =>
  Object.freeze({
    tenantId: subject.tenantId,
    installationId: subject.installationId,
    pluginId: subject.pluginId,
    pluginSlug: subject.pluginSlug,
    actor: subject.actor,
    permissionEpoch: subject.permissionEpoch,
    dispatchId: subject.dispatchId,
    attemptId: subject.attemptId,
  })

const subjectDifferences = (registry: RunnerClaimSubject, wire: RunnerRpcSubject): string[] => {
  const fields: string[] = []
  if (wire.tenant_id !== registry.tenantId) fields.push('tenant_id')
  if (wire.installation_id !== registry.installationId) fields.push('installation_id')
  if (wire.plugin_id !== registry.pluginId) fields.push('plugin_id')
  if (wire.plugin_slug !== registry.pluginSlug) fields.push('plugin_slug')
  if (!sameJson(wire.actor, registry.actor)) fields.push('actor')
  if (wire.permission_epoch !== registry.permissionEpoch) fields.push('permission_epoch')
  if (wire.dispatch_id !== registry.dispatchId) fields.push('dispatch_id')
  if (wire.attempt_id !== registry.attemptId) fields.push('attempt_id')
  return fields
}

const auditDifferences = (registry: RunnerClaimSubject, audit: RunnerWireBrokerAudit): string[] => {
  const fields: string[] = []
  if (audit.tenant_id !== registry.tenantId) fields.push('tenant_id')
  if (audit.installation_id !== registry.installationId) fields.push('installation_id')
  if (audit.plugin_id !== registry.pluginId) fields.push('plugin_id')
  if (audit.actor_id !== registry.actor.actor_id) fields.push('actor_id')
  if (audit.permission_epoch !== registry.permissionEpoch) fields.push('permission_epoch')
  if (audit.dispatch_id !== registry.dispatchId) fields.push('dispatch_id')
  if (audit.attempt_id !== registry.attemptId) fields.push('attempt_id')
  return fields
}

const recordDifferences = (registry: RunnerClaimSubject, record: JsonValue): string[] => {
  if (typeof record !== 'object' || record === null || Array.isArray(record)) return ['record']
  const fields: string[] = []
  if (record.tenant_id !== registry.tenantId) fields.push('record.tenant_id')
  if (record.installation_id !== registry.installationId) fields.push('record.installation_id')
  if (record.plugin_id !== registry.pluginId) fields.push('record.plugin_id')
  if (record.plugin_slug !== registry.pluginSlug) fields.push('record.plugin_slug')
  if (record.dispatch_id !== registry.dispatchId) fields.push('record.dispatch_id')
  if (!sameJson(record.actor ?? null, registry.actor)) fields.push('record.actor')
  return fields
}

const completionFromWire = (wire: RunnerWireCompletion): AttemptCompletion => ({
  attemptState: wire.attempt_state,
  finishedAt: new Date(wire.finished_at),
  durationMs: wire.duration_ms,
  exit: wire.exit,
  result: wire.result,
  resultSha256: wire.result_sha256,
  resultBytes: wire.result_bytes,
  error: wire.error,
  cancellationReason: wire.cancellation_reason,
  retryableHint: wire.retryable_hint,
})

const isIndeterminate = (error: unknown): boolean =>
  error instanceof Error && error.name === 'BrokerIndeterminateExecutionError'

interface IdempotencyEntry {
  readonly recordSha256: string
  reservation: { readonly id: string; readonly attemptId: string } | null
  committed: {
    readonly result: { readonly result: JsonValue; readonly sensitive_values: readonly [] }
    readonly terminalAudit: RunnerWireBrokerAudit
  } | null
}

export const createRunnerRpcService = (options: RunnerRpcServiceOptions): RunnerRpcService => {
  const clock = options.clock ?? { now: () => new Date() }
  const audit = options.audit ?? processLogRunnerServiceAudit
  const retryAfterSeconds = options.retryAfterSeconds ?? 1
  const general = new InFlightLimiter(options.maxInFlight ?? 32)
  const renewals = new InFlightLimiter(options.maxRenewalsInFlight ?? 16)
  const queue = options.queue
  const registry = new RunnerSessionRegistry({
    maxLeaseMs: options.maxLeaseMs ?? 60_000,
    onLost: (entry) => {
      audit.record({
        type: 'runner_rpc.claim_settled',
        attemptId: entry.subject.attemptId,
        dispatchId: entry.subject.dispatchId,
        fence: entry.fence,
        state: 'lost',
      })
      entry.work.settle({
        status: 'lost',
        attemptId: entry.subject.attemptId,
        runnerId: entry.runnerId,
      })
    },
  })
  /** Keyed by tenant + installation + the runner's stable key; never shared across tenants. */
  const idempotency = new Map<string, IdempotencyEntry>()

  const authenticate = (
    route: RunnerRpcRouteName,
    credential: RunnerClaimCredential
  ): RunnerClaimEntry => {
    const result = registry.authenticate(credential, clock.now())
    if (!result.ok) {
      audit.record({
        type: 'runner_rpc.claim_rejected',
        route,
        attemptId: result.attemptId,
        reason: result.reason,
      })
      return refuse(409, 'claim_rejected')
    }
    return result.entry
  }

  const denyMismatch = (
    route: RunnerRpcRouteName,
    entry: RunnerClaimEntry,
    fields: readonly string[]
  ): void => {
    if (fields.length === 0) return
    audit.record({
      type: 'runner_rpc.subject_mismatch',
      route,
      attemptId: entry.subject.attemptId,
      dispatchId: entry.subject.dispatchId,
      fields,
    })
    refuse(403, 'subject_mismatch')
  }

  const brokerEntry = (
    route: RunnerRpcRouteName,
    request: { readonly credential: RunnerClaimCredential; readonly subject: RunnerRpcSubject }
  ): RunnerClaimEntry => {
    const entry = authenticate(route, request.credential)
    denyMismatch(route, entry, subjectDifferences(entry.subject, request.subject))
    return entry
  }

  const servePort = async (run: () => Promise<unknown>): Promise<RunnerRpcOutcome> => {
    let result: unknown
    try {
      result = await run()
    } catch (error) {
      return refuse(422, 'capability_failed', isIndeterminate(error))
    }
    // The port's value crosses a JSON wire; a value that is not JSON is not a result.
    try {
      return ok({ result: JSON.parse(JSON.stringify(result ?? null)) as JsonValue })
    } catch {
      return refuse(422, 'capability_failed', true)
    }
  }

  const handlers: Record<
    RunnerRpcRouteName,
    (body: unknown, signal: AbortSignal) => Promise<RunnerRpcOutcome>
  > = {
    claimNext: async (body) => {
      const request = parse(RunnerClaimNextRequestSchema, body)
      const work = queue.take()
      if (work === null) return ok({ claim: null })
      const now = clock.now()
      const leaseExpiresAt = registry.clampLease(new Date(request.requested_lease_expires_at), now)
      const claimToken = registry.mintClaimToken()
      const fence = registry.nextFence()
      const claim = work.build({
        claimToken,
        now,
        runnerId: request.runner_id,
        leaseDurationMs: Math.max(1, leaseExpiresAt.getTime() - now.getTime()),
      })
      const launch = claim.invocation.launch_authorization
      registry.register({
        subject: {
          tenantId: claim.dispatch.tenant_id,
          installationId: claim.dispatch.installation_id,
          pluginId: claim.pluginId,
          pluginSlug: launch.plugin_slug,
          actor: claim.invocation.actor,
          permissionEpoch: claim.dispatch.permission_epoch,
          dispatchId: claim.dispatch.id,
          attemptId: claim.attempt.id,
        },
        runnerId: request.runner_id,
        fence,
        claimToken,
        leaseExpiresAt,
        work,
      })
      audit.record({
        type: 'runner_rpc.claim_issued',
        attemptId: claim.attempt.id,
        dispatchId: claim.dispatch.id,
        fence,
      })
      const wire: RunnerWireClaim = {
        credential: { attempt_id: claim.attempt.id, claim_token: claimToken, fence },
        lease_expires_at: leaseExpiresAt.toISOString(),
        plugin_id: claim.pluginId,
        settings_sha256: claim.settingsSha256,
        installation_maximum_concurrent: claim.installationMaximumConcurrent,
        handler_concurrency_key: claim.handlerConcurrencyKey,
        scratch_quota_bytes: claim.scratchQuotaBytes,
        scratch_quota_files: claim.scratchQuotaFiles,
        dispatch: claim.dispatch,
        attempt: claim.attempt,
        dispatch_envelope: claim.dispatchEnvelope,
        invocation: claim.invocation,
        ...(work.releaseAttestation === undefined
          ? {}
          : { release_attestation: work.releaseAttestation }),
      }
      return ok({ claim: wire })
    },

    defer: async (body) => {
      const request = parse(RunnerDeferRequestSchema, body)
      const entry = authenticate('defer', request.credential)
      registry.settle(entry, 'terminal')
      queue.requeue(entry.work)
      return ok({ status: 'deferred' })
    },

    markRunning: async (body) => {
      const request = parse(RunnerMarkRunningRequestSchema, body)
      const entry = authenticate('markRunning', request.credential)
      if (entry.cancellation !== null) {
        return ok({ status: 'cancelled', reason: 'requested_before_start' })
      }
      entry.state = 'running'
      return ok({ status: 'running' })
    },

    renewLease: async (body) => {
      const request = parse(RunnerLeaseRenewRequestSchema, body)
      const entry = authenticate('renewLease', request.credential)
      if (entry.cancellation !== null) {
        return ok({ status: 'cancelled', reason: entry.cancellation })
      }
      entry.leaseExpiresAt = registry.clampLease(
        new Date(request.requested_lease_expires_at),
        clock.now()
      )
      return ok({ status: 'renewed', lease_expires_at: entry.leaseExpiresAt.toISOString() })
    },

    commitOutcome: async (body) => {
      const request = parse(RunnerOutcomeCommitRequestSchema, body)
      // TD-046 S3: a runner whose commit answer was lost (Core restarted the socket, a timeout)
      // retries the identical commit. The same credential with the same canonical body gets the
      // answer Core already gave; nothing settles or is recorded twice. A different body is refused
      // like any call on a dead claim.
      const requestSha256 = sha256CanonicalJson(JSON.parse(JSON.stringify(request)) as JsonValue)
      const committedEntry = registry.committedEntryFor(request.credential)
      if (committedEntry?.committed?.requestSha256 === requestSha256) {
        audit.record({
          type: 'runner_rpc.commit_replayed',
          attemptId: committedEntry.subject.attemptId,
          dispatchId: committedEntry.subject.dispatchId,
          fence: committedEntry.fence,
        })
        return ok(committedEntry.committed.response)
      }
      const entry = authenticate('commitOutcome', request.credential)
      registry.settle(entry, 'terminal')
      audit.record({
        type: 'runner_rpc.claim_settled',
        attemptId: entry.subject.attemptId,
        dispatchId: entry.subject.dispatchId,
        fence: entry.fence,
        state: request.completion.attempt_state,
      })
      audit.record({
        type: 'runner.audit',
        attemptId: entry.subject.attemptId,
        dispatchId: entry.subject.dispatchId,
        event: request.required_audit.type,
        details: request.required_audit.details,
      })
      const status = request.completion.attempt_state === 'cancelled' ? 'cancelled' : 'committed'
      const response = { status, completion: request.completion }
      entry.committed = { requestSha256, response }
      entry.work.settle({
        status: 'committed',
        completion: completionFromWire(request.completion),
        attemptId: entry.subject.attemptId,
        dispatchId: entry.subject.dispatchId,
        runnerId: entry.runnerId,
      })
      return ok(response)
    },

    appendAudit: async (body) => {
      const request = parse(RunnerAuditAppendRequestSchema, body)
      const entry = authenticate('appendAudit', request.credential)
      if (request.event.source === 'broker') {
        denyMismatch('appendAudit', entry, auditDifferences(entry.subject, request.event.audit))
        audit.record({
          type: 'broker.audit',
          attemptId: entry.subject.attemptId,
          dispatchId: entry.subject.dispatchId,
          event: request.event.audit.type,
          method: request.event.audit.method,
          code: request.event.audit.code ?? null,
        })
      } else {
        audit.record({
          type: 'runner.audit',
          attemptId: entry.subject.attemptId,
          dispatchId: entry.subject.dispatchId,
          event: request.event.type,
          details: request.event.details,
        })
      }
      return ok({ status: 'recorded' })
    },

    appendLog: async (body) => {
      const request = parse(RunnerLogAppendRequestSchema, body)
      const entry = authenticate('appendLog', request.credential)
      audit.record({
        type: 'attempt.log',
        attemptId: entry.subject.attemptId,
        dispatchId: entry.subject.dispatchId,
        bytes: Buffer.byteLength(request.utf8, 'utf8'),
        truncated: request.truncated,
      })
      return ok({ status: 'recorded' })
    },

    permissionsReauthorize: async (body, signal) => {
      const request = parse(RunnerPermissionReauthorizeRequestSchema, body)
      const entry = brokerEntry('permissionsReauthorize', request)
      let decision
      try {
        decision = await entry.work.brokers.permissions.reauthorize({
          subject: toBrokerSubject(entry.subject),
          permission: request.permission,
          signal,
        })
      } catch {
        return refuse(422, 'capability_failed', false)
      }
      return ok({
        decision: decision.decision,
        tenant_id: decision.tenantId,
        installation_id: decision.installationId,
        plugin_id: decision.pluginId,
        actor: decision.actor,
        permission_epoch: decision.permissionEpoch,
        permission: decision.permission,
        declared: decision.declared,
        granted: decision.granted,
        revoked: decision.revoked,
      })
    },

    storageScope: async (body, signal) => {
      const request = parse(RunnerStorageScopeRequestSchema, body)
      const entry = brokerEntry('storageScope', request)
      let scope
      try {
        scope = await entry.work.brokers.storageScopes.resolveEligibleScope({
          subject: toBrokerSubject(entry.subject),
          signal,
        })
      } catch {
        return refuse(422, 'capability_failed', false)
      }
      return ok({
        scope:
          scope === null
            ? null
            : { scope_id: scope.scopeId, authority_revision: scope.authorityRevision },
      })
    },

    storageQuery: async (body, signal) => {
      const request = parse(RunnerStorageQueryRequestSchema, body)
      const entry = brokerEntry('storageQuery', request)
      return servePort(() =>
        entry.work.brokers.storage.query({
          subject: toBrokerSubject(entry.subject),
          // Opaque to Core's executor: it re-derives the authority inside its own transaction and
          // refuses a scope that is not the one this subject's current authority would produce.
          scope: {
            scopeId: request.scope.scope_id,
            authorityRevision: request.scope.authority_revision,
          } as unknown as StorageScope,
          statement: request.statement,
          idempotencyKey: request.idempotency_key,
          ...(request.operation_sequence === undefined
            ? {}
            : { operationSequence: request.operation_sequence }),
          signal,
        })
      )
    },

    storageTransaction: async (body, signal) => {
      const request = parse(RunnerStorageTransactionRequestSchema, body)
      const entry = brokerEntry('storageTransaction', request)
      return servePort(() =>
        entry.work.brokers.storage.transaction({
          subject: toBrokerSubject(entry.subject),
          scope: {
            scopeId: request.scope.scope_id,
            authorityRevision: request.scope.authority_revision,
          } as unknown as StorageScope,
          transaction: request.transaction,
          idempotencyKey: request.idempotency_key,
          ...(request.operation_sequence === undefined
            ? {}
            : { operationSequence: request.operation_sequence }),
          signal,
        })
      )
    },

    secretsGet: async (body, signal) => {
      const request = parse(RunnerSecretsGetRequestSchema, body)
      const entry = brokerEntry('secretsGet', request)
      let secret
      try {
        secret = await entry.work.brokers.secrets.get({
          subject: toBrokerSubject(entry.subject),
          key: request.key,
          signal,
        })
      } catch {
        return refuse(422, 'capability_failed', false)
      }
      // Secret plaintext never crosses this wire before the runner has its own OS identity (S4):
      // a served secret would sit in a process that shares Core's user. Refuse, do not leak.
      if (secret !== null) return refuse(422, 'capability_failed', false)
      return ok({ secret: null })
    },

    coreExecute: async (body, signal) => {
      const request = parse(RunnerCoreExecuteRequestSchema, body)
      const entry = brokerEntry('coreExecute', request)
      return servePort(() =>
        entry.work.brokers.core.execute({
          subject: toBrokerSubject(entry.subject),
          method: request.method,
          input: request.input,
          idempotencyKey: request.idempotency_key,
          signal,
        })
      )
    },

    idempotencyReserve: async (body) => {
      const request = parse(RunnerIdempotencyReserveRequestSchema, body)
      const entry = brokerEntry('idempotencyReserve', request)
      denyMismatch('idempotencyReserve', entry, recordDifferences(entry.subject, request.record))
      if (sha256CanonicalJson(request.record) !== request.record_sha256) {
        return refuse(400, 'invalid_request')
      }
      const storeKey = `${entry.subject.tenantId}:${entry.subject.installationId}:${request.key}`
      const existing = idempotency.get(storeKey)
      if (existing !== undefined) {
        if (existing.recordSha256 !== request.record_sha256) {
          return refuse(409, 'idempotency_conflict')
        }
        if (existing.committed !== null) {
          announceStandIn(
            'Runner capability idempotency replayed from a process-memory map',
            'durable idempotency records (a Core restart replays nothing)',
            { attempt_id: entry.subject.attemptId }
          )
          return ok({
            status: 'replayed',
            record_sha256: existing.recordSha256,
            result: existing.committed.result,
            terminal_audit: existing.committed.terminalAudit,
          })
        }
        if (
          existing.reservation !== null &&
          existing.reservation.attemptId !== entry.subject.attemptId
        ) {
          // Another attempt holds an uncommitted reservation: its effect may or may not exist.
          return refuse(422, 'capability_failed', true)
        }
      }
      const reservation = { id: randomUUID(), attemptId: entry.subject.attemptId }
      idempotency.set(storeKey, {
        recordSha256: request.record_sha256,
        reservation,
        committed: null,
      })
      return ok({ status: 'reserved', reservation_id: reservation.id })
    },

    idempotencyCommit: async (body) => {
      const request = parse(RunnerIdempotencyCommitRequestSchema, body)
      const entry = brokerEntry('idempotencyCommit', request)
      denyMismatch(
        'idempotencyCommit',
        entry,
        auditDifferences(entry.subject, request.terminal_audit)
      )
      const storeKey = `${entry.subject.tenantId}:${entry.subject.installationId}:${request.key}`
      const existing = idempotency.get(storeKey)
      if (
        existing === undefined ||
        existing.committed !== null ||
        existing.reservation === null ||
        existing.reservation.id !== request.reservation_id ||
        existing.reservation.attemptId !== entry.subject.attemptId
      ) {
        return refuse(422, 'capability_failed', true)
      }
      if (existing.recordSha256 !== request.record_sha256) {
        return refuse(409, 'idempotency_conflict')
      }
      existing.committed = {
        result: { result: request.result.result, sensitive_values: [] },
        terminalAudit: request.terminal_audit,
      }
      existing.reservation = null
      announceStandIn(
        'Runner capability result committed to a process-memory map',
        'durable idempotency records and their atomic commit with the terminal audit event',
        { attempt_id: entry.subject.attemptId, method: request.terminal_audit.method }
      )
      return ok({
        status: 'committed',
        record_sha256: existing.recordSha256,
        result: existing.committed.result,
        terminal_audit: existing.committed.terminalAudit,
      })
    },
  }

  return {
    registry,
    cancel: (dispatchId, reason) => registry.cancel(dispatchId, reason),
    sweepExpiredLeases: () => registry.sweepExpired(clock.now()).length,
    handle: async (route, body, signal) => {
      const limiter = route === 'renewLease' ? renewals : general
      const release = limiter.tryAcquire()
      if (release === null) {
        return { status: 503, body: { error: 'unavailable' }, retryAfterSeconds }
      }
      try {
        return await handlers[route](body, signal)
      } catch (error) {
        if (error instanceof RpcRefusal) return error.outcome
        throw error
      } finally {
        release()
      }
    },
  }
}
