/**
 * Person Routes
 *
 * REST API endpoints for person CRUD operations
 */

import type {} from '@fastify/multipart'
import { FastifyInstance, type FastifyReply } from 'fastify'
import { z } from 'zod'
import {
  contactService,
  contactsIdentityService,
  getContactDetails,
} from '../services/ContactService'
import { requireAuth } from '../middleware/auth'
import { OperationError } from '../utils/errors'
import { getRequestActorContext } from '../middleware/request-context'
import { avatarStorageService } from '../services/AvatarStorageService'
import {
  ContactsCompanyAssignSchema,
  ContactsCompanyLinkEndSchema,
  ContactsCompanyLinkUpdateSchema,
  ContactsHatAssignSchema,
  ContactsHatLinkUpdateSchema,
  ContactsInitiativeParticipationSchema,
  ContactsRelationCreateSchema,
  ContactsRelationUpdateSchema,
  ContactsRelationIdSchema,
  ContactsRelationOptionsQuerySchema,
  ContactsV2CreateSchema,
  ContactsV2DetailsResponseSchema,
  ContactsV2ErrorSchema,
  ContactsV2MutationResultSchema,
  ContactsV2PatchSchema,
  contactsV2ResponseJsonSchema,
} from '@sara/contracts'
import { dualIdentityResponse } from '../services/contacts/identity/serialization'
import { contactDetailAccess, requireContactWriter } from '../services/contacts/identity/access'
import { ContactMergeService } from '../services/contacts/merge/service'
import { ContactMergeError } from '../services/contacts/merge/types'
import {
  ContactRelationError,
  getContactRelationWriteService,
} from '../services/contacts/relations/ContactRelationWriteService'
import { getContactInitiativeParticipationService } from '../services/contacts/relations/ContactInitiativeParticipationService'
import { contactBusinessRelationshipRoutes } from './contact-business-relationship'
import {
  listContactAvatarCandidates,
  setContactAvatar,
  type AvatarCropHint,
  type ContactAvatarSource,
} from '../services/contacts/avatar/service'

export { requestContactImagesFromSerper, searchDuckDuckGoImages } from '../services/contacts/avatar/service'

const v2DetailsJson = contactsV2ResponseJsonSchema(ContactsV2DetailsResponseSchema)
const v2MutationJson = contactsV2ResponseJsonSchema(ContactsV2MutationResultSchema)
const v2ErrorJson = contactsV2ResponseJsonSchema(ContactsV2ErrorSchema)
const legacyIdentityErrorJson = {
  type: 'object',
  required: ['error'],
  properties: {
    error: {
      type: 'object',
      required: ['message', 'code'],
      additionalProperties: false,
      properties: { message: { type: 'string' }, code: { type: 'string' } },
    },
  },
}
const legacyValidationErrorJson = {
  type: 'object',
  required: ['error'],
  properties: {
    error: { type: 'string' },
    details: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          field: { type: 'string' },
          message: { type: 'string' },
        },
      },
    },
  },
}
const legacyContactsJson = { type: 'object', nullable: true, additionalProperties: true }

function wantsContactsV2(request: { headers: Record<string, unknown> }): boolean {
  return request.headers['x-contacts-contract'] === 'sara.contacts.v2'
}

function sendContactsV2Error(reply: FastifyReply, requestId: string, error: OperationError) {
  return reply.status(error.statusCode).send(
    ContactsV2ErrorSchema.parse({
      error: { code: error.code, message: error.message, request_id: requestId },
    })
  )
}

// ── Contact relationship writes ──────────────────────────────────────────────────────────────
// Companies, hats, legacy projects and recorded person relations answer failures as
// `{ error: { code, message, relation_id? } }` with the codes in `ContactsRelationErrorCodeSchema`.
const contactIdParamsJson = {
  type: 'object',
  properties: { id: { type: 'string', format: 'uuid' } },
  required: ['id'],
}
const contactRelationParams = z.object({ id: ContactsRelationIdSchema })
const companyLinkParams = z.object({
  id: ContactsRelationIdSchema,
  linkId: ContactsRelationIdSchema,
})
const hatLinkParams = z.object({ id: ContactsRelationIdSchema, hatId: ContactsRelationIdSchema })

function sendRelationInvalid(
  reply: FastifyReply,
  issues: ReadonlyArray<{ path: ReadonlyArray<PropertyKey>; message: string }>
) {
  return reply.status(400).send({
    error: { code: 'invalid_request', message: 'Validation failed' },
    details: issues.map((issue) => ({
      field: issue.path.map(String).join('.'),
      message: issue.message,
    })),
  })
}

async function relationWrite(reply: FastifyReply, status: number, action: () => Promise<unknown>) {
  try {
    const result = await action()
    return status === 204 ? reply.status(204).send() : reply.status(status).send(result)
  } catch (error) {
    if (!(error instanceof ContactRelationError)) throw error
    return reply.status(error.status).send({
      error: {
        code: error.code,
        message: error.message,
        ...(error.relationId ? { relation_id: error.relationId } : {}),
      },
    })
  }
}

// Custom UUID validator that accepts database IDs (including test IDs like 00000000-0000-4000-8000-000000000001)
const relaxedUuid = (message: string = 'Invalid ID format') =>
  z
    .string()
    .regex(/^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/, message)

// Validation schemas
const protectedAvatarUrlSchema = z
  .union([
    z.string().url(),
    z.string().regex(/^\/avatar\/(?:user|contact|agent)\/[0-9a-fA-F-]{36}(?:\?v=\d+)?$/),
  ])
  .refine((value) => !value.includes('/storage/v1/object/public/avatars/'), {
    message: 'Public avatar storage URLs are not allowed',
  })

const createContactSchema = z.object({
  tenant_id: relaxedUuid('Invalid tenant ID format').optional(),
  title_before: z.preprocess(
    (value) => (typeof value === 'string' && value.trim() === '' ? null : value),
    z.string().optional().nullable()
  ),
  first_name: z.string().min(1, 'First name is required'),
  last_name: z.string().min(1, 'Last name is required'),
  title_after: z.preprocess(
    (value) => (typeof value === 'string' && value.trim() === '' ? null : value),
    z.string().optional().nullable()
  ),
  nickname: z.string().optional().nullable(),
  notes: z.string().optional().nullable(),
  tags: z.record(z.string(), z.array(z.string())).optional(),
  avatar_url: protectedAvatarUrlSchema.optional().nullable(),
  email: z.preprocess(
    (value) => (typeof value === 'string' && value.trim() === '' ? null : value),
    z.string().email('Invalid email format').optional().nullable()
  ),
  phone: z.preprocess(
    (value) => (typeof value === 'string' && value.trim() === '' ? null : value),
    z.string().optional().nullable()
  ),
  linkedin_url: z.preprocess(
    (value) => (typeof value === 'string' && value.trim() === '' ? null : value),
    z.string().url('Invalid LinkedIn URL').optional().nullable()
  ),
  role: z.preprocess(
    (value) => (typeof value === 'string' && value.trim() === '' ? null : value),
    z.string().optional().nullable()
  ),
  company_id: z.string().uuid('Invalid company ID format').optional().nullable(),
  formality: z.enum(['du', 'Sie', 'unknown']).optional(),
  preferred_language: z.enum(['de', 'en', 'fr', 'es', 'it', 'unknown']).optional(),
  gender: z.enum(['male', 'female', 'non-binary', 'other', 'unknown']).optional(),
})

const updateContactSchema = z.object({
  title_before: z.preprocess(
    (value) => (typeof value === 'string' && value.trim() === '' ? null : value),
    z.string().optional().nullable()
  ),
  first_name: z.string().min(1, 'First name is required').optional(),
  last_name: z.string().min(1, 'Last name is required').optional(),
  title_after: z.preprocess(
    (value) => (typeof value === 'string' && value.trim() === '' ? null : value),
    z.string().optional().nullable()
  ),
  nickname: z.string().optional().nullable(),
  contacts: z
    .object({
      email: z.preprocess(
        (value) => (typeof value === 'string' && value.trim() === '' ? null : value),
        z.string().email('Invalid email format').optional().nullable()
      ),
      phone: z.preprocess(
        (value) => (typeof value === 'string' && value.trim() === '' ? null : value),
        z.string().optional().nullable()
      ),
      role: z.preprocess(
        (value) => (typeof value === 'string' && value.trim() === '' ? null : value),
        z.string().optional().nullable()
      ),
    })
    .passthrough()
    .optional(),
  linkedin_url: z.preprocess(
    (value) => (typeof value === 'string' && value.trim() === '' ? null : value),
    z.string().url('Invalid LinkedIn URL').optional().nullable()
  ),
  formality: z.enum(['du', 'Sie', 'unknown']).optional(),
  preferred_language: z.enum(['de', 'en', 'fr', 'es', 'it', 'unknown']).optional(),
  gender: z.enum(['male', 'female', 'non-binary', 'other', 'unknown']).optional(),
  tags: z.record(z.string(), z.array(z.string())).optional(),
  notes: z.string().optional().nullable(),
  avatar_url: protectedAvatarUrlSchema.optional().nullable(),
})

const paramsSchema = z.object({
  id: z.string().uuid('Invalid person ID format'),
})

const listQuerySchema = z.object({
  tenant_id: z.string().optional(),
})

const lookupByEmailQuerySchema = z.object({
  emails: z.string().min(1),
})

const mergeContactsSchema = z
  .object({
    target_contact_id: relaxedUuid('Invalid target contact ID format').optional(),
    // Backward-compat for older web bundles still posting this key.
    target_person_id: relaxedUuid('Invalid target contact ID format').optional(),
  })
  .refine((row) => Boolean(row.target_contact_id || row.target_person_id), {
    message: 'target_contact_id is required',
  })
  .transform((row) => {
    const targetContactId = row.target_contact_id || row.target_person_id
    return { target_contact_id: targetContactId || '' }
  })

// Enhanced list query schema with pagination and filtering
const enhancedListQuerySchema = z.object({
  tenant_id: z.string().nullable().optional(),
  page: z.coerce.number().int().positive().optional().default(1),
  pageSize: z.coerce.number().int().positive().max(100).optional().default(20),
  search: z.string().optional(),
  project: z.string().uuid().optional(),
  company: z.string().uuid().optional(),
  introducedBy: z.string().uuid().optional(),
  tags: z.preprocess(
    (value) => (typeof value === 'string' ? value.split(',').filter(Boolean) : value),
    z.array(z.string()).optional()
  ),
  formality: z.enum(['du', 'Sie', 'unknown']).optional(),
  sortBy: z.enum(['created_at', 'updated_at', 'last_name']).optional().default('created_at'),
  sortOrder: z.enum(['asc', 'desc']).optional().default('desc'),
})

export async function contactRoutes(fastify: FastifyInstance) {
  contactBusinessRelationshipRoutes(fastify)
  // List all persons
  fastify.get(
    '/lookup-by-email',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['persons'],
        description: 'Lookup contacts by one or more email addresses',
        querystring: {
          type: 'object',
          properties: {
            emails: { type: 'string' },
          },
          required: ['emails'],
        },
      },
    },
    async (request, reply) => {
      const parsed = lookupByEmailQuerySchema.safeParse(request.query)
      if (!parsed.success) {
        return reply.status(400).send({ error: 'Invalid query', details: parsed.error.issues })
      }

      const tenantId = request.tenantId
      if (!tenantId) {
        return reply.status(401).send({ error: 'Unauthorized' })
      }

      const emails = parsed.data.emails
        .split(',')
        .map((value) => value.trim())
        .filter(Boolean)

      return contactService.findByEmails(tenantId, emails)
    }
  )

  fastify.get(
    '/',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['persons'],
        description: 'List all persons',
        querystring: {
          type: 'object',
          properties: {
            tenant_id: { type: 'string', format: 'uuid' },
          },
        },
        response: {
          200: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                id: { type: 'string' },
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
                created_at: { type: 'string' },
                updated_at: { type: 'string' },
                deleted_at: { type: 'string', nullable: true },
              },
            },
          },
          401: {
            type: 'object',
            properties: {
              error: { type: 'string' },
            },
          },
        },
      },
    },
    async (request, reply) => {
      listQuerySchema.parse(request.query)
      const tenantId = request.tenantId
      if (!tenantId) {
        return reply.status(401).send({
          error: 'Unauthorized',
        })
      }
      const persons = await contactService.list(tenantId)
      return persons
    }
  )

  // Enhanced list with pagination and filtering
  // MUST come before /:id to avoid "enhanced" being matched as an ID
  fastify.get(
    '/enhanced',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['persons'],
        description: 'List persons with pagination, filtering, and search',
        querystring: {
          type: 'object',
          properties: {
            tenant_id: { type: 'string' },
            page: { type: 'number', minimum: 1, default: 1 },
            pageSize: { type: 'number', minimum: 1, maximum: 100, default: 20 },
            search: { type: 'string' },
            project: { type: 'string' },
            company: { type: 'string' },
            formality: { type: 'string', enum: ['du', 'Sie', 'unknown'] },
            sortBy: {
              type: 'string',
              enum: ['created_at', 'updated_at', 'last_name'],
              default: 'created_at',
            },
            sortOrder: { type: 'string', enum: ['asc', 'desc'], default: 'desc' },
          },
        },
        response: {
          200: {
            type: 'object',
            properties: {
              data: {
                type: 'array',
                items: {
                  type: 'object',
                  properties: {
                    id: { type: 'string' },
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
                    formality: { type: 'string', enum: ['du', 'Sie', 'unknown'] },
                    tags: { type: 'object' },
                    created_at: { type: 'string' },
                    updated_at: { type: 'string' },
                  },
                },
              },
              total: { type: 'number' },
              page: { type: 'number' },
              pageSize: { type: 'number' },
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
      const params = enhancedListQuerySchema.parse(request.query)
      const tenantId = request.tenantId || ''

      if (!tenantId) {
        return reply.status(400).send({
          error: 'tenant_id is required (either from query string or auth token)',
        })
      }

      const result = await contactService.getPeopleList({
        tenantId,
        page: params.page,
        pageSize: params.pageSize,
        search: params.search,
        formality: params.formality,
        projectId: params.project,
        companyId: params.company,
        introducedById: params.introducedBy,
        tags: params.tags,
        sortBy: params.sortBy,
        sortOrder: params.sortOrder,
      })
      return {
        data: result.people,
        total: result.total,
        page: params.page,
        pageSize: params.pageSize,
      }
    }
  )

  // Relations endpoints - MUST come before /:id to avoid "relations" being matched as an ID.
  // Recorded person relations: the tenant is the authenticated one (a body or query tenant_id is
  // ignored), both people must belong to it, and `notes: null` clears the note.
  fastify.post(
    '/relations',
    {
      preHandler: [requireAuth],
      schema: { tags: ['persons'], description: 'Record a relationship between two contacts' },
    },
    async (request, reply) => {
      const body = ContactsRelationCreateSchema.safeParse(request.body)
      if (!body.success) return sendRelationInvalid(reply, body.error.issues)
      return relationWrite(reply, 201, () =>
        getContactRelationWriteService().createContactRelation(request, {
          contact_id: body.data.contact_id,
          related_contact_id: body.data.related_contact_id,
          type: body.data.type,
          weight: body.data.weight,
          notes: body.data.notes,
        })
      )
    }
  )

  // Update person relation (type, direction, weight, notes) on its original edge
  fastify.patch(
    '/relations/:relationId',
    {
      preHandler: [requireAuth],
      schema: { tags: ['persons'], description: 'Update a recorded relationship' },
    },
    async (request, reply) => {
      const params = z.object({ relationId: ContactsRelationIdSchema }).safeParse(request.params)
      if (!params.success) return sendRelationInvalid(reply, params.error.issues)
      const body = ContactsRelationUpdateSchema.safeParse(request.body)
      if (!body.success) return sendRelationInvalid(reply, body.error.issues)
      // A body tenant_id is accepted for older callers and ignored.
      const { type, weight, notes, contact_id, related_contact_id, expected_version } = body.data
      return relationWrite(reply, 200, () =>
        getContactRelationWriteService().updateContactRelation(request, params.data.relationId, {
          type,
          weight,
          notes,
          contact_id,
          related_contact_id,
          expected_version,
        })
      )
    }
  )

  // Delete person relation (the stored edge, seen from either person)
  fastify.delete(
    '/relations/:relationId',
    {
      preHandler: [requireAuth],
      schema: { tags: ['persons'], description: 'Delete a recorded relationship' },
    },
    async (request, reply) => {
      const params = z.object({ relationId: ContactsRelationIdSchema }).safeParse(request.params)
      if (!params.success) return sendRelationInvalid(reply, params.error.issues)
      return relationWrite(reply, 200, async () => {
        await getContactRelationWriteService().deleteContactRelation(
          request,
          params.data.relationId
        )
        return { success: true }
      })
    }
  )

  // Get person by ID
  fastify.get(
    '/:id',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['persons'],
        description: 'Get person by ID',
        params: {
          type: 'object',
          properties: {
            id: { type: 'string', format: 'uuid' },
          },
          required: ['id'],
        },
        response: {
          200: dualIdentityResponse(
            {
              type: 'object',
              required: ['id'],
              properties: {
                id: { type: 'string' },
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
                nickname: { type: 'string', nullable: true },
                gender: { type: 'string', nullable: true },
                formality: { type: 'string', nullable: true },
                preferred_language: { type: 'string', nullable: true },
                notes: { type: 'string', nullable: true },
                tags: {
                  type: 'object',
                  additionalProperties: { type: 'array', items: { type: 'string' } },
                },
                record_version: { type: 'integer' },
                created_at: { type: 'string' },
                updated_at: { type: 'string' },
                deleted_at: { type: 'string', nullable: true },
              },
            },
            v2DetailsJson
          ),
          404: dualIdentityResponse(legacyIdentityErrorJson, v2ErrorJson),
          401: {
            type: 'object',
            properties: {
              error: { type: 'string' },
            },
          },
        },
      },
    },
    async (request, reply) => {
      const { id } = paramsSchema.parse(request.params)
      const tenantId = request.tenantId
      if (!tenantId) {
        return reply.status(401).send({
          error: 'Unauthorized',
        })
      }
      if (wantsContactsV2(request)) {
        if (!request.user?.id) return reply.status(401).send({ error: 'Unauthorized' })
        try {
          return ContactsV2DetailsResponseSchema.parse(
            await contactsIdentityService.getDetails(
              id,
              tenantId,
              request.user.id,
              request.id,
              contactDetailAccess(request)
            )
          )
        } catch (error) {
          if (error instanceof OperationError) return sendContactsV2Error(reply, request.id, error)
          throw error
        }
      }
      const person = await contactService.getByIdForTenant(id, tenantId)

      if (!person) {
        return reply.status(404).send({
          error: {
            message: 'Person not found',
            code: 'NOT_FOUND',
          },
        })
      }

      return {
        id: person.id,
        tenant_id: person.tenant_id,
        title_before: person.title_before ?? null,
        first_name: person.first_name,
        last_name: person.last_name,
        title_after: person.title_after ?? null,
        avatar_url: person.avatar_url ?? null,
        email: person.contacts?.email || null,
        phone: person.contacts?.phone || null,
        linkedin_url: person.linkedin_url || null,
        role: person.contacts?.role || null,
        company_id: null,
        nickname: person.nickname ?? null,
        gender: person.gender ?? null,
        formality: person.formality ?? null,
        preferred_language: person.preferred_language ?? null,
        notes: person.notes ?? null,
        tags: person.tags ?? {},
        record_version: person.record_version,
        created_at: person.created_at,
        updated_at: person.updated_at,
        // The identity read joins the physical lifecycle column; never report a trashed row as live.
        deleted_at: (person as { deleted_at?: Date | null }).deleted_at ?? null,
      }
    }
  )

  // Create person
  fastify.post(
    '/',
    {
      preHandler: [requireAuth, requireContactWriter],
      schema: {
        tags: ['persons'],
        description: 'Create a new person',
        body: {
          type: 'object',
          required: ['first_name', 'last_name'],
          properties: {
            tenant_id: { type: 'string', format: 'uuid' },
            title_before: { type: 'string', nullable: true },
            first_name: { type: 'string', minLength: 1 },
            last_name: { type: 'string', minLength: 1 },
            title_after: { type: 'string', nullable: true },
            nickname: { type: 'string', nullable: true },
            notes: { type: 'string', nullable: true },
            tags: {
              type: 'object',
              additionalProperties: { type: 'array', items: { type: 'string' } },
            },
            avatar_url: { type: 'string', format: 'uri', nullable: true },
            email: { type: 'string', format: 'email', nullable: true },
            phone: { type: 'string', nullable: true },
            linkedin_url: { type: 'string', format: 'uri', nullable: true },
            role: { type: 'string', nullable: true },
            company_id: { type: 'string', format: 'uuid', nullable: true },
            formality: { type: 'string', enum: ['du', 'Sie', 'unknown'] },
            preferred_language: {
              type: 'string',
              enum: ['de', 'en', 'fr', 'es', 'it', 'unknown'],
            },
            gender: {
              type: 'string',
              enum: ['male', 'female', 'non-binary', 'other', 'unknown'],
            },
          },
        },
        response: {
          201: dualIdentityResponse(
            {
              type: 'object',
              required: ['id'],
              properties: {
                id: { type: 'string' },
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
                formality: { type: 'string', enum: ['du', 'Sie', 'unknown'] },
                preferred_language: {
                  type: 'string',
                  enum: ['de', 'en', 'fr', 'es', 'it', 'unknown'],
                },
                gender: {
                  type: 'string',
                  enum: ['male', 'female', 'non-binary', 'other', 'unknown'],
                },
                nickname: { type: 'string', nullable: true },
                contacts: legacyContactsJson,
                notes: { type: 'string', nullable: true },
                tags: {
                  type: 'object',
                  additionalProperties: { type: 'array', items: { type: 'string' } },
                },
                record_version: { type: 'integer' },
                created_at: { type: 'string' },
                updated_at: { type: 'string' },
                deleted_at: { type: 'string', nullable: true },
              },
            },
            v2MutationJson
          ),
          401: {
            type: 'object',
            properties: {
              error: { type: 'string' },
            },
          },
        },
      },
    },
    async (request, reply) => {
      if (wantsContactsV2(request)) {
        const parsed = ContactsV2CreateSchema.safeParse(request.body)
        if (!parsed.success)
          return sendContactsV2Error(
            reply,
            request.id,
            new OperationError('Invalid contact create request', 'INVALID_QUERY', 400)
          )
        if (!request.tenantId || !request.user?.id)
          return reply.status(401).send({ error: 'Unauthorized' })
        try {
          const result = await contactsIdentityService.create(
            parsed.data,
            request.tenantId,
            request.user.id,
            getRequestActorContext(request, 'api')
          )
          return reply.status(201).send(result)
        } catch (error) {
          if (error instanceof OperationError) return sendContactsV2Error(reply, request.id, error)
          throw error
        }
      }
      const data = createContactSchema.parse(request.body)
      const tenantId = request.tenantId
      if (!tenantId) {
        return reply.status(401).send({
          error: 'Unauthorized',
        })
      }
      // Transform flat email/phone/role to contacts object to match new schema
      const {
        email,
        phone,
        role,
        company_id: companyId,
        formality,
        preferred_language,
        gender,
        tags,
        ...rest
      } = data
      const contactData = {
        ...rest,
        tenant_id: tenantId,
        contacts: {
          email: email || null,
          phone: phone || null,
          role: role || null,
        },
        formality: formality || ('unknown' as const),
        preferred_language: preferred_language || ('de' as const),
        gender: gender || undefined,
        tags: tags ?? {},
      }
      const actorContext = getRequestActorContext(request, 'api')
      const person = await contactService.create(contactData, actorContext, { companyId })
      return reply.status(201).send({
        id: person.id,
        tenant_id: person.tenant_id,
        title_before: person.title_before ?? null,
        first_name: person.first_name,
        last_name: person.last_name,
        title_after: person.title_after ?? null,
        avatar_url: person.avatar_url ?? null,
        email: person.contacts?.email || null,
        phone: person.contacts?.phone || null,
        linkedin_url: person.linkedin_url || null,
        role: person.contacts?.role || null,
        company_id: companyId ?? null,
        formality: person.formality || 'unknown',
        preferred_language: person.preferred_language || 'unknown',
        gender: person.gender || 'unknown',
        nickname: person.nickname ?? null,
        contacts: person.contacts,
        tags: person.tags ?? {},
        notes: person.notes || null,
        record_version: person.record_version,
        created_at: person.created_at,
        updated_at: person.updated_at,
      })
    }
  )

  // Update person
  fastify.patch(
    '/:id',
    {
      preHandler: [requireAuth, requireContactWriter],
      schema: {
        tags: ['persons'],
        description: 'Update person',
        params: {
          type: 'object',
          properties: {
            id: { type: 'string', format: 'uuid' },
          },
          required: ['id'],
        },
        body: {
          type: 'object',
          properties: {
            title_before: { type: 'string', nullable: true },
            first_name: { type: 'string', minLength: 1 },
            last_name: { type: 'string', minLength: 1 },
            title_after: { type: 'string', nullable: true },
            nickname: { type: 'string', nullable: true },
            contacts: {
              type: 'object',
              additionalProperties: true,
              properties: {
                email: { type: 'string', format: 'email', nullable: true },
                phone: { type: 'string', nullable: true },
                role: { type: 'string', nullable: true },
                emails: {
                  type: 'array',
                  items: {
                    type: 'object',
                    additionalProperties: true,
                    properties: {
                      label: { type: 'string' },
                      value: { type: 'string', format: 'email' },
                    },
                  },
                },
              },
            },
            linkedin_url: { type: 'string', format: 'uri', nullable: true },
            formality: { type: 'string', enum: ['du', 'Sie', 'unknown'] },
            preferred_language: { type: 'string', enum: ['de', 'en', 'fr', 'es', 'it', 'unknown'] },
            gender: {
              type: 'string',
              enum: ['male', 'female', 'non-binary', 'other', 'unknown'],
            },
            tags: { type: 'object', additionalProperties: true },
            notes: { type: 'string', nullable: true },
            avatar_url: { type: 'string', format: 'uri', nullable: true },
          },
          additionalProperties: true,
        },
        response: {
          200: dualIdentityResponse(
            {
              type: 'object',
              required: ['id'],
              properties: {
                id: { type: 'string' },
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
                nickname: { type: 'string', nullable: true },
                formality: { type: 'string' },
                preferred_language: { type: 'string' },
                gender: { type: 'string', nullable: true },
                contacts: { type: 'object', additionalProperties: true },
                tags: { type: 'object', additionalProperties: true },
                notes: { type: 'string', nullable: true },
                record_version: { type: 'integer' },
                created_at: { type: 'string' },
                updated_at: { type: 'string' },
                deleted_at: { type: 'string', nullable: true },
              },
              additionalProperties: true,
            },
            v2MutationJson
          ),
          404: dualIdentityResponse(legacyIdentityErrorJson, v2ErrorJson),
          400: dualIdentityResponse(legacyValidationErrorJson, v2ErrorJson),
          401: {
            type: 'object',
            properties: { error: { type: 'string' } },
          },
          409: dualIdentityResponse(legacyIdentityErrorJson, v2ErrorJson),
        },
      },
    },
    async (request, reply) => {
      const { id } = paramsSchema.parse(request.params)
      if (wantsContactsV2(request)) {
        const parsedV2 = ContactsV2PatchSchema.safeParse(request.body)
        if (!parsedV2.success)
          return sendContactsV2Error(
            reply,
            request.id,
            new OperationError('Invalid contact patch request', 'INVALID_QUERY', 400)
          )
        if (!request.tenantId || !request.user?.id)
          return reply.status(401).send({ error: 'Unauthorized' })
        try {
          return await contactsIdentityService.patch(
            id,
            parsedV2.data,
            request.tenantId,
            request.user.id,
            getRequestActorContext(request, 'api')
          )
        } catch (error) {
          if (error instanceof OperationError) return sendContactsV2Error(reply, request.id, error)
          throw error
        }
      }
      const parsed = updateContactSchema.safeParse(request.body)
      if (!parsed.success) {
        return reply.status(400).send({
          error: 'Validation failed',
          details: parsed.error.issues.map((issue) => ({
            field: issue.path.join('.'),
            message: issue.message,
          })),
        })
      }
      const data = parsed.data
      const tenantId = request.tenantId
      if (!tenantId) {
        return reply.status(401).send({ error: 'Unauthorized' })
      }
      const actorContext = getRequestActorContext(request, 'api')

      // Transform the data to match database schema
      // The frontend sends nested contacts, which matches the database JSONB column
      const updateData: any = {}
      if (data.title_before !== undefined) updateData.title_before = data.title_before
      if (data.first_name) updateData.first_name = data.first_name
      if (data.last_name) updateData.last_name = data.last_name
      if (data.title_after !== undefined) updateData.title_after = data.title_after
      if (data.nickname !== undefined) updateData.nickname = data.nickname
      if (data.avatar_url !== undefined) updateData.avatar_url = data.avatar_url
      if (data.contacts !== undefined) updateData.contacts = data.contacts
      if (data.linkedin_url !== undefined) updateData.linkedin_url = data.linkedin_url
      if (data.formality) updateData.formality = data.formality
      if (data.preferred_language) updateData.preferred_language = data.preferred_language
      if (data.gender) updateData.gender = data.gender
      if (data.tags !== undefined) updateData.tags = data.tags
      if (data.notes !== undefined) updateData.notes = data.notes

      try {
        const person = await contactService.update(id, updateData, tenantId, actorContext)

        // Return person in the same format as getContactWithDetails
        // with flattened contacts fields for frontend compatibility
        return {
          id: person.id,
          tenant_id: person.tenant_id,
          title_before: person.title_before ?? null,
          first_name: person.first_name,
          last_name: person.last_name,
          title_after: person.title_after ?? null,
          avatar_url: person.avatar_url ?? null,
          email: person.contacts?.email || null,
          phone: person.contacts?.phone || null,
          linkedin_url: person.linkedin_url || null,
          role: person.contacts?.role || null,
          nickname: person.nickname ?? null,
          formality: person.formality || 'unknown',
          preferred_language: person.preferred_language,
          gender: person.gender,
          contacts: person.contacts,
          tags: person.tags,
          notes: person.notes || null,
          record_version: person.record_version,
          created_at: person.created_at,
          updated_at: person.updated_at,
        }
      } catch (error: any) {
        if (error && error.code === 'CONFLICT') {
          return reply.status(409).send({
            error: {
              message: error.message,
              code: error.code,
            },
          })
        }
        if (error && error.code === 'NOT_FOUND') {
          return reply.status(404).send({
            error: {
              message: error.message,
              code: error.code,
            },
          })
        }
        throw error
      }
    }
  )

  // Merge contact into another contact (source=:id -> target_contact_id).
  fastify.post(
    '/:id/merge',
    {
      preHandler: [requireAuth, requireContactWriter],
      schema: {
        tags: ['persons'],
        description: 'Merge one contact into another through the reviewed merge owner',
        params: {
          type: 'object',
          properties: {
            id: { type: 'string', format: 'uuid' },
          },
          required: ['id'],
        },
        body: {
          type: 'object',
          properties: {
            target_contact_id: { type: 'string', format: 'uuid' },
          },
          required: ['target_contact_id'],
        },
      },
    },
    async (request, reply) => {
      const { id } = paramsSchema.parse(request.params)
      const tenantId = request.tenantId
      if (!tenantId) {
        return reply.status(401).send({
          error: 'Unauthorized',
        })
      }

      let body: { target_contact_id: string }
      try {
        body = mergeContactsSchema.parse(request.body)
      } catch {
        return reply.status(400).send({
          error: {
            message: 'Invalid merge payload. target_contact_id is required.',
            code: 'INVALID_PAYLOAD',
          },
        })
      }
      if (id === body.target_contact_id) {
        return reply.status(400).send({
          error: {
            message: 'Source and target contact must be different',
            code: 'CONFLICT',
          },
        })
      }

      try {
        const merged = await new ContactMergeService().mergeLegacy(
          request,
          id,
          body.target_contact_id
        )
        return reply.send({
          success: true,
          merged_into_contact_id: merged.id,
          merged_contact: merged,
        })
      } catch (error: any) {
        if (error instanceof ContactMergeError) {
          const status =
            error.code === 'not_found'
              ? 404
              : error.code === 'unauthorized'
                ? 401
                : error.code === 'forbidden'
                  ? 403
                  : error.code === 'unavailable'
                    ? 503
                    : 409
          return reply.status(status).send({ error: { message: error.message, code: error.code } })
        }
        if (error && error.code === 'NOT_FOUND') {
          return reply.status(404).send({
            error: {
              message: error.message,
              code: error.code,
            },
          })
        }
        if (error && error.code === 'CONFLICT') {
          return reply.status(409).send({
            error: {
              message: error.message,
              code: error.code,
            },
          })
        }
        throw error
      }
    }
  )

  // Legacy DELETE delegates through ContactService -> ContactLifecycleService.
  fastify.delete(
    '/:id',
    {
      preHandler: [requireAuth, requireContactWriter],
      schema: {
        tags: ['persons'],
        description: 'Delete person (soft delete)',
        params: {
          type: 'object',
          properties: {
            id: { type: 'string', format: 'uuid' },
          },
          required: ['id'],
        },
        response: {
          204: {
            type: 'null',
            description: 'Person deleted successfully',
          },
          400: {
            type: 'object',
            required: ['error'],
            properties: { error: { type: 'string' } },
          },
          404: {
            type: 'object',
            properties: {
              error: {
                type: 'object',
                properties: {
                  message: { type: 'string' },
                  code: { type: 'string' },
                },
              },
            },
          },
          409: {
            type: 'object',
            properties: {
              error: {
                type: 'object',
                properties: {
                  message: { type: 'string' },
                  code: { type: 'string' },
                },
              },
            },
          },
          410: {
            type: 'object',
            properties: {
              error: {
                type: 'object',
                properties: {
                  message: { type: 'string' },
                  code: { type: 'string' },
                },
              },
            },
          },
          401: {
            type: 'object',
            properties: { error: { type: 'string' } },
          },
        },
      },
    },
    async (request, reply) => {
      const { id } = paramsSchema.parse(request.params)
      const tenantId = request.tenantId
      if (!tenantId) {
        return reply.status(401).send({ error: 'Unauthorized' })
      }
      const actorContext = getRequestActorContext(request, 'api')
      const version = z
        .strictObject({ expected_version: z.number().int().positive() })
        .safeParse(request.body)
      if (wantsContactsV2(request) && !version.success) {
        return reply.status(400).send({ error: 'expected_version_required' })
      }
      if (request.body !== undefined && !version.success) {
        return reply.status(400).send({ error: 'invalid_request' })
      }

      try {
        await contactService.delete(
          id,
          tenantId,
          actorContext,
          version.success ? version.data.expected_version : undefined
        )
        return reply.status(204).send()
      } catch (error: any) {
        if (error && error.code === 'CONFLICT') {
          return reply.status(409).send({
            error: {
              message: error.message,
              code: error.code,
            },
          })
        }
        if (error && error.code === 'NOT_FOUND') {
          return reply.status(404).send({
            error: {
              message: error.message,
              code: error.code,
            },
          })
        }
        if (error && error.code === 'RESTORE_EXPIRED') {
          return reply.status(410).send({
            error: { message: error.message, code: error.code },
          })
        }
        throw error
      }
    }
  )

  // Enhanced person details with related data
  fastify.get(
    '/:id/details',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['persons'],
        description: 'Get person with full details including relations and latest snapshot',
        params: {
          type: 'object',
          properties: {
            id: { type: 'string', format: 'uuid' },
          },
          required: ['id'],
        },
        querystring: {
          type: 'object',
          properties: {
            tenant_id: { type: 'string', format: 'uuid' },
          },
        },
        response: {
          200: dualIdentityResponse(
            {
              type: 'object',
              required: ['person'],
              properties: {
                person: {
                  type: 'object',
                  properties: {
                    id: { type: 'string' },
                    tenant_id: { type: 'string' },
                    title_before: { type: 'string', nullable: true },
                    first_name: { type: 'string' },
                    last_name: { type: 'string' },
                    title_after: { type: 'string', nullable: true },
                    nickname: { type: 'string', nullable: true },
                    avatar_url: { type: 'string', nullable: true },
                    email: { type: 'string', nullable: true },
                    phone: { type: 'string', nullable: true },
                    linkedin_url: { type: 'string', nullable: true },
                    role: { type: 'string', nullable: true },
                    company_id: { type: 'string', nullable: true },
                    contacts: {
                      ...legacyContactsJson,
                    },
                    metadata: {
                      type: 'object',
                      nullable: true,
                      additionalProperties: true,
                    },
                    external_contact: {
                      type: 'object',
                      nullable: true,
                      additionalProperties: true,
                    },
                    formality: { type: 'string', enum: ['du', 'Sie', 'unknown'] },
                    preferred_language: { type: 'string', nullable: true },
                    gender: { type: 'string', nullable: true },
                    notes: { type: 'string', nullable: true },
                    record_version: { type: 'integer' },
                    tags: {
                      type: 'object',
                      additionalProperties: { type: 'array', items: { type: 'string' } },
                    },
                    created_at: { type: 'string' },
                    updated_at: { type: 'string' },
                  },
                },
                companies: {
                  type: 'array',
                  items: {
                    type: 'object',
                    properties: {
                      id: { type: 'string' },
                      name: { type: 'string' },
                      role: { type: 'string', nullable: true },
                      department: { type: 'string', nullable: true },
                      is_primary: { type: 'boolean' },
                      started_at: { type: 'string', nullable: true },
                    },
                  },
                },
                projects: {
                  type: 'array',
                  items: {
                    type: 'object',
                    properties: {
                      id: { type: 'string' },
                      name: { type: 'string' },
                      role: { type: 'string', nullable: true },
                      involvement: { type: 'number' },
                    },
                  },
                },
                hats: {
                  type: 'array',
                  items: {
                    type: 'object',
                    properties: {
                      id: { type: 'string' },
                      name: { type: 'string' },
                      description: { type: 'string', nullable: true },
                      icon: { type: 'string' },
                      color: { type: 'string' },
                      role_in_context: { type: 'string', nullable: true },
                    },
                  },
                },
                initiatives: {
                  type: 'array',
                  items: {
                    type: 'object',
                    properties: {
                      id: { type: 'string' },
                      hat_id: { type: 'string' },
                      name: { type: 'string' },
                      status: { type: 'string' },
                      type: { type: 'string' },
                      role: { type: 'string', nullable: true },
                      influence: { type: 'number', nullable: true },
                      note: { type: 'string', nullable: true },
                    },
                  },
                },
              },
            },
            v2DetailsJson
          ),
          400: {
            type: 'object',
            properties: {
              error: { type: 'string' },
            },
          },
          404: dualIdentityResponse(legacyIdentityErrorJson, v2ErrorJson),
          401: {
            type: 'object',
            properties: { error: { type: 'string' } },
          },
        },
      },
    },
    async (request, reply) => {
      const { id } = paramsSchema.parse(request.params)
      const tenantId = request.tenantId

      if (!tenantId) {
        return reply.status(401).send({ error: 'Unauthorized' })
      }
      if (wantsContactsV2(request)) {
        if (!request.user?.id) return reply.status(401).send({ error: 'Unauthorized' })
        try {
          return ContactsV2DetailsResponseSchema.parse(
            await contactsIdentityService.getDetails(
              id,
              tenantId,
              request.user.id,
              request.id,
              contactDetailAccess(request)
            )
          )
        } catch (error) {
          if (error instanceof OperationError) return sendContactsV2Error(reply, request.id, error)
          throw error
        }
      }

      const result = await getContactDetails(id, tenantId)

      if (!result) {
        return reply.status(404).send({
          error: {
            message: 'Person not found',
            code: 'NOT_FOUND',
          },
        })
      }

      // Source IDs are private mailbox provenance. The avatar itself is part of the contact.
      const metadata = result.person.metadata
      if (metadata && typeof metadata === 'object' &&
          ('avatar_source_asset_id' in metadata || 'avatar_source_email_message_id' in metadata ||
            'avatar_source_email_attachment_id' in metadata)) {
        const publicMetadata = { ...metadata }
        delete publicMetadata.avatar_source_asset_id
        delete publicMetadata.avatar_source_email_message_id
        delete publicMetadata.avatar_source_email_attachment_id
        result.person = { ...result.person, metadata: publicMetadata }
      }
      return result
    }
  )

  // Get avatar suggestions for a contact.
  fastify.get(
    '/:id/avatar-candidates',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['persons'],
        description: 'Get avatar image suggestions for a contact',
        params: {
          type: 'object',
          properties: {
            id: { type: 'string', format: 'uuid' },
          },
          required: ['id'],
        },
      },
    },
    async (request, reply) => {
      const { id } = paramsSchema.parse(request.params)
      const tenantId = request.tenantId
      const userId = request.user?.id
      if (!tenantId || !userId) {
        return reply.status(401).send({ error: 'Unauthorized' })
      }

      try {
        return await listContactAvatarCandidates({
          tenantId,
          principalUserId: userId,
          contactId: id,
          aiCaller: false,
        })
      } catch (error) {
        if (!(error instanceof OperationError)) throw error
        return reply.status(error.statusCode).send({
          error: { message: error.message, code: error.code },
        })
      }
    }
  )

  // Upload or set a contact avatar from one selected image.
  fastify.post(
    '/:id/avatar',
    {
      preHandler: [requireAuth, requireContactWriter],
    },
    async (request, reply) => {
      const { id } = paramsSchema.parse(request.params)
      const tenantId = request.tenantId
      const userId = request.user?.id
      if (!tenantId || !userId) {
        return reply.status(401).send({ error: 'Unauthorized' })
      }

      let source: ContactAvatarSource
      let crop: AvatarCropHint | undefined
      let urlSource: string | undefined
      const contentType = String(request.headers['content-type'] || '')
      if (contentType.startsWith('multipart/form-data')) {
        const data = await request.file()
        if (!data) {
          return reply.status(400).send({ error: 'No file uploaded' })
        }

        const allowed = ['image/jpeg', 'image/png', 'image/webp', 'image/gif']
        if (!data.mimetype || !allowed.includes(data.mimetype)) {
          return reply.status(400).send({
            error: 'Invalid file type. Only JPG, PNG, WebP, and GIF are allowed',
          })
        }

        const bytes = await data.toBuffer()
        if (bytes.length > 12 * 1024 * 1024) {
          return reply.status(400).send({ error: 'File too large. Maximum size is 12MB' })
        }
        source = { kind: 'upload', bytes }
      } else {
        const body = z
          .object({
            image_url: z.string().url().optional(),
            asset_id: z.string().uuid().optional(),
            email_attachment_id: z.string().uuid().optional(),
            source: z.string().max(120).optional(),
            crop: z
              .object({
                zoom: z.number().min(1).max(2.5).optional(),
                offset_x: z.number().min(-100).max(100).optional(),
                offset_y: z.number().min(-100).max(100).optional(),
              })
              .optional(),
          })
          .refine(
            ({ image_url, asset_id, email_attachment_id }) =>
              [image_url, asset_id, email_attachment_id].filter(Boolean).length === 1,
            'Provide exactly one image_url, asset_id, or email_attachment_id'
          )
          .safeParse(request.body)

        if (!body.success) {
          return reply.status(400).send({
            error: 'Invalid request body. Expected multipart upload or JSON with one image source.',
            details: body.error.issues,
          })
        }
        const { image_url, asset_id, email_attachment_id } = body.data
        if (asset_id) source = { kind: 'asset', asset_id }
        else if (email_attachment_id) source = { kind: 'mail_attachment', email_attachment_id }
        else source = { kind: 'url', image_url: image_url! }
        crop = body.data.crop
        urlSource = body.data.source
      }

      try {
        return await setContactAvatar({
          tenantId,
          principalUserId: userId,
          contactId: id,
          source,
          crop,
          urlSource,
          actorContext: getRequestActorContext(request, 'api'),
          aiCaller: false,
          log: request.log,
        })
      } catch (error) {
        if (!(error instanceof OperationError)) throw error
        const reason = error.code === 'MAIL_IMAGE_UNAVAILABLE' ? error.params?.reason : null
        return reply.status(error.statusCode).send({
          error: { message: error.message, code: error.code },
          ...(typeof reason === 'string'
            ? { mail_images_unavailable: { count: 1, reasons: { [reason]: 1 } } }
            : {}),
        })
      }
    }
  )

  // Remove contact avatar.
  fastify.delete(
    '/:id/avatar',
    {
      preHandler: [requireAuth, requireContactWriter],
    },
    async (request, reply) => {
      const { id } = paramsSchema.parse(request.params)
      const tenantId = request.tenantId
      if (!tenantId) {
        return reply.status(401).send({ error: 'Unauthorized' })
      }

      const person = await contactService.getByIdForTenant(id, tenantId)
      if (!person) {
        return reply.status(404).send({
          error: {
            message: 'Person not found',
            code: 'NOT_FOUND',
          },
        })
      }
      // A trashed contact is read-only until restored: no avatar is stored for it.
      if ((person as { deleted_at?: Date | null }).deleted_at) {
        return reply.status(409).send({
          error: {
            message: 'Contact is in the trash; restore it before changing its avatar',
            code: 'CONTACT_IN_TRASH',
          },
        })
      }

      const metadata =
        person.metadata && typeof person.metadata === 'object' ? { ...person.metadata } : {}
      delete (metadata as Record<string, unknown>).avatar_asset_id
      delete (metadata as Record<string, unknown>).avatar_source_asset_id
      delete (metadata as Record<string, unknown>).avatar_source_email_message_id
      delete (metadata as Record<string, unknown>).avatar_source_email_attachment_id
      ;(metadata as Record<string, unknown>).avatar_source = 'removed'
      ;(metadata as Record<string, unknown>).avatar_updated_at = new Date().toISOString()

      const actorContext = getRequestActorContext(request, 'api')
      await contactService.update(
        id,
        {
          avatar_url: null,
          metadata,
        },
        tenantId,
        actorContext
      )
      await avatarStorageService.clearContactAvatarReference(tenantId, id)

      return reply.status(204).send()
    }
  )

  // Update person formality (du/Sie toggle)
  fastify.patch(
    '/:id/formality',
    {
      preHandler: [requireAuth, requireContactWriter],
      schema: {
        tags: ['persons'],
        description: 'Update person formality setting (du/Sie/unknown)',
        params: {
          type: 'object',
          properties: {
            id: { type: 'string', format: 'uuid' },
          },
          required: ['id'],
        },
        querystring: {
          type: 'object',
          properties: {
            tenant_id: { type: 'string', format: 'uuid' },
          },
        },
        body: {
          type: 'object',
          required: ['formality'],
          properties: {
            formality: {
              type: 'string',
              enum: ['du', 'Sie', 'unknown'],
            },
          },
        },
        response: {
          200: {
            type: 'object',
            properties: {
              id: { type: 'string' },
              tenant_id: { type: 'string' },
              first_name: { type: 'string' },
              last_name: { type: 'string' },
              formality: { type: 'string', enum: ['du', 'Sie', 'unknown'] },
              updated_at: { type: 'string' },
            },
          },
          400: {
            type: 'object',
            properties: {
              error: { type: 'string' },
            },
          },
          404: {
            type: 'object',
            properties: {
              error: {
                type: 'object',
                properties: {
                  message: { type: 'string' },
                  code: { type: 'string' },
                },
              },
            },
          },
        },
      },
    },
    async (request, reply) => {
      const { id } = paramsSchema.parse(request.params)
      // Use tenant_id from query string or auth context
      const query = request.query as Record<string, unknown>
      const tenantId = (query.tenant_id as string) || request.tenantId

      if (!tenantId) {
        return reply.status(400).send({
          error: 'tenant_id is required (either from query string or auth token)',
        })
      }

      const { formality } = z
        .object({
          formality: z.enum(['du', 'Sie', 'unknown']),
        })
        .parse(request.body)

      try {
        const person = await contactService.updateContactFormality(id, formality, tenantId)
        return person
      } catch (error) {
        if (error instanceof OperationError && error.code === 'NOT_FOUND') {
          return reply.status(404).send({
            error: {
              message: error.message,
              code: error.code,
            },
          })
        }
        throw error
      }
    }
  )

  // Update person tags
  fastify.patch(
    '/:id/tags',
    {
      preHandler: [requireAuth, requireContactWriter],
      schema: {
        tags: ['persons'],
        description: 'Update person tags',
        params: {
          type: 'object',
          properties: {
            id: { type: 'string', format: 'uuid' },
          },
          required: ['id'],
        },
        querystring: {
          type: 'object',
          properties: {
            tenant_id: { type: 'string', format: 'uuid' },
          },
          required: ['tenant_id'],
        },
        body: {
          type: 'object',
          required: ['tags'],
          properties: {
            tags: {
              oneOf: [
                {
                  type: 'object',
                  additionalProperties: {
                    type: 'array',
                    items: { type: 'string' },
                  },
                },
                {
                  type: 'array',
                  items: { type: 'string' },
                },
              ],
            },
          },
        },
        response: {
          200: {
            type: 'object',
            properties: {
              id: { type: 'string' },
              tenant_id: { type: 'string' },
              tags: { type: 'object' },
              updated_at: { type: 'string' },
            },
          },
          400: {
            type: 'object',
            properties: {
              error: { type: 'string' },
            },
          },
          404: {
            type: 'object',
            properties: {
              error: {
                type: 'object',
                properties: {
                  message: { type: 'string' },
                  code: { type: 'string' },
                },
              },
            },
          },
        },
      },
    },
    async (request, reply) => {
      const { id } = paramsSchema.parse(request.params)
      // Use tenant_id from auth context (set by requireAuth middleware)
      const tenantId = request.tenantId

      if (!tenantId) {
        return reply.status(400).send({
          error: 'tenant_id not found in auth context',
        })
      }

      const { tags: submittedTags } = z
        .object({
          tags: z.union([z.record(z.string(), z.array(z.string())), z.array(z.string())]),
        })
        .parse(request.body)
      const tags = Array.isArray(submittedTags) ? { general: submittedTags } : submittedTags

      try {
        const person = await contactService.updateContactTags(id, tags, tenantId)
        return person
      } catch (error) {
        if (error instanceof OperationError && error.code === 'NOT_FOUND') {
          return reply.status(404).send({
            error: {
              message: error.message,
              code: error.code,
            },
          })
        }
        throw error
      }
    }
  )

  // Get person's relationships
  fastify.get(
    '/:id/relations',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['persons'],
        description: 'Get person-to-person relationships',
        params: {
          type: 'object',
          properties: {
            id: { type: 'string', format: 'uuid' },
          },
          required: ['id'],
        },
        response: {
          200: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                id: { type: 'string' },
                contact_id: { type: 'string' },
                related_contact_id: { type: 'string' },
                type: {
                  type: 'string',
                  enum: [
                    'introduced_by',
                    'dislikes',
                    'collaborator',
                    'referred_by',
                    'gatekeeper_for',
                  ],
                },
                related_person: {
                  type: 'object',
                  properties: {
                    id: { type: 'string' },
                    first_name: { type: 'string' },
                    last_name: { type: 'string' },
                    email: { type: 'string', nullable: true },
                    title: { type: 'string', nullable: true },
                    company_id: { type: 'string', nullable: true },
                  },
                },
                weight: { type: 'number', nullable: true },
                notes: { type: 'string', nullable: true },
                source_interaction_id: { type: 'string', nullable: true },
              },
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
      const { id } = paramsSchema.parse(request.params)
      // Use tenant_id from auth context (set by optionalAuth middleware) or query string
      const tenantId = request.tenantId || (request.query as any).tenant_id

      if (!tenantId) {
        return reply.status(400).send({
          error: 'tenant_id is required (from auth token or query string)',
        })
      }

      const relations = await contactService.getContactRelations(id, tenantId)

      return relations
    }
  )

  // Get person's AI snapshots
  fastify.get(
    '/:id/snapshots',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['persons'],
        description: 'Get person AI snapshots',
        params: {
          type: 'object',
          properties: {
            id: { type: 'string', format: 'uuid' },
          },
          required: ['id'],
        },
        querystring: {
          type: 'object',
          properties: {
            tenant_id: { type: 'string', format: 'uuid' },
            limit: { type: 'number', minimum: 1, maximum: 100, default: 10 },
          },
          required: ['tenant_id'],
        },
        response: {
          200: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                id: { type: 'string' },
                summary: { type: 'string', nullable: true },
                next_action: { type: 'string', nullable: true },
                created_at: { type: 'string' },
              },
            },
          },
        },
      },
    },
    async (request, _reply) => {
      const { id } = paramsSchema.parse(request.params)
      const { tenant_id: tenantId, limit = 10 } = z
        .object({
          tenant_id: z.string().uuid(),
          limit: z.coerce.number().int().positive().max(100).optional().default(10),
        })
        .parse(request.query)

      const snapshots = await contactService.getContactSnapshots(id, tenantId, { limit })

      return snapshots
    }
  )

  // Get person's AI proposals
  fastify.get(
    '/:id/proposals',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['persons'],
        description: 'Get person AI proposals',
        params: {
          type: 'object',
          properties: {
            id: { type: 'string', format: 'uuid' },
          },
          required: ['id'],
        },
        querystring: {
          type: 'object',
          properties: {
            tenant_id: { type: 'string', format: 'uuid' },
            limit: { type: 'number', minimum: 1, maximum: 100, default: 10 },
          },
        },
        response: {
          200: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                id: { type: 'string' },
                original_text: { type: 'string', nullable: true },
                final_text: { type: 'string', nullable: true },
                was_edited: { type: 'boolean' },
                status: { type: 'string' },
                created_at: { type: 'string' },
              },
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
      const { id } = paramsSchema.parse(request.params)
      // Parse query string - tenant_id is optional if auth provides it
      const queryParams = z
        .object({
          tenant_id: z.string().uuid().optional(),
          limit: z.coerce.number().int().positive().max(100).optional().default(10),
        })
        .safeParse(request.query)

      if (!queryParams.success) {
        return reply.status(400).send({
          error: 'Invalid query parameters',
          details: queryParams.error.issues,
        })
      }

      const tenantId = request.tenantId

      if (!tenantId) {
        return reply.status(400).send({
          error: 'tenant_id is required (from query string or auth token)',
        })
      }

      const proposals = await contactService.getContactProposals(id, tenantId, {
        userId: request.user?.id,
        limit: queryParams.data.limit,
      })

      return proposals
    }
  )

  // IMPORTANT: More specific routes MUST be registered BEFORE generic :id route
  // This is because Fastify matches routes in registration order

  // Assign company to person: a new current employment link. A company the person already works
  // at, or worked at before (the link keeps `UNIQUE (person, company)` until history exists),
  // answers 409 with `already_linked` or `rejoin_needs_history` and the existing link's id.
  fastify.post(
    '/:id/companies',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['persons'],
        description: 'Link a company to a contact as a current employment',
        params: contactIdParamsJson,
      },
    },
    async (request, reply) => {
      const params = contactRelationParams.safeParse(request.params)
      if (!params.success) return sendRelationInvalid(reply, params.error.issues)
      const body = ContactsCompanyAssignSchema.safeParse(request.body)
      if (!body.success) return sendRelationInvalid(reply, body.error.issues)
      return relationWrite(reply, 201, () =>
        getContactRelationWriteService().assignCompany(request, params.data.id, body.data)
      )
    }
  )

  // Edit one employment link in place: role, department, operational email/phone, period, and
  // whether it is this person's primary company (one per person, set in the same transaction).
  fastify.patch(
    '/:id/companies/links/:linkId',
    {
      preHandler: [requireAuth],
      schema: { tags: ['persons'], description: "Edit one of a contact's employment links" },
    },
    async (request, reply) => {
      const params = companyLinkParams.safeParse(request.params)
      if (!params.success) return sendRelationInvalid(reply, params.error.issues)
      const body = ContactsCompanyLinkUpdateSchema.safeParse(request.body)
      if (!body.success) return sendRelationInvalid(reply, body.error.issues)
      return relationWrite(reply, 200, () =>
        getContactRelationWriteService().updateCompanyLink(
          request,
          params.data.id,
          params.data.linkId,
          body.data
        )
      )
    }
  )

  // End an employment: it stays as history (not current, not primary, with its end date).
  fastify.post(
    '/:id/companies/links/:linkId/end',
    {
      preHandler: [requireAuth],
      schema: { tags: ['persons'], description: 'End an employment and keep it as history' },
    },
    async (request, reply) => {
      const params = companyLinkParams.safeParse(request.params)
      if (!params.success) return sendRelationInvalid(reply, params.error.issues)
      const body = ContactsCompanyLinkEndSchema.safeParse(request.body ?? {})
      if (!body.success) return sendRelationInvalid(reply, body.error.issues)
      return relationWrite(reply, 200, () =>
        getContactRelationWriteService().endCompanyLink(
          request,
          params.data.id,
          { linkId: params.data.linkId },
          body.data
        )
      )
    }
  )

  // Remove a mistaken employment entry. This deletes the link and its history; ending is the
  // action that keeps history.
  fastify.delete(
    '/:id/companies/links/:linkId',
    {
      preHandler: [requireAuth],
      schema: { tags: ['persons'], description: 'Delete a mistaken employment entry' },
    },
    async (request, reply) => {
      const params = companyLinkParams.safeParse(request.params)
      if (!params.success) return sendRelationInvalid(reply, params.error.issues)
      return relationWrite(reply, 204, () =>
        getContactRelationWriteService().removeCompanyLink(
          request,
          params.data.id,
          params.data.linkId
        )
      )
    }
  )

  // Unassign company from person (addressed by company): ends the current employment and keeps
  // it as history, as the company-side route does. Deleting an entry is the link-id route above.
  fastify.delete(
    '/:id/companies/:companyId',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['persons'],
        description: "End a contact's current employment at a company (history is kept)",
      },
    },
    async (request, reply) => {
      const params = z
        .object({ id: ContactsRelationIdSchema, companyId: ContactsRelationIdSchema })
        .safeParse(request.params)
      if (!params.success) return sendRelationInvalid(reply, params.error.issues)
      return relationWrite(reply, 204, () =>
        getContactRelationWriteService().endCompanyLink(request, params.data.id, {
          companyId: params.data.companyId,
        })
      )
    }
  )

  // Assign hat to person
  fastify.post(
    '/:id/hats',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['persons'],
        description: 'Assign a hat to a contact',
        params: contactIdParamsJson,
      },
    },
    async (request, reply) => {
      const params = contactRelationParams.safeParse(request.params)
      if (!params.success) return sendRelationInvalid(reply, params.error.issues)
      const body = ContactsHatAssignSchema.safeParse(request.body)
      if (!body.success) return sendRelationInvalid(reply, body.error.issues)
      return relationWrite(reply, 201, () =>
        getContactRelationWriteService().assignHat(request, params.data.id, body.data)
      )
    }
  )

  // Edit a hat assignment: role in context, primary (one per contact), active (deactivate or
  // reactivate without losing the assignment).
  fastify.patch(
    '/:id/hats/:hatId',
    {
      preHandler: [requireAuth],
      schema: { tags: ['persons'], description: "Edit a contact's hat assignment" },
    },
    async (request, reply) => {
      const params = hatLinkParams.safeParse(request.params)
      if (!params.success) return sendRelationInvalid(reply, params.error.issues)
      const body = ContactsHatLinkUpdateSchema.safeParse(request.body)
      if (!body.success) return sendRelationInvalid(reply, body.error.issues)
      return relationWrite(reply, 200, () =>
        getContactRelationWriteService().updateHatLink(
          request,
          params.data.id,
          params.data.hatId,
          body.data
        )
      )
    }
  )

  // Unassign hat from person (the hat itself stays)
  fastify.delete(
    '/:id/hats/:hatId',
    {
      preHandler: [requireAuth],
      schema: { tags: ['persons'], description: 'Remove a hat from a contact' },
    },
    async (request, reply) => {
      const params = hatLinkParams.safeParse(request.params)
      if (!params.success) return sendRelationInvalid(reply, params.error.issues)
      return relationWrite(reply, 204, () =>
        getContactRelationWriteService().removeHat(request, params.data.id, params.data.hatId)
      )
    }
  )

  // Companies or hats to offer in the assign forms, searched and counted by Core.
  fastify.get(
    '/:id/relationship-options',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['persons'],
        description: "Companies or hats matching a name, with the contact's existing link",
      },
    },
    async (request, reply) => {
      const params = contactRelationParams.safeParse(request.params)
      if (!params.success) return sendRelationInvalid(reply, params.error.issues)
      const query = ContactsRelationOptionsQuerySchema.safeParse(request.query)
      if (!query.success) return sendRelationInvalid(reply, query.error.issues)
      return relationWrite(reply, 200, () =>
        getContactRelationWriteService().options(request, params.data.id, query.data)
      )
    }
  )

  // Assign initiative to person
  fastify.post(
    '/:id/initiatives',
    {
      preHandler: [requireAuth, requireContactWriter],
      schema: {
        tags: ['persons'],
        description: 'Assign an initiative to a person',
        params: {
          type: 'object',
          properties: {
            id: { type: 'string', format: 'uuid' },
          },
          required: ['id'],
        },
        querystring: {
          type: 'object',
          properties: {
            tenant_id: { type: 'string', format: 'uuid' },
          },
        },
        body: {
          type: 'object',
          required: ['initiative_id'],
          properties: {
            initiative_id: { type: 'string', format: 'uuid' },
            role: { type: 'string' },
            influence: { type: 'number', minimum: 1, maximum: 5 },
            note: { type: 'string' },
          },
        },
      },
    },
    async (request, reply) => {
      const { id } = paramsSchema.parse(request.params)
      const query = request.query as Record<string, unknown>
      const tenantId = (query.tenant_id as string) || request.tenantId

      if (!tenantId) {
        return reply.status(400).send({
          error: 'tenant_id is required (from query string or auth token)',
        })
      }

      const bodySchema = z.object({
        initiative_id: relaxedUuid('Invalid initiative ID format'),
        role: z.string().optional(),
        influence: z.number().int().min(1).max(5).optional(),
        note: z.string().optional(),
      })

      const validationResult = bodySchema.safeParse(request.body)
      if (!validationResult.success) {
        return reply.status(400).send({
          error: 'Validation failed',
          details: validationResult.error.issues,
        })
      }

      const data = validationResult.data

      // The initiative owns its stakeholders: this goes through its intent registry
      // (`initiative.stakeholder.upsert`), which touches only this contact's participation row,
      // so no other stakeholder of the initiative can be lost. Sending it again edits the row.
      try {
        const assignment = await getContactInitiativeParticipationService().upsert(
          request,
          id,
          data.initiative_id,
          { role: data.role ?? null, influence: data.influence ?? null, note: data.note ?? null },
          // Joining twice stays a conflict, as this route has always answered; the PATCH below
          // is the way to change what is recorded about an existing participation.
          { refuseExisting: true }
        )
        return reply.status(201).send(assignment)
      } catch (error) {
        if (error instanceof ContactRelationError) {
          return reply
            .status(error.status)
            .send({ error: { message: error.message, code: error.code } })
        }
        throw error
      }
    }
  )

  // Edit this contact's role, influence and note in one initiative. Same intent as the assign:
  // it writes exactly this participation row, so nobody else's participation is touched.
  fastify.patch(
    '/:id/initiatives/:initiativeId',
    {
      preHandler: [requireAuth, requireContactWriter],
      schema: {
        tags: ['persons'],
        description: "Edit this contact's participation in one initiative",
      },
    },
    async (request, reply) => {
      const params = z
        .strictObject({
          id: relaxedUuid('Invalid person ID format'),
          initiativeId: relaxedUuid('Invalid initiative ID format'),
        })
        .safeParse(request.params)
      const body = ContactsInitiativeParticipationSchema.safeParse(request.body)
      if (!params.success || !body.success)
        return reply
          .status(400)
          .send({ error: { message: 'Validation failed', code: 'invalid_request' } })
      try {
        return await getContactInitiativeParticipationService().upsert(
          request,
          params.data.id,
          params.data.initiativeId,
          body.data
        )
      } catch (error) {
        if (error instanceof ContactRelationError) {
          return reply
            .status(error.status)
            .send({ error: { message: error.message, code: error.code } })
        }
        throw error
      }
    }
  )

  // Unassign initiative from person
  fastify.delete(
    '/:id/initiatives/:initiativeId',
    {
      preHandler: [requireAuth, requireContactWriter],
      schema: {
        tags: ['persons'],
        description: 'Unassign an initiative from a person',
        params: {
          type: 'object',
          properties: {
            id: { type: 'string', format: 'uuid' },
            initiativeId: { type: 'string', format: 'uuid' },
          },
          required: ['id', 'initiativeId'],
        },
        querystring: {
          type: 'object',
          properties: {
            tenant_id: { type: 'string', format: 'uuid' },
          },
        },
      },
    },
    async (request, reply) => {
      const paramsSchemaUnassignInitiative = z.object({
        id: relaxedUuid('Invalid person ID format'),
        initiativeId: relaxedUuid('Invalid initiative ID format'),
      })

      const paramsResult = paramsSchemaUnassignInitiative.safeParse(request.params)
      if (!paramsResult.success) {
        return reply.status(400).send({
          error: 'Validation failed',
          details: paramsResult.error.issues,
        })
      }

      const { id, initiativeId } = paramsResult.data
      const query = request.query as Record<string, unknown>
      const tenantId = (query.tenant_id as string) || request.tenantId

      if (!tenantId) {
        return reply.status(400).send({
          error: 'tenant_id is required (from query string or auth token)',
        })
      }

      // Removes only this contact from the initiative, through the initiative's own intent.
      try {
        await getContactInitiativeParticipationService().remove(request, id, initiativeId)
        return reply.status(204).send()
      } catch (error) {
        if (error instanceof ContactRelationError) {
          return reply
            .status(error.status)
            .send({ error: { message: error.message, code: error.code } })
        }
        throw error
      }
    }
  )

  // Assign project to person
  fastify.post(
    '/:id/projects',
    {
      preHandler: [requireAuth, requireContactWriter],
      schema: {
        tags: ['persons'],
        description: 'Assign a project to a person',
        params: {
          type: 'object',
          properties: {
            id: { type: 'string', format: 'uuid' },
          },
          required: ['id'],
        },
        querystring: {
          type: 'object',
          properties: {
            tenant_id: { type: 'string', format: 'uuid' },
          },
        },
        body: {
          type: 'object',
          required: ['project_id'],
          properties: {
            project_id: { type: 'string', format: 'uuid' },
            role: {
              type: 'string',
              enum: ['stakeholder', 'team_member', 'client', 'consultant', 'other'],
            },
            involvement: { type: 'number', minimum: 0, maximum: 1 },
          },
        },
        response: {
          201: {
            type: 'object',
            properties: {
              id: { type: 'string' },
              contact_id: { type: 'string' },
              project_id: { type: 'string' },
              role: { type: 'string', nullable: true },
              involvement: { type: 'number' },
              created_at: { type: 'string' },
            },
          },
          400: {
            type: 'object',
            properties: {
              error: { type: 'string' },
            },
          },
          404: {
            type: 'object',
            properties: {
              error: {
                type: 'object',
                properties: {
                  message: { type: 'string' },
                  code: { type: 'string' },
                },
              },
            },
          },
          409: {
            type: 'object',
            properties: {
              error: {
                type: 'object',
                properties: {
                  message: { type: 'string' },
                  code: { type: 'string' },
                },
              },
            },
          },
        },
      },
    },
    async (request, reply) => {
      const { id } = paramsSchema.parse(request.params)
      // The authenticated tenant only; a query tenant_id is never authority.
      const tenantId = request.tenantId

      if (!tenantId) {
        return reply.status(400).send({ error: 'tenant_id is required (from the auth token)' })
      }

      const bodySchema = z.object({
        project_id: relaxedUuid('Invalid project ID format'),
        role: z.enum(['stakeholder', 'team_member', 'client', 'consultant', 'other']).optional(),
        involvement: z.number().min(0).max(1).optional(),
      })

      const validationResult = bodySchema.safeParse(request.body)

      if (!validationResult.success) {
        return reply.status(400).send({
          error: 'Validation failed',
          details: validationResult.error.issues,
        })
      }

      const data = validationResult.data

      try {
        const assignment = await contactService.assignProject(id, data.project_id, {
          role: data.role,
          involvement: data.involvement,
          tenant_id: tenantId,
        })

        return reply.status(201).send(assignment)
      } catch (error: any) {
        if (error.code === 'NOT_FOUND') {
          return reply.status(404).send({
            error: {
              message: error.message,
              code: error.code,
            },
          })
        }
        if (error.code === 'CONFLICT') {
          return reply.status(409).send({
            error: {
              message: error.message,
              code: error.code,
            },
          })
        }
        throw error
      }
    }
  )

  // Unassign legacy project from person (the legacy table keeps no history)
  fastify.delete(
    '/:id/projects/:projectId',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['persons'],
        description: 'Remove a legacy project link from a contact',
      },
    },
    async (request, reply) => {
      const params = z
        .object({ id: ContactsRelationIdSchema, projectId: ContactsRelationIdSchema })
        .safeParse(request.params)
      if (!params.success) return sendRelationInvalid(reply, params.error.issues)
      return relationWrite(reply, 204, () =>
        getContactRelationWriteService().removeProject(
          request,
          params.data.id,
          params.data.projectId
        )
      )
    }
  )
}
