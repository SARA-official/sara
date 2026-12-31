SET LOCAL lock_timeout = '2s';

-- Per-user, per-mail choice "load remote images for this mail". A row means the user asked for this
-- exact mail's images; absence means blocked. No per-sender trust, no global setting.
CREATE TABLE IF NOT EXISTS public.email_message_remote_images (
  tenant_id uuid NOT NULL REFERENCES public.tenant(id) ON DELETE CASCADE,
  email_message_id uuid NOT NULL,
  user_id uuid NOT NULL,
  loaded_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id,email_message_id,user_id),
  FOREIGN KEY (tenant_id,email_message_id) REFERENCES public.email_message(tenant_id,id) ON DELETE CASCADE,
  FOREIGN KEY (user_id,tenant_id) REFERENCES public.user_roles(user_id,tenant_id) ON DELETE CASCADE
);
ALTER TABLE public.email_message_remote_images OWNER TO sara_migration_admin;
ALTER TABLE public.email_message_remote_images ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.email_message_remote_images FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS sara_app_owner_scope ON public.email_message_remote_images;
CREATE POLICY sara_app_owner_scope ON public.email_message_remote_images
  FOR ALL TO sara_app
  USING (public.app_can_access_tenant(tenant_id) AND user_id=public.app_current_user_id())
  WITH CHECK (public.app_can_access_tenant(tenant_id) AND user_id=public.app_current_user_id());
REVOKE ALL ON TABLE public.email_message_remote_images FROM PUBLIC,anon,authenticated,service_role;
GRANT SELECT,INSERT ON TABLE public.email_message_remote_images TO sara_app;
COMMENT ON TABLE public.email_message_remote_images IS
  'User chose to load remote images for exactly this mail; per user and per mail, never per sender.';
