import { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { z } from 'zod'
import { requireAdminHook, requireAuth } from '../middleware/auth'
import {
  CALENDAR_NEW_DATASET_TRIGGERS,
  CALENDAR_RECURRENCE_METADATA_POLICIES,
  PROMPT_BACKFILL_OBJECT_FAMILY_KEYS,
  PROMPT_BACKFILL_SCOPE_KEYS,
  createDefaultObjectPromptBackfillPolicy,
  createDefaultTenantObjectPromptBackfillPolicy,
  getObjectPromptBackfillPolicyChoices,
  objectPromptBackfillPolicyService,
} from '../services/prepared-metadata/ObjectPromptBackfillPolicyService'

const scopeSettingSchema = z.object({
  enabled: z.boolean().optional(),
  lookback_months: z.number().int().min(1).max(120).optional(),
})

const objectPromptBackfillPolicySchema = z.object({
  enabled: z.boolean().optional(),
  dry_run_required: z.boolean().optional(),
  require_review_before_live: z.boolean().optional(),
  prompt_1_canary_enabled: z.boolean().optional(),
  prompt_2_canary_enabled: z.boolean().optional(),
  historical_runs_enabled: z.boolean().optional(),
  max_jobs_per_day: z.number().int().min(1).max(10000).optional(),
  max_cost_units_per_day: z.number().int().min(1).max(100000).optional(),
  include_raw_source_by_default: z.boolean().optional(),
  skip_when_metadata_safe: z.boolean().optional(),
  object_scopes: z
    .object(Object.fromEntries(PROMPT_BACKFILL_SCOPE_KEYS.map((key) => [key, scopeSettingSchema])))
    .partial()
    .optional(),
  calendar: z
    .object({
      recurrence_metadata_policy: z.enum(CALENDAR_RECURRENCE_METADATA_POLICIES).optional(),
      reuse_when_fingerprint_unchanged: z.boolean().optional(),
      tie_notes_to_event_instance: z.boolean().optional(),
      create_new_dataset_on: z.array(z.enum(CALENDAR_NEW_DATASET_TRIGGERS)).optional(),
    })
    .optional(),
})

const tenantScopeSettingSchema = z.object({
  enabled: z.boolean().optional(),
  max_lookback_months: z.number().int().min(1).max(120).optional(),
})

const tenantObjectPromptBackfillPolicySchema = z.object({
  enabled: z.boolean().optional(),
  dry_run_required: z.boolean().optional(),
  require_review_before_live: z.boolean().optional(),
  allow_prompt_1_canary: z.boolean().optional(),
  allow_prompt_2_canary: z.boolean().optional(),
  allow_historical_runs: z.boolean().optional(),
  max_jobs_per_day: z.number().int().min(1).max(10000).optional(),
  max_cost_units_per_day: z.number().int().min(1).max(100000).optional(),
  allow_raw_source_by_default: z.boolean().optional(),
  skip_when_metadata_safe: z.boolean().optional(),
  object_scopes: z
    .object(
      Object.fromEntries(
        PROMPT_BACKFILL_OBJECT_FAMILY_KEYS.map((key) => [key, tenantScopeSettingSchema])
      )
    )
    .partial()
    .optional(),
  calendar: z
    .object({
      recurrence_metadata_policy: z.enum(CALENDAR_RECURRENCE_METADATA_POLICIES).optional(),
      reuse_when_fingerprint_unchanged: z.boolean().optional(),
      tie_notes_to_event_instance: z.boolean().optional(),
      required_new_dataset_on: z.array(z.enum(CALENDAR_NEW_DATASET_TRIGGERS)).optional(),
    })
    .optional(),
})

export async function objectPromptBackfillSettingsRoutes(fastify: FastifyInstance): Promise<void> {
  fastify.get(
    '/api/settings/object-prompt-backfill-policy',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['User Settings', 'Object AI'],
        summary: 'Get tenant object prompt backfill guardrails',
      },
    },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const tenantId = request.user?.tenant_id || request.tenantId

      if (!tenantId) {
        return reply.status(401).send({ error: 'Unauthorized' })
      }

      const settings = await objectPromptBackfillPolicyService.getTenantPolicy({ tenantId })

      return reply.send({
        settings,
        defaults: createDefaultTenantObjectPromptBackfillPolicy(),
        choices: getObjectPromptBackfillPolicyChoices(),
      })
    }
  )

  fastify.patch(
    '/api/settings/object-prompt-backfill-policy',
    {
      preHandler: [requireAdminHook],
      schema: {
        tags: ['User Settings', 'Object AI'],
        summary: 'Update tenant object prompt backfill guardrails',
      },
    },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const tenantId = request.user?.tenant_id || request.tenantId

      if (!tenantId) {
        return reply.status(401).send({ error: 'Unauthorized' })
      }

      const parsed = tenantObjectPromptBackfillPolicySchema.safeParse(request.body)
      if (!parsed.success) {
        return reply.status(400).send({
          error: 'Invalid tenant object prompt backfill policy payload',
          details: parsed.error.issues,
        })
      }

      const settings = await objectPromptBackfillPolicyService.updateTenantPolicy({
        tenantId,
        settings: parsed.data,
      })

      return reply.send({
        success: true,
        settings,
        choices: getObjectPromptBackfillPolicyChoices(),
      })
    }
  )

  fastify.get(
    '/api/users/settings/object-prompt-backfill',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['User Settings', 'Object AI'],
        summary: 'Get object prompt backfill policy',
      },
    },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const userId = request.user?.id
      const tenantId = request.user?.tenant_id || request.tenantId

      if (!userId || !tenantId) {
        return reply.status(401).send({ error: 'Unauthorized' })
      }

      const { tenantPolicy, userPolicy, effectivePolicy } =
        await objectPromptBackfillPolicyService.getEffectivePolicy({ tenantId, userId })
      const estimate = await objectPromptBackfillPolicyService.buildEstimate({
        tenantId,
        userId,
        effectivePolicy,
      })

      return reply.send({
        settings: userPolicy,
        user_policy: userPolicy,
        tenant_policy: tenantPolicy,
        effective_policy: effectivePolicy,
        defaults: createDefaultObjectPromptBackfillPolicy(),
        tenant_defaults: createDefaultTenantObjectPromptBackfillPolicy(),
        choices: getObjectPromptBackfillPolicyChoices(),
        estimate,
      })
    }
  )

  fastify.patch(
    '/api/users/settings/object-prompt-backfill',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['User Settings', 'Object AI'],
        summary: 'Update object prompt backfill policy',
      },
    },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const userId = request.user?.id
      const tenantId = request.user?.tenant_id || request.tenantId

      if (!userId || !tenantId) {
        return reply.status(401).send({ error: 'Unauthorized' })
      }

      const parsed = objectPromptBackfillPolicySchema.safeParse(request.body)
      if (!parsed.success) {
        return reply.status(400).send({
          error: 'Invalid object prompt backfill policy payload',
          details: parsed.error.issues,
        })
      }

      const settings = await objectPromptBackfillPolicyService.updateSettings({
        tenantId,
        userId,
        settings: parsed.data,
      })
      const tenantPolicy = await objectPromptBackfillPolicyService.getTenantPolicy({ tenantId })
      const effectivePolicy = await objectPromptBackfillPolicyService.getEffectivePolicy({
        tenantId,
        userId,
      })
      const estimate = await objectPromptBackfillPolicyService.buildEstimate({
        tenantId,
        userId,
        effectivePolicy: effectivePolicy.effectivePolicy,
      })

      return reply.send({
        success: true,
        settings,
        user_policy: settings,
        tenant_policy: tenantPolicy,
        effective_policy: effectivePolicy.effectivePolicy,
        choices: getObjectPromptBackfillPolicyChoices(),
        estimate,
      })
    }
  )
}
