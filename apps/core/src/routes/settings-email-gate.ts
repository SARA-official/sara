import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { z } from 'zod'
import { requireAuth } from '../middleware/auth'
import { requireWorkspaceEmailGateAdmin } from '../middleware/settingsCapabilities'
import {
  emailGateLaneAService,
  PROCESSING_LOOKBACK_MAX_DAYS,
  ABANDONED_LEASE_RECOVERY_MAX_DAYS,
} from '../services/EmailGateLaneAService'
import { emailGateLaneBService, isSemanticFailureStatus } from '../services/EmailGateLaneBService'
import { emailGateLaneCService } from '../services/EmailGateLaneCService'
import { emailGateLaneDService } from '../services/EmailGateLaneDService'
import { emailGateScopeService } from '../services/EmailGateScopeService'
import { emailGateRunService } from '../services/EmailGateRunService'
import { executeEmailSpamScan } from '../heartbeat/executors/emailSpamExecutor'

export const laneASettingsSchema = z.object({
  enabled: z.boolean(),
  trust_drop_threshold: z.number().min(0).max(100),
  trust_quarantine_threshold: z.number().min(0).max(100),
  relevance_keep_high_threshold: z.number().min(0).max(100),
  relevance_keep_normal_threshold: z.number().min(0).max(100),
  salvage_min_relevance: z.number().min(0).max(100),
  rspamd_score_multiplier: z.number().min(0).max(5),
  rspamd_soft_reject_penalty: z.number().min(0).max(50),
  rspamd_add_header_penalty: z.number().min(0).max(50),
  rspamd_reject_penalty: z.number().min(0).max(50),
  known_correspondent_trust_bonus: z.number().min(0).max(50),
  reply_thread_relevance_bonus: z.number().min(0).max(50),
  allow_salvage: z.boolean(),
  include_auto_generated: z.boolean(),
  bulk_band_enabled: z.boolean(),
  sender_policy_deny_decisive: z.boolean(),
  // 0 = unlimited (shipped default); >= 1 bounds how far back the processing lanes discover mail.
  processing_lookback_days: z.number().int().min(0).max(PROCESSING_LOOKBACK_MAX_DAYS),
  // 0 is accepted and means unlimited — the owner-visible lever that releases historical
  // abandoned-lease cohorts. It is a deliberate choice, not an oversight; see
  // EmailGateLaneASettings.abandoned_lease_recovery_days.
  abandoned_lease_recovery_days: z.number().int().min(0).max(ABANDONED_LEASE_RECOVERY_MAX_DAYS),
  preview_limit: z.number().int().min(10).max(200),
})

const laneAMetricDrilldownQuerySchema = z.object({
  metric_type: z.enum(['gate_decision', 'extraction_status', 'dedup_status', 'language']),
  metric_value: z.string().min(1),
  days: z.coerce.number().int().min(1).max(365).optional(),
  limit: z.coerce.number().int().min(10).max(500).optional(),
})

const laneBMetricDrilldownQuerySchema = z.object({
  metric_type: z.enum([
    'semantic_status',
    'route_decision',
    'cluster_status',
    'best_hat_score_bucket',
  ]),
  metric_value: z.string().min(1),
  limit: z.coerce.number().int().min(10).max(500).optional(),
})

const laneDMetricDrilldownQuerySchema = z.object({
  metric_type: z.enum([
    'decision_status',
    'urgency_band',
    'importance_band',
    'takeover_status',
    'final_hat',
  ]),
  metric_value: z.string().min(1),
  limit: z.coerce.number().int().min(10).max(500).optional(),
})

const laneBSettingsSchema = z.object({
  enabled: z.boolean(),
  embedding_provider: z.string().min(1),
  embedding_model: z.string().min(1),
  embedding_version: z.string().min(1),
  top_hat_count: z.number().int().min(1).max(20),
  route_priority_threshold: z.number().min(0).max(1),
  route_normal_threshold: z.number().min(0).max(1),
  route_hold_threshold: z.number().min(0).max(1),
  cluster_margin_threshold: z.number().min(0).max(1),
  lane_a_keep_normal_bonus: z.number().min(0).max(1),
  lane_a_keep_high_bonus: z.number().min(0).max(1),
  known_sender_route_bonus: z.number().min(0).max(1),
  reply_route_bonus: z.number().min(0).max(1),
  invitation_route_bonus: z.number().min(0).max(1),
  transactional_route_bonus: z.number().min(0).max(1),
  assigned_cluster_bonus: z.number().min(0).max(1),
  high_similarity_cluster_bonus: z.number().min(0).max(1),
  high_similarity_threshold: z.number().min(0).max(1),
  cold_outreach_penalty: z.number().min(0).max(1),
  newsletter_penalty: z.number().min(0).max(1),
  low_confidence_lane_a_penalty: z.number().min(0).max(1),
  preview_limit: z.number().int().min(10).max(200),
})

const laneCSettingsSchema = z.object({
  enabled: z.boolean(),
  topic_provider: z.string().min(1),
  topic_model_name: z.string().min(1),
  spacy_model: z.string().min(1),
  language_mode: z.enum(['segmented', 'mixed']),
  min_total_docs: z.number().int().min(10).max(100000),
  min_docs_per_language: z.number().int().min(5).max(100000),
  min_mean_text_length: z.number().min(20).max(10000),
  max_duplicate_ratio: z.number().min(0).max(1),
  cluster_margin_threshold: z.number().min(0).max(1),
  corpus_preview_limit: z.number().int().min(50).max(5000),
})

const laneDSettingsSchema = z.object({
  enabled: z.boolean(),
  preview_limit: z.number().int().min(10).max(500),
  lane_a_relevance_weight: z.number().min(0).max(2),
  lane_a_trust_weight: z.number().min(0).max(2),
  lane_b_semantic_weight: z.number().min(0).max(2),
  relationship_weight: z.number().min(0).max(2),
  sent_volume_weight: z.number().min(0).max(1),
  thread_reciprocity_weight: z.number().min(0).max(1),
  exclusion_penalty_weight: z.number().min(0).max(1),
  lane_a_drop_blocks: z.boolean(),
  lane_a_quarantine_blocks: z.boolean(),
  sent_reference_window: z.enum(['7d', '30d', '90d', '180d', '365d', 'all']),
  relationship_count_cap: z.number().int().min(1).max(100),
  sent_reference_max_emails: z.union([
    z.literal(100),
    z.literal(250),
    z.literal(500),
    z.literal(1000),
  ]),
  sent_reference_mailbox_mode: z.enum(['scope', 'all', 'selected']),
  sent_reference_mailbox_id: z.string().uuid().nullable().optional(),
  ai_takeover_enabled: z.boolean(),
  ai_takeover_min_confidence: z.number().min(0).max(1),
})

const scopeSchema = z.object({
  window: z.enum(['7d', '30d', '90d', '180d', '365d', 'all']).optional(),
  max_emails: z.union([z.literal(100), z.literal(250), z.literal(500), z.literal(1000)]).optional(),
  provider: z.enum(['all', 'google', 'microsoft']).optional(),
  mailbox_id: z.string().min(1).optional(),
  direction: z.enum(['all', 'inbound', 'outbound']).optional(),
  spam_state: z.enum(['all', 'done', 'pending', 'error', 'not_done']).optional(),
  only_stale: z.boolean().optional(),
})

const runStartSchema = z.object({
  mode: z.enum(['lane_a', 'lane_b', 'lane_c', 'lane_d', 'all']),
})

async function runSpamCheckNow(input: { tenantId: string; messageId: string; workerId: string }) {
  return executeEmailSpamScan({
    data: {
      tenant_id: input.tenantId,
      message_id: input.messageId,
      worker_id: input.workerId,
    },
  } as any)
}

export async function emailGateSettingsRoutes(fastify: FastifyInstance): Promise<void> {
  fastify.get(
    '/api/users/settings/email-gate/run-status',
    { preHandler: [requireAuth] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const userId = request.user?.id
      const tenantId = request.tenantId || request.user?.tenant_id
      if (!userId || !tenantId) return reply.status(401).send({ error: 'Unauthorized' })
      return reply.send(await emailGateRunService.getState({ tenantId, userId }))
    }
  )

  fastify.post(
    '/api/users/settings/email-gate/run-start',
    { preHandler: [requireAuth, requireWorkspaceEmailGateAdmin] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const userId = request.user?.id
      const tenantId = request.tenantId || request.user?.tenant_id
      if (!userId || !tenantId) return reply.status(401).send({ error: 'Unauthorized' })
      const parsed = runStartSchema.safeParse(request.body ?? {})
      if (!parsed.success) {
        return reply
          .status(400)
          .send({ error: 'Invalid run payload', details: parsed.error.issues })
      }
      return reply.send(
        await emailGateRunService.startRun({
          tenantId,
          userId,
          mode: parsed.data.mode,
        })
      )
    }
  )

  fastify.get(
    '/api/users/settings/email-gate/scope',
    { preHandler: [requireAuth] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const userId = request.user?.id
      const tenantId = request.tenantId || request.user?.tenant_id
      if (!userId || !tenantId) return reply.status(401).send({ error: 'Unauthorized' })
      const [scope, mailboxes] = await Promise.all([
        emailGateScopeService.getScope({ tenantId, userId }),
        emailGateScopeService.listMailboxes({ tenantId, userId }),
      ])
      return reply.send({
        scope,
        defaults: emailGateScopeService.getDefaultScope(),
        mailboxes,
      })
    }
  )

  fastify.patch(
    '/api/users/settings/email-gate/scope',
    { preHandler: [requireAuth] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const userId = request.user?.id
      const tenantId = request.tenantId || request.user?.tenant_id
      if (!userId || !tenantId) return reply.status(401).send({ error: 'Unauthorized' })
      const parsed = scopeSchema.partial().safeParse(request.body)
      if (!parsed.success) {
        return reply
          .status(400)
          .send({ error: 'Invalid scope payload', details: parsed.error.issues })
      }
      const scope = await emailGateScopeService.saveScope({ tenantId, userId, scope: parsed.data })
      const mailboxes = await emailGateScopeService.listMailboxes({
        tenantId,
        userId,
        provider: scope.provider,
      })
      return reply.send({
        scope,
        defaults: emailGateScopeService.getDefaultScope(),
        mailboxes,
      })
    }
  )

  fastify.get(
    '/api/users/settings/email-gate/lane-a',
    { preHandler: [requireAuth] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const userId = request.user?.id
      const tenantId = request.tenantId || request.user?.tenant_id
      if (!userId || !tenantId) return reply.status(401).send({ error: 'Unauthorized' })

      const settings = await emailGateLaneAService.getSettings({ tenantId, userId })
      const effective = emailGateLaneAService.getEffectiveSettings(settings)
      return reply.send({
        settings,
        effective_settings: effective,
        defaults: emailGateLaneAService.getDefaultSettings(),
        config_version: emailGateLaneAService.getConfigVersion(),
        config_hash: emailGateLaneAService.getConfigHash(effective),
      })
    }
  )

  fastify.patch(
    '/api/users/settings/email-gate/lane-a',
    { preHandler: [requireAuth] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const userId = request.user?.id
      const tenantId = request.tenantId || request.user?.tenant_id
      if (!userId || !tenantId) return reply.status(401).send({ error: 'Unauthorized' })

      const parsed = laneASettingsSchema.partial().safeParse(request.body)
      if (!parsed.success) {
        return reply
          .status(400)
          .send({ error: 'Invalid settings payload', details: parsed.error.issues })
      }

      const settings = await emailGateLaneAService.saveSettings({
        tenantId,
        userId,
        settings: parsed.data,
      })
      const effective = emailGateLaneAService.getEffectiveSettings(settings)
      return reply.send({
        settings,
        effective_settings: effective,
        config_version: emailGateLaneAService.getConfigVersion(),
        config_hash: emailGateLaneAService.getConfigHash(effective),
      })
    }
  )

  fastify.get(
    '/api/users/settings/email-gate/lane-a/runtime',
    { preHandler: [requireAuth] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const userId = request.user?.id
      const tenantId = request.tenantId || request.user?.tenant_id
      if (!userId || !tenantId) return reply.status(401).send({ error: 'Unauthorized' })
      return reply.send(await emailGateLaneAService.getRuntime({ tenantId, userId }))
    }
  )

  fastify.get(
    '/api/users/settings/email-gate/lane-a/metrics',
    { preHandler: [requireAuth] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const userId = request.user?.id
      const tenantId = request.tenantId || request.user?.tenant_id
      if (!userId || !tenantId) return reply.status(401).send({ error: 'Unauthorized' })
      const scope = await emailGateScopeService.getScope({ tenantId, userId })
      const days = Number((request.query as Record<string, unknown> | undefined)?.days ?? 30)
      return reply.send(await emailGateLaneAService.getMetrics({ tenantId, userId, days, scope }))
    }
  )

  fastify.get(
    '/api/users/settings/email-gate/lane-a/drilldown',
    { preHandler: [requireAuth] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const userId = request.user?.id
      const tenantId = request.tenantId || request.user?.tenant_id
      if (!userId || !tenantId) return reply.status(401).send({ error: 'Unauthorized' })

      const parsed = laneAMetricDrilldownQuerySchema.safeParse(request.query ?? {})
      if (!parsed.success) {
        return reply
          .status(400)
          .send({ error: 'Invalid drilldown query', details: parsed.error.issues })
      }

      const scope = await emailGateScopeService.getScope({ tenantId, userId })
      return reply.send(
        await emailGateLaneAService.getMetricDrilldown({
          tenantId,
          userId,
          metricType: parsed.data.metric_type,
          metricValue: parsed.data.metric_value,
          days: parsed.data.days,
          limit: parsed.data.limit,
          scope,
        })
      )
    }
  )

  fastify.get(
    '/api/users/settings/email-gate/lane-a/items',
    { preHandler: [requireAuth] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const userId = request.user?.id
      const tenantId = request.tenantId || request.user?.tenant_id
      if (!userId || !tenantId) return reply.status(401).send({ error: 'Unauthorized' })
      const scope = await emailGateScopeService.getScope({ tenantId, userId })
      return reply.send({
        items: await emailGateLaneAService.listItems({ tenantId, userId, scope }),
      })
    }
  )

  fastify.get<{ Params: { emailId: string } }>(
    '/api/users/settings/email-gate/lane-a/items/:emailId',
    { preHandler: [requireAuth] },
    async (request, reply) => {
      const userId = request.user?.id
      const tenantId = request.tenantId || request.user?.tenant_id
      if (!userId || !tenantId) return reply.status(401).send({ error: 'Unauthorized' })
      return reply.send(
        await emailGateLaneAService.getItemDetail({
          tenantId,
          userId,
          messageId: request.params.emailId,
        })
      )
    }
  )

  fastify.post<{ Params: { emailId: string } }>(
    '/api/users/settings/email-gate/lane-a/spam-check/:emailId',
    { preHandler: [requireAuth] },
    async (request, reply) => {
      const userId = request.user?.id
      const tenantId = request.tenantId || request.user?.tenant_id
      if (!userId || !tenantId) return reply.status(401).send({ error: 'Unauthorized' })
      const updated = await emailGateLaneAService.replaySpamCheck({
        tenantId,
        userId,
        messageId: request.params.emailId,
      })
      return reply.send({ updated })
    }
  )

  fastify.post<{ Params: { emailId: string } }>(
    '/api/users/settings/email-gate/lane-a/preview/:emailId',
    { preHandler: [requireAuth] },
    async (request, reply) => {
      const userId = request.user?.id
      const tenantId = request.tenantId || request.user?.tenant_id
      if (!userId || !tenantId) return reply.status(401).send({ error: 'Unauthorized' })
      const settingsOverride = laneASettingsSchema.partial().safeParse(request.body)
      if (!settingsOverride.success && request.body) {
        return reply.status(400).send({
          error: 'Invalid preview settings payload',
          details: settingsOverride.error.issues,
        })
      }
      const base = await emailGateLaneAService.getSettings({ tenantId, userId })
      const merged = emailGateLaneAService.normalizeSettings({
        ...base,
        ...(settingsOverride.data || {}),
      })
      return reply.send({
        preview: await emailGateLaneAService.qualifyMessage({
          tenantId,
          userId,
          messageId: request.params.emailId,
          settings: merged,
        }),
      })
    }
  )

  fastify.post<{ Params: { emailId: string } }>(
    '/api/users/settings/email-gate/lane-a/replay/:emailId',
    { preHandler: [requireAuth, requireWorkspaceEmailGateAdmin] },
    async (request, reply) => {
      const userId = request.user?.id
      const tenantId = request.tenantId || request.user?.tenant_id
      if (!userId || !tenantId) return reply.status(401).send({ error: 'Unauthorized' })
      const qualification = await emailGateLaneAService.persistQualification({
        tenantId,
        userId,
        messageId: request.params.emailId,
      })
      return reply.send({ persisted: qualification })
    }
  )

  fastify.post(
    '/api/users/settings/email-gate/lane-a/replay-batch',
    { preHandler: [requireAuth, requireWorkspaceEmailGateAdmin] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const userId = request.user?.id
      const tenantId = request.tenantId || request.user?.tenant_id
      if (!userId || !tenantId) return reply.status(401).send({ error: 'Unauthorized' })

      const scope = await emailGateScopeService.getScope({ tenantId, userId })
      const messages = await emailGateScopeService.getScopedMessages({ tenantId, userId, scope })
      const currentConfigHash = emailGateLaneAService.getConfigHash(
        emailGateLaneAService.getEffectiveSettings(
          await emailGateLaneAService.getSettings({ tenantId, userId })
        )
      )
      let spamChecked = 0
      let spamFailed = 0
      let replayed = 0
      let skipped = 0
      let failed = 0

      for (const message of messages) {
        try {
          const detail = await emailGateLaneAService.getItemDetail({
            tenantId,
            userId,
            messageId: message.id,
          })
          const qualification = detail.qualification as Record<string, unknown> | null
          if (
            scope.only_stale &&
            qualification &&
            qualification.config_hash === currentConfigHash &&
            message.spam_state === 'done'
          ) {
            skipped += 1
            continue
          }
          if (message.spam_state !== 'done') {
            await emailGateLaneAService.replaySpamCheck({ tenantId, userId, messageId: message.id })
            const spamResult = await runSpamCheckNow({
              tenantId,
              messageId: message.id,
              workerId: `email-gate-batch-a-${Date.now()}`,
            })
            if (!spamResult.success) {
              spamFailed += 1
              continue
            }
            spamChecked += 1
          }
          await emailGateLaneAService.persistQualification({
            tenantId,
            userId,
            messageId: message.id,
          })
          replayed += 1
        } catch {
          failed += 1
        }
      }

      return reply.send({
        scope,
        totals: {
          matched: messages.length,
          spam_checked: spamChecked,
          spam_failed: spamFailed,
          replayed,
          skipped,
          failed,
        },
        config_hash: currentConfigHash,
      })
    }
  )

  fastify.get(
    '/api/users/settings/email-gate/lane-b',
    { preHandler: [requireAuth] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const userId = request.user?.id
      const tenantId = request.tenantId || request.user?.tenant_id
      if (!userId || !tenantId) return reply.status(401).send({ error: 'Unauthorized' })

      const settings = await emailGateLaneBService.getSettings({ tenantId, userId })
      const effective = emailGateLaneBService.getEffectiveSettings(settings)
      return reply.send({
        settings,
        effective_settings: effective,
        defaults: emailGateLaneBService.getDefaultSettings(),
        config_version: emailGateLaneBService.getConfigVersion(),
        config_hash: emailGateLaneBService.getConfigHash(effective),
      })
    }
  )

  fastify.patch(
    '/api/users/settings/email-gate/lane-b',
    { preHandler: [requireAuth] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const userId = request.user?.id
      const tenantId = request.tenantId || request.user?.tenant_id
      if (!userId || !tenantId) return reply.status(401).send({ error: 'Unauthorized' })

      const parsed = laneBSettingsSchema.partial().safeParse(request.body)
      if (!parsed.success) {
        return reply
          .status(400)
          .send({ error: 'Invalid settings payload', details: parsed.error.issues })
      }

      const settings = await emailGateLaneBService.saveSettings({
        tenantId,
        userId,
        settings: parsed.data,
      })
      const effective = emailGateLaneBService.getEffectiveSettings(settings)
      return reply.send({
        settings,
        effective_settings: effective,
        config_version: emailGateLaneBService.getConfigVersion(),
        config_hash: emailGateLaneBService.getConfigHash(effective),
      })
    }
  )

  fastify.get(
    '/api/users/settings/email-gate/lane-b/runtime',
    { preHandler: [requireAuth] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const userId = request.user?.id
      const tenantId = request.tenantId || request.user?.tenant_id
      if (!userId || !tenantId) return reply.status(401).send({ error: 'Unauthorized' })
      return reply.send(await emailGateLaneBService.getRuntime({ tenantId, userId }))
    }
  )

  fastify.get(
    '/api/users/settings/email-gate/lane-b/metrics',
    { preHandler: [requireAuth] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const userId = request.user?.id
      const tenantId = request.tenantId || request.user?.tenant_id
      if (!userId || !tenantId) return reply.status(401).send({ error: 'Unauthorized' })
      const scope = await emailGateScopeService.getScope({ tenantId, userId })
      const days = Number((request.query as Record<string, unknown> | undefined)?.days ?? 30)
      return reply.send(await emailGateLaneBService.getMetrics({ tenantId, userId, days, scope }))
    }
  )

  fastify.get(
    '/api/users/settings/email-gate/lane-b/drilldown',
    { preHandler: [requireAuth] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const userId = request.user?.id
      const tenantId = request.tenantId || request.user?.tenant_id
      if (!userId || !tenantId) return reply.status(401).send({ error: 'Unauthorized' })

      const parsed = laneBMetricDrilldownQuerySchema.safeParse(request.query ?? {})
      if (!parsed.success) {
        return reply
          .status(400)
          .send({ error: 'Invalid drilldown query', details: parsed.error.issues })
      }

      const scope = await emailGateScopeService.getScope({ tenantId, userId })
      return reply.send(
        await emailGateLaneBService.getMetricDrilldown({
          tenantId,
          userId,
          metricType: parsed.data.metric_type,
          metricValue: parsed.data.metric_value,
          limit: parsed.data.limit,
          scope,
        })
      )
    }
  )

  fastify.get(
    '/api/users/settings/email-gate/lane-b/items',
    { preHandler: [requireAuth] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const userId = request.user?.id
      const tenantId = request.tenantId || request.user?.tenant_id
      if (!userId || !tenantId) return reply.status(401).send({ error: 'Unauthorized' })
      const scope = await emailGateScopeService.getScope({ tenantId, userId })
      return reply.send({
        items: await emailGateLaneBService.listItems({ tenantId, userId, scope }),
      })
    }
  )

  fastify.get<{ Params: { emailId: string } }>(
    '/api/users/settings/email-gate/lane-b/items/:emailId',
    { preHandler: [requireAuth] },
    async (request, reply) => {
      const userId = request.user?.id
      const tenantId = request.tenantId || request.user?.tenant_id
      if (!userId || !tenantId) return reply.status(401).send({ error: 'Unauthorized' })
      return reply.send(
        await emailGateLaneBService.getItemDetail({
          tenantId,
          userId,
          messageId: request.params.emailId,
        })
      )
    }
  )

  fastify.post<{ Params: { emailId: string } }>(
    '/api/users/settings/email-gate/lane-b/preview/:emailId',
    { preHandler: [requireAuth] },
    async (request, reply) => {
      const userId = request.user?.id
      const tenantId = request.tenantId || request.user?.tenant_id
      if (!userId || !tenantId) return reply.status(401).send({ error: 'Unauthorized' })
      const settingsOverride = laneBSettingsSchema.partial().safeParse(request.body)
      if (!settingsOverride.success && request.body) {
        return reply.status(400).send({
          error: 'Invalid preview settings payload',
          details: settingsOverride.error.issues,
        })
      }
      const base = await emailGateLaneBService.getSettings({ tenantId, userId })
      const merged = emailGateLaneBService.normalizeSettings({
        ...base,
        ...(settingsOverride.data || {}),
      })
      return reply.send({
        preview: await emailGateLaneBService.previewSemantic({
          tenantId,
          userId,
          messageId: request.params.emailId,
          settings: merged,
        }),
      })
    }
  )

  fastify.post<{ Params: { emailId: string } }>(
    '/api/users/settings/email-gate/lane-b/replay/:emailId',
    { preHandler: [requireAuth, requireWorkspaceEmailGateAdmin] },
    async (request, reply) => {
      const userId = request.user?.id
      const tenantId = request.tenantId || request.user?.tenant_id
      if (!userId || !tenantId) return reply.status(401).send({ error: 'Unauthorized' })
      return reply.send({
        persisted: await emailGateLaneBService.persistSemantic({
          tenantId,
          userId,
          messageId: request.params.emailId,
        }),
      })
    }
  )

  fastify.post(
    '/api/users/settings/email-gate/lane-b/replay-batch',
    { preHandler: [requireAuth, requireWorkspaceEmailGateAdmin] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const userId = request.user?.id
      const tenantId = request.tenantId || request.user?.tenant_id
      if (!userId || !tenantId) return reply.status(401).send({ error: 'Unauthorized' })

      const scope = await emailGateScopeService.getScope({ tenantId, userId })
      const messages = await emailGateScopeService.getScopedMessages({ tenantId, userId, scope })
      const currentLaneAHash = emailGateLaneAService.getConfigHash(
        emailGateLaneAService.getEffectiveSettings(
          await emailGateLaneAService.getSettings({ tenantId, userId })
        )
      )
      const currentLaneBHash = emailGateLaneBService.getConfigHash(
        emailGateLaneBService.getEffectiveSettings(
          await emailGateLaneBService.getSettings({ tenantId, userId })
        )
      )
      let spamChecked = 0
      let spamFailed = 0
      let laneAReplayed = 0
      let replayed = 0
      let skipped = 0
      let failed = 0

      for (const message of messages) {
        try {
          if (message.spam_state !== 'done') {
            await emailGateLaneAService.replaySpamCheck({ tenantId, userId, messageId: message.id })
            const spamResult = await runSpamCheckNow({
              tenantId,
              messageId: message.id,
              workerId: `email-gate-batch-b-${Date.now()}`,
            })
            if (!spamResult.success) {
              spamFailed += 1
              continue
            }
            spamChecked += 1
          }

          const laneADetail = await emailGateLaneAService.getItemDetail({
            tenantId,
            userId,
            messageId: message.id,
          })
          const laneAQualification = laneADetail.qualification as Record<string, unknown> | null
          if (!laneAQualification || laneAQualification.config_hash !== currentLaneAHash) {
            await emailGateLaneAService.persistQualification({
              tenantId,
              userId,
              messageId: message.id,
            })
            laneAReplayed += 1
          }

          const laneBDetail = await emailGateLaneBService.getItemDetail({
            tenantId,
            userId,
            messageId: message.id,
          })
          const semantic = laneBDetail.semantic as Record<string, unknown> | null
          // Failure rows carry the current hash too — never skip them as current.
          if (
            scope.only_stale &&
            semantic &&
            semantic.config_hash === currentLaneBHash &&
            !isSemanticFailureStatus(semantic.semantic_status)
          ) {
            skipped += 1
            continue
          }

          await emailGateLaneBService.persistSemantic({ tenantId, userId, messageId: message.id })
          replayed += 1
        } catch {
          failed += 1
        }
      }

      return reply.send({
        scope,
        totals: {
          matched: messages.length,
          spam_checked: spamChecked,
          spam_failed: spamFailed,
          lane_a_replayed: laneAReplayed,
          replayed,
          skipped,
          failed,
        },
        config_hash: currentLaneBHash,
      })
    }
  )

  fastify.post(
    '/api/users/settings/email-gate/full-run',
    { preHandler: [requireAuth, requireWorkspaceEmailGateAdmin] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const userId = request.user?.id
      const tenantId = request.tenantId || request.user?.tenant_id
      if (!userId || !tenantId) return reply.status(401).send({ error: 'Unauthorized' })

      const scope = await emailGateScopeService.getScope({ tenantId, userId })
      const messages = await emailGateScopeService.getScopedMessages({ tenantId, userId, scope })
      const laneASettings = emailGateLaneAService.getEffectiveSettings(
        await emailGateLaneAService.getSettings({ tenantId, userId })
      )
      const laneBSettings = emailGateLaneBService.getEffectiveSettings(
        await emailGateLaneBService.getSettings({ tenantId, userId })
      )
      const laneCHash = emailGateLaneCService.getConfigHash(
        await emailGateLaneCService.getSettings({ tenantId, userId })
      )
      const laneAHash = emailGateLaneAService.getConfigHash(laneASettings)
      const laneBHash = emailGateLaneBService.getConfigHash(laneBSettings)

      let spamChecked = 0
      let spamFailed = 0
      let laneAReplayed = 0
      let laneASkipped = 0
      let laneAFailed = 0
      let laneBReplayed = 0
      let laneBSkipped = 0
      let laneBFailed = 0

      for (const message of messages) {
        try {
          if (message.spam_state !== 'done') {
            await emailGateLaneAService.replaySpamCheck({ tenantId, userId, messageId: message.id })
            const spamResult = await runSpamCheckNow({
              tenantId,
              messageId: message.id,
              workerId: `email-gate-full-${Date.now()}`,
            })
            if (!spamResult.success) {
              spamFailed += 1
              continue
            }
            spamChecked += 1
          }

          const laneADetail = await emailGateLaneAService.getItemDetail({
            tenantId,
            userId,
            messageId: message.id,
          })
          const laneAQualification = laneADetail.qualification as Record<string, unknown> | null
          const laneANeedsRun = !laneAQualification || laneAQualification.config_hash !== laneAHash
          if (!scope.only_stale || laneANeedsRun) {
            await emailGateLaneAService.persistQualification({
              tenantId,
              userId,
              messageId: message.id,
            })
            laneAReplayed += 1
          } else {
            laneASkipped += 1
          }

          const laneBDetail = await emailGateLaneBService.getItemDetail({
            tenantId,
            userId,
            messageId: message.id,
          })
          const semantic = laneBDetail.semantic as Record<string, unknown> | null
          const laneBNeedsRun =
            !semantic ||
            semantic.config_hash !== laneBHash ||
            isSemanticFailureStatus(semantic.semantic_status)
          const currentLaneA = (
            await emailGateLaneAService.getItemDetail({
              tenantId,
              userId,
              messageId: message.id,
            })
          ).qualification as Record<string, unknown> | null
          const gateDecision = String(currentLaneA?.gate_decision || '')
          if (!['keep_low', 'keep_normal', 'keep_high'].includes(gateDecision)) {
            laneBSkipped += 1
            continue
          }
          if (!scope.only_stale || laneBNeedsRun) {
            await emailGateLaneBService.persistSemantic({ tenantId, userId, messageId: message.id })
            laneBReplayed += 1
          } else {
            laneBSkipped += 1
          }
        } catch {
          laneBFailed += 1
        }
      }

      const readiness = await emailGateLaneCService.getReadiness({ tenantId, userId, scope })
      let laneCAction: 'skipped' | 'trained' | 'published' | 'not_ready' = 'skipped'
      let laneCModelId: string | null = null

      if ((readiness as any).ready) {
        const publishedModels = await emailGateLaneCService.listModels({ tenantId })
        const currentPublished = publishedModels.find((model: any) => model.status === 'published')
        const currentLaneCSettings = await emailGateLaneCService.getSettings({ tenantId, userId })
        const currentConfigPayload = JSON.stringify({ settings: currentLaneCSettings, scope })
        const publishedConfigPayload = currentPublished
          ? JSON.stringify((currentPublished as any).config_json ?? null)
          : null

        if (
          !scope.only_stale ||
          !currentPublished ||
          publishedConfigPayload !== currentConfigPayload
        ) {
          const model = await emailGateLaneCService.train({ tenantId, userId, scope })
          const validated = await emailGateLaneCService.validateModel({
            tenantId,
            modelId: model.id,
          })
          const published =
            validated.status === 'failed'
              ? validated
              : await emailGateLaneCService.publishModel({ tenantId, modelId: model.id })
          laneCAction = validated.status === 'failed' ? 'trained' : 'published'
          laneCModelId = published.id
        } else {
          laneCAction = 'skipped'
          laneCModelId = currentPublished?.id || null
        }
      } else {
        laneCAction = 'not_ready'
      }

      return reply.send({
        scope,
        config_hashes: {
          lane_a: laneAHash,
          lane_b: laneBHash,
          lane_c: laneCHash,
        },
        totals: {
          matched: messages.length,
          spam_checked: spamChecked,
          spam_failed: spamFailed,
          lane_a_replayed: laneAReplayed,
          lane_a_skipped: laneASkipped,
          lane_a_failed: laneAFailed,
          lane_b_replayed: laneBReplayed,
          lane_b_skipped: laneBSkipped,
          lane_b_failed: laneBFailed,
        },
        lane_c: {
          action: laneCAction,
          model_id: laneCModelId,
          readiness,
        },
      })
    }
  )

  fastify.get(
    '/api/users/settings/email-gate/lane-c',
    { preHandler: [requireAuth] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const userId = request.user?.id
      const tenantId = request.tenantId || request.user?.tenant_id
      if (!userId || !tenantId) return reply.status(401).send({ error: 'Unauthorized' })
      const settings = await emailGateLaneCService.getSettings({ tenantId, userId })
      return reply.send({
        settings,
        defaults: emailGateLaneCService.getDefaultSettings(),
        config_version: emailGateLaneCService.getConfigVersion(),
        config_hash: emailGateLaneCService.getConfigHash(settings),
      })
    }
  )

  fastify.patch(
    '/api/users/settings/email-gate/lane-c',
    { preHandler: [requireAuth] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const userId = request.user?.id
      const tenantId = request.tenantId || request.user?.tenant_id
      if (!userId || !tenantId) return reply.status(401).send({ error: 'Unauthorized' })

      const parsed = laneCSettingsSchema.partial().safeParse(request.body)
      if (!parsed.success) {
        return reply
          .status(400)
          .send({ error: 'Invalid settings payload', details: parsed.error.issues })
      }

      const settings = await emailGateLaneCService.saveSettings({
        tenantId,
        userId,
        settings: parsed.data,
      })
      return reply.send({
        settings,
        config_version: emailGateLaneCService.getConfigVersion(),
        config_hash: emailGateLaneCService.getConfigHash(settings),
      })
    }
  )

  fastify.get(
    '/api/users/settings/email-gate/lane-c/runtime',
    { preHandler: [requireAuth] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const userId = request.user?.id
      const tenantId = request.tenantId || request.user?.tenant_id
      if (!userId || !tenantId) return reply.status(401).send({ error: 'Unauthorized' })
      return reply.send(await emailGateLaneCService.getRuntime({ tenantId, userId }))
    }
  )

  fastify.get(
    '/api/users/settings/email-gate/lane-c/readiness',
    { preHandler: [requireAuth] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const userId = request.user?.id
      const tenantId = request.tenantId || request.user?.tenant_id
      if (!userId || !tenantId) return reply.status(401).send({ error: 'Unauthorized' })
      const scope = await emailGateScopeService.getScope({ tenantId, userId })
      return reply.send(await emailGateLaneCService.getReadiness({ tenantId, userId, scope }))
    }
  )

  fastify.get(
    '/api/users/settings/email-gate/lane-c/models',
    { preHandler: [requireAuth] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const tenantId = request.tenantId || request.user?.tenant_id
      if (!tenantId) return reply.status(401).send({ error: 'Unauthorized' })
      return reply.send({ models: await emailGateLaneCService.listModels({ tenantId }) })
    }
  )

  fastify.get<{ Params: { modelId: string } }>(
    '/api/users/settings/email-gate/lane-c/models/:modelId',
    { preHandler: [requireAuth] },
    async (request, reply) => {
      const tenantId = request.tenantId || request.user?.tenant_id
      if (!tenantId) return reply.status(401).send({ error: 'Unauthorized' })
      const model = await emailGateLaneCService.getModelDetail({
        tenantId,
        modelId: request.params.modelId,
      })
      if (!model) return reply.status(404).send({ error: 'Model not found' })
      return reply.send({ model })
    }
  )

  fastify.post(
    '/api/users/settings/email-gate/lane-c/corpus-preview',
    { preHandler: [requireAuth] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const userId = request.user?.id
      const tenantId = request.tenantId || request.user?.tenant_id
      if (!userId || !tenantId) return reply.status(401).send({ error: 'Unauthorized' })
      const scope = await emailGateScopeService.getScope({ tenantId, userId })
      return reply.send(await emailGateLaneCService.previewCorpus({ tenantId, userId, scope }))
    }
  )

  fastify.post(
    '/api/users/settings/email-gate/lane-c/train',
    { preHandler: [requireAuth, requireWorkspaceEmailGateAdmin] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const userId = request.user?.id
      const tenantId = request.tenantId || request.user?.tenant_id
      if (!userId || !tenantId) return reply.status(401).send({ error: 'Unauthorized' })
      const scope = await emailGateScopeService.getScope({ tenantId, userId })
      return reply.send({
        model: await emailGateLaneCService.train({ tenantId, userId, scope }),
      })
    }
  )

  fastify.post(
    '/api/users/settings/email-gate/lane-c/replay-batch',
    { preHandler: [requireAuth, requireWorkspaceEmailGateAdmin] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const userId = request.user?.id
      const tenantId = request.tenantId || request.user?.tenant_id
      if (!userId || !tenantId) return reply.status(401).send({ error: 'Unauthorized' })

      const scope = await emailGateScopeService.getScope({ tenantId, userId })
      const readiness = await emailGateLaneCService.getReadiness({ tenantId, userId, scope })
      const currentLaneCSettings = await emailGateLaneCService.getSettings({ tenantId, userId })
      const currentLaneCHash = emailGateLaneCService.getConfigHash(currentLaneCSettings)
      let action: 'skipped' | 'trained' | 'published' | 'not_ready' = 'skipped'
      let modelId: string | null = null

      if ((readiness as any).ready) {
        const models = await emailGateLaneCService.listModels({ tenantId })
        const currentPublished = models.find((model: any) => model.status === 'published')
        const currentConfigPayload = JSON.stringify({ settings: currentLaneCSettings, scope })
        const publishedConfigPayload = currentPublished
          ? JSON.stringify((currentPublished as any).config_json ?? null)
          : null

        if (
          !scope.only_stale ||
          !currentPublished ||
          publishedConfigPayload !== currentConfigPayload
        ) {
          const trained = await emailGateLaneCService.train({ tenantId, userId, scope })
          const validated = await emailGateLaneCService.validateModel({
            tenantId,
            modelId: trained.id,
          })
          const published =
            validated.status === 'failed'
              ? validated
              : await emailGateLaneCService.publishModel({
                  tenantId,
                  modelId: trained.id,
                })
          action = validated.status === 'failed' ? 'trained' : 'published'
          modelId = published.id
        } else {
          action = 'skipped'
          modelId = currentPublished?.id || null
        }
      } else {
        action = 'not_ready'
      }

      return reply.send({
        scope,
        config_hash: currentLaneCHash,
        lane_c: {
          action,
          model_id: modelId,
          readiness,
        },
      })
    }
  )

  fastify.post<{ Params: { modelId: string } }>(
    '/api/users/settings/email-gate/lane-c/models/:modelId/validate',
    { preHandler: [requireAuth, requireWorkspaceEmailGateAdmin] },
    async (request, reply) => {
      const tenantId = request.tenantId || request.user?.tenant_id
      if (!tenantId) return reply.status(401).send({ error: 'Unauthorized' })
      return reply.send({
        model: await emailGateLaneCService.validateModel({
          tenantId,
          modelId: request.params.modelId,
        }),
      })
    }
  )

  fastify.post<{ Params: { modelId: string } }>(
    '/api/users/settings/email-gate/lane-c/models/:modelId/publish',
    { preHandler: [requireAuth, requireWorkspaceEmailGateAdmin] },
    async (request, reply) => {
      const tenantId = request.tenantId || request.user?.tenant_id
      if (!tenantId) return reply.status(401).send({ error: 'Unauthorized' })
      return reply.send({
        model: await emailGateLaneCService.publishModel({
          tenantId,
          modelId: request.params.modelId,
        }),
      })
    }
  )

  fastify.post<{ Params: { modelId: string } }>(
    '/api/users/settings/email-gate/lane-c/models/:modelId/archive',
    { preHandler: [requireAuth, requireWorkspaceEmailGateAdmin] },
    async (request, reply) => {
      const tenantId = request.tenantId || request.user?.tenant_id
      if (!tenantId) return reply.status(401).send({ error: 'Unauthorized' })
      return reply.send({
        model: await emailGateLaneCService.archiveModel({
          tenantId,
          modelId: request.params.modelId,
        }),
      })
    }
  )

  fastify.get(
    '/api/users/settings/email-gate/lane-d',
    { preHandler: [requireAuth] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const userId = request.user?.id
      const tenantId = request.tenantId || request.user?.tenant_id
      if (!userId || !tenantId) return reply.status(401).send({ error: 'Unauthorized' })
      const settings = await emailGateLaneDService.getSettings({ tenantId, userId })
      const [agents, mailboxes] = await Promise.all([
        emailGateLaneDService.listActiveAgents({ tenantId }),
        emailGateScopeService.listMailboxes({ tenantId, userId }),
      ])
      return reply.send({
        settings,
        effective_settings: emailGateLaneDService.getEffectiveSettings(settings),
        defaults: emailGateLaneDService.getDefaultSettings(),
        config_version: emailGateLaneDService.getConfigVersion(),
        config_hash: emailGateLaneDService.getConfigHash(settings),
        options: {
          active_agents: agents,
          sent_mailboxes: mailboxes,
        },
      })
    }
  )

  fastify.patch(
    '/api/users/settings/email-gate/lane-d',
    { preHandler: [requireAuth] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const userId = request.user?.id
      const tenantId = request.tenantId || request.user?.tenant_id
      if (!userId || !tenantId) return reply.status(401).send({ error: 'Unauthorized' })

      const parsed = laneDSettingsSchema.partial().safeParse(request.body)
      if (!parsed.success) {
        return reply
          .status(400)
          .send({ error: 'Invalid settings payload', details: parsed.error.issues })
      }

      const settings = await emailGateLaneDService.saveSettings({
        tenantId,
        userId,
        settings: parsed.data,
      })
      const [agents, mailboxes] = await Promise.all([
        emailGateLaneDService.listActiveAgents({ tenantId }),
        emailGateScopeService.listMailboxes({ tenantId, userId }),
      ])
      return reply.send({
        settings,
        effective_settings: emailGateLaneDService.getEffectiveSettings(settings),
        config_version: emailGateLaneDService.getConfigVersion(),
        config_hash: emailGateLaneDService.getConfigHash(settings),
        options: {
          active_agents: agents,
          sent_mailboxes: mailboxes,
        },
      })
    }
  )

  fastify.get(
    '/api/users/settings/email-gate/lane-d/runtime',
    { preHandler: [requireAuth] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const userId = request.user?.id
      const tenantId = request.tenantId || request.user?.tenant_id
      if (!userId || !tenantId) return reply.status(401).send({ error: 'Unauthorized' })
      return reply.send(await emailGateLaneDService.getRuntime({ tenantId, userId }))
    }
  )

  fastify.get(
    '/api/users/settings/email-gate/lane-d/metrics',
    { preHandler: [requireAuth] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const userId = request.user?.id
      const tenantId = request.tenantId || request.user?.tenant_id
      if (!userId || !tenantId) return reply.status(401).send({ error: 'Unauthorized' })
      const scope = await emailGateScopeService.getScope({ tenantId, userId })
      return reply.send(await emailGateLaneDService.getMetrics({ tenantId, userId, scope }))
    }
  )

  fastify.get<{
    Querystring: { metric_type: string; metric_value: string; limit?: number }
  }>(
    '/api/users/settings/email-gate/lane-d/drilldown',
    { preHandler: [requireAuth] },
    async (request, reply) => {
      const userId = request.user?.id
      const tenantId = request.tenantId || request.user?.tenant_id
      if (!userId || !tenantId) return reply.status(401).send({ error: 'Unauthorized' })
      const parsed = laneDMetricDrilldownQuerySchema.safeParse(request.query)
      if (!parsed.success) {
        return reply
          .status(400)
          .send({ error: 'Invalid drilldown query', details: parsed.error.issues })
      }
      const scope = await emailGateScopeService.getScope({ tenantId, userId })
      return reply.send(
        await emailGateLaneDService.getMetricDrilldown({
          tenantId,
          userId,
          scope,
          metricType: parsed.data.metric_type,
          metricValue: parsed.data.metric_value,
          limit: parsed.data.limit,
        })
      )
    }
  )

  fastify.get<{ Querystring: { limit?: number } }>(
    '/api/users/settings/email-gate/lane-d/items',
    { preHandler: [requireAuth] },
    async (request, reply) => {
      const userId = request.user?.id
      const tenantId = request.tenantId || request.user?.tenant_id
      if (!userId || !tenantId) return reply.status(401).send({ error: 'Unauthorized' })
      const scope = await emailGateScopeService.getScope({ tenantId, userId })
      return reply.send({
        items: await emailGateLaneDService.listItems({
          tenantId,
          userId,
          scope,
          limit: Number(request.query.limit || 100),
        }),
      })
    }
  )

  fastify.get<{ Params: { emailId: string } }>(
    '/api/users/settings/email-gate/lane-d/items/:emailId',
    { preHandler: [requireAuth] },
    async (request, reply) => {
      const userId = request.user?.id
      const tenantId = request.tenantId || request.user?.tenant_id
      if (!userId || !tenantId) return reply.status(401).send({ error: 'Unauthorized' })
      return reply.send(
        await emailGateLaneDService.getItemDetail({
          tenantId,
          userId,
          messageId: request.params.emailId,
        })
      )
    }
  )

  fastify.post<{ Params: { emailId: string } }>(
    '/api/users/settings/email-gate/lane-d/preview/:emailId',
    { preHandler: [requireAuth] },
    async (request, reply) => {
      const userId = request.user?.id
      const tenantId = request.tenantId || request.user?.tenant_id
      if (!userId || !tenantId) return reply.status(401).send({ error: 'Unauthorized' })
      const scope = await emailGateScopeService.getScope({ tenantId, userId })
      return reply.send({
        preview: await emailGateLaneDService.previewDecision({
          tenantId,
          userId,
          messageId: request.params.emailId,
          scope,
        }),
      })
    }
  )

  fastify.post<{ Params: { emailId: string } }>(
    '/api/users/settings/email-gate/lane-d/replay/:emailId',
    { preHandler: [requireAuth, requireWorkspaceEmailGateAdmin] },
    async (request, reply) => {
      const userId = request.user?.id
      const tenantId = request.tenantId || request.user?.tenant_id
      if (!userId || !tenantId) return reply.status(401).send({ error: 'Unauthorized' })
      return reply.send({
        result: await emailGateLaneDService.persistDecision({
          tenantId,
          userId,
          messageId: request.params.emailId,
        }),
      })
    }
  )

  fastify.post(
    '/api/users/settings/email-gate/lane-d/replay-batch',
    { preHandler: [requireAuth, requireWorkspaceEmailGateAdmin] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const userId = request.user?.id
      const tenantId = request.tenantId || request.user?.tenant_id
      if (!userId || !tenantId) return reply.status(401).send({ error: 'Unauthorized' })
      const scope = await emailGateScopeService.getScope({ tenantId, userId })
      const messages = await emailGateScopeService.getScopedMessages({ tenantId, userId, scope })
      const settings = await emailGateLaneDService.getSettings({ tenantId, userId })
      const currentHash = emailGateLaneDService.getConfigHash(settings)

      let replayed = 0
      let skipped = 0
      let failed = 0
      for (const message of messages) {
        try {
          const detail = await emailGateLaneDService.getItemDetail({
            tenantId,
            userId,
            messageId: message.id,
          })
          const current = (detail.lane_d as Record<string, unknown> | null) || null
          if (scope.only_stale && current && current.config_hash === currentHash) {
            skipped += 1
            continue
          }
          await emailGateLaneDService.persistDecision({
            tenantId,
            userId,
            messageId: message.id,
            settings,
          })
          replayed += 1
        } catch {
          failed += 1
        }
      }

      return reply.send({
        scope,
        config_hash: currentHash,
        totals: {
          matched: messages.length,
          replayed,
          skipped,
          failed,
        },
      })
    }
  )
}
