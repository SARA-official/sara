-- 10.84 B3: exactly one owner-scoped handoff for a stored B-result revision.
SET LOCAL lock_timeout='2s';
CREATE TABLE public.structure_handoff (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES public.tenant(id),
  user_id uuid NOT NULL,
  b_result_id uuid NOT NULL REFERENCES public.b_result(id),
  handoff_key text NOT NULL,
  delivered_by text NOT NULL CHECK (delivered_by IN ('c','source')),
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','consumed')),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  consumed_at timestamptz,
  consumed_by uuid,
  UNIQUE (tenant_id,user_id,handoff_key),
  CHECK ((status='pending' AND consumed_at IS NULL AND consumed_by IS NULL)
    OR (status='consumed' AND consumed_at>=created_at AND consumed_at IS NOT NULL AND consumed_by IS NOT NULL))
);
ALTER TABLE public.structure_handoff OWNER TO sara_migration_admin;
ALTER TABLE public.structure_handoff ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.structure_handoff FORCE ROW LEVEL SECURITY;
CREATE POLICY structure_handoff_owner_read ON public.structure_handoff FOR SELECT TO sara_app
  USING(public.app_can_access_tenant(tenant_id) AND user_id=public.app_current_user_id());
CREATE POLICY structure_handoff_owner_insert ON public.structure_handoff FOR INSERT TO sara_app
  WITH CHECK(public.app_can_access_tenant(tenant_id) AND user_id=public.app_current_user_id()
    AND EXISTS(SELECT 1 FROM public.b_result result WHERE result.id=b_result_id
      AND result.tenant_id=structure_handoff.tenant_id AND result.user_id=structure_handoff.user_id));
CREATE POLICY structure_handoff_owner_update ON public.structure_handoff FOR UPDATE TO sara_app
  USING(public.app_can_access_tenant(tenant_id) AND user_id=public.app_current_user_id())
  WITH CHECK(public.app_can_access_tenant(tenant_id) AND user_id=public.app_current_user_id()
    AND (consumed_by IS NULL OR EXISTS(SELECT 1 FROM public.chat_messages message
      JOIN public.chat_threads thread ON thread.id=message.thread_id WHERE message.id=consumed_by
        AND thread.tenant_id=structure_handoff.tenant_id AND thread.owner_user_id=structure_handoff.user_id)));
REVOKE ALL ON public.structure_handoff FROM PUBLIC,anon,authenticated,service_role;
GRANT SELECT,INSERT ON public.structure_handoff TO sara_app;
GRANT UPDATE(status,consumed_at,consumed_by) ON public.structure_handoff TO sara_app;
