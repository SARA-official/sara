import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import {
  ContactsV2FacetQuerySchema,
  ContactsV2FacetsResponseSchema,
  ContactsV2IdSchema,
  ContactsV2ListMailPageResponseSchema,
  ContactsV2ListMailResponseSchema,
  ContactsV2ListOverviewResponseSchema,
  ContactsV2ListQuerySchema,
  contactsV2ResponseJsonSchema,
} from '@sara/contracts'
import { requireAuth } from '../middleware/auth'
import { getDatabase } from '../config/database'
import {
  ContactListReadError,
  ContactListReadService,
  contactListMailMetricDiagnostics,
} from '../services/contacts/read/list/ContactListReadService'

const responseJson = contactsV2ResponseJsonSchema(ContactsV2ListOverviewResponseSchema)
const facetsResponseJson = contactsV2ResponseJsonSchema(ContactsV2FacetsResponseSchema)
const contactIdsSchema = z
  .union([ContactsV2IdSchema, z.array(ContactsV2IdSchema).min(1)])
  .transform((ids) => (typeof ids === 'string' ? [ids] : ids))
const listMailQuerySchema = ContactsV2ListQuerySchema.pick({ activity: true, page_size: true })
  .extend({ contact_id: contactIdsSchema })
  .refine(({ contact_id, page_size }) => contact_id.length <= page_size)
const listMailPageQuerySchema = ContactsV2ListQuerySchema.extend({
  mail_metrics: z.literal('deferred'),
  contact_id: contactIdsSchema.optional(),
}).refine(({ contact_id, page_size }) => (contact_id?.length ?? 0) <= page_size)
const listMailResponseJson = contactsV2ResponseJsonSchema(
  z.union([ContactsV2ListMailPageResponseSchema, ContactsV2ListMailResponseSchema])
)
const errorJson = {
  type: 'object',
  additionalProperties: true,
  properties: {
    error: { type: 'string' },
    request_id: { type: 'string' },
  },
}

function normalizeQuery(input: unknown): Record<string, unknown> {
  if (!input || typeof input !== 'object') return {}
  const source = input as Record<string, unknown>
  const arrayKeys = new Set(['company_ids', 'initiative_ids', 'hat_ids', 'label_ids', 'tags'])
  const query: Record<string, unknown> = { ...source }
  for (const key of arrayKeys) {
    const value = source[key]
    if (typeof value === 'string')
      query[key] = value
        .split(',')
        .map((item) => item.trim())
        .filter(Boolean)
  }
  if (typeof source.page === 'string') query.page = Number(source.page)
  if (typeof source.page_size === 'string') query.page_size = Number(source.page_size)
  return query
}

function normalizeFacetQuery(input: unknown): Record<string, unknown> {
  if (!input || typeof input !== 'object') return {}
  const source = input as Record<string, unknown>
  const query: Record<string, unknown> = { ...source }
  if (typeof source.page === 'string') query.page = Number(source.page)
  if (typeof source.page_size === 'string') query.page_size = Number(source.page_size)
  // A single `keys` value arrives as a string; repeated ones as an array.
  if (typeof source.keys === 'string') query.keys = [source.keys]
  return query
}

export interface ContactOverviewListRoutesOptions {
  readonly service?: ContactListReadService
}

/** Canonical Core list read. It is additive beside the legacy GET /api/contacts route. */
export async function contactOverviewListRoutes(
  server: FastifyInstance,
  options: ContactOverviewListRoutesOptions = {}
) {
  const service = options.service ?? new ContactListReadService(getDatabase())
  server.get(
    '/facets',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['contacts'],
        summary: 'Read tenant-scoped Contacts v2 filter facets',
        response: {
          200: facetsResponseJson,
          400: errorJson,
          401: errorJson,
          409: errorJson,
          500: errorJson,
        },
      },
    },
    async (request, reply) => {
      const parsed = ContactsV2FacetQuerySchema.safeParse(normalizeFacetQuery(request.query))
      if (!parsed.success) return reply.code(400).send({ error: 'invalid_query' })
      if (!request.tenantId || !request.user?.id)
        return reply.code(401).send({ error: 'unauthorized' })
      try {
        const response = await service.readFacets(request, parsed.data, request.id)
        return ContactsV2FacetsResponseSchema.parse(response)
      } catch (error) {
        if (error instanceof ContactListReadError) {
          return reply.code(error.statusCode).send({ error: error.code, request_id: request.id })
        }
        request.log.error({ error }, 'Contacts facet read failed')
        return reply.code(500).send({ error: 'facets_unavailable', request_id: request.id })
      }
    }
  )
  server.get(
    '/list-mail',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['contacts'],
        summary: 'Read mail metrics for visible contacts on one list page',
        response: {
          200: listMailResponseJson,
          400: errorJson,
          401: errorJson,
          409: errorJson,
          500: errorJson,
        },
      },
    },
    async (request, reply) => {
      const input = normalizeQuery(request.query)
      if (!request.tenantId || !request.user?.id)
        return reply.code(401).send({ error: 'unauthorized' })
      try {
        if (input.mail_metrics === 'deferred') {
          const parsed = listMailPageQuerySchema.safeParse(input)
          if (!parsed.success) return reply.code(400).send({ error: 'invalid_query' })
          const { contact_id: contactIds, ...query } = parsed.data
          const response = await service.readContactMailPage(request, query, contactIds ?? [])
          return ContactsV2ListMailPageResponseSchema.parse(response)
        }
        const parsed = listMailQuerySchema.safeParse(input)
        if (!parsed.success) return reply.code(400).send({ error: 'invalid_query' })
        const { contact_id: contactIds, activity } = parsed.data
        const response = await service.readContactMailProjection(request, contactIds, activity)
        return ContactsV2ListMailResponseSchema.parse(response)
      } catch (error) {
        if (error instanceof ContactListReadError) {
          return reply.code(error.statusCode).send({ error: error.code, request_id: request.id })
        }
        request.log.error({ error }, 'Contacts list mail read failed')
        return reply.code(500).send({ error: 'list_unavailable', request_id: request.id })
      }
    }
  )
  server.get(
    '/overview',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['contacts'],
        summary: 'Read the tenant-scoped Contacts v2 list overview',
        response: {
          200: responseJson,
          400: errorJson,
          401: errorJson,
          409: errorJson,
          500: errorJson,
        },
      },
    },
    async (request, reply) => {
      const parsed = ContactsV2ListQuerySchema.safeParse(normalizeQuery(request.query))
      if (!parsed.success) return reply.code(400).send({ error: 'invalid_query' })
      if (!request.tenantId || !request.user?.id)
        return reply.code(401).send({ error: 'unauthorized' })
      try {
        const response = await service.read(request, parsed.data, request.id)
        // How the mail metrics of this read were obtained, for measuring it from outside: the
        // outcome, the milliseconds, and an opaque scope prefix. The body is unaffected.
        const mailMetrics = contactListMailMetricDiagnostics(request)
        if (mailMetrics) {
          void reply.header(
            'Server-Timing',
            `mail-metrics;dur=${mailMetrics.ms};desc="${[
              mailMetrics.outcome,
              mailMetrics.waited ? 'waited' : null,
              `scope=${mailMetrics.scope ?? 'none'}`,
              `bytes=${mailMetrics.entry_bytes ?? 0}`,
              `computed_at=${mailMetrics.computed_at ?? 'none'}`,
            ]
              .filter(Boolean)
              .join(' ')}"`
          )
        }
        return ContactsV2ListOverviewResponseSchema.parse(response)
      } catch (error) {
        if (error instanceof ContactListReadError) {
          return reply.code(error.statusCode).send({ error: error.code, request_id: request.id })
        }
        request.log.error({ error }, 'Contacts list overview read failed')
        return reply.code(500).send({ error: 'list_unavailable', request_id: request.id })
      }
    }
  )
}
