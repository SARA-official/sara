import { FastifyInstance } from 'fastify'
import '@fastify/multipart'
import { z } from 'zod'
import { requireAuth } from '../middleware/auth'
import { getRequestActorContext } from '../middleware/request-context'
import { contactEmailImportService } from '../services/ContactEmailImportService'
import { contactFileImportService } from '../services/contacts/imports/service'
import { ImportParseError } from '../services/contacts/imports/parser'
import { contactHatCandidateRoutes } from './contact-candidates-hats'
import { contactUnmatchedRoutes } from './contact-unmatched'

const candidateStatusSchema = z.enum(['pending', 'accepted', 'rejected', 'merged'])

const listQuerySchema = z.object({
  page: z.coerce.number().int().positive().optional().default(1),
  page_size: z.coerce.number().int().positive().max(200).optional().default(100),
  status: z
    .union([candidateStatusSchema, z.literal('all')])
    .optional()
    .default('pending'),
  q: z.string().optional(),
})

const generateBodySchema = z.object({
  limit: z.coerce.number().int().min(25).max(1000).optional().default(250),
})

const candidateParamsSchema = z.object({
  candidateId: z.string().uuid(),
})

const updateCandidateSchema = z.object({
  display_name: z.string().optional().nullable(),
  title_before: z.string().optional().nullable(),
  first_name: z.string().optional().nullable(),
  last_name: z.string().optional().nullable(),
  title_after: z.string().optional().nullable(),
})

const bulkActionSchema = z.object({
  candidate_ids: z.array(z.string().uuid()).min(1).max(500),
})

/**
 * A file Core cannot read at all is a request problem, not a server fault: it answers 400 with the
 * stable reason (`ImportParseError`), so the review can say which line or limit stopped it.
 */
async function withParseErrors<T>(
  reply: { status: (code: number) => { send: (body: unknown) => unknown } },
  run: () => Promise<T>
): Promise<T | unknown> {
  try {
    return await run()
  } catch (error) {
    if (!(error instanceof ImportParseError)) throw error
    return reply.status(400).send({
      error: {
        code: 'IMPORT_FILE_UNREADABLE',
        message: error.message,
        reason: error.reason,
        line: error.line,
      },
    })
  }
}

export async function contactImportRoutes(fastify: FastifyInstance): Promise<void> {
  await contactUnmatchedRoutes(fastify)
  await contactHatCandidateRoutes(fastify)
  const importId = z.object({ id: z.string().uuid() })
  const actor = (request: { tenantId?: string; user?: { id?: string; tenant_id?: string } }) => {
    const tenantId = request.tenantId || request.user?.tenant_id
    const actorId = request.user?.id
    if (!tenantId || !actorId) return null
    return { tenantId, actorId }
  }
  fastify.post('/api/contacts/import', { preHandler: [requireAuth] }, async (request, reply) => {
    const scope = actor(request)
    if (!scope) return reply.status(401).send({ error: 'Unauthorized' })
    const file = await request.file({ limits: { fileSize: 5 * 1024 * 1024, files: 1 } })
    if (!file) return reply.status(400).send({ error: 'File is required' })
    const bytes = await file.toBuffer()
    return withParseErrors(reply, async () => {
      const result = await contactFileImportService.upload(
        scope.tenantId,
        scope.actorId,
        file.filename,
        bytes
      )
      const mappingField = file.fields.mapping
      if (mappingField && !Array.isArray(mappingField) && mappingField.type === 'field') {
        const mapping = z
          .record(z.string(), z.string())
          .parse(JSON.parse(String(mappingField.value)))
        return contactFileImportService.setMapping(
          scope.tenantId,
          scope.actorId,
          result.id,
          mapping
        )
      }
      return result
    })
  })
  fastify.get(
    '/api/contacts/import/jobs/:id',
    { preHandler: [requireAuth] },
    async (request, reply) => {
      const scope = actor(request)
      if (!scope) return reply.status(401).send({ error: 'Unauthorized' })
      return contactFileImportService.get(
        scope.tenantId,
        scope.actorId,
        importId.parse(request.params).id
      )
    }
  )
  fastify.put(
    '/api/contacts/import/jobs/:id/mapping',
    { preHandler: [requireAuth] },
    async (request, reply) => {
      const scope = actor(request)
      if (!scope) return reply.status(401).send({ error: 'Unauthorized' })
      const body = z.object({ mapping: z.record(z.string(), z.string()) }).parse(request.body)
      return contactFileImportService.setMapping(
        scope.tenantId,
        scope.actorId,
        importId.parse(request.params).id,
        body.mapping
      )
    }
  )
  fastify.post(
    '/api/contacts/import/jobs/:id/preview',
    { preHandler: [requireAuth] },
    async (request, reply) => {
      const scope = actor(request)
      if (!scope) return reply.status(401).send({ error: 'Unauthorized' })
      return contactFileImportService.preview(
        scope.tenantId,
        scope.actorId,
        importId.parse(request.params).id
      )
    }
  )
  fastify.post(
    '/api/contacts/import/jobs/:id/confirm',
    { preHandler: [requireAuth] },
    async (request, reply) => {
      const scope = actor(request)
      if (!scope) return reply.status(401).send({ error: 'Unauthorized' })
      const body = z.object({ request_id: z.string().trim().min(1).max(160) }).parse(request.body)
      return contactFileImportService.confirm(
        scope.tenantId,
        scope.actorId,
        importId.parse(request.params).id,
        body.request_id,
        getRequestActorContext(request, 'api')
      )
    }
  )
  fastify.get(
    '/api/contacts/import/email/summary',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['contacts'],
        summary: 'Get email-based contact import summary',
      },
    },
    async (request, reply) => {
      const tenantId = request.tenantId
      const userId = request.user?.id
      if (!tenantId || !userId) return reply.status(401).send({ error: 'Unauthorized' })
      return contactEmailImportService.getSummary(tenantId, userId)
    }
  )

  fastify.post(
    '/api/contacts/import/email/candidates/generate',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['contacts'],
        summary: 'Generate reviewable contact candidates from email intelligence',
      },
    },
    async (request, reply) => {
      const tenantId = request.tenantId || request.user?.tenant_id
      const userId = request.user?.id
      if (!tenantId || !userId) return reply.status(401).send({ error: 'Unauthorized' })
      const body = generateBodySchema.parse(request.body ?? {})
      const result = await contactEmailImportService.generateCandidates({
        tenantId,
        userId,
        limit: body.limit,
      })
      return reply.send({ success: true, ...result })
    }
  )

  fastify.get(
    '/api/contacts/import/email/candidates',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['contacts'],
        summary: 'List email-based contact import candidates',
      },
    },
    async (request, reply) => {
      const tenantId = request.tenantId || request.user?.tenant_id
      const userId = request.user?.id
      if (!tenantId || !userId) return reply.status(401).send({ error: 'Unauthorized' })
      const query = listQuerySchema.parse(request.query ?? {})
      const result = await contactEmailImportService.listCandidates({
        tenantId,
        userId,
        page: query.page,
        pageSize: query.page_size,
        status: query.status === 'all' ? undefined : query.status,
        search: query.q,
      })
      return reply.send(result)
    }
  )

  fastify.patch(
    '/api/contacts/import/email/candidates/:candidateId',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['contacts'],
        summary: 'Update one email-based contact import candidate',
      },
    },
    async (request, reply) => {
      const tenantId = request.tenantId || request.user?.tenant_id
      const userId = request.user?.id
      if (!tenantId || !userId) return reply.status(401).send({ error: 'Unauthorized' })
      const params = candidateParamsSchema.parse(request.params)
      const body = updateCandidateSchema.parse(request.body ?? {})
      const item = await contactEmailImportService.updateCandidate({
        tenantId,
        userId,
        candidateId: params.candidateId,
        displayName: body.display_name,
        titleBefore: body.title_before,
        firstName: body.first_name,
        lastName: body.last_name,
        titleAfter: body.title_after,
      })
      return reply.send({ success: true, item })
    }
  )

  fastify.post(
    '/api/contacts/import/email/candidates/accept',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['contacts'],
        summary: 'Accept email-based contact import candidates',
      },
    },
    async (request, reply) => {
      const tenantId = request.tenantId || request.user?.tenant_id
      const userId = request.user?.id
      if (!tenantId || !userId) return reply.status(401).send({ error: 'Unauthorized' })
      const body = bulkActionSchema.parse(request.body ?? {})
      const result = await contactEmailImportService.acceptCandidates({
        tenantId,
        userId,
        candidateIds: body.candidate_ids,
        actorContext: getRequestActorContext(request, 'api'),
      })
      return reply.send(result)
    }
  )

  fastify.post(
    '/api/contacts/import/email/candidates/reject',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['contacts'],
        summary: 'Reject email-based contact import candidates',
      },
    },
    async (request, reply) => {
      const tenantId = request.tenantId || request.user?.tenant_id
      const userId = request.user?.id
      if (!tenantId || !userId) return reply.status(401).send({ error: 'Unauthorized' })
      const body = bulkActionSchema.parse(request.body ?? {})
      const result = await contactEmailImportService.rejectCandidates({
        tenantId,
        userId,
        candidateIds: body.candidate_ids,
      })
      return reply.send(result)
    }
  )
}
