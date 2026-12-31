-- Demo shares one authorized workspace. Only execution belongs to a deployment.
-- Leave every application policy, tenant proof, source ACL and approval check in force.
SET LOCAL lock_timeout = '2s';
SET LOCAL search_path = pg_catalog, public;

CREATE OR REPLACE FUNCTION public.demo_hot_chat_allowed(tenant uuid, actor uuid, admitting boolean)
RETURNS boolean LANGUAGE sql STABLE PARALLEL SAFE SECURITY DEFINER SET search_path = pg_catalog AS $fn$
  SELECT session_user IN ('sara_demo_hot','sara_demo_hot_ops')
    AND tenant = public.app_current_tenant_id() AND actor = public.app_current_user_id()
    AND EXISTS (SELECT FROM public.demo_hot_chat_activation a
      WHERE a.singleton AND a.generation = public.demo_hot_chat_generation()
        AND (NOT admitting OR a.phase = 'open'))
$fn$;

-- Fence the activated process on writes. A historical conversation or an existing
-- session can have a different authoring deployment from its next turn.
CREATE OR REPLACE FUNCTION public.demo_hot_chat_guard() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $guard$
DECLARE a public.demo_hot_chat_activation%ROWTYPE;
BEGIN
  SELECT * INTO a FROM public.demo_hot_chat_activation
    WHERE singleton AND generation::text=current_setting('sara.hot_generation',true)
      AND release_sha=current_setting('sara.hot_release_sha',true) FOR SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'HOT_CHAT_RELEASE_FENCED' USING ERRCODE='42501';
  END IF;
  IF TG_OP='DELETE' THEN RETURN OLD; END IF;
  IF TG_TABLE_NAME='chat_turn' THEN
    IF NEW.demo_hot_generation IS DISTINCT FROM a.generation OR
       (TG_OP='UPDATE' AND OLD.demo_hot_generation IS DISTINCT FROM a.generation) OR
       (TG_OP='INSERT' AND a.phase<>'open') THEN
      RAISE EXCEPTION 'HOT_CHAT_RELEASE_FENCED' USING ERRCODE='42501';
    END IF;
    IF TG_OP='UPDATE' AND OLD.demo_hot_request_key IS NOT NULL AND
       NEW.demo_hot_request_key IS DISTINCT FROM OLD.demo_hot_request_key THEN
      RAISE EXCEPTION 'HOT_CHAT_INTENT_CHANGED' USING ERRCODE='42501';
    END IF;
    IF TG_OP='INSERT' OR (NEW.status='queued' AND (OLD.status<>'queued'
        OR NEW.queue_job_id IS DISTINCT FROM OLD.queue_job_id)) THEN
      NEW.demo_dispatch_id := gen_random_uuid();
      NEW.queue_job_id := coalesce(NEW.queue_job_id,'ai_employee_chat_turn_'||NEW.id::text);
    ELSIF NEW.demo_dispatch_id IS DISTINCT FROM OLD.demo_dispatch_id THEN
      RAISE EXCEPTION 'HOT_CHAT_INTENT_CHANGED' USING ERRCODE='42501';
    END IF;
  END IF;
  RETURN NEW;
END
$guard$;

-- Retain parent identity checks under the invoker's RLS across releases.
CREATE OR REPLACE FUNCTION public.demo_hot_chat_parent() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog AS $parent$
BEGIN
  IF TG_TABLE_NAME='chat_messages' THEN
    PERFORM 1 FROM public.chat_threads t WHERE t.id=NEW.thread_id;
  ELSIF TG_TABLE_NAME='agent_session' THEN
    IF NEW.source_entity_type IS DISTINCT FROM 'chat_thread' THEN RETURN NEW; END IF;
    PERFORM 1 FROM public.chat_threads t WHERE t.id=NEW.source_entity_id AND t.tenant_id=NEW.tenant_id;
  ELSIF TG_TABLE_NAME='chat_turn' THEN
    PERFORM 1 FROM public.agent_session s JOIN public.chat_messages m
      ON m.thread_id=s.source_entity_id AND m.id=NEW.user_message_id AND m.role='user'
      WHERE s.tenant_id=NEW.tenant_id AND s.id=NEW.agent_session_id
        AND s.source_entity_type='chat_thread' AND s.source_entity_id=NEW.thread_id;
  ELSE
    PERFORM 1 FROM public.agent_session s WHERE s.tenant_id=NEW.tenant_id AND s.id=NEW.session_id;
  END IF;
  IF NOT FOUND THEN RAISE EXCEPTION 'HOT_CHAT_PARENT_DENIED' USING ERRCODE='42501'; END IF;
  RETURN NEW;
END
$parent$;

DO $workspace$
DECLARE rel text;
BEGIN
  FOREACH rel IN ARRAY ARRAY[
    'chat_threads','chat_messages','chat_runtime_bookkeeping_outbox','agent_session',
    'agent_session_run','agent_session_step','agent_session_pending_event','agent_session_event',
    'agent_session_progress_event','agent_session_context_block','agent_session_wait','agent_session_ask','action_log'
  ] LOOP
    EXECUTE format('DROP POLICY demo_chat_read ON public.%I',rel);
    EXECUTE format('DROP POLICY demo_chat_insert ON public.%I',rel);
    EXECUTE format('DROP POLICY demo_chat_update ON public.%I',rel);
    EXECUTE format('DROP POLICY demo_chat_delete ON public.%I',rel);
  END LOOP;
  FOREACH rel IN ARRAY ARRAY['prepared_job','ai_knowledge_job','memory_firewall_job','subject_last_contact',
    'agent_subprocess_dispatch','agent_subprocess_result','agent_subprocess_late_result',
    'activity_events','activity_event_ingest_key','outbound_draft','outbound_send','outbound_send_attempt',
    'tool_broker_write_command','chat_user_approval']
  LOOP
    EXECUTE format('DROP POLICY demo_chat_no_insert ON public.%I',rel);
    EXECUTE format('DROP POLICY demo_chat_no_update ON public.%I',rel);
    EXECUTE format('DROP POLICY demo_chat_no_delete ON public.%I',rel);
  END LOOP;
END
$workspace$;

-- Both systems can read history. Only the originating deployment may claim or
-- finish a turn, or consume its pending input. Shared general jobs remain shared.
ALTER POLICY demo_chat_read ON public.chat_turn USING (
  demo_hot_generation=(SELECT public.demo_hot_chat_generation())
  OR status IN ('completed','cancelled','failed','stopped'));
CREATE POLICY demo_chat_pending_delivery ON public.agent_session_pending_event AS RESTRICTIVE
  FOR ALL TO PUBLIC USING (event_type<>'chat.message.created' OR processed_at IS NOT NULL
    OR demo_hot_generation=(SELECT public.demo_hot_chat_generation()))
  WITH CHECK (event_type<>'chat.message.created' OR demo_hot_generation=(SELECT public.demo_hot_chat_generation()));

DROP FUNCTION public.demo_hot_source_session();
DROP FUNCTION public.demo_hot_private_source();
