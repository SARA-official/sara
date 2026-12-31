import type { FastifyInstance, FastifyReply } from 'fastify'
import { z } from 'zod'
import { requireAuth } from '../middleware/auth'
import { withoutDatabaseConnectionScope, withDatabaseConnectionScope } from '../config/database-connection-scope'
import { requireWorkspaceSettingsAdmin } from '../middleware/settingsCapabilities'
import { TenantSettingMutationError } from '../services/TenantSettingsService'
import { loadMailComposeSettings, updateMailComposeSettings, mailComposeSettingsUpdateSchema,
  normalizeMailComposeRecipient, MAIL_VOICE_TEXT_NOT_STYLE_MESSAGES } from '../ai-employees/canonical/sources/mail-compose/settings'
import { MailComposeError } from '../ai-employees/canonical/sources/mail-compose/context'
import { getMailComposeProfile, previewMailCompose } from '../ai-employees/canonical/sources/mail-compose/compose'

const recipient = z.string().trim().email().transform(normalizeMailComposeRecipient)
const profileQuery = z.object({ recipient, email_cursor: z.string().max(4096).optional() }).strict()
const previewBody = z.object({ recipient, intent: z.string().trim().min(1), subject: z.string().optional(),
  reply_message_id: z.string().uuid().optional() }).strict()

async function sendComposeResult(reply: FastifyReply, operation: () => Promise<unknown>) {
  try {
    return reply.send(await operation())
  } catch (error) {
    if (error instanceof MailComposeError) return reply.code(error.status).send({ error: error.message, code: error.code, ...(error.stage_timings_ms ? { stage_timings_ms: error.stage_timings_ms } : {}) })
    throw error
  }
}

export async function mailComposeRoutes(fastify: FastifyInstance) {
  fastify.get('/api/mail-compose/composer/settings', { preHandler: [requireAuth] }, async (request, reply) => {
    reply.header('Cache-Control', 'private, no-store')
    const tenantId = request.tenantId, userId = request.user?.id
    if (!tenantId || !userId) return reply.code(401).send({ error: 'Unauthorized', code: 'UNAUTHORIZED' })
    const settings = await loadMailComposeSettings({ tenantId, userId })
    return { revision: settings.revision, composer: settings.composer }
  })
  fastify.put('/api/mail-compose/composer/settings', { preHandler: [requireAuth, requireWorkspaceSettingsAdmin] }, async (request, reply) => {
    reply.header('Cache-Control', 'private, no-store')
    const tenantId = request.tenantId, userId = request.user?.id
    if (!tenantId || !userId) return reply.code(401).send({ error: 'Unauthorized', code: 'UNAUTHORIZED' })
    const parsed = mailComposeSettingsUpdateSchema.pick({ expected_revision: true, composer: true })
      .required({ composer: true }).safeParse(request.body)
    if (!parsed.success) return reply.code(400).send({ error: 'Invalid Composer settings', code: 'VALIDATION_ERROR' })
    try {
      const settings = await updateMailComposeSettings({ tenantId, userId,
        expectedRevision: parsed.data.expected_revision, composer: parsed.data.composer })
      return { revision: settings.revision, composer: settings.composer }
    } catch (error) {
      if (error instanceof TenantSettingMutationError && error.code === 'STALE_SETTING_REVISION')
        return reply.code(409).send({ error: 'Composer settings changed', code: 'MAIL_VOICE_REVISION_CONFLICT' })
      throw error
    }
  })

  fastify.get('/api/mail-compose/settings', { preHandler: [requireAuth] }, async (request, reply) => {
    reply.header('Cache-Control', 'no-store')
    const tenantId = request.tenantId
    const userId = request.user?.id
    if (!tenantId || !userId) return reply.code(401).send({ error: 'Unauthorized', code: 'UNAUTHORIZED' })
    return reply.send(await loadMailComposeSettings({ tenantId, userId }))
  })
  fastify.put('/api/mail-compose/settings', { preHandler: [requireAuth, requireWorkspaceSettingsAdmin] }, async (request, reply) => {
    reply.header('Cache-Control', 'no-store')
    const tenantId = request.tenantId
    const userId = request.user?.id
    if (!tenantId || !userId) return reply.code(401).send({ error: 'Unauthorized', code: 'UNAUTHORIZED' })
    const parsed = mailComposeSettingsUpdateSchema.safeParse(request.body)
    if (!parsed.success) return reply.code(400).send({ error: 'Invalid mail voice settings', code: 'VALIDATION_ERROR' })
    const { expected_revision, ...settings } = parsed.data
    try {
      return reply.send(await updateMailComposeSettings({ tenantId, userId, expectedRevision: expected_revision, ...settings }))
    } catch (error) {
      if (error instanceof TenantSettingMutationError && error.code === 'STALE_SETTING_REVISION') {
        return reply.code(409).send({ error: 'Mail voice settings changed', code: 'MAIL_VOICE_REVISION_CONFLICT' })
      }
      if (error instanceof MailComposeError) {
        const language = request.headers['accept-language']?.trim().toLowerCase().startsWith('de') ? 'de' : 'en'
        return reply.code(error.status).send({ code: error.code,
          error: error.code === 'MAIL_VOICE_TEXT_NOT_STYLE' ? MAIL_VOICE_TEXT_NOT_STYLE_MESSAGES[language] : error.message })
      }
      throw error
    }
  })
  fastify.get('/api/mail-compose/profile', { preHandler: [requireAuth] }, async (request, reply) => {
    reply.header('Cache-Control', 'no-store')
    const tenantId = request.tenantId
    const userId = request.user?.id
    if (!tenantId || !userId) return reply.code(401).send({ error: 'Unauthorized', code: 'UNAUTHORIZED' })
    const parsed = profileQuery.safeParse(request.query)
    if (!parsed.success) return reply.code(400).send({ error: 'Invalid recipient', code: 'VALIDATION_ERROR' })
    return sendComposeResult(reply, () => withoutDatabaseConnectionScope(() =>
      withDatabaseConnectionScope(() => getMailComposeProfile({ tenantId, userId, ...parsed.data }), { maxConnectionsPerProvider: 2 })))
  })
  fastify.post('/api/mail-compose/preview', { preHandler: [requireAuth] }, async (request, reply) => {
    reply.header('Cache-Control', 'no-store')
    const tenantId = request.tenantId
    const userId = request.user?.id
    if (!tenantId || !userId) return reply.code(401).send({ error: 'Unauthorized', code: 'UNAUTHORIZED' })
    const parsed = previewBody.safeParse(request.body)
    if (!parsed.success) return reply.code(400).send({ error: 'Invalid mail preview request', code: 'VALIDATION_ERROR' })
    return sendComposeResult(reply, () => withoutDatabaseConnectionScope(() =>
      withDatabaseConnectionScope(() => previewMailCompose({ tenantId, userId, ...parsed.data }), { maxConnectionsPerProvider: 2 })))
  })
}
