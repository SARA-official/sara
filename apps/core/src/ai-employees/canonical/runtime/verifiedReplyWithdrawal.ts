// Confirm a lost replacement receipt on the failure path only. This module never
// retries a provider call, writes an answer, or treats a visible prefix as final.
import { isDeepStrictEqual } from 'node:util'
import { sql } from 'kysely'
import type { Database, getDatabase } from '../../../config/database'

export class UnconfirmedReplyWithdrawal extends Error {
  readonly code = 'CHAT_REPLY_STREAM_REPLACE_FAILED'
  constructor() {
    super('The visible draft could not be withdrawn.')
    this.name = 'UnconfirmedReplyWithdrawal'
  }
}

export async function confirmedReplyWithdrawal(
  db: ReturnType<typeof getDatabase>, id: string, payload: Record<string, unknown>,
): Promise<boolean> {
  const { tenant_id: tenant, session_id: session, run_id: run } = payload
  if (payload.kind !== 'reply_stream_replaced' || typeof tenant !== 'string' ||
      typeof session !== 'string' || typeof run !== 'string') return false
  const store = db.withTables<{ agent_session_progress_event_archive: Database['agent_session_progress_event'] }>()
  const rows = (table: 'agent_session_progress_event' | 'agent_session_progress_event_archive' | 'agent_session_pending_event') =>
    store.selectFrom(table).select('event_payload').where('id', '=', id)
      .where('tenant_id', '=', tenant).where('session_id', '=', session)
      .where('event_type', '=', 'chat.progress').where('merge_key', '=', 'chat.reply.stream')
      .where(sql<boolean>`event_payload ->> 'run_id' = ${run}`)
  const matches = await rows('agent_session_progress_event').unionAll(rows('agent_session_progress_event_archive'))
    .unionAll(rows('agent_session_pending_event')).execute()
  return matches.length > 0 && matches.every(row => isDeepStrictEqual(row.event_payload, payload))
}
