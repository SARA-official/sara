import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import {
  ContactsV2IdSchema,
  ContactsV2TrashResponseSchema,
  contactsV2ResponseJsonSchema,
} from '@sara/contracts'
import { requireAuth } from '../middleware/auth'
import { getRequestActorContext } from '../middleware/request-context'
import { ContactLifecycleService } from '../services/contacts/lifecycle/service'
import { canWriteContacts, requireContactWriter } from '../services/contacts/identity/access'
import { OperationError } from '../utils/errors'

const paramsSchema = z.strictObject({ id: ContactsV2IdSchema })
const versionBody = z.strictObject({ expected_version: z.number().int().positive() })
const trashQuery = z.strictObject({
  page: z.coerce.number().int().positive().default(1),
  page_size: z.coerce.number().int().min(1).max(100).default(25),
})

function failure(error: unknown): { status: number; code: string } | null {
  if (!(error instanceof OperationError)) return null
  return { status: error.statusCode, code: error.code }
}

export async function contactLifecycleRoutes(
  server: FastifyInstance,
  service = new ContactLifecycleService()
) {
  server.get(
    '/trash',
    {
      preHandler: [requireAuth],
      schema: {
        response: {
          200: contactsV2ResponseJsonSchema(ContactsV2TrashResponseSchema),
          400: {
            type: 'object',
            required: ['error'],
            properties: { error: { type: 'string' } },
          },
          401: {
            type: 'object',
            required: ['error'],
            properties: { error: { type: 'string' } },
          },
        },
      },
    },
    async (request, reply) => {
      const query = trashQuery.safeParse(request.query)
      if (!query.success) return reply.code(400).send({ error: 'invalid_query' })
      if (!request.tenantId || !request.user?.id)
        return reply.code(401).send({ error: 'unauthorized' })
      const { page, page_size: pageSize } = query.data
      const trash = await service.trash(request.tenantId, page, pageSize)
      const hasMore = page * pageSize < trash.total
      // Restore is a shared write: a role that only reads is offered it on no row (the restore
      // route refuses it with 403 all the same).
      const items = canWriteContacts(request)
        ? trash.items
        : trash.items.map((item) => ({ ...item, can_restore: false }))
      return ContactsV2TrashResponseSchema.parse({
        schema_version: 'sara.contacts.v2',
        request_id: request.id,
        scope: {
          tenant_id: request.tenantId,
          workspace_id: null,
          principal_id: request.user.id,
          perspective: 'personal',
          account_ids: [],
          permission_revision: 'unversioned',
          applied_filters: {},
        },
        availability: { state: 'ready', reason_code: null, binding_wave: null },
        coverage: {
          quality: hasMore ? 'partial' : 'complete',
          reason_codes: hasMore ? ['more_pages'] : [],
          sources: [{ source: 'person', quality: hasMore ? 'partial' : 'complete' }],
          from: null,
          to: null,
        },
        freshness: {
          state: 'current',
          generated_at: trash.serverNow.toISOString(),
          source_watermark: null,
          projection_version: trash.revision,
        },
        server_now: trash.serverNow.toISOString(),
        data: {
          items,
          page_info: {
            mode: 'page',
            page,
            page_size: pageSize,
            dataset_revision: trash.revision,
            has_more: hasMore,
            next_cursor: hasMore ? String(page + 1) : null,
            full_view_href: null,
          },
          count: { value: trash.total, relation: 'exact' },
          applied_filters: {},
          adjustments: [],
        },
      })
    }
  )

  server.post(
    '/:id/restore',
    { preHandler: [requireAuth, requireContactWriter] },
    async (request, reply) => {
      const params = paramsSchema.safeParse(request.params)
      const body = versionBody.safeParse(request.body)
      if (!params.success || !body.success)
        return reply.code(400).send({ error: 'invalid_request' })
      if (!request.tenantId || !request.user?.id)
        return reply.code(401).send({ error: 'unauthorized' })
      try {
        return await service.restore(
          request.tenantId,
          params.data.id,
          getRequestActorContext(request, 'api'),
          body.data.expected_version
        )
      } catch (error) {
        const mapped = failure(error)
        if (mapped) return reply.code(mapped.status).send({ error: mapped.code })
        throw error
      }
    }
  )
}
