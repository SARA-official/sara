-- An internal isolated matrix (2026-12-16 23:27 Vienna) found
-- one leaking table: foss_welcome_setup, read_leak=1 and update_leak=1.
-- Keep unscoped installation access, including the claimed_at availability check.
-- Rollback: restore USING (true) for both policies and WITH CHECK (true)
-- for UPDATE as in V20261203044000 lines 39-42.
ALTER POLICY foss_welcome_setup_core_read ON public.foss_welcome_setup
  USING (public.app_current_tenant_id() IS NULL
    OR (claimed_at IS NULL AND tenant_id = public.app_current_tenant_id()));

ALTER POLICY foss_welcome_setup_core_update ON public.foss_welcome_setup
  USING (public.app_current_tenant_id() IS NULL
    OR (claimed_at IS NULL AND tenant_id = public.app_current_tenant_id()))
  WITH CHECK (public.app_current_tenant_id() IS NULL
    OR tenant_id = public.app_current_tenant_id());
