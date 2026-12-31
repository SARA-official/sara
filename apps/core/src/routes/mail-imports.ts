import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { requireAuth } from '../middleware/auth'
import { enqueueMailImport, getMailImport, MailImportError } from '../services/MailImportService'

/** Tenant and user are always verified request context, never import payload fields. */
export async function mailImportRoutes(server: FastifyInstance) {
  server.post('/api/mail-imports', { preHandler: [requireAuth] }, async (request, reply) => {
    const tenantId = request.tenantId, userId = request.user?.id
    if (!tenantId || !userId) return reply.status(401).send({ code: 'UNAUTHORIZED' })
    const body = z.object({ asset_id: z.string().uuid() }).strict().safeParse(request.body)
    if (!body.success) return reply.status(400).send({ code: 'MAIL_IMPORT_INPUT_INVALID' })
    try { return reply.status(202).send(await enqueueMailImport(tenantId, userId, body.data.asset_id)) }
    catch (error) {
      if (error instanceof MailImportError) return reply.status(error.statusCode).send({ code: error.code })
      request.log.error({ err: { name: error instanceof Error ? error.name : 'Error' } }, 'Mail import enqueue failed')
      return reply.status(503).send({ code: 'MAIL_IMPORT_QUEUE_UNAVAILABLE' })
    }
  })
  server.get('/api/mail-imports/:id', { preHandler: [requireAuth] }, async (request, reply) => {
    const tenantId = request.tenantId, userId = request.user?.id
    if (!tenantId || !userId) return reply.status(401).send({ code: 'UNAUTHORIZED' })
    const params = z.object({ id: z.string().regex(/^mail-import-[0-9a-f-]{36}$/) }).safeParse(request.params)
    if (!params.success) return reply.status(404).send({ code: 'MAIL_IMPORT_NOT_FOUND' })
    try { return reply.send(await getMailImport(tenantId, userId, params.data.id)) }
    catch (error) {
      if (error instanceof MailImportError) return reply.status(error.statusCode).send({ code: error.code })
      return reply.status(503).send({ code: 'MAIL_IMPORT_STATUS_UNAVAILABLE' })
    }
  })
}
