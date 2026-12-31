import * as agentSessionRepository from '../db/repositories/agentSession'
import { sql, type Kysely } from 'kysely'
import type { Database } from '../config/database'
import { prepareProactiveWakeDetail } from './ProactiveWakeDetail'

// Old inline wakes measured 40 MB in the owner tenant. Drain ten per heartbeat instead of
// loading that history into Core at once; remaining_inline exposes the unfinished backlog.
// Failed-admission envelopes have neither text nor a message; they remain inline as envelope_only.
const archiveBatchSize = 10
const archiveAgeMs = 7 * 24 * 60 * 60 * 1000

/** Relocate completed payloads, including previous B sessions, without deleting an event. */
export async function archiveProactiveWakeDetails(db: Kysely<Database>, tenantId: string,
  now = new Date()): Promise<{ archived: number; remaining_inline: number; envelope_only: number; original_unavailable: number }> {
  const cutoff = new Date(now.getTime() - archiveAgeMs)
  const eligible = (reader: Kysely<Database>) => reader.selectFrom('agent_session_pending_event')
    .where('tenant_id', '=', tenantId)
    .where('event_type', '=', 'proactive.wakeup')
    .where('processed_at', '<', cutoff)
    .where(sql<boolean>`NOT (event_payload ? 'wake_detail_ref')`)
  const countPending = (reader: Kysely<Database>) => eligible(reader).select([
    sql<string>`count(*) FILTER (WHERE event_payload ?| array['proactive_instruction_text', 'message_id'])`.as('remaining_inline'),
    sql<string>`count(*) FILTER (WHERE NOT (event_payload ?| array['proactive_instruction_text', 'message_id']))`.as('envelope_only'),
  ]).executeTakeFirstOrThrow()

  // The tenant-wide counts are the complete receipt when no detail is eligible.
  // Never reuse a count to claim work. Recheck under row locks and recount after a nonempty read.
  const pending = await countPending(db)
  if (Number(pending.remaining_inline) === 0) {
    return { archived: 0, remaining_inline: 0, envelope_only: Number(pending.envelope_only), original_unavailable: 0 }
  }
  return db.transaction().execute(async trx => {
    const wakes = await eligible(trx).where(sql<boolean>`event_payload ?| array['proactive_instruction_text', 'message_id']`)
      .select(['id', 'session_id', 'event_payload', 'created_at'])
      .orderBy('processed_at').orderBy('id').limit(archiveBatchSize)
      .forUpdate().skipLocked().execute()
    const unavailable: string[] = []
    let archived = 0
    for (const wake of wakes) {
      let payload = wake.event_payload as Record<string, any>
      // Pre-pin wakes still use their legacy instruction projection. Preserve the original
      // system message bytes in storage without adding a format version or changing that path.
      if (payload.proactive_format_version === undefined && !Object.hasOwn(payload, 'proactive_instruction_text')) {
        if (typeof payload.message_id !== 'string') { unavailable.push(wake.id); continue }
        const original = await agentSessionRepository.readProactiveArchivedOriginal(agentSessionRepository.agentSessionScope(tenantId, trx), { sessionId: wake.session_id, messageId: payload.message_id })
        if (!original?.content?.trim()) { unavailable.push(wake.id); continue }
        payload = { ...payload, proactive_instruction_text: original.content }
      }
      if (typeof payload.proactive_instruction_text !== 'string' || !payload.proactive_instruction_text.trim()) {
        unavailable.push(wake.id); continue
      }
      const stored = prepareProactiveWakeDetail(payload)
      await trx.insertInto('proactive_wake_detail').values({
        wake_id: wake.id, tenant_id: tenantId, detail: stored.detail,
        calendar: stored.calendarJson,
        wake_text: stored.wakeText, detail_sha256: stored.sha256, created_at: wake.created_at,
      }).execute()
      await trx.updateTable('agent_session_pending_event')
        .set({ event_payload: stored.payload })
        .where('tenant_id', '=', tenantId).where('id', '=', wake.id).execute()
      archived++
    }
    const remaining = await countPending(trx)
    if (unavailable.length > 0) console.error('[Proactive wake detail archive original unavailable]', { tenant_id: tenantId, wake_ids: unavailable })
    return { archived, remaining_inline: Number(remaining.remaining_inline), envelope_only: Number(remaining.envelope_only), original_unavailable: unavailable.length }
  })
}
