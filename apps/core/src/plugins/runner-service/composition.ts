import {
  createRunnerRpcService,
  type RunnerRpcService,
  type RunnerServiceAuditSink,
} from './rpc-service'
import { InMemoryRunnerWorkQueue } from './work-queue'

/**
 * TD-046 S3: where the development plugin runner runs.
 *
 * - unset, empty or `in-process` (the default, unchanged behaviour): the Core route composes the
 *   supervisor inside Core's own process, exactly as before S3.
 * - `external`: the route enqueues the run on the work feed below and awaits the outcome a
 *   separate runner process (`apps/plugin-runner`, PM2 `sara-plugin-runner-dev-preview`) commits
 *   over the loopback runner RPC.
 *
 * Any other value is a configuration mistake and the route refuses (`503`) rather than guessing.
 * Neither mode lifts the production refusal of the route: that is a separate owner decision.
 */
export const PLUGIN_RUNNER_MODE_ENV = 'SARA_PLUGIN_RUNNER_MODE'

export type PluginRunnerMode = 'in-process' | 'external'

export const readPluginRunnerMode = (
  env: Readonly<Record<string, string | undefined>> = process.env
): PluginRunnerMode | null => {
  const raw = env[PLUGIN_RUNNER_MODE_ENV]
  if (raw === undefined || raw === '' || raw === 'in-process') return 'in-process'
  if (raw === 'external') return 'external'
  return null
}

/** How often Core settles claims whose runner stopped renewing (a killed runner never calls). */
export const RUNNER_LEASE_SWEEP_INTERVAL_MS = 1_000

export interface RunnerServiceComposition {
  readonly queue: InMemoryRunnerWorkQueue
  readonly service: RunnerRpcService
  /** Stops the lease sweep. Claims stay in memory; nothing else is released. */
  close(): void
}

export interface RunnerServiceCompositionOptions {
  readonly sweepIntervalMs?: number
  readonly maxPending?: number
  /** Default: the process log (`processLogRunnerServiceAudit`). */
  readonly audit?: RunnerServiceAuditSink
}

/**
 * The work feed and the RPC service over it: one queue, one claim registry, one lease sweep. In
 * memory, like the rest of the development host (PLAT-101's durable dispatch rows are unbuilt): a
 * Core restart forgets every claim, which the runner observes as a refused renewal and answers by
 * killing the child.
 */
export const createRunnerServiceComposition = (
  options: RunnerServiceCompositionOptions = {}
): RunnerServiceComposition => {
  const queue = new InMemoryRunnerWorkQueue(options.maxPending)
  const service = createRunnerRpcService({
    queue,
    ...(options.audit === undefined ? {} : { audit: options.audit }),
  })
  const sweep = setInterval(
    () => service.sweepExpiredLeases(),
    options.sweepIntervalMs ?? RUNNER_LEASE_SWEEP_INTERVAL_MS
  )
  sweep.unref()
  return { queue, service, close: () => clearInterval(sweep) }
}

let shared: RunnerServiceComposition | null = null

/** The process-wide composition the routes share (created on first use). */
export const getRunnerServiceComposition = (): RunnerServiceComposition => {
  shared ??= createRunnerServiceComposition()
  return shared
}
