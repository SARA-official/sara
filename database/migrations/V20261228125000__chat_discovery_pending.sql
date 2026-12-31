-- A mark is a request to check one turn, never a grant or an outcome.
-- Its generation changes even if the same source is reopened during admission.
SET LOCAL lock_timeout = '2s';
SET LOCAL search_path = pg_catalog, public;

ALTER TABLE public.semantic_source_admission_checkpoint
  ADD COLUMN chat_discovery_revision text;

CREATE TABLE public.chat_discovery_pending (
  tenant_id uuid NOT NULL,
  turn_id uuid NOT NULL,
  completed_at timestamptz NOT NULL,
  generation uuid NOT NULL DEFAULT gen_random_uuid(),
  history_only boolean NOT NULL DEFAULT false,
  PRIMARY KEY (tenant_id, turn_id),
  FOREIGN KEY (tenant_id, turn_id) REFERENCES public.chat_turn (tenant_id, id) ON DELETE CASCADE
);
ALTER TABLE public.chat_discovery_pending OWNER TO sara_migration_admin;
ALTER TABLE public.chat_discovery_pending ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.chat_discovery_pending FORCE ROW LEVEL SECURITY;
REVOKE ALL ON public.chat_discovery_pending FROM PUBLIC, anon, authenticated, service_role, sara_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.chat_discovery_pending TO sara_app;
-- The existing service_role can write all chat_turn rows and bypasses RLS.
-- Its source triggers need only the mark identity/time and UPSERT columns.
GRANT SELECT (tenant_id, turn_id, completed_at), INSERT (tenant_id, turn_id, completed_at),
  UPDATE (completed_at, generation, history_only) ON public.chat_discovery_pending TO service_role;

-- Inherit the referenced turn's tenant and deployment visibility, including mixed
-- releases on Demo. The worker must still re-read the full admission predicate.
CREATE POLICY chat_discovery_pending_visible_turn ON public.chat_discovery_pending
  FOR ALL TO sara_app USING (
    (tenant_id = (SELECT public.app_current_tenant_id()) OR (SELECT public.app_is_platform_admin()))
    AND EXISTS (SELECT 1 FROM public.chat_turn t
      WHERE t.tenant_id = chat_discovery_pending.tenant_id AND t.id = chat_discovery_pending.turn_id)
  );

-- Invoker rights keep source lookups and marks in the writer's existing RLS scope.
-- Look up a single indexed identity per event. Restore is owned by ChatService.
CREATE FUNCTION public.mark_chat_discovery_pending_v1() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, public AS $$
DECLARE
  target_tenant uuid;
  target_turn uuid;
  target_thread uuid;
  target_message uuid;
  target_final uuid;
  target_member uuid;
BEGIN
  IF TG_NAME = 'mark_chat_discovery_invalidated' THEN
    -- Discovery locks this mark because the reader of a completed turn may
    -- belong to another deployment and must not acquire its UPDATE authority.
    UPDATE public.chat_discovery_pending SET generation = gen_random_uuid()
    WHERE tenant_id = OLD.tenant_id AND turn_id = OLD.id;
    RETURN NULL;
  ELSIF TG_TABLE_NAME = 'chat_turn' THEN
    IF TG_OP = 'UPDATE' AND
       (OLD.status, OLD.terminal_reason, OLD.completed_at, OLD.cancel_requested_at,
        OLD.user_message_id, OLD.final_message_id, OLD.requested_by_user_id, OLD.thread_id)
       IS NOT DISTINCT FROM
       (NEW.status, NEW.terminal_reason, NEW.completed_at, NEW.cancel_requested_at,
        NEW.user_message_id, NEW.final_message_id, NEW.requested_by_user_id, NEW.thread_id)
    THEN RETURN NULL; END IF;
    INSERT INTO public.chat_discovery_pending (tenant_id, turn_id, completed_at)
    VALUES (NEW.tenant_id, NEW.id, NEW.completed_at)
    ON CONFLICT (tenant_id, turn_id) DO UPDATE
      SET generation = gen_random_uuid(), completed_at = EXCLUDED.completed_at, history_only = false;
    RETURN NULL;
  ELSIF TG_TABLE_NAME = 'chat_messages' THEN
    SELECT tenant_id INTO target_tenant FROM public.chat_threads WHERE id = NEW.thread_id;
    IF NEW.role = 'user' THEN target_message := NEW.id;
    ELSIF NEW.role = 'assistant' THEN target_final := NEW.id;
    ELSE RETURN NULL; END IF;
  ELSIF TG_TABLE_NAME = 'chat_threads' THEN
    target_tenant := NEW.tenant_id;
    target_thread := NEW.id;
  ELSIF TG_TABLE_NAME = 'user_roles' THEN
    IF TG_OP = 'UPDATE' AND OLD.role IN ('user', 'admin')
       AND (OLD.tenant_id, OLD.user_id) = (NEW.tenant_id, NEW.user_id)
    THEN RETURN NULL; END IF;
    target_tenant := NEW.tenant_id;
    target_member := NEW.user_id;
  ELSIF TG_TABLE_NAME = 'object_ref' THEN
    target_tenant := NEW.tenant_id;
    CASE NEW.object_type
      WHEN 'chat_turn' THEN target_turn := NEW.object_id;
      WHEN 'chat_thread' THEN target_thread := NEW.object_id;
      WHEN 'chat_message' THEN target_message := NEW.object_id;
      WHEN 'chat_run' THEN
        SELECT r.chat_turn_id INTO target_turn
        FROM public.agent_session_run r
        JOIN public.chat_messages m ON m.agent_session_run_id = r.id AND m.chat_turn_id = r.chat_turn_id
        JOIN public.chat_turn t ON t.id = r.chat_turn_id AND t.tenant_id = r.tenant_id AND t.final_message_id = m.id
        WHERE r.tenant_id = target_tenant AND r.id = NEW.object_id;
    END CASE;
  END IF;

  INSERT INTO public.chat_discovery_pending (tenant_id, turn_id, completed_at)
  WITH eligible AS NOT MATERIALIZED (
    SELECT t.tenant_id, t.id, t.completed_at, t.thread_id, t.user_message_id,
           t.final_message_id, t.requested_by_user_id
    FROM public.chat_turn t
    WHERE t.tenant_id = target_tenant
      AND t.status = 'completed' AND t.terminal_reason = 'assistant_reply_persisted'
      AND t.completed_at IS NOT NULL AND t.cancel_requested_at IS NULL
      AND t.requested_by_user_id IS NOT NULL AND t.final_message_id IS NOT NULL
  )
  SELECT tenant_id, id, completed_at FROM eligible WHERE target_turn IS NOT NULL AND id = target_turn
  UNION ALL
  SELECT tenant_id, id, completed_at FROM eligible WHERE target_thread IS NOT NULL AND thread_id = target_thread
  UNION ALL
  SELECT tenant_id, id, completed_at FROM eligible WHERE target_message IS NOT NULL AND user_message_id = target_message
  UNION ALL
  SELECT tenant_id, id, completed_at FROM eligible WHERE target_final IS NOT NULL AND final_message_id = target_final
  UNION ALL
  SELECT tenant_id, id, completed_at FROM eligible WHERE target_member IS NOT NULL AND requested_by_user_id = target_member
  ORDER BY id
  ON CONFLICT (tenant_id, turn_id) DO UPDATE
    SET generation = gen_random_uuid(), completed_at = EXCLUDED.completed_at, history_only = false;
  RETURN NULL;
END;
$$;
ALTER FUNCTION public.mark_chat_discovery_pending_v1() OWNER TO sara_migration_admin;
REVOKE ALL ON FUNCTION public.mark_chat_discovery_pending_v1()
  FROM PUBLIC, anon, authenticated, service_role, sara_app;

CREATE TRIGGER mark_chat_discovery_terminal
AFTER INSERT OR UPDATE OF status, terminal_reason, completed_at, cancel_requested_at,
  user_message_id, final_message_id, requested_by_user_id, thread_id ON public.chat_turn
FOR EACH ROW WHEN (NEW.status = 'completed' AND NEW.terminal_reason = 'assistant_reply_persisted'
  AND NEW.completed_at IS NOT NULL AND NEW.cancel_requested_at IS NULL
  AND NEW.final_message_id IS NOT NULL AND NEW.requested_by_user_id IS NOT NULL)
EXECUTE FUNCTION public.mark_chat_discovery_pending_v1();

-- A still-valid identity change is covered above. A withdrawal must also
-- serialize with an in-flight reader, without adding work for a closed turn.
CREATE TRIGGER mark_chat_discovery_invalidated
AFTER UPDATE OF status, terminal_reason, completed_at, cancel_requested_at,
  final_message_id, requested_by_user_id ON public.chat_turn
FOR EACH ROW WHEN (OLD.status = 'completed' AND OLD.terminal_reason = 'assistant_reply_persisted'
  AND OLD.completed_at IS NOT NULL AND OLD.cancel_requested_at IS NULL
  AND OLD.final_message_id IS NOT NULL AND OLD.requested_by_user_id IS NOT NULL
  AND (NEW.status IS DISTINCT FROM 'completed' OR NEW.terminal_reason IS DISTINCT FROM 'assistant_reply_persisted'
    OR NEW.completed_at IS NULL OR NEW.cancel_requested_at IS NOT NULL
    OR NEW.final_message_id IS NULL OR NEW.requested_by_user_id IS NULL))
EXECUTE FUNCTION public.mark_chat_discovery_pending_v1();

CREATE TRIGGER mark_chat_discovery_message
AFTER UPDATE OF ai_context_enabled, deleted_at, role, content ON public.chat_messages
FOR EACH ROW WHEN (NEW.deleted_at IS NULL AND (OLD.deleted_at IS NOT NULL
  OR (NEW.role = 'user' AND NEW.ai_context_enabled AND
     (NOT OLD.ai_context_enabled OR OLD.role IS DISTINCT FROM NEW.role OR OLD.content IS DISTINCT FROM NEW.content))))
EXECUTE FUNCTION public.mark_chat_discovery_pending_v1();

CREATE TRIGGER mark_chat_discovery_thread
AFTER UPDATE OF visibility, owner_user_id ON public.chat_threads
FOR EACH ROW WHEN (OLD.visibility IS DISTINCT FROM NEW.visibility
  OR (NEW.visibility = 'private' AND OLD.owner_user_id IS DISTINCT FROM NEW.owner_user_id))
EXECUTE FUNCTION public.mark_chat_discovery_pending_v1();

CREATE TRIGGER mark_chat_discovery_membership
AFTER INSERT OR UPDATE OF tenant_id, user_id, role ON public.user_roles
FOR EACH ROW WHEN (NEW.role IN ('user', 'admin'))
EXECUTE FUNCTION public.mark_chat_discovery_pending_v1();

-- Registration itself creates refs and refreshes thread/run/turn metadata.
-- Only the user's message version identifies a new materialization source.
CREATE TRIGGER mark_chat_discovery_ref
AFTER UPDATE OF no_ai_usage, deleted_at, source_version, creator_user_id ON public.object_ref
FOR EACH ROW WHEN (NEW.object_type IN ('chat_message', 'chat_thread', 'chat_turn', 'chat_run')
  AND NOT NEW.no_ai_usage AND NEW.deleted_at IS NULL
  AND (OLD.no_ai_usage OR OLD.deleted_at IS NOT NULL OR (NEW.object_type = 'chat_message'
    AND (OLD.source_version IS DISTINCT FROM NEW.source_version
      OR OLD.creator_user_id IS DISTINCT FROM NEW.creator_user_id))))
EXECUTE FUNCTION public.mark_chat_discovery_pending_v1();
