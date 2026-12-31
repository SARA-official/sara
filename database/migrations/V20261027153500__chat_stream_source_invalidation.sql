-- H4: committed source/permission changes revoke an active, fully authorized Lean stream.
-- No authority or message content travels in NOTIFY. The existing SQL checks remain the
-- provider/commit boundaries; notifications only withdraw a process-local continuity flag.
SET LOCAL lock_timeout = '2s';
SET LOCAL search_path = pg_catalog, public, pg_temp;

CREATE FUNCTION public.chat_stream_source_projection_v1(p_table text, p_row jsonb)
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
        p_row->'superseded_by_message_id'), 'references', jsonb_build_array(p_row->'sources', p_row->'used_snippets'));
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
ALTER FUNCTION public.chat_stream_source_projection_v1(text, jsonb) OWNER TO sara_migration_admin;
REVOKE ALL ON FUNCTION public.chat_stream_source_projection_v1(text, jsonb)
  FROM PUBLIC, anon, authenticated, service_role, sara_app;

CREATE FUNCTION public.chat_stream_source_changed_v1() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE old_row jsonb; new_row jsonb; old_projection jsonb; new_projection jsonb;
  source_row jsonb; hint jsonb; mapped_tenant uuid; context_only boolean := false;
BEGIN
  IF TG_TABLE_SCHEMA <> 'public' OR TG_TABLE_NAME NOT IN ('chat_threads', 'chat_messages',
    'object_ref', 'user_roles', 'chat_turn', 'agent_session', 'agent_session_pending_event') THEN
    RAISE EXCEPTION 'Unregistered chat stream source trigger' USING ERRCODE = '42501';
  END IF;
  IF TG_OP <> 'INSERT' THEN old_row := to_jsonb(OLD); END IF;
  IF TG_OP <> 'DELETE' THEN new_row := to_jsonb(NEW); END IF;
  old_projection := public.chat_stream_source_projection_v1(TG_TABLE_NAME, old_row);
  new_projection := public.chat_stream_source_projection_v1(TG_TABLE_NAME, new_row);
  IF old_projection IS NOT DISTINCT FROM new_projection THEN RETURN NULL; END IF;
  IF TG_TABLE_NAME = 'chat_messages' AND TG_OP = 'UPDATE' THEN
    context_only := old_projection->'source' IS NOT DISTINCT FROM new_projection->'source';
  END IF;
  -- PostgreSQL itself coalesces identical channel/payload hints within the transaction.
  -- Emit both identities on a move; rollback/savepoint rollback never releases a hint.
  FOR source_row IN SELECT value FROM jsonb_array_elements(jsonb_build_array(old_row, new_row))
    WHERE value <> 'null'::jsonb
  LOOP
    IF public.chat_stream_source_projection_v1(TG_TABLE_NAME, source_row) IS NULL THEN CONTINUE; END IF;
    mapped_tenant := (source_row->>'tenant_id')::uuid;
    CASE TG_TABLE_NAME
      WHEN 'chat_threads' THEN
        hint := jsonb_build_object('kind', 'thread', 'thread_id', source_row->>'id');
      WHEN 'chat_messages' THEN
        -- chat_messages has no tenant column. The only lookup is its thread primary key.
        -- During a cascading thread delete, a null tenant still carries exact thread/message
        -- identities; subscribers never treat it as permission or select another source.
        SELECT thread.tenant_id INTO mapped_tenant FROM public.chat_threads thread
          WHERE thread.id = (source_row->>'thread_id')::uuid;
        hint := jsonb_build_object('kind', 'message', 'thread_id', source_row->>'thread_id',
          'message_id', source_row->>'id', 'created_at', source_row->>'created_at',
          'role', source_row->>'role', 'context_only', context_only,
          'historical_candidate', (source_row->>'role' IN ('user', 'assistant')
            AND source_row->>'superseded_by_message_id' IS NULL));
      WHEN 'object_ref' THEN
        hint := jsonb_build_object('kind', 'object_ref', 'object_type', source_row->>'object_type',
          'object_id', source_row->>'object_id');
      WHEN 'user_roles' THEN
        hint := jsonb_build_object('kind', 'member', 'user_id', source_row->>'user_id');
      WHEN 'chat_turn' THEN
        hint := jsonb_build_object('kind', 'turn', 'turn_id', source_row->>'id');
      WHEN 'agent_session' THEN
        hint := jsonb_build_object('kind', 'session', 'session_id', source_row->>'id');
      WHEN 'agent_session_pending_event' THEN
        hint := jsonb_build_object('kind', 'receipt', 'session_id', source_row->>'session_id',
          'dedupe_key', source_row->>'dedupe_key');
    END CASE;
    PERFORM pg_catalog.pg_notify('sara_chat_stream_source_changed',
      (jsonb_build_object('v', 1, 'tenant_id', mapped_tenant) || hint)::text);
  END LOOP;
  RETURN NULL;
END;
$$;
ALTER FUNCTION public.chat_stream_source_changed_v1() OWNER TO sara_migration_admin;
REVOKE ALL ON FUNCTION public.chat_stream_source_changed_v1()
  FROM PUBLIC, anon, authenticated, service_role, sara_app;

DO $$
DECLARE source_name text;
BEGIN
  FOREACH source_name IN ARRAY ARRAY['chat_threads', 'chat_messages', 'object_ref',
    'user_roles', 'chat_turn', 'agent_session', 'agent_session_pending_event'] LOOP
    EXECUTE format('CREATE TRIGGER chat_stream_source_changed_v1 '
      'AFTER INSERT OR UPDATE OR DELETE ON public.%I FOR EACH ROW '
      'EXECUTE FUNCTION public.chat_stream_source_changed_v1()', source_name);
  END LOOP;
END;
$$;
