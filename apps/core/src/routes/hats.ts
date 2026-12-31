/**
 * Hat Routes
 *
 * REST API endpoints for Hat/Context CRUD operations
 * Hats represent different professional roles/identities
 */

import { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { coreEngine } from '../coreengine'
import { getDatabase } from '../config/database'
import { requireAuth } from '../middleware/auth'
import { OperationError } from '../utils/errors'
import { getSupabaseServiceClient } from '../lib/auth'
import { SYSTEM_ACTOR_ID } from '../services/logging/types'
import { hatInjectionService } from '../services/HatInjectionService'
import { hatService } from '../services/HatService'
import { hatContextHubService } from '../services/HatContextHubService'
import { sentContactIntelligenceService } from '../services/SentContactIntelligenceService'
import { hatDiscoveryService } from '../services/HatDiscoveryService'
import { integrationAccountService, isMailEnabled } from '../services/IntegrationAccountService'

function normalizeQuotedInput(value: string): string {
  const trimmed = value.trim()
  return trimmed.replace(/^['"]+|['"]+$/g, '').trim()
}

const hatLinkSchema = z.object({
  label: z
    .string()
    .transform((value) => normalizeQuotedInput(value))
    .refine((value) => value.length > 0, 'Label is required'),
  url: z
    .string()
    .transform((value) => normalizeQuotedInput(value))
    .refine((value) => z.string().url().safeParse(value).success, 'Invalid URL'),
})

// Validation schemas
const createHatSchema = z.object({
  tenant_id: z.string(),
  name: z.string().min(1, 'Name is required').max(100, 'Name too long'),
  description: z.string().nullable().optional(),
  links: z.array(hatLinkSchema).optional(),
  icon: z.string().default('Briefcase'),
  color: z.string().default('blue'),
  sort_order: z.number().int().min(0).default(0),
  prompt_fragment: z.string().optional(),
  is_default: z.boolean().default(false),
})

const updateHatSchema = z.object({
  tenant_id: z.never().optional(),
  name: z.string().min(1).max(100).optional(),
  description: z.string().nullable().optional(),
  links: z.array(hatLinkSchema).optional(),
  icon: z.string().optional(),
  color: z.string().optional(),
  sort_order: z.number().int().min(0).optional(),
  prompt_fragment: z.string().optional(),
  is_default: z.boolean().optional(),
})

const paramsSchema = z.object({
  id: z.string(),
})

const listQuerySchema = z.object({
  tenant_id: z.string().nullable().optional(),
})

const addContactToHatSchema = z.object({
  contact_id: z.string(),
  role_in_context: z.string().optional(),
})

const addCompanyToHatSchema = z.object({
  company_id: z.string(),
})

const setDefaultSchema = z.object({
  tenant_id: z.string(),
})

const hatLinksQuerySchema = z.object({
  tenant_id: z.string(),
})

const addHatLinkSchema = z.object({
  tenant_id: z.string(),
  entity_type: z.enum([
    'contact',
    'company',
    'project',
    'task',
    'note',
    'email_thread',
    'calendar_event',
    'interaction',
  ]),
  entity_id: z.string().uuid(),
  tag: z.string().optional().nullable(),
})

const contextPackQuerySchema = z.object({
  tenant_id: z.string(),
  mode: z.enum(['runtime', 'debug']).optional(),
  limit_timeline: z.coerce.number().int().min(1).max(100).optional(),
  limit_tasks: z.coerce.number().int().min(1).max(100).optional(),
  limit_opportunities: z.coerce.number().int().min(1).max(100).optional(),
})

const injectionQuerySchema = z.object({
  hatId: z.string().uuid(),
  tenant_id: z.string(),
})

const unassignedInjectionQuerySchema = z.object({
  tenant_id: z.string(),
})

const enrichProposeSchema = z.object({
  tenant_id: z.string(),
  fields: z.array(z.string()).optional(),
})

const enrichApplySchema = z.object({
  tenant_id: z.string(),
  proposal_id: z.string().uuid(),
  accepted_keys: z.array(z.string()).optional(),
})

const mandateMetaSchema = z.object({
  identity: z.any().nullable().optional(),
  goals: z.any().nullable().optional(),
  constraints: z.any().nullable().optional(),
  operating_model: z.any().nullable().optional(),
  sources: z.any().nullable().optional(),
})

const mandateProposalSchema = z.object({
  mode: z.enum(['conservative', 'strategic']),
  generation_model: z.string().min(1),
  prompt_override: z.string().max(2000).nullable().optional(),
  selected_urls: z.array(z.string().url()).max(50),
})

const mandateApplySchema = z.object({
  proposal_id: z.string().uuid(),
  selected_sections: z
    .array(z.enum(['identity', 'goals', 'constraints', 'operating_model', 'sources']))
    .min(1)
    .max(5),
})

const mandateHistoryQuerySchema = z.object({
  section: z.enum(['identity', 'goals', 'constraints', 'operating_model', 'sources']),
  limit: z.coerce.number().int().min(1).max(10).optional(),
})

const mandateRevertSchema = z.object({
  section: z.enum(['identity', 'goals', 'constraints', 'operating_model', 'sources']),
  history_id: z.string().uuid(),
})

const researchReportsQuerySchema = z.object({
  tenant_id: z.string(),
  limit: z.coerce.number().int().min(1).max(20).optional(),
})

const sentContactCandidatesQuerySchema = z.object({
  page: z.coerce.number().int().min(1).optional(),
  page_size: z.coerce.number().int().min(1).max(200).optional(),
  q: z.string().trim().min(1).optional(),
  status: z.enum(['pending', 'accepted', 'rejected', 'merged']).optional(),
})

const sentContactCandidateParamsSchema = z.object({
  id: z.string().uuid(),
  candidateId: z.string().uuid(),
})

const sentContactCandidateUpdateSchema = z
  .object({
    display_name: z.string().trim().max(255).optional(),
    title_before: z.string().trim().max(80).nullable().optional(),
    first_name: z.string().trim().max(120).nullable().optional(),
    last_name: z.string().trim().max(120).nullable().optional(),
    title_after: z.string().trim().max(80).nullable().optional(),
  })
  .refine(
    (value) =>
      value.display_name !== undefined ||
      value.title_before !== undefined ||
      value.first_name !== undefined ||
      value.last_name !== undefined ||
      value.title_after !== undefined,
    { message: 'At least one field must be provided' }
  )
  .refine(
    (value) => {
      const hasFirst = Boolean(value.first_name && value.first_name.trim().length > 0)
      const hasLast = Boolean(value.last_name && value.last_name.trim().length > 0)
      return hasFirst === hasLast
    },
    { message: 'first_name and last_name must be set together' }
  )

const sentContactBackfillSchema = z.object({
  mode: z.enum(['full_auto_rewrite']).default('full_auto_rewrite'),
})

const sentContactCandidateMergeSchema = z.object({
  target_contact_id: z.string().uuid(),
})

const sentContactBulkActionSchema = z.object({
  candidate_ids: z.array(z.string().uuid()).min(1).max(500),
})

const HAT_SENT_MAIL_ONBOARDING_V1_TRIGGER = 'page.hat.button:run-hat-sent-mail-onboarding-v1'

const workflowRunStatusSchema = z.enum([
  'queued',
  'running',
  'success',
  'partial',
  'failed',
  'blocked',
  'unknown',
])

const sentMailOnboardingStateSchema = z.object({
  version: z.literal(1),
  settings: z.object({
    window: z.enum(['6m', '1y', '2y', '3y', 'all']),
    account_scope: z.enum(['primary', 'all']),
    sender_filter: z.string().nullable(),
    receiver_filter: z.string().nullable(),
    subject_filter: z.string().nullable(),
    content_filter: z.string().nullable(),
    automation_id: z.string().uuid().nullable(),
  }),
  latest_run: z
    .object({
      run_id: z.string().uuid().nullable(),
      status: workflowRunStatusSchema,
      message: z.string().nullable(),
      started_at: z.string().nullable(),
      finished_at: z.string().nullable(),
      diagnostics: z.record(z.string(), z.unknown()).nullable(),
      automation_id: z.string().uuid().nullable(),
      updated_at: z.string().nullable(),
    })
    .nullable(),
})

const suggestionRunParamsSchema = z.object({
  runId: z.string().uuid(),
})

const suggestionCandidateParamsSchema = z.object({
  candidateId: z.string().uuid(),
})

const hatMailPreferencesSchema = z.object({
  prefer_provider_primary: z.boolean().optional(),
  preferred_integration_account_id: z.string().uuid().nullable().optional(),
})

const suggestionAnalyzeSchema = z.object({
  window: z.enum(['6m', '1y', '2y', '3y', 'all']).default('6m'),
  account_scope: z.enum(['primary', 'all']).default('primary'),
  provider_scope: z.enum(['google', 'microsoft', 'both']).default('both'),
  signal_mode: z.enum(['sent_inbound', 'sent_only']).default('sent_inbound'),
  ai_mode: z.enum(['hybrid', 'deterministic']).default('hybrid'),
  token_budget: z.coerce.number().int().min(1000).max(2000000).default(12000),
})

const suggestionPreflightQuerySchema = z.object({
  window: z.enum(['6m', '1y', '2y', '3y', 'all']).default('6m'),
  account_scope: z.enum(['primary', 'all']).default('primary'),
  provider_scope: z.enum(['google', 'microsoft', 'both']).default('both'),
  signal_mode: z.enum(['sent_inbound', 'sent_only']).default('sent_inbound'),
})

const suggestionRunsQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(50).optional(),
})

const suggestionCandidatesQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(100).optional(),
  offset: z.coerce.number().int().min(0).optional(),
  min_confidence: z.coerce.number().int().min(0).max(100).optional(),
  status: z.enum(['proposed', 'applied', 'rejected']).optional(),
})

const filterProfileValueSchema = z.object({
  window_default: z.enum(['6m', '1y', '2y', '3y', 'all']).optional(),
  account_scope_default: z.enum(['primary', 'all']).optional(),
  sender_include: z.array(z.string().min(1).max(255)).optional(),
  sender_exclude: z.array(z.string().min(1).max(255)).optional(),
  receiver_include: z.array(z.string().min(1).max(255)).optional(),
  receiver_exclude: z.array(z.string().min(1).max(255)).optional(),
  subject_include: z.array(z.string().min(1).max(255)).optional(),
  subject_exclude: z.array(z.string().min(1).max(255)).optional(),
  content_include: z.array(z.string().min(1).max(255)).optional(),
  content_exclude: z.array(z.string().min(1).max(255)).optional(),
})

const suggestionRejectSchema = z.object({
  reason: z.string().trim().max(500).optional(),
})

const suggestionApplySchema = z.object({
  target_mode: z.enum(['existing', 'new', 'private']),
  existing_hat_id: z.string().uuid().nullable().optional(),
  new_hat_payload: z
    .object({
      name: z.string().trim().max(100).nullable().optional(),
      description: z.string().trim().max(1000).nullable().optional(),
      icon: z.string().trim().max(50).nullable().optional(),
      color: z.string().trim().max(32).nullable().optional(),
    })
    .nullable()
    .optional(),
  filter_profile: filterProfileValueSchema.nullable().optional(),
})

const hatSuggestionsQuerySchema = z.object({
  status: z.enum(['proposed', 'applied', 'rejected']).optional(),
  limit: z.coerce.number().int().min(1).max(100).optional(),
})

const snippetCandidatesQuerySchema = z.object({
  tenant_id: z.string(),
  status: z
    .enum(['proposed', 'approved', 'rejected', 'applied', 'deferred', 'superseded'])
    .optional(),
  snippet_type: z.string().min(1).optional(),
  run_id: z.string().uuid().optional(),
  q: z.string().min(1).optional(),
  page: z.coerce.number().int().min(1).optional(),
  page_size: z.coerce.number().int().min(1).max(100).optional(),
})

const snippetDecisionBodySchema = z.object({
  tenant_id: z.string(),
  decision: z.enum(['approve', 'reject', 'edit_approve', 'defer', 'reset']),
  notes: z.string().max(2000).optional(),
  edited_value_json: z.record(z.string(), z.any()).optional(),
})

const snippetApplyBodySchema = z.object({
  tenant_id: z.string(),
  field_key: z
    .string()
    .regex(
      /^(mandate\.(identity|goals|constraints|operating_model|sources)(\.[a-zA-Z0-9_]+)*)$/,
      'field_key must target mandate.* section'
    ),
  value_json: z.record(z.string(), z.any()).optional(),
})

const snippetCandidateParamsSchema = z.object({
  id: z.string().uuid(),
  candidateId: z.string().uuid(),
})

function deepSet(target: Record<string, any>, path: string[], value: unknown): Record<string, any> {
  if (path.length === 0) return target
  const next = { ...(target || {}) }
  let cursor: Record<string, any> = next
  for (let i = 0; i < path.length - 1; i += 1) {
    const segment = path[i]
    const current = cursor[segment]
    cursor[segment] =
      current && typeof current === 'object' && !Array.isArray(current) ? { ...current } : {}
    cursor = cursor[segment]
  }
  cursor[path[path.length - 1]] = value
  return next
}

function deepGet(target: unknown, path: string[]): unknown {
  if (!target || typeof target !== 'object') return undefined
  let cursor: any = target
  for (const segment of path) {
    if (!cursor || typeof cursor !== 'object' || !(segment in cursor)) {
      return undefined
    }
    cursor = cursor[segment]
  }
  return cursor
}

function normalizeHatResponse<T extends Record<string, any>>(hat: T): T {
  let links: unknown = hat.links
  if (typeof links === 'string') {
    try {
      links = JSON.parse(links)
    } catch {
      links = []
    }
  }
  return {
    ...hat,
    links: Array.isArray(links) ? links : [],
  }
}

function mapProfileGenderToHatGender(
  value: string | null | undefined
): 'male' | 'female' | 'diverse' | null {
  if (!value) return null
  const normalized = String(value).trim().toLowerCase()
  if (normalized === 'male') return 'male'
  if (normalized === 'female') return 'female'
  if (normalized === 'diverse' || normalized === 'non-binary' || normalized === 'nonbinary')
    return 'diverse'
  return null
}

function asRecord(value: unknown): Record<string, any> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, any>)
    : {}
}

export async function hatRoutes(fastify: FastifyInstance) {
  const db = getDatabase()
  const saveMailSetting = (tenantId: string, userId: string, key: string, value: object) =>
    db.insertInto('user_settings')
      .values({ tenant_id: tenantId, user_id: userId, key, value })
      .onConflict((oc) => oc.columns(['tenant_id', 'user_id', 'key']).doUpdateSet({
        value, updated_at: new Date(),
      }))
      .execute()

  // List all hats for a tenant
  fastify.get(
    '/',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['hats'],
        description: 'List all hats for a tenant',
        querystring: {
          type: 'object',
          properties: {
            tenant_id: { type: 'string' },
          },
          required: [],
        },
        response: {
          200: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                id: { type: 'string' },
                tenant_id: { type: 'string' },
                name: { type: 'string' },
                description: { type: 'string', nullable: true },
                links: {
                  type: 'array',
                  items: {
                    type: 'object',
                    properties: {
                      label: { type: 'string' },
                      url: { type: 'string' },
                    },
                  },
                },
                icon: { type: 'string' },
                color: { type: 'string' },
                sort_order: { type: 'integer' },
                prompt_fragment: { type: 'string', nullable: true },
                is_default: { type: 'boolean' },
                mandate_completeness: { type: 'integer' },
                autonomy_level: { type: 'string', enum: ['manual', 'supervised', 'semi', 'auto'] },
                created_at: { type: 'string' },
                updated_at: { type: 'string' },
              },
            },
          },
        },
      },
    },
    async (request, reply) => {
      const { tenant_id } = listQuerySchema.parse(request.query)
      const tenantId = tenant_id || request.tenantId || request.user?.tenant_id || null

      if (!tenantId) {
        return (reply as any).code(400).send({
          error: {
            message: 'tenant_id is required',
            code: 'MISSING_TENANT_ID',
          },
        })
      }

      const hats = await hatService.list(tenantId)
      const normalized = hats.map((hat) => normalizeHatResponse(hat))
      const mandateSummaries = await hatContextHubService.getMandateProfileSummaries(
        tenantId,
        normalized.map((hat) => hat.id)
      )
      return normalized.map((hat) => {
        const mandate = mandateSummaries.get(hat.id)
        return {
          ...hat,
          mandate_completeness: mandate?.completeness ?? 0,
          autonomy_level: mandate?.autonomy_level ?? 'manual',
        }
      })
    }
  )

  fastify.post(
    '/suggestions/analyze',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['hats'],
        description: 'Analyze mailbox and generate hat suggestions',
      },
    },
    async (request, reply) => {
      const tenantId = request.tenantId
      const userId = request.user?.id
      if (!tenantId || !userId) {
        return reply.code(401).send({ error: { message: 'Unauthorized' } })
      }

      const body = suggestionAnalyzeSchema.parse(request.body ?? {})
      try {
        const run = await hatDiscoveryService.analyzeMailboxSuggestions({
          tenantId,
          userId,
          window: body.window,
          account_scope: body.account_scope,
          provider_scope: body.provider_scope,
          signal_mode: body.signal_mode,
          ai_mode: body.ai_mode,
          token_budget: body.token_budget,
        })
        return reply.send(run)
      } catch (error: any) {
        request.log.error({ err: error }, 'Failed to analyze mailbox hat suggestions')
        return reply.code(400).send({
          error: {
            message: error instanceof Error ? error.message : 'Failed to analyze mailbox',
          },
        })
      }
    }
  )

  fastify.get(
    '/suggestions/preflight',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['hats'],
        description: 'Get mailbox suggestion preflight readiness by selected scope',
      },
    },
    async (request, reply) => {
      const tenantId = request.tenantId
      const userId = request.user?.id
      if (!tenantId || !userId) {
        return reply.code(401).send({ error: { message: 'Unauthorized' } })
      }

      const query = suggestionPreflightQuerySchema.parse(request.query ?? {})
      const result = await hatDiscoveryService.getPreflight({
        tenantId,
        userId,
        window: query.window,
        account_scope: query.account_scope,
        provider_scope: query.provider_scope,
        signal_mode: query.signal_mode,
      })
      return reply.send(result)
    }
  )

  fastify.get(
    '/suggestions/runs',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['hats'],
        description: 'List recent mailbox suggestion runs for current user',
      },
    },
    async (request, reply) => {
      const tenantId = request.tenantId
      const userId = request.user?.id
      if (!tenantId || !userId) {
        return reply.code(401).send({ error: { message: 'Unauthorized' } })
      }

      const query = suggestionRunsQuerySchema.parse(request.query ?? {})
      const items = await hatDiscoveryService.listRuns({
        tenantId,
        userId,
        limit: query.limit ?? 10,
      })
      return reply.send({ items, limit: query.limit ?? 10 })
    }
  )

  fastify.get(
    '/suggestions/runs/:runId',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['hats'],
        description: 'Get one mailbox suggestion run',
      },
    },
    async (request, reply) => {
      const tenantId = request.tenantId
      const userId = request.user?.id
      if (!tenantId || !userId) {
        return reply.code(401).send({ error: { message: 'Unauthorized' } })
      }
      const { runId } = suggestionRunParamsSchema.parse(request.params)
      const run = await hatDiscoveryService.getRun(tenantId, userId, runId)
      if (!run) {
        return reply.code(404).send({ error: { message: 'Suggestion run not found' } })
      }
      return reply.send(run)
    }
  )

  fastify.get(
    '/suggestions/runs/:runId/candidates',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['hats'],
        description: 'List suggestion candidates for a run',
      },
    },
    async (request, reply) => {
      const tenantId = request.tenantId
      const userId = request.user?.id
      if (!tenantId || !userId) {
        return reply.code(401).send({ error: { message: 'Unauthorized' } })
      }
      const { runId } = suggestionRunParamsSchema.parse(request.params)
      const query = suggestionCandidatesQuerySchema.parse(request.query ?? {})
      const items = await hatDiscoveryService.listRunCandidates({
        tenantId,
        userId,
        runId,
        limit: query.limit ?? 5,
        offset: query.offset ?? 0,
        minConfidence: query.min_confidence ?? null,
        status: query.status ?? null,
      })
      return reply.send({
        items,
        limit: query.limit ?? 5,
        offset: query.offset ?? 0,
      })
    }
  )

  fastify.post(
    '/suggestions/candidates/:candidateId/apply',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['hats'],
        description: 'Apply suggestion candidate to existing/new hat and persist defaults',
      },
    },
    async (request, reply) => {
      const tenantId = request.tenantId
      const userId = request.user?.id
      if (!tenantId || !userId) {
        return reply.code(401).send({ error: { message: 'Unauthorized' } })
      }
      const { candidateId } = suggestionCandidateParamsSchema.parse(request.params)
      const body = suggestionApplySchema.parse(request.body ?? {})

      const result = await hatDiscoveryService.applyCandidate({
        tenantId,
        userId,
        candidateId,
        target_mode: body.target_mode,
        existing_hat_id: body.existing_hat_id ?? null,
        new_hat_payload: body.new_hat_payload ?? null,
        filter_profile: body.filter_profile ?? null,
      })

      return reply.send(result)
    }
  )

  fastify.post(
    '/suggestions/candidates/:candidateId/reject',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['hats'],
        description: 'Reject one suggestion candidate',
      },
    },
    async (request, reply) => {
      const tenantId = request.tenantId
      const userId = request.user?.id
      if (!tenantId || !userId) {
        return reply.code(401).send({ error: { message: 'Unauthorized' } })
      }
      const { candidateId } = suggestionCandidateParamsSchema.parse(request.params)
      const body = suggestionRejectSchema.parse(request.body ?? {})
      const result = await hatDiscoveryService.rejectCandidate({
        tenantId,
        userId,
        candidateId,
        reason: body.reason ?? null,
      })
      return reply.send(result)
    }
  )

  fastify.get(
    '/injection',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['hats'],
        description: 'Get deterministic selected-hat injection block',
        querystring: {
          type: 'object',
          properties: {
            hatId: { type: 'string', format: 'uuid' },
            tenant_id: { type: 'string' },
          },
          required: ['hatId', 'tenant_id'],
        },
      },
    },
    async (request, reply) => {
      const { hatId, tenant_id } = injectionQuerySchema.parse(request.query)
      const payload = await hatInjectionService.getInjectionBlock(tenant_id, hatId)
      return reply.send(payload)
    }
  )

  fastify.get(
    '/injection/unassigned',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['hats'],
        description: 'Get deterministic unassigned-hat injection block',
        querystring: {
          type: 'object',
          properties: {
            tenant_id: { type: 'string' },
          },
          required: ['tenant_id'],
        },
      },
    },
    async (request, reply) => {
      const { tenant_id } = unassignedInjectionQuerySchema.parse(request.query)
      const payload = await hatInjectionService.getUnassignedInjectionBlock(tenant_id)
      return reply.send(payload)
    }
  )

  // Get deterministic context pack for a hat
  fastify.get(
    '/:id/research-reports',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['hats'],
        description: 'List recent persisted hat research reports with evidence preview',
      },
    },
    async (request, reply) => {
      const { id } = paramsSchema.parse(request.params)
      const { tenant_id, limit } = researchReportsQuerySchema.parse(request.query)
      const rows = await db
        .selectFrom('hat_research_report')
        .selectAll()
        .where('tenant_id', '=', tenant_id)
        .where('hat_id', '=', id)
        .orderBy('created_at', 'desc')
        .limit(limit ?? 10)
        .execute()

      if (rows.length === 0) {
        return reply.send({ reports: [] })
      }

      const reportIds = rows.map((row) => row.id)
      const evidenceRows = await db
        .selectFrom('hat_research_evidence')
        .selectAll()
        .where('tenant_id', '=', tenant_id)
        .where('report_id', 'in', reportIds)
        .orderBy('created_at', 'desc')
        .execute()

      const evidenceByReport = new Map<string, typeof evidenceRows>()
      for (const row of evidenceRows) {
        const list = evidenceByReport.get(row.report_id) ?? []
        list.push(row)
        evidenceByReport.set(row.report_id, list)
      }

      return reply.send({
        reports: rows.map((row) => {
          const evidence = evidenceByReport.get(row.id) ?? []
          return {
            ...row,
            evidence_count: evidence.length,
            evidence_preview: evidence.slice(0, 8),
          }
        }),
      })
    }
  )

  fastify.get(
    '/:id/snippets/candidates',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['hats'],
        description: 'List snippet candidates for a hat with latest decision/applied metadata',
      },
    },
    async (request, reply) => {
      const { id } = paramsSchema.parse(request.params)
      const query = snippetCandidatesQuerySchema.parse(request.query)
      const page = query.page ?? 1
      const pageSize = query.page_size ?? 20
      const offset = (page - 1) * pageSize

      let baseQuery = db
        .selectFrom('hat_snippet_candidate')
        .selectAll()
        .where('tenant_id', '=', query.tenant_id)
        .where('hat_id', '=', id)
        .orderBy('created_at', 'desc')

      if (query.status) {
        baseQuery = baseQuery.where('status', '=', query.status)
      }
      if (query.snippet_type) {
        baseQuery = baseQuery.where('snippet_type', '=', query.snippet_type)
      }
      if (query.run_id) {
        baseQuery = baseQuery.where('automation_run_id', '=', query.run_id)
      }
      if (query.q) {
        baseQuery = baseQuery.where((eb) =>
          eb.or([eb('title', 'ilike', `%${query.q}%`), eb('content_text', 'ilike', `%${query.q}%`)])
        )
      }

      const [rows, totalRow] = await Promise.all([
        baseQuery.limit(pageSize).offset(offset).execute(),
        db
          .selectFrom('hat_snippet_candidate')
          .select((eb) => eb.fn.countAll().as('count'))
          .where('tenant_id', '=', query.tenant_id)
          .where('hat_id', '=', id)
          .executeTakeFirst(),
      ])

      const candidateIds = rows.map((row) => row.id)
      const [decisions, appliedRows] = candidateIds.length
        ? await Promise.all([
            db
              .selectFrom('hat_snippet_decision')
              .selectAll()
              .where('tenant_id', '=', query.tenant_id)
              .where('hat_id', '=', id)
              .where('snippet_candidate_id', 'in', candidateIds)
              .orderBy('created_at', 'desc')
              .execute(),
            db
              .selectFrom('hat_snippet_applied')
              .selectAll()
              .where('tenant_id', '=', query.tenant_id)
              .where('hat_id', '=', id)
              .where('snippet_candidate_id', 'in', candidateIds)
              .orderBy('created_at', 'desc')
              .execute(),
          ])
        : [[], []]
      const latestDecisionByCandidate = new Map<string, (typeof decisions)[number]>()
      for (const row of decisions) {
        if (!latestDecisionByCandidate.has(row.snippet_candidate_id)) {
          latestDecisionByCandidate.set(row.snippet_candidate_id, row)
        }
      }
      const latestAppliedByCandidate = new Map<string, (typeof appliedRows)[number]>()
      for (const row of appliedRows) {
        if (!latestAppliedByCandidate.has(row.snippet_candidate_id)) {
          latestAppliedByCandidate.set(row.snippet_candidate_id, row)
        }
      }

      return reply.send({
        items: rows.map((row) => ({
          ...row,
          latest_decision: latestDecisionByCandidate.get(row.id) ?? null,
          latest_applied: latestAppliedByCandidate.get(row.id) ?? null,
        })),
        page,
        page_size: pageSize,
        total: Number(totalRow?.count ?? 0),
      })
    }
  )

  fastify.post(
    '/:id/snippets/:candidateId/decision',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['hats'],
        description: 'Create snippet decision and update candidate status',
      },
    },
    async (request, reply) => {
      const { id, candidateId } = snippetCandidateParamsSchema.parse(request.params)
      const body = snippetDecisionBodySchema.parse(request.body)
      const userId = (request as any).user?.id ?? null

      const candidate = await db
        .selectFrom('hat_snippet_candidate')
        .selectAll()
        .where('tenant_id', '=', body.tenant_id)
        .where('hat_id', '=', id)
        .where('id', '=', candidateId)
        .executeTakeFirst()
      if (!candidate) {
        return reply.code(404).send({ error: { message: 'Snippet candidate not found' } })
      }

      const now = new Date()
      await db
        .insertInto('hat_snippet_decision')
        .values({
          tenant_id: body.tenant_id,
          hat_id: id,
          snippet_candidate_id: candidateId,
          decision: body.decision,
          decision_notes: body.notes ?? null,
          edited_value_json: (body.edited_value_json ?? null) as any,
          decided_by_user_id: userId,
          created_at: now,
        })
        .execute()

      const statusByDecision: Record<(typeof body)['decision'], typeof candidate.status> = {
        approve: 'approved',
        reject: 'rejected',
        edit_approve: 'approved',
        defer: 'deferred',
        reset: 'proposed',
      }

      const updated = await db
        .updateTable('hat_snippet_candidate')
        .set({
          status: statusByDecision[body.decision],
          updated_at: now,
        })
        .where('tenant_id', '=', body.tenant_id)
        .where('hat_id', '=', id)
        .where('id', '=', candidateId)
        .returningAll()
        .executeTakeFirstOrThrow()

      return reply.send({
        candidate: updated,
        decision: body.decision,
      })
    }
  )

  fastify.post(
    '/:id/snippets/:candidateId/apply',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['hats'],
        description:
          'Apply snippet candidate value into mandate.* field via mandate persistence path',
      },
    },
    async (request, reply) => {
      const { id, candidateId } = snippetCandidateParamsSchema.parse(request.params)
      const body = snippetApplyBodySchema.parse(request.body)
      const userId = (request as any).user?.id ?? null

      const [candidate, mandate] = await Promise.all([
        db
          .selectFrom('hat_snippet_candidate')
          .selectAll()
          .where('tenant_id', '=', body.tenant_id)
          .where('hat_id', '=', id)
          .where('id', '=', candidateId)
          .executeTakeFirst(),
        hatContextHubService.getMandateProfile(body.tenant_id, id),
      ])
      if (!candidate) {
        return reply.code(404).send({ error: { message: 'Snippet candidate not found' } })
      }

      const latestDecision = await db
        .selectFrom('hat_snippet_decision')
        .selectAll()
        .where('tenant_id', '=', body.tenant_id)
        .where('hat_id', '=', id)
        .where('snippet_candidate_id', '=', candidateId)
        .orderBy('created_at', 'desc')
        .executeTakeFirst()

      const appliedValueRaw =
        (body.value_json as any) ??
        (latestDecision?.edited_value_json as any) ??
        (candidate.value_json as any) ??
        {}

      const path = body.field_key
        .replace(/^mandate\./, '')
        .split('.')
        .filter(Boolean)
      if (path.length === 0) {
        return reply.code(400).send({ error: { message: 'Invalid field_key path' } })
      }
      const section = path[0] as
        | 'identity'
        | 'goals'
        | 'constraints'
        | 'operating_model'
        | 'sources'
      const sectionExisting =
        (mandate.profile as Record<string, any>)?.[section] &&
        typeof (mandate.profile as Record<string, any>)?.[section] === 'object'
          ? ((mandate.profile as Record<string, any>)[section] as Record<string, any>)
          : {}
      const relativePath = path.slice(1)
      const resolvedValueFromPath = deepGet(appliedValueRaw, relativePath)
      const appliedValue =
        resolvedValueFromPath === undefined ? appliedValueRaw : resolvedValueFromPath
      const sectionUpdated = deepSet(sectionExisting, relativePath, appliedValue)

      const patch: Record<string, unknown> = {
        [section]: sectionUpdated,
      }
      await hatContextHubService.saveMandateProfile({
        tenantId: body.tenant_id,
        hatId: id,
        source: 'human',
        profile: patch as any,
      })

      const now = new Date()
      const appliedValueJson =
        appliedValue !== null && typeof appliedValue === 'object'
          ? appliedValue
          : { value: appliedValue }

      const updatedCandidate = await db.transaction().execute(async (trx) => {
        const nextCandidate = await trx
          .updateTable('hat_snippet_candidate')
          .set({
            status: 'applied',
            updated_at: now,
          })
          .where('tenant_id', '=', body.tenant_id)
          .where('hat_id', '=', id)
          .where('id', '=', candidateId)
          .returningAll()
          .executeTakeFirstOrThrow()

        const actionLog = await trx
          .selectFrom('action_log')
          .select(['id'])
          .where('tenant_id', '=', body.tenant_id)
          .where('source', '=', 'ui')
          .where('hat_id', '=', id)
          .orderBy('created_at', 'desc')
          .executeTakeFirst()

        await trx
          .insertInto('hat_snippet_applied')
          .values({
            tenant_id: body.tenant_id,
            hat_id: id,
            snippet_candidate_id: candidateId,
            applied_field_key: body.field_key,
            applied_value_json: appliedValueJson as any,
            applied_by_user_id: userId,
            action_log_id: actionLog?.id ?? null,
            created_at: now,
          })
          .execute()

        return nextCandidate
      })

      return reply.send({
        candidate: updatedCandidate,
        applied_field_key: body.field_key,
      })
    }
  )

  fastify.post(
    '/:id/snippets/:candidateId/reset',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['hats'],
        description: 'Reset snippet candidate back to proposed',
      },
    },
    async (request, reply) => {
      const { id, candidateId } = snippetCandidateParamsSchema.parse(request.params)
      const { tenant_id } = z.object({ tenant_id: z.string() }).parse(request.body ?? {})
      const now = new Date()
      const updated = await db
        .updateTable('hat_snippet_candidate')
        .set({ status: 'proposed', updated_at: now })
        .where('tenant_id', '=', tenant_id)
        .where('hat_id', '=', id)
        .where('id', '=', candidateId)
        .returningAll()
        .executeTakeFirst()
      if (!updated) {
        return reply.code(404).send({ error: { message: 'Snippet candidate not found' } })
      }
      return reply.send({ candidate: updated })
    }
  )

  fastify.get(
    '/:id/sent-contact-candidates',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['hats'],
        description: 'List sent-contact onboarding candidates for a hat',
      },
    },
    async (request, reply) => {
      const { id } = paramsSchema.parse(request.params)
      const tenantId = request.tenantId
      const userId = request.user?.id
      if (!tenantId || !userId) {
        return (reply as any).code(401).send({
          error: { message: 'Tenant context required', code: 'UNAUTHORIZED' },
        })
      }
      const query = sentContactCandidatesQuerySchema.parse(request.query)
      const result = await sentContactIntelligenceService.listCandidates({
        tenantId,
        userId,
        hatId: id,
        page: query.page ?? 1,
        pageSize: query.page_size ?? 50,
        search: query.q,
        status: query.status,
      })
      return reply.send(result)
    }
  )

  fastify.post(
    '/:id/sent-contact-candidates/:candidateId/accept',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['hats'],
        description: 'Accept one sent-contact candidate (create/link contact)',
      },
    },
    async (request, reply) => {
      const { id, candidateId } = sentContactCandidateParamsSchema.parse(request.params)
      const tenantId = request.tenantId
      const userId = request.user?.id
      if (!tenantId || !userId) {
        return (reply as any).code(401).send({
          error: { message: 'Tenant context required', code: 'UNAUTHORIZED' },
        })
      }
      const result = await sentContactIntelligenceService.acceptCandidate({
        tenantId,
        userId,
        hatId: id,
        candidateId,
        actorUserId: request.user?.id ?? null,
      })
      if (result.status === 'needs_review') {
        return reply.code(409).send({
          success: false,
          error: {
            code: 'CANDIDATE_NEEDS_REVIEW',
            message:
              'Candidate name quality is too low for automatic contact creation. Edit the candidate first.',
          },
          ...result,
        })
      }
      return reply.send({ success: true, ...result })
    }
  )

  fastify.patch(
    '/:id/sent-contact-candidates/:candidateId',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['hats'],
        description: 'Update a sent-contact candidate name before acceptance',
      },
    },
    async (request, reply) => {
      const { id, candidateId } = sentContactCandidateParamsSchema.parse(request.params)
      const tenantId = request.tenantId
      const userId = request.user?.id
      if (!tenantId || !userId) {
        return (reply as any).code(401).send({
          error: { message: 'Tenant context required', code: 'UNAUTHORIZED' },
        })
      }
      const body = sentContactCandidateUpdateSchema.parse(request.body ?? {})
      const result = await sentContactIntelligenceService.updateCandidate({
        tenantId,
        userId,
        hatId: id,
        candidateId,
        displayName: body.display_name,
        titleBefore: body.title_before ?? undefined,
        firstName: body.first_name ?? undefined,
        lastName: body.last_name ?? undefined,
        titleAfter: body.title_after ?? undefined,
      })
      return reply.send({ success: true, item: result })
    }
  )

  fastify.post(
    '/:id/sent-contact-candidates/:candidateId/merge',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['hats'],
        description: 'Merge sent-contact candidate into an existing contact',
      },
    },
    async (request, reply) => {
      const { id, candidateId } = sentContactCandidateParamsSchema.parse(request.params)
      const tenantId = request.tenantId
      const userId = request.user?.id
      if (!tenantId || !userId) {
        return (reply as any).code(401).send({
          error: { message: 'Tenant context required', code: 'UNAUTHORIZED' },
        })
      }
      const body = sentContactCandidateMergeSchema.parse(request.body ?? {})
      const result = await sentContactIntelligenceService.mergeCandidateIntoContact({
        tenantId,
        userId,
        hatId: id,
        candidateId,
        targetContactId: body.target_contact_id,
        actorUserId: userId,
      })
      return reply.send({ success: true, ...result })
    }
  )

  fastify.post(
    '/:id/sent-contact-candidates/:candidateId/reject',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['hats'],
        description: 'Reject one sent-contact candidate',
      },
    },
    async (request, reply) => {
      const { id, candidateId } = sentContactCandidateParamsSchema.parse(request.params)
      const tenantId = request.tenantId
      const userId = request.user?.id
      if (!tenantId || !userId) {
        return (reply as any).code(401).send({
          error: { message: 'Tenant context required', code: 'UNAUTHORIZED' },
        })
      }
      const result = await sentContactIntelligenceService.rejectCandidate({
        tenantId,
        userId,
        hatId: id,
        candidateId,
      })
      return reply.send({ success: true, ...result })
    }
  )

  fastify.post(
    '/:id/sent-contact-candidates/accept',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['hats'],
        description: 'Accept multiple sent-contact candidates',
      },
    },
    async (request, reply) => {
      const { id } = paramsSchema.parse(request.params)
      const tenantId = request.tenantId
      const userId = request.user?.id
      if (!tenantId || !userId) {
        return (reply as any).code(401).send({
          error: { message: 'Tenant context required', code: 'UNAUTHORIZED' },
        })
      }
      const body = sentContactBulkActionSchema.parse(request.body)
      const accepted = []
      // Not accepted, and why (`reason`): the name needs review (`low_name_confidence`), or the
      // address belongs to a contact in the trash (`contact_in_trash`) or to a deleted contact
      // whose address is not recreated on its own (`address_suppressed`). `errors` are failures.
      const blocked: Array<{
        candidate_id: string
        reason: string
        message?: string
        email?: string | null
      }> = []
      const errors = []
      for (const candidateId of body.candidate_ids) {
        try {
          const result = await sentContactIntelligenceService.acceptCandidate({
            tenantId,
            userId,
            hatId: id,
            candidateId,
            actorUserId: request.user?.id ?? null,
          })
          if (result.status === 'needs_review') {
            blocked.push(result)
          } else {
            accepted.push(result)
          }
        } catch (error) {
          if (
            error instanceof OperationError &&
            (error.code === 'CONTACT_IN_TRASH' || error.code === 'ADDRESS_SUPPRESSED')
          ) {
            blocked.push({
              candidate_id: candidateId,
              reason: error.code === 'CONTACT_IN_TRASH' ? 'contact_in_trash' : 'address_suppressed',
              message: error.message,
            })
            continue
          }
          errors.push({
            candidate_id: candidateId,
            message: error instanceof Error ? error.message : 'Failed to accept candidate',
          })
        }
      }
      if (blocked.length) {
        // Each blocked entry names its address, so the page can say which one and why.
        const rows = await db
          .selectFrom('contact_candidate')
          .select(['id', 'email_norm'])
          .where('tenant_id', '=', tenantId)
          .where('user_id', '=', userId)
          .where('hat_id', '=', id)
          .where(
            'id',
            'in',
            blocked.map((entry) => entry.candidate_id)
          )
          .execute()
        const emails = new Map(rows.map((row) => [row.id, row.email_norm]))
        for (const entry of blocked) entry.email = emails.get(entry.candidate_id) ?? null
      }
      return reply.send({
        success: blocked.length === 0 && errors.length === 0,
        requested_count: body.candidate_ids.length,
        accepted_count: accepted.length,
        blocked_count: blocked.length,
        error_count: errors.length,
        accepted,
        blocked,
        errors,
      })
    }
  )

  fastify.post(
    '/:id/sent-contact-candidates/backfill-names',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['hats'],
        description: 'Backfill names for accepted sent-contact candidates and linked contacts',
      },
    },
    async (request, reply) => {
      const { id } = paramsSchema.parse(request.params)
      const tenantId = request.tenantId
      const userId = request.user?.id
      if (!tenantId || !userId) {
        return (reply as any).code(401).send({
          error: { message: 'Tenant context required', code: 'UNAUTHORIZED' },
        })
      }
      sentContactBackfillSchema.parse(request.body ?? {})
      const result = await sentContactIntelligenceService.backfillAcceptedCandidateNames({
        tenantId,
        userId,
        hatId: id,
        actorUserId: request.user?.id ?? null,
      })
      return reply.send({ success: true, ...result })
    }
  )

  fastify.post(
    '/:id/sent-contact-candidates/reject',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['hats'],
        description: 'Reject multiple sent-contact candidates',
      },
    },
    async (request, reply) => {
      const { id } = paramsSchema.parse(request.params)
      const tenantId = request.tenantId
      const userId = request.user?.id
      if (!tenantId || !userId) {
        return (reply as any).code(401).send({
          error: { message: 'Tenant context required', code: 'UNAUTHORIZED' },
        })
      }
      const body = sentContactBulkActionSchema.parse(request.body)
      const results = []
      for (const candidateId of body.candidate_ids) {
        const rejected = await sentContactIntelligenceService.rejectCandidate({
          tenantId,
          userId,
          hatId: id,
          candidateId,
        })
        results.push(rejected)
      }
      return reply.send({ success: true, count: results.length, items: results })
    }
  )

  fastify.get(
    '/:id/context-pack',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['hats'],
        description: 'Get deterministic context pack for a hat',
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
            mode: { type: 'string', enum: ['runtime', 'debug'] },
            limit_timeline: { type: 'integer' },
            limit_tasks: { type: 'integer' },
            limit_opportunities: { type: 'integer' },
          },
          required: ['tenant_id'],
        },
      },
    },
    async (request, reply) => {
      const { id } = paramsSchema.parse(request.params)
      const query = contextPackQuerySchema.parse(request.query)
      const principalType = (request as any).user?.id ? 'human' : 'system'
      const principalId = (request as any).user?.id ?? SYSTEM_ACTOR_ID

      const result = await coreEngine.execute({
        source: 'ui',
        lane: 'execution',
        tenant_id: query.tenant_id,
        principal_type: principalType,
        principal_id: principalId,
        raw_intent: {
          intent: 'hat.get_context_pack',
          payload: {
            hat_id: id,
            mode: query.mode ?? 'runtime',
            limit_timeline: query.limit_timeline,
            limit_tasks: query.limit_tasks,
            limit_opportunities: query.limit_opportunities,
          },
        },
      })

      const row = Array.isArray(result.data)
        ? (result.data as Array<Record<string, any>>).find(
            (item) => item?.type === 'hat.get_context_pack.result'
          )
        : null
      const pack = row?.context_pack

      if (!pack) {
        return reply.status(500).send({
          error: {
            message: 'Failed to resolve context pack from CoreEngine result',
            code: 'CONTEXT_PACK_MISSING',
            trace_id: result.trace_id,
          },
        })
      }

      return reply.send({
        context_pack: pack,
        trace_id: result.trace_id,
        execution: result.execution,
      })
    }
  )

  fastify.get(
    '/:id/mandate',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['hats'],
        description: 'Get mandate profile and completeness for a hat',
        params: {
          type: 'object',
          properties: {
            id: { type: 'string' },
          },
          required: ['id'],
        },
      },
    },
    async (request, reply) => {
      const { id } = paramsSchema.parse(request.params)
      const tenantId = request.tenantId
      if (!tenantId) {
        return (reply as any).code(401).send({
          error: { message: 'Tenant context required', code: 'UNAUTHORIZED' },
        })
      }
      const result = await hatContextHubService.getMandateProfile(tenantId, id)
      return reply.send({
        mandate_profile: result.profile,
        mandate_completeness: result.completeness,
        autonomy_level: result.autonomy_level,
        provenance: result.provenance,
        rows: result.rows,
      })
    }
  )

  fastify.patch(
    '/:id/mandate',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['hats'],
        description: 'Update mandate profile keys for a hat',
        params: {
          type: 'object',
          properties: {
            id: { type: 'string' },
          },
          required: ['id'],
        },
      },
    },
    async (request, reply) => {
      const { id } = paramsSchema.parse(request.params)
      const tenantId = request.tenantId
      if (!tenantId) {
        return (reply as any).code(401).send({
          error: { message: 'Tenant context required', code: 'UNAUTHORIZED' },
        })
      }
      const body = mandateMetaSchema.parse(request.body)
      const saved = await hatContextHubService.saveMandateProfile({
        tenantId,
        hatId: id,
        source: 'human',
        profile: body,
      })
      if (saved.completeness < 60) {
        request.log.warn({
          msg: 'Hat mandate completeness below autonomous threshold',
          hat_id: id,
          mandate_completeness: saved.completeness,
        })
      }
      return reply.send({
        mandate_profile: saved.profile,
        mandate_completeness: saved.completeness,
        autonomy_level: saved.autonomy_level,
        provenance: saved.provenance,
      })
    }
  )

  fastify.post(
    '/:id/mandate/proposal',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['hats'],
        description: 'Generate mandate proposal from selected sources',
      },
    },
    async (request, reply) => {
      const { id } = paramsSchema.parse(request.params)
      const tenantId = request.tenantId
      const userId = request.user?.id
      if (!tenantId || !userId) {
        return (reply as any).code(401).send({
          error: { message: 'Tenant/user context required', code: 'UNAUTHORIZED' },
        })
      }
      const body = mandateProposalSchema.parse(request.body)
      const proposal = await hatContextHubService.generateMandateProposal({
        tenantId,
        userId,
        hatId: id,
        mode: body.mode,
        generationModel: body.generation_model,
        promptOverride: body.prompt_override ?? null,
        selectedUrls: body.selected_urls,
      })
      return reply.status(201).send(proposal)
    }
  )

  fastify.patch(
    '/:id/mandate/apply',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['hats'],
        description: 'Apply selected mandate proposal sections',
      },
    },
    async (request, reply) => {
      const { id } = paramsSchema.parse(request.params)
      const tenantId = request.tenantId
      if (!tenantId) {
        return (reply as any).code(401).send({
          error: { message: 'Tenant context required', code: 'UNAUTHORIZED' },
        })
      }
      const body = mandateApplySchema.parse(request.body)
      const result = await hatContextHubService.applyMandateProposal({
        tenantId,
        hatId: id,
        proposalId: body.proposal_id,
        selectedSections: body.selected_sections,
      })
      return reply.send(result)
    }
  )

  fastify.get(
    '/:id/mandate/history',
    {
      preHandler: [requireAuth],
    },
    async (request, reply) => {
      const { id } = paramsSchema.parse(request.params)
      const tenantId = request.tenantId
      if (!tenantId) {
        return (reply as any).code(401).send({
          error: { message: 'Tenant context required', code: 'UNAUTHORIZED' },
        })
      }
      const query = mandateHistoryQuerySchema.parse(request.query)
      const rows = await hatContextHubService.getMandateSectionHistory({
        tenantId,
        hatId: id,
        section: query.section,
        limit: query.limit,
      })
      return reply.send({ section: query.section, rows })
    }
  )

  fastify.post(
    '/:id/mandate/revert',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['hats'],
        description: 'Revert mandate section to selected history entry',
      },
    },
    async (request, reply) => {
      const { id } = paramsSchema.parse(request.params)
      const tenantId = request.tenantId
      if (!tenantId) {
        return (reply as any).code(401).send({
          error: { message: 'Tenant context required', code: 'UNAUTHORIZED' },
        })
      }
      const body = mandateRevertSchema.parse(request.body)
      const result = await hatContextHubService.revertMandateSection({
        tenantId,
        hatId: id,
        section: body.section,
        historyId: body.history_id,
      })
      return reply.send({
        mandate_profile: result.profile,
        mandate_completeness: result.completeness,
        autonomy_level: result.autonomy_level,
        provenance: result.provenance,
      })
    }
  )

  // Backward compatibility for previous mandate-meta path
  fastify.get(
    '/:id/mandate-meta',
    {
      preHandler: [requireAuth],
    },
    async (request, reply) => {
      const { id } = paramsSchema.parse(request.params)
      const tenantId = request.tenantId
      if (!tenantId) {
        return (reply as any).code(401).send({
          error: { message: 'Tenant context required', code: 'UNAUTHORIZED' },
        })
      }
      const result = await hatContextHubService.getMandateProfile(tenantId, id)
      return reply.send({
        mandate_profile: result.profile,
        mandate_completeness: result.completeness,
        autonomy_level: result.autonomy_level,
        provenance: result.provenance,
        rows: result.rows,
      })
    }
  )

  fastify.patch(
    '/:id/mandate-meta',
    {
      preHandler: [requireAuth],
    },
    async (request, reply) => {
      const { id } = paramsSchema.parse(request.params)
      const tenantId = request.tenantId
      if (!tenantId) {
        return (reply as any).code(401).send({
          error: { message: 'Tenant context required', code: 'UNAUTHORIZED' },
        })
      }
      const body = mandateMetaSchema.parse(request.body)
      const saved = await hatContextHubService.saveMandateProfile({
        tenantId,
        hatId: id,
        source: 'human',
        profile: body,
      })
      return reply.send({
        mandate_profile: saved.profile,
        mandate_completeness: saved.completeness,
        autonomy_level: saved.autonomy_level,
        provenance: saved.provenance,
      })
    }
  )

  // List scalable links for a hat
  fastify.get(
    '/:id/links',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['hats'],
        description: 'List links for a hat context hub',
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
          required: ['tenant_id'],
        },
      },
    },
    async (request, reply) => {
      const { id } = paramsSchema.parse(request.params)
      const { tenant_id } = hatLinksQuerySchema.parse(request.query)
      const rows = await hatContextHubService.listLinks(tenant_id, id)
      return reply.send(rows)
    }
  )

  // Add scalable link to a hat
  fastify.post(
    '/:id/links',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['hats'],
        description: 'Add a link to a hat context hub',
        params: {
          type: 'object',
          properties: {
            id: { type: 'string' },
          },
          required: ['id'],
        },
      },
    },
    async (request, reply) => {
      const { id } = paramsSchema.parse(request.params)
      const body = addHatLinkSchema.parse(request.body)
      const createdBy = (request as any).user?.id ?? null
      const created = await hatContextHubService.addLink({
        tenantId: body.tenant_id,
        hatId: id,
        entityType: body.entity_type,
        entityId: body.entity_id,
        tag: body.tag,
        createdBy,
      })
      return reply.status(201).send(created)
    }
  )

  // Delete scalable link from a hat
  fastify.delete(
    '/:id/links/:linkId',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['hats'],
        description: 'Delete a link from a hat context hub',
        params: {
          type: 'object',
          properties: {
            id: { type: 'string' },
            linkId: { type: 'string' },
          },
          required: ['id', 'linkId'],
        },
        querystring: {
          type: 'object',
          properties: {
            tenant_id: { type: 'string' },
          },
          required: ['tenant_id'],
        },
      },
    },
    async (request, reply) => {
      const { id, linkId } = request.params as { id: string; linkId: string }
      const { tenant_id } = hatLinksQuerySchema.parse(request.query)
      await hatContextHubService.removeLink(tenant_id, id, linkId)
      return reply.code(204).send()
    }
  )

  // Propose AI enrichment payload for a hat
  fastify.post(
    '/:id/enrich/propose',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['hats'],
        description: 'Generate bounded enrichment proposal for a hat',
        params: {
          type: 'object',
          properties: {
            id: { type: 'string' },
          },
          required: ['id'],
        },
      },
    },
    async (request, reply) => {
      const { id } = paramsSchema.parse(request.params)
      const body = enrichProposeSchema.parse(request.body)
      const createdBy = (request as any).user?.id ?? null
      const proposal = await hatContextHubService.proposeEnrichment({
        tenantId: body.tenant_id,
        hatId: id,
        fields: body.fields,
        createdBy,
      })
      return reply.status(201).send(proposal)
    }
  )

  // Apply previously proposed AI enrichment payload to hat_meta/hats
  fastify.post(
    '/:id/enrich/apply',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['hats'],
        description: 'Apply enrichment proposal to hat data',
        params: {
          type: 'object',
          properties: {
            id: { type: 'string' },
          },
          required: ['id'],
        },
      },
    },
    async (request, reply) => {
      const { id } = paramsSchema.parse(request.params)
      const body = enrichApplySchema.parse(request.body)
      const result = await hatContextHubService.applyEnrichment({
        tenantId: body.tenant_id,
        hatId: id,
        proposalId: body.proposal_id,
        acceptedKeys: body.accepted_keys,
      })
      return reply.send(result)
    }
  )

  // IMPORTANT: More specific routes MUST be registered BEFORE generic :id route

  // Set hat as default
  fastify.post(
    '/:id/set-default',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['hats'],
        description: 'Set a hat as the default for a tenant',
        params: {
          type: 'object',
          properties: {
            id: { type: 'string' },
          },
          required: ['id'],
        },
        body: {
          type: 'object',
          required: ['tenant_id'],
          properties: {
            tenant_id: { type: 'string' },
          },
        },
      },
    },
    async (request, reply) => {
      const { id } = paramsSchema.parse(request.params)
      const { tenant_id } = setDefaultSchema.parse(request.body)

      try {
        await hatService.setDefault(id, tenant_id)
        return reply.status(200).send({ success: true })
      } catch (error: any) {
        if (error.code === 'NOT_FOUND') {
          return (reply as any).code(404).send({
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

  // Get people for a hat
  fastify.get(
    '/:id/contacts',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['hats'],
        description: 'Get all people associated with a hat',
        params: {
          type: 'object',
          properties: {
            id: { type: 'string' },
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
                tenant_id: { type: 'string' },
                first_name: { type: 'string' },
                last_name: { type: 'string' },
              },
            },
          },
        },
      },
    },
    async (request, reply) => {
      const { id } = paramsSchema.parse(request.params)

      try {
        const people = await hatService.getPeopleForHat(id)
        return people
      } catch (error: any) {
        if (error.code === 'NOT_FOUND') {
          return (reply as any).code(404).send({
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

  // Add person to hat
  fastify.post(
    '/:id/contacts',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['hats'],
        description: 'Add a person to a hat',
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
            role_in_context: { type: 'string' },
          },
        },
      },
    },
    async (request, reply) => {
      const { id } = paramsSchema.parse(request.params)
      const data = addContactToHatSchema.parse(request.body)

      try {
        await hatService.addContactToHat(data.contact_id, id, data.role_in_context)
        return reply.status(201).send({ success: true })
      } catch (error: any) {
        if (error.code === 'NOT_FOUND') {
          return (reply as any).code(404).send({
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

  // Remove person from hat
  fastify.delete(
    '/:id/contacts/:personId',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['hats'],
        description: 'Remove a person from a hat',
        params: {
          type: 'object',
          properties: {
            id: { type: 'string' },
            personId: { type: 'string' },
          },
          required: ['id', 'personId'],
        },
      },
    },
    async (request, reply) => {
      const { id, personId } = request.params as { id: string; personId: string }

      try {
        await hatService.removeContactFromHat(personId, id)
        return reply.code(204).send()
      } catch (error: any) {
        if (error.code === 'NOT_FOUND') {
          return (reply as any).code(404).send({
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

  // Get companies for a hat
  fastify.get(
    '/:id/companies',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['hats'],
        description: 'Get all companies associated with a hat',
        params: {
          type: 'object',
          properties: {
            id: { type: 'string' },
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
                tenant_id: { type: 'string' },
                name: { type: 'string' },
                industry: { type: 'string', nullable: true },
                website: { type: 'string', nullable: true },
              },
            },
          },
        },
      },
    },
    async (request, reply) => {
      const { id } = paramsSchema.parse(request.params)

      try {
        const companies = await hatService.getCompaniesForHat(id)
        return companies
      } catch (error: any) {
        if (error.code === 'NOT_FOUND') {
          return (reply as any).code(404).send({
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

  // Add company to hat
  fastify.post(
    '/:id/companies',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['hats'],
        description: 'Add a company to a hat',
        params: {
          type: 'object',
          properties: {
            id: { type: 'string' },
          },
          required: ['id'],
        },
        body: {
          type: 'object',
          required: ['company_id'],
          properties: {
            company_id: { type: 'string' },
          },
        },
      },
    },
    async (request, reply) => {
      const { id } = paramsSchema.parse(request.params)
      const data = addCompanyToHatSchema.parse(request.body)

      try {
        await hatService.addCompanyToHat(data.company_id, id)
        return reply.status(201).send({ success: true })
      } catch (error: any) {
        if (error.code === 'NOT_FOUND') {
          return (reply as any).code(404).send({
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

  // Remove company from hat
  fastify.delete(
    '/:id/companies/:companyId',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['hats'],
        description: 'Remove a company from a hat',
        params: {
          type: 'object',
          properties: {
            id: { type: 'string' },
            companyId: { type: 'string' },
          },
          required: ['id', 'companyId'],
        },
      },
    },
    async (request, reply) => {
      const { id, companyId } = request.params as { id: string; companyId: string }

      try {
        await hatService.removeCompanyFromHat(companyId, id)
        return reply.code(204).send()
      } catch (error: any) {
        if (error.code === 'NOT_FOUND') {
          return (reply as any).code(404).send({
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

  fastify.get(
    '/:id/filter-profile',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['hats'],
        description: 'Get persisted mailbox filter defaults for hat onboarding',
      },
    },
    async (request, reply) => {
      const tenantId = request.tenantId
      const userId = request.user?.id
      if (!tenantId || !userId) {
        return reply.code(401).send({ error: { message: 'Unauthorized' } })
      }
      const { id } = paramsSchema.parse(request.params)
      try {
        const profile = await hatDiscoveryService.getHatFilterProfile({
          tenantId,
          userId,
          hatId: id,
        })
        return reply.send({ hat_id: id, profile })
      } catch (error: any) {
        return reply.code(400).send({
          error: { message: error instanceof Error ? error.message : 'Failed to load profile' },
        })
      }
    }
  )

  fastify.patch(
    '/:id/filter-profile',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['hats'],
        description: 'Update persisted mailbox filter defaults for hat onboarding',
      },
    },
    async (request, reply) => {
      const tenantId = request.tenantId
      const userId = request.user?.id
      if (!tenantId || !userId) {
        return reply.code(401).send({ error: { message: 'Unauthorized' } })
      }
      const { id } = paramsSchema.parse(request.params)
      const patch = filterProfileValueSchema.parse(request.body ?? {})
      try {
        const profile = await hatDiscoveryService.updateHatFilterProfile({
          tenantId,
          userId,
          hatId: id,
          patch,
        })
        return reply.send({ hat_id: id, profile })
      } catch (error: any) {
        return reply.code(400).send({
          error: { message: error instanceof Error ? error.message : 'Failed to update profile' },
        })
      }
    }
  )

  fastify.get(
    '/:id/sent-mail-onboarding-state',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['hats'],
        description: 'Get persisted sent-mail onboarding UI state for hat settings',
      },
    },
    async (request, reply) => {
      const tenantId = request.tenantId
      const userId = request.user?.id
      if (!tenantId || !userId) {
        return reply.code(401).send({ error: { message: 'Unauthorized' } })
      }
      const { id } = paramsSchema.parse(request.params)
      const hat = await hatService.getByIdForTenant(id, tenantId)
      if (!hat) return reply.status(404).send({ error: 'Hat not found' })
      const row = await db
        .selectFrom('user_settings')
        .select(['value', 'updated_at'])
        .where('tenant_id', '=', tenantId)
        .where('user_id', '=', userId)
        .where('key', '=', `hat.${hat.id}.onboarding.sent_mail_state.v1`)
        .executeTakeFirst()
      const parsed = row ? sentMailOnboardingStateSchema.safeParse(row.value) : null
      const latestRun = await db
        .selectFrom('automation_run as run')
        .innerJoin('automation_trigger as trigger', 'trigger.automation_id', 'run.automation_id')
        .select([
          'run.id as run_id',
          'run.automation_id as automation_id',
          'run.status as status',
          'run.started_at as started_at',
          'run.finished_at as finished_at',
          'run.created_at as created_at',
        ])
        .where('run.tenant_id', '=', tenantId)
        .where('run.hat_id', '=', id)
        .where('run.user_id', '=', userId)
        .where('trigger.event_key', '=', HAT_SENT_MAIL_ONBOARDING_V1_TRIGGER)
        .orderBy('run.created_at', 'desc')
        .executeTakeFirst()
      const fallbackLatestRun = latestRun
        ? {
            run_id: latestRun.run_id,
            status: latestRun.status,
            message:
              latestRun.status === 'queued'
                ? `Queued. Run ID: ${latestRun.run_id}`
                : latestRun.status === 'running'
                  ? `Running. Run ID: ${latestRun.run_id}`
                  : latestRun.status === 'success'
                    ? `Completed successfully. Run ID: ${latestRun.run_id}`
                    : latestRun.status === 'partial'
                      ? `Completed with partial results. Run ID: ${latestRun.run_id}`
                      : latestRun.status === 'failed'
                        ? `Failed. Run ID: ${latestRun.run_id}`
                        : latestRun.status === 'blocked'
                          ? `Blocked by policy/input gate. Run ID: ${latestRun.run_id}`
                          : null,
            started_at: latestRun.started_at ? latestRun.started_at.toISOString() : null,
            finished_at: latestRun.finished_at ? latestRun.finished_at.toISOString() : null,
            diagnostics: null,
            automation_id: latestRun.automation_id,
            updated_at: (
              latestRun.finished_at ??
              latestRun.started_at ??
              latestRun.created_at
            ).toISOString(),
          }
        : null
      const state =
        parsed?.success && parsed.data
          ? {
              ...parsed.data,
              latest_run:
                parsed.data.latest_run && parsed.data.latest_run.run_id
                  ? parsed.data.latest_run
                  : fallbackLatestRun,
            }
          : fallbackLatestRun
            ? {
                version: 1 as const,
                settings: {
                  window: '6m' as const,
                  account_scope: 'primary' as const,
                  sender_filter: null,
                  receiver_filter: null,
                  subject_filter: null,
                  content_filter: null,
                  automation_id: fallbackLatestRun.automation_id,
                },
                latest_run: fallbackLatestRun,
              }
            : null
      return reply.send({
        hat_id: id,
        state,
      })
    }
  )

  fastify.patch(
    '/:id/sent-mail-onboarding-state',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['hats'],
        description: 'Persist sent-mail onboarding UI state for hat settings',
      },
    },
    async (request, reply) => {
      const tenantId = request.tenantId
      const userId = request.user?.id
      if (!tenantId || !userId) {
        return reply.code(401).send({ error: { message: 'Unauthorized' } })
      }
      const { id } = paramsSchema.parse(request.params)
      const hat = await hatService.getByIdForTenant(id, tenantId)
      if (!hat) return reply.status(404).send({ error: 'Hat not found' })
      const state = sentMailOnboardingStateSchema.parse(request.body ?? {})
      await saveMailSetting(tenantId, userId, `hat.${hat.id}.onboarding.sent_mail_state.v1`, state)
      return reply.send({ hat_id: id, state })
    }
  )

  fastify.get(
    '/:id/suggestions',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['hats'],
        description: 'List mailbox suggestion candidates mapped to a hat',
      },
    },
    async (request, reply) => {
      const tenantId = request.tenantId
      const userId = request.user?.id
      if (!tenantId || !userId) {
        return reply.code(401).send({ error: { message: 'Unauthorized' } })
      }
      const { id } = paramsSchema.parse(request.params)
      const query = hatSuggestionsQuerySchema.parse(request.query ?? {})
      const items = await hatDiscoveryService.listSuggestionsForHat({
        tenantId,
        userId,
        hatId: id,
        status: query.status ?? null,
        limit: query.limit ?? 20,
      })
      return reply.send({ items })
    }
  )

  // Create hat
  fastify.post(
    '/',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['hats'],
        description: 'Create a new hat',
        // Note: Validation is handled by Zod schema in the handler
        body: {
          type: 'object',
          properties: {
            tenant_id: { type: 'string' },
            name: { type: 'string' },
            description: { type: 'string', nullable: true },
            links: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  label: { type: 'string' },
                  url: { type: 'string' },
                },
              },
            },
            icon: { type: 'string' },
            color: { type: 'string' },
            sort_order: { type: 'integer' },
            prompt_fragment: { type: 'string' },
            is_default: { type: 'boolean' },
          },
        },
      },
    },
    async (request, reply) => {
      const parsed = createHatSchema.safeParse(request.body)
      if (!parsed.success) {
        return (reply as any).code(400).send({
          error: {
            message: 'Invalid request data',
            code: 'VALIDATION_ERROR',
            details: parsed.error.issues,
          },
        })
      }
      const data = parsed.data
      try {
        const hat = await hatService.create(data)
        try {
          const userId = request.user?.id
          if (userId) {
            const supabase = getSupabaseServiceClient()
            const [{ data: userProfile }, { data: userPrefs }] = await Promise.all([
              supabase.from('user_profiles').select('*').eq('user_id', userId).single(),
              supabase.from('user_preferences').select('*').eq('user_id', userId).single(),
            ])

            const additional = (userPrefs?.additional_preferences || {}) as Record<string, any>
            const personal = (additional.profile || {}) as Record<string, any>
            const identity = {
              user_first_name: userProfile?.first_name || null,
              user_last_name: userProfile?.last_name || null,
              title_before:
                typeof userProfile?.title_before === 'string'
                  ? userProfile.title_before
                  : typeof personal.title_before === 'string'
                    ? personal.title_before
                    : null,
              title_after:
                typeof userProfile?.title_after === 'string'
                  ? userProfile.title_after
                  : typeof personal.title_after === 'string'
                    ? personal.title_after
                    : null,
              gender: mapProfileGenderToHatGender(userProfile?.gender || null),
              birthday:
                typeof userProfile?.birthday === 'string'
                  ? userProfile.birthday
                  : typeof personal.birthday === 'string'
                    ? personal.birthday
                    : null,
              person_linkedin:
                typeof userProfile?.linkedin_profile_url === 'string'
                  ? userProfile.linkedin_profile_url
                  : typeof personal.linkedin_profile_url === 'string'
                    ? personal.linkedin_profile_url
                    : null,
              person_links: Array.isArray(userProfile?.other_personal_links)
                ? (userProfile.other_personal_links as unknown[])
                    .map((url) => (typeof url === 'string' ? url.trim() : ''))
                    .filter((url) => url.length > 0)
                    .slice(0, 20)
                    .map((url) => ({ label: 'Link', url }))
                : Array.isArray(personal.other_links)
                  ? personal.other_links
                      .map((url) => (typeof url === 'string' ? url.trim() : ''))
                      .filter((url) => url.length > 0)
                      .slice(0, 20)
                      .map((url) => ({ label: 'Link', url }))
                  : [],
              person_sources: [],
              company: {
                company_id: null,
                legal_name: hat.name,
                brand_name: null,
                website: null,
                industry: null,
                linkedin: null,
                links: [],
                sources: [],
              },
              role: {
                title: hat.name,
              },
            }
            await hatContextHubService.saveMandateProfile({
              tenantId: data.tenant_id,
              hatId: hat.id,
              source: 'human',
              profile: { identity },
            })
          }
        } catch (prefillError) {
          request.log.warn(
            { err: prefillError },
            'Failed to prefill hat identity from user profile'
          )
        }
        return reply.status(201).send(normalizeHatResponse(hat))
      } catch (error: any) {
        if (String(error?.message || '').includes('invalid input syntax for type json')) {
          return (reply as any).code(400).send({
            error: {
              message: 'Invalid links JSON payload',
              code: 'INVALID_LINKS_JSON',
            },
          })
        }
        throw error
      }
    }
  )

  fastify.get(
    '/:id/mail-preferences',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['hats'],
        description: 'Get hat-level mail account preference and available mail accounts',
      },
    },
    async (request, reply) => {
      const { id } = paramsSchema.parse(request.params)
      const tenantId = request.tenantId
      const userId = request.user?.id
      if (!tenantId || !userId) {
        return reply.status(401).send({ error: 'Unauthorized' })
      }

      const hat = await hatService.getByIdForTenant(id, tenantId)
      if (!hat) {
        return reply.status(404).send({ error: 'Hat not found' })
      }

      const [googleStatus, microsoftStatus, imapStatus, latestPreference] = await Promise.all([
        integrationAccountService.getProviderStatus(tenantId, userId, 'google'),
        integrationAccountService.getProviderStatus(tenantId, userId, 'microsoft'),
        integrationAccountService.getProviderStatus(tenantId, userId, 'imap'),
        db
          .selectFrom('user_settings')
          .select(['value', 'updated_at'])
          .where('tenant_id', '=', tenantId)
          .where('user_id', '=', userId)
          .where('key', '=', `hat.${hat.id}.mail.preferences.v1`)
          .executeTakeFirst(),
      ])

      const pref = asRecord(latestPreference?.value)
      const preferredAccountId =
        typeof pref.preferred_integration_account_id === 'string'
          ? pref.preferred_integration_account_id
          : null
      const preferProviderPrimary =
        typeof pref.prefer_provider_primary === 'boolean' ? pref.prefer_provider_primary : true

      const providers = [
        { provider: 'google' as const, status: googleStatus },
        { provider: 'microsoft' as const, status: microsoftStatus },
        { provider: 'imap' as const, status: imapStatus },
      ]

      const availableAccounts = providers.flatMap(({ provider, status }) =>
        status.accounts
          .filter(isMailEnabled)
          .map((account) => ({
            id: account.id,
            provider,
            label: account.account_label,
            email: account.account_email,
            status: account.status,
            is_primary: account.is_primary,
            is_provider_primary: account.id === status.primary_account_id,
          }))
      )

      return reply.send({
        preference: {
          prefer_provider_primary: preferProviderPrimary,
          preferred_integration_account_id: preferredAccountId,
          updated_at: latestPreference?.updated_at?.toISOString?.() || null,
        },
        effective_account_id: preferProviderPrimary
          ? null
          : availableAccounts.find((account) => account.id === preferredAccountId)?.id || null,
        available_accounts: availableAccounts,
        provider_primaries: providers
          .map(({ provider, status }) => ({
            provider,
            primary_account_id: status.primary_account_id || null,
            primary_account_email: status.primary_account_email || null,
          }))
          .filter((row) => row.primary_account_id || row.primary_account_email),
      })
    }
  )

  fastify.patch(
    '/:id/mail-preferences',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['hats'],
        description: 'Update hat-level preferred mail account',
      },
    },
    async (request, reply) => {
      const { id } = paramsSchema.parse(request.params)
      const body = hatMailPreferencesSchema.parse(request.body || {})
      const tenantId = request.tenantId
      const userId = request.user?.id
      if (!tenantId || !userId) {
        return reply.status(401).send({ error: 'Unauthorized' })
      }

      const hat = await hatService.getByIdForTenant(id, tenantId)
      if (!hat) {
        return reply.status(404).send({ error: 'Hat not found' })
      }

      const providers = await Promise.all([
        integrationAccountService.getProviderStatus(tenantId, userId, 'google'),
        integrationAccountService.getProviderStatus(tenantId, userId, 'microsoft'),
        integrationAccountService.getProviderStatus(tenantId, userId, 'imap'),
      ])

      const availableAccounts = providers.flatMap((status) =>
        status.accounts.filter(isMailEnabled)
      )

      const preferProviderPrimary = body.prefer_provider_primary ?? true
      const preferredAccountId = preferProviderPrimary
        ? null
        : body.preferred_integration_account_id || null

      if (!preferProviderPrimary && !preferredAccountId) {
        return reply.status(400).send({
          error: 'Select a preferred mail account or enable provider primary fallback',
        })
      }

      if (
        preferredAccountId &&
        !availableAccounts.some(
          (account) => account.id === preferredAccountId && account.status === 'active'
        )
      ) {
        return reply.status(400).send({
          error: 'Preferred mail account must be an active mail-enabled account for this tenant',
        })
      }

      const value = {
        prefer_provider_primary: preferProviderPrimary,
        preferred_integration_account_id: preferredAccountId,
        updated_at: new Date().toISOString(),
      }

      await saveMailSetting(tenantId, userId, `hat.${hat.id}.mail.preferences.v1`, value)

      return reply.send({
        success: true,
        preference: value,
      })
    }
  )

  // Get hat by ID (must be AFTER more specific routes)
  fastify.get(
    '/:id',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['hats'],
        description: 'Get hat by ID',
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
              description: { type: 'string', nullable: true },
              links: {
                type: 'array',
                items: {
                  type: 'object',
                  properties: {
                    label: { type: 'string' },
                    url: { type: 'string' },
                  },
                },
              },
              icon: { type: 'string' },
              color: { type: 'string' },
              sort_order: { type: 'integer' },
              prompt_fragment: { type: 'string', nullable: true },
              is_default: { type: 'boolean' },
              mandate_completeness: { type: 'integer' },
              autonomy_level: { type: 'string', enum: ['manual', 'supervised', 'semi', 'auto'] },
              onboarding_memory: { type: 'object', nullable: true, additionalProperties: true },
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
          401: {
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
      const tenantId = request.tenantId
      if (!tenantId) {
        return reply.code(401).send({
          error: {
            message: 'Unauthorized',
            code: 'UNAUTHORIZED',
          },
        })
      }
      const hat = await hatService.getByIdForTenant(id, tenantId)

      if (!hat) {
        return reply.code(404).send({
          error: {
            message: 'Hat not found',
            code: 'NOT_FOUND',
          },
        })
      }

      const mandate = await hatContextHubService.getMandateProfile(tenantId, id)
      const onboardingMemory = await db
        .selectFrom('hat_meta')
        .select(['value_json'])
        .where('tenant_id', '=', tenantId)
        .where('hat_id', '=', id)
        .where('key', '=', 'onboarding.memory.v1')
        .orderBy('created_at', 'desc')
        .executeTakeFirst()
      return {
        ...normalizeHatResponse(hat),
        mandate_completeness: mandate.completeness,
        autonomy_level: mandate.autonomy_level,
        onboarding_memory: onboardingMemory && request.user?.id
          ? {
              ...asRecord(onboardingMemory.value_json),
              effective_filter_profile: await hatDiscoveryService.getHatFilterProfile({
                tenantId, userId: request.user.id, hatId: id,
              }),
            }
          : null,
      }
    }
  )

  // Update hat
  fastify.patch(
    '/:id',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['hats'],
        description: 'Update hat',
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
            name: { type: 'string', minLength: 1, maxLength: 100 },
            description: { type: 'string', nullable: true },
            links: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  label: { type: 'string' },
                  url: { type: 'string' },
                },
              },
            },
            icon: { type: 'string' },
            color: { type: 'string' },
            sort_order: { type: 'integer', minimum: 0 },
            prompt_fragment: { type: 'string' },
            is_default: { type: 'boolean' },
          },
        },
        response: {
          200: {
            type: 'object',
            properties: {
              id: { type: 'string' },
              tenant_id: { type: 'string' },
              name: { type: 'string' },
              description: { type: 'string', nullable: true },
              links: {
                type: 'array',
                items: {
                  type: 'object',
                  properties: {
                    label: { type: 'string' },
                    url: { type: 'string' },
                  },
                },
              },
              icon: { type: 'string' },
              color: { type: 'string' },
              sort_order: { type: 'integer' },
              prompt_fragment: { type: 'string', nullable: true },
              is_default: { type: 'boolean' },
              mandate_completeness: { type: 'integer' },
              autonomy_level: { type: 'string', enum: ['manual', 'supervised', 'semi', 'auto'] },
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
        },
      },
    },
    async (request, reply) => {
      const { id } = paramsSchema.parse(request.params)
      if ((request.body as any)?.tenant_id !== undefined) {
        return (reply as any).code(400).send({
          error: {
            message: 'tenant_id must not be provided for hat updates',
            code: 'TENANT_ID_FORBIDDEN',
          },
        })
      }
      const parsed = updateHatSchema.safeParse(request.body)
      if (!parsed.success) {
        return (reply as any).code(400).send({
          error: {
            message: 'Invalid request data',
            code: 'VALIDATION_ERROR',
            details: parsed.error.issues,
          },
        })
      }
      const data = parsed.data

      try {
        const hat = await hatService.update(id, data)
        const mandate = await hatContextHubService.getMandateProfile(hat.tenant_id, id)
        if (mandate.completeness < 60) {
          request.log.warn({
            msg: 'Hat mandate completeness below autonomous threshold',
            hat_id: id,
            mandate_completeness: mandate.completeness,
          })
        }
        return {
          ...normalizeHatResponse(hat),
          mandate_completeness: mandate.completeness,
          autonomy_level: mandate.autonomy_level,
        }
      } catch (error: any) {
        if (String(error?.message || '').includes('invalid input syntax for type json')) {
          return (reply as any).code(400).send({
            error: {
              message: 'Invalid links JSON payload',
              code: 'INVALID_LINKS_JSON',
            },
          })
        }
        if (error.code === 'NOT_FOUND') {
          return (reply as any).code(404).send({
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

  // Delete hat
  fastify.delete(
    '/:id',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['hats'],
        description: 'Delete hat',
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
            description: 'Hat deleted successfully',
          },
          400: {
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
      const tenantId = request.tenantId || request.user?.tenant_id || null

      if (!tenantId) {
        return (reply as any).code(400).send({
          error: {
            message: 'tenant_id is required',
            code: 'TENANT_ID_REQUIRED',
          },
        })
      }

      try {
        await hatService.deleteForTenant(id, tenantId)
        return reply.code(204).send()
      } catch (error: any) {
        if (error.code === 'VALIDATION_ERROR') {
          return (reply as any).code(400).send({
            error: {
              message: error.message,
              code: error.code,
            },
          })
        }
        if (error.code === 'NOT_FOUND') {
          return (reply as any).code(404).send({
            error: {
              message: error.message,
              code: error.code,
            },
          })
        }
        if (error.statusCode && error.statusCode >= 400 && error.statusCode < 500) {
          return (reply as any).code(error.statusCode).send({
            error: {
              message: error.message || 'Failed to delete hat',
              code: error.code || 'HAT_DELETE_FAILED',
            },
          })
        }
        throw error
      }
    }
  )
}
