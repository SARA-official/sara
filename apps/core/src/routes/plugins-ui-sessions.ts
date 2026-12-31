import type { FastifyInstance } from 'fastify'
import type { Kysely } from 'kysely'

import { getDatabase } from '../config/database'
import { requireAuth } from '../middleware/auth'
import {
  createPluginUiSessionIssuer,
  type InstallationGrantsPort,
  type PluginUiSessionIssuer,
} from '../plugins/gateway'
import {
  InstallationAdminRefusedError,
  PluginInstallationAdminService,
} from '../plugins/installation/installation-admin'

export const PLUGIN_UI_SESSION_ROUTE =
  '/api/plugins/installations/:installationId/surfaces/:surfaceId/session'

export interface PluginUiSessionRoutesOptions {
  /** Injected in tests; production composes it from the environment and the database. */
  readonly issuer?: Pick<PluginUiSessionIssuer, 'issue'>
}

/** The installation's permission epoch and effective scopes, read under the tenant's RLS. */
export const adminServiceGrants = (): InstallationGrantsPort => {
  const service = new PluginInstallationAdminService({
    db: getDatabase() as unknown as Kysely<any>,
  })
  return {
    async read(input) {
      try {
        const detail = await service.get(input)
        return { permissionEpoch: detail.permissionEpoch, effectiveScopes: detail.effectiveScopes }
      } catch (error) {
        if (
          error instanceof InstallationAdminRefusedError &&
          error.code === 'installation_not_found'
        )
          return null
        throw error
      }
    },
  }
}

/**
 * `POST /api/plugins/installations/:installationId/surfaces/:surfaceId/session` (PLG-L03/L05).
 *
 * Any authenticated member of the tenant may open a surface of an active installation of that
 * tenant; the tenant comes from the session (`requireAuth`), never from the request. The response
 * carries the opaque UI session token for the gateway bootstrap, the one-time channel nonce, the
 * bundle hash the bootstrap names, the gateway's bootstrap and frame URLs, and the expiry — nothing
 * else. The token is never logged and the response is never cached. Decisions:
 * `plugins/gateway/ui-session-issuer.ts`.
 */
export async function pluginUiSessionRoutes(
  fastify: FastifyInstance,
  options: PluginUiSessionRoutesOptions = {}
): Promise<void> {
  let issuer = options.issuer ?? null
  const getIssuer = () => (issuer ??= createPluginUiSessionIssuer(adminServiceGrants()))

  fastify.post(
    PLUGIN_UI_SESSION_ROUTE,
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['Plugins'],
        summary: 'Issue a short-lived UI session for one surface of an active plugin installation',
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
      try {
        const outcome = await getIssuer().issue({
          tenantId,
          actorId,
          tenantRole: request.tenantRole ?? null,
          installationId: params.installationId,
          surfaceKey: params.surfaceId,
          productOrigin: request.headers.origin,
        })
        if (outcome.status === 200) return reply.status(200).send(outcome.body)
        request.log.info({ code: outcome.code }, 'Plugin UI session refused')
        return reply.status(outcome.status).send({
          error: 'Plugin UI session refused.',
          code: outcome.code,
          ...(outcome.state !== undefined ? { state: outcome.state } : {}),
        })
      } catch (error) {
        request.log.error(
          { name: error instanceof Error ? error.name : 'unknown' },
          'Plugin UI session issue failed'
        )
        return reply
          .status(503)
          .send({ error: 'Plugin UI session unavailable.', code: 'plugin_ui_unavailable' })
      }
    }
  )
}
