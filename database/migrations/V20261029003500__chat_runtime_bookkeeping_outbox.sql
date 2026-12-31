-- C4: durable Chat lifecycle projection. One short group append replaces event/activity chains
-- on the interactive path; the existing runtime-reentry sweep owns restart recovery.
-- Delivered and failed rows remain available. This grants no cross-tenant or runtime authority.
SET LOCAL lock_timeout = '2s';
SET LOCAL search_path = pg_catalog, public;

CREATE TABLE public.chat_runtime_bookkeeping_outbox (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL,
  session_id uuid NOT NULL,
  run_id uuid NOT NULL,
  append_ordinal bigint NOT NULL CHECK (append_ordinal > 0),
  group_key text NOT NULL,
  payload_json jsonb NOT NULL,
  projected_events_json jsonb CHECK (projected_events_json IS NULL OR jsonb_typeof(projected_events_json) = 'array'),
  state text NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'delivered', 'error')),
  created_at timestamptz NOT NULL DEFAULT now(),
  delivered_at timestamptz,
  last_error_code text,
  CONSTRAINT chat_runtime_bookkeeping_outbox_scope_fk
    FOREIGN KEY (tenant_id, session_id, run_id)
    REFERENCES public.agent_session_run (tenant_id, session_id, id) ON DELETE RESTRICT,
  CONSTRAINT chat_runtime_bookkeeping_outbox_ordinal_unique
    UNIQUE (tenant_id, session_id, append_ordinal),
  CONSTRAINT chat_runtime_bookkeeping_outbox_group_unique
    UNIQUE (tenant_id, session_id, group_key),
  CONSTRAINT chat_runtime_bookkeeping_outbox_payload_check
    CHECK (COALESCE(jsonb_typeof(payload_json) = 'object'
      AND payload_json ->> 'version' = '1'
      AND jsonb_typeof(payload_json -> 'drafts') = 'array'
      AND jsonb_array_length(payload_json -> 'drafts') > 0
      AND payload_json -> 'context' ->> 'sourceType' = 'chat', false)),
  CONSTRAINT chat_runtime_bookkeeping_outbox_delivery_check
    CHECK ((state = 'delivered') = (delivered_at IS NOT NULL))
);

ALTER TABLE public.chat_runtime_bookkeeping_outbox OWNER TO sara_migration_admin;
ALTER TABLE public.chat_runtime_bookkeeping_outbox ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.chat_runtime_bookkeeping_outbox FORCE ROW LEVEL SECURITY;

CREATE POLICY chat_runtime_bookkeeping_outbox_select ON public.chat_runtime_bookkeeping_outbox
  FOR SELECT TO sara_app USING (public.app_can_access_tenant(tenant_id));
CREATE POLICY chat_runtime_bookkeeping_outbox_insert ON public.chat_runtime_bookkeeping_outbox
  FOR INSERT TO sara_app WITH CHECK (tenant_id = public.app_current_tenant_id()
    AND EXISTS (SELECT 1 FROM public.agent_session AS runtime_session
      WHERE runtime_session.id = chat_runtime_bookkeeping_outbox.session_id
        AND runtime_session.tenant_id = chat_runtime_bookkeeping_outbox.tenant_id
        AND runtime_session.session_type = 'chat' AND runtime_session.source_entity_type = 'chat_thread'));
CREATE POLICY chat_runtime_bookkeeping_outbox_update ON public.chat_runtime_bookkeeping_outbox
  FOR UPDATE TO sara_app USING (tenant_id = public.app_current_tenant_id())
  WITH CHECK (tenant_id = public.app_current_tenant_id());

CREATE INDEX chat_runtime_bookkeeping_outbox_pending_idx
  ON public.chat_runtime_bookkeeping_outbox (tenant_id, session_id, append_ordinal)
  WHERE state <> 'delivered';

REVOKE ALL ON TABLE public.chat_runtime_bookkeeping_outbox
  FROM PUBLIC, anon, authenticated, postgres, supabase_admin, service_role, sara_app;
GRANT SELECT, INSERT, UPDATE ON TABLE public.chat_runtime_bookkeeping_outbox TO sara_app;
