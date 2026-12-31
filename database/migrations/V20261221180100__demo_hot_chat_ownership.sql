-- A Hot login can only own work from its activated Demo generation. The LOGIN
-- role survives SET ROLE and SECURITY DEFINER calls. Never infer ownership from
-- an HTTP header, title, user-selected test marker, sha or GUC alone.
SET LOCAL lock_timeout = '2s';
SET LOCAL search_path = pg_catalog, public;

CREATE TABLE public.demo_hot_chat_activation (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  generation integer NOT NULL CHECK (generation > 0),
  release_sha text NOT NULL CHECK (release_sha ~ '^[0-9a-f]{40}$'),
  tenant_id uuid NOT NULL,
  owner_user_id uuid NOT NULL,
  phase text NOT NULL CHECK (phase IN ('open','draining'))
);
ALTER TABLE public.demo_hot_chat_activation OWNER TO sara_migration_admin;
ALTER TABLE public.demo_hot_chat_activation ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.demo_hot_chat_activation FORCE ROW LEVEL SECURITY;
REVOKE ALL ON public.demo_hot_chat_activation FROM PUBLIC, anon, authenticated, service_role, sara_app, sara_platform_admin;
CREATE POLICY demo_hot_control_owner ON public.demo_hot_chat_activation TO sara_migration_admin
  USING (true) WITH CHECK (true);

-- Zero denotes every existing regular job. A dormant/stale Hot process sees NULL,
-- never zero. No owner, workspace or build is exposed by this function.
CREATE FUNCTION public.demo_hot_chat_generation() RETURNS integer
LANGUAGE sql STABLE PARALLEL SAFE SECURITY DEFINER SET search_path = pg_catalog AS $fn$
  SELECT CASE WHEN session_user NOT IN ('sara_demo_hot','sara_demo_hot_ops') THEN 0
    ELSE (SELECT generation FROM public.demo_hot_chat_activation
          WHERE singleton AND generation::text=current_setting('sara.hot_generation',true)
            AND release_sha=current_setting('sara.hot_release_sha',true)) END
$fn$;
ALTER FUNCTION public.demo_hot_chat_generation() OWNER TO sara_migration_admin;
GRANT EXECUTE ON FUNCTION public.demo_hot_chat_generation() TO PUBLIC;

-- Preserve the existing LOGIN-only admin branch exactly. The second branch
-- requires the controlled ops login, deliberate role selection and live release.
CREATE OR REPLACE FUNCTION public.app_is_platform_admin() RETURNS boolean
LANGUAGE sql STABLE PARALLEL SAFE AS $fn$
  SELECT CASE WHEN session_user::text OPERATOR(pg_catalog.=) 'sara_demo_hot_ops' THEN
      current_user::text OPERATOR(pg_catalog.=) 'sara_platform_admin'
        AND public.demo_hot_chat_generation() IS NOT NULL
    ELSE session_user::text OPERATOR(pg_catalog.=) 'sara_platform_admin' END
$fn$;

-- Only an existing authorized principal can use the deployed workspace.
CREATE FUNCTION public.demo_hot_chat_allowed(tenant uuid, actor uuid, admitting boolean) RETURNS boolean
LANGUAGE sql STABLE PARALLEL SAFE SECURITY DEFINER SET search_path = pg_catalog AS $fn$
  SELECT session_user IN ('sara_demo_hot','sara_demo_hot_ops') AND EXISTS (
    SELECT FROM public.demo_hot_chat_activation a WHERE a.singleton
    AND a.generation=public.demo_hot_chat_generation() AND a.tenant_id=tenant
    AND a.owner_user_id=actor AND (NOT admitting OR a.phase='open'))
$fn$;
ALTER FUNCTION public.demo_hot_chat_allowed(uuid,uuid,boolean) OWNER TO sara_migration_admin;
REVOKE ALL ON FUNCTION public.demo_hot_chat_allowed(uuid,uuid,boolean) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.demo_hot_chat_allowed(uuid,uuid,boolean) TO sara_app;

-- Existing queued turn + pending event are the outbox. An attempt can reuse a
-- BullMQ ID after a resume. A distinct UUID fences stale callbacks.
ALTER TABLE public.chat_turn ADD COLUMN demo_dispatch_id uuid,
  ADD COLUMN demo_hot_request_key text;
CREATE UNIQUE INDEX demo_hot_chat_request_uq ON public.chat_turn(tenant_id,demo_hot_request_key)
  WHERE demo_hot_request_key IS NOT NULL;

-- Every Hot write takes a shared fence until COMMIT. Changing phase or generation
-- waits for the current transaction. Admission closes separately from draining.
CREATE FUNCTION public.demo_hot_chat_guard() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $guard$
DECLARE
  a public.demo_hot_chat_activation%ROWTYPE;
BEGIN
  SELECT * INTO a FROM public.demo_hot_chat_activation
    WHERE singleton AND generation::text=current_setting('sara.hot_generation',true)
      AND release_sha=current_setting('sara.hot_release_sha',true) FOR SHARE;
  IF NOT FOUND OR (TG_OP <> 'INSERT' AND OLD.demo_hot_generation IS DISTINCT FROM a.generation)
    OR (TG_OP <> 'DELETE' AND NEW.demo_hot_generation IS DISTINCT FROM a.generation) THEN
    RAISE EXCEPTION 'HOT_CHAT_RELEASE_FENCED' USING ERRCODE='42501';
  END IF;
  IF TG_OP='DELETE' THEN RETURN OLD; END IF;
  IF TG_TABLE_NAME='chat_messages' THEN
    IF NEW.role='user' AND TG_OP='INSERT' AND (a.phase<>'open' OR
       public.app_current_user_id() IS DISTINCT FROM a.owner_user_id OR
       NEW.message_params->>'origin' IS DISTINCT FROM 'lane_test') THEN
      RAISE EXCEPTION 'HOT_CHAT_USER_MESSAGE_DENIED' USING ERRCODE='42501';
    END IF;
  ELSE
    IF NEW.tenant_id IS DISTINCT FROM a.tenant_id THEN
      RAISE EXCEPTION 'HOT_CHAT_TENANT_DENIED' USING ERRCODE='42501';
    END IF;
    IF TG_TABLE_NAME='chat_threads' THEN
      IF NEW.visibility IS DISTINCT FROM 'private' OR NEW.owner_user_id IS DISTINCT FROM a.owner_user_id
        OR NEW.category IS NOT NULL OR NEW.external_key IS NOT NULL OR NEW.answer_variant_root_message_id IS NOT NULL
        OR (TG_OP='INSERT' AND (a.phase<>'open' OR public.app_current_user_id() IS DISTINCT FROM a.owner_user_id)) THEN
        RAISE EXCEPTION 'HOT_CHAT_THREAD_DENIED' USING ERRCODE='42501';
      END IF;
    ELSIF TG_TABLE_NAME='chat_turn' THEN
      IF NEW.requested_by_user_id IS DISTINCT FROM a.owner_user_id OR NEW.agent_session_id IS NULL
        OR (TG_OP='INSERT' AND a.phase<>'open') THEN
        RAISE EXCEPTION 'HOT_CHAT_TURN_DENIED' USING ERRCODE='42501';
      END IF;
      IF TG_OP='INSERT' OR (NEW.status='queued' AND (OLD.status<>'queued'
          OR NEW.queue_job_id IS DISTINCT FROM OLD.queue_job_id)) THEN
        NEW.demo_dispatch_id := gen_random_uuid();
        NEW.queue_job_id := coalesce(NEW.queue_job_id,'ai_employee_chat_turn_'||NEW.id::text);
      ELSIF NEW.demo_dispatch_id IS DISTINCT FROM OLD.demo_dispatch_id
         OR (OLD.demo_hot_request_key IS NOT NULL AND NEW.demo_hot_request_key IS DISTINCT FROM OLD.demo_hot_request_key) THEN
        RAISE EXCEPTION 'HOT_CHAT_INTENT_CHANGED' USING ERRCODE='42501';
      END IF;
    ELSIF TG_TABLE_NAME='agent_session' THEN
      IF NEW.session_type IS DISTINCT FROM 'chat' OR NEW.source_entity_type IS DISTINCT FROM 'chat_thread' THEN
        RAISE EXCEPTION 'HOT_CHAT_SESSION_DENIED' USING ERRCODE='42501';
      END IF;
    END IF;
  END IF;
  RETURN NEW;
END
$guard$;
ALTER FUNCTION public.demo_hot_chat_guard() OWNER TO sara_migration_admin;
REVOKE ALL ON FUNCTION public.demo_hot_chat_guard() FROM PUBLIC, anon, authenticated, service_role, sara_app;

-- Fast metadata-only constant default for existing rows. Change the default for
-- future writes separately. Never rewrite historical payloads or event tables.
-- Restrictive policies compose with existing tenant, principal and NoAI guards.
-- Ordinary source threads/messages remain available to authorized Hot readers.
DO $bind$
DECLARE
  rel text;
  owner_match text := 'demo_hot_generation = (SELECT public.demo_hot_chat_generation())';
  visible text;
BEGIN
  FOREACH rel IN ARRAY ARRAY[
    'chat_threads','chat_messages','chat_turn','chat_runtime_bookkeeping_outbox',
    'agent_session','agent_session_run','agent_session_step','agent_session_pending_event',
    'agent_session_event','agent_session_progress_event','agent_session_context_block',
    'agent_session_wait','agent_session_ask','action_log'
  ] LOOP
    EXECUTE format('ALTER TABLE public.%I ADD COLUMN demo_hot_generation integer NOT NULL DEFAULT 0',rel);
    EXECUTE format('ALTER TABLE public.%I ALTER COLUMN demo_hot_generation SET DEFAULT public.demo_hot_chat_generation()',rel);
    visible := CASE WHEN rel IN ('chat_threads','chat_messages')
      THEN '(demo_hot_generation=0 OR '||owner_match||')' ELSE owner_match END;
    EXECUTE format('CREATE POLICY demo_chat_read ON public.%I AS RESTRICTIVE FOR SELECT TO PUBLIC USING (%s)',rel,visible);
    EXECUTE format('CREATE POLICY demo_chat_insert ON public.%I AS RESTRICTIVE FOR INSERT TO PUBLIC WITH CHECK (%s)',rel,owner_match);
    EXECUTE format('CREATE POLICY demo_chat_update ON public.%I AS RESTRICTIVE FOR UPDATE TO PUBLIC USING (%s) WITH CHECK (%s)',rel,owner_match,owner_match);
    EXECUTE format('CREATE POLICY demo_chat_delete ON public.%I AS RESTRICTIVE FOR DELETE TO PUBLIC USING (%s)',rel,owner_match);
    EXECUTE format('CREATE TRIGGER demo_hot_chat_guard BEFORE INSERT OR UPDATE OR DELETE ON public.%I
      FOR EACH ROW WHEN (session_user IN (''sara_demo_hot'',''sara_demo_hot_ops''))
      EXECUTE FUNCTION public.demo_hot_chat_guard()',rel);
  END LOOP;
END
$bind$;

-- A foreign key can resolve a parent invisible through RLS. Check actual ownership
-- independently on all Hot writes. The parent queries run with the invoker's
-- existing tenant policies. Public SELECT of ordinary threads confers no write.
CREATE INDEX demo_hot_chat_recovery ON public.chat_turn(demo_hot_generation,tenant_id,created_at,id)
  WHERE demo_hot_generation>0 AND status IN ('queued','dispatching','running','background');
CREATE FUNCTION public.demo_hot_chat_parent() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog AS $parent$
BEGIN
  IF TG_TABLE_NAME='chat_messages' THEN
    PERFORM 1 FROM public.chat_threads t WHERE t.id=NEW.thread_id
      AND t.demo_hot_generation=NEW.demo_hot_generation;
  ELSIF TG_TABLE_NAME='agent_session' THEN
    PERFORM 1 FROM public.chat_threads t WHERE t.id=NEW.source_entity_id
      AND t.tenant_id=NEW.tenant_id AND t.demo_hot_generation=NEW.demo_hot_generation;
  ELSIF TG_TABLE_NAME='chat_turn' THEN
    PERFORM 1 FROM public.agent_session s JOIN public.chat_messages m
      ON m.thread_id=s.source_entity_id AND m.id=NEW.user_message_id AND m.role='user'
      AND m.demo_hot_generation=NEW.demo_hot_generation
      WHERE s.tenant_id=NEW.tenant_id AND s.id=NEW.agent_session_id
        AND s.source_entity_id=NEW.thread_id AND s.demo_hot_generation=NEW.demo_hot_generation;
  ELSE
    PERFORM 1 FROM public.agent_session s WHERE s.tenant_id=NEW.tenant_id
      AND s.id=NEW.session_id AND s.demo_hot_generation=NEW.demo_hot_generation;
  END IF;
  IF NOT FOUND THEN RAISE EXCEPTION 'HOT_CHAT_PARENT_DENIED' USING ERRCODE='42501'; END IF;
  RETURN NEW;
END
$parent$;
ALTER FUNCTION public.demo_hot_chat_parent() OWNER TO sara_migration_admin;
REVOKE ALL ON FUNCTION public.demo_hot_chat_parent() FROM PUBLIC, anon, authenticated, service_role, sara_app;
DO $parents$
DECLARE rel text;
BEGIN
  FOREACH rel IN ARRAY ARRAY['chat_messages','chat_turn','agent_session','agent_session_run',
    'agent_session_step','agent_session_event','agent_session_pending_event','agent_session_wait',
    'agent_session_ask','agent_session_progress_event','agent_session_context_block','chat_runtime_bookkeeping_outbox']
  LOOP
    EXECUTE format('CREATE TRIGGER demo_hot_chat_parent BEFORE INSERT OR UPDATE ON public.%I
      FOR EACH ROW WHEN (session_user IN (''sara_demo_hot'',''sara_demo_hot_ops''))
      EXECUTE FUNCTION public.demo_hot_chat_parent()',rel);
  END LOOP;
END
$parents$;

-- TEST cannot schedule ordinary work or reserve external business effects.
DO $effects$
DECLARE rel text;
BEGIN
  FOREACH rel IN ARRAY ARRAY['prepared_job','ai_knowledge_job','memory_firewall_job','subject_last_contact',
    'agent_subprocess_dispatch','agent_subprocess_result','agent_subprocess_late_result',
    'activity_events','activity_event_ingest_key','outbound_draft','outbound_send','outbound_send_attempt','tool_broker_write_command','chat_user_approval']
  LOOP
    EXECUTE format('CREATE POLICY demo_chat_no_insert ON public.%I AS RESTRICTIVE FOR INSERT TO PUBLIC
      WITH CHECK (session_user NOT IN (''sara_demo_hot'',''sara_demo_hot_ops''))',rel);
    EXECUTE format('CREATE POLICY demo_chat_no_update ON public.%I AS RESTRICTIVE FOR UPDATE TO PUBLIC
      USING (session_user NOT IN (''sara_demo_hot'',''sara_demo_hot_ops'')) WITH CHECK (session_user NOT IN (''sara_demo_hot'',''sara_demo_hot_ops''))',rel);
    EXECUTE format('CREATE POLICY demo_chat_no_delete ON public.%I AS RESTRICTIVE FOR DELETE TO PUBLIC
      USING (session_user NOT IN (''sara_demo_hot'',''sara_demo_hot_ops''))',rel);
  END LOOP;
END
$effects$;
