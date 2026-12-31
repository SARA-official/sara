import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { requireAuth } from '../middleware/auth'
import { ContactMergeService } from '../services/contacts/merge/service'
import { ContactMergeError, mergeActor, verifyPreview } from '../services/contacts/merge/types'
import { FIELD_PATHS } from '../services/contacts/merge/preview'

const id = z.string().uuid()
const previewBody = z.object({
  target_contact_id: id,
  source_contact_ids: z.array(id).min(1).max(19),
  expected_versions: z.record(z.string(), z.number().int().positive()).optional(),
  request_id: z.string().optional(),
})
const groupBody = previewBody
  .extend({
    preview_token: z.string().min(1).max(4096),
    field_choices: z.record(z.string(), id).default({}),
  })
  .superRefine((group, context) => {
    for (const field of Object.keys(group.field_choices)) {
      if (!FIELD_PATHS.includes(field as (typeof FIELD_PATHS)[number])) {
        context.addIssue({
          code: 'custom',
          message: 'unknown_field_choice',
          path: ['field_choices', field],
        })
      }
    }
  })
const confirmBody = z.strictObject({
  request_key: z.string().trim().min(1).max(200),
  groups: z.array(groupBody).min(1).max(50),
})

function failure(error: unknown): { status: number; code: string } | null {
  if (!(error instanceof ContactMergeError)) return null
  return {
    status:
      error.code === 'unauthorized'
        ? 401
        : error.code === 'forbidden'
          ? 403
          : error.code === 'not_found'
            ? 404
            : error.code === 'unavailable'
              ? 503
              : error.code === 'invalid_request'
                ? 400
                : 409,
    code: error.code,
  }
}

export async function contactMergeRoutes(
  server: FastifyInstance,
  options: { service?: ContactMergeService } = {}
) {
  const service = options.service ?? new ContactMergeService()
  server.post('/merge/preview', { preHandler: [requireAuth] }, async (request, reply) => {
    const body = previewBody.safeParse(request.body)
    if (!body.success) return reply.code(400).send({ error: 'invalid_request' })
    try {
      const preview = await service.preview(
        request,
        body.data.target_contact_id,
        body.data.source_contact_ids
      )
      for (const [contactId, version] of Object.entries(body.data.expected_versions ?? {})) {
        if (preview.versions[contactId] !== version) throw new ContactMergeError('stale_preview')
      }
      return preview
    } catch (error) {
      const mapped = failure(error)
      if (mapped) return reply.code(mapped.status).send({ error: mapped.code })
      throw error
    }
  })
  server.post('/merge/jobs', { preHandler: [requireAuth] }, async (request, reply) => {
    const body = confirmBody.safeParse(request.body)
    if (!body.success) return reply.code(400).send({ error: 'invalid_request' })
    try {
      return await service.confirm(request, body.data.request_key, body.data.groups)
    } catch (error) {
      const mapped = failure(error)
      if (mapped) return reply.code(mapped.status).send({ error: mapped.code })
      throw error
    }
  })
  server.post('/merge/confirm', { preHandler: [requireAuth] }, async (request, reply) => {
    const body = z
      .strictObject({
        preview_token: z.string().min(1).max(4096),
        request_id: z.string().min(1).max(200),
        field_decisions: z.record(z.string(), id).default({}),
        expected_versions: z.record(z.string(), z.number().int().positive()).default({}),
      })
      .safeParse(request.body)
    if (!body.success) return reply.code(400).send({ error: 'invalid_request' })
    try {
      const { tenantId, userId } = mergeActor(request, true)
      const claim = verifyPreview(body.data.preview_token, tenantId, userId)
      for (const [contactId, version] of Object.entries(body.data.expected_versions)) {
        if (claim.versions[contactId] !== version) throw new ContactMergeError('stale_preview')
      }
      const result = await service.confirm(request, body.data.request_id, [
        {
          target_contact_id: claim.targetId,
          source_contact_ids: claim.sourceIds,
          preview_token: body.data.preview_token,
          field_choices: body.data.field_decisions,
        },
      ])
      if (result.groups[0]?.state !== 'applied') throw new ContactMergeError('conflict')
      return { merged_into_contact_id: claim.targetId, status: 'complete' as const }
    } catch (error) {
      const mapped = failure(error)
      if (mapped) return reply.code(mapped.status).send({ error: mapped.code })
      throw error
    }
  })
}
