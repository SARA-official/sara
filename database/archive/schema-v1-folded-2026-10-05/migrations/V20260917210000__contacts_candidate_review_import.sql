-- W05 candidate and file-import state lives beside the postgres-owned V1 candidate.
-- The existing candidate remains the sole email candidate owner and is not altered.
CREATE TABLE public.contact_candidate_review (
  tenant_id uuid NOT NULL,
  candidate_id uuid NOT NULL,
  address_ref text NOT NULL,
  version integer NOT NULL DEFAULT 0 CHECK (version >= 0),
  disposition text NOT NULL DEFAULT 'pending'
    CHECK (disposition IN ('pending', 'linked', 'created_contact', 'classified', 'ignored')),
  classification text CHECK (classification IN
    ('person', 'company_mailbox', 'system_sender', 'other_non_person')),
  contact_id uuid,
  decided_by uuid,
  decided_at timestamptz,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, candidate_id),
  UNIQUE (tenant_id, address_ref)
);

CREATE TABLE public.contact_candidate_suppression (
  tenant_id uuid NOT NULL,
  email_norm text NOT NULL,
  reason text NOT NULL CHECK (reason IN ('ignored', 'deleted_contact')),
  active boolean NOT NULL DEFAULT true,
  created_by uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, email_norm)
);

CREATE TABLE public.contact_candidate_decision (
  tenant_id uuid NOT NULL,
  actor_id uuid NOT NULL,
  request_id text NOT NULL,
  request_hash text NOT NULL,
  candidate_id uuid NOT NULL,
  expected_version integer NOT NULL,
  decision text NOT NULL CHECK (decision IN ('create', 'link', 'classify', 'ignore', 'reopen')),
  contact_id uuid,
  classification text,
  result_json jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, actor_id, request_id)
);
CREATE INDEX contact_candidate_decision_candidate_idx
  ON public.contact_candidate_decision (tenant_id, candidate_id, created_at DESC);

CREATE TABLE public.contact_candidate_import_job (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  actor_id uuid NOT NULL,
  filename text NOT NULL,
  format text NOT NULL CHECK (format IN ('csv', 'vcard')),
  content_sha256 text NOT NULL,
  content_bytes bytea NOT NULL,
  status text NOT NULL DEFAULT 'uploaded'
    CHECK (status IN ('uploaded', 'mapping', 'preview', 'running', 'complete', 'partial', 'failed')),
  mapping jsonb NOT NULL DEFAULT '{}'::jsonb,
  preview jsonb NOT NULL DEFAULT '[]'::jsonb,
  row_errors jsonb NOT NULL DEFAULT '[]'::jsonb,
  outcomes jsonb NOT NULL DEFAULT '[]'::jsonb,
  total_count integer NOT NULL DEFAULT 0,
  completed_count integer NOT NULL DEFAULT 0,
  confirmed_request_id text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id)
);
CREATE INDEX contact_candidate_import_job_actor_idx
  ON public.contact_candidate_import_job (tenant_id, actor_id, created_at DESC);
CREATE UNIQUE INDEX contact_candidate_import_job_content_idx
  ON public.contact_candidate_import_job (tenant_id, actor_id, content_sha256);

CREATE FUNCTION public.contacts_candidate_review_scope_guard() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM public.contact_email_import_candidate c
    WHERE c.id = NEW.candidate_id AND c.tenant_id = NEW.tenant_id
  ) THEN
    RAISE EXCEPTION 'candidate scope mismatch' USING ERRCODE = '23514';
  END IF;
  IF NEW.contact_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM public.person p
    WHERE p.id = NEW.contact_id AND p.tenant_id = NEW.tenant_id
  ) THEN
    RAISE EXCEPTION 'candidate contact scope mismatch' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER contact_candidate_review_scope_guard BEFORE INSERT OR UPDATE
  ON public.contact_candidate_review FOR EACH ROW
  EXECUTE FUNCTION public.contacts_candidate_review_scope_guard();

ALTER TABLE public.contact_candidate_review OWNER TO sara_migration_admin;
ALTER TABLE public.contact_candidate_suppression OWNER TO sara_migration_admin;
ALTER TABLE public.contact_candidate_decision OWNER TO sara_migration_admin;
ALTER TABLE public.contact_candidate_import_job OWNER TO sara_migration_admin;
ALTER FUNCTION public.contacts_candidate_review_scope_guard() OWNER TO sara_migration_admin;

ALTER TABLE public.contact_candidate_review ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.contact_candidate_review FORCE ROW LEVEL SECURITY;
ALTER TABLE public.contact_candidate_suppression ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.contact_candidate_suppression FORCE ROW LEVEL SECURITY;
ALTER TABLE public.contact_candidate_decision ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.contact_candidate_decision FORCE ROW LEVEL SECURITY;
ALTER TABLE public.contact_candidate_import_job ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.contact_candidate_import_job FORCE ROW LEVEL SECURITY;

REVOKE ALL ON public.contact_candidate_review, public.contact_candidate_suppression,
  public.contact_candidate_decision, public.contact_candidate_import_job
  FROM PUBLIC, anon, authenticated;
CREATE POLICY sara_app_tenant_isolation ON public.contact_candidate_review
  FOR ALL TO sara_app USING (public.app_can_access_tenant(tenant_id))
  WITH CHECK (public.app_can_access_tenant(tenant_id));
CREATE POLICY sara_app_tenant_isolation ON public.contact_candidate_suppression
  FOR ALL TO sara_app USING (public.app_can_access_tenant(tenant_id))
  WITH CHECK (public.app_can_access_tenant(tenant_id));
CREATE POLICY sara_app_tenant_isolation ON public.contact_candidate_decision
  FOR ALL TO sara_app USING (public.app_can_access_tenant(tenant_id))
  WITH CHECK (public.app_can_access_tenant(tenant_id));
CREATE POLICY sara_app_tenant_isolation ON public.contact_candidate_import_job
  FOR ALL TO sara_app USING (public.app_can_access_tenant(tenant_id))
  WITH CHECK (public.app_can_access_tenant(tenant_id));
GRANT SELECT, INSERT, UPDATE ON public.contact_candidate_review,
  public.contact_candidate_suppression, public.contact_candidate_decision,
  public.contact_candidate_import_job TO sara_app;

-- W05 duplicate review and merge receipts. Source people remain historical rows.
CREATE TABLE public.contact_duplicate_decision (
  tenant_id uuid NOT NULL,
  pair_key text NOT NULL,
  source_id uuid NOT NULL REFERENCES public.person(id),
  target_id uuid NOT NULL REFERENCES public.person(id),
  input_fingerprint text NOT NULL,
  rule_version integer NOT NULL,
  status text NOT NULL CHECK (status IN ('open', 'dismissed')),
  reason text,
  actor_id uuid NOT NULL,
  record_version integer NOT NULL DEFAULT 1 CHECK (record_version > 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, pair_key),
  CHECK (source_id < target_id),
  CHECK (pair_key = source_id::text || ':' || target_id::text)
);

CREATE TABLE public.contact_merge_operation (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  actor_id uuid NOT NULL,
  request_key text NOT NULL,
  request_hash text NOT NULL,
  result jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, actor_id, request_key),
  UNIQUE (tenant_id, id)
);

CREATE TABLE public.contact_merge_redirect (
  tenant_id uuid NOT NULL,
  source_id uuid NOT NULL REFERENCES public.person(id),
  target_id uuid NOT NULL REFERENCES public.person(id),
  operation_id uuid NOT NULL,
  source_version integer NOT NULL,
  target_version integer NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, source_id),
  FOREIGN KEY (tenant_id, operation_id)
    REFERENCES public.contact_merge_operation(tenant_id, id),
  CHECK (source_id <> target_id)
);
CREATE INDEX contact_merge_redirect_target_idx
  ON public.contact_merge_redirect(tenant_id, target_id);
CREATE INDEX contact_channel_link_duplicate_block_idx
  ON public.contact_channel_link(tenant_id, contact_point_id, person_id)
  WHERE valid_to IS NULL AND verified IS TRUE AND ambiguous IS FALSE;
CREATE INDEX contact_source_link_duplicate_block_idx
  ON public.contact_source_link(tenant_id, external_contact_id, person_id);

CREATE FUNCTION public.contacts_merge_scope_guard() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM public.person p
    WHERE p.id = NEW.source_id AND p.tenant_id = NEW.tenant_id)
    OR NOT EXISTS (SELECT 1 FROM public.person p
      WHERE p.id = NEW.target_id AND p.tenant_id = NEW.tenant_id) THEN
    RAISE EXCEPTION 'merge contact scope mismatch' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER contact_duplicate_decision_scope_guard BEFORE INSERT OR UPDATE
  ON public.contact_duplicate_decision FOR EACH ROW
  EXECUTE FUNCTION public.contacts_merge_scope_guard();
CREATE TRIGGER contact_merge_redirect_scope_guard BEFORE INSERT OR UPDATE
  ON public.contact_merge_redirect FOR EACH ROW
  EXECUTE FUNCTION public.contacts_merge_scope_guard();

ALTER TABLE public.contact_duplicate_decision OWNER TO sara_migration_admin;
ALTER TABLE public.contact_merge_operation OWNER TO sara_migration_admin;
ALTER TABLE public.contact_merge_redirect OWNER TO sara_migration_admin;
ALTER FUNCTION public.contacts_merge_scope_guard() OWNER TO sara_migration_admin;
REVOKE ALL ON FUNCTION public.contacts_merge_scope_guard() FROM PUBLIC, anon, authenticated;

ALTER TABLE public.contact_duplicate_decision ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.contact_duplicate_decision FORCE ROW LEVEL SECURITY;
ALTER TABLE public.contact_merge_operation ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.contact_merge_operation FORCE ROW LEVEL SECURITY;
ALTER TABLE public.contact_merge_redirect ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.contact_merge_redirect FORCE ROW LEVEL SECURITY;
REVOKE ALL ON public.contact_duplicate_decision, public.contact_merge_operation,
  public.contact_merge_redirect FROM PUBLIC, anon, authenticated;
CREATE POLICY sara_app_tenant_isolation ON public.contact_duplicate_decision
  FOR ALL TO sara_app USING (public.app_can_access_tenant(tenant_id))
  WITH CHECK (public.app_can_access_tenant(tenant_id));
CREATE POLICY sara_app_tenant_isolation ON public.contact_merge_operation
  FOR ALL TO sara_app USING (public.app_can_access_tenant(tenant_id))
  WITH CHECK (public.app_can_access_tenant(tenant_id));
CREATE POLICY sara_app_tenant_isolation ON public.contact_merge_redirect
  FOR ALL TO sara_app USING (public.app_can_access_tenant(tenant_id))
  WITH CHECK (public.app_can_access_tenant(tenant_id));
GRANT SELECT, INSERT, UPDATE ON public.contact_duplicate_decision,
  public.contact_merge_operation, public.contact_merge_redirect TO sara_app;
