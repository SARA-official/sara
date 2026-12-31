-- A background session is both a source of authorized history and an executor.
-- Read its verified binding and completed records only. Leave UPDATE, INSERT,
-- DELETE, locking, unprocessed work and all other execution policies unchanged.
SET LOCAL lock_timeout='2s';
CREATE FUNCTION public.demo_hot_private_source()
RETURNS TABLE(source_session uuid, source_thread uuid, source_agent uuid)
LANGUAGE plpgsql STABLE PARALLEL SAFE SECURITY INVOKER SET search_path=pg_catalog AS $fn$
DECLARE
  tenant uuid;
  actor uuid;
BEGIN
  -- Regular readers do not need any new grants to evaluate a PUBLIC policy.
  IF session_user NOT IN ('sara_demo_hot','sara_demo_hot_ops') THEN RETURN; END IF;
  tenant := public.app_current_tenant_id();
  actor := public.app_current_user_id();
  IF public.demo_hot_chat_allowed(tenant,actor,false) IS NOT TRUE THEN RETURN; END IF;
  RETURN QUERY
    SELECT (u.value->>'session_id')::uuid,t.id,t.assigned_agent_id
    FROM public.user_settings u JOIN public.chat_threads t ON t.tenant_id=u.tenant_id
      AND t.id::text=u.value->>'thread_id' AND t.assigned_agent_id::text=u.value->>'agent_id'
    WHERE u.tenant_id=tenant AND u.user_id=actor AND u.key='sara.proactive'
      AND u.value->>'session_id' ~ '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$'
      AND t.owner_user_id=actor AND t.visibility='private' AND NOT t.is_archived AND t.demo_hot_generation=0
      AND NOT EXISTS (SELECT FROM public.object_ref o WHERE o.tenant_id=tenant AND o.object_type='chat_thread'
        AND o.object_id=t.id AND (o.no_ai_usage OR o.deleted_at IS NOT NULL));
END $fn$;
ALTER FUNCTION public.demo_hot_private_source() OWNER TO sara_migration_admin;
GRANT EXECUTE ON FUNCTION public.demo_hot_private_source() TO PUBLIC;

ALTER POLICY demo_chat_read ON public.agent_session USING (
  demo_hot_generation=(SELECT public.demo_hot_chat_generation()) OR (
    demo_hot_generation=0 AND session_type='chat' AND source_entity_type='chat_thread'
    AND tenant_id=(SELECT public.app_current_tenant_id())
    AND (id,source_entity_id,agent_id) IN (SELECT * FROM public.demo_hot_private_source())
  )
);
-- The private-source reader above deliberately never scans agent_session.
-- This second invoker checks the actual matching session under that policy.
CREATE FUNCTION public.demo_hot_source_session() RETURNS uuid
LANGUAGE plpgsql STABLE PARALLEL SAFE SECURITY INVOKER SET search_path=pg_catalog AS $fn$
BEGIN
  IF session_user NOT IN ('sara_demo_hot','sara_demo_hot_ops') THEN RETURN NULL; END IF;
  RETURN (SELECT s.id FROM public.demo_hot_private_source() b JOIN public.agent_session s
    ON s.id=b.source_session AND s.source_entity_id=b.source_thread AND s.agent_id=b.source_agent
    WHERE s.tenant_id=public.app_current_tenant_id() AND s.demo_hot_generation=0
      AND s.session_type='chat' AND s.source_entity_type='chat_thread');
END $fn$;
ALTER FUNCTION public.demo_hot_source_session() OWNER TO sara_migration_admin;
GRANT EXECUTE ON FUNCTION public.demo_hot_source_session() TO PUBLIC;

ALTER POLICY demo_chat_read ON public.agent_session_pending_event USING (
  demo_hot_generation=(SELECT public.demo_hot_chat_generation()) OR (
    demo_hot_generation=0 AND processed_at IS NOT NULL AND session_id=(SELECT public.demo_hot_source_session())
    AND tenant_id=(SELECT public.app_current_tenant_id())
    AND (event_type='proactive.wakeup' OR (event_type='proactive.topic' AND disposition='record_only'
      AND event_payload->>'schema'='sara.topic.v1'))
  )
);
