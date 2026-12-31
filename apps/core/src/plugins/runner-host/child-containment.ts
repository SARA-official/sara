import { createHash } from 'node:crypto'

import {
  DetachedNodeProcess,
  createSystemdScopeProcess,
  type RunnerSupervisorPorts,
  type ScopeLimits,
  type SystemdScopeContainmentConfig,
} from '@sara/plugin-runner'

/**
 * TD-046 S1: which process port the development runner host gives the supervisor.
 *
 * `SARA_PLUGIN_CHILD_CONTAINMENT` unset (or empty) keeps today's behaviour: a detached child in its
 * own process group, no kernel limits. `systemd-scope` puts every child in its own transient
 * systemd scope with memory/swap/tasks/CPU/runtime limits and cgroup.kill termination. Any other
 * value, and `systemd-scope` on a host that cannot provide it, throws: a requested boundary that is
 * not there is a refusal, never a silent fallback to the uncontained port.
 *
 * Scope names carry an owner key so that start-up reaps only this host's own leftovers. It is
 * `SARA_PLUGIN_CHILD_CONTAINMENT_OWNER` when set, otherwise derived from the working directory, so
 * two Core processes on one host (different release directories) never reap each other's children.
 * Scopes left by a runner that crashed under a different key still end at `RuntimeMaxSec`.
 */
export const CHILD_CONTAINMENT_ENV = 'SARA_PLUGIN_CHILD_CONTAINMENT'
export const CHILD_CONTAINMENT_OWNER_ENV = 'SARA_PLUGIN_CHILD_CONTAINMENT_OWNER'

export type ChildProcessPort = RunnerSupervisorPorts['process']

const MIB = 1024 * 1024

/** Kernel limits per plugin child. The V8 heap ceiling (256 MB default) stays the early warning. */
export const DEVELOPMENT_SCOPE_LIMITS: ScopeLimits = {
  memoryMaxBytes: 512 * MIB,
  tasksMax: 64,
  cpuQuotaPercent: 100,
  // Backstop above the 30 s invocation deadline plus the protocol's termination grace.
  runtimeMaxSec: 60,
}

export type ScopeProcessFactory = (
  config: SystemdScopeContainmentConfig
) => Promise<ChildProcessPort>

export interface ChildContainmentEnvironment {
  readonly env: Readonly<Record<string, string | undefined>>
  readonly nodeExecutable: string
  readonly cwd: string
}

export const containmentOwnerKey = (input: ChildContainmentEnvironment): string =>
  input.env[CHILD_CONTAINMENT_OWNER_ENV] ||
  `c${createHash('sha256').update(input.cwd).digest('hex').slice(0, 12)}`

let containedPort: Promise<ChildProcessPort> | null = null

/** Test seam: forget the memoized contained port. */
export const resetChildContainmentForTests = (): void => {
  containedPort = null
}

export const resolveChildProcessPort = async (
  input: ChildContainmentEnvironment = {
    env: process.env,
    nodeExecutable: process.execPath,
    cwd: process.cwd(),
  },
  factory: ScopeProcessFactory = createSystemdScopeProcess
): Promise<ChildProcessPort> => {
  const mode = input.env[CHILD_CONTAINMENT_ENV]
  if (mode === undefined || mode === '') return new DetachedNodeProcess(input.nodeExecutable)
  if (mode !== 'systemd-scope') {
    throw new Error(`${CHILD_CONTAINMENT_ENV} must be unset or "systemd-scope".`)
  }
  // One port per Core process: start-up reaping must run once, not under a concurrent run.
  containedPort ??= factory({
    nodeExecutable: input.nodeExecutable,
    unitPrefix: 'sara-plugin-',
    ownerKey: containmentOwnerKey(input),
    limits: DEVELOPMENT_SCOPE_LIMITS,
  }).catch((error: unknown) => {
    containedPort = null
    throw error
  })
  return containedPort
}
