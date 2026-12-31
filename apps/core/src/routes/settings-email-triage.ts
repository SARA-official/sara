import { heartbeatEmailScope, readTriageEmailDetail, readTriagePreviewEmail, writeTriagePreviewFlags, listTriagePreviewEmailsPage } from '../db/repositories/emailMessage'
import { hydrateEmailMessageRaw } from '../services/EmailMessageRawService'
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { z } from 'zod'
import { getDatabase } from '../config/database'
import { env } from '../config/env'
import { requireAuth } from '../middleware/auth'
import { emailTriageService, type EmailTriageEvaluation } from '../services/EmailTriageService'
import { emailSenderPolicyService } from '../services/EmailSenderPolicyService'
import { emailM7SettingsPatchSchema, getEmailM7Status, normalizeM7Settings, previewEmailM7Selection, saveEmailM7TriageSettings } from '../services/emailTriageM7'
import { withRequestRunTestProvenance } from './runTestProvenance'


import { OperationError } from '../utils/errors'
import { pipelineRunAllTable } from '../heartbeat/pipelineRunReadSource'

const emailTriageSettingsSchema = z.object({
  m7: emailM7SettingsPatchSchema.optional(),
  enabled: z.boolean(),
  ai_step_enabled: z.boolean(),
  rspamd_enabled: z.boolean(),
  ai_employee_id: z.string().uuid().nullable(),
  ai_model_mode: z.enum(['employee_default', 'workspace_default', 'custom']),
  ai_model: z.string().min(1).max(120),
  step_b_system_prompt: z.string().min(1).max(3000),
  step_b_user_prompt_template: z.string().min(1).max(12000),
  sender_suggestion_enabled: z.boolean(),
  sender_suggestion_min_confidence: z.number().min(0).max(1),
  sender_suggestion_keywords: z.array(z.string().min(1).max(120)).max(64),
  sender_suggestion_blacklist_keywords: z.array(z.string().min(1).max(120)).max(128),
  sender_suggestion_whitelist_keywords: z.array(z.string().min(1).max(120)).max(128),
  sender_suggestion_match_fields: z
    .array(z.enum(['subject', 'snippet', 'body', 'category', 'intent', 'reasoning']))
    .min(1)
    .max(6),
  sender_suggestion_match_mode: z.enum(['any', 'all']),
  lexical_scoring_enabled: z.boolean(),
  lexical_terms_marketing: z.array(z.string().min(1).max(64)).max(64),
  lexical_terms_noreply: z.array(z.string().min(1).max(64)).max(64),
  lexical_terms_action_pressure: z.array(z.string().min(1).max(64)).max(64),
  spam_threshold: z.number().min(0).max(100),
  urgent_threshold: z.number().min(0).max(100),
  important_threshold: z.number().min(0).max(100),
  feed_limit: z.number().int().min(10).max(200),
})

const senderPolicyUpsertSchema = z.object({
  sender_email: z.string().email(),
  action: z.enum(['allow', 'deny', 'review']),
  reason: z.string().max(1000).optional().nullable(),
  is_active: z.boolean().optional(),
})

const domainPolicyUpsertSchema = z.object({
  domain: z
    .string()
    .min(1)
    .max(255)
    .transform((v) => v.trim().toLowerCase().replace(/^@/, '')),
  action: z.enum(['allow', 'deny', 'review']),
  reason: z.string().max(1000).optional().nullable(),
  is_active: z.boolean().optional(),
})

const domainPolicyBulkSchema = z.object({
  domains: z.array(z.string().min(1).max(255)).min(1).max(500),
  decision: z.enum(['block', 'unblock']),
  reason: z.string().max(1000).optional().nullable(),
})

const suggestionReviewSchema = z.object({
  suggestion_ids: z.array(z.string().uuid()).min(1),
  decision: z.enum(['approve', 'reject']),
})

// The backlog surface is review-only: an explicit page and page size, an explicit status, and no
// "everything" escape hatch. `suggestion_ids` on the review endpoint stays the only way to act.
const suggestionBacklogQuerySchema = z.object({
  status: z.enum(['pending', 'approved', 'rejected']).optional(),
  page: z.coerce.number().int().min(1).max(10000).optional(),
  page_size: z.coerce.number().int().min(1).max(200).optional(),
})

const USER_SETTINGS_KEY = 'email_triage'
const FALLBACK_EVALUATION: EmailTriageEvaluation = {
  sender_known: false,
  spam_score: 0,
  keyword_score: 0,
  attachment_score: 0,
  urgent_score: 0,
  important_score: 0,
  triage_score: 0,
  route: 'ignore' as const,
  reasons: [{ signal: 'route_fallback', weight: 0, value: true }],
  sender_policy: {
    action: null,
    scope: null,
    selector: null,
    source: null,
    reason: null,
  },
  lexical_signals: [] as string[],
}

const TRACE_STRING_LIMITS = {
  prompt: 12000,
  rawOutput: 8000,
  reasoning: 1200,
}

function truncateText(value: string, limit: number): string {
  if (value.length <= limit) return value
  return `${value.slice(0, limit)}…[truncated]`
}

function redactSensitiveText(value: string): string {
  return value
    .replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, '[redacted-email]')
    .replace(/\b(?:\+?\d[\d\s().-]{7,}\d)\b/g, '[redacted-phone]')
    .replace(
      /\b(sk-[A-Za-z0-9]{16,}|AIza[0-9A-Za-z_-]{20,}|ghp_[A-Za-z0-9]{20,})\b/g,
      '[redacted-key]'
    )
}

function sanitizeForTrace(
  value: unknown,
  options: { verbose: boolean; field?: string } = { verbose: false }
): unknown {
  if (value == null) return value
  if (typeof value === 'string') {
    const field = options.field || ''
    const limit = field.includes('raw_output')
      ? TRACE_STRING_LIMITS.rawOutput
      : field.includes('prompt')
        ? TRACE_STRING_LIMITS.prompt
        : TRACE_STRING_LIMITS.reasoning
    const text = truncateText(value, limit)
    return options.verbose ? text : redactSensitiveText(text)
  }
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeForTrace(item, options))
  }
  if (typeof value === 'object') {
    const obj = value as Record<string, unknown>
    const out: Record<string, unknown> = {}
    for (const [key, val] of Object.entries(obj)) {
      out[key] = sanitizeForTrace(val, { verbose: options.verbose, field: key })
    }
    return out
  }
  return value
}

function toPersistedPreviewTriageAi(value: unknown): unknown {
  const obj =
    value && typeof value === 'object'
      ? ({ ...(value as Record<string, unknown>) } as Record<string, unknown>)
      : null
  if (!obj) return value
  const trace =
    obj.trace && typeof obj.trace === 'object'
      ? ({ ...(obj.trace as Record<string, unknown>) } as Record<string, unknown>)
      : null
  if (trace) {
    if (typeof trace.raw_output === 'string') {
      trace.raw_output = truncateText(trace.raw_output, TRACE_STRING_LIMITS.rawOutput)
    }
    if (typeof trace.user_prompt === 'string') {
      trace.user_prompt = truncateText(trace.user_prompt, TRACE_STRING_LIMITS.prompt)
    }
    obj.trace = trace
  }
  if (typeof obj.reasoning === 'string') {
    obj.reasoning = truncateText(obj.reasoning, TRACE_STRING_LIMITS.reasoning)
  }
  return obj
}

export async function emailTriageSettingsRoutes(fastify: FastifyInstance): Promise<void> {
  fastify.get(
    '/api/users/settings/email-triage',
    {
      preHandler: [requireAuth],
      schema: {
        summary: 'Get email triage settings',
        tags: ['User Settings'],
      },
    },
    async (request: FastifyRequest, reply: FastifyReply) => {
      try {
        const userId = request.user?.id
        const tenantId = request.user?.tenant_id || request.tenantId
        if (!userId || !tenantId) {
          return reply.status(401).send({ error: 'Unauthorized' })
        }

        const settings = await emailTriageService.getSettings({ tenantId, userId })
        const effective = await emailTriageService.getEffectiveSettings({ tenantId, userId })
        const workspaceDefaultModel = await emailTriageService.getWorkspaceDefaultModel(tenantId, userId)
        const employees = await emailTriageService.listStepBEmployees(tenantId)
        return reply.send({
          settings,
          effective_settings: effective,
          m7_status: await getEmailM7Status(getDatabase(), { tenantId, userId, settings: normalizeM7Settings(settings.m7) }),
          defaults: emailTriageService.getDefaultSettings(),
          step_b_options: {
            workspace_default_model: workspaceDefaultModel,
            model_modes: ['employee_default', 'workspace_default', 'custom'],
            employees,
          },
          runtime: {
            env_email_triage_enabled: env.EMAIL_TRIAGE_ENABLED,
            env_ai_step_enabled: env.EMAIL_TRIAGE_AI_STEP_ENABLED,
            env_rspamd_enabled: env.EMAIL_TRIAGE_RSPAMD_ENABLED,
            env_trace_verbose: env.EMAIL_TRIAGE_TRACE_VERBOSE,
            rspamd_url: env.EMAIL_TRIAGE_RSPAMD_URL,
            spam_worker_concurrency: env.HEARTBEAT_SPAM_WORKER_CONCURRENCY,
          },
        })
      } catch (error) {
        fastify.log.error({ error }, 'Failed to get email triage settings')
        return reply.status(500).send({
          error: error instanceof Error ? error.message : 'Failed to get email triage settings',
        })
      }
    }
  )

  fastify.patch(
    '/api/users/settings/email-triage',
    {
      preHandler: [requireAuth],
      schema: {
        summary: 'Update email triage settings',
        tags: ['User Settings'],
      },
    },
    async (request: FastifyRequest, reply: FastifyReply) => {
      try {
        const userId = request.user?.id
        const tenantId = request.user?.tenant_id || request.tenantId
        if (!userId || !tenantId) {
          return reply.status(401).send({ error: 'Unauthorized' })
        }

        const parsed = emailTriageSettingsSchema.partial().safeParse(request.body)
        if (!parsed.success) {
          return reply.status(400).send({
            error: 'Invalid settings payload',
            details: parsed.error.issues,
          })
        }

        const merged = await saveEmailM7TriageSettings(getDatabase(), {
          tenantId, userId, patch: parsed.data,
          normalize: value => emailTriageService.normalizeSettings(value),
        })

        return reply.send({
          success: true,
          settings: merged,
        })
      } catch (error) {
        fastify.log.error({ error }, 'Failed to update email triage settings')
        return reply.status(500).send({
          error: error instanceof Error ? error.message : 'Failed to update email triage settings',
        })
      }
    }
  )

  fastify.get(
    '/api/users/settings/email-triage/sender-policies',
    {
      preHandler: [requireAuth],
      schema: {
        summary: 'List email sender policies',
        tags: ['User Settings'],
      },
    },
    async (request: FastifyRequest, reply: FastifyReply) => {
      try {
        const tenantId = request.user?.tenant_id || request.tenantId
        const userId = request.user?.id
        if (!tenantId || !userId) {
          return reply.status(401).send({ error: 'Unauthorized' })
        }
        const query = (request.query ?? {}) as Record<string, unknown>
        const search = typeof query.search === 'string' ? query.search : undefined
        const page = Number(query.page ?? 1)
        const pageSize = Number(query.page_size ?? query.limit ?? 50)
        const unpaginated =
          String(query.unpaginated ?? '').toLowerCase() === 'true' ||
          String(query.unpaginated ?? '') === '1'
        const result = await emailSenderPolicyService.listPolicies({
          tenantId,
          userId,
          search,
          page,
          pageSize,
          unpaginated,
        })
        return reply.send({ ...result, generated_at: new Date().toISOString() })
      } catch (error) {
        fastify.log.error({ error }, 'Failed to list sender policies')
        return reply.status(500).send({
          error: error instanceof Error ? error.message : 'Failed to list sender policies',
        })
      }
    }
  )

  fastify.post(
    '/api/users/settings/email-triage/sender-policies',
    {
      preHandler: [requireAuth],
      schema: {
        summary: 'Create or update sender policy',
        tags: ['User Settings'],
      },
    },
    async (request: FastifyRequest, reply: FastifyReply) => {
      try {
        const tenantId = request.user?.tenant_id || request.tenantId
        const userId = request.user?.id
        if (!tenantId || !userId) {
          return reply.status(401).send({ error: 'Unauthorized' })
        }
        const parsed = senderPolicyUpsertSchema.safeParse(request.body)
        if (!parsed.success) {
          return reply.status(400).send({ error: 'Invalid payload', details: parsed.error.issues })
        }
        const senderEmailNorm = parsed.data.sender_email.trim().toLowerCase()
        const id = await emailSenderPolicyService.upsertPolicy({
          tenantId,
          senderEmailNorm,
          action: parsed.data.action,
          reason: parsed.data.reason ?? null,
          isActive: parsed.data.is_active ?? true,
          source: 'manual',
          userId,
        })
        return reply.send({ success: true, id, sender_email_norm: senderEmailNorm })
      } catch (error) {
        fastify.log.error({ error }, 'Failed to upsert sender policy')
        return reply.status(500).send({
          error: error instanceof Error ? error.message : 'Failed to upsert sender policy',
        })
      }
    }
  )

  fastify.delete(
    '/api/users/settings/email-triage/sender-policies/:policyId',
    {
      preHandler: [requireAuth],
      schema: {
        summary: 'Deactivate sender policy',
        tags: ['User Settings'],
      },
    },
    async (request: FastifyRequest, reply: FastifyReply) => {
      try {
        const tenantId = request.user?.tenant_id || request.tenantId
        const userId = request.user?.id
        if (!tenantId || !userId) {
          return reply.status(401).send({ error: 'Unauthorized' })
        }
        const policyId = (request.params as Record<string, string>).policyId
        const db = getDatabase()
        await db
          .updateTable('email_sender_policy')
          .set({
            is_active: false,
            created_by: userId,
            updated_at: new Date(),
          })
          .where('tenant_id', '=', tenantId)
          .where('user_id', '=', userId)
          .where('id', '=', policyId)
          .execute()
        return reply.send({ success: true })
      } catch (error) {
        fastify.log.error({ error }, 'Failed to deactivate sender policy')
        return reply.status(500).send({
          error: error instanceof Error ? error.message : 'Failed to deactivate sender policy',
        })
      }
    }
  )

  fastify.get(
    '/api/users/settings/email-triage/sender-policy-suggestions',
    {
      preHandler: [requireAuth],
      schema: {
        summary: 'List sender policy suggestions',
        tags: ['User Settings'],
      },
    },
    async (request: FastifyRequest, reply: FastifyReply) => {
      try {
        const tenantId = request.user?.tenant_id || request.tenantId
        const userId = request.user?.id
        if (!tenantId || !userId) {
          return reply.status(401).send({ error: 'Unauthorized' })
        }
        const query = (request.query ?? {}) as Record<string, unknown>
        const status =
          query.status === 'pending' || query.status === 'approved' || query.status === 'rejected'
            ? query.status
            : undefined
        const page = Number(query.page ?? 1)
        const pageSize = Number(query.page_size ?? query.limit ?? 100)
        const autoBackfill =
          String(query.auto_backfill ?? 'false').toLowerCase() === 'true' ||
          String(query.auto_backfill ?? '0') === '1'
        if (autoBackfill) {
          try {
            const effective = await emailTriageService.getEffectiveSettings({ tenantId, userId })
            await emailSenderPolicyService.backfillSuggestionsFromInbox({
              tenantId,
              userId,
              limit: Math.max(pageSize * 4, 200),
              config: {
                enabled: effective.sender_suggestion_enabled,
                minConfidence: effective.sender_suggestion_min_confidence,
                blacklistKeywords:
                  effective.sender_suggestion_blacklist_keywords.length > 0
                    ? effective.sender_suggestion_blacklist_keywords
                    : effective.sender_suggestion_keywords,
                whitelistKeywords: effective.sender_suggestion_whitelist_keywords,
                matchFields: effective.sender_suggestion_match_fields,
                matchMode: effective.sender_suggestion_match_mode,
              },
            })
          } catch (backfillError) {
            fastify.log.warn(
              { tenantId, userId, error: backfillError },
              'sender-policy-suggestions auto_backfill failed; continuing with existing suggestions'
            )
          }
        }
        const result = await emailSenderPolicyService.listSuggestions({
          tenantId,
          userId,
          status,
          page,
          pageSize,
        })
        return reply.send({ ...result, generated_at: new Date().toISOString() })
      } catch (error) {
        fastify.log.error({ error }, 'Failed to list sender policy suggestions')
        return reply.status(500).send({
          error:
            error instanceof Error ? error.message : 'Failed to list sender policy suggestions',
        })
      }
    }
  )

  fastify.get(
    '/api/users/settings/email-triage/sender-policy-suggestions/backlog',
    {
      preHandler: [requireAuth],
      schema: {
        summary: 'List the sender policy suggestion backlog by sender volume',
        tags: ['User Settings'],
      },
    },
    async (request: FastifyRequest, reply: FastifyReply) => {
      try {
        const tenantId = request.user?.tenant_id || request.tenantId
        const userId = request.user?.id
        if (!tenantId || !userId) {
          return reply.status(401).send({ error: 'Unauthorized' })
        }
        const parsed = suggestionBacklogQuerySchema.safeParse(request.query ?? {})
        if (!parsed.success) {
          return reply.status(400).send({ error: 'Invalid query', details: parsed.error.issues })
        }
        const result = await emailSenderPolicyService.listSuggestionBacklog({
          tenantId,
          userId,
          status: parsed.data.status,
          page: parsed.data.page,
          pageSize: parsed.data.page_size,
        })
        return reply.send({ ...result, generated_at: new Date().toISOString() })
      } catch (error) {
        fastify.log.error({ error }, 'Failed to list the sender policy suggestion backlog')
        return reply.status(500).send({
          error:
            error instanceof Error
              ? error.message
              : 'Failed to list the sender policy suggestion backlog',
        })
      }
    }
  )

  fastify.get(
    '/api/users/settings/email-triage/sender-domain-policies',
    {
      preHandler: [requireAuth],
      schema: {
        summary: 'List email sender domain policies',
        tags: ['User Settings'],
      },
    },
    async (request: FastifyRequest, reply: FastifyReply) => {
      try {
        const tenantId = request.user?.tenant_id || request.tenantId
        const userId = request.user?.id
        if (!tenantId || !userId) {
          return reply.status(401).send({ error: 'Unauthorized' })
        }
        const query = (request.query ?? {}) as Record<string, unknown>
        const search = typeof query.search === 'string' ? query.search : undefined
        const limit = Number(query.limit ?? 400)
        const policies = await emailSenderPolicyService.listDomainPolicies({
          tenantId,
          userId,
          search,
          limit,
        })
        return reply.send({ policies, generated_at: new Date().toISOString() })
      } catch (error) {
        fastify.log.error({ error }, 'Failed to list sender domain policies')
        return reply.status(500).send({
          error: error instanceof Error ? error.message : 'Failed to list sender domain policies',
        })
      }
    }
  )

  fastify.post(
    '/api/users/settings/email-triage/sender-domain-policies',
    {
      preHandler: [requireAuth],
      schema: {
        summary: 'Create or update sender domain policy',
        tags: ['User Settings'],
      },
    },
    async (request: FastifyRequest, reply: FastifyReply) => {
      try {
        const tenantId = request.user?.tenant_id || request.tenantId
        const userId = request.user?.id
        if (!tenantId || !userId) {
          return reply.status(401).send({ error: 'Unauthorized' })
        }
        const parsed = domainPolicyUpsertSchema.safeParse(request.body)
        if (!parsed.success) {
          return reply.status(400).send({ error: 'Invalid payload', details: parsed.error.issues })
        }
        const domain = parsed.data.domain
        if (!domain.includes('.')) {
          return reply.status(400).send({ error: 'Invalid domain value' })
        }
        const id = await emailSenderPolicyService.upsertDomainPolicy({
          tenantId,
          domainNorm: domain,
          action: parsed.data.action,
          reason: parsed.data.reason ?? null,
          isActive: parsed.data.is_active ?? true,
          source: 'manual',
          userId,
        })
        return reply.send({ success: true, id, domain_norm: domain })
      } catch (error) {
        fastify.log.error({ error }, 'Failed to upsert sender domain policy')
        return reply.status(500).send({
          error: error instanceof Error ? error.message : 'Failed to upsert sender domain policy',
        })
      }
    }
  )

  fastify.delete(
    '/api/users/settings/email-triage/sender-domain-policies/:policyId',
    {
      preHandler: [requireAuth],
      schema: {
        summary: 'Deactivate sender domain policy',
        tags: ['User Settings'],
      },
    },
    async (request: FastifyRequest, reply: FastifyReply) => {
      try {
        const tenantId = request.user?.tenant_id || request.tenantId
        const userId = request.user?.id
        if (!tenantId || !userId) {
          return reply.status(401).send({ error: 'Unauthorized' })
        }
        const policyId = (request.params as Record<string, string>).policyId
        await emailSenderPolicyService.deactivateDomainPolicy({ tenantId, policyId, userId })
        return reply.send({ success: true })
      } catch (error) {
        fastify.log.error({ error }, 'Failed to deactivate sender domain policy')
        return reply.status(500).send({
          error:
            error instanceof Error ? error.message : 'Failed to deactivate sender domain policy',
        })
      }
    }
  )

  fastify.post(
    '/api/users/settings/email-triage/sender-domain-policies/bulk',
    {
      preHandler: [requireAuth],
      schema: {
        summary: 'Bulk block or unblock sender domains',
        tags: ['User Settings'],
      },
    },
    async (request: FastifyRequest, reply: FastifyReply) => {
      try {
        const tenantId = request.user?.tenant_id || request.tenantId
        const userId = request.user?.id
        if (!tenantId || !userId) {
          return reply.status(401).send({ error: 'Unauthorized' })
        }
        const parsed = domainPolicyBulkSchema.safeParse(request.body)
        if (!parsed.success) {
          return reply.status(400).send({ error: 'Invalid payload', details: parsed.error.issues })
        }
        const result = await emailSenderPolicyService.bulkSetDomainPolicies({
          tenantId,
          domains: parsed.data.domains,
          action: parsed.data.decision,
          reason: parsed.data.reason ?? null,
          userId,
        })
        return reply.send({ success: true, result })
      } catch (error) {
        fastify.log.error({ error }, 'Failed to bulk update sender domain policies')
        return reply.status(500).send({
          error:
            error instanceof Error ? error.message : 'Failed to bulk update sender domain policies',
        })
      }
    }
  )

  fastify.post(
    '/api/users/settings/email-triage/sender-policy-suggestions/review',
    {
      preHandler: [requireAuth],
      schema: {
        summary: 'Bulk review sender policy suggestions',
        tags: ['User Settings'],
      },
    },
    async (request: FastifyRequest, reply: FastifyReply) => {
      try {
        const tenantId = request.user?.tenant_id || request.tenantId
        const userId = request.user?.id
        if (!tenantId || !userId) {
          return reply.status(401).send({ error: 'Unauthorized' })
        }
        const parsed = suggestionReviewSchema.safeParse(request.body)
        if (!parsed.success) {
          return reply.status(400).send({ error: 'Invalid payload', details: parsed.error.issues })
        }
        const result = await emailSenderPolicyService.reviewSuggestions({
          tenantId,
          suggestionIds: parsed.data.suggestion_ids,
          decision: parsed.data.decision,
          userId,
        })
        return reply.send({ success: true, result })
      } catch (error) {
        fastify.log.error({ error }, 'Failed to review sender policy suggestions')
        return reply.status(500).send({
          error:
            error instanceof Error ? error.message : 'Failed to review sender policy suggestions',
        })
      }
    }
  )

  fastify.get(
    '/api/users/settings/email-triage/preview',
    {
      preHandler: [requireAuth],
      schema: {
        summary: 'Preview deterministic triage output for recent emails',
        tags: ['User Settings'],
      },
    },
    async (request: FastifyRequest, reply: FastifyReply) => {
      try {
        const userId = request.user?.id
        const tenantId = request.user?.tenant_id || request.tenantId
        if (!userId || !tenantId) {
          return reply.status(401).send({ error: 'Unauthorized' })
        }

        const query = (request.query ?? {}) as Record<string, unknown>
        const settings = await emailTriageService.getSettings({ tenantId, userId })
        const effective = await emailTriageService.getEffectiveSettings({ tenantId, userId })
        const requestedLimit = Number(query.limit ?? settings.feed_limit)
        const limit = Number.isFinite(requestedLimit)
          ? Math.min(Math.max(Math.trunc(requestedLimit), 5), 100)
          : settings.feed_limit

        const db = getDatabase()

        const { rows, next } = await listTriagePreviewEmailsPage(heartbeatEmailScope(tenantId, db), userId, limit, typeof query.after === 'string' ? query.after : undefined)

        const preview = await Promise.all(
          rows.map(async (row) => {
            // Preview route must never hard-fail the whole response because one message
            // has bad data or optional tables/fields are unavailable in a legacy schema.
            const fallbackEvaluation: EmailTriageEvaluation = {
              sender_known: false,
              spam_score: 0,
              keyword_score: 0,
              attachment_score: 0,
              urgent_score: 0,
              important_score: 0,
              triage_score: 0,
              route: 'ignore' as const,
              reasons: [{ signal: 'preview_fallback', weight: 0, value: true }],
              sender_policy: {
                action: null,
                scope: null,
                selector: null,
                source: null,
                reason: null,
              },
              lexical_signals: [] as string[],
            }

            let evaluation = fallbackEvaluation
            let rowError: string | null = null
            try {
              evaluation = await emailTriageService.evaluateMessage(
                {
                  tenant_id: row.tenant_id,
                  user_id: row.user_id,
                  email_message_id: row.id,
                  subject: row.subject,
                  snippet: row.snippet,
                  body_text: row.body_text,
                  from_addr: row.from_addr,
                  flags: row.flags,
                },
                effective
              )
            } catch (error) {
              rowError =
                error instanceof Error
                  ? `evaluation_failed: ${error.message}`
                  : 'evaluation_failed: unknown_error'
            }

            const aiStep =
              !effective.m7?.configured && effective.ai_step_enabled && evaluation.route === 'needs_ai'
                ? await withRequestRunTestProvenance(request, () => emailTriageService.runAiStep({
                    message: {
                      tenant_id: row.tenant_id,
                      user_id: row.user_id,
                      id: row.id,
                      subject: row.subject,
                      snippet: row.snippet,
                      body_text: row.body_text,
                      from_addr: row.from_addr,
                      to_addrs: row.to_addrs,
                      cc_addrs: row.cc_addrs,
                      received_at: row.received_at,
                      sent_at: row.sent_at,
                    },
                    deterministic: evaluation,
                    settings: effective,
                    summary: row.ai_summary,
                    action_items: Array.isArray(row.ai_action_items)
                      ? (row.ai_action_items as string[]).map((item) => String(item))
                      : [],
                  }))
                : null

            try {
              await emailSenderPolicyService.createSuggestionFromClassification({
                tenantId: row.tenant_id,
                userId: row.user_id,
                emailMessageId: row.id,
                senderEmailNorm: await emailSenderPolicyService.resolveSenderEmail(row.from_addr),
                senderDisplay: typeof row.from_addr === 'string' ? row.from_addr : null,
                subject: row.subject,
                snippet: row.snippet,
                bodyText: row.body_text,
                category: aiStep?.category ?? null,
                intent: aiStep?.intent ?? null,
                confidence: aiStep?.confidence ?? null,
                reasoning: aiStep?.reasoning ?? null,
                config: {
                  enabled: effective.sender_suggestion_enabled,
                  minConfidence: effective.sender_suggestion_min_confidence,
                  blacklistKeywords:
                    effective.sender_suggestion_blacklist_keywords.length > 0
                      ? effective.sender_suggestion_blacklist_keywords
                      : effective.sender_suggestion_keywords,
                  whitelistKeywords: effective.sender_suggestion_whitelist_keywords,
                  matchFields: effective.sender_suggestion_match_fields,
                  matchMode: effective.sender_suggestion_match_mode,
                },
              })
            } catch (suggestError) {
              rowError = rowError
                ? `${rowError} | suggestion_failed:${suggestError instanceof Error ? suggestError.message : String(suggestError)}`
                : `suggestion_failed:${suggestError instanceof Error ? suggestError.message : String(suggestError)}`
            }

            return {
              id: row.id,
              subject: row.subject,
              received_at: row.received_at ?? row.sent_at ?? null,
              direction: row.direction,
              spam_state: row.spam_state ?? null,
              rspamd_score: row.rspamd_score == null ? null : Number(row.rspamd_score),
              rspamd_required_score:
                row.rspamd_required_score == null ? null : Number(row.rspamd_required_score),
              rspamd_action: row.rspamd_action ?? null,
              rspamd_scanned_at: row.rspamd_scanned_at ?? null,
              ai_processing_state: row.ai_processing_state ?? null,
              triage: evaluation,
              triage_ai: aiStep,
              error: rowError,
            }
          })
        )

        return reply.send({
          next,
          settings,
          effective_settings: effective,
          applied_limit: limit,
          // Existing runtime/workbench callers explicitly request their capped sample. Only
          // the configured M7 panel's uncapped request asks for the complete count window.
          m7_selection: query.limit === undefined && settings.m7?.configured
            ? await previewEmailM7Selection(db, { tenantId, userId, settings: normalizeM7Settings(settings.m7) }) : null,
          preview,
          generated_at: new Date().toISOString(),
        })
      } catch (error) {
        fastify.log.error({ error }, 'Failed to preview email triage settings')
        if (error instanceof OperationError) return reply.code(error.statusCode).send({ error: error.message, code: error.code })
        return reply.status(500).send({
          error: error instanceof Error ? error.message : 'Failed to preview email triage settings',
        })
      }
    }
  )

  fastify.post(
    '/api/users/settings/email-triage/preview/:emailId/step-b-once',
    {
      preHandler: [requireAuth],
      schema: {
        summary: 'Run Step B AI once for one email preview row',
        tags: ['User Settings'],
      },
    },
    async (request: FastifyRequest, reply: FastifyReply) => {
      try {
        const userId = request.user?.id
        const tenantId = request.user?.tenant_id || request.tenantId
        if (!userId || !tenantId) {
          return reply.status(401).send({ error: 'Unauthorized' })
        }

        const params = request.params as Record<string, unknown>
        const emailId = typeof params.emailId === 'string' ? params.emailId : null
        if (!emailId) {
          return reply.status(400).send({ error: 'emailId is required' })
        }

        const db = getDatabase()
        const settings = await emailTriageService.getSettings({ tenantId, userId })
        const effective = await emailTriageService.getEffectiveSettings({ tenantId, userId })

        const row = await readTriagePreviewEmail(heartbeatEmailScope(tenantId, db), userId, emailId)

        if (!row) {
          return reply.status(404).send({ error: 'Email not found' })
        }
        await hydrateEmailMessageRaw(db, tenantId, row)

        const warnings: string[] = []
        let deterministic = FALLBACK_EVALUATION
        try {
          deterministic = await emailTriageService.evaluateMessage(
            {
              tenant_id: row.tenant_id,
              user_id: row.user_id,
              email_message_id: row.id,
              subject: row.subject,
              snippet: row.snippet,
              body_text: row.body_text,
              from_addr: row.from_addr,
              flags: row.flags,
            },
            effective
          )
        } catch (error) {
          warnings.push(
            `evaluate_message_failed:${error instanceof Error ? error.message : String(error)}`
          )
        }

        const isPolicyDenied = deterministic.reasons.some((r) => r.signal === 'sender_policy_deny')
        const triageAi = isPolicyDenied
          ? {
              urgent_score: 0,
              important_score: 0,
              category: 'blocked',
              intent: 'sender_policy_deny',
              suggested_owner_hat: null,
              suggested_next_action: 'none' as const,
              confidence: 1,
              reasoning: 'Step B blocked by sender policy deny.',
              model: 'blocked_by_sender_policy',
              model_source: 'custom' as const,
              provider: null,
              key_source: null,
              generated_at: new Date().toISOString(),
              trace: {
                system_prompt: effective.step_b_system_prompt,
                user_prompt: '',
                rendered_at: new Date().toISOString(),
                raw_output: '',
                parsed_output: null,
                fallback_used: true,
                fallback_reason: 'sender_policy_deny',
                db_write_targets: ['email_message.flags.sender_policy'],
              },
            }
          : await withRequestRunTestProvenance(request, () => emailTriageService.runAiStep({
              message: {
                tenant_id: row.tenant_id,
                user_id: row.user_id,
                id: row.id,
                subject: row.subject,
                snippet: row.snippet,
                body_text: row.body_text,
                from_addr: row.from_addr,
                to_addrs: row.to_addrs,
                cc_addrs: row.cc_addrs,
                received_at: row.received_at,
                sent_at: row.sent_at,
              },
              deterministic,
              settings: effective,
              summary: row.ai_summary,
              action_items: Array.isArray(row.ai_action_items)
                ? (row.ai_action_items as string[]).map((item) => String(item))
                : [],
              force: true,
            }))

        if (!isPolicyDenied) {
          await emailSenderPolicyService.createSuggestionFromClassification({
            tenantId,
            userId: row.user_id,
            emailMessageId: row.id,
            senderEmailNorm: await emailSenderPolicyService.resolveSenderEmail(row.from_addr),
            senderDisplay: typeof row.from_addr === 'string' ? row.from_addr : null,
            subject: row.subject,
            snippet: row.snippet,
            bodyText: row.body_text,
            category: triageAi.category,
            intent: triageAi.intent,
            confidence: triageAi.confidence,
            reasoning: triageAi.reasoning,
            config: {
              enabled: effective.sender_suggestion_enabled,
              minConfidence: effective.sender_suggestion_min_confidence,
              blacklistKeywords:
                effective.sender_suggestion_blacklist_keywords.length > 0
                  ? effective.sender_suggestion_blacklist_keywords
                  : effective.sender_suggestion_keywords,
              whitelistKeywords: effective.sender_suggestion_whitelist_keywords,
              matchFields: effective.sender_suggestion_match_fields,
              matchMode: effective.sender_suggestion_match_mode,
            },
          })
        } else {
          warnings.push('step_b_blocked:sender_policy_deny')
        }

        const existingFlags =
          row.flags && typeof row.flags === 'object'
            ? (row.flags as Record<string, unknown>)
            : ({} as Record<string, unknown>)
        const nextFlags = {
          ...existingFlags,
          triage_step_b_preview_last: {
            triage_ai: toPersistedPreviewTriageAi(triageAi),
            generated_at: new Date().toISOString(),
          },
        }
        await writeTriagePreviewFlags(heartbeatEmailScope(tenantId, db), userId, row.id, nextFlags)

        return reply.send({
          id: row.id,
          settings,
          effective_settings: effective,
          triage: deterministic,
          triage_ai: sanitizeForTrace(triageAi, {
            verbose: env.EMAIL_TRIAGE_TRACE_VERBOSE,
          }),
          warnings,
          generated_at: new Date().toISOString(),
        })
      } catch (error) {
        fastify.log.error({ error }, 'Failed to run one-off Step B preview')
        if (error instanceof OperationError) return reply.code(error.statusCode).send({ error: error.message, code: error.code })
        return reply.status(500).send({
          error: error instanceof Error ? error.message : 'Failed to run one-off Step B preview',
        })
      }
    }
  )

  fastify.get(
    '/api/users/settings/email-triage/preview/:emailId/trace',
    {
      preHandler: [requireAuth],
      schema: {
        summary: 'Get per-email triage execution trace details',
        tags: ['User Settings'],
      },
    },
    async (request: FastifyRequest, reply: FastifyReply) => {
      try {
        const userId = request.user?.id
        const tenantId = request.user?.tenant_id || request.tenantId
        if (!userId || !tenantId) {
          return reply.status(401).send({ error: 'Unauthorized' })
        }

        const params = request.params as Record<string, unknown>
        const emailId = typeof params.emailId === 'string' ? params.emailId : null
        if (!emailId) {
          return reply.status(400).send({ error: 'emailId is required' })
        }

        const db = getDatabase()
        const effective = await emailTriageService.getEffectiveSettings({ tenantId, userId })
        const row = await readTriageEmailDetail(heartbeatEmailScope(tenantId, db), userId, emailId)

        if (!row) {
          return reply.status(404).send({ error: 'Email not found' })
        }
        await hydrateEmailMessageRaw(db, tenantId, row)

        const warnings: string[] = []
        let deterministic = FALLBACK_EVALUATION
        try {
          deterministic = await emailTriageService.evaluateMessage(
            {
              tenant_id: row.tenant_id,
              user_id: row.user_id,
              email_message_id: row.id,
              subject: row.subject,
              snippet: row.snippet,
              body_text: row.body_text,
              from_addr: row.from_addr,
              flags: row.flags,
            },
            effective
          )
        } catch (error) {
          warnings.push(
            `evaluate_message_failed:${error instanceof Error ? error.message : String(error)}`
          )
        }

        const flags =
          row.flags && typeof row.flags === 'object'
            ? (row.flags as Record<string, unknown>)
            : ({} as Record<string, unknown>)
        const stepA = flags.triage_step_a ?? null
        const stepB = flags.triage_step_b ?? null
        const previewStepB = flags.triage_step_b_preview_last ?? null
        const status = flags.triage_step_status ?? null
        const lastStepB =
          previewStepB && typeof previewStepB === 'object'
            ? ((previewStepB as Record<string, unknown>).triage_ai ?? stepB)
            : stepB
        const actionItems = Array.isArray(row.ai_action_items)
          ? (row.ai_action_items as string[]).map((item) => String(item))
          : []
        let promptPreview = {
          system_prompt: effective.step_b_system_prompt,
          user_prompt_template: effective.step_b_user_prompt_template,
          variables: {} as Record<string, string>,
          user_prompt_rendered: effective.step_b_user_prompt_template,
        }
        try {
          promptPreview = emailTriageService.buildStepBPromptPreview({
            message: {
              subject: row.subject,
              snippet: row.snippet,
              body_text: row.body_text,
            },
            deterministic,
            settings: effective,
            summary: row.ai_summary,
            action_items: actionItems,
          })
        } catch (error) {
          warnings.push(
            `prompt_preview_failed:${error instanceof Error ? error.message : String(error)}`
          )
        }

        let pipelineRuns: Array<{
          id: string
          lane: string
          step_name: string
          step_version: string
          status: string
          attempt: number
          worker_id: string | null
          last_started_at: Date | null
          last_finished_at: Date | null
          duration_ms: number | null
          last_error_code: string | null
          last_error_message: string | null
          updated_at: Date
        }> = []
        let pipelineRunsError: string | null = null
        try {
          pipelineRuns = await db
            .selectFrom(pipelineRunAllTable())
            .select([
              'id',
              'lane',
              'step_name',
              'step_version',
              'status',
              'attempt',
              'worker_id',
              'last_started_at',
              'last_finished_at',
              'duration_ms',
              'last_error_code',
              'last_error_message',
              'updated_at',
            ])
            .where('tenant_id', '=', tenantId)
            .where('object_type', '=', 'email_message')
            .where('object_id', '=', row.id)
            .orderBy('last_started_at', 'desc')
            .limit(20)
            .execute()
        } catch (error) {
          pipelineRuns = []
          pipelineRunsError = error instanceof Error ? error.message : 'pipeline_run query failed'
        }

        const toIso = (value: unknown): string | null => {
          if (!value) return null
          if (value instanceof Date) return value.toISOString()
          if (typeof value === 'string') return value
          return null
        }
        const timeline: Array<{
          at: string
          phase: string
          state: string
          source: string
          details?: Record<string, unknown>
        }> = []
        const pushTimeline = (
          at: string | null,
          phase: string,
          state: string,
          source: string,
          details?: Record<string, unknown>
        ) => {
          if (!at) return
          timeline.push({ at, phase, state, source, ...(details ? { details } : {}) })
        }

        const stepAObj =
          stepA && typeof stepA === 'object' ? (stepA as Record<string, unknown>) : null
        const stepBObj =
          lastStepB && typeof lastStepB === 'object' ? (lastStepB as Record<string, unknown>) : null
        const stepStatusObj =
          status && typeof status === 'object' ? (status as Record<string, unknown>) : null
        const previewStepBObj =
          previewStepB && typeof previewStepB === 'object'
            ? (previewStepB as Record<string, unknown>)
            : null

        pushTimeline(toIso(row.ingested_at), 'import', 'row_ingested', 'email_message.ingested_at')
        pushTimeline(
          toIso(row.received_at ?? row.sent_at),
          'import',
          'message_timestamp',
          'email_message.received_at'
        )
        pushTimeline(
          toIso(row.rspamd_scanned_at),
          'spam_scan',
          String(row.spam_state ?? 'done'),
          'email_message.rspamd_scanned_at'
        )
        pushTimeline(
          toIso(stepAObj?.generated_at),
          'step_a',
          String(stepAObj?.route ?? 'computed'),
          'flags.triage_step_a',
          {
            spam_score: stepAObj?.spam_score ?? null,
            urgent_score: stepAObj?.urgent_score ?? null,
            important_score: stepAObj?.important_score ?? null,
          }
        )
        pushTimeline(
          toIso(stepStatusObj?.generated_at),
          'step_status',
          'status_written',
          'flags.triage_step_status',
          stepStatusObj ? { ...stepStatusObj } : undefined
        )
        pushTimeline(toIso(stepBObj?.generated_at), 'step_b', 'classified', 'flags.triage_step_b', {
          model: stepBObj?.model ?? null,
          model_source: stepBObj?.model_source ?? null,
          provider: stepBObj?.provider ?? null,
          fallback:
            stepBObj?.trace && typeof stepBObj.trace === 'object'
              ? ((stepBObj.trace as Record<string, unknown>).fallback_used ?? null)
              : null,
        })
        pushTimeline(
          toIso(previewStepBObj?.generated_at),
          'step_b_preview',
          'manual_run',
          'flags.triage_step_b_preview_last'
        )
        pushTimeline(
          toIso(row.ai_last_processed_at),
          'enrich',
          'completed',
          'email_message.ai_last_processed_at',
          {
            ai_processing_state: row.ai_processing_state ?? null,
          }
        )
        for (const run of pipelineRuns) {
          pushTimeline(
            toIso(run.last_started_at),
            String(run.lane),
            `run_started:${run.status}`,
            'pipeline_run.last_started_at',
            {
              attempt: run.attempt,
              step_name: run.step_name,
              step_version: run.step_version,
              worker_id: run.worker_id,
            }
          )
          pushTimeline(
            toIso(run.last_finished_at),
            String(run.lane),
            `run_finished:${run.status}`,
            'pipeline_run.last_finished_at',
            {
              attempt: run.attempt,
              duration_ms: run.duration_ms,
              error_code: run.last_error_code,
              error_message: run.last_error_message,
            }
          )
        }
        timeline.sort((a, b) => new Date(a.at).getTime() - new Date(b.at).getTime())

        return reply.send({
          id: row.id,
          subject: row.subject,
          deterministic,
          trace: {
            request_id: request.id,
            generated_at: new Date().toISOString(),
            step_a: stepA,
            step_b: sanitizeForTrace(lastStepB, {
              verbose: env.EMAIL_TRIAGE_TRACE_VERBOSE,
            }),
            step_status: status,
            prompt_templates: {
              system: effective.step_b_system_prompt,
              user: effective.step_b_user_prompt_template,
            },
            prompt_preview: sanitizeForTrace(promptPreview, {
              verbose: env.EMAIL_TRIAGE_TRACE_VERBOSE,
            }),
            db_state: {
              ai_processing_state: row.ai_processing_state ?? null,
              ai_last_processed_at: row.ai_last_processed_at ?? null,
              ai_error: row.ai_error ?? null,
              updated_at: row.updated_at ?? null,
            },
            state_timeline: timeline,
            pipeline_runs: pipelineRuns,
            pipeline_runs_error: pipelineRunsError,
            warnings,
            trace_verbose: env.EMAIL_TRIAGE_TRACE_VERBOSE,
            db_write_targets: [
              'email_message.flags.triage_step_a',
              'email_message.flags.triage_step_b',
              'email_message.flags.triage_step_status',
              'email_message.ai_processing_state',
              'email_message.ai_last_processed_at',
              'email_message.ai_error',
            ],
          },
        })
      } catch (error) {
        fastify.log.error({ error }, 'Failed to fetch triage execution trace')
        return reply.status(500).send({
          error: error instanceof Error ? error.message : 'Failed to fetch triage execution trace',
        })
      }
    }
  )
}
