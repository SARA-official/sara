-- A chat search asks for every word hit whether its message or conversation is withheld. Each question went to the
-- table for one row: on Demo about 2,000 scattered pages per search, 2 ms each when they are not in memory, and the
-- ranking ran into its 10 second budget. This index holds everything that question and the row policies read.
CREATE INDEX CONCURRENTLY IF NOT EXISTS object_ref_chat_rights_idx
  ON public.object_ref (tenant_id, object_type, object_id)
  INCLUDE (id, source_hash, visibility_scope, owner_user_id, deleted_at, no_ai_usage, work_capture_owner_id)
  WHERE object_type IN ('chat_message', 'chat_thread');
