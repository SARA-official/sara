CREATE TABLE public.foss_welcome_setup (
  installation_id boolean PRIMARY KEY DEFAULT true CHECK (installation_id),
  installation_uuid uuid NOT NULL UNIQUE DEFAULT gen_random_uuid(),
  tenant_id uuid REFERENCES public.tenant(id) ON DELETE SET NULL,
  technical_user_id uuid,
  token_hash text CHECK (token_hash ~ '^[0-9a-f]{64}$'),
  session_hash text CHECK (session_hash ~ '^[0-9a-f]{64}$'),
  session_expires_at timestamptz,
  onboarding_locale text NOT NULL DEFAULT 'en',
  display_name text,
  model_state jsonb,
  owner_state jsonb,
  lease_generation integer NOT NULL DEFAULT 0,
  lease_kind text CHECK (lease_kind IN ('model', 'owner')),
  lease_expires_at timestamptz,
  issued_at timestamptz,
  authorized_at timestamptz,
  claimed_at timestamptz,
  CONSTRAINT foss_welcome_setup_session_pair CHECK (
    (session_hash IS NULL) = (session_expires_at IS NULL)
  ),
  CONSTRAINT foss_welcome_setup_lease_pair CHECK (
    (lease_kind IS NULL) = (lease_expires_at IS NULL)
  ),
  CONSTRAINT foss_welcome_setup_single_credential CHECK (
    token_hash IS NULL OR session_hash IS NULL
  ),
  CONSTRAINT foss_welcome_setup_closed CHECK (
    claimed_at IS NULL OR (token_hash IS NULL AND session_hash IS NULL)
  )
);

REVOKE ALL ON TABLE public.foss_welcome_setup FROM PUBLIC, anon, authenticated, service_role, sara_app;
GRANT SELECT, INSERT, UPDATE ON TABLE public.foss_welcome_setup TO sara_app;
ALTER TABLE public.foss_welcome_setup ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.foss_welcome_setup FORCE ROW LEVEL SECURITY;

-- Installation metadata is Core-internal, with no public or tenant-facing writer.
CREATE POLICY foss_welcome_setup_core_read ON public.foss_welcome_setup
  FOR SELECT TO sara_app USING (true);
CREATE POLICY foss_welcome_setup_core_update ON public.foss_welcome_setup
  FOR UPDATE TO sara_app USING (true) WITH CHECK (true);
CREATE POLICY foss_welcome_setup_host_create ON public.foss_welcome_setup
  FOR INSERT TO sara_app WITH CHECK (public.app_is_platform_admin());
