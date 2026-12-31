// Read the exact Hot delivery binding, never content or knowledge. One statement per authority check.
// executionOwnership/delivery.ts validates the envelope. Lease and commit checks stay independent.
import { sql, type Kysely, type Selectable } from 'kysely'
import type { ChatThreadTable, ChatTurnTable, Database } from '../../config/database'
import { chatTurnOwnership } from './chatSource'

type Identity = Readonly<{ tenantId: string; turnId: string }>
type Turn = Pick<Selectable<ChatTurnTable>, 'id' | 'tenant_id' | 'user_message_id' | 'thread_id'
  | 'requested_by_user_id' | 'agent_id' | 'agent_session_id' | 'agent_loop_version' | 'status'
  | 'queue_job_id' | 'active_run_id' | 'final_message_id' | 'cancel_requested_at'>
type Thread = Pick<Selectable<ChatThreadTable>, 'id' | 'tenant_id' | 'owner_user_id' | 'visibility'
  | 'is_archived' | 'category' | 'external_key'>
type Binding = Turn & {
  demo_hot_generation: number
  demo_dispatch_id: string
  pending_id: string
  release_sha: string
  thread: Thread
}

export async function readHotDispatchBinding(db: Kysely<Database>, key: Identity) {
  const { rows } = await sql<Binding>`
    SELECT t.id, t.tenant_id, t.user_message_id, t.thread_id, t.requested_by_user_id,
           t.agent_id, t.agent_session_id, t.agent_loop_version, t.status, t.queue_job_id,
           t.active_run_id, t.final_message_id, t.cancel_requested_at, t.demo_hot_generation,
           t.demo_dispatch_id, e.id AS pending_id, current_setting('sara.hot_release_sha', true) AS release_sha,
           json_build_object('id', h.id, 'tenant_id', h.tenant_id, 'owner_user_id', h.owner_user_id,
             'visibility', h.visibility, 'is_archived', h.is_archived,
             'category', h.category, 'external_key', h.external_key) AS thread
    FROM public.chat_turn AS t
    INNER JOIN public.chat_threads AS h
      ON (h.tenant_id, h.id) = (t.tenant_id, t.thread_id)
    INNER JOIN public.agent_session AS s
      ON (s.tenant_id, s.id, s.agent_id, s.agent_loop_version) =
         (t.tenant_id, t.agent_session_id, t.agent_id, t.agent_loop_version)
     AND s.session_type = 'chat' AND s.source_entity_type = 'chat_thread' AND s.source_entity_id = h.id
    INNER JOIN public.agent_session_pending_event AS e
      ON e.tenant_id = t.tenant_id AND e.session_id = s.id AND e.event_type = 'chat.message.created'
     AND e.processed_at IS NULL AND e.event_payload->>'message_id' = t.user_message_id::text
     AND e.event_payload->>'chat_turn_id' = t.id::text
    WHERE t.tenant_id = ${key.tenantId}::uuid AND t.id = ${key.turnId}::uuid
      AND t.requested_by_user_id = public.app_current_user_id() AND t.tenant_id = public.app_current_tenant_id()
      AND ${chatTurnOwnership}
  `.execute(db)
  const turn = rows[0]
  if (rows.length !== 1 || !turn?.queue_job_id || !turn.agent_session_id) {
    throw new Error('HOT_CHAT_DISPATCH_NOT_OWNED')
  }
  return Object.freeze({ ...turn, thread: Object.freeze(turn.thread),
    queue_job_id: turn.queue_job_id, agent_session_id: turn.agent_session_id })
}
