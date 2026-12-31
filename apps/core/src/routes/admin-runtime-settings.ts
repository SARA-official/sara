import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { z } from 'zod'
import {
  PLATFORM_GATE_ADMIN_DENIAL,
  PLATFORM_GATE_UNAUTHENTICATED,
  assertPlatformAdmin,
  requireAuth,
} from '../middleware/auth'
import {
  normalizeWorkerRuntimePatch,
  PlatformRuntimeSettingsService,
} from '../services/PlatformRuntimeSettingsService'
import { heartbeatEmailCanaryOperationSchema } from '../heartbeat/rollout'
import { HeartbeatEmailCanarySettingsService } from '../settings/HeartbeatEmailCanarySettingsService'
import { registerAdminOnboardingPrompt } from './admin-onboarding-prompt'

import {
  getPlatformAdminDatabaseStrict,
  PlatformAdminPoolUnavailableError,
} from '../config/platform-admin-pool'

let adminServices:
  | {
      runtime: PlatformRuntimeSettingsService
      canary: HeartbeatEmailCanarySettingsService
    }
  | undefined

function getAdminServices() {
  const { db } = getPlatformAdminDatabaseStrict()
  return (adminServices ??= {
    runtime: new PlatformRuntimeSettingsService(db),
    canary: new HeartbeatEmailCanarySettingsService(db),
  })
}

const updateEnvelopeSchema = z
  .object({
    values: z.record(z.string(), z.unknown()),
    expected_revision: z.number().int().nonnegative(),
    reason: z.string().trim().min(3).max(500),
  })
  .strict()

export async function adminRuntimeSettingsRoutes(fastify: FastifyInstance): Promise<void> {
  registerAdminOnboardingPrompt(fastify)
  fastify.get(
    '/api/admin/runtime-settings/worker',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['admin'],
        summary: 'Get platform worker runtime settings',
      },
    },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const allowed = assertPlatformAdmin(request, reply, {
        denial: PLATFORM_GATE_ADMIN_DENIAL,
        unauthenticated: PLATFORM_GATE_UNAUTHENTICATED,
      })
      if (!allowed) return

      try {
        return reply.send(await getAdminServices().runtime.getWorkerRuntimeSettings())
      } catch (error) {
        if (error instanceof PlatformAdminPoolUnavailableError) {
          return reply.status(error.statusCode).send({ error: error.message, code: error.code })
        }
        request.log.error({ error }, 'Failed to load platform worker runtime settings')
        return reply.status(500).send({ error: 'Failed to load platform worker runtime settings' })
      }
    }
  )

  fastify.patch(
    '/api/admin/runtime-settings/worker',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['admin'],
        summary: 'Update platform worker runtime settings',
      },
    },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const allowed = assertPlatformAdmin(request, reply, {
        denial: PLATFORM_GATE_ADMIN_DENIAL,
        unauthenticated: PLATFORM_GATE_UNAUTHENTICATED,
      })
      if (!allowed) return

      const envelope = updateEnvelopeSchema.safeParse(request.body)
      if (!envelope.success) {
        return reply.status(400).send({
          error: 'Invalid platform worker runtime settings payload',
          details: envelope.error.flatten(),
        })
      }

      let parsed: ReturnType<typeof normalizeWorkerRuntimePatch>
      try {
        parsed = normalizeWorkerRuntimePatch(envelope.data.values)
      } catch (error) {
        return reply.status(400).send({
          error: 'Invalid platform worker runtime settings payload',
          details: error instanceof Error ? error.message : String(error),
        })
      }

      try {
        const result = await getAdminServices().runtime.updateWorkerRuntimeSettings({
          patch: parsed,
          actorId: request.user!.id,
          expectedRevision: envelope.data.expected_revision,
          reason: envelope.data.reason,
          requestId: request.id,
        })
        return reply.send(result)
      } catch (error) {
        if (error instanceof PlatformAdminPoolUnavailableError) {
          return reply.status(error.statusCode).send({ error: error.message, code: error.code })
        }
        const code =
          error && typeof error === 'object' && 'code' in error
            ? String((error as { code?: unknown }).code)
            : null
        if (code === 'STALE_SETTING_REVISION') {
          return reply.status(409).send({
            error: error instanceof Error ? error.message : 'Setting revision is stale',
            code,
          })
        }
        request.log.error({ error }, 'Failed to update platform worker runtime settings')
        return reply
          .status(500)
          .send({ error: 'Failed to update platform worker runtime settings' })
      }
    }
  )

  fastify.get(
    '/api/admin/runtime-settings/heartbeat-email-canary',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['admin'],
        summary: 'Get the bounded inbound-email Heartbeat canary',
      },
    },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const allowed = assertPlatformAdmin(request, reply, {
        denial: PLATFORM_GATE_ADMIN_DENIAL,
        unauthenticated: PLATFORM_GATE_UNAUTHENTICATED,
      })
      if (!allowed) return

      try {
        return reply.send(await getAdminServices().canary.getAdminState())
      } catch (error) {
        if (error instanceof PlatformAdminPoolUnavailableError) {
          return reply.status(error.statusCode).send({ error: error.message, code: error.code })
        }
        request.log.error({ error }, 'Failed to load the Heartbeat inbound-email canary')
        return reply
          .status(500)
          .send({ error: 'Failed to load the Heartbeat inbound-email canary' })
      }
    }
  )

  fastify.patch(
    '/api/admin/runtime-settings/heartbeat-email-canary',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['admin'],
        summary: 'Prepare, activate, promote, or kill the bounded inbound-email Heartbeat canary',
      },
    },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const allowed = assertPlatformAdmin(request, reply, {
        denial: PLATFORM_GATE_ADMIN_DENIAL,
        unauthenticated: PLATFORM_GATE_UNAUTHENTICATED,
      })
      if (!allowed) return

      const operation = heartbeatEmailCanaryOperationSchema.safeParse(request.body)
      if (!operation.success) {
        return reply.status(400).send({
          error: 'Invalid Heartbeat inbound-email canary operation',
          details: operation.error.flatten(),
        })
      }

      try {
        return reply.send(
          await getAdminServices().canary.applyOperation({
            operation: operation.data,
            actorId: request.user!.id,
            requestId: request.id,
          })
        )
      } catch (error) {
        if (error instanceof PlatformAdminPoolUnavailableError) {
          return reply.status(error.statusCode).send({ error: error.message, code: error.code })
        }
        const code =
          error && typeof error === 'object' && 'code' in error
            ? String((error as { code?: unknown }).code)
            : null
        if (code === 'STALE_SETTING_REVISION' || code?.startsWith('HEARTBEAT_EMAIL_CANARY_')) {
          return reply.status(409).send({
            error: error instanceof Error ? error.message : 'Heartbeat canary operation failed',
            code,
          })
        }
        request.log.error({ error }, 'Failed to update the Heartbeat inbound-email canary')
        return reply
          .status(500)
          .send({ error: 'Failed to update the Heartbeat inbound-email canary' })
      }
    }
  )
}
