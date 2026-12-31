import { randomUUID } from 'crypto'
import { getDatabase } from '../config/database'
import { cohortBusinessStage, deriveTopic } from './communicationGrouping'

function toJson(value: unknown): any {
  return JSON.stringify(value)
}

function uniqueStrings(values: Array<string | null | undefined>): string[] {
  return Array.from(
    new Set(values.filter((value): value is string => Boolean(value && value.trim())))
  )
}

export class CommunicationCohortService {
  private db = getDatabase()

  async refreshForThread(input: {
    tenantId: string
    threadId: string
  }): Promise<{ cohortId: string | null }> {
    const { findCohortSourceThread, findCohortThreadMetrics } = await import('../db/repositories/emailMessage')
    const thread = await findCohortSourceThread(input.tenantId, input.threadId)

    if (!thread) return { cohortId: null }

    const participants = await this.db
      .selectFrom('thread_participant')
      .select(['contact_id', 'email_norm', 'is_primary'])
      .where('thread_id', '=', input.threadId)
      .execute()

    const primaryContactId =
      participants.find((row) => row.is_primary && row.contact_id)?.contact_id || null
    const contactIds = uniqueStrings(participants.map((row) => row.contact_id || null))
    const cohortKey = primaryContactId
      ? `contact:${primaryContactId}`
      : thread.primary_counterparty_domain
        ? `domain:${thread.primary_counterparty_domain}`
        : `thread:${input.threadId}`
    const cohortType = primaryContactId
      ? 'person'
      : thread.primary_counterparty_domain
        ? 'domain'
        : 'mixed'
    const dominantTopics = uniqueStrings([deriveTopic(thread.ai_summary)])

    const existing = await this.db
      .selectFrom('communication_cohort')
      .select(['id', 'thread_ids', 'contact_ids', 'message_count', 'thread_count'])
      .where('tenant_id', '=', input.tenantId)
      .where('cohort_key', '=', cohortKey)
      .executeTakeFirst()

    const nextThreadIds = uniqueStrings([
      ...(Array.isArray(existing?.thread_ids) ? existing!.thread_ids.map(String) : []),
      input.threadId,
    ])
    const nextContactIds = uniqueStrings([
      ...(Array.isArray(existing?.contact_ids) ? existing!.contact_ids.map(String) : []),
      ...contactIds,
    ])

    const threadRows = await findCohortThreadMetrics(input.tenantId, nextThreadIds)

    const messageCount = threadRows.reduce((sum, row) => sum + (row.message_count || 0), 0)
    const outboundRatio =
      threadRows.length > 0
        ? Number(
            (
              threadRows.reduce((sum, row) => sum + Number(row.outbound_ratio || 0), 0) /
              threadRows.length
            ).toFixed(4)
          )
        : null
    const avgLatency =
      threadRows.length > 0
        ? Number(
            (
              threadRows.reduce(
                (sum, row) => sum + Number(row.response_latency_avg_seconds || 0),
                0
              ) / threadRows.length
            ).toFixed(2)
          )
        : null

    const graphStrengthRows =
      nextContactIds.length > 0
        ? await this.db
            .selectFrom('participant_graph_edge')
            .select(['relationship_strength_score'])
            .where('tenant_id', '=', input.tenantId)
            .where((eb) =>
              eb.or([eb('node_a_id', 'in', nextContactIds), eb('node_b_id', 'in', nextContactIds)])
            )
            .limit(50)
            .execute()
        : []

    const graphStrength =
      graphStrengthRows.length > 0
        ? Number(
            (
              graphStrengthRows.reduce(
                (sum, row) => sum + Number(row.relationship_strength_score || 0),
                0
              ) / graphStrengthRows.length
            ).toFixed(2)
          )
        : 0

    const values = {
      tenant_id: input.tenantId,
      cohort_key: cohortKey,
      cohort_type: cohortType as 'person' | 'company' | 'mixed' | 'domain',
      primary_company_id: null,
      contact_ids: toJson(nextContactIds),
      thread_ids: toJson(nextThreadIds),
      first_seen_at: thread.first_message_at || thread.last_message_at || new Date(),
      last_seen_at: thread.last_message_at || thread.first_message_at || new Date(),
      thread_count: nextThreadIds.length,
      message_count: messageCount,
      outbound_ratio: outboundRatio,
      avg_response_latency: avgLatency,
      relationship_strength: Math.min(
        100,
        Number(
          (
            nextThreadIds.length * 10 +
            thread.message_count * 0.35 +
            contactIds.length * 8 +
            graphStrength * 0.45
          ).toFixed(2)
        )
      ),
      dominant_topics: toJson(dominantTopics),
      dominant_hat: null,
      dominant_business_stage: cohortBusinessStage(outboundRatio),
      updated_at: new Date(),
    }

    const row = await this.db
      .insertInto('communication_cohort')
      .values({
        id: randomUUID(),
        created_at: new Date(),
        ...values,
      })
      .onConflict((oc) => oc.columns(['tenant_id', 'cohort_key']).doUpdateSet(values))
      .returning('id')
      .executeTakeFirstOrThrow()

    return { cohortId: row.id }
  }
}

export const communicationCohortService = new CommunicationCohortService()
