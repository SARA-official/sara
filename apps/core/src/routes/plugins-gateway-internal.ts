import type { FastifyInstance, FastifyReply } from 'fastify'

import {
  createPluginGatewayResolutionService,
  describeMissing,
  readPluginGatewayCoreConfig,
  type PluginGatewayResolutionService,
  type ResolutionOutcome,
} from '../plugins/gateway'
import { registerInternalServiceGuard } from '../plugins/internal-service/guard'

export const PLUGIN_GATEWAY_INTERNAL_PREFIX = '/internal/plugin-gateway/'
export const ASSET_RESOLUTION_ROUTE = '/internal/plugin-gateway/v1/asset-resolutions'
export const SESSION_RESOLUTION_ROUTE = '/internal/plugin-gateway/v1/ui-session-resolutions'

const MAX_BODY_BYTES = 16 * 1024

export interface PluginGatewayInternalRoutesOptions {
  /** Injected in tests; production composes it from the environment. */
  readonly service?: PluginGatewayResolutionService
  /**
   * SHA-256 of the gateway->Core service credential. Injected in tests; when omitted it is read
   * from `SARA_PLUGIN_GATEWAY_CORE_TOKEN`. `null` means unconfigured: every admitted request is
   * answered `503`.
   */
  readonly serviceTokenSha256?: Buffer | null
}

const send = <T>(reply: FastifyReply, outcome: ResolutionOutcome<T>) => {
  reply.header('cache-control', 'no-store')
  if (outcome.status === 200) return reply.status(200).send(outcome.body)
  // No reason on the wire: the gateway maps the status and nothing else, and a reason string would
  // only tell a caller which check failed.
  const error =
    outcome.status === 503 ? 'unavailable' : outcome.status === 400 ? 'invalid_request' : 'denied'
  return reply.status(outcome.status).send({ error })
}

/**
 * Loopback-only resolution endpoints the plugin gateway calls (see `apps/core/src/plugins/gateway`).
 *
 * Every request to this plugin's routes passes the shared internal-service `onRequest` guard
 * (`plugins/internal-service/guard.ts`) first, in this order:
 *
 * 1. the raw TCP peer must be loopback and no forwarding header may be present;
 * 2. the service credential must be configured (`SARA_PLUGIN_GATEWAY_CORE_TOKEN`, canonical
 *    base64url, >= 43 characters / 32 bytes), otherwise `503 {"error":"unavailable"}`;
 * 3. exactly one `Authorization: Bearer <token>` must match it (SHA-256 + `timingSafeEqual`).
 *
 * A failure of (1) or (3) is answered exactly like an unknown route (`404` through Fastify's
 * not-found handler) — the prefix is never advertised and the two are indistinguishable. The hook
 * is registered on this encapsulated plugin, so it applies to these routes only.
 *
 * Rotation of the service credential: the provisioner writes one new value into BOTH environment
 * files (Core: `SARA_PLUGIN_GATEWAY_CORE_TOKEN`, gateway: `PLUGIN_GATEWAY_CORE_TOKEN`), then
 * restarts Core and the gateway. Between the two restarts the values disagree and the gateway's
 * calls are answered `404` (the gateway fails closed: assets and bootstraps are refused) — a brief
 * window, no data exposure. Never log, echo or commit the value.
 *
 * Nothing here logs a request body. Decisions are logged as `{route, status, reason}` codes.
 */
export async function pluginGatewayInternalRoutes(
  fastify: FastifyInstance,
  options: PluginGatewayInternalRoutesOptions = {}
): Promise<void> {
  let service = options.service
  let serviceTokenSha256 = options.serviceTokenSha256
  if (service === undefined || serviceTokenSha256 === undefined) {
    const config = readPluginGatewayCoreConfig()
    if (serviceTokenSha256 === undefined) serviceTokenSha256 = config.serviceTokenSha256
    const missing = describeMissing(config)
    if (missing.length > 0) {
      fastify.log.warn(
        { missing },
        'Plugin gateway authority is partially unconfigured; affected resolutions answer 503'
      )
    }
    service ??= createPluginGatewayResolutionService(config, {
      onDecision: (event) => {
        if (event.status !== 200)
          fastify.log.info({ plugin_gateway: event }, 'plugin gateway resolution refused')
      },
    })
  }
  const resolver = service
  const configuredTokenSha256 = serviceTokenSha256

  registerInternalServiceGuard(fastify, {
    configuredTokenSha256,
    onUnconfigured: (request) => {
      request.log.warn(
        { plugin_gateway: { reason: 'service_token_unconfigured' } },
        'plugin gateway service credential is not configured'
      )
    },
  })

  fastify.post(
    ASSET_RESOLUTION_ROUTE,
    { bodyLimit: MAX_BODY_BYTES, schema: { hide: true } },
    async (request, reply) => send(reply, await resolver.resolveAsset(request.body))
  )

  fastify.post(
    SESSION_RESOLUTION_ROUTE,
    { bodyLimit: MAX_BODY_BYTES, schema: { hide: true } },
    async (request, reply) => send(reply, await resolver.resolveSession(request.body))
  )
}
