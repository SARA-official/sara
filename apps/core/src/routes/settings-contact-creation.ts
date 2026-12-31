import { z } from 'zod'
import type { FastifyPluginAsync } from 'fastify'
import { requireWorkspaceSettingsRead, requireWorkspaceAiRuntimeManage, workspaceCapabilityGranted } from '../middleware/settingsCapabilities'
import { ContactAutoCreationSettingsService, contactAutoCreationMutationSchema } from '../settings/ContactAutoCreationSettingsService'

export const settingsContactCreationRoutes: FastifyPluginAsync<{
  service?: Pick<ContactAutoCreationSettingsService, 'read' | 'update'>
}> = async (fastify, options) => {
  // Lazy service creation preserves registration without opening a database or changing a setting.
  const service = () => options.service ?? new ContactAutoCreationSettingsService()
  fastify.get('/api/settings/contact-creation', { preHandler: [requireWorkspaceSettingsRead] }, async (request, reply) => {
    reply.header('Cache-Control', 'private, no-store')
    if (!request.tenantId) return reply.code(400).send({ code: 'ACTIVE_TENANT_REQUIRED' })
    try { return await service().read(request.tenantId, workspaceCapabilityGranted(request, 'workspace.ai_runtime.manage')) }
    catch { return reply.code(503).send({ code: 'CONTACT_AUTO_CREATION_SETTINGS_UNAVAILABLE' }) }
  })
  fastify.put('/api/settings/contact-creation', { preHandler: [requireWorkspaceAiRuntimeManage] }, async (request, reply) => {
    reply.header('Cache-Control', 'private, no-store')
    if (!request.tenantId || !request.user?.id) return reply.code(401).send({ code: 'UNAUTHORIZED' })
    const parsed = contactAutoCreationMutationSchema.safeParse(request.body)
    const key = z.string().uuid().safeParse(request.headers['idempotency-key'])
    if (!parsed.success || !key.success) return reply.code(400).send({ code: 'INVALID_CONTACT_AUTO_CREATION_MUTATION' })
    try { return await service().update({ tenantId: request.tenantId, actorId: request.user.id,
      requestId: request.id, idempotencyKey: key.data, mutation: parsed.data }) }
    catch (error) {
      const code = error && typeof error === 'object' && 'code' in error ? String(error.code) : ''
      if (['STALE_SETTING_REVISION', 'IDEMPOTENCY_KEY_REUSED'].includes(code)) return reply.code(409).send({ code })
      request.log.error({ code: 'CONTACT_AUTO_CREATION_SETTINGS_WRITE_FAILED' }, 'Contact creation setting update failed')
      return reply.code(503).send({ code: 'CONTACT_AUTO_CREATION_SETTINGS_UNAVAILABLE' })
    }
  })
}
