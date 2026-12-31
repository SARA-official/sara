import { randomBytes } from 'node:crypto'
import type { AddressInfo } from 'node:net'

import type { JsonValue } from '@sara/plugin-contracts'
import {
  RunnerSupervisor,
  SystemClock,
  createCoreRpcRunnerPorts,
  type CoreRpcRunnerPorts,
  type RunOnceResult,
  type RunnerSupervisorConfig,
} from '@sara/plugin-runner'
import Fastify, { type FastifyInstance } from 'fastify'

import { pluginRunnerInternalRoutes } from '../../../routes/plugins-runner-internal'
import { sha256OfServiceToken } from '../../internal-service/service-token'
import { InProcessConcurrency } from '../../runner-host/attempt-ports'
import { createDevelopmentBrokerPorts } from '../../runner-host/broker-ports'
import { resolveChildProcessPort } from '../../runner-host/child-containment'
import type { DevelopmentPluginRunOptions } from '../../runner-host/index'
import {
  DEVELOPMENT_RUNNER_ID,
  DevelopmentReleaseBundleResolver,
  type DevelopmentPluginIdentity,
  type DevelopmentPluginRelease,
} from '../../runner-host/release-bundle'
import type { ReleaseBundleResolverPort } from '../../runner-host/runner-ports'
import { DevelopmentScratchSpace } from '../../runner-host/scratch'
import { enqueueDevelopmentPluginRun } from '../development-work'
import {
  createRunnerRpcService,
  type RunnerRpcService,
  type RunnerRpcServiceOptions,
  type RunnerServiceEvent,
} from '../rpc-service'
import { InMemoryRunnerWorkQueue, type RunnerWorkSettlement } from '../work-queue'

/**
 * TD-046 S2 test harness: Core's runner RPC on a real loopback socket, and a `RunnerSupervisor` in
 * the test process that reaches Core ONLY through `createCoreRpcRunnerPorts` (the runner package's
 * HTTP client). Release resolution, scratch, process, concurrency, DNS, egress, clock and the
 * sensitive-value fence are runner-local, as they will be in the separate runner service.
 */
export const RPC_SUPERVISOR_CONFIG: RunnerSupervisorConfig = {
  runnerId: DEVELOPMENT_RUNNER_ID,
  nodeExecutable: process.execPath,
  leaseDurationMs: 30_000,
  leaseRenewalMs: 5_000,
  scratchCleanupAttempts: 3,
  scratchCleanupDelayMs: 50,
}

/** Resolves whichever development release a claim names (keyed by immutable release id). */
class RegisteredReleaseResolver implements ReleaseBundleResolverPort {
  private readonly releases = new Map<string, DevelopmentReleaseBundleResolver>()

  register(release: DevelopmentPluginRelease): void {
    this.releases.set(release.identity.ids.release, new DevelopmentReleaseBundleResolver(release))
  }

  async resolve(
    authorization: Parameters<ReleaseBundleResolverPort['resolve']>[0]
  ): ReturnType<ReleaseBundleResolverPort['resolve']> {
    const resolver = this.releases.get(authorization.immutable_release_id)
    if (resolver === undefined) throw new Error('Release is not registered with this runner.')
    return resolver.resolve()
  }
}

export interface RpcHarness {
  readonly app: FastifyInstance
  readonly baseUrl: string
  readonly serviceToken: string
  readonly queue: InMemoryRunnerWorkQueue
  readonly service: RunnerRpcService
  readonly events: RunnerServiceEvent[]
  readonly client: CoreRpcRunnerPorts
  readonly supervisor: RunnerSupervisor
  /** Enqueues on Core, then drives exactly one runner pull through the RPC. */
  run(
    identity: DevelopmentPluginIdentity,
    input: JsonValue,
    options?: DevelopmentPluginRunOptions
  ): Promise<{ readonly outcome: RunOnceResult; readonly settled: RunnerWorkSettlement | null }>
  close(): Promise<void>
}

export const startRpcHarness = async (
  serviceOptions: Partial<RunnerRpcServiceOptions> = {}
): Promise<RpcHarness> => {
  const serviceToken = randomBytes(32).toString('base64url')
  const events: RunnerServiceEvent[] = []
  const queue = serviceOptions.queue ?? new InMemoryRunnerWorkQueue()
  const service = createRunnerRpcService({
    audit: { record: (event) => events.push(event) },
    ...serviceOptions,
    queue,
  })
  const app = Fastify({ logger: false })
  await app.register(pluginRunnerInternalRoutes, {
    service,
    serviceTokenSha256: sha256OfServiceToken(serviceToken),
  })
  await app.listen({ host: '127.0.0.1', port: 0 })
  const { port } = app.server.address() as AddressInfo
  const baseUrl = `http://127.0.0.1:${port}`

  const client = createCoreRpcRunnerPorts({ baseUrl, serviceToken })
  const clock = new SystemClock()
  const local = createDevelopmentBrokerPorts(clock)
  const releases = new RegisteredReleaseResolver()
  const supervisor = new RunnerSupervisor(RPC_SUPERVISOR_CONFIG, {
    repository: client.repository,
    releases,
    concurrency: new InProcessConcurrency(),
    broker: {
      ...client.broker,
      dns: local.dns,
      network: local.network,
      clock: local.clock,
      sensitiveValues: local.sensitiveValues,
    },
    audit: client.audit,
    outcomes: client.outcomes,
    logs: client.logs,
    clock,
    process: await resolveChildProcessPort(),
    scratch: new DevelopmentScratchSpace(),
  })

  return {
    app,
    baseUrl,
    serviceToken,
    queue,
    service,
    events,
    client,
    supervisor,
    run: async (identity, input, options = {}) => {
      const enqueued = await enqueueDevelopmentPluginRun(queue, identity, input, options)
      releases.register(enqueued.release)
      const outcome = await supervisor.runOnce()
      // Core settles the work on the terminal commit (and on a loss it observed); an idle or
      // deferred pull settles nothing.
      const settled =
        outcome.status === 'completed'
          ? await enqueued.settled
          : await Promise.race([
              enqueued.settled,
              new Promise<null>((resolve) => setTimeout(() => resolve(null), 100)),
            ])
      return { outcome, settled }
    },
    close: async () => {
      await app.close()
    },
  }
}
