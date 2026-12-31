import { heartbeatEmailScope, listDebugEmailRowsPage } from '../db/repositories/emailMessage'
import { hydrateEmailMessageRaw } from '../services/EmailMessageRawService'
import { FastifyInstance } from 'fastify'

import { z } from 'zod'
import { getDatabase } from '../config/database'
import { requireAuth } from '../middleware/auth'

const debugEmailsQuerySchema = z.object({
  after: z.string().optional(),
  limit: z.coerce.number().int().min(1).max(1000).optional(),
  offset: z.coerce.number().int().min(0).optional(),
  q: z.string().trim().max(300).optional(),
  include_deleted: z.coerce.boolean().optional(),
  include_body: z.coerce.boolean().optional(),
  include_raw: z.coerce.boolean().optional(),
})

export async function debugEmailsRoutes(fastify: FastifyInstance): Promise<void> {
  fastify.get(
    '/api/debug/emails',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['Debug'],
        summary: 'Inspect tenant email_message rows with runtime and Email Gate statuses',
      },
    },
    async (request, reply) => {
      const tenantId = request.user?.tenant_id || request.tenantId
      const userId = request.user?.id
      if (!tenantId || !userId) {
        return reply.status(401).send({ error: 'Unauthorized' })
      }

      const query = debugEmailsQuerySchema.parse(request.query || {})
      const limit = query.limit ?? 200
      const offset = query.offset ?? 0
      const includeDeleted = query.include_deleted ?? false
      const includeBody = query.include_body ?? false
      const includeRaw = query.include_raw ?? false
      const q = query.q && query.q.length > 0 ? query.q : null

      const db = getDatabase()

      const baseRows: Awaited<ReturnType<typeof listDebugEmailRowsPage>>['rows'] = []
      let after: string | null = query.after ?? null
      let countRow: { count: number } | undefined
      do {
        const page = await listDebugEmailRowsPage(heartbeatEmailScope(tenantId, db), {
          userId, includeDeleted, includeBody, includeRaw, q, offset, after, size: Math.min(500, limit - baseRows.length),
        })
        baseRows.push(...page.rows)
        countRow = page.count
        after = page.next
      } while (after && baseRows.length < limit)

      if (includeRaw) {
        for (const row of baseRows) await hydrateEmailMessageRaw(db, tenantId, row)
      }

      const emailIds = baseRows.map((row) => row.id)
      const [laneARows, laneBRows, laneDRows] = await Promise.all([
        getLatestRowsForEmails(db, 'email_qualification', tenantId, emailIds),
        getLatestRowsForEmails(db, 'email_semantic', tenantId, emailIds),
        getLatestRowsForEmails(db, 'email_lane_d_result', tenantId, emailIds),
      ])

      const bestHatIds = laneBRows.map((row) => row.best_hat_id).filter(Boolean) as string[]
      const finalHatIds = laneDRows.map((row) => row.final_hat_id).filter(Boolean) as string[]
      const recommendedAgentIds = laneDRows
        .map((row) => row.recommended_agent_id)
        .filter(Boolean) as string[]

      const [hatNameMap, agentNameMap] = await Promise.all([
        getHatNames(db, tenantId, [...new Set([...bestHatIds, ...finalHatIds])]),
        getAgentNames(db, tenantId, [...new Set(recommendedAgentIds)]),
      ])

      const laneAByEmailId = new Map(laneARows.map((row) => [row.email_id, row]))
      const laneBByEmailId = new Map(laneBRows.map((row) => [row.email_id, row]))
      const laneDByEmailId = new Map(laneDRows.map((row) => [row.email_id, row]))

      const total = Number(countRow?.count ?? 0)
      const rows = baseRows.map((row) => {
        const laneA = laneAByEmailId.get(row.id)
        const laneB = laneBByEmailId.get(row.id)
        const laneD = laneDByEmailId.get(row.id)
        const relationshipSignals = toRecord(laneD?.relationship_signals_json)
        const decisionTrace = toRecord(laneD?.decision_trace_json)

        return {
          ...row,
          lane_a: laneA
            ? {
                gate_decision: laneA.gate_decision,
                bulk_band: (toRecord(laneA.mailbox_context_json)?.bulk_band as string) ?? null,
                trust_score: laneA.trust_score,
                trust_status: laneA.trust_status,
                relevance_hint_score: laneA.relevance_hint_score,
                priority_hint: laneA.priority_hint,
                extraction_status: laneA.extraction_status,
                dedup_status: laneA.dedup_status,
                language: laneA.language,
                salvage_candidate_flag: laneA.salvage_candidate_flag,
                rspamd_score: laneA.rspamd_score,
                rspamd_action: laneA.rspamd_action,
                processed_at: laneA.processed_at,
                config_hash: laneA.config_hash,
                reasons: laneA.reason_codes_json,
              }
            : null,
          lane_b: laneB
            ? {
                semantic_status: laneB.semantic_status,
                semantic_relevance_score: laneB.semantic_relevance_score,
                route_decision: laneB.route_decision,
                best_hat_id: laneB.best_hat_id,
                best_hat_name: laneB.best_hat_id
                  ? (hatNameMap.get(laneB.best_hat_id) ?? null)
                  : null,
                best_hat_score: laneB.best_hat_score,
                cluster_status: laneB.cluster_status,
                assigned_cluster_uuid: laneB.assigned_cluster_uuid,
                cluster_similarity: laneB.cluster_similarity,
                topic_model_version_id: laneB.topic_model_version_id,
                processed_at: laneB.processed_at,
                config_hash: laneB.config_hash,
                semantic_tags: laneB.semantic_tags_json,
                components: laneB.semantic_relevance_components_json,
              }
            : null,
          lane_d: laneD
            ? {
                decision_status: laneD.decision_status,
                final_hat_id: laneD.final_hat_id,
                final_hat_name: laneD.final_hat_id
                  ? (hatNameMap.get(laneD.final_hat_id) ?? null)
                  : null,
                final_hat_score: laneD.final_hat_score,
                urgency_score: laneD.urgency_score,
                urgency_band: laneD.urgency_band,
                importance_score: laneD.importance_score,
                importance_band: laneD.importance_band,
                recommended_agent_id: laneD.recommended_agent_id,
                recommended_agent_name: laneD.recommended_agent_id
                  ? (agentNameMap.get(laneD.recommended_agent_id) ?? null)
                  : null,
                takeover_status: laneD.takeover_status,
                takeover_confidence: laneD.takeover_confidence,
                processed_at: laneD.processed_at,
                config_hash: laneD.config_hash,
                relationship_score:
                  typeof relationshipSignals.relationship_score === 'number'
                    ? relationshipSignals.relationship_score
                    : null,
                prior_outbound_count:
                  typeof relationshipSignals.prior_outbound_count === 'number'
                    ? relationshipSignals.prior_outbound_count
                    : null,
                reciprocal_thread_count:
                  typeof relationshipSignals.reciprocal_thread_count === 'number'
                    ? relationshipSignals.reciprocal_thread_count
                    : null,
                sender_known:
                  typeof relationshipSignals.sender_known === 'boolean'
                    ? relationshipSignals.sender_known
                    : null,
                relationship_signals: relationshipSignals,
                decision_trace: decisionTrace,
                top_hat_candidates: laneD.top_hat_candidates_json,
                takeover_reasons: laneD.takeover_reasons_json,
              }
            : null,
        }
      })

      return reply.send({
        meta: {
          total,
        next: after,
          limit,
          offset,
          returned: rows.length,
          include_deleted: includeDeleted,
          include_body: includeBody,
          include_raw: includeRaw,
          query: q,
        },
        rows,
      })
    }
  )
}

type GateTableName = 'email_qualification' | 'email_semantic' | 'email_lane_d_result'

async function getLatestRowsForEmails(
  db: ReturnType<typeof getDatabase>,
  tableName: GateTableName,
  tenantId: string,
  emailIds: string[]
) {
  if (emailIds.length === 0) return []
  const rows = await db
    .selectFrom(tableName)
    .selectAll()
    .where('tenant_id', '=', tenantId)
    .where('email_id', 'in', emailIds)
    .orderBy('processed_at', 'desc')
    .orderBy('created_at', 'desc')
    .execute()

  const seen = new Set<string>()
  const latest: Array<any> = []
  for (const row of rows) {
    if (seen.has(row.email_id)) continue
    seen.add(row.email_id)
    latest.push(row)
  }
  return latest
}

async function getHatNames(
  db: ReturnType<typeof getDatabase>,
  tenantId: string,
  hatIds: string[]
): Promise<Map<string, string>> {
  if (hatIds.length === 0) return new Map()
  const rows = await db
    .selectFrom('hats')
    .select(['id', 'name'])
    .where('tenant_id', '=', tenantId)
    .where('id', 'in', hatIds)
    .execute()
  return new Map(rows.map((row) => [row.id, row.name]))
}

async function getAgentNames(
  db: ReturnType<typeof getDatabase>,
  tenantId: string,
  agentIds: string[]
): Promise<Map<string, string>> {
  if (agentIds.length === 0) return new Map()
  const rows = await db
    .selectFrom('agent')
    .select(['id', 'name', 'display_name'])
    .where('tenant_id', '=', tenantId)
    .where('id', 'in', agentIds)
    .execute()
  return new Map(rows.map((row) => [row.id, row.display_name || row.name || row.id]))
}

function toRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}
