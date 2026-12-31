/**
 * The package root exposes the supervisor and the port types a **development** composition needs.
 * It does not make production composition available.
 *
 * The four prerequisites this file previously named as blocking any export — authenticated Core,
 * hard-quota scratch, storage-authority, and process ownership — are **still unmet**. Nothing here
 * satisfies them:
 *
 * - `supervisor.ts` still refuses to construct without a scratch port exposing `allocateEnforced`,
 *   and `brokers/storage-policy.ts` still refuses an uncomposed storage authority. Both guards are
 *   unchanged. A development host satisfies them by composing an adapter, never by relaxing them.
 * - **Process ownership is not addressed by this file at all.** A consumer that constructs the
 *   supervisor inside its own process gets no separate OS user, so
 *   `docs/milestones/17-plugins.md:180-187` — plugin execution under a dedicated low-privilege
 *   identity with no read access to Core secrets, source, or deploy keys — is not weakened but
 *   **structurally absent**. Recorded as debt (TD-046) with its repayment designed, not implicit.
 *
 * Authority-bearing internals remain unreachable from outside this package: the reviewed import
 * graph in `scripts/plugin-platform/boundary.mjs` still governs what this root may reach, and a
 * deep import of any internal module is rejected regardless of that graph. **Production composition
 * remains ungoverned and out of scope.** Reviewed under PLG-002 on 2026-08-17.
 */
export { RunnerSupervisor } from './supervisor'
export type { RunnerSupervisorConfig, RunnerSupervisorPorts, RunOnceResult } from './supervisor'
export type {
  BrokerPorts,
  BrokerVerifiedSubject,
  StorageExecutionPort,
  StorageScope,
  StorageScopeEligibilityPort,
} from './brokers/types'
// PLAT-104 S4: the storage-authority mint. Re-exported here because the package root is the only
// seam Core may import; which Core file may name it is fixed by the STORAGE_AUTHORITY_MINT rule in
// scripts/plugin-platform/boundary.mjs (only apps/core/src/plugins/storage/composition.ts).
export { composeTrustedStorageAuthority } from './brokers/storage-policy'
export type { TrustedStorageAuthority } from './brokers/storage-policy'
export { SystemClock } from './clock'
export { DetachedNodeProcess } from './node-process'
// TD-046 S1: kernel-bound containment for plugin children (per-child systemd scope + cgroup v2).
// Opt-in only; the factory proves the host before returning and has no uncontained fallback.
export {
  ChildContainmentUnavailableError,
  createSystemdScopeProcess,
} from './containment/systemd-scope'
export type {
  ScopeLimits,
  SystemdScopeContainmentConfig,
  SystemdScopeProcessPort,
} from './containment/systemd-scope'
// TD-046 S2: the supervisor's and the Core-owned broker ports served by Core over the loopback
// runner RPC (`@sara/plugin-contracts` runner-rpc). The storage ports it returns are minted inside
// this package (`service/core-client/storage.ts`); the runner still needs its local ports (release
// resolution, scratch, process, concurrency, clock, DNS, egress, sensitive-value fence).
export { CoreRpcError } from './service/core-client/transport'
export { createCoreRpcRunnerPorts } from './service/core-client/client'
export type {
  CoreOwnedBrokerPortsOverRpc,
  CoreRpcRunnerPorts,
  CoreRpcRunnerPortsOptions,
} from './service/core-client/client'
