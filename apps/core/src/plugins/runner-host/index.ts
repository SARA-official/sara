import { randomBytes } from 'node:crypto'

import type { JsonValue } from '@sara/plugin-contracts'
import {
  RunnerSupervisor,
  SystemClock,
  type RunOnceResult,
  type RunnerSupervisorConfig,
  type BrokerPorts,
  type TrustedStorageAuthority,
} from '@sara/plugin-runner'

import {
  InMemoryAtomicOutcome,
  InProcessConcurrency,
  ProcessLogAttemptLog,
  ProcessLogRunnerAudit,
} from './attempt-ports'
import { createDevelopmentBrokerPorts } from './broker-ports'
import type { PermissionStoreQueryable } from '../permissions/effective-grants'

import type { InstallationRunnerAuthority } from './installation-authority'

import { resolveChildProcessPort } from './child-containment'
import {
  buildDevelopmentClaim,
  developmentStandInGrants,
  resolveClaimGrants,
  type ClaimInvocationType,
} from './claim'
import { InMemoryDispatchAttemptRepository } from './dispatch-repository'
import {
  DEVELOPMENT_RUNNER_ID,
  DevelopmentReleaseBundleResolver,
  MVP_LIGHT_PROBE_PLUGIN,
  loadDevelopmentPluginRelease,
  loadStoredPluginRelease,
  type DevelopmentPluginIdentity,
} from './release-bundle'
import { DevelopmentScratchSpace } from './scratch'
import { announceStandIn } from './stub-announcement'

const SUPERVISOR_CONFIG: RunnerSupervisorConfig = {
  runnerId: DEVELOPMENT_RUNNER_ID,
  nodeExecutable: process.execPath,
  leaseDurationMs: 30_000,
  leaseRenewalMs: 5_000,
  scratchCleanupAttempts: 3,
  scratchCleanupDelayMs: 50,
}
const INVOCATION_DEADLINE_MS = 30_000
const SCRATCH_QUOTA_BYTES = 8 * 1024 * 1024
const SCRATCH_QUOTA_FILES = 256

export interface DevelopmentPluginRun {
  readonly pluginSlug: string
  readonly handlerKey: string
  readonly runnerId: string
  readonly outcome: RunOnceResult
}

/**
 * Runs one development plugin once, in a child process, and returns what the supervisor committed.
 *
 * The plugin is a parameter, not a constant: `identity` carries the slug, version, handler key,
 * bundle entrypoint and the record identifiers the runner asserts the claim against, so a second
 * plugin reaches the runtime through this exact path rather than through a second one (DEV-401).
 * Nothing below branches on which plugin it is: the composition, the claim, the resolver and the
 * supervisor are the same for every one, which is the property the generic path is supposed to
 * have.
 *
 * **The supervisor runs inside Core's own process.** `docs/milestones/17-plugins.md:180-187`
 * requires plugin execution under a dedicated low-privilege OS user with no read access to Core's
 * secrets, source, or deploy keys. There is no second OS user here, so that boundary is not
 * weakened — it is structurally absent: the code path driving the supervisor is the same process
 * that holds Core's database credentials, JWT signing keys and deploy configuration. The child
 * itself is spawned detached with a fixed environment that carries none of them, which is the only
 * part of the isolation that is real.
 * With `SARA_PLUGIN_CHILD_CONTAINMENT=systemd-scope` (TD-046 S1, opt-in) the child additionally runs
 * in its own kernel-limited systemd scope — memory, swap, tasks, CPU, runtime, cgroup.kill — which
 * bounds the child; it does not give the supervisor a separate identity. Recorded as TD-046, whose repayment is the runner running as
 * a separate service under its own OS user.
 */
export interface DevelopmentPluginRunOptions {
  /**
   * A tenant-context connection to the PLAT-106 permission store. When present, the claim is issued
   * against the installation's effective grants and refused when the installation has no row. When
   * absent, the announced development stand-in grants (epoch 1, no scopes) are used.
   */
  readonly permissionStore?: PermissionStoreQueryable
  readonly actorId?: string | null
  /**
   * PLAT-104 S4: the storage authority from `composePluginStorageBroker`
   * (`plugins/storage/composition.ts`). Absent, storage stays refused. Present, storage calls are
   * still subject to the host's permission reauthorization port, which denies unless
   * `installation` (S5) composes the store-backed one.
   */
  readonly storage?: TrustedStorageAuthority
  /**
   * PLAT-104 S5: a run against a REAL installation row (`composeInstallationRunnerAuthority`).
   * Supplies the claim's grants (unless `permissionStore` is given), the storage authority (unless
   * `storage` is given) and the store-backed permission reauthorization port -- deny wins, epoch
   * equality -- in place of the always-deny stand-in. The identity's ids must be that row's.
   */
  readonly installation?: InstallationRunnerAuthority
  /**
   * D2: the bundle-store directory of the installed release (`<store>/sha256/<bundleSha256>`).
   * Absent, the plugin's source-tree bundle is used, as before.
   */
  readonly bundleRoot?: string
  /** PLG-L02: the installation's effective settings, delivered as `invocation.settings`. */
  readonly settings?: Readonly<Record<string, JsonValue>>
  /** PLG-L02: the installation's secret port bound to this run (see `broker-ports.ts`). */
  readonly secrets?: BrokerPorts['secrets']
  /** PLG-L04: the installation's DNS + egress ports behind its `sites` allowlist. */
  readonly network?: Pick<BrokerPorts, 'dns' | 'network'>
  /** T2: the claim's invocation type; `'test'` unless the caller names another. */
  readonly invocationType?: ClaimInvocationType
}

export const runDevelopmentPluginOnce = async (
  identity: DevelopmentPluginIdentity,
  input: JsonValue,
  options: DevelopmentPluginRunOptions = {}
): Promise<DevelopmentPluginRun> => {
  announceStandIn(
    'RunnerSupervisor composed inside the Core process',
    "process ownership — no dedicated low-privilege OS user exists, so Core's secrets are reachable from the code path driving the supervisor",
    {
      core_process_id: process.pid,
      dedicated_runner_user: null,
      plugin_slug: identity.slug,
    }
  )
  const permissionStore =
    options.permissionStore ?? options.installation?.permissionStoreFor(identity.ids.tenant)
  const grants =
    permissionStore === undefined
      ? developmentStandInGrants(identity)
      : await resolveClaimGrants(permissionStore, identity, options.actorId ?? null)
  const release =
    options.bundleRoot === undefined
      ? await loadDevelopmentPluginRelease(identity)
      : await loadStoredPluginRelease(identity, options.bundleRoot)
  // TD-046 S1: opt-in kernel containment; throws (no fallback) when requested but unavailable.
  const childProcess = await resolveChildProcessPort()
  const clock = new SystemClock()
  const claim = buildDevelopmentClaim({
    release,
    input,
    now: clock.now(),
    runnerId: SUPERVISOR_CONFIG.runnerId,
    claimToken: randomBytes(32).toString('hex'),
    leaseDurationMs: SUPERVISOR_CONFIG.leaseDurationMs,
    deadlineMs: INVOCATION_DEADLINE_MS,
    scratchQuotaBytes: SCRATCH_QUOTA_BYTES,
    scratchQuotaFiles: SCRATCH_QUOTA_FILES,
    grants,
    actorUserId: options.actorId ?? null,
    ...(options.settings === undefined ? {} : { settings: options.settings }),
    ...(options.invocationType === undefined ? {} : { invocationType: options.invocationType }),
  })
  const supervisor = new RunnerSupervisor(SUPERVISOR_CONFIG, {
    repository: new InMemoryDispatchAttemptRepository(claim),
    releases: new DevelopmentReleaseBundleResolver(release),
    concurrency: new InProcessConcurrency(),
    broker: createDevelopmentBrokerPorts(clock, {
      storage: options.storage ?? options.installation?.storage,
      permissions: options.installation?.permissionReauthorization,
      ...(options.secrets === undefined ? {} : { secrets: options.secrets }),
      ...(options.network === undefined ? {} : { network: options.network }),
    }),
    audit: new ProcessLogRunnerAudit(),
    outcomes: new InMemoryAtomicOutcome(),
    logs: new ProcessLogAttemptLog(),
    clock,
    process: childProcess,
    scratch: new DevelopmentScratchSpace(),
  })
  return {
    pluginSlug: identity.slug,
    handlerKey: identity.handlerKey,
    runnerId: SUPERVISOR_CONFIG.runnerId,
    outcome: await supervisor.runOnce(),
  }
}

/**
 * Runs the MVP-light probe, which is what the Core route invokes. Kept as its own export so the
 * route's behaviour is unchanged by the generic path above.
 */
export const runPluginProbeOnce = async (input: JsonValue): Promise<DevelopmentPluginRun> =>
  runDevelopmentPluginOnce(MVP_LIGHT_PROBE_PLUGIN, input)
