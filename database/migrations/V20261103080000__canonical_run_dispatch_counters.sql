SET LOCAL lock_timeout = '2s';

-- 5.45: additive telemetry on the existing tenant-scoped run owner. Historical runs were not
-- measured: retain NULL rather than claim zero. Only future INSERTs receive 0/0 defaults.
-- Existing owner sara_migration_admin, RLS/FORCE RLS and table-level sara_app SELECT/UPDATE grants
-- remain unchanged; no new role, grant, policy, trigger or business-data write is needed.
ALTER TABLE public.agent_session_run
  ADD COLUMN rejected_steps integer CHECK (rejected_steps >= 0),
  ADD COLUMN repaired_calls integer CHECK (repaired_calls >= 0);
ALTER TABLE public.agent_session_run
  ALTER COLUMN rejected_steps SET DEFAULT 0,
  ALTER COLUMN repaired_calls SET DEFAULT 0;
COMMENT ON COLUMN public.agent_session_run.rejected_steps IS
  'Rejected model-issued steps, atomically counted with settlement; NULL means historical/unmeasured.';
COMMENT ON COLUMN public.agent_session_run.repaired_calls IS
  'Calls with at least one applied argument repair, atomically counted once per step; NULL means historical/unmeasured.';
