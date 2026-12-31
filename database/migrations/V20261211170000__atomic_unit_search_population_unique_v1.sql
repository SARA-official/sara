-- One population row per (tenant, workspace, unit, candidate kind).
--
-- S31 carries the S30 migration, renamed from V20261211140000 (never merged) to V20261211170000,
-- which lies above the Demo maximum 20261211130000 and above an internal task, and adds
-- exactly two things:
--   * GRANT UPDATE on the population table to sara_rls_definer. The refresh function runs as that
--     role and INSERT ... ON CONFLICT DO UPDATE needs UPDATE as well as INSERT; without it the
--     first knowledge write on an isolated Schema V1 database failed with "permission denied for
--     table atomic_unit_search_population_v1" (decided 11.12.2026 04:43 Vienna).
--   * the recheck branch keeps the S28 logic "mark for recheck only" and never aborts the writer:
--     the marker is inserted per unit inside a subtransaction, and an existing marker (unique
--     violation) means "already marked". Measured on an isolated Schema V1 database:
--     ON CONFLICT DO NOTHING in REPEATABLE READ and SERIALIZABLE still raises "could not
--     serialize access due to concurrent update" when another writer marked the same unit, and
--     that aborts the application's real write; the S28 plain INSERT plus an exception handler
--     stays quiet in both isolation levels and leaves exactly one marker per unit.
--
-- Cause of the duplicate rows found on Demo 11.12.2026 04:13 Vienna (S28 regression report):
-- atomic_unit_search_population_rows_v1 emits one 'active' row per active head of a unit, and two
-- Demo units carry two heads with exposure_state = 'active' at the same time. Each head came from
-- its own 'activated' transition (unit_sequence 2 and 3) and the earlier head was never retired:
--   unit 75a07d6a-c7e2-595f-adb5-bfde17568614: heads 65428aa0-ecb9-4b12-a475-34837b7866e6
--     (created 2026-12-02 00:28:39 UTC) and 75ad9fb1-a457-4677-86a6-b7d44b259d6a (00:30:23 UTC)
--   unit e5698952-2e3a-55dc-ae1e-fe901b28321c: heads 08da919b-bb21-4901-a3e4-4dc8a1a9df39
--     (created 2026-11-05 05:58:50 UTC) and 56bdc4bf-0faf-439c-af2c-0fadb52a0d91 (06:45:49 UTC)
-- No trigger fired twice. The transition trigger of the second activation refreshed the unit and the
-- rows function returned one row per active head, so one refresh wrote both rows in one statement.
-- The old read form returns the same two rows for e5698952 (2 result rows for one unit).
--
-- This migration keeps the younger row per key (head created_at, then head id), adds the unique
-- index and rewrites the two write statements of atomic_unit_search_population_refresh_v1 to use
-- ON CONFLICT (tenant_id, workspace_key, unit_id, candidate_kind) DO UPDATE, so a duplicate inside
-- one refresh collapses to the younger row instead of failing ("cannot affect row a second time").
--
-- Rollback: drop the unique index, restore the previous function body from V20261211000000,
-- revoke UPDATE on atomic_unit_search_population_v1 and SELECT (created_at) on atomic_unit_head
-- from sara_rls_definer.
SET LOCAL lock_timeout = '2s';
SET LOCAL search_path TO 'pg_catalog', 'public', 'pg_temp';

SET LOCAL ROLE sara_migration_admin;
-- The refresh function below picks the younger head by its creation time; the definer role did not
-- hold that column yet. Column SELECT only, no policy or application grant changes.
GRANT SELECT (created_at) ON public.atomic_unit_head TO sara_rls_definer;

-- Keep the row whose head was created last, ties broken by head id, then physical order. Historical
-- and notice rows carry no head and are already unique per unit.
SET LOCAL ROLE sara_rls_definer;
WITH ranked AS (
  SELECT population.ctid,
    row_number() OVER (
      PARTITION BY population.tenant_id, population.workspace_key, population.unit_id, population.candidate_kind
      ORDER BY head_row.created_at DESC NULLS LAST, population.head_id DESC NULLS LAST, population.ctid DESC) AS rank
  FROM public.atomic_unit_search_population_v1 population
  LEFT JOIN public.atomic_unit_head head_row
    ON head_row.tenant_id = population.tenant_id AND head_row.workspace_key = population.workspace_key
    AND head_row.id = population.head_id
)
DELETE FROM public.atomic_unit_search_population_v1 population
USING ranked
WHERE population.ctid = ranked.ctid AND ranked.rank > 1;

SET LOCAL ROLE sara_migration_admin;
CREATE UNIQUE INDEX atomic_unit_search_population_v1_kind_unique
  ON public.atomic_unit_search_population_v1 (tenant_id, workspace_key, unit_id, candidate_kind);
-- The READ COMMITTED write below uses ON CONFLICT DO UPDATE, which needs UPDATE as well as INSERT.
-- The definer role holds SELECT, INSERT and DELETE from V20261211000000; this is the missing right.
GRANT UPDATE ON public.atomic_unit_search_population_v1 TO sara_rls_definer;

SET LOCAL ROLE sara_rls_definer;
CREATE OR REPLACE FUNCTION public.atomic_unit_search_population_refresh_v1(p_tenant uuid, p_workspace uuid, p_unit_ids uuid[])
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public
AS $refresh$
DECLARE
  units uuid[];
  recheck_unit uuid;
BEGIN
  SELECT array_agg(DISTINCT unit.id ORDER BY unit.id) INTO units FROM unnest(p_unit_ids) unit(id) WHERE unit.id IS NOT NULL;
  IF units IS NULL THEN
    RETURN;
  END IF;
  -- One lock per unit, fixed order. The statements below start after the lock and, in READ COMMITTED,
  -- read every transaction that changed these units and committed before.
  PERFORM pg_advisory_xact_lock(2163, keys.lock_key)
  FROM (SELECT DISTINCT hashtext(unit.id::text) AS lock_key FROM unnest(units) unit(id) ORDER BY 1) keys;
  IF current_setting('transaction_isolation') = 'read committed' THEN
    DELETE FROM public.atomic_unit_search_population_v1 stored
    WHERE stored.tenant_id = p_tenant AND stored.workspace_key = p_workspace AND stored.unit_id = ANY(units);
    -- A unit can carry two active heads (see the header). Keep the younger one per key, the same
    -- choice the backfill made, and let ON CONFLICT cover rows another transaction left behind.
    INSERT INTO public.atomic_unit_search_population_v1
    SELECT DISTINCT ON (rows.unit_id, rows.candidate_kind) rows.*
    FROM public.atomic_unit_search_population_rows_v1(p_tenant, p_workspace, units) rows
    LEFT JOIN public.atomic_unit_head head_row
      ON head_row.tenant_id = p_tenant AND head_row.workspace_key = p_workspace AND head_row.id = rows.head_id
    ORDER BY rows.unit_id, rows.candidate_kind, head_row.created_at DESC NULLS LAST, rows.head_id DESC NULLS LAST
    ON CONFLICT (tenant_id, workspace_key, unit_id, candidate_kind) DO UPDATE
    SET head_id = EXCLUDED.head_id, head_version = EXCLUDED.head_version, exposure_state = EXCLUDED.exposure_state,
      contradiction_group_id = EXCLUDED.contradiction_group_id,
      current_assessment_id = EXCLUDED.current_assessment_id,
      is_retracted_notice = EXCLUDED.is_retracted_notice, retired_at = EXCLUDED.retired_at,
      retirement_state = EXCLUDED.retirement_state, superseding_unit_id = EXCLUDED.superseding_unit_id,
      reason_text = EXCLUDED.reason_text, resolved_authority_class = EXCLUDED.resolved_authority_class,
      support_state = EXCLUDED.support_state, confirmation_state = EXCLUDED.confirmation_state;
  ELSE
    -- A snapshot from before the lock cannot recompute, and deleting rows a concurrent transaction
    -- already replaced would be a serialization failure for this writer. The reader computes these
    -- units live until the next READ COMMITTED refresh replaces all their rows. Mark only: a
    -- concurrent writer may have marked the same unit already, so each insert runs in its own
    -- subtransaction and a duplicate key means "already marked" (S28 logic). ON CONFLICT would
    -- turn that race into a serialization failure and abort this application write.
    FOR recheck_unit IN SELECT DISTINCT unit.id FROM unnest(units) unit(id) ORDER BY 1 LOOP
      BEGIN
        INSERT INTO public.atomic_unit_search_population_v1 (tenant_id, workspace_key, unit_id, candidate_kind)
        VALUES (p_tenant, p_workspace, recheck_unit, 'recheck');
      EXCEPTION WHEN unique_violation THEN
        NULL;
      END;
    END LOOP;
  END IF;
END;
$refresh$;