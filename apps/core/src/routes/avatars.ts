import { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { requireAuth } from '../middleware/auth'
import { avatarStorageService } from '../services/AvatarStorageService'

const paramsSchema = z.object({
  kind: z.enum(['user', 'contact', 'agent']),
  id: z.string().uuid('Invalid avatar subject ID format'),
})

export async function avatarRoutes(fastify: FastifyInstance) {
  fastify.get(
    '/api/avatars/:kind/:id',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['avatars'],
        description: 'Serve a private tenant-scoped avatar image',
      },
    },
    async (request, reply) => {
      const { kind, id } = paramsSchema.parse(request.params)
      const avatar = await avatarStorageService.resolveAvatar({
        kind,
        id,
        tenantId: request.tenantId,
        actorUserId: request.user!.id,
        isPlatformAdmin: request.isPlatformAdmin,
      })

      if (!avatar) {
        return reply.status(404).send({ error: 'Avatar not found' })
      }

      return reply
        .header('content-type', avatar.contentType)
        .header('cache-control', 'private, max-age=300')
        .header('content-length', String(avatar.bytes.length))
        .send(avatar.bytes)
    }
  )
}
