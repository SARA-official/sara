SET LOCAL lock_timeout = '2s';

-- 5.62: derivative, on-demand judgments of already selected open-list representatives.
-- Never modifies mail text or triggers the 9.13 notification/backfill path.
CREATE TABLE public.email_open_thread_judgment (
  tenant_id uuid NOT NULL REFERENCES public.tenant(id) ON DELETE CASCADE,
  email_message_id uuid NOT NULL,
  user_id uuid NOT NULL,
  source_hash text NOT NULL CHECK (source_hash ~ '^[0-9a-f]{64}$'),
  judgment jsonb NOT NULL CHECK (jsonb_typeof(judgment)='object'
    AND judgment ?& ARRAY['is_open','kind','has_deadline','urgent','needs_decision','reason','model','assessed_at']),
  PRIMARY KEY (tenant_id,email_message_id,user_id,source_hash),
  FOREIGN KEY (tenant_id,email_message_id) REFERENCES public.email_message(tenant_id,id) ON DELETE CASCADE,
  FOREIGN KEY (user_id,tenant_id) REFERENCES public.user_roles(user_id,tenant_id) ON DELETE CASCADE
);
ALTER TABLE public.email_open_thread_judgment OWNER TO sara_migration_admin;
ALTER TABLE public.email_open_thread_judgment ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.email_open_thread_judgment FORCE ROW LEVEL SECURITY;
CREATE POLICY sara_app_tenant_isolation ON public.email_open_thread_judgment
  FOR ALL TO sara_app USING (public.app_can_access_tenant(tenant_id))
  WITH CHECK (public.app_can_access_tenant(tenant_id));
REVOKE ALL ON TABLE public.email_open_thread_judgment FROM PUBLIC,anon,authenticated,service_role;
GRANT SELECT,INSERT ON TABLE public.email_open_thread_judgment TO sara_app;
COMMENT ON TABLE public.email_open_thread_judgment IS
  '5.62 on-demand Jev judgment of an authorized list representative, bound to exact content, sender and provider reaction flags; immutable provenance, not mail text. MAIL_OPEN_JUDGMENT=0 disables the producer.';
