SET LOCAL lock_timeout = '2s';

-- Concurrent lazy default seeding produced five identical active bindings per embedding key.
-- Master deactivated the existing duplicates; before applying, re-check that active duplicate
-- groups on this exact tuple are zero. This migration does not clean up or change any rows.
CREATE UNIQUE INDEX idx_ai_runtime_profile_binding_active_unique
  ON public.ai_runtime_profile_binding (
    tenant_id,
    runtime_key,
    scope_type,
    (coalesce(scope_id, '00000000-0000-0000-0000-000000000000'::uuid)),
    profile_id
  )
  WHERE is_active;
