import type { Kysely } from 'kysely'
import type { Database } from '../../config/database'

const progressColumns = [
  'id', 'session_id', 'tenant_id', 'event_type', 'dedupe_key', 'merge_key',
  'event_payload', 'created_at', 'processed_at',
] as const

/** Complete, tenant-scoped history across the storage cutover; no copying or deleting old rows. */
export function chatProgressEvents(db: Kysely<Database>, tenantId: string) {
  const historyDb = db.withTables<{
    agent_session_progress_event_archive: Database['agent_session_progress_event']
  }>()
  const history = db.selectFrom('agent_session_pending_event')
    .select(progressColumns)
    .where('tenant_id', '=', tenantId)
    .where('event_type', '=', 'chat.progress')
    .unionAll(db.selectFrom('agent_session_progress_event')
      .select(progressColumns)
      .where('tenant_id', '=', tenantId))
    .unionAll(historyDb.selectFrom('agent_session_progress_event_archive')
      .select(progressColumns)
      .where('tenant_id', '=', tenantId))
  return db.selectFrom(history.as('chat_progress'))
}
