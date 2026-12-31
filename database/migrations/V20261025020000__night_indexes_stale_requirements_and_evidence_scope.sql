-- 5.30/5.22 (Kern) stale-requirement lookup + 5.36 (unterbau) evidence scope indexes.
-- Demo got them CONCURRENTLY by hand in the night window 2026-10-25 00:05Z (14 s / 24 s / 8 s,
-- internal notes), so IF NOT EXISTS makes this a no-op there.
-- On a large database run the same three statements CONCURRENTLY by hand first; then this file only records them.
SET LOCAL lock_timeout = '2s';

CREATE INDEX IF NOT EXISTS idx_prepared_object_requirement_current_stale
  ON public.prepared_object_requirement (tenant_id)
  WHERE is_current AND (
    freshness_status IN ('stale', 'expired')
    OR state = 'stale'
    OR readiness_status = 'stale'
  );

CREATE INDEX IF NOT EXISTS idx_evidence_research_candidate_scope_source
  ON public.evidence_research_candidate (tenant_id, run_id, scope_revision, source_kind);

CREATE INDEX IF NOT EXISTS idx_evidence_research_finding_scope
  ON public.evidence_research_finding (tenant_id, run_id, scope_revision);
