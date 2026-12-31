-- Preserve chat-message content and dependents; deletion is reversible for 30 days.
SET LOCAL lock_timeout = '2s';
SET LOCAL search_path = pg_catalog, public, pg_temp;
ALTER TABLE public.chat_messages
  ADD COLUMN deleted_at timestamptz,
  ADD COLUMN deleted_by uuid,
  ADD COLUMN purge_at timestamptz,
  ADD COLUMN deletion_reason text;

-- Reuse the existing notification/invalidation authority for source lifecycle changes.
CREATE OR REPLACE FUNCTION public.chat_stream_source_projection_v1(p_table text, p_row jsonb)
RETURNS jsonb LANGUAGE plpgsql IMMUTABLE SET search_path = pg_catalog, public AS $$
DECLARE receipt jsonb; eligible boolean;
BEGIN
  IF p_row IS NULL OR p_row = 'null'::jsonb THEN RETURN NULL; END IF;
  CASE p_table
    WHEN 'chat_threads' THEN
      RETURN jsonb_build_array(p_row->'id', p_row->'tenant_id', p_row->'owner_user_id',
        p_row->'visibility', p_row->'is_archived');
    WHEN 'chat_messages' THEN
      RETURN jsonb_build_object('source', jsonb_build_array(p_row->'id', p_row->'thread_id',
        p_row->'role', p_row->'created_at', p_row->'content', p_row->'ai_context_enabled',
        p_row->'superseded_by_message_id', p_row->'deleted_at'), 'references', jsonb_build_array(p_row->'sources', p_row->'used_snippets'));
    WHEN 'object_ref' THEN
      IF p_row->>'object_type' NOT IN ('chat_thread', 'chat_turn', 'chat_message') THEN RETURN NULL; END IF;
      RETURN jsonb_build_array(p_row->'tenant_id', p_row->'object_type', p_row->'object_id',
        p_row->'no_ai_usage', p_row->'deleted_at', p_row->'source_kind', p_row->'source_provider',
        p_row->'creator_user_id', p_row->'visibility_scope', p_row->'privacy_flags');
    WHEN 'user_roles' THEN
      IF p_row->>'role' NOT IN ('admin', 'user') THEN RETURN NULL; END IF;
      -- Both accepted roles grant the same source predicate. An admin->user update alone
      -- must not interrupt a still-authorized stream.
      RETURN jsonb_build_array(p_row->'tenant_id', p_row->'user_id');
    WHEN 'chat_turn' THEN
      eligible := p_row->>'status' IN ('queued', 'dispatching', 'running')
        AND p_row->>'final_message_id' IS NULL AND p_row->>'cancel_requested_at' IS NULL;
      RETURN jsonb_build_array(p_row->'id', p_row->'tenant_id', p_row->'thread_id',
        p_row->'user_message_id', p_row->'agent_session_id', p_row->'agent_id',
        p_row->'requested_by_user_id', eligible);
    WHEN 'agent_session' THEN
      RETURN jsonb_build_array(p_row->'id', p_row->'tenant_id', p_row->'agent_id',
        p_row->'session_type', p_row->'source_entity_type', p_row->'source_entity_id');
    WHEN 'agent_session_pending_event' THEN
      IF coalesce(p_row->>'dedupe_key', '') NOT LIKE 'chat:user_message:%' THEN RETURN NULL; END IF;
      receipt := p_row #> '{event_payload,chat_feedback}';
      eligible := coalesce(receipt->>'state' = 'running' OR (
        receipt->>'state' = 'complete' AND receipt #>> '{feedback,kind}' = 'lean_ready'
        AND receipt #>> '{feedback,conversation_hash}' = receipt #>> '{decision,feedback,conversation_hash}'), false);
      -- The decision is independently source-bound. Its normal Utility tail can complete
      -- without changing the scope/decision or withdrawing Lean eligibility.
      RETURN jsonb_build_array(p_row->'tenant_id', p_row->'session_id', p_row->'dedupe_key',
        receipt->'schema', receipt->'scope', receipt->'decision', eligible);
    ELSE RAISE EXCEPTION 'Unregistered chat stream source' USING ERRCODE = '42501';
  END CASE;
END;
$$;
