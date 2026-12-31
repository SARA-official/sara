import { RunnerConfigError, loadRunnerConfig, type RunnerServiceConfig } from './config'
import { SystemClock } from './clock'
import { join } from 'node:path'

import {
  ChildIdentityUnavailableError,
  createScratchReaper,
  resolveChildIdentity,
  type ChildIdentity,
} from './containment/child-identity'
import { createDelegatedCgroupProcess } from './containment/delegated-cgroup'
import {
  ChildContainmentUnavailableError,
  createSystemdScopeProcess,
  type ScopeLimits,
} from './containment/systemd-scope'
import { DetachedNodeProcess } from './node-process'
import type { ProcessPort } from './ports'
import { createCoreRpcRunnerPorts } from './service/core-client/client'
import { LocalConcurrency, LocalScratchSpace, createLocalBrokerPorts } from './service/local-ports'
import { CoreBoundReleaseResolver } from './service/release-resolver'
import {
  RunnerServiceLoop,
  type RunnerLogLevel,
  type RunnerLoopLogger,
} from './service/runner-loop'
import { RunnerSupervisor } from './supervisor'

/**
 * TD-046 S3: the plugin runner as its own process (PM2 `sara-plugin-runner-dev-preview`).
 *
 * It pulls claims from Core over the loopback runner RPC (`claims/next`), runs each through the
 * `RunnerSupervisor` in a child process (optionally inside a per-child systemd scope, S1), and
 * commits the outcome back to Core. It holds one credential -- its runner->Core service token --
 * and refuses to start (exit 78, EX_CONFIG) when its environment carries anything secret-shaped
 * besides it.
 *
 * IDENTITY (TD-046 S4): with `PLUGIN_RUNNER_CHILD_USER` and
 * `SARA_PLUGIN_CHILD_CONTAINMENT=delegated-cgroup` (the systemd unit in deploy/), every child runs
 * as that user in a runner-owned cgroup, and the runner itself runs as `sara-plugin-runner`.
 * Without them (S3 under PM2) the runner and its children run as whoever started it -- root on
 * dev-preview -- and the start log says so (`runner_identity_gap`). Announced at every start.
 */
const MIB = 1024 * 1024

/** Kernel limits per plugin child, as in Core's in-process host (S1). */
const SCOPE_LIMITS: ScopeLimits = {
  memoryMaxBytes: 512 * MIB,
  tasksMax: 64,
  cpuQuotaPercent: 100,
  runtimeMaxSec: 60,
}

const createLogger = (): RunnerLoopLogger => ({
  log: (level: RunnerLogLevel, event: string, fields = {}) => {
    process.stdout.write(
      `${JSON.stringify({ time: new Date().toISOString(), level, service: 'plugin-runner', event, ...fields })}\n`
    )
  },
})

/** The runner-owned placement gate, shipped beside `main.cjs` by scripts/build-service.mjs. */
const CHILD_PRELOAD = join(__dirname, 'child-preload.mjs')

const childProcessPort = async (
  config: RunnerServiceConfig,
  identity: ChildIdentity | null
): Promise<ProcessPort> => {
  if (config.containment.mode === 'delegated-cgroup') {
    return createDelegatedCgroupProcess({
      nodeExecutable: process.execPath,
      preloadPath: CHILD_PRELOAD,
      limits: SCOPE_LIMITS,
      childIdentity: identity,
    })
  }
  return config.containment.mode === 'systemd-scope'
    ? createSystemdScopeProcess({
        nodeExecutable: process.execPath,
        unitPrefix: 'sara-plugin-',
        ownerKey: config.containment.ownerKey,
        limits: SCOPE_LIMITS,
      })
    : new DetachedNodeProcess(process.execPath)
}

const main = async (): Promise<void> => {
  const logger = createLogger()
  let config: RunnerServiceConfig
  try {
    config = loadRunnerConfig(process.env)
  } catch (error) {
    if (error instanceof RunnerConfigError) {
      process.stderr.write(`${error.message}\n`)
      process.exit(78)
    }
    throw error
  }

  // Resolved once, by name, before anything else: a missing user or missing capabilities refuse
  // the start (exit 78) instead of falling back to running children as the runner.
  const identity = config.childUser === null ? null : await resolveChildIdentity(config.childUser)

  const clock = new SystemClock()
  const client = createCoreRpcRunnerPorts({
    baseUrl: config.coreBaseUrl,
    serviceToken: config.coreToken,
    requestTimeoutMs: config.coreTimeoutMs,
  })
  const supervisor = new RunnerSupervisor(
    {
      runnerId: config.runnerId,
      nodeExecutable: process.execPath,
      leaseDurationMs: config.leaseDurationMs,
      leaseRenewalMs: config.leaseRenewalMs,
      scratchCleanupAttempts: 3,
      scratchCleanupDelayMs: 50,
      ...(config.memoryLimitMb === undefined ? {} : { memoryLimitMb: config.memoryLimitMb }),
    },
    {
      repository: client.repository,
      releases: new CoreBoundReleaseResolver(config.bundleRoot, (id) =>
        client.releaseAttestation(id)
      ),
      concurrency: new LocalConcurrency(),
      broker: { ...client.broker, ...createLocalBrokerPorts(clock) },
      audit: client.audit,
      outcomes: client.outcomes,
      logs: client.logs,
      clock,
      process: await childProcessPort(config, identity),
      scratch: new LocalScratchSpace(
        config.scratchRoot,
        identity === null
          ? null
          : { gid: identity.gid, reap: createScratchReaper(identity, process.execPath) }
      ),
    }
  )
  const loop = new RunnerServiceLoop({
    supervisor,
    maxConcurrentInvocations: config.maxConcurrentInvocations,
    idlePollMs: config.idlePollMs,
    logger,
  })

  let stopping = false
  const stop = (signal: string): void => {
    if (stopping) return
    stopping = true
    logger.log('info', 'signal_received', { signal })
    void loop
      .stop({ drainTimeoutMs: config.drainTimeoutMs, cancelGraceMs: config.cancelGraceMs })
      .then((result) => {
        logger.log(result.forced ? 'warn' : 'info', 'runner_stopped', { ...result })
        process.exit(result.forced ? 1 : 0)
      })
  }
  process.once('SIGTERM', () => stop('SIGTERM'))
  process.once('SIGINT', () => stop('SIGINT'))

  if (identity === null) {
    logger.log('warn', 'runner_identity_gap', {
      uid: process.getuid?.() ?? null,
      statement:
        'The runner is a separate process; its plugin children run as the runner uid. ' +
        'Identity separation (TD-046 S4) is not configured.',
    })
  } else {
    logger.log('info', 'runner_identity_separated', {
      runner_uid: process.getuid?.() ?? null,
      child_user: identity.user,
      child_uid: identity.uid,
      child_gid: identity.gid,
    })
  }
  loop.start()
  logger.log('info', 'runner_started', {
    runner_id: config.runnerId,
    core_base_url: config.coreBaseUrl,
    bundle_root: config.bundleRoot,
    max_concurrent_invocations: config.maxConcurrentInvocations,
    child_containment: config.containment.mode,
    lease_duration_ms: config.leaseDurationMs,
    drain_timeout_ms: config.drainTimeoutMs,
  })
}

main().catch((error: unknown) => {
  // Containment and identity refusals name rules and paths only, never environment values; they
  // are configuration errors (EX_CONFIG), so the unit's RestartPreventExitStatus=78 stops a loop.
  if (
    error instanceof ChildIdentityUnavailableError ||
    error instanceof ChildContainmentUnavailableError
  ) {
    process.stderr.write(`${error.message}\n`)
    process.exit(78)
  }
  process.stderr.write(
    `Plugin runner failed to start: ${error instanceof Error ? error.name : 'unknown error'}\n`
  )
  process.exit(1)
})
