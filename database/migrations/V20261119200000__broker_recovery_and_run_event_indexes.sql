-- 20.7 S2: indexes for staged broker recovery and run event lookup.
-- The maintainer creates these indexes CONCURRENTLY before applying this migration.
SET LOCAL lock_timeout='2s';

CREATE INDEX IF NOT EXISTS idx_tool_broker_run_capability_created_v1
  ON public.tool_broker_run (tenant_id, capability_id, adapter_key, created_at, id);
CREATE INDEX IF NOT EXISTS idx_evidence_research_run_broker_v1
  ON public.evidence_research_run (tenant_id, tool_broker_run_id);
CREATE INDEX IF NOT EXISTS idx_agent_session_event_tenant_run_type_v1
  ON public.agent_session_event (tenant_id, run_id, event_type);
