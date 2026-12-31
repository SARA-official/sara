SET LOCAL lock_timeout = '2s';

-- One reversible, source-bound judgment for whether an incoming mail requires an answer.
-- Facts about actual sent replies remain in the correspondence/RFC evidence reader.
CREATE TABLE public.email_reply_judgment (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES public.tenant(id) ON DELETE CASCADE,
  user_id uuid NOT NULL,
  email_id uuid NOT NULL,
  source_hash text NOT NULL,
  state text NOT NULL CHECK (state IN ('required','resolved','unassessed')),
  reason text CHECK (reason IN ('thanks','absence','bulk')),
  source text NOT NULL CHECK (source IN ('model','provider_header')),
  evidence jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  revoked_at timestamptz,
  revoked_by_user_id uuid,
  CONSTRAINT email_reply_judgment_message_fk FOREIGN KEY (tenant_id,email_id)
    REFERENCES public.email_message(tenant_id,id) ON DELETE RESTRICT,
  CONSTRAINT email_reply_judgment_resolution CHECK ((state = 'resolved') = (reason IS NOT NULL)),
  CONSTRAINT email_reply_judgment_revocation CHECK ((revoked_at IS NULL) = (revoked_by_user_id IS NULL)),
  CONSTRAINT email_reply_judgment_source_once UNIQUE (tenant_id,email_id,source_hash,source)
);
CREATE INDEX email_reply_judgment_current_idx
  ON public.email_reply_judgment(tenant_id,user_id,email_id,created_at DESC,id DESC);
ALTER TABLE public.email_reply_judgment OWNER TO sara_migration_admin;
ALTER TABLE public.email_reply_judgment ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.email_reply_judgment FORCE ROW LEVEL SECURITY;
CREATE POLICY sara_app_tenant_isolation ON public.email_reply_judgment
  FOR ALL TO sara_app USING (public.app_can_access_tenant(tenant_id))
  WITH CHECK (public.app_can_access_tenant(tenant_id));
REVOKE ALL ON TABLE public.email_reply_judgment FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT, INSERT, UPDATE ON TABLE public.email_reply_judgment TO sara_app;
COMMENT ON TABLE public.email_reply_judgment IS
  'A provider-header or existing model judgment, bound to exact current mail content; revocation preserves the original judgment and never restores an older decision.';
