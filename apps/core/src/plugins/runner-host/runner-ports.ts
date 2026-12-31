import type { BrokerPorts, RunnerSupervisorPorts } from '@sara/plugin-runner'

/**
 * `@sara/plugin-runner` exports its port *interfaces* only through `RunnerSupervisorPorts` and
 * `BrokerPorts`. Deep imports into the package (`@sara/plugin-runner/src/ports`) are rejected
 * unconditionally by `scripts/plugin-platform/boundary.mjs`, and widening the reviewed import graph
 * again would be a second trust-root review. Deriving the names from the two exported aggregates
 * costs nothing at runtime and keeps this host on the one seam that was reviewed.
 */
export type DispatchAttemptRepositoryPort = RunnerSupervisorPorts['repository']
export type ClaimedAttempt = NonNullable<
  Awaited<ReturnType<DispatchAttemptRepositoryPort['claimNext']>>
>
export type ClaimNextInput = Parameters<DispatchAttemptRepositoryPort['claimNext']>[0]
export type MarkRunningResult = Awaited<ReturnType<DispatchAttemptRepositoryPort['markRunning']>>
export type LeaseRenewalResult = Awaited<ReturnType<DispatchAttemptRepositoryPort['renewLease']>>

export type ReleaseBundleResolverPort = RunnerSupervisorPorts['releases']
export type RunnerLaunchAuthorization = Parameters<ReleaseBundleResolverPort['resolve']>[0]
export type AttestedPluginBundle = Awaited<ReturnType<ReleaseBundleResolverPort['resolve']>>

export type ConcurrencyPort = RunnerSupervisorPorts['concurrency']
export type RunnerConcurrencyRequest = Parameters<ConcurrencyPort['acquire']>[0]
export type RunnerConcurrencyLease = NonNullable<Awaited<ReturnType<ConcurrencyPort['acquire']>>>

export type HardQuotaScratchPort = RunnerSupervisorPorts['scratch']
export type ScratchAllocationInput = Parameters<HardQuotaScratchPort['allocateEnforced']>[0]
export type ScratchDirectory = Awaited<ReturnType<HardQuotaScratchPort['allocateEnforced']>>
export type ScratchUsage = Awaited<ReturnType<ScratchDirectory['measureUsage']>>

export type AuditPort = RunnerSupervisorPorts['audit']
export type RunnerAuditEvent = Parameters<AuditPort['record']>[0]

export type AtomicOutcomePort = RunnerSupervisorPorts['outcomes']
export type AtomicOutcomeInput = Parameters<AtomicOutcomePort['commit']>[0]
export type AttemptCompletion = AtomicOutcomeInput['proposedCompletion']

export type AttemptLogPort = RunnerSupervisorPorts['logs']
export type AttemptLogInput = Parameters<AttemptLogPort['writeRedacted']>[0]

export type PermissionReauthorizationPort = BrokerPorts['permissions']
export type PermissionReauthorizationInput = Parameters<
  PermissionReauthorizationPort['reauthorize']
>[0]
export type BrokerVerifiedSubject = PermissionReauthorizationInput['subject']
export type StorageScopeEligibilityPort = BrokerPorts['storageScopes']
export type StorageExecutionPort = BrokerPorts['storage']
export type SecretAccessPort = BrokerPorts['secrets']
export type DnsResolutionPort = BrokerPorts['dns']
export type NetworkExecutionPort = BrokerPorts['network']
export type CoreExecutionPort = BrokerPorts['core']
export type CoreExecutionInput = Parameters<CoreExecutionPort['execute']>[0]
export type BrokerAuditPort = BrokerPorts['audit']
export type BrokerAuditEvent = Parameters<BrokerAuditPort['record']>[0]
export type BrokerIdempotencyPort = BrokerPorts['idempotency']
export type BrokerIdempotencyInput = Parameters<BrokerIdempotencyPort['executeAndCommit']>[0]
export type BrokerIdempotencyOutcome = Awaited<
  ReturnType<BrokerIdempotencyPort['executeAndCommit']>
>
export type SensitiveValueContainmentPort = BrokerPorts['sensitiveValues']
