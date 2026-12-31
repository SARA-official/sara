-- W01 identity expand. Apply only through the Schema V1 Flyway path.
-- Existing person rows start at version 1; every writer, including legacy writers,
-- advances the version on UPDATE. No lifecycle/delete behavior is activated here.
ALTER TABLE public.person
  ADD COLUMN record_version integer NOT NULL DEFAULT 1
  CONSTRAINT person_record_version_positive CHECK (record_version > 0);

CREATE FUNCTION public.bump_person_record_version() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  NEW.record_version := OLD.record_version + 1;
  RETURN NEW;
END;
$$;

CREATE TRIGGER person_record_version_before_update
BEFORE UPDATE ON public.person
FOR EACH ROW EXECUTE FUNCTION public.bump_person_record_version();

-- Keep the schema-v1-owned public.contact view unchanged. This separately named
-- security-invoker view delegates tenant RLS to public.person for identity reads.
CREATE VIEW public.contact_identity_v2 WITH (security_invoker='true') AS
 SELECT id, tenant_id, title_before, first_name, last_name, title_after,
        gender, formality, nickname, avatar_url, avatar_storage_bucket,
        avatar_storage_path, avatar_content_type, avatar_uploaded_at,
        contacts, notes, metadata, linkedin_url, preferred_language, tags,
        created_at, updated_at, record_version
   FROM public.person;

REVOKE ALL ON TABLE public.contact_identity_v2 FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.contact_identity_v2 TO service_role;
GRANT SELECT ON TABLE public.contact_identity_v2 TO sara_app;

-- An operation receipt is committed with its mutation. Retries return the same
-- result and a reused key with a different payload is rejected.
CREATE TABLE public.contacts_identity_request (
  tenant_id uuid NOT NULL REFERENCES public.tenant(id),
  principal_id uuid NOT NULL,
  operation text NOT NULL CHECK (operation IN ('create', 'patch')),
  idempotency_key text NOT NULL,
  payload_digest text NOT NULL,
  result_json jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, principal_id, operation, idempotency_key)
);

CREATE INDEX contacts_identity_request_created_idx
  ON public.contacts_identity_request (tenant_id, created_at);
ALTER TABLE public.contacts_identity_request OWNER TO sara_migration_admin;
ALTER TABLE public.contacts_identity_request ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.contacts_identity_request FORCE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.contacts_identity_request FROM PUBLIC, anon, authenticated;
CREATE POLICY sara_app_tenant_isolation ON public.contacts_identity_request
  FOR ALL TO sara_app USING (public.app_can_access_tenant(tenant_id) AND principal_id = public.app_current_user_id())
  WITH CHECK (public.app_can_access_tenant(tenant_id) AND principal_id = public.app_current_user_id());
GRANT SELECT, INSERT, UPDATE ON public.contacts_identity_request TO sara_app;
GRANT SELECT, INSERT, UPDATE ON public.contacts_identity_request TO service_role;

-- Roll forward by later migration if needed. Removing the version or trigger
-- would invalidate optimistic concurrency; a code-only rollback must continue
-- to tolerate the appended view column and the durable receipts.
