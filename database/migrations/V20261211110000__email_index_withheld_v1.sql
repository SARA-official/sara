-- The mail index sweep remembers a refused mail together with the inputs of the refusal.
--
-- Measured on Demo 2026-12-10 (internal notes): of 500 mails on
-- one sweep page, admission refused 280 (default_exclude) and 220 were not registered. Such a mail never
-- gets a verdict row, so every cycle read it again, about 156,000 statements per hour.
--
-- One row per refused mail. The discovery page skips the mail while the mail-rule identity, the
-- registration state and email_message.email_index_source_revision are all unchanged. This is sweep
-- state, not a verdict: email_index_classification and its readers do not change.
--
-- Access: sara_app, only in the owner's worker context. Rollback: DROP TABLE public.email_index_withheld
-- in a follow-up migration, after the code that reads it is gone.
SET LOCAL lock_timeout = '2s';

CREATE TABLE public.email_index_withheld (
  tenant_id uuid NOT NULL REFERENCES public.tenant(id) ON DELETE CASCADE,
  email_message_id uuid NOT NULL,
  reason_code text NOT NULL CHECK (reason_code IN ('default_exclude', 'not_registered')),
  admission_policy_identity text NOT NULL CHECK (admission_policy_identity ~ '^[0-9a-f]{64}$'),
  registered boolean NOT NULL,
  source_revision uuid,
  withheld_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (tenant_id, email_message_id),
  FOREIGN KEY (tenant_id, email_message_id) REFERENCES public.email_message(tenant_id, id) ON DELETE CASCADE
);
ALTER TABLE public.email_index_withheld OWNER TO sara_migration_admin;
ALTER TABLE public.email_index_withheld ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.email_index_withheld FORCE ROW LEVEL SECURITY;
CREATE POLICY sara_app_worker_owner_isolation ON public.email_index_withheld FOR ALL TO sara_app
  USING (tenant_id IS NOT NULL
    AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id()))
    AND current_setting('app.tenant_role', true) = 'worker'
    AND EXISTS (SELECT 1 FROM public.email_message owner_mail
      WHERE owner_mail.tenant_id = email_index_withheld.tenant_id
        AND owner_mail.id = email_index_withheld.email_message_id
        AND owner_mail.user_id = NULLIF(current_setting('app.user_id', true), '')::uuid))
  WITH CHECK (tenant_id IS NOT NULL
    AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id()))
    AND current_setting('app.tenant_role', true) = 'worker'
    AND EXISTS (SELECT 1 FROM public.email_message owner_mail
      WHERE owner_mail.tenant_id = email_index_withheld.tenant_id
        AND owner_mail.id = email_index_withheld.email_message_id
        AND owner_mail.user_id = NULLIF(current_setting('app.user_id', true), '')::uuid));
REVOKE ALL ON public.email_index_withheld FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.email_index_withheld TO sara_app;
COMMENT ON TABLE public.email_index_withheld IS
  '9.27 S23 mail index sweep state: a mail admission refused, with the rule identity, registration state and source revision of that refusal. Not a verdict.';
