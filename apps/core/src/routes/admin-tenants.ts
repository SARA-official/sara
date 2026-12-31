import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { z } from 'zod'
import { requireAuth, requirePlatformAdmin } from '../middleware/auth'
import { TenantBootstrapService } from '../services/TenantBootstrapService'
import {
  getPlatformAdminDatabaseStrict,
  PlatformAdminPoolUnavailableError,
} from '../config/platform-admin-pool'
import { OperationError } from '../utils/errors'

let adminTenantService: TenantBootstrapService | undefined

function getAdminTenantService(): TenantBootstrapService {
  const { db } = getPlatformAdminDatabaseStrict()
  return (adminTenantService ??= new TenantBootstrapService(db))
}

const previewSchema = z
  .object({
    name: z.string().trim().min(1).max(160),
    owner_email: z.string().trim().email(),
    owner_role: z.literal('admin').default('admin'),
  })
  .strict()

const executeSchema = z
  .object({
    preview_token: z.string().min(32),
    preview_hash: z.string().regex(/^[a-f0-9]{64}$/),
    audit_reason: z.string().trim().max(500).optional(),
    confirmed_name: z.string().min(1).max(160),
  })
  .strict()

const reasonSchema = z.object({ reason: z.string().trim().min(3).max(500) }).strict()
const optionalNoteSchema = z
  .object({ internal_note: z.string().trim().min(1).max(500).optional() })
  .strict()
  .default({})
const operationParamsSchema = z.object({ operationId: z.string().uuid() })
const tenantParamsSchema = z.object({ tenantId: z.string().uuid() })
const deletionSchema = z
  .object({
    expected_name: z.string().min(1).max(160),
    internal_note: z.string().trim().min(1).max(500).optional(),
  })
  .strict()
const tenantListSchema = z.object({
  search: z.string().max(160).optional(),
  status: z.enum(['provisioning', 'active', 'suspended', 'cancelled']).optional(),
  limit: z.coerce.number().int().min(1).max(100).optional(),
  cursor: z.string().max(1000).optional(),
})

function noStore(reply: FastifyReply): void {
  reply.header('Cache-Control', 'no-store')
  reply.header('Pragma', 'no-cache')
}

function idempotencyKey(request: FastifyRequest): string | null {
  const raw = request.headers['idempotency-key']
  return typeof raw === 'string' ? raw.trim() : null
}

function sendError(request: FastifyRequest, reply: FastifyReply, error: unknown) {
  if (error instanceof OperationError || error instanceof PlatformAdminPoolUnavailableError) {
    return reply.status(error.statusCode).send({
      error: error.message,
      code: error.code,
    })
  }
  if (error instanceof z.ZodError) {
    return reply.status(400).send({
      error: 'Invalid tenant administration request',
      code: 'VALIDATION_ERROR',
      details: error.flatten(),
    })
  }
  request.log.error({ error }, 'Platform tenant administration request failed')
  return reply.status(500).send({
    error: 'Platform tenant administration request failed',
    code: 'INTERNAL_ERROR',
  })
}

/** Platform-owned tenant registry and guarded bootstrap workflow. */
export async function adminTenantRoutes(fastify: FastifyInstance): Promise<void> {
  fastify.get(
    '/api/admin/tenants',
    {
      preHandler: [requireAuth, requirePlatformAdmin],
      schema: { tags: ['admin'], summary: 'List platform tenants' },
    },
    async (request, reply) => {
      noStore(reply)
      try {
        const query = tenantListSchema.parse(request.query)
        return reply.send(await getAdminTenantService().listTenants(query))
      } catch (error) {
        return sendError(request, reply, error)
      }
    }
  )

  fastify.post(
    '/api/admin/tenants/bootstrap/preview',
    {
      preHandler: [requireAuth, requirePlatformAdmin],
      schema: { tags: ['admin'], summary: 'Preview tenant bootstrap without side effects' },
    },
    async (request, reply) => {
      noStore(reply)
      try {
        const body = previewSchema.parse(request.body)
        return reply.send(
          await getAdminTenantService().preview({ name: body.name, ownerEmail: body.owner_email })
        )
      } catch (error) {
        return sendError(request, reply, error)
      }
    }
  )

  fastify.get(
    '/api/admin/tenants/:tenantId',
    {
      preHandler: [requireAuth, requirePlatformAdmin],
      schema: { tags: ['admin'], summary: 'Get operational tenant details' },
    },
    async (request, reply) => {
      noStore(reply)
      try {
        const { tenantId } = tenantParamsSchema.parse(request.params)
        return reply.send(await getAdminTenantService().getTenantDetail(tenantId, request.user!.id))
      } catch (error) {
        return sendError(request, reply, error)
      }
    }
  )

  fastify.get(
    '/api/admin/tenants/:tenantId/deletion-preview',
    {
      preHandler: [requireAuth, requirePlatformAdmin],
      schema: { tags: ['admin'], summary: 'Preview guarded deletion of an unused tenant' },
    },
    async (request, reply) => {
      noStore(reply)
      try {
        const { tenantId } = tenantParamsSchema.parse(request.params)
        return reply.send(
          await getAdminTenantService().getDeletionPreview(tenantId, request.user!.id)
        )
      } catch (error) {
        return sendError(request, reply, error)
      }
    }
  )

  fastify.post(
    '/api/admin/tenants/:tenantId/deletion',
    {
      preHandler: [requireAuth, requirePlatformAdmin],
      schema: { tags: ['admin'], summary: 'Permanently delete an unused bootstrap-only tenant' },
    },
    async (request, reply) => {
      noStore(reply)
      try {
        const { tenantId } = tenantParamsSchema.parse(request.params)
        const body = deletionSchema.parse(request.body)
        const key = idempotencyKey(request)
        if (!key || !z.string().uuid().safeParse(key).success) {
          return reply.status(400).send({
            error: 'A UUID Idempotency-Key header is required',
            code: 'IDEMPOTENCY_KEY_REQUIRED',
          })
        }
        return reply.send(
          await getAdminTenantService().deleteUnusedTenant({
            tenantId,
            expectedName: body.expected_name,
            actorId: request.user!.id,
            requestId: request.requestCorrelationId ?? request.id,
            idempotencyKey: key,
            internalNote: body.internal_note,
          })
        )
      } catch (error) {
        return sendError(request, reply, error)
      }
    }
  )

  fastify.post(
    '/api/admin/tenants/:tenantId/owner-invitation/reveal',
    {
      preHandler: [requireAuth, requirePlatformAdmin],
      schema: { tags: ['admin'], summary: 'Reveal a pending owner invitation link' },
    },
    async (request, reply) => {
      noStore(reply)
      try {
        const { tenantId } = tenantParamsSchema.parse(request.params)
        const body = optionalNoteSchema.parse(request.body ?? {})
        return reply.send(
          await getAdminTenantService().revealTenantInvitation({
            tenantId,
            actorId: request.user!.id,
            requestId: request.requestCorrelationId ?? request.id,
            internalNote: body.internal_note,
          })
        )
      } catch (error) {
        return sendError(request, reply, error)
      }
    }
  )

  fastify.post(
    '/api/admin/tenants/:tenantId/owner-invitation/replace',
    {
      preHandler: [requireAuth, requirePlatformAdmin],
      schema: { tags: ['admin'], summary: 'Replace a pending owner invitation link' },
    },
    async (request, reply) => {
      noStore(reply)
      try {
        const { tenantId } = tenantParamsSchema.parse(request.params)
        const body = optionalNoteSchema.parse(request.body ?? {})
        const key = idempotencyKey(request)
        if (!key || !z.string().uuid().safeParse(key).success) {
          return reply.status(400).send({
            error: 'A UUID Idempotency-Key header is required',
            code: 'IDEMPOTENCY_KEY_REQUIRED',
          })
        }
        return reply.send(
          await getAdminTenantService().replaceTenantInvitation({
            tenantId,
            actorId: request.user!.id,
            requestId: request.requestCorrelationId ?? request.id,
            idempotencyKey: key,
            internalNote: body.internal_note,
          })
        )
      } catch (error) {
        return sendError(request, reply, error)
      }
    }
  )

  fastify.post(
    '/api/admin/tenants/bootstrap',
    {
      preHandler: [requireAuth, requirePlatformAdmin],
      schema: { tags: ['admin'], summary: 'Execute an idempotent tenant bootstrap' },
    },
    async (request, reply) => {
      noStore(reply)
      try {
        const body = executeSchema.parse(request.body)
        const key = idempotencyKey(request)
        if (!key || !z.string().uuid().safeParse(key).success) {
          return reply.status(400).send({
            error: 'A UUID Idempotency-Key header is required',
            code: 'IDEMPOTENCY_KEY_REQUIRED',
          })
        }
        const operation = await getAdminTenantService().execute({
          previewToken: body.preview_token,
          previewHash: body.preview_hash,
          idempotencyKey: key,
          actorId: request.user!.id,
          reason: body.audit_reason,
          requestId: request.requestCorrelationId ?? request.id,
          confirmedName: body.confirmed_name,
        })
        return reply.status(operation.status === 'succeeded' ? 201 : 202).send(operation)
      } catch (error) {
        return sendError(request, reply, error)
      }
    }
  )

  fastify.get(
    '/api/admin/tenant-bootstrap-operations/:operationId',
    {
      preHandler: [requireAuth, requirePlatformAdmin],
      schema: { tags: ['admin'], summary: 'Get tenant bootstrap operation status' },
    },
    async (request, reply) => {
      noStore(reply)
      try {
        const { operationId } = operationParamsSchema.parse(request.params)
        return reply.send(await getAdminTenantService().getOperation(operationId))
      } catch (error) {
        return sendError(request, reply, error)
      }
    }
  )

  fastify.post(
    '/api/admin/tenant-bootstrap-operations/:operationId/retry',
    {
      preHandler: [requireAuth, requirePlatformAdmin],
      schema: { tags: ['admin'], summary: 'Retry a partial tenant bootstrap' },
    },
    async (request, reply) => {
      noStore(reply)
      try {
        const { operationId } = operationParamsSchema.parse(request.params)
        const body = reasonSchema.parse(request.body)
        return reply.send(
          await getAdminTenantService().retry({
            operationId,
            actorId: request.user!.id,
            reason: body.reason,
            requestId: request.requestCorrelationId ?? request.id,
          })
        )
      } catch (error) {
        return sendError(request, reply, error)
      }
    }
  )

  fastify.post(
    '/api/admin/tenant-bootstrap-operations/:operationId/invitation/claim',
    {
      preHandler: [requireAuth, requirePlatformAdmin],
      schema: { tags: ['admin'], summary: 'Reveal a pending bootstrap invitation token' },
    },
    async (request, reply) => {
      noStore(reply)
      try {
        const { operationId } = operationParamsSchema.parse(request.params)
        const body = reasonSchema.parse(request.body)
        return reply.send(
          await getAdminTenantService().claimInvitation({
            operationId,
            actorId: request.user!.id,
            reason: body.reason,
            requestId: request.requestCorrelationId ?? request.id,
          })
        )
      } catch (error) {
        return sendError(request, reply, error)
      }
    }
  )
}
