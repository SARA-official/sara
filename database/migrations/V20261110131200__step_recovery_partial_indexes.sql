-- 21.10 load: step recovery (stepRecovery.ts recoverQueuedCanonicalChatFinalizerTails) scanned chat_turn/agent_session and
-- detoasted result_json for every row (23.6 s mean in the 10.11.2026 16:23-16:31Z window); the selective table action_log
-- (~147 rows source='chat' AND status='queued' AND result_json IS NULL) had no index. Additive partial indexes; they were
-- already created on Demo CONCURRENTLY at 17:35 (IF NOT EXISTS makes this migration idempotent).
SET LOCAL lock_timeout='5s';
CREATE INDEX IF NOT EXISTS idx_action_log_chat_queued_open
  ON public.action_log (tenant_id, agent_id, idempotency_key)
  WHERE source='chat' AND status='queued' AND result_json IS NULL;
CREATE INDEX IF NOT EXISTS idx_agent_session_step_chat_create_idem
  ON public.agent_session_step (tenant_id, core_engine_idempotency_key)
  WHERE tool_key='chat_message_create' AND status='completed' AND result_status='success' AND action_log_id IS NOT NULL;
