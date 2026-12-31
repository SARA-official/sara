-- W02-A2: versioned, evidenced waiting assessments for one authorized user/contact/thread.
-- Legacy email_thread.waiting_on remains a heuristic and is not this table's authority.
CREATE TABLE public.contact_waiting_assessment (
  tenant_id uuid NOT NULL REFERENCES public.tenant (id),
  principal_id uuid NOT NULL,
  contact_id uuid NOT NULL REFERENCES public.person (id),
  account_id uuid NOT NULL REFERENCES public.integration_account (id),
  thread_id uuid NOT NULL REFERENCES public.email_thread (id),
  source text NOT NULL CHECK (source IN ('manual', 'canonical')),
  version integer NOT NULL CHECK (version > 0),
  source_version text NOT NULL,
  assessed_source_version text NOT NULL,
  value text NOT NULL CHECK (value IN ('us', 'them', 'none')),
  reason_code text NOT NULL CHECK (length(btrim(reason_code)) > 0),
  evidence_refs jsonb NOT NULL CHECK (jsonb_typeof(evidence_refs) = 'array' AND jsonb_array_length(evidence_refs) > 0),
  owner_ref text,
  waiting_since timestamptz,
  next_due_at timestamptz,
  valid_from timestamptz NOT NULL DEFAULT now(),
  valid_until timestamptz,
  CONSTRAINT contact_waiting_assessment_period CHECK (valid_until IS NULL OR valid_until > valid_from),
  CONSTRAINT contact_waiting_assessment_owner CHECK
    ((value = 'none' AND owner_ref IS NULL) OR (value <> 'none' AND owner_ref IS NOT NULL)),
  PRIMARY KEY (tenant_id, principal_id, contact_id, account_id, thread_id, source, version)
);
CREATE INDEX contact_waiting_assessment_read_idx
  ON public.contact_waiting_assessment (tenant_id, principal_id, contact_id, account_id, thread_id, valid_from DESC);

-- The baseline tables have single-column PKs. Verify their tenant/user/account
-- association at this write boundary without changing their existing keys.
CREATE FUNCTION public.contact_waiting_assessment_scope_guard() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM public.person p
    WHERE p.id = NEW.contact_id AND p.tenant_id = NEW.tenant_id
  ) OR NOT EXISTS (
    SELECT 1 FROM public.integration_account a
    WHERE a.id = NEW.account_id AND a.tenant_id = NEW.tenant_id AND a.user_id = NEW.principal_id
  ) OR NOT EXISTS (
    SELECT 1 FROM public.email_thread t
    WHERE t.id = NEW.thread_id AND t.tenant_id = NEW.tenant_id
      AND t.user_id = NEW.principal_id AND t.source_account_id = NEW.account_id
  ) THEN
    RAISE EXCEPTION 'waiting assessment scope mismatch' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;
ALTER FUNCTION public.contact_waiting_assessment_scope_guard() OWNER TO sara_migration_admin;
REVOKE ALL ON FUNCTION public.contact_waiting_assessment_scope_guard() FROM PUBLIC, anon, authenticated;
CREATE TRIGGER contact_waiting_assessment_scope_guard
  BEFORE INSERT OR UPDATE ON public.contact_waiting_assessment
  FOR EACH ROW EXECUTE FUNCTION public.contact_waiting_assessment_scope_guard();

ALTER TABLE public.contact_waiting_assessment OWNER TO sara_migration_admin;
ALTER TABLE public.contact_waiting_assessment ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.contact_waiting_assessment FORCE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.contact_waiting_assessment FROM PUBLIC, anon, authenticated;
CREATE POLICY sara_app_tenant_isolation ON public.contact_waiting_assessment
  FOR ALL TO sara_app
  USING (public.app_can_access_tenant(tenant_id) AND principal_id = public.app_current_user_id())
  WITH CHECK (public.app_can_access_tenant(tenant_id) AND principal_id = public.app_current_user_id());
GRANT SELECT, INSERT, UPDATE ON TABLE public.contact_waiting_assessment TO sara_app, service_role;
