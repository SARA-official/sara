import type { FastifyInstance } from 'fastify'

import {
  RUNNER_RPC_BODY_LIMITS,
  RUNNER_RPC_ROUTES,
  type RunnerRpcRouteName,
} from '@sara/plugin-contracts'

import { registerInternalServiceGuard } from '../plugins/internal-service/guard'
import { readServiceTokenSha256 } from '../plugins/internal-service/service-token'
import type { RunnerRpcService } from '../plugins/runner-service/rpc-service'

/**
 * The runner->Core service credential. The runner reads the same value from its own key
 * (`PLUGIN_RUNNER_CORE_TOKEN`, from S3 on). Never log, echo or commit the value.
 */
export const PLUGIN_RUNNER_CORE_TOKEN_ENV = 'SARA_PLUGIN_RUNNER_CORE_TOKEN'

export interface PluginRunnerInternalRoutesOptions {
  /** The claim-level service (`plugins/runner-service/rpc-service.ts`). */
  readonly service: RunnerRpcService
  /**
   * SHA-256 of the runner->Core service credential. Injected in tests; when omitted it is read from
   * `SARA_PLUGIN_RUNNER_CORE_TOKEN`. `null` means unconfigured: every admitted request is `503`.
   */
  readonly serviceTokenSha256?: Buffer | null
}

/**
 * TD-046 S2: loopback-only RPC endpoints the plugin runner calls (`/internal/plugin-runner/v1/*`,
 * contract in `@sara/plugin-contracts` `runner-rpc.ts`).
 *
 * Every request passes the shared internal-service guard (`plugins/internal-service/guard.ts`, the
 * one the plugin gateway uses) before anything else: loopback peer without forwarding headers, a
 * configured credential (else `503`), exactly one matching `Authorization: Bearer` (else `404`,
 * indistinguishable from an unknown route). The body limit of each route is the contract's and is
 * enforced before parsing (`413`). What the runner may then do is decided per claim by the service,
 * never by this layer.
 *
 * Registered in `server.ts` since S3 over the shared work feed
 * (`plugins/runner-service/composition.ts`), which the runner-host route feeds when
 * `SARA_PLUGIN_RUNNER_MODE=external`. Nothing here logs a request body.
 */
export async function pluginRunnerInternalRoutes(
  fastify: FastifyInstance,
  options: PluginRunnerInternalRoutesOptions
): Promise<void> {
  const { service } = options
  const configuredTokenSha256 =
    options.serviceTokenSha256 === undefined
      ? readServiceTokenSha256(process.env[PLUGIN_RUNNER_CORE_TOKEN_ENV])
      : options.serviceTokenSha256

  registerInternalServiceGuard(fastify, {
    configuredTokenSha256,
    onUnconfigured: (request) => {
      request.log.warn(
        { plugin_runner: { reason: 'service_token_unconfigured' } },
        'plugin runner service credential is not configured'
      )
    },
  })

  for (const name of Object.keys(RUNNER_RPC_ROUTES) as RunnerRpcRouteName[]) {
    fastify.post(
      RUNNER_RPC_ROUTES[name],
      { bodyLimit: RUNNER_RPC_BODY_LIMITS[name], schema: { hide: true } },
      async (request, reply) => {
        // Aborts the Core-side port when the runner goes away before the answer is written. The
        // response's `close` (not the request's, which fires once the body has been read) is the
        // disconnect signal.
        const abort = new AbortController()
        const onClose = (): void => {
          if (!reply.raw.writableFinished) abort.abort(new Error('Runner request closed.'))
        }
        reply.raw.once('close', onClose)
        try {
          const outcome = await service.handle(name, request.body, abort.signal)
          reply.header('cache-control', 'no-store')
          if (outcome.status !== 200) {
            if ('retryAfterSeconds' in outcome && outcome.retryAfterSeconds !== undefined) {
              reply.header('retry-after', String(outcome.retryAfterSeconds))
            }
            request.log.info(
              { plugin_runner: { route: name, status: outcome.status, error: outcome.body.error } },
              'plugin runner rpc refused'
            )
          }
          return reply.status(outcome.status).send(outcome.body)
        } finally {
          reply.raw.off('close', onClose)
        }
      }
    )
  }
}
