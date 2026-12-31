import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { z } from 'zod'
import { getDatabase } from '../config/database'
import { env } from '../config/env'
import { runPreparedWorkbenchRead } from '../services/prepared-metadata/PreparedObjectWorkbenchRequest'
import { requireAdminHook, requireAuth } from '../middleware/auth'
import {
  requireWorkspaceAiRuntimeManage,
  requireWorkspacePromptEvaluate,
  requireWorkspacePromptManage,
  requireWorkspacePromptPublish,
  requireWorkspacePromptRead,
} from '../middleware/settingsCapabilities'
import {
  isExpectedPreparedObjectSkipReason,
  PreparedObjectBackfillService,
  PreparedMetadataPromptRuntimeService,
  PreparedObjectMetadataService,
  PreparedObjectReadService,
  ObjectContextPackService,
  ObjectPromptRunService,
  resolvePreparedObjectMailboxAccess,
  PREPARED_METADATA_AGENTIC_RUNTIME_KEY,
  PREPARED_METADATA_LIGHT_GATE_RUNTIME_KEY,
  type PreparedObjectMailboxAccess,
} from '../services/prepared-metadata'
import {
  PROMPT_BACKFILL_OBJECT_FAMILY_KEYS,
  objectPromptBackfillPolicyService,
} from '../services/prepared-metadata/ObjectPromptBackfillPolicyService'
import { MemoryFirewallService } from '../services/memory/MemoryFirewallService'

function requireTenantId(request: FastifyRequest, reply: FastifyReply): string | null {
  const tenantId = request.tenantId || request.user?.tenant_id
  if (!tenantId) {
    reply.status(401).send({ error: { code: 'AUTH_REQUIRED', message: 'Tenant scope missing' } })
    return null
  }
  return tenantId
}

/**
 * The requesting user's mailbox access for a model/UI-facing prepared-object read. `request.user.id`
 * is the Supabase auth subject (see AuthUser in ../middleware/auth), the same id
 * `integration_account.user_id` is keyed on. A missing or malformed id resolves to no access,
 * which is fail-closed: no email-derived object is read.
 */
async function resolveRequestMailboxAccess(
  request: FastifyRequest,
  tenantId: string
): Promise<PreparedObjectMailboxAccess> {
  return resolvePreparedObjectMailboxAccess(getDatabase(), { use: 'reading',
    tenantId,
    userId: request.user?.id,
  })
}

function readLimit(query: Record<string, unknown>, fallback = 20): number {
  const raw = Number(query.limit ?? fallback)
  return Number.isFinite(raw) ? Math.min(Math.max(Math.trunc(raw), 1), 100) : fallback
}

function readProjectionKey(query: Record<string, unknown>): string {
  return typeof query.projection_key === 'string' && query.projection_key.trim()
    ? query.projection_key.trim()
    : typeof query.projectionKey === 'string' && query.projectionKey.trim()
      ? query.projectionKey.trim()
      : 'agent_context_v1'
}

function readOptionalBoolean(value: unknown): boolean | null {
  if (value === true || value === 'true') return true
  if (value === false || value === 'false') return false
  return null
}

const preparedMetadataRuntimeKeySchema = z.enum([
  'prepared_metadata.light_gate',
  'prepared_metadata.agentic_enrichment',
])

const jsonObjectSchema = z.record(z.string(), z.unknown())

const promptDraftBodySchema = z.object({
  runtime_key: preparedMetadataRuntimeKeySchema,
  prompt_key: z.string().trim().min(1).max(120).optional(),
  system_prompt_template: z.string().trim().min(1).optional(),
  user_prompt_template: z.string().trim().min(1).optional(),
  output_schema_version: z.string().trim().min(1).max(120).optional(),
  model_profile: jsonObjectSchema.optional(),
  tool_scope_key: z.string().trim().min(1).max(160).optional(),
  notes: z.string().nullable().optional(),
})

const promptFixtureBodySchema = z.object({
  runtime_key: preparedMetadataRuntimeKeySchema,
  recipe_key: z.string().trim().min(1).max(160),
  object_type: z.string().trim().min(1).max(80),
  name: z.string().trim().min(1).max(160).optional(),
  input_snapshot: jsonObjectSchema.optional(),
  expected_assertions: jsonObjectSchema.optional(),
})

const promptEvalBodySchema = z.object({
  prompt_revision_id: z.string().uuid(),
  fixture_id: z.string().uuid(),
  eval_mode: z.enum(['dry_fixture', 'real_fixture_llm']).optional().default('dry_fixture'),
  approval: z.string().trim().optional(),
  model_profile: jsonObjectSchema.optional(),
})

const promptEvalBatchBodySchema = z.object({
  prompt_revision_id: z.string().uuid(),
  eval_mode: z.enum(['dry_fixture', 'real_fixture_llm']).optional().default('dry_fixture'),
  approval: z.string().trim().optional(),
  max_fixtures: z.number().int().min(1).max(50).optional(),
})

const promptBackfillDryRunBodySchema = z.object({
  sample_limit_per_family: z.number().int().min(1).max(50).optional(),
  user_scoped: z.boolean().optional().default(false),
})

const promptCanaryStartBodySchema = z.object({
  runtime_key: preparedMetadataRuntimeKeySchema,
  approval: z.string().trim().optional(),
  dry_run_plan_hash: z.string().trim().nullable().optional(),
  object_type: z.enum(PROMPT_BACKFILL_OBJECT_FAMILY_KEYS).nullable().optional(),
  sample_limit: z.number().int().min(1).max(10).optional(),
  execute_model: z.boolean().optional().default(true),
})

const relationCandidateReviewBodySchema = z.object({
  reason: z.string().trim().max(1000).optional(),
  resolved_target_object_ref_id: z.string().uuid().optional(),
})

const memoryCandidateReviewBodySchema = z.object({
  action: z.enum(['accept', 'reject']),
  reason: z.string().trim().max(1000).optional(),
  explicit_sensitive_confirmation: z.boolean().optional().default(false),
})

function expectedSkipExplanation(reason: string | null): string {
  if (reason === 'PREPARED_OBJECTS_AGENTIC_ENABLED=false') {
    return 'Prompt 2 jobs are expected to be skipped while Prompt 2 live enrichment is disabled.'
  }
  if (reason === 'PREPARED_OBJECTS_LIGHT_LLM_ENABLED=false') {
    return 'Prompt 1 jobs are skipped because the Prompt 1 queue flag is disabled.'
  }
  if (reason === 'agentic_not_implemented_v1') {
    return 'Prompt 2 full enrichment is still implementation-pending and does not run live.'
  }
  if (reason === 'light_llm_not_implemented_v1') {
    return 'Prompt 1 live job execution is still implementation-pending and does not run live.'
  }
  return 'Skipped jobs with this reason need review.'
}

function compactPromptRevision(revision: any) {
  if (!revision) return null
  return {
    id: revision.id,
    runtime_key: revision.runtime_key,
    prompt_key: revision.prompt_key,
    version: revision.version,
    status: revision.status,
    prompt_hash: revision.prompt_hash,
    activated_at: revision.activated_at ?? null,
    updated_at: revision.updated_at ?? null,
  }
}

function buildRuntimeSummary(input: {
  summary: {
    failed_jobs: number
    stale_metadata: number
    stale_refs: number
  }
  revisions: any[]
  jobGroups: Array<{
    status: string
    skip_reason: string | null
    count: number
    expected: boolean
  }>
  missingToolCount: number
}) {
  const prompt1 = input.revisions.find(
    (revision) =>
      revision.runtime_key === PREPARED_METADATA_LIGHT_GATE_RUNTIME_KEY &&
      revision.status === 'active'
  )
  const prompt2 = input.revisions.find(
    (revision) =>
      revision.runtime_key === PREPARED_METADATA_AGENTIC_RUNTIME_KEY && revision.status === 'active'
  )
  const skippedGroups = input.jobGroups.filter((group) => group.status === 'skipped')
  const expectedSkippedJobsByReason = skippedGroups
    .filter((group) => group.expected)
    .reduce<
      Array<{
        reason: string
        count: number
        explanation: string
      }>
    >((acc, group) => {
      const reason = group.skip_reason ?? 'unknown'
      const existing = acc.find((item) => item.reason === reason)
      if (existing) {
        existing.count += group.count
      } else {
        acc.push({
          reason,
          count: group.count,
          explanation: expectedSkipExplanation(group.skip_reason),
        })
      }
      return acc
    }, [])
  const unexpectedSkippedJobs = skippedGroups
    .filter((group) => !isExpectedPreparedObjectSkipReason(group.skip_reason))
    .reduce((sum, group) => sum + group.count, 0)

  return {
    deterministic_metadata_enabled:
      env.PREPARED_OBJECTS_ENABLED && env.PREPARED_OBJECTS_DETERMINISTIC_ENABLED,
    object_enrichment_lane_enabled: env.HEARTBEAT_OBJECT_ENRICH_ENABLED,
    prompt_1_live_enabled: false,
    prompt_1_queue_flag_enabled: env.PREPARED_OBJECTS_LIGHT_LLM_ENABLED,
    prompt_2_live_enabled: false,
    prompt_2_queue_flag_enabled: env.PREPARED_OBJECTS_AGENTIC_ENABLED,
    active_prompt_1_revision: compactPromptRevision(prompt1),
    active_prompt_2_revision: compactPromptRevision(prompt2),
    expected_skipped_jobs_by_reason: expectedSkippedJobsByReason,
    unexpected_issue_counts: {
      failed_jobs: input.summary.failed_jobs,
      stale_metadata: input.summary.stale_metadata + input.summary.stale_refs,
      missing_tool_mappings: input.missingToolCount,
      unexpected_skipped_jobs: unexpectedSkippedJobs,
    },
    explanations: {
      prepared_metadata:
        'Object AI prepares metadata so SARA can answer faster and safer without reading raw source first.',
      deterministic_metadata: env.PREPARED_OBJECTS_DETERMINISTIC_ENABLED
        ? 'Deterministic metadata is active.'
        : 'Deterministic metadata is disabled by feature flag.',
      prompt_1:
        'Prompt 1 is a metadata-only gate. Drafts, activation, and fixture evals exist, but live object-enrichment execution is not enabled.',
      prompt_2: env.PREPARED_OBJECTS_AGENTIC_ENABLED
        ? 'Prompt 2 queueing is enabled, but live Prompt 2 execution is still implementation-pending.'
        : 'Prompt 2 is full enrichment and is currently disabled.',
      prompt_activation:
        'Activating a prompt marks the selected draft as the active revision for that runtime. It does not enable live Prompt 1 or Prompt 2 execution.',
      skipped_prompt_2:
        'Skipped Prompt 2 jobs are expected while Prompt 2 live enrichment is disabled.',
    },
  }
}

export async function preparedObjectsRoutes(fastify: FastifyInstance) {
  fastify.get(
    '/api/prepared-objects/:objectRefId',
    {
      preHandler: [requireAuth],
    },
    async (request, reply) => {
      const tenantId = requireTenantId(request, reply)
      if (!tenantId) return

      const params = request.params as { objectRefId: string }
      const query = request.query as Record<string, unknown>
      const mailboxAccess = await resolveRequestMailboxAccess(request, tenantId)
      const service = new PreparedObjectReadService(getDatabase())
      const object = await service.lookupOne(
        tenantId,
        { objectRefId: params.objectRefId },
        {
          projectionKey: readProjectionKey(query),
          includeQuestions: query.include_questions === 'true' || query.includeQuestions === 'true',
          includeItems: query.include_items === 'true' || query.includeItems === 'true',
          includeEvidence: query.include_evidence === 'true' || query.includeEvidence === 'true',
          limit: readLimit(query),
          mailboxAccess,
        }
      )

      if (!object) {
        return reply.status(404).send({
          error: { code: 'NOT_FOUND', message: 'Prepared object not found' },
        })
      }

      return reply.send({ status: 'ok', prepared_object: object })
    }
  )

  fastify.get(
    '/api/prepared-objects/:objectRefId/status',
    {
      preHandler: [requireAuth],
    },
    async (request, reply) => {
      const tenantId = requireTenantId(request, reply)
      if (!tenantId) return

      const params = request.params as { objectRefId: string }
      const mailboxAccess = await resolveRequestMailboxAccess(request, tenantId)
      const service = new PreparedObjectReadService(getDatabase())
      const status = await service.getStatus(
        tenantId,
        { objectRefId: params.objectRefId },
        mailboxAccess
      )

      if (!status) {
        return reply.status(404).send({
          error: { code: 'NOT_FOUND', message: 'Prepared object not found' },
        })
      }

      return reply.send({ status: 'ok', prepared_object: status })
    }
  )

  fastify.get(
    '/api/prepared-objects/:objectRefId/projection',
    {
      preHandler: [requireAuth],
    },
    async (request, reply) => {
      const tenantId = requireTenantId(request, reply)
      if (!tenantId) return

      const params = request.params as { objectRefId: string }
      const query = request.query as Record<string, unknown>
      const mailboxAccess = await resolveRequestMailboxAccess(request, tenantId)
      const service = new PreparedObjectReadService(getDatabase())
      const projection = await service.getProjection(
        tenantId,
        { objectRefId: params.objectRefId },
        readProjectionKey(query),
        mailboxAccess
      )

      if (!projection) {
        return reply.status(404).send({
          error: { code: 'NOT_FOUND', message: 'Prepared object not found' },
        })
      }

      return reply.send({ status: 'ok', prepared_object: projection })
    }
  )

  fastify.get(
    '/api/prepared-objects/:objectRefId/context-pack',
    {
      preHandler: [requireAuth],
    },
    async (request, reply) => {
      const tenantId = requireTenantId(request, reply)
      if (!tenantId) return

      const params = request.params as { objectRefId: string }
      const query = request.query as Record<string, unknown>
      const mailboxAccess = await resolveRequestMailboxAccess(request, tenantId)
      const service = new ObjectContextPackService(getDatabase())
      const pack = await service.getContextPack(tenantId, {
        objectRefId: params.objectRefId,
        recipeKey: typeof query.recipe_key === 'string' ? query.recipe_key : undefined,
        runtime:
          query.runtime === 'chat' ||
          query.runtime === 'task' ||
          query.runtime === 'prompt_1' ||
          query.runtime === 'prompt_2' ||
          query.runtime === 'ui' ||
          query.runtime === 'search'
            ? query.runtime
            : 'chat',
        includeSourceText:
          query.include_source_text === 'true' || query.includeSourceText === 'true',
        limit: readLimit(query, 20),
        mailboxAccess,
      })

      if (!pack) {
        return reply.status(404).send({
          error: { code: 'NOT_FOUND', message: 'Prepared object not found' },
        })
      }

      return reply.send({ status: 'ok', context_pack: pack })
    }
  )

  fastify.get(
    '/api/prepared-objects/:objectRefId/relationship-graph',
    {
      preHandler: [requireAuth],
    },
    async (request, reply) => {
      const tenantId = requireTenantId(request, reply)
      if (!tenantId) return

      const params = request.params as { objectRefId: string }
      const query = request.query as Record<string, unknown>
      const mailboxAccess = await resolveRequestMailboxAccess(request, tenantId)
      const service = new ObjectContextPackService(getDatabase())
      const graph = await service.getRelationshipGraph(
        tenantId,
        { objectRefId: params.objectRefId },
        readLimit(query, 50),
        mailboxAccess
      )

      if (!graph) {
        return reply.status(404).send({
          error: { code: 'NOT_FOUND', message: 'Prepared object not found' },
        })
      }

      return reply.send(graph)
    }
  )

  fastify.post(
    '/api/prepared-objects/relation-candidates/:candidateId/accept',
    {
      preHandler: [requireAdminHook],
    },
    async (request, reply) => {
      const tenantId = requireTenantId(request, reply)
      if (!tenantId) return

      const params = request.params as { candidateId: string }
      const body = relationCandidateReviewBodySchema.parse(request.body || {})
      const service = new ObjectContextPackService(getDatabase())
      const result = await service.acceptRelationCandidate(
        tenantId,
        params.candidateId,
        request.user?.id ?? null,
        body.resolved_target_object_ref_id
      )

      if (!result) {
        return reply.status(404).send({
          error: { code: 'NOT_FOUND', message: 'Relation candidate not found' },
        })
      }

      return reply.send(result)
    }
  )

  fastify.get(
    '/api/prepared-objects/memory-firewall/review-queue',
    { preHandler: [requireAdminHook] },
    async (request, reply) => {
      const tenantId = requireTenantId(request, reply)
      if (!tenantId) return
      const query = request.query as { kind?: 'relation' | 'memory'; limit?: string | number }
      return reply.send(
        await new MemoryFirewallService(getDatabase()).listReviewQueue({
          tenantId,
          kind: query.kind,
          limit: Number(query.limit || 50),
        })
      )
    }
  )

  fastify.post(
    '/api/prepared-objects/memory-candidates/:candidateId/review',
    { preHandler: [requireAdminHook] },
    async (request, reply) => {
      const tenantId = requireTenantId(request, reply)
      if (!tenantId) return
      if (!request.user?.id) {
        return reply
          .status(401)
          .send({ error: { code: 'AUTH_REQUIRED', message: 'User identity missing' } })
      }
      const params = request.params as { candidateId: string }
      const body = memoryCandidateReviewBodySchema.parse(request.body || {})
      const result = await new MemoryFirewallService(getDatabase()).reviewMemoryCandidate({
        tenantId,
        candidateId: params.candidateId,
        actorUserId: request.user.id,
        action: body.action,
        reason: body.reason,
        explicitSensitiveConfirmation: body.explicit_sensitive_confirmation,
      })
      if (!result) {
        return reply
          .status(404)
          .send({ error: { code: 'NOT_FOUND', message: 'Memory candidate not found' } })
      }
      return reply.send(result)
    }
  )

  fastify.post(
    '/api/prepared-objects/relation-candidates/:candidateId/reject',
    {
      preHandler: [requireAdminHook],
    },
    async (request, reply) => {
      const tenantId = requireTenantId(request, reply)
      if (!tenantId) return

      const params = request.params as { candidateId: string }
      const body = relationCandidateReviewBodySchema.parse(request.body || {})
      const service = new ObjectContextPackService(getDatabase())
      const result = await service.rejectRelationCandidate(tenantId, params.candidateId, {
        reviewedBy: request.user?.id ?? null,
        reason: body.reason ?? null,
      })

      if (!result) {
        return reply.status(404).send({
          error: { code: 'NOT_FOUND', message: 'Relation candidate not found' },
        })
      }

      return reply.send(result)
    }
  )

  fastify.get(
    '/api/prepared-objects/:objectRefId/questions',
    {
      preHandler: [requireAuth],
    },
    async (request, reply) => {
      const tenantId = requireTenantId(request, reply)
      if (!tenantId) return

      const params = request.params as { objectRefId: string }
      const query = request.query as Record<string, unknown>
      const mailboxAccess = await resolveRequestMailboxAccess(request, tenantId)
      const service = new PreparedObjectReadService(getDatabase())
      const owner = await service.getStatus(
        tenantId,
        { objectRefId: params.objectRefId },
        mailboxAccess
      )
      if (!owner) {
        return reply.status(404).send({
          error: { code: 'NOT_FOUND', message: 'Prepared object not found' },
        })
      }

      return reply.send({
        status: 'ok',
        object_ref: owner.object_ref,
        questions: await service.listQuestions(tenantId, params.objectRefId, readLimit(query)),
      })
    }
  )

  fastify.get(
    '/api/prepared-objects/:objectRefId/items',
    {
      preHandler: [requireAuth],
    },
    async (request, reply) => {
      const tenantId = requireTenantId(request, reply)
      if (!tenantId) return

      const params = request.params as { objectRefId: string }
      const query = request.query as Record<string, unknown>
      const mailboxAccess = await resolveRequestMailboxAccess(request, tenantId)
      const service = new PreparedObjectReadService(getDatabase())
      const owner = await service.getStatus(
        tenantId,
        { objectRefId: params.objectRefId },
        mailboxAccess
      )
      if (!owner) {
        return reply.status(404).send({
          error: { code: 'NOT_FOUND', message: 'Prepared object not found' },
        })
      }

      return reply.send({
        status: 'ok',
        object_ref: owner.object_ref,
        items: await service.listItems(tenantId, params.objectRefId, readLimit(query)),
      })
    }
  )

  fastify.get(
    '/api/prepared-objects/:objectRefId/evidence',
    {
      preHandler: [requireAuth],
    },
    async (request, reply) => {
      const tenantId = requireTenantId(request, reply)
      if (!tenantId) return

      const params = request.params as { objectRefId: string }
      const query = request.query as Record<string, unknown>
      const mailboxAccess = await resolveRequestMailboxAccess(request, tenantId)
      const service = new PreparedObjectReadService(getDatabase())
      const owner = await service.getStatus(
        tenantId,
        { objectRefId: params.objectRefId },
        mailboxAccess
      )
      if (!owner) {
        return reply.status(404).send({
          error: { code: 'NOT_FOUND', message: 'Prepared object not found' },
        })
      }

      return reply.send({
        status: 'ok',
        object_ref: owner.object_ref,
        evidence: await service.listEvidence(tenantId, params.objectRefId, readLimit(query)),
      })
    }
  )

  fastify.post(
    '/api/prepared-objects/backfill',
    {
      preHandler: [requireAuth, requireWorkspaceAiRuntimeManage],
    },
    async (request, reply) => {
      const authTenantId = requireTenantId(request, reply)
      if (!authTenantId) {
        return
      }

      const body = (request.body || {}) as Record<string, unknown>
      const requestedTenantId =
        typeof body.tenantId === 'string'
          ? body.tenantId
          : typeof body.tenant_id === 'string'
            ? body.tenant_id
            : null

      if (requestedTenantId && requestedTenantId !== authTenantId) {
        return reply.status(403).send({
          error: {
            code: 'TENANT_SCOPE_MISMATCH',
            message: 'prepared-object backfill tenantId must match authenticated tenant',
          },
        })
      }

      const service = new PreparedObjectBackfillService(getDatabase())
      const result = await service.backfill({
        tenantId: authTenantId,
        dryRun: body.dryRun === false ? false : body.dry_run === false ? false : true,
        objectType:
          typeof body.objectType === 'string'
            ? body.objectType
            : typeof body.object_type === 'string'
              ? body.object_type
              : null,
        limit: typeof body.limit === 'number' ? body.limit : Number(body.limit ?? NaN),
        deterministicOnly: body.deterministicOnly === true || body.deterministic_only === true,
        allowAllTenants: false,
      })

      return reply.send(result)
    }
  )

  fastify.post(
    '/api/prepared-objects/admin/prompt-backfill/dry-run',
    {
      preHandler: [requireAdminHook],
    },
    async (request, reply) => {
      const tenantId = requireTenantId(request, reply)
      const userId = request.user?.id
      if (!tenantId || !userId) {
        return
      }

      const parsed = promptBackfillDryRunBodySchema.safeParse(request.body || {})
      if (!parsed.success) {
        return reply.status(400).send({
          error: { code: 'INVALID_PAYLOAD', message: 'Invalid prompt backfill dry-run payload' },
          details: parsed.error.issues,
        })
      }

      const { effectivePolicy } = await objectPromptBackfillPolicyService.getEffectivePolicy({
        tenantId,
        userId,
      })
      const dryRun = await objectPromptBackfillPolicyService.buildDryRunPlan({
        tenantId,
        userId: parsed.data.user_scoped ? userId : undefined,
        effectivePolicy,
        sampleLimitPerFamily: parsed.data.sample_limit_per_family,
      })

      return reply.send({
        status: 'ok',
        dry_run: dryRun,
      })
    }
  )

  fastify.get(
    '/api/prepared-objects/admin/prompt-runs',
    {
      preHandler: [requireAuth],
    },
    async (request, reply) => {
      const tenantId = requireTenantId(request, reply)
      if (!tenantId) return

      const query = request.query as Record<string, unknown>
      const service = new ObjectPromptRunService(getDatabase())
      return reply.send({
        status: 'ok',
        ...(await service.listRuns(tenantId, readLimit(query, 25))),
      })
    }
  )

  fastify.post(
    '/api/prepared-objects/admin/prompt-backfill/start',
    {
      preHandler: [requireAdminHook],
    },
    async (request, reply) => {
      const tenantId = requireTenantId(request, reply)
      const userId = request.user?.id
      if (!tenantId || !userId) return

      const parsed = promptCanaryStartBodySchema.safeParse(request.body || {})
      if (!parsed.success) {
        return reply.status(400).send({
          error: { code: 'INVALID_PAYLOAD', message: 'Invalid prompt canary start payload' },
          details: parsed.error.issues,
        })
      }

      try {
        const service = new ObjectPromptRunService(getDatabase())
        const result = await service.startCanary({
          tenantId,
          userId,
          runtimeKey: parsed.data.runtime_key,
          approval: parsed.data.approval ?? null,
          dryRunPlanHash: parsed.data.dry_run_plan_hash ?? null,
          objectType: parsed.data.object_type ?? null,
          sampleLimit: parsed.data.sample_limit ?? null,
          executeModel: parsed.data.execute_model,
        })
        return reply.send({ status: 'ok', result })
      } catch (error) {
        return reply.status(400).send({
          error: {
            code: 'PROMPT_CANARY_START_FAILED',
            message: error instanceof Error ? error.message : 'Failed to start prompt canary',
          },
        })
      }
    }
  )

  fastify.get(
    '/api/prepared-objects/admin/summary',
    {
      preHandler: [requireAuth],
    },
    async (request, reply) => {
      const tenantId = requireTenantId(request, reply)
      if (!tenantId) {
        return
      }

      const db = getDatabase()
      const service = new PreparedObjectMetadataService(db)
      const readService = new PreparedObjectReadService(db)
      const promptService = new PreparedMetadataPromptRuntimeService(db)
      const [summary, byObjectType, jobGroups, revisions, toolSummary, objectLayerHealth] =
        await Promise.all([
          service.getAdminCoverageSummary(tenantId),
          service.getAdminCoverageByObjectType(tenantId),
          service.getAdminJobGroups(tenantId),
          promptService.listRevisions(tenantId),
          readService.getToolMappingSummary(tenantId),
          service.getObjectLayerHealth(tenantId),
        ])
      return reply.send({
        status: 'ok',
        summary,
        by_object_type: byObjectType,
        object_layer_health: objectLayerHealth,
        runtime_summary: buildRuntimeSummary({
          summary,
          revisions,
          jobGroups,
          missingToolCount: toolSummary.missing_tool_count,
        }),
        job_groups: jobGroups,
        generated_at: new Date().toISOString(),
      })
    }
  )

  fastify.get(
    '/api/prepared-objects/admin/jobs',
    {
      preHandler: [requireAuth],
    },
    async (request, reply) => {
      const tenantId = requireTenantId(request, reply)
      if (!tenantId) {
        return
      }

      const query = request.query as Record<string, unknown>
      const rawStatus = typeof query.status === 'string' ? query.status : null
      const allowedStatuses = new Set(['pending', 'running', 'completed', 'failed', 'skipped'])
      const status = rawStatus && allowedStatuses.has(rawStatus) ? rawStatus : null
      const rawLimit = Number(query.limit ?? 50)
      const limit = Number.isFinite(rawLimit)
        ? Math.min(Math.max(Math.trunc(rawLimit), 1), 200)
        : 50

      let dbQuery = getDatabase()
        .selectFrom('object_enrichment_job as job')
        .innerJoin('object_ref as ref', 'ref.id', 'job.object_ref_id')
        .leftJoin('object_enrichment_recipe as recipe', 'recipe.id', 'job.recipe_id')
        .select([
          'job.id',
          'job.status',
          'job.skip_reason',
          'job.job_kind',
          'job.attempt',
          'job.max_attempts',
          'job.run_after',
          'job.cost_units',
          'job.created_at',
          'job.updated_at',
          'ref.object_type',
          'ref.object_id',
          'ref.ai_enrichment_state',
          'recipe.recipe_key',
          'recipe.prompt_layer',
        ])
        .where('job.tenant_id', '=', tenantId)

      if (status) {
        dbQuery = dbQuery.where('job.status', '=', status as any)
      } else {
        dbQuery = dbQuery.where('job.status', 'in', ['pending', 'failed', 'skipped'])
      }

      const service = new PreparedObjectMetadataService(getDatabase())
      const [jobs, groups] = await Promise.all([
        dbQuery.orderBy('job.updated_at', 'desc').limit(limit).execute(),
        service.getAdminJobGroups(tenantId),
      ])

      return reply.send({
        status: 'ok',
        jobs,
        groups,
        generated_at: new Date().toISOString(),
      })
    }
  )

  fastify.get(
    '/api/prepared-objects/admin/workbench/object-types',
    {
      preHandler: [requireAuth],
    },
    async (request, reply) => {
      const tenantId = requireTenantId(request, reply)
      if (!tenantId) return

      const service = new PreparedObjectReadService(getDatabase())
      return reply.send(await service.listWorkbenchObjectTypes(tenantId))
    }
  )

  fastify.get(
    '/api/prepared-objects/admin/workbench/objects',
    {
      preHandler: [requireAuth],
    },
    async (request, reply) => {
      const tenantId = requireTenantId(request, reply)
      if (!tenantId) return

      const query = request.query as Record<string, unknown>
      const aborted = new AbortController()
      const abort = () => {
        if (!reply.raw.writableEnded) aborted.abort()
      }
      request.raw.on('aborted', abort)
      reply.raw.on('close', abort)
      if (request.raw.aborted || reply.raw.destroyed) aborted.abort()
      try {
        const result = await runPreparedWorkbenchRead(
          getDatabase(),
          env.DATABASE_URL,
          aborted.signal,
          async (transaction) => {
            const mailboxAccess = await resolvePreparedObjectMailboxAccess(transaction, { use: 'reading',
              tenantId,
              userId: request.user?.id,
            })
            aborted.signal.throwIfAborted()
            return new PreparedObjectReadService(transaction).listWorkbenchObjects(
              tenantId,
              {
                objectType: typeof query.object_type === 'string' ? query.object_type : null,
                metadataStatus:
                  typeof query.metadata_status === 'string' ? query.metadata_status : null,
                detailRequired: readOptionalBoolean(query.detail_required),
                rawSourceRequired: readOptionalBoolean(query.raw_source_required),
                missingTool: readOptionalBoolean(query.missing_tool),
                query: typeof query.q === 'string' ? query.q : null,
                limit: typeof query.limit === 'number' ? query.limit : Number(query.limit ?? NaN),
                offset:
                  typeof query.offset === 'number' ? query.offset : Number(query.offset ?? NaN),
              },
              mailboxAccess,
              aborted.signal
            )
          },
          (error) =>
            request.log.warn(
              { error },
              'Workbench cancellation failed; statement timeout remains active'
            )
        )
        if (!aborted.signal.aborted) return reply.send(result)
      } catch (error) {
        if (!aborted.signal.aborted) throw error
      } finally {
        request.raw.removeListener('aborted', abort)
        reply.raw.removeListener('close', abort)
      }
    }
  )

  fastify.get(
    '/api/prepared-objects/admin/workbench/objects/:objectRefId',
    {
      preHandler: [requireAuth],
    },
    async (request, reply) => {
      const tenantId = requireTenantId(request, reply)
      if (!tenantId) return

      const params = request.params as { objectRefId: string }
      const mailboxAccess = await resolveRequestMailboxAccess(request, tenantId)
      const service = new PreparedObjectReadService(getDatabase())
      const inspector = await service.getWorkbenchInspector(
        tenantId,
        { objectRefId: params.objectRefId },
        mailboxAccess
      )

      if (!inspector) {
        return reply.status(404).send({
          error: { code: 'NOT_FOUND', message: 'Prepared object not found' },
        })
      }

      return reply.send({ status: 'ok', inspector })
    }
  )

  fastify.get(
    '/api/prepared-objects/admin/workbench/context-bundle',
    {
      preHandler: [requireAuth],
    },
    async (request, reply) => {
      const tenantId = requireTenantId(request, reply)
      if (!tenantId) return

      const query = request.query as Record<string, unknown>
      const objectRefId = typeof query.object_ref_id === 'string' ? query.object_ref_id : null
      if (!objectRefId) {
        return reply.status(400).send({
          error: { code: 'VALIDATION_ERROR', message: 'object_ref_id is required' },
        })
      }

      const mailboxAccess = await resolveRequestMailboxAccess(request, tenantId)
      const service = new PreparedObjectReadService(getDatabase())
      const bundle = await service.contextBundle(tenantId, [{ objectRefId }], {
        projectionKey: readProjectionKey(query),
        includeQuestions: true,
        includeItems: true,
        includeEvidence: false,
        limit: readLimit(query, 20),
        mailboxAccess,
      })

      return reply.send({
        status: 'ok',
        tool_name: 'known_item_bundle_read',
        exact_tool_result: {
          ...bundle,
          source_policy: {
            raw_source_inspected: false,
            raw_bodies_included: false,
            prompt_1_executed: false,
            prompt_2_executed: false,
          },
        },
      })
    }
  )

  fastify.get(
    '/api/prepared-objects/admin/workbench/tool-mapping',
    {
      preHandler: [requireAuth],
    },
    async (request, reply) => {
      const tenantId = requireTenantId(request, reply)
      if (!tenantId) return

      const service = new PreparedObjectReadService(getDatabase())
      return reply.send(await service.getToolMappingSummary(tenantId))
    }
  )

  fastify.get(
    '/api/prepared-objects/admin/prompts/revisions',
    {
      preHandler: [requireAuth, requireWorkspacePromptRead],
    },
    async (request, reply) => {
      const tenantId = requireTenantId(request, reply)
      if (!tenantId) return

      const query = request.query as Record<string, unknown>
      const runtimeKey = typeof query.runtime_key === 'string' ? query.runtime_key : null
      const service = new PreparedMetadataPromptRuntimeService(getDatabase())
      const revisions = await service.listRevisions(tenantId, runtimeKey)

      return reply.send({
        status: 'ok',
        runtime_keys: ['prepared_metadata.light_gate', 'prepared_metadata.agentic_enrichment'],
        tool_scopes: {
          'prepared_metadata.light_gate.no_tools': service.getToolScope(
            'prepared_metadata.light_gate.no_tools'
          ),
          'prepared_metadata.agentic_enrichment.read_only': service.getToolScope(
            'prepared_metadata.agentic_enrichment.read_only'
          ),
        },
        revisions,
        generated_at: new Date().toISOString(),
      })
    }
  )

  fastify.get(
    '/api/prepared-objects/admin/prompts/revisions/:revisionId',
    {
      preHandler: [requireAuth, requireWorkspacePromptRead],
    },
    async (request, reply) => {
      const tenantId = requireTenantId(request, reply)
      if (!tenantId) return

      const params = request.params as { revisionId: string }
      const service = new PreparedMetadataPromptRuntimeService(getDatabase())
      const revision = await service.getRevision(tenantId, params.revisionId)
      if (!revision) {
        return reply.status(404).send({
          error: { code: 'NOT_FOUND', message: 'Prepared metadata prompt revision not found' },
        })
      }

      return reply.send({ status: 'ok', revision })
    }
  )

  fastify.post(
    '/api/prepared-objects/admin/prompts/revisions/draft',
    {
      preHandler: [requireAuth, requireWorkspacePromptManage],
    },
    async (request, reply) => {
      const tenantId = requireTenantId(request, reply)
      if (!tenantId) return

      try {
        const body = promptDraftBodySchema.parse(request.body || {})
        const service = new PreparedMetadataPromptRuntimeService(getDatabase())
        const revision = await service.createDraft(tenantId, {
          ...body,
          created_by_user_id: request.user?.id ?? null,
        })
        return reply.send({ status: 'ok', revision })
      } catch (error) {
        return reply.status(400).send({
          error: {
            code: 'PROMPT_DRAFT_INVALID',
            message: error instanceof Error ? error.message : 'Failed to create prompt draft',
          },
        })
      }
    }
  )

  fastify.post(
    '/api/prepared-objects/admin/prompts/revisions/validate',
    {
      preHandler: [requireAuth, requireWorkspacePromptManage],
    },
    async (request, reply) => {
      const tenantId = requireTenantId(request, reply)
      if (!tenantId) return

      try {
        const body = promptDraftBodySchema.parse(request.body || {})
        const service = new PreparedMetadataPromptRuntimeService(getDatabase())
        return reply.send(service.validateDraftInput(body))
      } catch (error) {
        return reply.status(400).send({
          status: 'error',
          valid: false,
          error: {
            code: 'PROMPT_DRAFT_INVALID',
            message: error instanceof Error ? error.message : 'Failed to validate prompt draft',
          },
        })
      }
    }
  )

  fastify.post(
    '/api/prepared-objects/admin/prompts/revisions/:revisionId/activate',
    {
      preHandler: [requireAuth, requireWorkspacePromptPublish],
    },
    async (request, reply) => {
      const tenantId = requireTenantId(request, reply)
      if (!tenantId) return

      try {
        const params = request.params as { revisionId: string }
        const service = new PreparedMetadataPromptRuntimeService(getDatabase())
        const revision = await service.activateDraft(
          tenantId,
          params.revisionId,
          request.user?.id ?? null
        )
        return reply.send({ status: 'ok', revision })
      } catch (error) {
        return reply.status(400).send({
          error: {
            code: 'PROMPT_ACTIVATION_FAILED',
            message: error instanceof Error ? error.message : 'Failed to activate prompt draft',
          },
        })
      }
    }
  )

  fastify.get(
    '/api/prepared-objects/admin/prompts/fixtures',
    {
      preHandler: [requireAuth, requireWorkspacePromptRead],
    },
    async (request, reply) => {
      const tenantId = requireTenantId(request, reply)
      if (!tenantId) return

      const query = request.query as Record<string, unknown>
      const runtimeKey = typeof query.runtime_key === 'string' ? query.runtime_key : null
      const service = new PreparedMetadataPromptRuntimeService(getDatabase())
      const fixtures = await service.listFixtures(tenantId, runtimeKey)

      return reply.send({
        status: 'ok',
        fixtures,
        generated_at: new Date().toISOString(),
      })
    }
  )

  fastify.post(
    '/api/prepared-objects/admin/prompts/fixtures',
    {
      preHandler: [requireAuth, requireWorkspacePromptManage],
    },
    async (request, reply) => {
      const tenantId = requireTenantId(request, reply)
      if (!tenantId) return

      try {
        const body = promptFixtureBodySchema.parse(request.body || {})
        const service = new PreparedMetadataPromptRuntimeService(getDatabase())
        const fixture = await service.createFixture(tenantId, {
          ...body,
          created_by_user_id: request.user?.id ?? null,
        })
        return reply.send({ status: 'ok', fixture })
      } catch (error) {
        return reply.status(400).send({
          error: {
            code: 'PROMPT_FIXTURE_INVALID',
            message: error instanceof Error ? error.message : 'Failed to create prompt fixture',
          },
        })
      }
    }
  )

  fastify.get(
    '/api/prepared-objects/admin/prompts/evals',
    {
      preHandler: [requireAuth, requireWorkspacePromptRead],
    },
    async (request, reply) => {
      const tenantId = requireTenantId(request, reply)
      if (!tenantId) return

      const query = request.query as Record<string, unknown>
      const service = new PreparedMetadataPromptRuntimeService(getDatabase())
      const eval_runs = await service.listEvalRuns(tenantId, readLimit(query, 20))

      return reply.send({
        status: 'ok',
        eval_runs,
        generated_at: new Date().toISOString(),
      })
    }
  )

  fastify.post(
    '/api/prepared-objects/admin/prompts/evals',
    {
      preHandler: [requireAuth, requireWorkspacePromptEvaluate],
    },
    async (request, reply) => {
      const tenantId = requireTenantId(request, reply)
      if (!tenantId) return

      try {
        const body = promptEvalBodySchema.parse(request.body || {})
        const service = new PreparedMetadataPromptRuntimeService(getDatabase())
        const eval_run =
          body.eval_mode === 'real_fixture_llm'
            ? await service.runRealPrompt1FixtureEval({
                tenantId,
                userId: request.user?.id ?? '',
                promptRevisionId: body.prompt_revision_id,
                fixtureId: body.fixture_id,
                createdByUserId: request.user?.id ?? null,
                options: {
                  approval: body.approval ?? null,
                  model_profile: body.model_profile ?? null,
                },
              })
            : await service.runFixtureEval({
                tenantId,
                promptRevisionId: body.prompt_revision_id,
                fixtureId: body.fixture_id,
                createdByUserId: request.user?.id ?? null,
              })
        return reply.send({ status: 'ok', eval_run })
      } catch (error) {
        return reply.status(400).send({
          error: {
            code: 'PROMPT_EVAL_FAILED',
            message: error instanceof Error ? error.message : 'Failed to run prompt eval',
          },
        })
      }
    }
  )

  fastify.post(
    '/api/prepared-objects/admin/prompts/evals/batch',
    {
      preHandler: [requireAuth, requireWorkspacePromptEvaluate],
    },
    async (request, reply) => {
      const tenantId = requireTenantId(request, reply)
      if (!tenantId) return

      try {
        const body = promptEvalBatchBodySchema.parse(request.body || {})
        const service = new PreparedMetadataPromptRuntimeService(getDatabase())
        const revision = await service.getRevision(tenantId, body.prompt_revision_id)
        if (!revision) {
          return reply.status(404).send({
            error: { code: 'NOT_FOUND', message: 'Prepared metadata prompt revision not found' },
          })
        }

        const fixtures = (await service.listFixtures(tenantId, revision.runtime_key)).slice(
          0,
          body.max_fixtures ?? 25
        )
        const evalRuns: unknown[] = []
        const errors: Array<{ fixture_id: string; message: string }> = []

        for (const fixture of fixtures) {
          try {
            const evalRun =
              body.eval_mode === 'real_fixture_llm'
                ? await service.runRealPrompt1FixtureEval({
                    tenantId,
                    userId: request.user?.id ?? '',
                    promptRevisionId: body.prompt_revision_id,
                    fixtureId: fixture.id,
                    createdByUserId: request.user?.id ?? null,
                    options: {
                      approval: body.approval ?? null,
                    },
                  })
                : await service.runFixtureEval({
                    tenantId,
                    promptRevisionId: body.prompt_revision_id,
                    fixtureId: fixture.id,
                    createdByUserId: request.user?.id ?? null,
                  })
            evalRuns.push(evalRun)
          } catch (error) {
            errors.push({
              fixture_id: fixture.id,
              message: error instanceof Error ? error.message : 'Prompt eval failed',
            })
          }
        }

        return reply.send({
          status: errors.length ? 'partial' : 'ok',
          eval_runs: evalRuns,
          fixture_count: fixtures.length,
          failed_count: errors.length,
          errors,
          generated_at: new Date().toISOString(),
        })
      } catch (error) {
        return reply.status(400).send({
          error: {
            code: 'PROMPT_EVAL_BATCH_FAILED',
            message: error instanceof Error ? error.message : 'Failed to run prompt eval suite',
          },
        })
      }
    }
  )
}
