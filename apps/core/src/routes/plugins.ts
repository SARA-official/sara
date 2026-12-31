import { PluginListResponseSchema } from '@sara/contracts'
import type { FastifyInstance } from 'fastify'
import type { Kysely } from 'kysely'
import { z } from 'zod'

import { getDatabase } from '../config/database'

import { requireAuth } from '../middleware/auth'
import {
  DEFAULT_PLUGIN_LIST_LIMIT,
  InvalidPluginListCursorError,
  MAX_PLUGIN_LIST_LIMIT,
  PluginCatalogListing,
  type PluginCatalogListingPort,
} from '../plugins/catalog/listing'
import {
  InstallationAdminRefusedError,
  PluginInstallationAdminService,
} from '../plugins/installation/installation-admin'

const querySchema = z.strictObject({
  limit: z.coerce
    .number()
    .int()
    .min(1)
    .max(MAX_PLUGIN_LIST_LIMIT)
    .default(DEFAULT_PLUGIN_LIST_LIMIT),
  cursor: z.string().min(1).max(2_048).optional(),
})

export interface PluginRoutesOptions {
  readonly listing?: PluginCatalogListingPort
  /** Injected in tests; production reads the tenant's installations lazily on sara_app. */
  readonly navigation?: Pick<PluginInstallationAdminService, 'listNavigationEntries'>
}

export async function pluginRoutes(
  fastify: FastifyInstance,
  options: PluginRoutesOptions = {}
): Promise<void> {
  const listing = options.listing ?? new PluginCatalogListing(undefined, { logger: fastify.log })

  fastify.get(
    '/api/plugins',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['Plugins'],
        summary: 'List the visible plugin catalog and tenant installation state',
      },
    },
    async (request, reply) => {
      const query = querySchema.safeParse(request.query ?? {})
      if (!query.success) {
        return reply.status(400).send({
          error: { code: 'INVALID_PLUGIN_LIST_QUERY', message: 'Invalid plugin list query.' },
        })
      }
      if (!request.tenantId) {
        return reply.status(400).send({
          error: { code: 'ACTIVE_TENANT_REQUIRED', message: 'An active tenant is required.' },
        })
      }

      try {
        const result = await listing.list({
          tenantId: request.tenantId,
          limit: query.data.limit,
          cursor: query.data.cursor,
        })
        return reply.status(200).send(PluginListResponseSchema.parse(result))
      } catch (error) {
        if (error instanceof InvalidPluginListCursorError) {
          return reply.status(400).send({
            error: { code: 'INVALID_PLUGIN_LIST_QUERY', message: 'Invalid plugin list query.' },
          })
        }
        request.log.error(
          { error_class: error instanceof Error ? error.name : 'UnknownError' },
          'Plugin list failed'
        )
        return reply.status(500).send({
          error: { code: 'PLUGIN_LIST_FAILED', message: 'Unable to list plugins.' },
        })
      }
    }
  )

  let navigation = options.navigation ?? null
  const navigationService = () =>
    (navigation ??= new PluginInstallationAdminService({
      db: getDatabase() as unknown as Kysely<any>,
    }))

  /**
   * The active installations of the session's tenant that have a UI surface -- the entries the main
   * navigation shows to every signed-in member. The tenant comes from the session only; there is no
   * tenant parameter to widen it.
   */
  fastify.get(
    '/api/plugins/installations/surfaces',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['Plugins'],
        summary: 'List the active plugin installations with a UI surface for the session tenant',
      },
    },
    async (request, reply) => {
      if (!request.tenantId) {
        return reply.status(400).send({
          error: { code: 'ACTIVE_TENANT_REQUIRED', message: 'An active tenant is required.' },
        })
      }
      try {
        const entries = await navigationService().listNavigationEntries({
          tenantId: request.tenantId,
        })
        return reply.status(200).send({ entries })
      } catch (error) {
        request.log.error(
          {
            error_class: error instanceof Error ? error.name : 'UnknownError',
            code: error instanceof InstallationAdminRefusedError ? error.code : undefined,
          },
          'Plugin navigation list failed'
        )
        return reply.status(500).send({
          error: {
            code: 'PLUGIN_NAVIGATION_FAILED',
            message: 'Unable to list plugin navigation entries.',
          },
        })
      }
    }
  )
}
