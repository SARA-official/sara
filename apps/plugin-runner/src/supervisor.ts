import { createHash } from 'node:crypto'

import {
  AttemptRecordSchema,
  DispatchEnvelopeSchema,
  DispatchRecordSchema,
  PluginInvocationEnvelopeSchema,
  sha256CanonicalJson,
  serializedJsonBytes,
  type JsonValue,
  type PluginError,
  type PluginResultEnvelope,
} from '@sara/plugin-contracts'

import { attestEntrypoint } from './attestation'
import { createCapabilityBrokerRouter } from './brokers/router'
import { createBrokerInvocationContext, type BrokerPorts } from './brokers/types'
import { RunnerFault, asPluginError } from './fault'
import type {
  AtomicOutcomePort,
  AttemptCompletion,
  AttemptLogPort,
  AuditPort,
  CancellationReason,
  CapabilityBrokerPort,
  ClaimedAttempt,
  ClockPort,
  ConcurrencyPort,
  DispatchAttemptRepositoryPort,
  HardQuotaScratchPort,
  ProcessPort,
  ReleaseBundleResolverPort,
  RequiredTerminalAudit,
  RunnerConcurrencyLease,
  ScratchDirectory,
} from './ports'
import {
  DEFAULT_PLUGIN_MEMORY_LIMIT_MB,
  executeChildInvocation,
  PLUGIN_MEMORY_LIMIT_MB_MAX,
  PLUGIN_MEMORY_LIMIT_MB_MIN,
  type ChildExecutionOutcome,
} from './protocol'

export interface RunnerSupervisorConfig {
  readonly runnerId: string
  readonly nodeExecutable: string
  readonly leaseDurationMs: number
  readonly leaseRenewalMs: number
  readonly scratchCleanupAttempts: number
  readonly scratchCleanupDelayMs: number
  /**
   * OPS-702: V8 old-space heap ceiling (MB), injected into every plugin child as
   * `--max-old-space-size`. Runner-owned and trusted only -- it is never taken from plugin or
   * manifest input, and no plugin can see or influence it before its process starts.
   *
   * Optional; defaults to `DEFAULT_PLUGIN_MEMORY_LIMIT_MB` (256) when omitted. When provided, must
   * be an integer in [`PLUGIN_MEMORY_LIMIT_MB_MIN`, `PLUGIN_MEMORY_LIMIT_MB_MAX`] (32..2048); see
   * `protocol.ts` for the full scope of what this does and does not bound.
   */
  readonly memoryLimitMb?: number
}

export interface RunnerSupervisorPorts {
  readonly repository: DispatchAttemptRepositoryPort
  readonly releases: ReleaseBundleResolverPort
  readonly concurrency: ConcurrencyPort
  readonly broker: BrokerPorts
  readonly audit: AuditPort
  readonly outcomes: AtomicOutcomePort
  readonly logs: AttemptLogPort
  readonly clock: ClockPort
  readonly process: ProcessPort
  readonly scratch: HardQuotaScratchPort
}

export type RunOnceResult =
  | { readonly status: 'idle' | 'deferred' | 'claim_lost' }
  | {
      readonly status: 'completed'
      readonly dispatchId: string
      readonly attemptId: string
      readonly completion: AttemptCompletion
    }

const canonicalHash = (value: unknown): string =>
  sha256CanonicalJson(JSON.parse(JSON.stringify(value)) as JsonValue)

const equalJson = (left: unknown, right: unknown): boolean =>
  canonicalHash(left) === canonicalHash(right)

interface ComposedBrokerInvocation {
  readonly port: CapabilityBrokerPort
  destroy(): void
}

const beginBrokerInvocation = (
  ports: BrokerPorts,
  rawInvocation: ClaimedAttempt['invocation'],
  signal: AbortSignal
): ComposedBrokerInvocation => {
  const invocation = PluginInvocationEnvelopeSchema.parse(rawInvocation)
  const authorization = invocation.launch_authorization
  const router = createCapabilityBrokerRouter(ports)
  const context = createBrokerInvocationContext({
    tenantId: authorization.tenant_id,
    installationId: authorization.installation_id,
    pluginId: authorization.plugin_id,
    pluginSlug: authorization.plugin_slug,
    actor: invocation.actor,
    permissionSnapshot: invocation.permission_snapshot,
    dispatchId: invocation.dispatch_id,
    attemptId: invocation.attempt_id,
    idempotencyKey: invocation.idempotency_key,
    deadlineAt: invocation.deadline_at,
    signal,
  })
  let destroyed = false
  return {
    port: {
      handle: async (request, received) => {
        if (
          destroyed ||
          received.signal !== signal ||
          received.tenantId !== context.tenantId ||
          received.installationId !== context.installationId ||
          received.pluginId !== context.pluginId ||
          received.pluginSlug !== context.pluginSlug ||
          received.dispatchId !== context.dispatchId ||
          received.attemptId !== context.attemptId ||
          received.idempotencyKey !== context.idempotencyKey ||
          received.deadlineAt !== context.deadlineAt ||
          !equalJson(received.actor, context.actor) ||
          !equalJson(received.permissionSnapshot, context.permissionSnapshot)
        ) {
          throw new RunnerFault(
            'PLUGIN_PROTOCOL_INTEGRITY_INVALID',
            'Capability broker invocation context drifted.',
            false
          )
        }
        const outcome = await router.route(request, context)
        if (!outcome.accepted || outcome.response === null) {
          throw new RunnerFault(
            'PLUGIN_PROTOCOL_INTEGRITY_INVALID',
            'Private capability broker rejected a parsed runner request.',
            false
          )
        }
        return { response: outcome.response, sensitiveValues: outcome.sensitiveValues }
      },
    },
    destroy: () => {
      if (destroyed) return
      destroyed = true
      router.destroyInvocation(context)
    },
  }
}

export const assertClaimIntegrity = (claim: ClaimedAttempt, runnerId: string): void => {
  const dispatch = DispatchRecordSchema.safeParse(claim.dispatch)
  const attempt = AttemptRecordSchema.safeParse(claim.attempt)
  const envelope = DispatchEnvelopeSchema.safeParse(claim.dispatchEnvelope)
  const invocation = PluginInvocationEnvelopeSchema.safeParse(claim.invocation)
  if (
    !dispatch.success ||
    dispatch.data === undefined ||
    !attempt.success ||
    attempt.data === undefined ||
    !envelope.success ||
    envelope.data === undefined ||
    !invocation.success ||
    invocation.data === undefined
  ) {
    throw new RunnerFault(
      'PLUGIN_PROTOCOL_INTEGRITY_INVALID',
      'Repository returned a claim outside the public contracts.',
      false
    )
  }
  const record = dispatch.data
  const attemptRecord = attempt.data
  const canonical = envelope.data
  const launch = invocation.data.launch_authorization
  const permission = invocation.data.permission_snapshot
  const claimTokenHash = createHash('sha256').update(claim.claimToken, 'utf8').digest('hex')
  const identitiesMatch =
    record.state === 'claimed' &&
    attemptRecord.state === 'claimed' &&
    attemptRecord.claim_owner_id === runnerId &&
    attemptRecord.claim_token_sha256 === claimTokenHash &&
    attemptRecord.dispatch_id === record.id &&
    canonical.dispatch_id === record.id &&
    invocation.data.dispatch_id === record.id &&
    invocation.data.attempt_id === attemptRecord.id &&
    canonical.tenant_id === record.tenant_id &&
    launch.tenant_id === record.tenant_id &&
    canonical.installation_id === record.installation_id &&
    launch.installation_id === record.installation_id &&
    canonical.immutable_release_id === record.immutable_release_id &&
    launch.immutable_release_id === record.immutable_release_id &&
    canonical.plugin_version_id === record.plugin_version_id &&
    launch.plugin_version_id === record.plugin_version_id &&
    launch.plugin_id === claim.pluginId &&
    canonical.handler === record.handler &&
    invocation.data.handler_key === record.handler &&
    canonical.invocation_type === record.invocation_type &&
    invocation.data.invocation_type === record.invocation_type &&
    canonical.idempotency_requirement === record.idempotency_requirement &&
    invocation.data.idempotency_requirement === record.idempotency_requirement &&
    canonical.idempotency_key === record.idempotency_key &&
    invocation.data.idempotency_key === record.idempotency_key &&
    canonical.permission_epoch === record.permission_epoch &&
    permission.permission_epoch === record.permission_epoch &&
    record.capability_snapshot_sha256 === permission.snapshot_sha256 &&
    launch.permission_snapshot_sha256 === permission.snapshot_sha256 &&
    canonical.request_hash === record.request_hash &&
    canonical.input_sha256 === record.payload_sha256 &&
    sha256CanonicalJson(invocation.data.input) === record.payload_sha256 &&
    serializedJsonBytes(invocation.data.input) === record.payload_bytes &&
    invocation.data.deadline_at === canonical.deadline_at &&
    record.actor_id === invocation.data.actor.actor_id &&
    equalJson(canonical.actor, invocation.data.actor) &&
    equalJson(canonical.capability_scope, permission) &&
    equalJson(canonical.input, invocation.data.input) &&
    sha256CanonicalJson(invocation.data.settings) === claim.settingsSha256
  if (!identitiesMatch) {
    throw new RunnerFault(
      'PLUGIN_PROTOCOL_INTEGRITY_INVALID',
      'Claim identity, authority, or payload binding failed.',
      false
    )
  }
  if (!Number.isSafeInteger(claim.scratchQuotaBytes) || claim.scratchQuotaBytes < 1) {
    throw new RunnerFault('PLUGIN_SECURITY_VIOLATION', 'Scratch quota is invalid.', false)
  }
  if (!Number.isSafeInteger(claim.scratchQuotaFiles) || claim.scratchQuotaFiles < 1) {
    throw new RunnerFault('PLUGIN_SECURITY_VIOLATION', 'Scratch file quota is invalid.', false)
  }
}

const completionFromOutcome = (
  outcome: ChildExecutionOutcome,
  cancellationReason: Exclude<CancellationReason, 'requested_before_start'> | null
): { readonly completion: AttemptCompletion; readonly result: PluginResultEnvelope | null } => {
  const durationMs = Math.max(0, outcome.finishedAt.getTime() - outcome.startedAt.getTime())
  if (outcome.kind === 'cancelled' || cancellationReason !== null) {
    return {
      completion: {
        attemptState: 'cancelled',
        finishedAt: outcome.finishedAt,
        durationMs,
        exit: outcome.exit,
        result: null,
        resultSha256: null,
        resultBytes: null,
        error: {
          code: 'PLUGIN_DISPATCH_CANCELLED',
          message: 'Plugin invocation was cancelled.',
          retryable: false,
        },
        cancellationReason: cancellationReason ?? 'user_requested',
        retryableHint: false,
      },
      result: null,
    }
  }
  if (outcome.kind === 'result' && outcome.result.ok) {
    return {
      completion: {
        attemptState: 'succeeded',
        finishedAt: outcome.finishedAt,
        durationMs,
        exit: outcome.exit,
        result: outcome.result.result,
        resultSha256: sha256CanonicalJson(outcome.result.result),
        resultBytes: serializedJsonBytes(outcome.result.result),
        error: null,
        cancellationReason: null,
        retryableHint: false,
      },
      result: outcome.result,
    }
  }
  let error: PluginError
  if (outcome.kind === 'result') {
    if (outcome.result.ok) throw new Error('Successful result was already handled.')
    error = outcome.result.error
  } else {
    error = outcome.error
  }
  return {
    completion: {
      attemptState:
        outcome.kind === 'timed_out'
          ? 'timed_out'
          : outcome.kind === 'crashed'
            ? 'crashed'
            : 'failed',
      finishedAt: outcome.finishedAt,
      durationMs,
      exit: outcome.exit,
      result: null,
      resultSha256: null,
      resultBytes: null,
      error,
      cancellationReason: null,
      retryableHint: error.retryable,
    },
    result: outcome.kind === 'result' ? outcome.result : null,
  }
}

const outcomeFromExecutionFailure = (
  error: unknown,
  startedAt: Date,
  finishedAt: Date
): ChildExecutionOutcome => {
  const pluginError = asPluginError(error)
  return {
    kind:
      pluginError.code === 'PLUGIN_DISPATCH_CANCELLED'
        ? 'cancelled'
        : pluginError.code === 'PLUGIN_DISPATCH_TIMEOUT'
          ? 'timed_out'
          : pluginError.code === 'PLUGIN_RUNNER_CRASH'
            ? 'crashed'
            : 'protocol_error',
    error: pluginError,
    exit: null,
    startedAt,
    finishedAt,
  }
}

const terminalAudit = (completion: AttemptCompletion): RequiredTerminalAudit => ({
  type:
    completion.attemptState === 'cancelled'
      ? 'attempt.cancelled'
      : completion.attemptState === 'timed_out'
        ? 'attempt.timed_out'
        : completion.attemptState === 'failed' &&
            completion.error?.code === 'PLUGIN_SECURITY_VIOLATION'
          ? 'attempt.rejected'
          : 'attempt.completed',
  occurredAt: completion.finishedAt,
  details: {
    attempt_state: completion.attemptState,
    error_code: completion.error?.code ?? null,
    retryable_hint: completion.retryableHint,
  },
})

interface RuntimeMonitor {
  readonly cancellation: AbortController
  readonly stopped: AbortController
  readonly finished: Promise<void>
  readonly state: {
    lost: boolean
    cancellationReason: Exclude<CancellationReason, 'requested_before_start'> | null
    failure: PluginError | null
  }
}

const monitorRuntime = (
  config: RunnerSupervisorConfig,
  ports: RunnerSupervisorPorts,
  claim: ClaimedAttempt,
  concurrencyLease: RunnerConcurrencyLease,
  currentScratch: () => ScratchDirectory | null,
  shutdown: AbortSignal | undefined
): RuntimeMonitor => {
  const cancellation = new AbortController()
  const stopped = new AbortController()
  const state: RuntimeMonitor['state'] = {
    lost: false,
    cancellationReason: null,
    failure: null,
  }
  // TD-046 S3: the runner service's own shutdown cancels a running attempt as `system_shutdown`,
  // the same way a Core-requested cancellation does, so the committed outcome says why it ended.
  if (shutdown !== undefined) {
    const onShutdown = (): void => {
      if (stopped.signal.aborted || cancellation.signal.aborted) return
      state.cancellationReason = 'system_shutdown'
      cancellation.abort(new Error('Runner service is shutting down.'))
    }
    if (shutdown.aborted) onShutdown()
    else {
      shutdown.addEventListener('abort', onShutdown, { once: true })
      stopped.signal.addEventListener(
        'abort',
        () => shutdown.removeEventListener('abort', onShutdown),
        { once: true }
      )
    }
  }
  const finished = (async (): Promise<void> => {
    try {
      while (!stopped.signal.aborted) {
        await ports.clock.sleep(config.leaseRenewalMs, stopped.signal)
        const now = ports.clock.now()
        const leaseExpiresAt = new Date(now.getTime() + config.leaseDurationMs)
        const renewal = await ports.repository.renewLease({ claim, now, leaseExpiresAt })
        if (renewal.status === 'cancelled') {
          state.cancellationReason = renewal.reason
          cancellation.abort(new Error('Invocation cancellation requested.'))
          return
        }
        if (renewal.status === 'lost' || !(await concurrencyLease.renew(leaseExpiresAt))) {
          state.lost = true
          cancellation.abort(new Error('Claim lease lost.'))
          return
        }
        const scratch = currentScratch()
        if (scratch !== null) await scratch.measureUsage()
      }
    } catch (error) {
      if (!stopped.signal.aborted) {
        state.failure = asPluginError(error)
        cancellation.abort(error)
      }
    }
  })()
  return { cancellation, stopped, finished, state }
}

const retryCleanup = async (
  scratch: ScratchDirectory,
  config: RunnerSupervisorConfig,
  clock: ClockPort
): Promise<void> => {
  let lastError: unknown
  for (let attempt = 1; attempt <= config.scratchCleanupAttempts; attempt += 1) {
    try {
      await scratch.cleanup()
      return
    } catch (error) {
      lastError = error
      if (attempt < config.scratchCleanupAttempts) {
        await clock.sleep(config.scratchCleanupDelayMs)
      }
    }
  }
  throw new RunnerFault(
    'PLUGIN_RUNNER_CRASH',
    lastError === undefined ? 'Scratch cleanup failed.' : 'Scratch cleanup failed after retries.',
    true
  )
}

const releaseConcurrency = async (
  lease: RunnerConcurrencyLease,
  suppressFailure: boolean
): Promise<void> => {
  try {
    await lease.release()
  } catch (error) {
    if (!suppressFailure) throw error
  }
}

const preStartCancellation = (now: Date, reason: 'requested_before_start'): AttemptCompletion => ({
  attemptState: 'cancelled',
  finishedAt: now,
  durationMs: 0,
  exit: null,
  result: null,
  resultSha256: null,
  resultBytes: null,
  error: {
    code: 'PLUGIN_DISPATCH_CANCELLED',
    message: 'Plugin invocation was cancelled before start.',
    retryable: false,
  },
  cancellationReason: reason,
  retryableHint: false,
})

export class RunnerSupervisor {
  constructor(
    private readonly config: RunnerSupervisorConfig,
    private readonly ports: RunnerSupervisorPorts
  ) {
    if (
      !Number.isInteger(config.leaseDurationMs) ||
      !Number.isInteger(config.leaseRenewalMs) ||
      config.leaseDurationMs <= 0 ||
      config.leaseRenewalMs <= 0 ||
      config.leaseRenewalMs >= config.leaseDurationMs ||
      !Number.isInteger(config.scratchCleanupAttempts) ||
      config.scratchCleanupAttempts < 1 ||
      !Number.isInteger(config.scratchCleanupDelayMs) ||
      config.scratchCleanupDelayMs < 0
    ) {
      throw new Error('Runner lease and scratch cleanup configuration is invalid.')
    }
    if (
      config.memoryLimitMb !== undefined &&
      (!Number.isInteger(config.memoryLimitMb) ||
        config.memoryLimitMb < PLUGIN_MEMORY_LIMIT_MB_MIN ||
        config.memoryLimitMb > PLUGIN_MEMORY_LIMIT_MB_MAX)
    ) {
      throw new Error('Runner plugin memory limit configuration is invalid.')
    }
    if (typeof ports.scratch?.allocateEnforced !== 'function') {
      throw new Error('Runner requires a configured hard-quota scratch port.')
    }
  }

  /**
   * Claims and runs at most one attempt.
   *
   * @param options.shutdown TD-046 S3: when this signal aborts while the attempt runs, the child is
   *   cancelled and the outcome is committed as `cancelled` with reason `system_shutdown`. It does
   *   not stop the claim itself; a service stops calling `runOnce` to stop claiming.
   */
  async runOnce(options: { readonly shutdown?: AbortSignal } = {}): Promise<RunOnceResult> {
    const claimAt = this.ports.clock.now()
    const claim = await this.ports.repository.claimNext({
      ownerId: this.config.runnerId,
      now: claimAt,
      leaseExpiresAt: new Date(claimAt.getTime() + this.config.leaseDurationMs),
    })
    if (claim === null) return { status: 'idle' }
    assertClaimIntegrity(claim, this.config.runnerId)

    const concurrencyLease = await this.ports.concurrency.acquire({
      ownerId: this.config.runnerId,
      installationId: claim.dispatch.installation_id,
      handlerKey: claim.dispatch.handler,
      concurrencyKey: claim.handlerConcurrencyKey,
      maximumConcurrent: claim.installationMaximumConcurrent,
      leaseExpiresAt: new Date(claimAt.getTime() + this.config.leaseDurationMs),
    })
    if (concurrencyLease === null) {
      await this.ports.repository.deferForConcurrency({ claim, now: this.ports.clock.now() })
      return { status: 'deferred' }
    }

    let scratch: ScratchDirectory | null = null
    let scratchCleaning = false
    const monitor = monitorRuntime(
      this.config,
      this.ports,
      claim,
      concurrencyLease,
      () => (scratchCleaning ? null : scratch),
      options.shutdown
    )
    let cleanupFailed = false
    let scratchCleanupAttempted = false
    const cleanupScratch = async (): Promise<void> => {
      if (scratch === null) return
      scratchCleanupAttempted = true
      scratchCleaning = true
      try {
        await retryCleanup(scratch, this.config, this.ports.clock)
        scratch = null
      } catch (error) {
        cleanupFailed = true
        await this.ports.audit.record({
          type: 'attempt.cleanup_failed',
          occurredAt: this.ports.clock.now(),
          dispatchId: claim.dispatch.id,
          attemptId: claim.attempt.id,
          details: { retryable: true },
        })
        throw error
      } finally {
        scratchCleaning = false
      }
    }
    try {
      let entrypoint: Awaited<ReturnType<typeof attestEntrypoint>> | null = null
      let preparationError: unknown = null
      try {
        entrypoint = await attestEntrypoint(
          claim.invocation.launch_authorization,
          this.ports.releases,
          this.ports.clock
        )
        scratch = await this.ports.scratch.allocateEnforced({
          attemptId: claim.attempt.id,
          quotaBytes: claim.scratchQuotaBytes,
          quotaFiles: claim.scratchQuotaFiles,
        })
        await scratch.measureUsage()
      } catch (error) {
        preparationError = error
      }

      const startedAt = this.ports.clock.now()
      const running = await this.ports.repository.markRunning({ claim, startedAt })
      if (running.status === 'lost') return { status: 'claim_lost' }
      if (running.status === 'cancelled') {
        await cleanupScratch()
        monitor.stopped.abort(new Error('Pre-start cancellation settled.'))
        await monitor.finished
        const completion = preStartCancellation(this.ports.clock.now(), running.reason)
        const committed = await this.ports.outcomes.commit({
          claim,
          proposedCompletion: completion,
          resultEnvelope: null,
          requiredAudit: terminalAudit(completion),
        })
        if (committed.status === 'lost') return { status: 'claim_lost' }
        return {
          status: 'completed',
          dispatchId: claim.dispatch.id,
          attemptId: claim.attempt.id,
          completion: committed.completion,
        }
      }

      let outcome: ChildExecutionOutcome
      if (preparationError !== null || entrypoint === null || scratch === null) {
        const error = asPluginError(preparationError)
        outcome = {
          kind: 'protocol_error',
          error,
          exit: null,
          startedAt,
          finishedAt: this.ports.clock.now(),
        }
      } else {
        const invocationAbort = new AbortController()
        const brokerInvocation = beginBrokerInvocation(
          this.ports.broker,
          claim.invocation,
          invocationAbort.signal
        )
        const execution = (async (): Promise<ChildExecutionOutcome> => {
          try {
            return await executeChildInvocation({
              executable: this.config.nodeExecutable,
              entrypointPath: entrypoint.entrypointPath,
              bundleRoot: entrypoint.bundleRoot,
              scratchPath: scratch.path,
              invocation: claim.invocation,
              cancellationSignal: monitor.cancellation.signal,
              invocationAbort,
              process: this.ports.process,
              clock: this.ports.clock,
              broker: brokerInvocation.port,
              audit: this.ports.audit,
              logs: this.ports.logs,
              memoryLimitMb: this.config.memoryLimitMb ?? DEFAULT_PLUGIN_MEMORY_LIMIT_MB,
            })
          } finally {
            if (!invocationAbort.signal.aborted) {
              invocationAbort.abort(new Error('Runner invocation reached terminal cleanup.'))
            }
            brokerInvocation.destroy()
          }
        })()
        const startedAudit = this.ports.audit
          .record({
            type: 'attempt.started',
            occurredAt: startedAt,
            dispatchId: claim.dispatch.id,
            attemptId: claim.attempt.id,
            details: { immutable_release_id: claim.dispatch.immutable_release_id },
          })
          .then(
            () => ({ ok: true as const }),
            (error: unknown) => ({ ok: false as const, error })
          )
        try {
          outcome = await execution
        } catch (error) {
          outcome = outcomeFromExecutionFailure(error, startedAt, this.ports.clock.now())
        }
        const auditResult = await startedAudit
        if (!auditResult.ok) throw auditResult.error
      }
      if (scratch !== null) {
        try {
          await scratch.measureUsage()
        } catch (error) {
          outcome = {
            kind: 'protocol_error',
            error: asPluginError(error),
            exit: outcome.exit,
            startedAt: outcome.startedAt,
            finishedAt: this.ports.clock.now(),
          }
        }
        await cleanupScratch()
      }

      monitor.stopped.abort(new Error('Execution ready for atomic outcome.'))
      await monitor.finished
      if (monitor.state.lost) {
        await this.ports.audit.record({
          type: 'attempt.lease_lost',
          occurredAt: this.ports.clock.now(),
          dispatchId: claim.dispatch.id,
          attemptId: claim.attempt.id,
          details: {},
        })
        return { status: 'claim_lost' }
      }
      if (monitor.state.failure !== null) {
        outcome = {
          kind: 'protocol_error',
          error: monitor.state.failure,
          exit: outcome.exit,
          startedAt: outcome.startedAt,
          finishedAt: this.ports.clock.now(),
        }
      }

      const proposed = completionFromOutcome(outcome, monitor.state.cancellationReason)
      const committed = await this.ports.outcomes.commit({
        claim,
        proposedCompletion: proposed.completion,
        resultEnvelope: proposed.result,
        requiredAudit: terminalAudit(proposed.completion),
      })
      if (committed.status === 'lost') return { status: 'claim_lost' }
      return {
        status: 'completed',
        dispatchId: claim.dispatch.id,
        attemptId: claim.attempt.id,
        completion: committed.completion,
      }
    } finally {
      try {
        if (scratch !== null && !scratchCleanupAttempted) await cleanupScratch()
      } finally {
        if (!monitor.stopped.signal.aborted) {
          monitor.stopped.abort(new Error('Runner released attempt.'))
          await monitor.finished
        }
        await releaseConcurrency(concurrencyLease, cleanupFailed)
      }
    }
  }
}
