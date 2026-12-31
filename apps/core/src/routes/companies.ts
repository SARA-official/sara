/**
 * Company Routes
 *
 * REST API endpoints for company CRUD operations
 */

import { FastifyInstance, type FastifyReply } from 'fastify'
import { z } from 'zod'
import { ContactsV2FavouriteWriteSchema } from '@sara/contracts'
import {
  companyService,
  COMPANY_RELATIONSHIP_TYPES,
  COMPANY_ORGANISATION_KINDS,
} from '../services/CompanyService'
import { noteService } from '../services/NoteService'
import type { CreateNoteInput, PreparedNoteCreate } from '../services/NoteService'
import { taskReadModelService } from '../services/TaskReadModelService'
import { ContactListReadService } from '../services/contacts/read/list/ContactListReadService'
import { getDatabase } from '../config/database'
import { requireAuth } from '../middleware/auth'
import { getRequestActorContext } from '../middleware/request-context'
import { ConflictError, OperationError } from '../utils/errors'
import { companyAssigneeService } from '../services/CompanyAssigneeService'
import { canWriteRelations } from '../services/contacts/relations/ContactRelationshipsReadService'
import {
  ContactPreferenceError,
  ContactPreferenceService,
} from '../services/contacts/preferences/service'
import { assetService } from '../services/AssetService'
import { companyProfileService, processCompanyLogoImage } from '../services/CompanyProfileService'
import {
  companyListGroups,
  companyListMailDirections,
  companyListSortDirections,
  companyListSortFields,
  readCompanyListFacets,
  readCompanyListPage,
} from '../services/companies/CompanyListRead'

// Validation schemas (kept for reference, actual validation uses Fastify schema)
const createCompanySchema = z.object({
  tenant_id: z.string().uuid('Invalid tenant ID format').optional(),
  name: z.string().min(1, 'Name is required'),
  website: z.string().optional().nullable(),
  domain: z.string().optional().nullable(),
  industry: z.string().optional().nullable(),
  size: z.string().optional().nullable(),
  vat_id: z.string().trim().min(1).max(40).nullable().optional(),
  services: z.array(z.string().trim().min(1).max(300)).max(100).optional(),
  source_refs: z.array(z.object({ ref: z.string().url().max(2048), run_id: z.string().uuid(), step_id: z.string().uuid() }).strict()).max(20).optional(),
})

const updateCompanySchema = createCompanySchema.omit({ tenant_id: true }).partial()

function normalizeWebsite(website: string | null | undefined, domain: string | null | undefined) {
  const value = website?.trim() || domain?.trim() || null
  if (!value) return null
  return /^https?:\/\//i.test(value) ? value : `https://${value}`
}

function emptyCompanyMasterPlanInput(
  tenantId: string,
  ownerId: string,
  companyId: string,
  companyName: string
): CreateNoteInput {
  return {
    tenantId,
    ownerId,
    title: `${companyName} — Master plan`,
    initialMarkdown: '',
    links: [{ entity_type: 'company', entity_id: companyId, link_type: 'related' }],
  }
}

export function mapCompanyResponse(company: any) {
  const website = typeof company?.website === 'string' ? company.website : null
  let domain: string | null = null
  if (website) {
    try {
      domain = new URL(/^https?:\/\//i.test(website) ? website : `https://${website}`).hostname
      domain = domain.replace(/^www\./i, '')
    } catch {
      domain =
        website
          .replace(/^https?:\/\//i, '')
          .replace(/^www\./i, '')
          .split('/')[0] || null
    }
  }
  return { ...company, website, domain, size: company?.size ?? null,
    vat_id: company?.metadata?.vat_id ?? null,
    services: Array.isArray(company?.metadata?.services) ? company.metadata.services : [],
    source_refs: Array.isArray(company?.metadata?.source_refs) ? company.metadata.source_refs : [] }
}

const paramsSchema = z.object({
  id: z.string().uuid('Invalid company ID format'),
})

const listQuerySchema = z
  .object({
    tenant_id: z.string().nullable().optional(),
    projection: z.literal('list').optional(),
    activity: z.enum(['active', 'inactive', 'all']).optional(),
    page: z.coerce.number().int().min(1).optional(),
    page_size: z.coerce.number().int().min(1).max(25).optional(),
    assignee_kind: z.enum(['user', 'agent']).optional(),
    assignee_id: z.string().uuid().optional(),
    label_id: z.union([z.string().uuid(), z.array(z.string().uuid())]).optional(),
    favourites_only: z
      .union([z.boolean(), z.enum(['true', 'false'])])
      .transform((value) => value === true || value === 'true')
      .optional(),
    favourites_first: z
      .union([z.boolean(), z.enum(['true', 'false'])])
      .transform((value) => value === true || value === 'true')
      .optional(),
  })
  .superRefine((value, context) => {
    if (Boolean(value.assignee_kind) !== Boolean(value.assignee_id)) {
      context.addIssue({
        code: 'custom',
        message: 'assignee_kind and assignee_id must be provided together',
      })
    }
  })

const repeatedText = z.union([z.string(), z.array(z.string())])
const repeatedTextQuery = {
  anyOf: [{ type: 'string' }, { type: 'array', items: { type: 'string' } }],
} as const
const projectedListQuerySchema = z.intersection(
  listQuerySchema,
  z.object({
    industry: repeatedText.optional(),
    size: z.string().optional(),
    project: repeatedText.optional(),
    search: z.string().optional(),
    sort: z.enum(companyListSortFields).optional(),
    order: z.enum(companyListSortDirections).optional(),
    group: z.enum(companyListGroups).optional(),
    open_work_only: z.boolean().optional(),
    mail_direction: z.enum(companyListMailDirections).optional(),
  })
)

function listFilterValues(value: string | string[] | undefined) {
  return typeof value === 'string' ? [value] : value
}

const assignmentParamsSchema = paramsSchema.extend({
  assignmentId: z.string().uuid('Invalid assignment ID format'),
})
const assignmentBodySchema = z.object({
  assignee_kind: z.enum(['user', 'agent']),
  assignee_id: z.string().uuid(),
  role: z.string().max(200).optional().nullable(),
  is_primary: z.boolean().optional(),
})
const assignmentUpdateSchema = z
  .object({ role: z.string().max(200).optional().nullable(), is_primary: z.boolean().optional() })
  .refine((value) => value.role !== undefined || value.is_primary !== undefined)

const contactParamsSchema = z.object({
  id: z.string().uuid('Invalid company ID format'),
  personId: z.string().uuid('Invalid person ID format'),
})

const profileEntryParamsSchema = paramsSchema.extend({
  profileEntryId: z.string().uuid('Invalid profile entry ID format'),
})
const companyAddressFieldsSchema = z.object({
  line_1: z.string().trim().min(1).max(200).nullable().optional(),
  line_2: z.string().trim().max(200).nullable().optional(),
  postal_code: z.string().trim().max(200).nullable().optional(),
  locality: z.string().trim().max(200).nullable().optional(),
  region: z.string().trim().max(200).nullable().optional(),
  country_code: z.string().trim().length(2).nullable().optional(),
  label: z.string().trim().max(80).nullable().optional(),
  primary: z.boolean().optional(),
})
const companyAddressAddSchema = companyAddressFieldsSchema.refine(
  (value) => Boolean(value.line_1 || value.locality),
  { message: 'Street or locality is required' }
)
const companyAddressUpdateSchema = companyAddressFieldsSchema.partial().extend({
  primary: z.literal(true).optional(),
  expected_current_fingerprint: z.string().min(1),
})
const companyPhoneAddSchema = z.object({
  value: z.string().trim().min(1).max(100),
  label: z.string().trim().max(80).nullable().optional(),
  primary: z.boolean().optional(),
  verified: z.boolean().nullable().optional(),
})
const companyPhoneUpdateSchema = z.object({
  label: z.string().trim().max(80).nullable().optional(),
  primary: z.literal(true).optional(),
  verified: z.boolean().nullable().optional(),
  expected_current_fingerprint: z.string().min(1),
})
const masterPlanParamsSchema = paramsSchema
const masterPlanBodySchema = z.object({
  note_id: z.string().uuid().optional(),
  expected_current_note_id: z.string().uuid().nullable().optional(),
})

async function readCompanyMasterPlan(companyId: string, tenantId: string) {
  const plan = await companyService.getMasterPlan(companyId, tenantId)
  if (!plan.note) return plan

  try {
    // NoteService remains the authority for a note's lifecycle and complete version total.
    const note = await noteService.getByIdInternal(tenantId, plan.note.id, true)
    const deleted = note.deleted_at !== null || note.status === 'deleted'
    return {
      ...plan,
      state: deleted ? 'trashed' as const : 'active' as const,
      note: {
        ...plan.note,
        title: note.title,
        deleted_at: note.deleted_at,
        current_version_number: note.current_version_number ?? null,
        current_asset_version_id: note.current_asset_version_id ?? null,
        version_count: note.version_total ?? 0,
        updated_at: note.updated_at,
      },
    }
  } catch (error: any) {
    if (error?.code === 'NOT_FOUND') return { ...plan, state: 'unavailable' as const, note: null }
    throw error
  }
}

const companyErrorResponseSchema = {
  type: 'object',
  properties: {
    error: {
      type: 'object',
      properties: {
        message: { type: 'string' },
        code: { type: 'string' },
      },
      required: ['message', 'code'],
    },
  },
  required: ['error'],
} as const

const companyMessageErrorResponseSchema = {
  type: 'object',
  properties: {
    error: { type: 'string' },
  },
  required: ['error'],
} as const

const companyNameExistsResponseSchema = {
  type: 'object',
  properties: {
    error: {
      type: 'object',
      properties: {
        message: { type: 'string' },
        code: { type: 'string' },
        existing_company_id: { type: 'string' },
      },
      required: ['message', 'code', 'existing_company_id'],
    },
  },
  required: ['error'],
} as const

const companyLifecycleConflictResponseSchema = {
  type: 'object',
  properties: {
    error: {
      type: 'object',
      properties: {
        message: { type: 'string' },
        code: { type: 'string' },
        existing_company_id: { type: 'string' },
      },
      required: ['message', 'code'],
    },
  },
  required: ['error'],
} as const

const companyListItemResponseSchema = {
  type: 'object',
  properties: {
    id: { type: 'string' },
    tenant_id: { type: 'string' },
    name: { type: 'string' },
    is_active: { type: 'boolean' },
    is_internal: { type: 'boolean' },
    website: { type: 'string', nullable: true },
    domain: { type: 'string', nullable: true },
    industry: { type: 'string', nullable: true },
    size: { type: 'string', nullable: true },
              vat_id: { type: 'string', nullable: true, maxLength: 40 },
              services: { type: 'array', maxItems: 100, items: { type: 'string', maxLength: 300 } },
              source_refs: { type: 'array', maxItems: 20, items: { type: 'object', required: ['ref', 'run_id', 'step_id'], additionalProperties: false, properties: {
                ref: { type: 'string', format: 'uri', maxLength: 2048 }, run_id: { type: 'string', format: 'uuid' }, step_id: { type: 'string', format: 'uuid' },
              } } },
    created_at: { type: 'string' },
    updated_at: { type: 'string' },
    deleted_at: { type: 'string', nullable: true },
    deleted_by: { type: 'string', nullable: true },
    purge_at: { type: 'string', nullable: true },
    is_favourite: { type: 'boolean' },
    favourite_version: { type: 'integer' },
  },
} as const

const companyListProjectionResponseSchema = {
  type: 'object',
  properties: {
    items: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          ...companyListItemResponseSchema.properties,
          primary_address_locality: { type: 'string', nullable: true },
          contact_count: { type: 'integer' },
          contact_preview: {
            type: 'array',
            maxItems: 2,
            items: {
              type: 'object',
              properties: {
                id: { type: 'string' },
                first_name: { type: 'string' },
                last_name: { type: 'string' },
              },
            },
          },
          project_count: { type: 'integer' },
          project_preview: {
            type: 'array',
            maxItems: 2,
            items: {
              type: 'object',
              properties: {
                id: { type: 'string' },
                name: { type: 'string' },
                status: { type: 'string' },
              },
            },
          },
          open_task_count: { type: 'integer' },
          open_task_preview: {
            type: 'array',
            maxItems: 2,
            items: {
              type: 'object',
              properties: {
                id: { type: 'string' },
                title: { type: 'string' },
                status: { type: 'string' },
              },
            },
          },
          label_ids: { type: 'array', items: { type: 'string', format: 'uuid' } },
          is_favourite: { type: 'boolean' },
          favourite_version: { type: 'integer' },
        },
        required: [
          'id',
          'primary_address_locality',
          'contact_count',
          'contact_preview',
          'project_count',
          'project_preview',
          'open_task_count',
          'open_task_preview',
          'label_ids',
          'is_favourite',
          'favourite_version',
        ],
      },
    },
    mail_coverage: {
      type: 'object',
      properties: {
        quality: { type: 'string', enum: ['complete', 'partial', 'unknown'] },
        since: { type: 'string', nullable: true },
        reason_code: { type: 'string', nullable: true },
      },
      required: ['quality', 'since', 'reason_code'],
    },
    page_info: {
      type: 'object',
      properties: {
        page: { type: 'integer' },
        page_size: { type: 'integer' },
        total: { type: 'integer' },
        total_pages: { type: 'integer' },
        has_next_page: { type: 'boolean' },
        has_previous_page: { type: 'boolean' },
      },
      required: ['page', 'page_size', 'total', 'total_pages', 'has_next_page', 'has_previous_page'],
    },
  },
  required: ['items', 'page_info'],
} as const

const companyTrashPageResponseSchema = {
  type: 'object',
  properties: {
    items: { type: 'array', items: companyListItemResponseSchema },
    page_info: companyListProjectionResponseSchema.properties.page_info,
  },
  required: ['items', 'page_info'],
} as const

function sendParamValidationError(reply: FastifyReply, error: z.ZodError) {
  const issue = error.issues[0]
  const path = issue?.path?.[0]
  const isContactId = path === 'personId'

  return reply.status(400).send({
    error: {
      message: issue?.message || 'Invalid company ID format',
      code: isContactId ? 'INVALID_PERSON_ID' : 'INVALID_COMPANY_ID',
    },
  })
}

function sendContactPreferenceFailure(reply: FastifyReply, error: unknown) {
  if (!(error instanceof ContactPreferenceError)) return null
  const status =
    error.code === 'unauthorized'
      ? 401
      : error.code === 'forbidden'
        ? 403
        : error.code === 'not_found'
          ? 404
          : 409
  return reply.status(status).send({
    error: { code: error.code, message: error.message },
  })
}

function parseRouteParams<T>(schema: z.ZodType<T>, params: unknown, reply: FastifyReply): T | null {
  const parsed = schema.safeParse(params)
  if (parsed.success) {
    return parsed.data
  }

  sendParamValidationError(reply, parsed.error)
  return null
}

function parseAssignmentBody<T>(
  schema: z.ZodType<T>,
  body: unknown,
  reply: FastifyReply
): T | null {
  const parsed = schema.safeParse(body)
  if (parsed.success) return parsed.data
  reply.status(400).send({
    error: {
      message: parsed.error.issues[0]?.message || 'Invalid company assignment',
      code: 'INVALID_COMPANY_ASSIGNMENT',
    },
  })
  return null
}

export async function companyRoutes(fastify: FastifyInstance) {
  const contactPreferences = new ContactPreferenceService(getDatabase())
  const classificationParams = z.strictObject({ id: z.string().uuid() })
  const classificationVersion = z.string().uuid().nullable()
  const classificationWrite = z
    .strictObject({
      expected_version: classificationVersion,
      relationship_type: z.enum(COMPANY_RELATIONSHIP_TYPES).nullable().optional(),
      organisation_kind: z.enum(COMPANY_ORGANISATION_KINDS).nullable().optional(),
    })
    .refine(
      (value) => value.relationship_type !== undefined || value.organisation_kind !== undefined
    )
  const classificationHistoryQuery = z.strictObject({
    page: z.coerce.number().int().min(1).max(Number.MAX_SAFE_INTEGER).default(1),
    page_size: z.coerce.number().int().min(1).max(100).default(25),
  })
  const classificationError = (error: unknown, reply: FastifyReply) => {
    if (error instanceof OperationError) {
      return reply
        .code(error.statusCode)
        .send({ error: { code: error.code, message: error.message } })
    }
    throw error
  }
  const classificationWriter = async (
    request: Parameters<typeof requireAuth>[0],
    reply: FastifyReply
  ) => {
    if (!request.user?.id || !request.tenantId) {
      return reply.code(401).send({ error: { code: 'UNAUTHORIZED', message: 'Unauthorized' } })
    }
    if (!canWriteRelations(request)) {
      return reply
        .code(403)
        .send({
          error: { code: 'FORBIDDEN', message: 'Your workspace role cannot edit companies' },
        })
    }
  }
  fastify.get('/:id/classification', { preHandler: [requireAuth] }, async (request, reply) => {
    const params = classificationParams.safeParse(request.params)
    if (!params.success)
      return reply
        .code(400)
        .send({ error: { code: 'VALIDATION_ERROR', message: 'Invalid company ID' } })
    if (!request.tenantId || !request.user?.id)
      return reply.code(401).send({ error: { code: 'UNAUTHORIZED', message: 'Unauthorized' } })
    try {
      return await companyService.getClassification(params.data.id, request.tenantId)
    } catch (error) {
      return classificationError(error, reply)
    }
  })
  fastify.put(
    '/:id/classification',
    { preHandler: [requireAuth, classificationWriter] },
    async (request, reply) => {
      const params = classificationParams.safeParse(request.params)
      const body = classificationWrite.safeParse(request.body)
      if (!params.success || !body.success)
        return reply
          .code(400)
          .send({ error: { code: 'VALIDATION_ERROR', message: 'Invalid classification payload' } })
      const { expected_version, ...patch } = body.data
      try {
        return await companyService.setClassification(
          params.data.id,
          request.tenantId!,
          patch,
          expected_version,
          {
            ...getRequestActorContext(request),
            tenantId: request.tenantId!,
            actorType: 'user',
            actorId: request.user!.id,
          }
        )
      } catch (error) {
        return classificationError(error, reply)
      }
    }
  )
  fastify.get(
    '/:id/classification/history',
    { preHandler: [requireAuth] },
    async (request, reply) => {
      const params = classificationParams.safeParse(request.params)
      const query = classificationHistoryQuery.safeParse(request.query)
      if (!params.success || !query.success)
        return reply
          .code(400)
          .send({ error: { code: 'VALIDATION_ERROR', message: 'Invalid history query' } })
      if (!request.tenantId || !request.user?.id)
        return reply.code(401).send({ error: { code: 'UNAUTHORIZED', message: 'Unauthorized' } })
      try {
        return await companyService.getClassificationHistory(
          params.data.id,
          request.tenantId,
          query.data.page,
          query.data.page_size
        )
      } catch (error) {
        return classificationError(error, reply)
      }
    }
  )
  fastify.post(
    '/:id/classification/history/:historyId/undo',
    { preHandler: [requireAuth, classificationWriter] },
    async (request, reply) => {
      const params = classificationParams
        .extend({ historyId: z.string().uuid() })
        .safeParse(request.params)
      const body = z
        .strictObject({ expected_version: classificationVersion })
        .safeParse(request.body)
      if (!params.success || !body.success)
        return reply
          .code(400)
          .send({ error: { code: 'VALIDATION_ERROR', message: 'Invalid undo payload' } })
      try {
        return await companyService.setClassification(
          params.data.id,
          request.tenantId!,
          {},
          body.data.expected_version,
          {
            ...getRequestActorContext(request),
            tenantId: request.tenantId!,
            actorType: 'user',
            actorId: request.user!.id,
          },
          params.data.historyId
        )
      } catch (error) {
        return classificationError(error, reply)
      }
    }
  )
  // List all companies
  fastify.get(
    '/',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['companies'],
        description: 'List all companies',
        querystring: {
          type: 'object',
          properties: {
            tenant_id: { type: 'string' },
            projection: { type: 'string', enum: ['list'] },
            activity: { type: 'string', enum: ['active', 'inactive', 'all'] },
            page: { type: 'integer', minimum: 1 },
            page_size: { type: 'integer', minimum: 1, maximum: 25 },
            assignee_kind: { type: 'string', enum: ['user', 'agent'] },
            assignee_id: { type: 'string', format: 'uuid' },
            label_id: {
              oneOf: [
                { type: 'string', format: 'uuid' },
                { type: 'array', items: { type: 'string', format: 'uuid' } },
              ],
            },
            favourites_only: { type: 'boolean' },
            favourites_first: { type: 'boolean' },
            industry: {
              ...repeatedTextQuery,
              description: 'Repeat to match any selected industry. An empty value selects companies without an industry.',
            },
            size: { type: 'string' },
            project: repeatedTextQuery,
            search: { type: 'string' },
            sort: { type: 'string', enum: companyListSortFields },
            order: { type: 'string', enum: companyListSortDirections },
            group: { type: 'string', enum: companyListGroups },
            open_work_only: { type: 'boolean' },
            mail_direction: { type: 'string', enum: companyListMailDirections },
          },
          required: [],
        },
        response: {
          200: {
            oneOf: [
              { type: 'array', items: companyListItemResponseSchema },
              companyListProjectionResponseSchema,
            ],
          },
          401: companyMessageErrorResponseSchema,
        },
      },
    },
    async (request, reply) => {
      const parsedQuery = projectedListQuerySchema.safeParse(request.query)
      if (!parsedQuery.success) {
        return reply.status(400).send({
          error: {
            message: parsedQuery.error.issues[0]?.message || 'Invalid company filter',
            code: 'COMPANY_ASSIGNEE_FILTER_INVALID',
          },
        })
      }
      const query = parsedQuery.data
      const tenantId = request.tenantId
      if (!tenantId) {
        return reply.status(401).send({
          error: 'Unauthorized',
        })
      }
      if (
        query.projection !== 'list' &&
        (query.assignee_kind ||
          query.assignee_id ||
          query.label_id ||
          query.favourites_only ||
          query.favourites_first)
      ) {
        return reply.status(400).send({
          error: {
            message: 'Assignee, label, and favourite filtering requires projection=list',
            code: query.favourites_only || query.favourites_first
              ? 'COMPANY_FAVOURITE_FILTER_INVALID'
              : query.label_id
                ? 'COMPANY_LABEL_FILTER_INVALID'
                : 'COMPANY_ASSIGNEE_FILTER_INVALID',
          },
        })
      }
      if (query.projection !== 'list') {
        const companies = await companyService.list(tenantId, query.activity ?? 'active')
        return companies.map(mapCompanyResponse)
      }

      const page = query.page ?? 1
      const pageSize = query.page_size ?? 25
      const userId = request.user?.id
      if (!userId) return reply.status(401).send({ error: 'Unauthorized' })
      const labelIds = [
        ...new Set(
          query.label_id
            ? Array.isArray(query.label_id)
              ? query.label_id
              : [query.label_id]
            : []
        ),
      ]
      const { items: companies, total, mailCoverage } = await readCompanyListPage(request, {
        tenantId,
        page,
        pageSize,
        userId,
        assignee: query.assignee_kind && query.assignee_id
          ? { kind: query.assignee_kind, id: query.assignee_id }
          : undefined,
        labelIds,
        favouritesOnly: query.favourites_only ?? false,
        favouritesFirst: query.favourites_first ?? (query.group === 'alphabetical'),
        activity: query.activity ?? 'active',
        filters: {
          industries: listFilterValues(query.industry),
          projects: listFilterValues(query.project),
          size: query.size,
          search: query.search,
        },
        sort: query.sort,
        order: query.order,
        group: query.group,
        openWorkOnly: query.open_work_only,
        mailDirection: query.mail_direction,
      })
      const companyIds = companies.map((company) => company.id)
      const [addressRows, contactRows, projectRows, taskRows, labelRows] =
        await Promise.all([
          companyProfileService.getListPrimaryAddressLocalityProjection(companyIds, tenantId),
          companyService.getListContactProjection(companyIds, tenantId),
          companyService.getListProjectProjection(companyIds, tenantId),
          taskReadModelService.getCompanyOpenTaskProjection(companyIds, tenantId),
          companyService.getListLabelProjection(companyIds, tenantId),
        ])

      const contactsByCompany = new Map<string, typeof contactRows>()
      const localityByCompany = new Map(
        addressRows.map(({ company_id, primary_address_locality }) => [
          company_id,
          primary_address_locality,
        ])
      )
      for (const row of contactRows) {
        contactsByCompany.set(row.company_id, [
          ...(contactsByCompany.get(row.company_id) ?? []),
          row,
        ])
      }
      const projectsByCompany = new Map<string, typeof projectRows>()
      for (const row of projectRows) {
        projectsByCompany.set(row.company_id, [
          ...(projectsByCompany.get(row.company_id) ?? []),
          row,
        ])
      }
      const tasksByCompany = new Map<string, typeof taskRows>()
      for (const row of taskRows) {
        tasksByCompany.set(row.company_id, [...(tasksByCompany.get(row.company_id) ?? []), row])
      }
      const labelIdsByCompany = new Map<string, string[]>()
      for (const row of labelRows) {
        labelIdsByCompany.set(row.company_id, [
          ...(labelIdsByCompany.get(row.company_id) ?? []),
          row.label_id,
        ])
      }

      const totalPages = Math.ceil(total / pageSize)
      return {
        items: companies.map((company) => {
          const contacts = contactsByCompany.get(company.id) ?? []
          const projects = projectsByCompany.get(company.id) ?? []
          const tasks = tasksByCompany.get(company.id) ?? []
          return {
            ...mapCompanyResponse(company),
            primary_address_locality: localityByCompany.get(company.id) ?? null,
            contact_count: Number(contacts[0]?.total_count ?? 0),
            contact_preview: contacts.map(({ id, first_name, last_name }) => ({
              id,
              first_name,
              last_name,
            })),
            project_count: Number(projects[0]?.total_count ?? 0),
            project_preview: projects.map(({ id, name, status }) => ({ id, name, status })),
            open_task_count: Number(tasks[0]?.total_count ?? 0),
            open_task_preview: tasks.map(({ id, title, status }) => ({ id, title, status })),
            label_ids: labelIdsByCompany.get(company.id) ?? [],
            is_favourite: company.is_favourite,
            favourite_version: company.favourite_version,
          }
        }),
        mail_coverage: mailCoverage,
        page_info: {
          page,
          page_size: pageSize,
          total,
          total_pages: totalPages,
          has_next_page: page < totalPages,
          has_previous_page: page > 1,
        },
      }
    }
  )

  fastify.get(
    '/facets',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['companies'],
        description: 'Get company list facets over all active companies in the authenticated tenant',
      },
    },
    async (request, reply) => {
      if (!request.tenantId || !request.user?.id) {
        return reply.status(401).send({ error: 'Unauthorized' })
      }
      return readCompanyListFacets(request, request.tenantId, request.user.id)
    }
  )

  fastify.get('/list-mail', { preHandler: [requireAuth] }, async (request, reply) => {
    if (!request.tenantId || !request.user?.id) {
      return reply.status(401).send({ error: 'Unauthorized' })
    }
    const query = z.object({
      company_id: z.union([z.string().uuid(), z.array(z.string().uuid()).min(1).max(25)]),
    }).safeParse(request.query)
    if (!query.success) {
      return reply.status(400).send({ error: 'Expected 1 to 25 company IDs' })
    }
    const ids = Array.isArray(query.data.company_id) ? query.data.company_id : [query.data.company_id]
    const projection = await new ContactListReadService(getDatabase()).readCompanyMailProjection(request, ids)
    return {
      quality: projection.quality,
      coverage_since: projection.coverage.since,
      coverage_reason: projection.coverage.reason_code,
      items: projection.items,
    }
  })

  fastify.get('/:id/favourite', { preHandler: [requireAuth] }, async (request, reply) => {
    const params = parseRouteParams(paramsSchema, request.params, reply)
    if (!params) return
    try {
      return await contactPreferences.companyFavourite(request, params.id)
    } catch (error) {
      const failure = sendContactPreferenceFailure(reply, error)
      if (failure) return failure
      throw error
    }
  })

  fastify.put('/:id/favourite', { preHandler: [requireAuth] }, async (request, reply) => {
    const params = parseRouteParams(paramsSchema, request.params, reply)
    if (!params) return
    const body = ContactsV2FavouriteWriteSchema.safeParse(request.body)
    if (!body.success) return reply.status(400).send({ error: { code: 'invalid_favourite' } })
    try {
      return await contactPreferences.setCompanyFavourite(
        request,
        params.id,
        body.data.is_favourite,
        body.data.expected_version
      )
    } catch (error) {
      const failure = sendContactPreferenceFailure(reply, error)
      if (failure) return failure
      throw error
    }
  })

  // IMPORTANT: More specific routes MUST be registered BEFORE generic :id route
  // This is because Fastify matches routes in registration order

  fastify.get('/:id/assignees', { preHandler: [requireAuth] }, async (request, reply) => {
    const params = parseRouteParams(paramsSchema, request.params, reply)
    if (!params) return
    if (!request.tenantId) return reply.status(401).send({ error: 'Unauthorized' })
    return companyAssigneeService.listForCompany(request.tenantId, params.id)
  })

  fastify.post('/:id/assignees', { preHandler: [requireAuth] }, async (request, reply) => {
    const params = parseRouteParams(paramsSchema, request.params, reply)
    if (!params) return
    if (!request.tenantId) return reply.status(401).send({ error: 'Unauthorized' })
    const body = parseAssignmentBody(assignmentBodySchema, request.body, reply)
    if (!body) return
    const result = await companyAssigneeService.assign(
      request.tenantId,
      params.id,
      {
        assignee: { kind: body.assignee_kind, id: body.assignee_id },
        role: body.role,
        is_primary: body.is_primary,
      },
      getRequestActorContext(request, 'api')
    )
    return reply.status(result.created ? 201 : 200).send(result)
  })

  fastify.patch(
    '/:id/assignees/:assignmentId',
    { preHandler: [requireAuth] },
    async (request, reply) => {
      const params = parseRouteParams(assignmentParamsSchema, request.params, reply)
      if (!params) return
      if (!request.tenantId) return reply.status(401).send({ error: 'Unauthorized' })
      const body = parseAssignmentBody(assignmentUpdateSchema, request.body, reply)
      if (!body) return
      return companyAssigneeService.update(
        request.tenantId,
        params.id,
        params.assignmentId,
        body,
        getRequestActorContext(request, 'api')
      )
    }
  )

  fastify.delete(
    '/:id/assignees/:assignmentId',
    { preHandler: [requireAuth] },
    async (request, reply) => {
      const params = parseRouteParams(assignmentParamsSchema, request.params, reply)
      if (!params) return
      if (!request.tenantId) return reply.status(401).send({ error: 'Unauthorized' })
      return companyAssigneeService.remove(
        request.tenantId,
        params.id,
        params.assignmentId,
        getRequestActorContext(request, 'api')
      )
    }
  )

  fastify.get(
    '/trash',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['companies'],
        description: 'List companies in Trash',
        querystring: {
          type: 'object',
          properties: {
            page: { type: 'integer', minimum: 1 },
            page_size: { type: 'integer', minimum: 1, maximum: 25 },
          },
        },
        response: {
          200: companyTrashPageResponseSchema,
          401: companyMessageErrorResponseSchema,
        },
      },
    },
    async (request, reply) => {
      const tenantId = request.tenantId
      if (!tenantId) return reply.status(401).send({ error: 'Unauthorized' })
      const query = listQuerySchema.parse(request.query)
      const page = query.page ?? 1
      const pageSize = query.page_size ?? 25
      const { items, total } = await companyService.listTrashPage(tenantId, page, pageSize)
      const totalPages = Math.ceil(total / pageSize)
      return {
        items: items.map(mapCompanyResponse),
        page_info: {
          page,
          page_size: pageSize,
          total,
          total_pages: totalPages,
          has_next_page: page < totalPages,
          has_previous_page: page > 1,
        },
      }
    }
  )

  fastify.get(
    '/filter-options',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['companies'],
        description: 'Get the complete company project catalogue for list filters',
      },
    },
    async (request, reply) => {
      const tenantId = request.tenantId
      if (!tenantId) return reply.status(401).send({ error: 'Unauthorized' })
      return { projects: await companyService.getProjectFilterOptions(tenantId) }
    }
  )

  // Get comprehensive company details
  fastify.get(
    '/:id/details',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['companies'],
        description: 'Get comprehensive company details including people, projects, and analytics',
        params: {
          type: 'object',
          properties: {
            id: { type: 'string' },
          },
          required: ['id'],
        },
        querystring: {
          type: 'object',
          properties: {
            tenant_id: { type: 'string' },
          },
          required: [],
        },
      },
    },
    async (request, reply) => {
      const params = parseRouteParams(paramsSchema, request.params, reply)
      if (!params) return
      const { id } = params
      listQuerySchema.parse(request.query)
      const tenantId = request.tenantId
      if (!tenantId) {
        return reply.status(400).send({
          error: {
            message: 'tenant_id is required',
            code: 'MISSING_TENANT_ID',
          },
        })
      }

      try {
        const details = await companyService.getDetails(id, tenantId)
        return { ...details, company: mapCompanyResponse(details.company) }
      } catch (error: any) {
        if (error.code === 'NOT_FOUND') {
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

  // Get all people for a company
  fastify.get(
    '/:id/contacts',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['companies'],
        description: 'Get all people associated with a company',
        params: {
          type: 'object',
          properties: {
            id: { type: 'string' },
          },
          required: ['id'],
        },
        querystring: {
          type: 'object',
          properties: {
            tenant_id: { type: 'string' },
          },
          required: [],
        },
      },
    },
    async (request, reply) => {
      const params = parseRouteParams(paramsSchema, request.params, reply)
      if (!params) return
      const { id } = params
      listQuerySchema.parse(request.query)
      const tenantId = request.tenantId
      if (!tenantId) {
        return reply.status(400).send({
          error: {
            message: 'tenant_id is required',
            code: 'MISSING_TENANT_ID',
          },
        })
      }

      const people = await companyService.getPeople(id, tenantId)
      return people
    }
  )

  // Get all projects for a company
  fastify.get(
    '/:id/projects',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['companies'],
        description: 'Get all projects associated with a company',
        params: {
          type: 'object',
          properties: {
            id: { type: 'string' },
          },
          required: ['id'],
        },
        querystring: {
          type: 'object',
          properties: {
            tenant_id: { type: 'string' },
          },
          required: [],
        },
      },
    },
    async (request, reply) => {
      const params = parseRouteParams(paramsSchema, request.params, reply)
      if (!params) return
      const { id } = params
      listQuerySchema.parse(request.query)
      const tenantId = request.tenantId
      if (!tenantId) {
        return reply.status(400).send({
          error: {
            message: 'tenant_id is required',
            code: 'MISSING_TENANT_ID',
          },
        })
      }

      const projects = await companyService.getProjects(id, tenantId)
      return projects
    }
  )

  // Add a person to a company
  fastify.post(
    '/:id/contacts',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['companies'],
        description: 'Add a person to a company',
        params: {
          type: 'object',
          properties: {
            id: { type: 'string' },
          },
          required: ['id'],
        },
        body: {
          type: 'object',
          required: ['contact_id'],
          properties: {
            contact_id: { type: 'string' },
            role_title: { type: 'string' },
            department: { type: 'string' },
            email: { type: 'string' },
            phone: { type: 'string' },
            is_primary: { type: 'boolean' },
            started_at: { type: 'string' },
            tenant_id: { type: 'string' },
          },
        },
      },
    },
    async (request, reply) => {
      // Fastify schema already validated the request
      const params = parseRouteParams(paramsSchema, request.params, reply)
      if (!params) return
      const { id } = params
      const data = request.body as any
      const tenantId = request.tenantId
      if (!tenantId) {
        return reply.status(400).send({
          error: {
            message: 'tenant_id is required',
            code: 'MISSING_TENANT_ID',
          },
        })
      }

      try {
        const contactCompany = await companyService.addContact(id, data.contact_id, {
          ...data,
          tenant_id: tenantId,
        })
        return reply.status(201).send(contactCompany)
      } catch (error: any) {
        // Already linked, or a former employer before employment history exists: a conflict
        // with the stored state, not a malformed request.
        return reply.status(error instanceof ConflictError ? 409 : 400).send({
          error: {
            message: error.message,
            code: error instanceof ConflictError ? 'PERSON_ALREADY_LINKED' : 'ADD_PERSON_FAILED',
          },
        })
      }
    }
  )

  fastify.post(
    '/:id/contacts/by-domain',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['companies'],
        description: 'Link all contacts whose email matches the company domain',
        params: {
          type: 'object',
          properties: {
            id: { type: 'string' },
          },
          required: ['id'],
        },
        querystring: {
          type: 'object',
          properties: {
            tenant_id: { type: 'string' },
          },
        },
      },
    },
    async (request, reply) => {
      const params = parseRouteParams(paramsSchema, request.params, reply)
      if (!params) return
      const { id } = params
      listQuerySchema.parse(request.query)
      const tenantId = request.tenantId
      if (!tenantId) {
        return reply.status(400).send({
          error: {
            message: 'tenant_id is required',
            code: 'MISSING_TENANT_ID',
          },
        })
      }

      const result = await companyService.addContactsByDomain(id, tenantId)
      return result
    }
  )

  // Update person-company association
  fastify.patch(
    '/:id/contacts/:personId',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['companies'],
        description: 'Update person-company association',
        params: {
          type: 'object',
          properties: {
            id: { type: 'string' },
            personId: { type: 'string' },
          },
          required: ['id', 'personId'],
        },
        body: {
          type: 'object',
          properties: {
            role_title: { type: 'string' },
            department: { type: 'string' },
            is_primary: { type: 'boolean' },
          },
        },
        querystring: {
          type: 'object',
          properties: {
            tenant_id: { type: 'string' },
          },
          required: [],
        },
      },
    },
    async (request, reply) => {
      // Fastify schema already validated the request
      const params = parseRouteParams(contactParamsSchema, request.params, reply)
      if (!params) return
      const { id, personId } = params
      const data = request.body as any
      const tenantId = request.tenantId

      if (!tenantId) {
        return reply.status(400).send({
          error: {
            message: 'tenant_id is required',
            code: 'MISSING_TENANT_ID',
          },
        })
      }

      try {
        const updated = await companyService.updateContactAssociation(id, personId, tenantId, data)
        return updated
      } catch (error: any) {
        return reply.status(400).send({
          error: {
            message: error.message,
            code: 'UPDATE_FAILED',
          },
        })
      }
    }
  )

  // Remove a person from a company
  fastify.delete(
    '/:id/contacts/:personId',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['companies'],
        description: 'Remove a person from a company',
        params: {
          type: 'object',
          properties: {
            id: { type: 'string' },
            personId: { type: 'string' },
          },
          required: ['id', 'personId'],
        },
        querystring: {
          type: 'object',
          properties: {
            tenant_id: { type: 'string' },
          },
          required: [],
        },
      },
    },
    async (request, reply) => {
      const params = parseRouteParams(contactParamsSchema, request.params, reply)
      if (!params) return
      const { id, personId } = params
      listQuerySchema.parse(request.query)
      const tenantId = request.tenantId

      if (!tenantId) {
        return reply.status(400).send({
          error: {
            message: 'tenant_id is required',
            code: 'MISSING_TENANT_ID',
          },
        })
      }

      await companyService.removeContact(id, personId, tenantId)
      return reply.status(204).send()
    }
  )

  // Create company
  fastify.post(
    '/',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['companies'],
        description: 'Create a new company',
        body: {
          type: 'object',
          required: ['name'],
          properties: {
            tenant_id: { type: 'string' },
            name: { type: 'string', minLength: 1 },
            website: { type: 'string', nullable: true },
            domain: { type: 'string', nullable: true },
            industry: { type: 'string', nullable: true },
            size: { type: 'string', nullable: true },
              vat_id: { type: 'string', nullable: true, maxLength: 40 },
              services: { type: 'array', maxItems: 100, items: { type: 'string', maxLength: 300 } },
              source_refs: { type: 'array', maxItems: 20, items: { type: 'object', required: ['ref', 'run_id', 'step_id'], additionalProperties: false, properties: {
                ref: { type: 'string', format: 'uri', maxLength: 2048 }, run_id: { type: 'string', format: 'uuid' }, step_id: { type: 'string', format: 'uuid' },
              } } },
          },
        },
        response: {
          201: {
            type: 'object',
            properties: {
              id: { type: 'string' },
              tenant_id: { type: 'string' },
              name: { type: 'string' },
              is_active: { type: 'boolean' },
              website: { type: 'string', nullable: true },
              domain: { type: 'string', nullable: true },
              industry: { type: 'string', nullable: true },
              size: { type: 'string', nullable: true },
              vat_id: { type: 'string', nullable: true, maxLength: 40 },
              services: { type: 'array', maxItems: 100, items: { type: 'string', maxLength: 300 } },
              source_refs: { type: 'array', maxItems: 20, items: { type: 'object', required: ['ref', 'run_id', 'step_id'], additionalProperties: false, properties: {
                ref: { type: 'string', format: 'uri', maxLength: 2048 }, run_id: { type: 'string', format: 'uuid' }, step_id: { type: 'string', format: 'uuid' },
              } } },
              created_at: { type: 'string' },
              updated_at: { type: 'string' },
            },
          },
          401: companyErrorResponseSchema,
          409: companyNameExistsResponseSchema,
        },
      },
    },
    async (request, reply) => {
      // Fastify schema already validated the request body
      const data = createCompanySchema.parse(request.body)
      const tenantId = request.tenantId
      if (!tenantId) {
        return reply.status(401).send({
          error: {
            message: 'Unauthorized',
            code: 'UNAUTHORIZED',
          },
        })
      }
      const actorContext = getRequestActorContext(request, 'api')
      const { domain, ...companyInput } = data
      let company: Awaited<ReturnType<typeof companyService.create>>
      try {
        company = await companyService.create(
          {
            ...companyInput,
            website: normalizeWebsite(data.website, domain),
            tenant_id: tenantId,
          },
          actorContext
        )
      } catch (error) {
        if (error instanceof OperationError && error.code === 'COMPANY_NAME_EXISTS') {
          return reply.status(409).send({
            error: {
              message: error.message,
              code: error.code,
              existing_company_id: String(error.params?.existing_company_id),
            },
          })
        }
        throw error
      }
      return reply.status(201).send(mapCompanyResponse(company))
    }
  )

  // Get company by ID (must be AFTER more specific routes like :id/contacts)
  fastify.post('/:id/postal-addresses', { preHandler: [requireAuth] }, async (request, reply) => {
    const params = parseRouteParams(paramsSchema, request.params, reply)
    if (!params) return
    const tenantId = request.tenantId
    if (!tenantId) return reply.status(401).send({ error: { message: 'Unauthorized', code: 'UNAUTHORIZED' } })
    const body = companyAddressAddSchema.parse(request.body)
    const id = await companyProfileService.addAddress(tenantId, params.id, body)
    return reply.status(201).send({ id })
  })

  fastify.post('/:id/phones', { preHandler: [requireAuth] }, async (request, reply) => {
    const params = parseRouteParams(paramsSchema, request.params, reply)
    if (!params) return
    const tenantId = request.tenantId
    if (!tenantId) return reply.status(401).send({ error: { message: 'Unauthorized', code: 'UNAUTHORIZED' } })
    const body = companyPhoneAddSchema.parse(request.body)
    const id = await companyProfileService.addPhone(tenantId, params.id, body)
    return reply.status(201).send({ id })
  })

  fastify.patch(
    '/:id/phones/:profileEntryId',
    { preHandler: [requireAuth] },
    async (request, reply) => {
      const params = parseRouteParams(profileEntryParamsSchema, request.params, reply)
      if (!params) return
      const tenantId = request.tenantId
      if (!tenantId) return reply.status(401).send({ error: { message: 'Unauthorized', code: 'UNAUTHORIZED' } })
      const body = companyPhoneUpdateSchema.parse(request.body)
      await companyProfileService.updatePhone(tenantId, params.id, params.profileEntryId, body)
      return { id: params.profileEntryId }
    }
  )

  fastify.post(
    '/:id/phones/:profileEntryId/end',
    { preHandler: [requireAuth] },
    async (request, reply) => {
      const params = parseRouteParams(profileEntryParamsSchema, request.params, reply)
      if (!params) return
      const tenantId = request.tenantId
      if (!tenantId) return reply.status(401).send({ error: { message: 'Unauthorized', code: 'UNAUTHORIZED' } })
      await companyProfileService.endPhone(tenantId, params.id, params.profileEntryId)
      return { id: params.profileEntryId }
    }
  )

  fastify.post('/:id/logo', { preHandler: [requireAuth] }, async (request, reply) => {
    const params = parseRouteParams(paramsSchema, request.params, reply)
    if (!params) return
    const tenantId = request.tenantId
    const userId = request.user?.id
    if (!tenantId || !userId) {
      return reply.status(401).send({ error: { message: 'Unauthorized', code: 'UNAUTHORIZED' } })
    }
    const file = await request.file({ limits: { fileSize: 12 * 1024 * 1024, files: 1 } })
    if (!file) return reply.status(400).send({ error: { message: 'Logo file is required', code: 'VALIDATION_ERROR' } })

    const fields = file.fields as Record<string, unknown> | undefined
    const expectedAssetField = fields?.expected_current_asset_id as
      | { value?: unknown }
      | undefined
    const expectedCurrentAssetId =
      expectedAssetField?.value === '' || expectedAssetField?.value === undefined
        ? null
        : z.string().uuid().parse(expectedAssetField.value)
    const originalBytes = await file.toBuffer()
    const processed = await processCompanyLogoImage(originalBytes, file.mimetype)
    const init = await assetService.initUpload({
      tenant_id: tenantId,
      owner_id: userId,
      filename: `company-${params.id}.webp`,
      mime: processed.mime,
      size: processed.bytes.length,
      title: 'Company logo',
      description: 'Processed company profile logo',
      entity_links: [{ entity_type: 'company', entity_id: params.id }],
    })
    const uploadResponse = await fetch(init.signed_upload_url, {
      method: 'PUT',
      headers: { 'content-type': processed.mime },
      body: processed.bytes,
    })
    if (!uploadResponse.ok) {
      throw new OperationError('Company logo storage upload failed', 'COMPANY_LOGO_UPLOAD_FAILED', 502)
    }
    await assetService.finalizeUpload({
      tenant_id: tenantId,
      actor_id: userId,
      asset_id: init.asset_id,
      asset_version_id: init.asset_version_id,
      actual_size: processed.bytes.length,
      detected_mime: processed.mime,
    })
    const result = await companyProfileService.bindUploadedLogo(
      tenantId,
      params.id,
      expectedCurrentAssetId,
      init.asset_id
    )
    return reply.status(201).send({ id: result.entityId, width: processed.width, height: processed.height })
  })

  fastify.patch(
    '/:id/postal-addresses/:profileEntryId',
    { preHandler: [requireAuth] },
    async (request, reply) => {
      const params = parseRouteParams(profileEntryParamsSchema, request.params, reply)
      if (!params) return
      const tenantId = request.tenantId
      if (!tenantId) return reply.status(401).send({ error: { message: 'Unauthorized', code: 'UNAUTHORIZED' } })
      const body = companyAddressUpdateSchema.parse(request.body)
      await companyProfileService.updateAddress(tenantId, params.id, params.profileEntryId, body)
      return { id: params.profileEntryId }
    }
  )

  fastify.post(
    '/:id/postal-addresses/:profileEntryId/end',
    { preHandler: [requireAuth] },
    async (request, reply) => {
      const params = parseRouteParams(profileEntryParamsSchema, request.params, reply)
      if (!params) return
      const tenantId = request.tenantId
      if (!tenantId) return reply.status(401).send({ error: { message: 'Unauthorized', code: 'UNAUTHORIZED' } })
      await companyProfileService.endAddress(tenantId, params.id, params.profileEntryId)
      return { id: params.profileEntryId }
    }
  )

  fastify.get(
    '/:id/master-plan',
    { preHandler: [requireAuth] },
    async (request, reply) => {
      const params = parseRouteParams(masterPlanParamsSchema, request.params, reply)
      if (!params) return
      const tenantId = request.tenantId
      if (!tenantId) {
        return reply.status(401).send({ error: { message: 'Unauthorized', code: 'UNAUTHORIZED' } })
      }
      return readCompanyMasterPlan(params.id, tenantId)
    }
  )

  fastify.post(
    '/:id/master-plan',
    { preHandler: [requireAuth] },
    async (request, reply) => {
      const params = parseRouteParams(masterPlanParamsSchema, request.params, reply)
      if (!params) return
      const tenantId = request.tenantId
      if (!tenantId) {
        return reply.status(401).send({ error: { message: 'Unauthorized', code: 'UNAUTHORIZED' } })
      }

      const body = masterPlanBodySchema.parse(request.body ?? {})
      const actorContext = getRequestActorContext(request, 'api')
      const current = await companyService.getMasterPlan(params.id, tenantId)
      if (!body.note_id && (current.state === 'active' || current.state === 'trashed')) {
        return readCompanyMasterPlan(params.id, tenantId)
      }
      if (current.state === 'unavailable') {
        return reply.status(409).send({
          error: { message: 'The linked master plan note is unavailable', code: 'MASTER_PLAN_UNAVAILABLE' },
        })
      }

      const noteId = body.note_id
      if (noteId) {
        // Tenant scope and active status come from the canonical Notes service.
        await noteService.getById(tenantId, noteId)
        await companyService.setMasterPlanNote(
          params.id,
          tenantId,
          noteId,
          body.expected_current_note_id ?? null,
          actorContext
        )
      } else {
        let prepared: PreparedNoteCreate | null = null
        try {
          await companyService.createMasterPlanNoteIfMissing(
            params.id,
            tenantId,
            async (companyName, trx) => {
              const noteInput = emptyCompanyMasterPlanInput(
                tenantId,
                request.user!.id,
                params.id,
                companyName
              )
              const preparedNote = await noteService.prepareCreate(noteInput, actorContext)
              prepared = preparedNote
              return (
                await noteService.createWithinTransaction(
                  trx,
                  noteInput,
                  actorContext,
                  preparedNote
                )
              ).id
            },
            actorContext
          )
        } catch (error) {
          if (prepared) {
            try {
              await noteService.cleanupFailedCreate(prepared)
            } catch (cleanupError) {
              request.log.error({ err: cleanupError }, 'Failed to clean up uncommitted company master plan')
            }
          }
          throw error
        }
        if (prepared) {
          await noteService.afterCreateCommitted(tenantId, prepared.noteId)
        }
      }
      return reply.status(201).send(await readCompanyMasterPlan(params.id, tenantId))
    }
  )

  // Get company by ID (must be AFTER more specific routes like :id/contacts)
  fastify.post(
    '/:id/restore',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['companies'],
        description: 'Restore a company from Trash',
        params: {
          type: 'object',
          properties: { id: { type: 'string' } },
          required: ['id'],
        },
        response: {
          200: companyListItemResponseSchema,
          401: companyErrorResponseSchema,
          404: companyErrorResponseSchema,
          409: companyLifecycleConflictResponseSchema,
        },
      },
    },
    async (request, reply) => {
      const params = parseRouteParams(paramsSchema, request.params, reply)
      if (!params) return
      const tenantId = request.tenantId
      if (!tenantId) {
        return reply.status(401).send({
          error: { message: 'Unauthorized', code: 'UNAUTHORIZED' },
        })
      }
      try {
        const company = await companyService.restore(
          params.id,
          tenantId,
          getRequestActorContext(request, 'api')
        )
        return mapCompanyResponse(company)
      } catch (error: any) {
        if (error.code === 'COMPANY_NAME_EXISTS') {
          return reply.status(409).send({
            error: {
              message: error.message,
              code: error.code,
              existing_company_id: String(error.params?.existing_company_id),
            },
          })
        }
        if (error.code === 'COMPANY_RESTORE_EXPIRED') {
          return reply.status(409).send({
            error: { message: error.message, code: error.code },
          })
        }
        if (error.code === 'NOT_FOUND') {
          return reply.status(404).send({
            error: { message: error.message, code: error.code },
          })
        }
        throw error
      }
    }
  )

  // Get company by ID (must be AFTER more specific routes like :id/contacts)
  fastify.get(
    '/:id',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['companies'],
        description: 'Get company by ID',
        params: {
          type: 'object',
          properties: {
            id: { type: 'string' },
          },
          required: ['id'],
        },
        response: {
          200: {
            type: 'object',
            properties: {
              id: { type: 'string' },
              tenant_id: { type: 'string' },
              name: { type: 'string' },
              is_active: { type: 'boolean' },
              website: { type: 'string', nullable: true },
              domain: { type: 'string', nullable: true },
              industry: { type: 'string', nullable: true },
              size: { type: 'string', nullable: true },
              vat_id: { type: 'string', nullable: true, maxLength: 40 },
              services: { type: 'array', maxItems: 100, items: { type: 'string', maxLength: 300 } },
              source_refs: { type: 'array', maxItems: 20, items: { type: 'object', required: ['ref', 'run_id', 'step_id'], additionalProperties: false, properties: {
                ref: { type: 'string', format: 'uri', maxLength: 2048 }, run_id: { type: 'string', format: 'uuid' }, step_id: { type: 'string', format: 'uuid' },
              } } },
              created_at: { type: 'string' },
              updated_at: { type: 'string' },
              deleted_at: { type: 'string', nullable: true },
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
          401: companyMessageErrorResponseSchema,
        },
      },
    },
    async (request, reply) => {
      const params = parseRouteParams(paramsSchema, request.params, reply)
      if (!params) return
      const { id } = params
      const tenantId = request.tenantId
      if (!tenantId) {
        return reply.status(401).send({
          error: 'Unauthorized',
        })
      }
      const company = await companyService.getByIdForTenant(id, tenantId)

      if (!company) {
        return reply.status(404).send({
          error: {
            message: 'Company not found',
            code: 'NOT_FOUND',
          },
        })
      }

      return mapCompanyResponse(company)
    }
  )

  // Update company
  fastify.patch(
    '/:id',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['companies'],
        description: 'Update company',
        params: {
          type: 'object',
          properties: {
            id: { type: 'string' },
          },
          required: ['id'],
        },
        body: {
          type: 'object',
          properties: {
            name: { type: 'string', minLength: 1 },
            website: { type: 'string', nullable: true },
            domain: { type: 'string', nullable: true },
            industry: { type: 'string', nullable: true },
            size: { type: 'string', nullable: true },
              vat_id: { type: 'string', nullable: true, maxLength: 40 },
              services: { type: 'array', maxItems: 100, items: { type: 'string', maxLength: 300 } },
              source_refs: { type: 'array', maxItems: 20, items: { type: 'object', required: ['ref', 'run_id', 'step_id'], additionalProperties: false, properties: {
                ref: { type: 'string', format: 'uri', maxLength: 2048 }, run_id: { type: 'string', format: 'uuid' }, step_id: { type: 'string', format: 'uuid' },
              } } },
          },
        },
        response: {
          200: {
            type: 'object',
            properties: {
              id: { type: 'string' },
              tenant_id: { type: 'string' },
              name: { type: 'string' },
              is_active: { type: 'boolean' },
              website: { type: 'string', nullable: true },
              domain: { type: 'string', nullable: true },
              industry: { type: 'string', nullable: true },
              size: { type: 'string', nullable: true },
              vat_id: { type: 'string', nullable: true, maxLength: 40 },
              services: { type: 'array', maxItems: 100, items: { type: 'string', maxLength: 300 } },
              source_refs: { type: 'array', maxItems: 20, items: { type: 'object', required: ['ref', 'run_id', 'step_id'], additionalProperties: false, properties: {
                ref: { type: 'string', format: 'uri', maxLength: 2048 }, run_id: { type: 'string', format: 'uuid' }, step_id: { type: 'string', format: 'uuid' },
              } } },
              created_at: { type: 'string' },
              updated_at: { type: 'string' },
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
          400: companyErrorResponseSchema,
          401: companyErrorResponseSchema,
          409: companyNameExistsResponseSchema,
        },
      },
    },
    async (request, reply) => {
      // Fastify schema already validated the request
      const params = parseRouteParams(paramsSchema, request.params, reply)
      if (!params) return
      const { id } = params
      const parsed = updateCompanySchema.safeParse(request.body)
      if (!parsed.success) {
        return reply.status(400).send({
          error: { message: 'Invalid company payload', code: 'VALIDATION_ERROR' },
        })
      }
      const tenantId = request.tenantId
      if (!tenantId) {
        return reply.status(401).send({
          error: { message: 'Unauthorized', code: 'UNAUTHORIZED' },
        })
      }
      const { domain, ...data } = parsed.data
      if (domain !== undefined || data.website !== undefined) {
        data.website = normalizeWebsite(data.website, domain)
      }
      const actorContext = getRequestActorContext(request, 'api')

      try {
        const company = await companyService.update(id, tenantId, data, actorContext)
        return mapCompanyResponse(company)
      } catch (error: any) {
        if (error.code === 'COMPANY_NAME_EXISTS') {
          return reply.status(409).send({
            error: {
              message: error.message,
              code: error.code,
              existing_company_id: String(error.params?.existing_company_id),
            },
          })
        }
        if (error.code === 'NOT_FOUND') {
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

  // Delete company (soft delete)
  fastify.delete(
    '/:id',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['companies'],
        description: 'Delete company (soft delete)',
        params: {
          type: 'object',
          properties: {
            id: { type: 'string' },
          },
          required: ['id'],
        },
        response: {
          204: {
            type: 'null',
            description: 'Company deleted successfully',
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
          401: companyErrorResponseSchema,
          409: companyErrorResponseSchema,
        },
      },
    },
    async (request, reply) => {
      const params = parseRouteParams(paramsSchema, request.params, reply)
      if (!params) return
      const { id } = params
      const tenantId = request.tenantId
      if (!tenantId) {
        return reply.status(401).send({
          error: { message: 'Unauthorized', code: 'UNAUTHORIZED' },
        })
      }
      const actorContext = getRequestActorContext(request, 'api')

      try {
        await companyService.delete(id, tenantId, actorContext)
        return reply.status(204).send()
      } catch (error: any) {
        if (error.code === 'CONFLICT') {
          return reply.status(409).send({
            error: {
              message: error.message,
              code: error.code,
            },
          })
        }
        if (error.code === 'NOT_FOUND') {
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
}
