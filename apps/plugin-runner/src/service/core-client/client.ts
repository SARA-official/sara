import {
  RunnerClaimNextResponseSchema,
  RunnerDeferResponseSchema,
  RunnerIdempotencyCommitResponseSchema,
  RunnerIdempotencyReserveResponseSchema,
  RunnerLeaseRenewResponseSchema,
  RunnerMarkRunningResponseSchema,
  RunnerOutcomeCommitResponseSchema,
  RunnerPermissionReauthorizeResponseSchema,
  RunnerAckResponseSchema,
  RunnerBrokerResultResponseSchema,
  RunnerSecretsGetResponseSchema,
  RunnerStorageScopeResponseSchema,
  type CoreReleaseVerificationAttestation,
  type JsonValue,
  type RunnerClaimCredential,
  type RunnerRpcRouteName,
  type RunnerRpcSubject,
  type RunnerWireBrokerAudit,
  type RunnerWireCompletion,
} from '@sara/plugin-contracts'

import {
  BrokerIdempotencyConflictError,
  BrokerIndeterminateExecutionError,
  type BrokerAuditEvent,
  type BrokerPorts,
  type BrokerVerifiedSubject,
} from '../../brokers/types'
import type {
  AtomicOutcomePort,
  AttemptCompletion,
  AttemptLogPort,
  AuditPort,
  ClaimedAttempt,
  DispatchAttemptRepositoryPort,
  LeaseRenewalResult,
} from '../../ports'

import { composeRpcStorageAuthority } from './storage'
import { CoreRpcError, CoreRpcTransport, type CoreRpcTransportOptions } from './transport'

/**
 * TD-046 S2: the runner's supervisor and Core-owned broker ports, served by Core over RPC.
 *
 * What stays in the runner (D5): the capability router and its policies, DNS and egress, the
 * sensitive-value fence, the clock, scratch, process spawning, release resolution and concurrency.
 * What Core serves: claims, lease, outcome, audit and log, and one RPC per Core-owned broker port.
 *
 * The client keeps one session per claimed attempt: the credential Core issued (attempt id, claim
 * token, fence) and the subject it claimed for. Every call names its attempt; a call for an attempt
 * this client did not claim (or already settled) throws before anything is sent. The claim token
 * lives only in this map and in request bodies -- never in a log or an error.
 */
export type CoreOwnedBrokerPortsOverRpc = Pick<
  BrokerPorts,
  'permissions' | 'storageScopes' | 'storage' | 'secrets' | 'core' | 'audit' | 'idempotency'
>

export interface CoreRpcRunnerPorts {
  readonly repository: DispatchAttemptRepositoryPort
  readonly audit: AuditPort
  readonly outcomes: AtomicOutcomePort
  readonly logs: AttemptLogPort
  readonly broker: CoreOwnedBrokerPortsOverRpc
  /** Number of attempts this client currently holds a claim for. */
  activeClaims(): number
  /**
   * TD-046 S3: the release attestation Core sent with a claim, by attestation id. The runner's
   * release resolver binds it to the launch authorization; `null` when no held claim carried it.
   */
  releaseAttestation(attestationId: string): CoreReleaseVerificationAttestation | null
}

export interface CoreRpcRunnerPortsOptions extends CoreRpcTransportOptions {
  /** How often a `503` lease renewal is retried (honouring `Retry-After`) before the lease is lost. */
  readonly renewalRetries?: number
  /**
   * TD-046 S3: how often an outcome commit that got no answer (Core unreachable: restarting,
   * reset, timeout) is retried, with a doubling delay from 250 ms capped at 2 s. Core answers an
   * identical retried commit with its first answer, and a claim it forgot (restart) with a refusal
   * the client reports as `lost`, so a retry never commits twice.
   */
  readonly commitRetries?: number
  readonly sleep?: (milliseconds: number) => Promise<void>
}

interface ClaimSession {
  readonly credential: RunnerClaimCredential
  readonly subject: RunnerRpcSubject
  readonly attestation: CoreReleaseVerificationAttestation | null
}

const subjectToWire = (subject: BrokerVerifiedSubject): RunnerRpcSubject => ({
  tenant_id: subject.tenantId,
  installation_id: subject.installationId,
  plugin_id: subject.pluginId,
  plugin_slug: subject.pluginSlug,
  actor: subject.actor,
  permission_epoch: subject.permissionEpoch,
  dispatch_id: subject.dispatchId,
  attempt_id: subject.attemptId,
})

const auditToWire = (event: BrokerAuditEvent): RunnerWireBrokerAudit => ({
  type: event.type,
  tenant_id: event.tenantId,
  installation_id: event.installationId,
  plugin_id: event.pluginId,
  actor_id: event.actorId,
  permission_epoch: event.permissionEpoch,
  dispatch_id: event.dispatchId,
  attempt_id: event.attemptId,
  request_id: event.requestId,
  method: event.method,
  ...(event.code === undefined ? {} : { code: event.code }),
})

const auditFromWire = (wire: RunnerWireBrokerAudit): BrokerAuditEvent => ({
  type: wire.type,
  tenantId: wire.tenant_id,
  installationId: wire.installation_id,
  pluginId: wire.plugin_id,
  actorId: wire.actor_id,
  permissionEpoch: wire.permission_epoch,
  dispatchId: wire.dispatch_id,
  attemptId: wire.attempt_id,
  requestId: wire.request_id,
  method: wire.method,
  ...(wire.code === undefined ? {} : { code: wire.code }),
})

const completionToWire = (completion: AttemptCompletion): RunnerWireCompletion => ({
  attempt_state: completion.attemptState,
  finished_at: completion.finishedAt.toISOString(),
  duration_ms: completion.durationMs,
  exit:
    completion.exit === null
      ? null
      : { code: completion.exit.code, signal: completion.exit.signal },
  result: completion.result,
  result_sha256: completion.resultSha256,
  result_bytes: completion.resultBytes,
  error: completion.error,
  cancellation_reason: completion.cancellationReason,
  retryable_hint: completion.retryableHint,
})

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

/** Any response that does not match the contract is a Core we cannot trust for this call. */
const expect = <T>(
  schema: { safeParse(value: unknown): { success: boolean; data?: T } },
  value: unknown
): T => {
  const parsed = schema.safeParse(value)
  if (!parsed.success || parsed.data === undefined) {
    throw new CoreRpcError('unreachable', 200, null, true, null, true)
  }
  return parsed.data
}

const isClaimRejected = (error: unknown): boolean =>
  error instanceof CoreRpcError && error.kind === 'refused' && error.code === 'claim_rejected'

const toJson = (value: unknown): JsonValue => JSON.parse(JSON.stringify(value ?? null)) as JsonValue

export const createCoreRpcRunnerPorts = (
  options: CoreRpcRunnerPortsOptions
): CoreRpcRunnerPorts => {
  const transport = new CoreRpcTransport(options)
  const renewalRetries = options.renewalRetries ?? 3
  const commitRetries = options.commitRetries ?? 8
  const sleep =
    options.sleep ??
    ((milliseconds: number) => new Promise<void>((r) => setTimeout(r, milliseconds)))
  const sessions = new Map<string, ClaimSession>()

  const session = (attemptId: string): ClaimSession => {
    const found = sessions.get(attemptId)
    if (found === undefined) throw new Error('No Core claim is held for this attempt.')
    return found
  }

  const call = (route: RunnerRpcRouteName, body: unknown, signal?: AbortSignal): Promise<unknown> =>
    transport.post(route, body, signal)

  /**
   * A port whose effect is on Core's side (storage transaction, Core commands): a failure after the
   * request may have been delivered cannot prove "no effect" and is indeterminate.
   */
  const effectful = async (
    route: RunnerRpcRouteName,
    body: unknown,
    signal: AbortSignal
  ): Promise<unknown> => {
    let response: unknown
    try {
      response = await call(route, body, signal)
    } catch (error) {
      if (
        error instanceof CoreRpcError &&
        (error.indeterminate || (error.kind === 'unreachable' && error.delivered))
      ) {
        throw new BrokerIndeterminateExecutionError()
      }
      throw error
    }
    try {
      return expect(RunnerBrokerResultResponseSchema, response).result
    } catch {
      throw new BrokerIndeterminateExecutionError()
    }
  }

  const repository: DispatchAttemptRepositoryPort = {
    claimNext: async ({ ownerId, leaseExpiresAt }) => {
      const response = expect(
        RunnerClaimNextResponseSchema,
        await call('claimNext', {
          runner_id: ownerId,
          requested_lease_expires_at: leaseExpiresAt.toISOString(),
        })
      )
      const wire = response.claim
      if (wire === null) return null
      const launch = wire.invocation.launch_authorization
      sessions.set(wire.credential.attempt_id, {
        credential: wire.credential,
        attestation: wire.release_attestation ?? null,
        subject: {
          tenant_id: wire.dispatch.tenant_id,
          installation_id: wire.dispatch.installation_id,
          plugin_id: wire.plugin_id,
          plugin_slug: launch.plugin_slug,
          actor: wire.invocation.actor,
          permission_epoch: wire.dispatch.permission_epoch,
          dispatch_id: wire.dispatch.id,
          attempt_id: wire.attempt.id,
        },
      })
      const claim: ClaimedAttempt = {
        claimToken: wire.credential.claim_token,
        dispatch: wire.dispatch,
        attempt: wire.attempt,
        dispatchEnvelope: wire.dispatch_envelope,
        invocation: wire.invocation,
        pluginId: wire.plugin_id,
        settingsSha256: wire.settings_sha256,
        installationMaximumConcurrent: wire.installation_maximum_concurrent,
        handlerConcurrencyKey: wire.handler_concurrency_key,
        scratchQuotaBytes: wire.scratch_quota_bytes,
        scratchQuotaFiles: wire.scratch_quota_files,
      }
      return claim
    },
    deferForConcurrency: async ({ claim }) => {
      const { credential } = session(claim.attempt.id)
      sessions.delete(claim.attempt.id)
      expect(RunnerDeferResponseSchema, await call('defer', { credential }))
    },
    markRunning: async ({ claim, startedAt }) => {
      const { credential } = session(claim.attempt.id)
      try {
        return expect(
          RunnerMarkRunningResponseSchema,
          await call('markRunning', { credential, started_at: startedAt.toISOString() })
        )
      } catch (error) {
        if (isClaimRejected(error)) {
          sessions.delete(claim.attempt.id)
          return { status: 'lost' as const }
        }
        throw error
      }
    },
    renewLease: async ({ claim, leaseExpiresAt }): Promise<LeaseRenewalResult> => {
      const found = sessions.get(claim.attempt.id)
      if (found === undefined) return { status: 'lost' }
      for (let attempt = 0; ; attempt += 1) {
        try {
          const renewed = expect(
            RunnerLeaseRenewResponseSchema,
            await call('renewLease', {
              credential: found.credential,
              requested_lease_expires_at: leaseExpiresAt.toISOString(),
            })
          )
          if (renewed.status === 'renewed') {
            return { status: 'renewed', leaseExpiresAt: new Date(renewed.lease_expires_at) }
          }
          if (renewed.status === 'lost') sessions.delete(claim.attempt.id)
          return renewed
        } catch (error) {
          if (isClaimRejected(error)) {
            sessions.delete(claim.attempt.id)
            return { status: 'lost' }
          }
          const overloaded =
            error instanceof CoreRpcError && error.kind === 'refused' && error.status === 503
          if (!overloaded || attempt >= renewalRetries) throw error
          await sleep(Math.min((error as CoreRpcError).retryAfterMs ?? 250, 1_000))
        }
      }
    },
  }

  const outcomes: AtomicOutcomePort = {
    commit: async ({ claim, proposedCompletion, resultEnvelope, requiredAudit }) => {
      const { credential } = session(claim.attempt.id)
      // One body for every try: Core recognises a retry by its canonical digest.
      const body = {
        credential,
        completion: completionToWire(proposedCompletion),
        result_envelope: resultEnvelope,
        required_audit: {
          type: requiredAudit.type,
          occurred_at: requiredAudit.occurredAt.toISOString(),
          details: requiredAudit.details,
        },
      }
      try {
        for (let attempt = 0; ; attempt += 1) {
          let response: unknown
          try {
            response = await call('commitOutcome', body)
          } catch (error) {
            if (isClaimRejected(error)) return { status: 'lost' }
            const unanswered = error instanceof CoreRpcError && error.kind === 'unreachable'
            if (!unanswered || attempt >= commitRetries) throw error
            await sleep(Math.min(250 * 2 ** attempt, 2_000))
            continue
          }
          const committed = expect(RunnerOutcomeCommitResponseSchema, response)
          if (committed.status === 'lost') return { status: 'lost' }
          return { status: committed.status, completion: completionFromWire(committed.completion) }
        }
      } finally {
        // Terminal either way: Core has killed the token, or it will refuse it from now on.
        sessions.delete(claim.attempt.id)
      }
    },
  }

  const audit: AuditPort = {
    record: async (event) => {
      // A lost lease killed the token: Core recorded the loss itself and refuses any further call.
      if (event.type === 'attempt.lease_lost') return
      const { credential } = session(event.attemptId)
      expect(
        RunnerAckResponseSchema,
        await call('appendAudit', {
          credential,
          event: {
            source: 'runner',
            type: event.type,
            occurred_at: event.occurredAt.toISOString(),
            details: event.details,
          },
        })
      )
    },
  }

  const logs: AttemptLogPort = {
    writeRedacted: async (input) => {
      const { credential } = session(input.attemptId)
      expect(
        RunnerAckResponseSchema,
        await call('appendLog', { credential, utf8: input.utf8, truncated: input.truncated })
      )
    },
  }

  const brokerBody = (subject: BrokerVerifiedSubject, extra: Record<string, unknown>) => ({
    credential: session(subject.attemptId).credential,
    subject: subjectToWire(subject),
    ...extra,
  })

  const storage = composeRpcStorageAuthority({
    resolveScope: async ({ subject, signal }) => {
      const response = expect(
        RunnerStorageScopeResponseSchema,
        await call('storageScope', brokerBody(subject, {}), signal)
      )
      return response.scope === null
        ? null
        : { scopeId: response.scope.scope_id, authorityRevision: response.scope.authority_revision }
    },
    query: async (input) => {
      // A read: a failure proves no write, so only a Core-declared indeterminate stays one.
      let response: unknown
      try {
        response = await call(
          'storageQuery',
          brokerBody(input.subject, {
            scope: {
              scope_id: input.scope.scopeId,
              authority_revision: input.scope.authorityRevision,
            },
            statement: input.statement,
            idempotency_key: input.idempotencyKey,
            ...(input.operationSequence === undefined
              ? {}
              : { operation_sequence: input.operationSequence }),
          }),
          input.signal
        )
      } catch (error) {
        if (error instanceof CoreRpcError && error.indeterminate && error.kind === 'refused') {
          throw new BrokerIndeterminateExecutionError()
        }
        throw error
      }
      return expect(RunnerBrokerResultResponseSchema, response).result
    },
    transaction: (input) =>
      effectful(
        'storageTransaction',
        brokerBody(input.subject, {
          scope: {
            scope_id: input.scope.scopeId,
            authority_revision: input.scope.authorityRevision,
          },
          transaction: input.transaction,
          idempotency_key: input.idempotencyKey,
          ...(input.operationSequence === undefined
            ? {}
            : { operation_sequence: input.operationSequence }),
        }),
        input.signal
      ),
  })

  const broker: CoreOwnedBrokerPortsOverRpc = {
    permissions: {
      reauthorize: async ({ subject, permission, signal }) => {
        const decision = expect(
          RunnerPermissionReauthorizeResponseSchema,
          await call('permissionsReauthorize', brokerBody(subject, { permission }), signal)
        )
        return {
          decision: decision.decision,
          tenantId: decision.tenant_id,
          installationId: decision.installation_id,
          pluginId: decision.plugin_id,
          actor: decision.actor,
          permissionEpoch: decision.permission_epoch,
          permission: decision.permission,
          declared: decision.declared,
          granted: decision.granted,
          revoked: decision.revoked,
        }
      },
    },
    storageScopes: storage.storageScopes,
    storage: storage.storage,
    secrets: {
      get: async ({ subject, key, signal }) => {
        const response = expect(
          RunnerSecretsGetResponseSchema,
          await call('secretsGet', brokerBody(subject, { key }), signal)
        )
        return response.secret
      },
    },
    core: {
      execute: (input) =>
        effectful(
          'coreExecute',
          brokerBody(input.subject, {
            method: input.method,
            input: input.input,
            idempotency_key: input.idempotencyKey,
          }),
          input.signal
        ),
    },
    audit: {
      record: async (event) => {
        const { credential } = session(event.attemptId)
        expect(
          RunnerAckResponseSchema,
          await call('appendAudit', {
            credential,
            event: { source: 'broker', audit: auditToWire(event) },
          })
        )
      },
    },
    idempotency: {
      /**
       * reserve -> run -> commit. A replay is answered from Core's committed record without running
       * the operation; a digest conflict is refused before it. Once the operation has run, the
       * commit must be proven: any failure to commit is indeterminate, never "no effect".
       */
      executeAndCommit: async ({
        key,
        record,
        recordSha256,
        signal,
        operation,
        requiredTerminalAudit,
      }) => {
        const held = session(requiredTerminalAudit.attemptId)
        const identity = { credential: held.credential, subject: held.subject }
        let reserved
        try {
          reserved = expect(
            RunnerIdempotencyReserveResponseSchema,
            await call(
              'idempotencyReserve',
              { ...identity, key, record_sha256: recordSha256, record: toJson(record) },
              signal
            )
          )
        } catch (error) {
          if (error instanceof CoreRpcError && error.code === 'idempotency_conflict') {
            throw new BrokerIdempotencyConflictError()
          }
          if (error instanceof CoreRpcError && error.indeterminate) {
            throw new BrokerIndeterminateExecutionError()
          }
          throw error
        }
        if (reserved.status === 'replayed') {
          return {
            status: 'replayed',
            recordSha256: reserved.record_sha256,
            result: { result: reserved.result.result, sensitiveValues: [] },
            terminalAudit: auditFromWire(reserved.terminal_audit) as typeof requiredTerminalAudit,
          }
        }
        const result = await operation()
        try {
          if (result.sensitiveValues.length > 0) throw new Error('Sensitive values never cross.')
          const committed = expect(
            RunnerIdempotencyCommitResponseSchema,
            await call(
              'idempotencyCommit',
              {
                ...identity,
                key,
                record_sha256: recordSha256,
                reservation_id: reserved.reservation_id,
                result: { result: toJson(result.result), sensitive_values: [] },
                terminal_audit: auditToWire(requiredTerminalAudit),
              },
              signal
            )
          )
          return {
            status: 'committed',
            recordSha256: committed.record_sha256,
            result: { result: committed.result.result, sensitiveValues: [] },
            terminalAudit: auditFromWire(committed.terminal_audit) as typeof requiredTerminalAudit,
          }
        } catch {
          throw new BrokerIndeterminateExecutionError()
        }
      },
    },
  }

  return {
    repository,
    audit,
    outcomes,
    logs,
    broker,
    activeClaims: () => sessions.size,
    releaseAttestation: (attestationId) => {
      for (const held of sessions.values()) {
        if (held.attestation?.attestation_id === attestationId) return held.attestation
      }
      return null
    },
  }
}
