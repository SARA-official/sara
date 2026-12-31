-- Persist meaning once per exact input under the current actor, never on a page read.
SET LOCAL lock_timeout='2s';
CREATE TABLE public.lagebild_hint_judgment (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES public.tenant(id) ON DELETE CASCADE,
  user_id uuid NOT NULL,
  input_hash text NOT NULL CHECK (length(input_hash)=64),
  status text NOT NULL CHECK (status IN ('active','completed','failed')),
  verdict jsonb,
  error_code text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE(tenant_id,user_id,input_hash)
);
ALTER TABLE public.lagebild_hint_judgment OWNER TO sara_migration_admin;
ALTER TABLE public.lagebild_hint_judgment ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.lagebild_hint_judgment FORCE ROW LEVEL SECURITY;
CREATE POLICY lagebild_hint_judgment_read ON public.lagebild_hint_judgment FOR SELECT TO sara_app
 USING (public.app_can_access_tenant(tenant_id) AND (user_id=public.app_current_user_id()
  OR public.app_current_tenant_role()='worker'
  OR (public.app_current_tenant_role()='platform_worker' AND public.app_is_platform_admin())));
CREATE POLICY lagebild_hint_judgment_write ON public.lagebild_hint_judgment FOR INSERT TO sara_app
 WITH CHECK(public.app_can_access_tenant(tenant_id) AND user_id=public.app_current_user_id());
CREATE POLICY lagebild_hint_judgment_update ON public.lagebild_hint_judgment FOR UPDATE TO sara_app
 USING(public.app_can_access_tenant(tenant_id) AND user_id=public.app_current_user_id())
 WITH CHECK(public.app_can_access_tenant(tenant_id) AND user_id=public.app_current_user_id());
REVOKE ALL ON public.lagebild_hint_judgment FROM PUBLIC,anon,authenticated,service_role,sara_migration_executor;
GRANT SELECT,INSERT,UPDATE ON public.lagebild_hint_judgment TO sara_app;
-- Stored with the event; the version/hash binds this value to the title actually judged.
ALTER TABLE public.calendar_event ADD COLUMN lagebild_hint_semantics jsonb;
COMMENT ON COLUMN public.calendar_event.lagebild_hint_semantics IS 'Versioned, actor-authorized calendar meaning; no provider raw data is changed.';
