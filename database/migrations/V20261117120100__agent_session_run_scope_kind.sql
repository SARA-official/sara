-- Retain the exact JSON kind as a typed scalar for repository filters.
-- The JSON snapshot remains canonical; all writers, including SQL functions, use the trigger.
SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '60s';

ALTER TABLE public.agent_session_run ADD COLUMN scope_kind text;

CREATE FUNCTION public.agent_session_run_set_scope_kind_v1()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = pg_catalog, public
AS $$
BEGIN
  NEW.scope_kind := NEW.tool_scope_snapshot_json ->> 'kind';
  RETURN NEW;
END;
$$;
ALTER FUNCTION public.agent_session_run_set_scope_kind_v1() OWNER TO sara_migration_admin;
REVOKE ALL ON FUNCTION public.agent_session_run_set_scope_kind_v1()
  FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.agent_session_run_set_scope_kind_v1() TO sara_app;

CREATE TRIGGER agent_session_run_set_scope_kind_v1
BEFORE INSERT OR UPDATE ON public.agent_session_run
FOR EACH ROW EXECUTE FUNCTION public.agent_session_run_set_scope_kind_v1();

UPDATE public.agent_session_run
SET scope_kind = tool_scope_snapshot_json ->> 'kind'
WHERE scope_kind IS DISTINCT FROM tool_scope_snapshot_json ->> 'kind';

COMMENT ON COLUMN public.agent_session_run.scope_kind IS
  'Card 22.4: exact tool_scope_snapshot_json kind maintained by the row trigger.';
