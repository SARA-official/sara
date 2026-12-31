-- Schema V1: indexes for foreign keys whose delete/update checks scanned whole tables.
-- Additive only. No column, row, grant, owner, RLS policy or existing data is changed.
-- Measured 2026-12-12 on Demo: deleting 4,237 test units and 4,246 test threads ran for over an hour because
-- these referencing columns had no leading index (agent_session_run 711 MB, chat_messages 172 MB,
-- atomic_unit_transition 91k rows, chat_turn, tool_broker_session). Partial where the column is nullable.
-- Demo got these first with CREATE INDEX CONCURRENTLY; IF NOT EXISTS makes this file a no-op there.
SET LOCAL lock_timeout = '2s';
SET LOCAL search_path TO 'pg_catalog', 'public', 'pg_temp';

CREATE INDEX IF NOT EXISTS idx_agent_session_run_chat_turn_fk ON public.agent_session_run USING btree (chat_turn_id) WHERE chat_turn_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_chat_messages_chat_turn_fk ON public.chat_messages USING btree (chat_turn_id) WHERE chat_turn_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_chat_messages_superseded_by_fk ON public.chat_messages USING btree (superseded_by_message_id) WHERE superseded_by_message_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_au_transition_new_head_fk ON public.atomic_unit_transition USING btree (tenant_id, workspace_key, new_head_unit_id, new_head_assessment_id) WHERE new_head_unit_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_au_transition_prior_head_fk ON public.atomic_unit_transition USING btree (tenant_id, workspace_key, prior_head_unit_id, prior_head_assessment_id) WHERE prior_head_unit_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_au_materialization_assessment_fk ON public.atomic_unit_materialization_operation USING btree (tenant_id, workspace_key, unit_id, assessment_id);
CREATE INDEX IF NOT EXISTS idx_au_head_current_assessment_fk ON public.atomic_unit_head USING btree (tenant_id, workspace_key, current_unit_id, current_assessment_id) WHERE current_unit_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_chat_turn_thread_fk ON public.chat_turn USING btree (thread_id);
CREATE INDEX IF NOT EXISTS idx_chat_turn_user_message_fk ON public.chat_turn USING btree (user_message_id) WHERE user_message_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_chat_turn_final_message_fk ON public.chat_turn USING btree (final_message_id) WHERE final_message_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_tool_broker_session_thread_fk ON public.tool_broker_session USING btree (chat_thread_id) WHERE chat_thread_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_tool_broker_session_turn_fk ON public.tool_broker_session USING btree (origin_chat_turn_id) WHERE origin_chat_turn_id IS NOT NULL;
