import { FastifyInstance } from 'fastify'
import { createHash, randomBytes } from 'crypto'
import { z } from 'zod'
import { requireAuth, requireTenantAdmin } from '../middleware/auth'
import { getDatabase } from '../config/database'
import { tenantService } from '../services/TenantService'

const createInvitationSchema = z.object({
  email: z.string().email(),
  role: z.enum(['admin', 'user', 'viewer']).default('user'),
  expires_in_days: z.number().int().min(1).max(90).default(14),
})

function hashInvitationToken(token: string): string {
  return createHash('sha256').update(token).digest('hex')
}

export async function tenantCurrentRoutes(fastify: FastifyInstance) {
  fastify.get(
    '/current',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['tenant'],
        description: 'Get current active tenant for the authenticated request',
      },
    },
    async (request, reply) => {
      if (!request.tenantId) {
        return reply.status(400).send({ error: 'Active tenant is required' })
      }

      const tenant = await tenantService.getSummaryById(request.tenantId)
      if (!tenant) {
        return reply.status(404).send({
          error: {
            message: 'Tenant not found',
            code: 'NOT_FOUND',
          },
        })
      }

      return {
        ...tenant,
        role: request.tenantRole ?? null,
        is_platform_admin: Boolean(request.isPlatformAdmin),
      }
    }
  )

  fastify.post(
    '/invitations',
    {
      preHandler: [requireAuth, requireTenantAdmin],
      schema: {
        tags: ['tenant'],
        description: 'Create a tenant invitation for the current tenant',
      },
    },
    async (request, reply) => {
      if (!request.tenantId) {
        return reply.status(400).send({ error: 'Active tenant is required' })
      }

      const input = createInvitationSchema.parse(request.body)
      const token = randomBytes(32).toString('base64url')
      const now = new Date()
      const expiresAt = new Date(now.getTime() + input.expires_in_days * 24 * 60 * 60 * 1000)
      const db = getDatabase() as any

      const invitation = await db
        .insertInto('tenant_invitations')
        .values({
          tenant_id: request.tenantId,
          email: input.email.trim().toLowerCase(),
          role: input.role,
          token_hash: hashInvitationToken(token),
          invited_by: request.user!.id,
          expires_at: expiresAt,
          created_at: now,
          updated_at: now,
        })
        .returning(['id', 'tenant_id', 'email', 'role', 'expires_at', 'created_at'])
        .executeTakeFirstOrThrow()

      return reply.status(201).send({
        ...invitation,
        token,
      })
    }
  )
}
