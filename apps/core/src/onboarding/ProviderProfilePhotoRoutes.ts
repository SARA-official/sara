import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { z } from 'zod'
import { requireAuth } from '../middleware/auth'
import { UserAvatarProfileError } from '../routes/user'
import { OperationError } from '../utils/errors'
import { adoptOnboardingProviderPhoto, readOnboardingProviderPhoto } from './ProviderProfilePhoto'

const path = '/api/onboarding/profile-photo'
const adoption = z.object({
  account_id: z.string().uuid(),
  photo_etag: z.string().regex(/^[0-9a-f]{64}$/),
}).strict()

async function handlePhoto(
  request: FastifyRequest,
  reply: FastifyReply,
  work: (actor: { user: NonNullable<FastifyRequest['user']>; tenantId: string }) => Promise<unknown>,
) {
  reply.header('Cache-Control', 'private, no-store')
  try {
    if (!request.user || !request.tenantId) throw new OperationError('Unauthorized.', 'UNAUTHORIZED', 401)
    const data = await work({ user: request.user, tenantId: request.tenantId })
    return { data }
  } catch (error) {
    if (error instanceof z.ZodError) return reply.code(400).send({ error: { code: 'ONBOARDING_INPUT_INVALID' } })
    if (error instanceof OperationError || error instanceof UserAvatarProfileError) {
      return reply.code(error.statusCode).send({ error: { code: error.code } })
    }
    request.log.error('Onboarding provider photo failed')
    return reply.code(500).send({ error: { code: 'ONBOARDING_PROVIDER_PHOTO_UNAVAILABLE' } })
  }
}

export async function registerOnboardingProviderProfilePhotoRoutes(fastify: FastifyInstance) {
  fastify.get(path, { preHandler: [requireAuth] }, (request, reply) =>
    handlePhoto(request, reply, ({ user, tenantId }) =>
      readOnboardingProviderPhoto({ userId: user.id, tenantId })))
  fastify.post(path, { preHandler: [requireAuth] }, (request, reply) =>
    handlePhoto(request, reply, ({ user, tenantId }) =>
      adoptOnboardingProviderPhoto({ userId: user.id, tenantId }, user, adoption.parse(request.body))))
}
