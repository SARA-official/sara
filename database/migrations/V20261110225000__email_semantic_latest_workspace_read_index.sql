-- 21.10 DELTA #2: workspaceListSelectionSql (EmailGateEmailsService.ts) consumed
-- 169.7 s / 151 calls (1124 ms mean, 7.2% DB time), 2026-11-10 18:47-19:16Z.
-- latest_b filters tenant + base email IDs and selects the newest route by exactly
-- this order. The existing unique (tenant_id,email_id,lane_version) index can find
-- the history but does not provide the newest-first order or cover route_decision.
-- Supply that order and cover only the small route needed by this CTE.
-- Additive index only: no row, policy, ownership, grant or query semantics change.
SET LOCAL lock_timeout='5s';
CREATE INDEX IF NOT EXISTS idx_email_semantic_workspace_latest
  ON public.email_semantic (tenant_id, email_id, processed_at DESC, created_at DESC)
  INCLUDE (route_decision);
