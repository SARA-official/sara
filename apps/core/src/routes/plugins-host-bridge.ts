import type { FastifyInstance, FastifyReply, preHandlerHookHandler } from 'fastify'
import { z } from 'zod'

import { hostBridgeAllowed, resolveHostBridgeRelay } from '../plugins/host-bridge/config'
import { PROBE_ENGINES, type HostBridgeRelay } from '../plugins/host-bridge/relay'

/**
 * The plugin host bridge round trip, on the development deployment only.
 *
 * Two host-facing routes carry the signed host protocol from `@sara/plugin-contracts`:
 *
 * - `POST /bridge/v1/heartbeat` — a host-signed heartbeat, answered with that host's pending signed
 *   commands. The heartbeat is the poll; no second host request type is invented for it.
 * - `POST /bridge/v1/commands/result` — a host-signed `command_result`.
 *
 * They carry no user session: the Ed25519 host signature against the enrolled key is the
 * authentication, and a nonce may be used once.
 *
 * Two platform-admin routes make the round trip observable:
 *
 * - `POST /api/plugins/host-bridge/commands` issues one read-only `adapter.probe` command.
 * - `GET /api/plugins/host-bridge/commands` shows enrolled hosts, their last heartbeat, every
 *   command, every result the host reported, and each command's DEV-602 `readiness` — delivered,
 *   applied and waived counted apart.
 * - `POST /api/plugins/host-bridge/commands/:commandId/cancel` and `.../waive` close an open command
 *   with the authenticated admin as the accountable actor and a required reason. A waiver is
 *   refused for a command type that is not waivable and once the host applied it.
 *
 * Every route answers 503 unless `hostBridgeAllowed()` holds (the dev-preview Core process
 * identity, and nothing else) and the relay is configured. State is in memory and is lost on restart; see
 * `plugins/host-bridge/relay.ts`.
 */

const HOST_REQUEST_BODY_LIMIT_BYTES = 256 * 1024

const issueSchema = z
  .object({
    engine: z.enum(PROBE_ENGINES),
    host_id: z.string().uuid().optional(),
  })
  .strict()

const commandParamsSchema = z.object({ commandId: z.string().uuid() }).strict()
const controlBodySchema = z.object({ reason: z.string().trim().min(1).max(500) }).strict()

export interface PluginHostBridgeRouteOptions {
  /** Overrides configuration lookup; tests pass an in-memory relay with in-memory keys. */
  readonly relay?: () => HostBridgeRelay | null
  /** Overrides the deployment gate; tests use it to prove the refusal. */
  readonly allowed?: () => boolean
  /**
   * The platform-admin guard for the two operator routes. Required and injected by `server.ts`
   * (`requirePlatformAdmin`, which authenticates first) so the route-auth guard scan can resolve it;
   * tests pass a stand-in. Registration without it fails instead of leaving the routes open.
   */
  readonly adminGuard: preHandlerHookHandler
}

const notAvailable = (reply: FastifyReply) =>
  reply.status(503).send({
    error: 'The plugin host bridge is available only on the development deployment.',
    code: 'PLUGIN_HOST_BRIDGE_NOT_AVAILABLE',
  })

const notConfigured = (reply: FastifyReply) =>
  reply.status(503).send({
    error: 'The plugin host bridge is not configured on this process.',
    code: 'PLUGIN_HOST_BRIDGE_NOT_CONFIGURED',
  })

export async function pluginHostBridgeRoutes(
  fastify: FastifyInstance,
  options: PluginHostBridgeRouteOptions
): Promise<void> {
  if (typeof options?.adminGuard !== 'function') {
    throw new TypeError('pluginHostBridgeRoutes requires an adminGuard preHandler')
  }
  const allowed = options.allowed ?? (() => hostBridgeAllowed())
  const relayFor = (reply: FastifyReply, log: FastifyInstance['log']): HostBridgeRelay | null => {
    if (!allowed()) {
      void notAvailable(reply)
      return null
    }
    if (options.relay) {
      const relay = options.relay()
      if (relay === null) void notConfigured(reply)
      return relay
    }
    const resolution = resolveHostBridgeRelay()
    if (resolution.state === 'ready') return resolution.relay
    if (resolution.state === 'misconfigured') {
      log.error({ reason: resolution.reason }, 'Plugin host bridge configuration refused')
    }
    void notConfigured(reply)
    return null
  }

  fastify.post(
    '/bridge/v1/heartbeat',
    {
      bodyLimit: HOST_REQUEST_BODY_LIMIT_BYTES,
      config: { rateLimit: { max: 240, timeWindow: '1 minute' } },
      schema: { tags: ['Plugins'], summary: 'Host-signed heartbeat; returns pending commands' },
    },
    async (request, reply) => {
      const relay = relayFor(reply, request.log)
      if (relay === null) return reply
      const outcome = relay.acceptHeartbeat(request.body)
      if (!outcome.ok) {
        request.log.warn({ code: outcome.code }, 'Plugin host heartbeat refused')
        return reply.status(outcome.status).send({ error: outcome.code, code: outcome.code })
      }
      return reply.status(200).send({ commands: outcome.commands })
    }
  )

  fastify.post(
    '/bridge/v1/commands/result',
    {
      bodyLimit: HOST_REQUEST_BODY_LIMIT_BYTES,
      config: { rateLimit: { max: 600, timeWindow: '1 minute' } },
      schema: { tags: ['Plugins'], summary: 'Host-signed command result' },
    },
    async (request, reply) => {
      const relay = relayFor(reply, request.log)
      if (relay === null) return reply
      const outcome = relay.acceptResult(request.body)
      if (!outcome.ok) {
        request.log.warn({ code: outcome.code }, 'Plugin host command result refused')
        return reply.status(outcome.status).send({ error: outcome.code, code: outcome.code })
      }
      return reply.status(200).send({ disposition: outcome.disposition })
    }
  )

  fastify.post(
    '/api/plugins/host-bridge/commands',
    {
      preHandler: options.adminGuard,
      schema: { tags: ['Plugins'], summary: 'Issue one read-only adapter.probe host command' },
    },
    async (request, reply) => {
      const relay = relayFor(reply, request.log)
      if (relay === null) return reply
      const body = issueSchema.safeParse(request.body ?? {})
      if (!body.success) {
        return reply.status(400).send({ error: 'Invalid request body', code: 'INVALID_BODY' })
      }
      const outcome = relay.issueProbe({
        engine: body.data.engine,
        ...(body.data.host_id === undefined ? {} : { hostId: body.data.host_id }),
        issuedBy: request.user?.id ?? null,
      })
      if (!outcome.ok) {
        return reply.status(outcome.status).send({ error: outcome.code, code: outcome.code })
      }
      return reply.status(201).send(outcome.command)
    }
  )

  for (const action of ['cancel', 'waive'] as const) {
    fastify.post(
      `/api/plugins/host-bridge/commands/:commandId/${action}`,
      {
        preHandler: options.adminGuard,
        schema: {
          tags: ['Plugins'],
          summary:
            action === 'cancel'
              ? 'Cancel an open host command; later host results are refused'
              : 'Waive an open host command for its host; counted apart from an apply',
        },
      },
      async (request, reply) => {
        const relay = relayFor(reply, request.log)
        if (relay === null) return reply
        const params = commandParamsSchema.safeParse(request.params)
        const body = controlBodySchema.safeParse(request.body ?? {})
        if (!params.success || !body.success) {
          return reply.status(400).send({ error: 'Invalid request', code: 'INVALID_BODY' })
        }
        const input = {
          commandId: params.data.commandId,
          actor: request.user?.id ?? null,
          reason: body.data.reason,
        }
        const outcome = action === 'cancel' ? relay.cancel(input) : relay.waive(input)
        if (!outcome.ok) {
          return reply.status(outcome.status).send({ error: outcome.code, code: outcome.code })
        }
        return reply.status(200).send(outcome.command)
      }
    )
  }

  fastify.get(
    '/api/plugins/host-bridge/commands',
    {
      preHandler: options.adminGuard,
      schema: { tags: ['Plugins'], summary: 'Enrolled hosts, issued commands and their results' },
    },
    async (request, reply) => {
      const relay = relayFor(reply, request.log)
      if (relay === null) return reply
      return reply.status(200).send({ durable: false, ...relay.list() })
    }
  )
}
