SET LOCAL lock_timeout = '2s';

-- object_projection_commit_head_v1 is SECURITY DEFINER, owned by sara_migration_admin.
-- FORCE RLS also applies to that owner. The owner already has tenant-scoped SELECT/UPDATE
-- policies, but its first INSERT has no policy and fails after the transition is recorded.
-- Admit exactly the same initial head as the existing sara_app INSERT policy; the function's
-- tenant/identity/visibility checks and immutable transition fence remain in force.
CREATE POLICY semantic_payload_owner_projection_head_insert
  ON public.object_projection_head
  FOR INSERT TO sara_migration_admin
  WITH CHECK (
    public.app_current_tenant_id() = tenant_id
    AND public.atomic_unit_object_ref_visible_v1(tenant_id, object_ref_id)
    AND public.object_projection_visible_flat_v1(tenant_id, workspace_key, current_projection_id)
  );
