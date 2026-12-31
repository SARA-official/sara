-- Human mail actions are durable commands, never inline provider writes.
SET LOCAL lock_timeout = '2s';

CREATE TABLE public.email_action_command (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES public.tenant(id),
  user_id uuid NOT NULL,
  source_account_id uuid NOT NULL REFERENCES public.integration_account(id),
  message_id uuid NOT NULL REFERENCES public.email_message(id),
  source_provider text NOT NULL CHECK (source_provider IN ('google', 'microsoft', 'imap')),
  source_object_id text NOT NULL,
  request_id uuid NOT NULL,
  action text NOT NULL CHECK (action = 'set_read'),
  desired_is_read boolean NOT NULL,
  status text NOT NULL DEFAULT 'queued'
    CHECK (status IN ('queued', 'processing', 'succeeded', 'failed', 'cancelled')),
  attempt_count integer NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
  next_retry_at timestamptz NOT NULL DEFAULT now(),
  lease_owner text,
  lease_until timestamptz,
  last_error_code text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  completed_at timestamptz,
  CONSTRAINT email_action_command_request_key UNIQUE (tenant_id, user_id, request_id)
);

ALTER TABLE public.email_action_command OWNER TO sara_migration_admin;
ALTER TABLE public.email_action_command ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.email_action_command FORCE ROW LEVEL SECURITY;

CREATE POLICY email_action_command_owner_scope ON public.email_action_command
  FOR ALL TO sara_app
  USING (public.app_can_access_tenant(tenant_id) AND user_id = public.app_current_user_id())
  WITH CHECK (
    public.app_can_access_tenant(tenant_id) AND user_id = public.app_current_user_id()
    AND EXISTS (
      SELECT 1 FROM public.email_message m
      JOIN public.integration_account a ON a.id = m.source_account_id
        AND a.tenant_id = m.tenant_id AND a.user_id = m.user_id
      WHERE m.id = email_action_command.message_id
        AND m.tenant_id = email_action_command.tenant_id
        AND m.user_id = email_action_command.user_id
        AND m.source_account_id = email_action_command.source_account_id
        AND m.source_provider::text = email_action_command.source_provider
    )
  );

CREATE INDEX email_action_command_pending_message_idx
  ON public.email_action_command (tenant_id, user_id, message_id, created_at DESC, id DESC)
  WHERE status IN ('queued', 'processing');
CREATE INDEX email_action_command_due_idx
  ON public.email_action_command (next_retry_at, created_at, id)
  WHERE status IN ('queued', 'processing');

REVOKE ALL ON TABLE public.email_action_command
  FROM PUBLIC, anon, authenticated, postgres, supabase_admin, service_role, sara_app;
GRANT SELECT, INSERT, UPDATE ON TABLE public.email_action_command TO sara_app;
