import { createHash } from 'node:crypto'
import { sql, type Kysely, type RawBuilder } from 'kysely'
import type { Database } from '../config/database'

type WakePayload = Record<string, any>
type WakeEvent = { id: string; event_payload: WakePayload }

// Scheduling, binding and outcome queries need only this small envelope. Source data belongs
// in the detail row, including future source fields not yet known to this list.
const envelopeKeys = new Set([
  'trigger', 'origin', 'actor_type', 'execution_principal', 'local_time', 'time_zone',
  'time_zone_source', 'instant_utc', 'preferred_language', 'source_window_start',
  'scheduled_due_at', 'next_due_at', 'attempt', 'cadence_key', 'confirmation_deadline_at',
  'catch_up_slots', 'message_id', 'chat_turn_id', 'chat_notebook_ref',
  'proactive_format_version', 'preparation_timings', 'session_wake_cause',
  'admission_state', 'config_revision', 'outcome', 'completed_run_id', 'completed_at',
  'failure_code', 'last_enqueue_check_at',
])

/** Split the already rendered wake without changing any pinned model bytes. */
export function prepareProactiveWakeDetail(payload: WakePayload) {
  const wakeText = payload.proactive_instruction_text
  if (typeof wakeText !== 'string' || !wakeText.trim()) throw new Error('PROACTIVE_WAKE_TEXT_PIN_INVALID')
  const envelope: WakePayload = {}, detail: WakePayload = {}
  for (const [key, value] of Object.entries(payload)) {
    if (key === 'proactive_instruction_text') continue
    if (envelopeKeys.has(key)) envelope[key] = value
    else detail[key] = value
  }
  const sha256 = createHash('sha256').update(JSON.stringify({ detail, wake_text: wakeText }), 'utf8').digest('hex')
  const information = Object.hasOwn(detail, 'information') ? detail.information : envelope.information
  // Bind as JSON text so node-postgres does not encode the array as a PostgreSQL array.
  const calendarJson = JSON.stringify(information?.calendar ?? [])
  return { payload: { ...envelope, wake_detail_ref: { sha256 } }, detail, calendarJson, wakeText, sha256 }
}

/** SQL consumers and the single-event reader share the same tenant-scoped resolver. */
export function proactiveWakeDetailSql(tenantId: RawBuilder<unknown>, eventId: RawBuilder<unknown>,
  payload: RawBuilder<unknown>): RawBuilder<WakePayload> {
  return sql<WakePayload>`public.read_proactive_wake_detail(${tenantId}::uuid, ${eventId}::uuid, ${payload})`
}

/** Old inline wakes are returned untouched; a broken new reference is an explicit error. */
export async function readProactiveWakeDetail(db: Kysely<Database>, tenantId: string,
  event: WakeEvent): Promise<WakePayload> {
  if (!Object.hasOwn(event.event_payload, 'wake_detail_ref')) return event.event_payload
  const result = await sql<{ payload: WakePayload }>`SELECT ${proactiveWakeDetailSql(
    sql`${tenantId}`, sql`${event.id}`, sql`${JSON.stringify(event.event_payload)}::jsonb`,
  )} AS payload`.execute(db)
  if (!result.rows[0]?.payload) throw new Error('PROACTIVE_WAKE_DETAIL_UNAVAILABLE')
  return result.rows[0].payload
}
