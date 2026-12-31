SET LOCAL lock_timeout = '2s';
-- 8.35 S-02: durable, source-bound approvals plus an append-only daily admission count.
CREATE TABLE public.email_index_release_day (
  tenant_id uuid NOT NULL REFERENCES public.tenant(id) ON DELETE CASCADE,
  user_id uuid NOT NULL,
  release_day date NOT NULL,
  admitted integer NOT NULL DEFAULT 0 CHECK (admitted>=0),
  PRIMARY KEY(tenant_id,user_id,release_day),
  FOREIGN KEY(user_id,tenant_id) REFERENCES public.user_roles(user_id,tenant_id) ON DELETE CASCADE
);
CREATE TABLE public.email_index_release (
  tenant_id uuid NOT NULL REFERENCES public.tenant(id) ON DELETE CASCADE,
  user_id uuid NOT NULL,
  email_message_id uuid NOT NULL,
  source_hash text NOT NULL CHECK(source_hash ~ '^[0-9a-f]{64}$'),
  release_day date NOT NULL,
  approved_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  retrieval_handoff_at timestamptz,
  PRIMARY KEY(tenant_id,email_message_id,source_hash),
  FOREIGN KEY(tenant_id,user_id,release_day) REFERENCES public.email_index_release_day(tenant_id,user_id,release_day) ON DELETE CASCADE,
  FOREIGN KEY(tenant_id,email_message_id) REFERENCES public.email_message(tenant_id,id) ON DELETE CASCADE,
  FOREIGN KEY(user_id,tenant_id) REFERENCES public.user_roles(user_id,tenant_id) ON DELETE CASCADE
);
ALTER TABLE public.email_index_release_day OWNER TO sara_migration_admin;
ALTER TABLE public.email_index_release OWNER TO sara_migration_admin;
ALTER TABLE public.email_index_release_day ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.email_index_release_day FORCE ROW LEVEL SECURITY;
ALTER TABLE public.email_index_release ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.email_index_release FORCE ROW LEVEL SECURITY;
CREATE POLICY email_index_release_day_owner ON public.email_index_release_day FOR ALL TO sara_app
  USING(public.app_can_access_tenant(tenant_id) AND user_id=NULLIF(current_setting('app.user_id',true),'')::uuid)
  WITH CHECK(public.app_can_access_tenant(tenant_id) AND user_id=NULLIF(current_setting('app.user_id',true),'')::uuid);
CREATE POLICY email_index_release_owner ON public.email_index_release FOR ALL TO sara_app
  USING(public.app_can_access_tenant(tenant_id) AND user_id=NULLIF(current_setting('app.user_id',true),'')::uuid)
  WITH CHECK(public.app_can_access_tenant(tenant_id) AND user_id=NULLIF(current_setting('app.user_id',true),'')::uuid
    AND EXISTS(SELECT 1 FROM public.email_message owner_mail WHERE owner_mail.tenant_id=email_index_release.tenant_id
      AND owner_mail.id=email_index_release.email_message_id AND owner_mail.user_id=email_index_release.user_id));
-- Existing headless discovery reads source-bound metadata only. Owner write policies stay intact.
CREATE POLICY email_index_release_worker_read ON public.email_index_release FOR SELECT TO sara_app
  USING(public.app_can_access_tenant(tenant_id) AND ((current_setting('app.tenant_role',true)='platform_worker'
      AND current_setting('app.is_platform_admin',true)='true')
      OR (current_setting('app.tenant_role',true)='worker'
        AND NULLIF(current_setting('app.user_id',true),'') IS NULL
        AND NULLIF(current_setting('app.tenant_id',true),'')::uuid=tenant_id)));
CREATE POLICY email_index_classification_worker_read ON public.email_index_classification FOR SELECT TO sara_app
  USING(public.app_can_access_tenant(tenant_id) AND ((current_setting('app.tenant_role',true)='platform_worker'
      AND current_setting('app.is_platform_admin',true)='true')
      OR (current_setting('app.tenant_role',true)='worker'
        AND NULLIF(current_setting('app.user_id',true),'') IS NULL
        AND NULLIF(current_setting('app.tenant_id',true),'')::uuid=tenant_id)));
REVOKE ALL ON public.email_index_release,public.email_index_release_day FROM PUBLIC,anon,authenticated,service_role;
GRANT SELECT,INSERT,UPDATE ON public.email_index_release,public.email_index_release_day TO sara_app;
COMMENT ON TABLE public.email_index_release_day IS 'UTC daily count of unique signal-source approvals across all owner folders/accounts; retries and deletions do not replenish it.';
COMMENT ON TABLE public.email_index_release IS 'Signal approval at exact current S-01 hash. Current settings, folder, class and all source policies are rechecked on every cutoff exception; no source or pipeline state is changed.';
