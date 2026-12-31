import { sql } from 'kysely'

/** Same tenant and thread resolution for source admission and inspection metadata.
 * The caller supplies public.object_ref ref and the current reader's visibility check. */
export const chatObjectThread = sql`
    LEFT JOIN public.chat_messages message ON ref.object_type = 'chat_message' AND message.id = ref.object_id
    LEFT JOIN public.agent_session_run run ON ref.object_type = 'chat_run' AND run.tenant_id = ref.tenant_id AND run.id = ref.object_id
    LEFT JOIN public.chat_turn turn ON turn.tenant_id = ref.tenant_id
      AND turn.id = CASE ref.object_type WHEN 'chat_turn' THEN ref.object_id WHEN 'chat_run' THEN run.chat_turn_id END
    LEFT JOIN public.chat_threads thread ON thread.tenant_id = ref.tenant_id
      AND thread.id = CASE ref.object_type WHEN 'chat_thread' THEN ref.object_id WHEN 'chat_message' THEN message.thread_id ELSE turn.thread_id END`
