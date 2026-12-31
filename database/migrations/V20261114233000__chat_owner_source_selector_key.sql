-- Derived selector only: source metadata remains the authority. A nullable column
-- avoids rewriting this TOAST-heavy table; the update fills only the new key.
SET LOCAL lock_timeout = '2s';
SET LOCAL ROLE sara_migration_admin;

ALTER TABLE public.agent_session_context_block
  ADD COLUMN owner_source_message_id text;

CREATE FUNCTION public.set_chat_owner_source_selector_key_v1() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, public AS $function$
BEGIN
  NEW.owner_source_message_id := CASE
    WHEN NEW.block_type IN ('chat_owner_prompt', 'chat_sent_transcript')
      THEN NEW.metadata->>'source_message_id'
    ELSE NULL
  END;
  RETURN NEW;
END;
$function$;
ALTER FUNCTION public.set_chat_owner_source_selector_key_v1() OWNER TO sara_migration_admin;
REVOKE ALL ON FUNCTION public.set_chat_owner_source_selector_key_v1() FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.set_chat_owner_source_selector_key_v1() TO sara_app;

-- The governed migration owner cannot bypass forced RLS. Use the existing
-- migration-only NOLOGIN definer for this derived-column fill, with column grants
-- confined to this transaction and revoked before commit. No runtime policy changes.
GRANT SELECT (metadata, block_type), UPDATE (owner_source_message_id)
  ON public.agent_session_context_block TO sara_rls_definer;
SET LOCAL ROLE sara_rls_definer;
UPDATE public.agent_session_context_block
SET owner_source_message_id = metadata->>'source_message_id'
WHERE block_type IN ('chat_owner_prompt', 'chat_sent_transcript');
SET LOCAL ROLE sara_migration_admin;
REVOKE SELECT (metadata, block_type), UPDATE (owner_source_message_id)
  ON public.agent_session_context_block FROM sara_rls_definer;

-- ADD COLUMN keeps the table locked until commit: fill before installing the
-- trigger so each existing TOAST value is decoded once, with no concurrent gap.
-- Recompute on every update, including attempts to supply a derived key directly.
CREATE TRIGGER set_chat_owner_source_selector_key_v1
  BEFORE INSERT OR UPDATE ON public.agent_session_context_block
  FOR EACH ROW EXECUTE FUNCTION public.set_chat_owner_source_selector_key_v1();

CREATE INDEX idx_agent_context_owner_source_v1
  ON public.agent_session_context_block
    (tenant_id, session_id, owner_source_message_id, created_at)
  INCLUDE (id)
  WHERE block_type IN ('chat_owner_prompt', 'chat_sent_transcript');

COMMENT ON COLUMN public.agent_session_context_block.owner_source_message_id IS
  'Exact derived metadata source_message_id for owner-prompt selection; never source admission or execution authority.';
