import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import {
  ContactsV2SelectionCreateSchema,
  ContactsV2BulkJobCreateSchema,
  ContactsV2ExportRequestSchema,
} from '@sara/contracts'
import { requireAuth } from '../middleware/auth'
import { getDatabase } from '../config/database'
import { ContactBulkError, ContactBulkService } from '../services/contacts/bulk/service'
import { ContactSelectionError } from '../services/contacts/read/selection/snapshot'
import { ContactExportService } from '../services/contacts/export/service'

const id = z.string().uuid()

function failure(error: unknown): { status: number; code: string } | null {
  if (error instanceof ContactSelectionError)
    return {
      status:
        error.code === 'unauthorized'
          ? 401
          : error.code === 'request_conflict' || error.code === 'unknown_membership'
            ? 409
            : error.code === 'unavailable'
              ? 503
              : 400,
      code: error.code,
    }
  if (error instanceof ContactBulkError)
    return {
      status:
        error.code === 'unauthorized'
          ? 401
          : error.code === 'request_conflict' || error.code === 'schema_pending'
            ? 409
            : 400,
      code: error.code,
    }
  return null
}

function failureBody(mapped: { code: string }) {
  return { error: mapped.code }
}

const outcomesQuery = z.strictObject({
  outcome: z
    .union([
      z.enum(['applied', 'unchanged', 'forbidden', 'missing', 'failed']),
      z.array(z.enum(['applied', 'unchanged', 'forbidden', 'missing', 'failed'])).max(5),
    ])
    .optional(),
  after: z.string().uuid().optional(),
  limit: z.coerce.number().int().min(1).max(100).default(50),
})

export interface ContactBulkRoutesOptions {
  service?: ContactBulkService
  exports?: ContactExportService
}

export async function contactBulkRoutes(
  server: FastifyInstance,
  options: ContactBulkRoutesOptions = {}
) {
  const service = options.service ?? new ContactBulkService(getDatabase())
  const exports = options.exports ?? new ContactExportService(getDatabase())
  server.post('/selections', { preHandler: [requireAuth] }, async (request, reply) => {
    const body = ContactsV2SelectionCreateSchema.safeParse(request.body)
    if (!body.success) return reply.code(400).send({ error: 'invalid_selection' })
    try {
      return reply.code(201).send(
        await service.createSelection(request, {
          requestKey: body.data.request_key,
          mode: body.data.mode,
          query: body.data.query,
          contactIds: body.data.contact_ids,
        })
      )
    } catch (error) {
      const mapped = failure(error)
      if (mapped) return reply.code(mapped.status).send(failureBody(mapped))
      throw error
    }
  })
  server.post('/bulk-jobs', { preHandler: [requireAuth] }, async (request, reply) => {
    const body = ContactsV2BulkJobCreateSchema.safeParse(request.body)
    if (!body.success) return reply.code(400).send({ error: 'invalid_job' })
    try {
      return reply
        .code(201)
        .send(
          await service.createJob(
            request,
            body.data.request_key,
            body.data.selection_token,
            body.data.operation
          )
        )
    } catch (error) {
      const mapped = failure(error)
      if (mapped) return reply.code(mapped.status).send(failureBody(mapped))
      throw error
    }
  })
  server.get('/bulk-capabilities', { preHandler: [requireAuth] }, async (request, reply) => {
    try {
      return await service.capabilities(request)
    } catch (error) {
      const mapped = failure(error)
      if (mapped) return reply.code(mapped.status).send(failureBody(mapped))
      throw error
    }
  })
  server.get('/bulk-jobs/:id/outcomes', { preHandler: [requireAuth] }, async (request, reply) => {
    const params = z.strictObject({ id }).safeParse(request.params)
    const query = outcomesQuery.safeParse(request.query)
    if (!params.success || !query.success) return reply.code(400).send({ error: 'invalid_job' })
    const kinds = query.data.outcome
    try {
      return await service.listOutcomes(request, params.data.id, {
        outcomes: kinds === undefined ? undefined : Array.isArray(kinds) ? kinds : [kinds],
        after: query.data.after,
        limit: query.data.limit,
      })
    } catch (error) {
      const mapped = failure(error)
      if (mapped) return reply.code(mapped.status).send(failureBody(mapped))
      throw error
    }
  })
  server.get('/bulk-jobs/:id', { preHandler: [requireAuth] }, async (request, reply) => {
    const params = z.strictObject({ id }).safeParse(request.params)
    if (!params.success) return reply.code(400).send({ error: 'invalid_job' })
    try {
      return await service.readJob(request, params.data.id)
    } catch (error) {
      const mapped = failure(error)
      if (mapped) return reply.code(mapped.status).send(failureBody(mapped))
      throw error
    }
  })
  server.post('/bulk-jobs/:id/advance', { preHandler: [requireAuth] }, async (request, reply) => {
    const params = z.strictObject({ id }).safeParse(request.params)
    if (!params.success) return reply.code(400).send({ error: 'invalid_job' })
    try {
      return await service.advance(request, params.data.id)
    } catch (error) {
      const mapped = failure(error)
      if (mapped) return reply.code(mapped.status).send(failureBody(mapped))
      throw error
    }
  })
  server.post('/export', { preHandler: [requireAuth] }, async (request, reply) => {
    const body = ContactsV2ExportRequestSchema.safeParse(request.body)
    if (!body.success) return reply.code(400).send({ error: 'invalid_export' })
    try {
      const stream = await exports.stream(request, body.data.selection_token, body.data.format)
      const file = {
        csv: { extension: 'csv', type: 'text/csv; charset=utf-8' },
        vcard: { extension: 'vcf', type: 'text/vcard; charset=utf-8' },
        json: { extension: 'json', type: 'application/json; charset=utf-8' },
      }[body.data.format]
      return reply
        .header('Cache-Control', 'private, no-store')
        .header('Content-Disposition', `attachment; filename="contacts.${file.extension}"`)
        .type(file.type)
        .send(stream)
    } catch (error) {
      const mapped = failure(error)
      if (mapped) return reply.code(mapped.status).send(failureBody(mapped))
      throw error
    }
  })
}
