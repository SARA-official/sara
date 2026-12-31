import type { JsonValue } from '@sara/plugin-contracts'
import type { FastifyInstance } from 'fastify'

import { requireAuth } from '../middleware/auth'
import { createDefaultInvocationService } from '../plugins/default-invocation-service'
import { readPluginGatewayCoreConfig } from '../plugins/gateway/config'
import { PgPublicationAuthority } from '../plugins/gateway/publication-authority'
import { UiSessionTokenCodec } from '../plugins/gateway/ui-session-token'
import { PluginSurfaceInvokeGate } from '../plugins/gateway/ui-surface-invoke'
import { isDevelopmentOrDemoRuntime } from '../plugins/runner-host/runtime-guard'

import { adminServiceGrants } from './plugins-ui-sessions'

export const PLUGIN_UI_SURFACE_INVOKE_ROUTE =
  '/api/plugins/installations/:installationId/surfaces/:surfaceId/invoke'

export interface PluginUiSurfaceInvokeRoutesOptions {
  /** Injected in tests; production composes it from the environment and the database. */
  readonly gate?: Pick<PluginSurfaceInvokeGate, 'invoke'>
}

const composeGate = (): PluginSurfaceInvokeGate => {
  const config = readPluginGatewayCoreConfig()
  let invocations: ReturnType<typeof createDefaultInvocationService> | null = null
  return new PluginSurfaceInvokeGate({
    tokens:
      config.sessionSigningKey === null ? null : new UiSessionTokenCodec(config.sessionSigningKey),
    gatewayOrigin: config.gatewayOrigin,
    publications: new PgPublicationAuthority(),
    grants: adminServiceGrants(),
    invocations: {
      invoke: (input) => (invocations ??= createDefaultInvocationService()).invoke(input),
    },
    runnerAvailable: () => isDevelopmentOrDemoRuntime(),
  })
}

/**
 * `POST /api/plugins/installations/:installationId/surfaces/:surfaceId/invoke` (dev-control 0.7.0).
 *
 * Body `{ sessionToken, handler, input }`. The product host forwards one `ui_request` its verified
 * plugin frame sent (`method: 'invoke'`), with the UI session token Core issued for that frame —
 * in the body, never in a URL. The tenant and actor come from the product session (`requireAuth`);
 * the token must have been issued to exactly them, this installation and this surface, and the
 * active manifest must list the handler in that surface's `handlers`. Decisions and codes:
 * `plugins/gateway/ui-surface-invoke.ts`. The answer is `{ result }` or `{ error, code }`; the token
 * is never logged or echoed, and nothing is cached.
 */
export async function pluginUiSurfaceInvokeRoutes(
  fastify: FastifyInstance,
  options: PluginUiSurfaceInvokeRoutesOptions = {}
): Promise<void> {
  let gate = options.gate ?? null
  const getGate = () => (gate ??= composeGate())

  fastify.post(
    PLUGIN_UI_SURFACE_INVOKE_ROUTE,
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['Plugins'],
        summary: 'Invoke a handler a plugin surface is allowed to call, for its UI session',
        params: {
          type: 'object',
          required: ['installationId', 'surfaceId'],
          properties: {
            installationId: {
              type: 'string',
              pattern: '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$',
            },
            surfaceId: {
              type: 'string',
              pattern: '^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$',
              maxLength: 80,
            },
          },
        },
        body: {
          type: 'object',
          required: ['handler', 'input'],
          additionalProperties: false,
          properties: {
            sessionToken: { type: 'string', maxLength: 8192 },
            handler: {
              type: 'string',
              pattern: '^[a-z][a-z0-9]*(?:\\.[a-z0-9_-]+)+$',
              maxLength: 160,
            },
            input: { type: 'object' },
          },
        },
      },
    },
    async (request, reply) => {
      reply.header('cache-control', 'no-store')
      const tenantId = request.tenantId
      const actorId = request.user?.id
      if (!tenantId || !actorId) {
        return reply.status(403).send({ error: 'Tenant context required.', code: 'FORBIDDEN' })
      }
      const params = request.params as { installationId: string; surfaceId: string }
      const body = request.body as { sessionToken?: string; handler: string; input: JsonValue }
      try {
        const outcome = await getGate().invoke({
          tenantId,
          actorId,
          tenantRole: request.tenantRole ?? null,
          installationId: params.installationId,
          surfaceKey: params.surfaceId,
          sessionToken: body.sessionToken,
          handler: body.handler,
          input: body.input,
          requestId: String(request.id).slice(0, 200),
        })
        if (outcome.status === 200) return reply.status(200).send({ result: outcome.result })
        request.log.info(
          { code: outcome.code, handler: body.handler },
          'Plugin surface invocation refused'
        )
        return reply.status(outcome.status).send({
          error: 'Plugin surface invocation refused.',
          code: outcome.code,
          ...(outcome.state !== undefined ? { state: outcome.state } : {}),
        })
      } catch (error) {
        request.log.error(
          { name: error instanceof Error ? error.name : 'unknown' },
          'Plugin surface invocation failed'
        )
        return reply
          .status(503)
          .send({ error: 'Plugin surface invocation unavailable.', code: 'plugin_ui_unavailable' })
      }
    }
  )
}
