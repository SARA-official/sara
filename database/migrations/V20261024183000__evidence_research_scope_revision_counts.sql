-- 5.36 (unterbau, B-25): scope revision + run counters without table rewrite.
-- Isolated proof: internal notes (relfilenodes and row signatures unchanged).
-- Night-only CONCURRENTLY indexes are separate: 536-no-rewrite-night-index-input.sql
-- Standalone metadata-only Schema V1 day input. the maintainer allocates the version.
-- No DEFAULT, generated column, constraint validation, index or global row update.
-- Existing owners, table grants and RLS remain unchanged. Old application writers are compatible.
SET LOCAL lock_timeout = '2s';

ALTER TABLE public.evidence_research_candidate ADD COLUMN scope_revision bigint;
ALTER TABLE public.evidence_research_finding ADD COLUMN scope_revision bigint;
ALTER TABLE public.evidence_research_run
  ADD COLUMN counts_scope_revision bigint,
  ADD COLUMN candidate_source_counts jsonb,
  ADD COLUMN finding_count bigint;

CREATE FUNCTION public.maintain_evidence_research_counts()
RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER
SET search_path = pg_catalog, public
AS $$
DECLARE
  is_candidate boolean := TG_TABLE_NAME = 'evidence_research_candidate';
  old_kind text;
  new_kind text;
  old_side boolean;
  target_tenant uuid;
  target_run uuid;
  target_revision bigint;
  target_kind text;
  delta integer;
  run_row record;
  active_revision bigint;
  next_count bigint;
  old_revision bigint;
  new_revision bigint;
BEGIN
  IF is_candidate THEN
    IF TG_OP <> 'INSERT' THEN old_kind := OLD.source_kind; END IF;
    IF TG_OP <> 'DELETE' THEN new_kind := NEW.source_kind; END IF;
  END IF;
  IF TG_OP <> 'INSERT' THEN
    old_revision := COALESCE(OLD.scope_revision, CASE WHEN OLD.metadata_json ->> '_scope_revision' ~ '^[0-9]+$'
      THEN (OLD.metadata_json ->> '_scope_revision')::bigint ELSE 0 END);
  END IF;
  IF TG_OP <> 'DELETE' THEN
    new_revision := COALESCE(NEW.scope_revision, CASE WHEN NEW.metadata_json ->> '_scope_revision' ~ '^[0-9]+$'
      THEN (NEW.metadata_json ->> '_scope_revision')::bigint ELSE 0 END);
  END IF;
  -- NULL-to-typed materialization and source-read receipts do not change effective membership.
  IF TG_OP = 'UPDATE' AND OLD.tenant_id = NEW.tenant_id AND OLD.run_id = NEW.run_id
      AND old_revision = new_revision AND old_kind IS NOT DISTINCT FROM new_kind THEN
    RETURN NULL;
  END IF;

  FOREACH old_side IN ARRAY ARRAY[true, false] LOOP
    IF (old_side AND TG_OP = 'INSERT') OR (NOT old_side AND TG_OP = 'DELETE') THEN CONTINUE; END IF;
    IF old_side THEN
      target_tenant := OLD.tenant_id; target_run := OLD.run_id;
      target_revision := old_revision; target_kind := old_kind; delta := -1;
    ELSE
      target_tenant := NEW.tenant_id; target_run := NEW.run_id;
      target_revision := new_revision; target_kind := new_kind; delta := 1;
    END IF;
    SELECT input_json, counts_scope_revision, candidate_source_counts, finding_count
    INTO run_row FROM public.evidence_research_run
    WHERE tenant_id = target_tenant AND id = target_run FOR UPDATE;
    IF NOT FOUND THEN
      -- A cascade from deletion of the owning run needs no surviving counter.
      IF TG_OP = 'DELETE' THEN CONTINUE; END IF;
      RAISE EXCEPTION 'Evidence Research counter run not accessible' USING ERRCODE = '42501';
    END IF;
    active_revision := CASE WHEN run_row.input_json ->> '_scope_revision' ~ '^[0-9]+$'
      THEN (run_row.input_json ->> '_scope_revision')::bigint ELSE 0 END;
    -- New Store activity initializes under its EXISTING run lock before the material
    -- statement. Legacy writers leave unknown/stale counters unknown; reads use exact
    -- legacy fallback. Never recount AFTER a row: later rows of the same SQL statement
    -- may already be visible, and subsequent AFTER events would count them twice.
    IF run_row.counts_scope_revision IS DISTINCT FROM active_revision
        OR run_row.candidate_source_counts IS NULL OR run_row.finding_count IS NULL THEN
      CONTINUE;
    END IF;
    IF target_revision <> active_revision THEN CONTINUE; END IF;
    IF is_candidate THEN
      next_count := COALESCE((run_row.candidate_source_counts ->> target_kind)::bigint, 0) + delta;
      IF next_count < 0 THEN RAISE EXCEPTION 'Evidence Research candidate counter underflow'; END IF;
      UPDATE public.evidence_research_run
      SET candidate_source_counts = CASE WHEN next_count = 0 THEN candidate_source_counts - target_kind
        ELSE jsonb_set(candidate_source_counts, ARRAY[target_kind], to_jsonb(next_count), true) END
      WHERE tenant_id = target_tenant AND id = target_run;
    ELSE
      UPDATE public.evidence_research_run SET finding_count = finding_count + delta
      WHERE tenant_id = target_tenant AND id = target_run;
    END IF;
  END LOOP;
  RETURN NULL;
END
$$;
ALTER FUNCTION public.maintain_evidence_research_counts() OWNER TO sara_migration_admin;
REVOKE ALL ON FUNCTION public.maintain_evidence_research_counts() FROM PUBLIC;

CREATE TRIGGER evidence_research_candidate_counts
AFTER INSERT OR DELETE OR UPDATE OF tenant_id, run_id, source_kind, metadata_json
ON public.evidence_research_candidate FOR EACH ROW
EXECUTE FUNCTION public.maintain_evidence_research_counts();
CREATE TRIGGER evidence_research_finding_counts
AFTER INSERT OR DELETE OR UPDATE OF tenant_id, run_id, metadata_json
ON public.evidence_research_finding FOR EACH ROW
EXECUTE FUNCTION public.maintain_evidence_research_counts();
