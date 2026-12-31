SET LOCAL lock_timeout = '2s';

-- Additive storage only. Existing wakes are neither rewritten nor deleted.
-- The parent row and its detail are inserted in one transaction before queue publication.
CREATE TABLE public.proactive_wake_detail (
  wake_id uuid PRIMARY KEY REFERENCES public.agent_session_pending_event(id) ON DELETE CASCADE,
  tenant_id uuid NOT NULL REFERENCES public.tenant(id) ON DELETE CASCADE,
  detail jsonb NOT NULL CHECK (jsonb_typeof(detail) = 'object'),
  wake_text text NOT NULL CHECK (length(btrim(wake_text)) > 0),
  detail_sha256 text NOT NULL CHECK (detail_sha256 ~ '^[0-9a-f]{64}$'),
  created_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE public.proactive_wake_detail OWNER TO sara_migration_admin;
ALTER TABLE public.proactive_wake_detail ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.proactive_wake_detail FORCE ROW LEVEL SECURITY;

CREATE POLICY sara_app_tenant_isolation ON public.proactive_wake_detail
  FOR ALL TO sara_app
  USING (public.app_can_access_tenant(tenant_id))
  WITH CHECK (public.app_can_access_tenant(tenant_id) AND EXISTS (
    SELECT 1 FROM public.agent_session_pending_event wake
    WHERE wake.id = proactive_wake_detail.wake_id
      AND wake.tenant_id = proactive_wake_detail.tenant_id
      AND wake.event_type = 'proactive.wakeup'
  ));
CREATE POLICY proactive_wake_detail_app_tenant_scope ON public.proactive_wake_detail
  FOR ALL TO authenticated
  USING (tenant_id::text = current_setting('app.current_tenant_id', true))
  WITH CHECK (tenant_id::text = current_setting('app.current_tenant_id', true));
CREATE POLICY proactive_wake_detail_migration_tenant_read ON public.proactive_wake_detail
  FOR SELECT TO sara_migration_admin USING (tenant_id = public.app_current_tenant_id());

-- Details are immutable at runtime. No UPDATE/DELETE, schema-wide or PUBLIC grant is needed.
-- Also contain inherited public-schema default ACLs when the migration authority is supabase_admin.
REVOKE ALL ON TABLE public.proactive_wake_detail FROM PUBLIC, anon, authenticated, service_role, sara_app;
GRANT SELECT, INSERT ON TABLE public.proactive_wake_detail TO sara_app, service_role;

-- One resolver for individual JS reads and the existing SQL aggregate readers (processed mail
-- and calendar previous state). SECURITY INVOKER keeps the caller's tenant/RLS boundary intact.
CREATE FUNCTION public.read_proactive_wake_detail(p_tenant_id uuid, p_wake_id uuid, p_payload jsonb)
RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY INVOKER
SET search_path = pg_catalog, public
AS $$
DECLARE
  captured_detail jsonb;
  captured_text text;
BEGIN
  IF NOT (p_payload ? 'wake_detail_ref') THEN
    RETURN p_payload;
  END IF;
  IF jsonb_typeof(p_payload->'wake_detail_ref') IS DISTINCT FROM 'object'
    OR jsonb_typeof(p_payload->'wake_detail_ref'->'sha256') IS DISTINCT FROM 'string'
    OR (p_payload->'wake_detail_ref'->>'sha256') !~ '^[0-9a-f]{64}$' THEN
    RAISE EXCEPTION 'PROACTIVE_WAKE_DETAIL_REFERENCE_INVALID';
  END IF;

  SELECT detail.detail, detail.wake_text INTO captured_detail, captured_text
  FROM public.proactive_wake_detail detail
  JOIN public.agent_session_pending_event wake
    ON wake.id = detail.wake_id AND wake.tenant_id = detail.tenant_id
  WHERE detail.wake_id = p_wake_id AND detail.tenant_id = p_tenant_id
    AND wake.event_type = 'proactive.wakeup'
    AND detail.detail_sha256 = p_payload->'wake_detail_ref'->>'sha256';
  IF NOT FOUND THEN
    RAISE EXCEPTION 'PROACTIVE_WAKE_DETAIL_UNAVAILABLE';
  END IF;
  RETURN p_payload || captured_detail || jsonb_build_object('proactive_instruction_text', captured_text);
END;
$$;
ALTER FUNCTION public.read_proactive_wake_detail(uuid, uuid, jsonb) OWNER TO sara_migration_admin;
REVOKE ALL ON FUNCTION public.read_proactive_wake_detail(uuid, uuid, jsonb)
  FROM PUBLIC, anon, authenticated, service_role, sara_app;
GRANT EXECUTE ON FUNCTION public.read_proactive_wake_detail(uuid, uuid, jsonb) TO sara_app, service_role;

COMMENT ON TABLE public.proactive_wake_detail IS
  'Card 9.25: source evidence and exact model text stored once per wake; queue rows retain a checksum reference. Legacy inline rows remain readable.';
