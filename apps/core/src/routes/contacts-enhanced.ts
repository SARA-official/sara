/**
 * Enhanced Person Routes for People Page
 *
 * New API endpoints with pagination, filtering, and search
 */

import { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { contactService } from '../services/ContactService'
import { requireAuth } from '../middleware/auth'

// Enhanced list query schema with pagination and filtering
const enhancedListQuerySchema = z.object({
  activity: z.enum(['active', 'inactive', 'all']).optional(),
  page: z.coerce.number().int().positive().optional().default(1),
  pageSize: z.coerce.number().int().positive().max(100).optional().default(50),
  search: z.string().optional(),
  formality: z.enum(['du', 'Sie', 'unknown']).optional(),
  companyId: z.string().uuid().optional(),
  projectId: z.string().uuid().optional(),
  introducedBy: z.string().uuid().optional(),
  tags: z.preprocess(
    (value) => (typeof value === 'string' ? value.split(',').filter(Boolean) : value),
    z.array(z.string()).optional()
  ),
  sortBy: z.enum(['created_at', 'updated_at', 'last_name']).optional().default('created_at'),
  sortOrder: z.enum(['asc', 'desc']).optional().default('desc'),
})

const filterOptionsQuerySchema = z.object({
  activity: z.enum(['active', 'inactive', 'all']).optional(),
  contactSearch: z.string().trim().optional(),
  tagSearch: z.string().trim().optional(),
  limit: z.coerce.number().int().min(1).max(50).optional().default(25),
})

function extractFirstContactValue(raw: unknown): string | null {
  if (!raw) return null
  if (typeof raw === 'string') {
    const value = raw.trim()
    return value.length > 0 ? value : null
  }
  if (Array.isArray(raw)) {
    for (const entry of raw) {
      const value = extractFirstContactValue(entry)
      if (value) return value
    }
    return null
  }
  if (typeof raw === 'object') {
    const row = raw as Record<string, unknown>
    const keys = ['value', 'email', 'address', 'phone', 'number', 'raw', 'display']
    for (const key of keys) {
      const candidate = row[key]
      if (typeof candidate === 'string' && candidate.trim().length > 0) {
        return candidate.trim()
      }
    }
  }
  return null
}

export async function enhancedContactRoutes(fastify: FastifyInstance) {
  // Enhanced list endpoint with pagination and filtering
  fastify.get(
    '/',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['people'],
        description: 'List persons with pagination, filtering, and search (for People page)',
        querystring: {
          type: 'object',
          properties: {
            tenant_id: { type: 'string', format: 'uuid' },
            activity: { type: 'string', enum: ['active', 'inactive', 'all'] },
            page: { type: 'number', minimum: 1, default: 1 },
            pageSize: { type: 'number', minimum: 1, maximum: 100, default: 50 },
            search: { type: 'string' },
            formality: { type: 'string', enum: ['du', 'Sie', 'unknown'] },
            companyId: { type: 'string', format: 'uuid' },
            projectId: { type: 'string', format: 'uuid' },
            introducedBy: { type: 'string', format: 'uuid' },
            tags: { type: 'array', items: { type: 'string' } },
            sortBy: { type: 'string', enum: ['created_at', 'updated_at', 'last_name'] },
            sortOrder: { type: 'string', enum: ['asc', 'desc'] },
          },
        },
        response: {
          200: {
            type: 'object',
            properties: {
              people: {
                type: 'array',
                items: {
                  type: 'object',
                  properties: {
                    id: { type: 'string' },
                    is_active: { type: 'boolean' },
                    is_internal: { type: 'boolean' },
                    tenant_id: { type: 'string' },
                    title_before: { type: 'string', nullable: true },
                    first_name: { type: 'string' },
                    last_name: { type: 'string' },
                    title_after: { type: 'string', nullable: true },
                    avatar_url: { type: 'string', nullable: true },
                    email: { type: 'string', nullable: true },
                    phone: { type: 'string', nullable: true },
                    linkedin_url: { type: 'string', nullable: true },
                    role: { type: 'string', nullable: true },
                    company_id: { type: 'string', nullable: true },
                    contacts: {
                      type: 'object',
                      nullable: true,
                      additionalProperties: true,
                    },
                    metadata: {
                      type: 'object',
                      nullable: true,
                      additionalProperties: true,
                    },
                    formality: { type: 'string', nullable: true, enum: ['du', 'Sie', 'unknown'] },
                    tags: { type: 'object', nullable: true },
                    created_at: { type: 'string' },
                    updated_at: { type: 'string' },
                    deleted_at: { type: 'string', nullable: true },
                  },
                },
              },
              total: { type: 'number' },
              page: { type: 'number' },
              pageSize: { type: 'number' },
              hasNextPage: { type: 'boolean' },
            },
          },
          400: {
            type: 'object',
            properties: {
              error: { type: 'string' },
            },
          },
        },
      },
    },
    async (request, reply) => {
      const parsed = enhancedListQuerySchema.safeParse(request.query)
      if (!parsed.success) {
        return reply.status(400).send({ error: 'Invalid contact list filters' })
      }
      const query = parsed.data
      const resolvedTenantId = request.tenantId || ''

      if (!resolvedTenantId) {
        return reply.status(400).send({
          error: 'tenant_id is required (either from query string or auth token)',
        })
      }

      const result = await contactService.getPeopleList({
        tenantId: resolvedTenantId,
        activity: query.activity,
        page: query.page,
        pageSize: query.pageSize,
        search: query.search,
        formality: query.formality,
        companyId: query.companyId,
        projectId: query.projectId,
        introducedById: query.introducedBy,
        tags: query.tags,
        sortBy: query.sortBy,
        sortOrder: query.sortOrder,
      })

      const people = result.people.map((person: any) => {
        const contacts = person.contacts || {}
        const email =
          typeof contacts.email === 'string' && contacts.email.trim().length > 0
            ? contacts.email.trim()
            : extractFirstContactValue(contacts.emails)
        const phone =
          typeof contacts.phone === 'string' && contacts.phone.trim().length > 0
            ? contacts.phone.trim()
            : extractFirstContactValue(contacts.phones)
        const role =
          typeof contacts.role === 'string' && contacts.role.trim().length > 0
            ? contacts.role.trim()
            : null

        return {
          ...person,
          email: email || null,
          phone: phone || null,
          role,
        }
      })

      return {
        people,
        total: result.total,
        page: query.page,
        pageSize: query.pageSize,
        hasNextPage: query.page * query.pageSize < result.total,
      }
    }
  )

  fastify.get('/filter-options', { preHandler: [requireAuth] }, async (request, reply) => {
    const parsed = filterOptionsQuerySchema.safeParse(request.query)
    if (!parsed.success) {
      return reply.status(400).send({ error: 'Invalid contact filter option query' })
    }
    const tenantId = request.tenantId
    if (!tenantId) return reply.status(401).send({ error: 'Unauthorized' })

    const [contactResult, tagResult] = await Promise.all([
      contactService.getPeopleList({
        tenantId,
        activity: 'all',
        page: 1,
        pageSize: parsed.data.limit,
        search: parsed.data.contactSearch,
        sortBy: 'last_name',
        sortOrder: 'asc',
      }),
      contactService.getTagFilterOptions({
        tenantId,
        activity: parsed.data.activity,
        search: parsed.data.tagSearch,
        limit: parsed.data.limit,
      }),
    ])

    return {
      contacts: contactResult.people.map((person) => ({
        id: person.id,
        first_name: person.first_name,
        last_name: person.last_name,
        email: typeof person.contacts?.email === 'string' ? person.contacts.email : null,
      })),
      contactTotal: contactResult.total,
      tags: tagResult.tags,
      tagTotal: tagResult.total,
      limit: parsed.data.limit,
    }
  })

  // Enhanced list endpoint with enriched data (for People table with columns)
  fastify.get(
    '/enriched',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['people'],
        description:
          'List persons with enriched data including snapshots, interactions, and bot decisions',
        querystring: {
          type: 'object',
          properties: {
            tenant_id: { type: 'string', format: 'uuid' },
            activity: { type: 'string', enum: ['active', 'inactive', 'all'] },
            page: { type: 'number', minimum: 1, default: 1 },
            pageSize: { type: 'number', minimum: 1, maximum: 100, default: 50 },
            search: { type: 'string' },
            formality: { type: 'string', enum: ['du', 'Sie', 'unknown'] },
            companyId: { type: 'string', format: 'uuid' },
            projectId: { type: 'string', format: 'uuid' },
            introducedBy: { type: 'string', format: 'uuid' },
            tags: { type: 'array', items: { type: 'string' } },
            sortBy: { type: 'string', enum: ['created_at', 'updated_at', 'last_name'] },
            sortOrder: { type: 'string', enum: ['asc', 'desc'] },
          },
        },
      },
    },
    async (request, reply) => {
      const parsed = enhancedListQuerySchema.safeParse(request.query)
      if (!parsed.success) {
        return reply.status(400).send({ error: 'Invalid contact list filters' })
      }
      const query = parsed.data
      const resolvedTenantId = request.tenantId || ''

      if (!resolvedTenantId) {
        return reply.status(400).send({
          error: 'tenant_id is required (either from query string or auth token)',
        })
      }

      const result = await contactService.getPeopleListEnriched({
        userId: request.user?.id,
        tenantId: resolvedTenantId,
        activity: query.activity,
        page: query.page,
        pageSize: query.pageSize,
        search: query.search,
        formality: query.formality,
        companyId: query.companyId,
        projectId: query.projectId,
        introducedById: query.introducedBy,
        tags: query.tags,
        sortBy: query.sortBy,
        sortOrder: query.sortOrder,
      })

      return {
        ...result,
        page: query.page,
        pageSize: query.pageSize,
        hasNextPage: query.page * query.pageSize < result.total,
      }
    }
  )
}
