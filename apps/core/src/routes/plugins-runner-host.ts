import { JsonValueSchema } from '@sara/plugin-contracts'
import type { FastifyInstance } from 'fastify'
import { z } from 'zod'

import { requireAuth, requirePlatformAdmin } from '../middleware/auth'
import { runPluginProbeOnce } from '../plugins/runner-host'
import { isDevelopmentOrDemoRuntime } from '../plugins/runner-host/runtime-guard'
import {
  MVP_LIGHT_PROBE_PLUGIN,
  PluginBundleNotBuiltError,
} from '../plugins/runner-host/release-bundle'
import {
  getRunnerServiceComposition,
  readPluginRunnerMode,
  type RunnerServiceComposition,
} from '../plugins/runner-service/composition'
import { enqueueDevelopmentPluginRun } from '../plugins/runner-service/development-work'
import { RunnerWorkQueueFullError } from '../plugins/runner-service/work-queue'

const triggerSchema = z
  .object({
    input: z.record(z.string(), JsonValueSchema).optional(),
  })
  .strict()

/**
 * Decides whether this Core process may host the probe supervisor.
 *
 * `NODE_ENV` cannot answer that question: dev-preview (dev.hosted-sara.example) runs a production build,
 * so it reports `NODE_ENV=production` exactly like production Core, and a `NODE_ENV` guard kept the
 * probe hard-off on the one shared environment meant to show it. The deployment identity lives in
 * `SARA_RUNTIME_ENVIRONMENT`, but it is not set on every process — production Core does not carry
 * it — so its absence must never read as "not production". The rule is therefore:
 *
 * - `SARA_RUNTIME_ENVIRONMENT` is exactly `dev` or `demo`: allowed.
 * - it is set to anything else (`production`, or a value this code does not know): refused.
 * - it is unset: the previous rule applies unchanged — refused when `NODE_ENV` is `production`,
 *   allowed on a local development or test process.
 */
export function pluginRunnerHostAllowed(env: NodeJS.ProcessEnv = process.env): boolean {
  return isDevelopmentOrDemoRuntime(env)
}

/** How long the route awaits an external runner's committed outcome before answering `202`. */
export const EXTERNAL_RUNNER_WAIT_MS = 45_000

export interface PluginRunnerHostRouteOptions {
  /** Test seam: the work feed and RPC service (default: the process-wide composition). */
  readonly runnerService?: () => RunnerServiceComposition
  /** Test seam: how long to await an external outcome. */
  readonly externalWaitMs?: number
  /** Test seam: the environment the mode is read from (default: `process.env`). */
  readonly env?: NodeJS.ProcessEnv
}

/**
 * Triggers one plugin invocation and returns what the supervisor committed.
 *
 * This is the first route in the product that makes a plugin actually run. It is deliberately
 * narrow: it runs one known plugin, once, synchronously, with no queue, no scheduling and no
 * persistence — `apps/core/src/plugins/runner-host` documents which platform components are stood
 * in for and what each stand-in bypasses, and every one of them announces itself in the log on
 * every use.
 *
 * It refuses to run in production. The supervisor is composed inside Core's own process (TD-046),
 * so a plugin child is spawned by the process that holds Core's credentials; that shortcut is
 * acceptable on a development host and is not acceptable in production, and the refusal below is
 * what keeps the difference from depending on nobody calling the route.
 *
 * TD-046 S3: with `SARA_PLUGIN_RUNNER_MODE=external` the run is not composed here. The route
 * enqueues it on the runner work feed and awaits the outcome the separate runner process commits
 * over the loopback runner RPC: `200` with the committed outcome (or `claim_lost` when the runner's
 * lease ran out), `202` when nothing settled within the wait (the work stays queued), `503` when
 * the feed is full. The production refusal above applies to both modes unchanged.
 */
export async function pluginRunnerHostRoutes(
  fastify: FastifyInstance,
  options: PluginRunnerHostRouteOptions = {}
): Promise<void> {
  const env = options.env ?? process.env
  fastify.post(
    '/api/plugins/runner-host/invocations',
    {
      preHandler: [requireAuth, requirePlatformAdmin],
      schema: {
        tags: ['Plugins'],
        summary: 'Run the MVP-light probe plugin once and return the committed outcome',
      },
    },
    async (request, reply) => {
      if (!pluginRunnerHostAllowed(env)) {
        return reply.status(503).send({
          error:
            'The plugin runner host is not available in production: the supervisor would run inside the Core process (TD-046).',
          code: 'PLUGIN_RUNNER_HOST_NOT_AVAILABLE',
        })
      }
      const body = triggerSchema.safeParse(request.body ?? {})
      if (!body.success) {
        return reply.status(400).send({ error: 'Invalid request body', code: 'INVALID_BODY' })
      }
      const mode = readPluginRunnerMode(env)
      if (mode === null) {
        return reply.status(503).send({
          error: 'SARA_PLUGIN_RUNNER_MODE must be unset, "in-process" or "external".',
          code: 'PLUGIN_RUNNER_MODE_INVALID',
        })
      }
      const input = { triggered_at: new Date().toISOString(), ...(body.data.input ?? {}) }
      try {
        if (mode === 'external') {
          const composition = (options.runnerService ?? getRunnerServiceComposition)()
          const enqueued = await enqueueDevelopmentPluginRun(
            composition.queue,
            MVP_LIGHT_PROBE_PLUGIN,
            input
          )
          let timer: NodeJS.Timeout | undefined
          const settled = await Promise.race([
            enqueued.settled,
            new Promise<null>((resolve) => {
              timer = setTimeout(
                () => resolve(null),
                options.externalWaitMs ?? EXTERNAL_RUNNER_WAIT_MS
              )
            }),
          ]).finally(() => clearTimeout(timer))
          const identity = {
            pluginSlug: MVP_LIGHT_PROBE_PLUGIN.slug,
            handlerKey: MVP_LIGHT_PROBE_PLUGIN.handlerKey,
            mode,
          }
          if (settled === null) {
            return reply
              .status(202)
              .send({ ...identity, status: 'pending', workId: enqueued.workId })
          }
          if (settled.status === 'lost') {
            return reply.status(200).send({
              ...identity,
              runnerId: settled.runnerId,
              outcome: { status: 'claim_lost', attemptId: settled.attemptId },
            })
          }
          return reply.status(200).send({
            ...identity,
            runnerId: settled.runnerId,
            outcome: {
              status: 'completed',
              dispatchId: settled.dispatchId,
              attemptId: settled.attemptId,
              completion: settled.completion,
            },
          })
        }
        const run = await runPluginProbeOnce(input)
        return reply.status(200).send(run)
      } catch (error) {
        if (error instanceof RunnerWorkQueueFullError) {
          return reply.status(503).send({
            error: 'No plugin runner is draining the work feed.',
            code: 'PLUGIN_RUNNER_QUEUE_FULL',
          })
        }
        if (error instanceof PluginBundleNotBuiltError) {
          // The real failure (which entrypoint path is missing, which build command produces it)
          // is only in the log below: `error.message` carries an absolute host filesystem path,
          // and nothing that reaches the client is allowed to.
          request.log.error({ err: error }, 'Plugin bundle is not built')
          return reply.status(503).send({
            error: 'The plugin bundle for this invocation is not available.',
            code: 'PLUGIN_BUNDLE_UNAVAILABLE',
          })
        }
        // Any other failure: log the detail server-side only. `error.message` is not bounded — it
        // can originate inside a plugin child or a filesystem call and may carry a host path or
        // other detail this route has no way to vet, so it never goes in the response body.
        request.log.error({ err: error }, 'Plugin runner host invocation failed')
        return reply.status(500).send({
          error: 'Plugin invocation failed.',
          code: 'PLUGIN_INVOCATION_FAILED',
        })
      }
    }
  )
}
