-- Narrow staged evidence recovery to the broker capability and adapter.
-- The maintainer applies this additive index before integration.
-- No owner, grant, RLS, policy, or data changes.
SET LOCAL lock_timeout='5s';
CREATE INDEX IF NOT EXISTS idx_tool_broker_run_evidence_recovery_v1
  ON public.tool_broker_run (tenant_id, created_at, id)
  WHERE capability_id='workspace.evidence-research'
    AND adapter_key='sara.workplanner.evidence-research';
