import {
  AttemptRecordSchema,
  DispatchEnvelopeSchema,
  DispatchRecordSchema,
  type CapabilityRpcRequestV1,
  type CapabilityRpcResponse,
  type CoreReleaseVerificationAttestation,
  type JsonValue,
  type PluginActorContext,
  type PluginError,
  type PluginInvocationEnvelope,
  type PluginResultEnvelope,
  type RunnerLaunchAuthorization,
} from '@sara/plugin-contracts'

export type AttemptRecord = ReturnType<typeof AttemptRecordSchema.parse>
export type DispatchEnvelope = ReturnType<typeof DispatchEnvelopeSchema.parse>
export type DispatchRecord = ReturnType<typeof DispatchRecordSchema.parse>
export type ProcessTerminationSignal = 'SIGTERM' | 'SIGKILL'

export interface ClockPort {
  now(): Date
  sleep(milliseconds: number, signal?: AbortSignal): Promise<void>
}

export interface ScratchUsage {
  readonly bytes: number
  readonly files: number
}

export interface ScratchDirectory {
  readonly path: string
  /** Defense-in-depth telemetry only; this is not the hard quota boundary. */
  measureUsage(): Promise<ScratchUsage>
  cleanup(): Promise<void>
}

/**
 * Required production trust boundary. `allocateEnforced` must establish hard byte and inode/file
 * limits before it resolves. This package intentionally supplies no production implementation or
 * fallback allocator; sampling-only allocators must not implement this port.
 */
export interface HardQuotaScratchPort {
  allocateEnforced(input: {
    readonly attemptId: string
    readonly quotaBytes: number
    readonly quotaFiles: number
  }): Promise<ScratchDirectory>
}

export interface ChildInputPort {
  write(bytes: Uint8Array): Promise<void>
  end(): Promise<void>
  abort(reason: Error): void
}

export interface ChildOutputPort extends AsyncIterable<Uint8Array> {
  /** Must settle active iterators before resolving. */
  close(): Promise<void>
}

export interface ChildExit {
  readonly code: number | null
  readonly signal: 'SIGTERM' | 'SIGKILL' | 'SIGINT' | 'SIGQUIT' | 'SIGABRT' | 'SIGSEGV' | null
}

/**
 * TD-046 S1: kernel evidence about one contained child, available once `wait()` has resolved.
 * Only a kernel-bound containment implementation (a per-child cgroup) supplies it.
 */
export interface ChildContainmentEvidence {
  /** `systemd-scope` (S1, root runner) or `delegated-cgroup` (S4, runner-owned subtree). */
  readonly mechanism: 'systemd-scope' | 'delegated-cgroup'
  /** The scope unit (systemd-scope) or the child cgroup path under the delegated root. */
  readonly unit: string
  /** The scope's cgroup was observed while the child ran. Diagnostic only. */
  readonly established: boolean
  /** Highest `oom_kill` counter read from the scope's `memory.events`; null when never readable. */
  readonly oomKills: number | null
  /** Highest `max` counter read from the scope's `pids.events`; null when never readable. */
  readonly tasksLimitHits: number | null
  /** True only when the scope's cgroup held no process and the unit was gone before `wait()`. */
  readonly settled: boolean
}

export interface ChildContainmentPort {
  evidence(): Promise<ChildContainmentEvidence>
}

export interface ChildProcessHandle {
  readonly pid: number
  readonly input: ChildInputPort
  readonly resultOutput: ChildOutputPort
  readonly logOutput: ChildOutputPort
  readonly capabilityRequests: ChildOutputPort
  readonly capabilityResponses: ChildInputPort
  wait(): Promise<ChildExit>
  killProcessGroup(signal: ProcessTerminationSignal): void
  /**
   * Optional and additive: absent for the uncontained `DetachedNodeProcess`. When present, the
   * protocol classifies memory faults from the kernel counter only and refuses to settle an
   * attempt whose containment did not prove that no descendant remains.
   */
  readonly containment?: ChildContainmentPort
}

export interface ChildSpawnRequest {
  readonly executable: string
  readonly arguments: readonly string[]
  readonly cwd: string
  readonly environment: Readonly<Record<string, string>>
}

export interface ProcessPort {
  spawn(request: ChildSpawnRequest): ChildProcessHandle
}

/** Resolver output is authoritative only after all four literal attestations are true. */
export interface AttestedPluginBundle {
  readonly rootPath: string
  readonly immutableReleaseId: string
  readonly bundleSha256: string
  readonly contentTreeSha256: string
  readonly manifestSha256: string
  readonly releaseVerificationAttestation: CoreReleaseVerificationAttestation
  readonly backendEntrypoint: string
  readonly backendEntrypointSha256: string
  readonly reviewed: true
  readonly signatureVerified: true
  readonly integrityVerified: true
  readonly immutable: true
}

export interface ReleaseBundleResolverPort {
  resolve(authorization: RunnerLaunchAuthorization): Promise<AttestedPluginBundle>
}

export interface RunnerConcurrencyRequest {
  readonly ownerId: string
  readonly installationId: string
  readonly handlerKey: string
  readonly concurrencyKey: string | null
  readonly maximumConcurrent: number
  readonly leaseExpiresAt: Date
}

export interface RunnerConcurrencyLease {
  readonly id: string
  renew(leaseExpiresAt: Date): Promise<boolean>
  release(): Promise<void>
}

export interface ConcurrencyPort {
  acquire(request: RunnerConcurrencyRequest): Promise<RunnerConcurrencyLease | null>
}

export type CancellationReason =
  | 'requested_before_start'
  | 'user_requested'
  | 'release_revoked'
  | 'installation_disabled'
  | 'system_shutdown'

export type LeaseRenewalResult =
  | { readonly status: 'renewed'; readonly leaseExpiresAt: Date }
  | {
      readonly status: 'cancelled'
      readonly reason: Exclude<CancellationReason, 'requested_before_start'>
    }
  | { readonly status: 'lost' }

export interface ClaimedAttempt {
  readonly claimToken: string
  readonly dispatch: DispatchRecord
  readonly attempt: AttemptRecord
  readonly dispatchEnvelope: DispatchEnvelope
  readonly invocation: PluginInvocationEnvelope
  readonly pluginId: string
  readonly settingsSha256: string
  readonly installationMaximumConcurrent: number
  readonly handlerConcurrencyKey: string | null
  readonly scratchQuotaBytes: number
  readonly scratchQuotaFiles: number
}

export interface AttemptCompletion {
  readonly attemptState: 'succeeded' | 'failed' | 'timed_out' | 'crashed' | 'cancelled'
  readonly finishedAt: Date
  readonly durationMs: number
  readonly exit: ChildExit | null
  readonly result: JsonValue | null
  readonly resultSha256: string | null
  readonly resultBytes: number | null
  readonly error: PluginError | null
  readonly cancellationReason: CancellationReason | null
  /** Track A owns scheduling and dead-letter state; this is evidence, not a transition decision. */
  readonly retryableHint: boolean
}

export interface DispatchAttemptRepositoryPort {
  claimNext(input: {
    readonly ownerId: string
    readonly now: Date
    readonly leaseExpiresAt: Date
  }): Promise<ClaimedAttempt | null>
  deferForConcurrency(input: { readonly claim: ClaimedAttempt; readonly now: Date }): Promise<void>
  markRunning(input: {
    readonly claim: ClaimedAttempt
    readonly startedAt: Date
  }): Promise<
    | { readonly status: 'running' }
    | { readonly status: 'cancelled'; readonly reason: 'requested_before_start' }
    | { readonly status: 'lost' }
  >
  renewLease(input: {
    readonly claim: ClaimedAttempt
    readonly now: Date
    readonly leaseExpiresAt: Date
  }): Promise<LeaseRenewalResult>
}

export interface CapabilityBrokerContext {
  readonly tenantId: string
  readonly installationId: string
  readonly pluginId: string
  readonly pluginSlug: string
  readonly dispatchId: string
  readonly attemptId: string
  readonly actor: PluginActorContext
  readonly idempotencyKey: string | null
  readonly deadlineAt: string
  readonly permissionSnapshot: PluginInvocationEnvelope['permission_snapshot']
  readonly signal: AbortSignal
}

export interface CapabilityBrokerResult {
  readonly response: CapabilityRpcResponse
  /**
   * Exact secret plaintexts issued by the broker for this request: non-empty only for a
   * successful `secrets.get.v1`, whose child-visible response stays strictly the reference.
   * The runner arms its child-session redaction fence from this array; never persist or log it.
   */
  readonly sensitiveValues: readonly string[]
}

export interface CapabilityBrokerPort {
  handle(
    request: CapabilityRpcRequestV1,
    context: CapabilityBrokerContext
  ): Promise<CapabilityBrokerResult>
}

export interface AttemptLogPort {
  writeRedacted(input: {
    readonly dispatchId: string
    readonly attemptId: string
    readonly utf8: string
    readonly truncated: boolean
  }): Promise<void>
}

export interface RunnerAuditEvent {
  readonly type:
    | 'attempt.started'
    | 'attempt.lease_lost'
    | 'attempt.cleanup_failed'
    | 'capability.requested'
    | 'capability.responded'
    | 'capability.containment_failed'
  readonly occurredAt: Date
  readonly dispatchId: string
  readonly attemptId: string
  readonly details: Readonly<Record<string, JsonValue>>
}

export interface AuditPort {
  record(event: RunnerAuditEvent): Promise<void>
}

export interface RequiredTerminalAudit {
  readonly type:
    | 'attempt.completed'
    | 'attempt.cancelled'
    | 'attempt.timed_out'
    | 'attempt.rejected'
  readonly occurredAt: Date
  readonly details: Readonly<Record<string, JsonValue>>
}

/**
 * Implementations must atomically arbitrate pending cancellation, persist attempt/dispatch state,
 * persist or enqueue the result, and append the required audit event. Track A owns all retry/DLQ
 * decisions. A rejected/lost claim must perform none of those writes.
 */
export interface AtomicOutcomePort {
  commit(input: {
    readonly claim: ClaimedAttempt
    readonly proposedCompletion: AttemptCompletion
    readonly resultEnvelope: PluginResultEnvelope | null
    readonly requiredAudit: RequiredTerminalAudit
  }): Promise<
    | { readonly status: 'committed'; readonly completion: AttemptCompletion }
    | { readonly status: 'cancelled'; readonly completion: AttemptCompletion }
    | { readonly status: 'lost' }
  >
}
