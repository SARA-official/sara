-- The knowledge text search reads its counting base from a synchronously maintained table.
--
-- Measured on Demo 2026-12-10 22:31 to 22:46 Vienna (internal notes):
-- the candidate statement of buildKnowledgeCandidateSql (branch narrowPopulation, P13) rebuilds the same
-- counting base for every question (visible units with head, transitions, assessment, trash and
-- retirement; 9,849 rows, 460 to 530 ms). Replayed with that base stored: same rows, order and counts,
-- 4 words median 1,027 -> 626 ms, 12 words 1,319 -> 1,017 ms.
--
-- atomic_unit_search_population_v1 holds, per non-development unit, the candidate rows of that base
-- without any text part and without any visibility decision:
--   active      an active head with an assessment, for its current unit
--   contested   a contested head, for every member unit with a transition in its contradiction group
--               and the head's subject, scope, label and label version
--   historical  every unit as an occurrence; the reader keeps the labels of the code registry
--               HISTORICAL_EVENT_LABELS, so the registry stays the one list
--   notice      a withdrawn or corrected unit with its retirement event
--   recheck     written by a trigger outside READ COMMITTED; the reader computes that unit live
-- Each row already passed the unit-level filters of the old population (an assessment exists; not
-- trashed and not retired unless it is a notice) and carries the resolved assessment fields.
-- The reader applies every visibility rule as before, under the unchanged row policies: a row with a
-- head only while the head is in its RLS-filtered heads, contested only for a contested head there,
-- historical and notice only without a live head there, every row only with its unit in visible_units.
--
-- Maintenance is synchronous, in the writing transaction, by statement triggers on atomic_unit (INSERT),
-- atomic_unit_head (INSERT, UPDATE: old and new current unit, members of old and new group),
-- atomic_unit_transition (INSERT: unit, superseding unit, members of the group), atomic_unit_assessment
-- (INSERT) and atomic_unit_trash (INSERT, UPDATE, DELETE). atomic_unit_search_population_refresh_v1()
-- takes a transaction advisory lock per unit in a fixed order, deletes the unit's rows and recomputes
-- them; group members are read only after a lock per contradiction group, so a head change and a new
-- group transition of another transaction serialise. Outside READ COMMITTED a trigger cannot see
-- concurrent commits, so it adds one 'recheck' row per unit.
--
-- Security context. The base tables are FORCE ROW LEVEL SECURITY, and sara_migration_admin has no select
-- policy on atomic_unit_head, atomic_unit_assessment, atomic_unit_trash or (outside a credential purge)
-- atomic_unit_transition. The functions are therefore owned by the existing NOLOGIN/BYPASSRLS definer
-- role sara_rls_definer (pattern of V20261024100000), which receives column SELECT on the five base
-- tables and SELECT, INSERT, DELETE on the new table. No RLS policy of an existing table changes, no
-- application role gains a privilege on an existing table, the NoAI rule is untouched. sara_app may
-- only SELECT the new table, under a policy with the exact expression of sara_app_atomic_unit_select
-- on atomic_unit_transition. No function is executable by an application role.
--
-- Rollback: a follow-up migration drops the triggers, the functions, the table and the partial index,
-- then revokes the column grants of sara_rls_definer listed below.
SET LOCAL lock_timeout = '2s';
SET LOCAL search_path TO 'pg_catalog', 'public', 'pg_temp';

CREATE TABLE public.atomic_unit_search_population_v1 (
  tenant_id uuid NOT NULL,
  workspace_key uuid NOT NULL,
  unit_id uuid NOT NULL,
  head_id uuid,
  candidate_kind text NOT NULL,
  head_version bigint,
  exposure_state text,
  contradiction_group_id uuid,
  current_assessment_id uuid,
  is_retracted_notice boolean,
  retired_at timestamptz,
  retirement_state text,
  superseding_unit_id uuid,
  reason_text text,
  resolved_authority_class text,
  support_state text,
  confirmation_state text,
  CONSTRAINT atomic_unit_search_population_v1_kind_check
    CHECK (candidate_kind IN ('active', 'contested', 'historical', 'notice', 'recheck'))
);
CREATE INDEX idx_atomic_unit_search_population_v1_unit
  ON public.atomic_unit_search_population_v1 (tenant_id, workspace_key, unit_id);
ALTER TABLE public.atomic_unit_search_population_v1 OWNER TO sara_migration_admin;
ALTER TABLE public.atomic_unit_search_population_v1 ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.atomic_unit_search_population_v1
  FROM PUBLIC, anon, authenticated, service_role, sara_app;
GRANT SELECT ON public.atomic_unit_search_population_v1 TO sara_app;
CREATE POLICY sara_app_atomic_unit_select ON public.atomic_unit_search_population_v1
  FOR SELECT TO sara_app USING (
  (app_current_tenant_id() = tenant_id)
  AND CASE WHEN ((SELECT current_setting('app.atomic_unit_visibility_mode'::text, true)) = 'bulk'::text)
    THEN NOT ((tenant_id, workspace_key, unit_id) IN (SELECT b.tenant_id, b.workspace_key, b.unit_id FROM public.atomic_unit_blocked_unit_set_v1() b(tenant_id, workspace_key, unit_id)))
    ELSE NOT EXISTS (SELECT 1 FROM public.atomic_unit_blocked_ref_use_v1 blocked
    WHERE blocked.tenant_id = atomic_unit_search_population_v1.tenant_id AND blocked.workspace_key = atomic_unit_search_population_v1.workspace_key AND blocked.unit_id = atomic_unit_search_population_v1.unit_id OFFSET 0) END
);

-- The reader still reads the context and contradiction transitions live (Demo: 738 of 90,358 rows).
CREATE INDEX idx_atomic_unit_transition_search_context_v1
  ON public.atomic_unit_transition (tenant_id, workspace_key)
  WHERE contradiction_group_id IS NOT NULL OR next_state IN ('superseded', 'contradicted')
    OR transition_type = 'user_correct'
    OR (transition_type = 'evidence_changed' AND reason_code = 'OWNER_CORRECTION_EVIDENCE');

GRANT SELECT (tenant_id, workspace_key, id, subject_object_ref_id, primary_scope_object_ref_id, label_key, label_schema_version)
  ON public.atomic_unit TO sara_rls_definer;
GRANT SELECT (tenant_id, workspace_key, id, current_unit_id, current_assessment_id, head_version, exposure_state,
  contradiction_group_id, subject_object_ref_id, primary_scope_object_ref_id, label_key, label_semantic_major_version)
  ON public.atomic_unit_head TO sara_rls_definer;
GRANT SELECT (tenant_id, workspace_key, unit_id, unit_sequence, affected_head_key, previous_state, next_state,
  transition_type, created_at, superseding_unit_id, reason_text, contradiction_group_id)
  ON public.atomic_unit_transition TO sara_rls_definer;
GRANT SELECT (tenant_id, workspace_key, unit_id, id, created_at, resolved_authority_class, support_state, confirmation_state)
  ON public.atomic_unit_assessment TO sara_rls_definer;
GRANT SELECT (tenant_id, workspace_key, unit_id, deleted_at) ON public.atomic_unit_trash TO sara_rls_definer;
GRANT SELECT, INSERT, DELETE ON public.atomic_unit_search_population_v1 TO sara_rls_definer;

SET LOCAL ROLE sara_rls_definer;

-- The candidate rows of the given units: current_candidates, retirement notices and the population
-- filters of buildKnowledgeCandidateSql (narrowPopulation), without text and without visibility.
CREATE FUNCTION public.atomic_unit_search_population_rows_v1(p_tenant uuid, p_workspace uuid, p_unit_ids uuid[])
RETURNS SETOF public.atomic_unit_search_population_v1
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, public
AS $rows$
  WITH units AS MATERIALIZED (
    SELECT u.id, u.subject_object_ref_id, u.primary_scope_object_ref_id, u.label_key, u.label_schema_version
    FROM public.atomic_unit u
    WHERE u.tenant_id = p_tenant AND u.workspace_key = p_workspace AND u.id = ANY(p_unit_ids)
      AND (u.label_key COLLATE "C" < 'dev.' OR u.label_key COLLATE "C" >= 'dev/')
  ), transitions AS MATERIALIZED (
    SELECT t.unit_id, t.unit_sequence, t.affected_head_key, t.previous_state, t.next_state, t.transition_type,
      t.created_at, t.superseding_unit_id, t.reason_text, t.contradiction_group_id
    FROM public.atomic_unit_transition t
    WHERE t.tenant_id = p_tenant AND t.workspace_key = p_workspace AND t.unit_id IN (SELECT id FROM units)
  ), retired AS MATERIALIZED (
    SELECT latest.unit_id, latest.next_state
    FROM (
      SELECT DISTINCT ON (unit_id) unit_id, next_state
      FROM transitions
      WHERE affected_head_key IS NULL
      ORDER BY unit_id, unit_sequence DESC
    ) latest
    WHERE latest.next_state IN ('superseded', 'invalidated', 'expired', 'archived')
  ), retirement_events AS (
    SELECT DISTINCT ON (event.unit_id) event.unit_id, event.transition_type AS retirement_type,
      event.created_at AS retirement_at, event.superseding_unit_id AS replacement_unit_id,
      event.reason_text AS retirement_reason_text
    FROM transitions event JOIN retired ON retired.unit_id = event.unit_id
    WHERE event.affected_head_key IS NULL AND retired.next_state IN ('invalidated', 'superseded')
      AND (event.previous_state IS DISTINCT FROM event.next_state
        OR event.transition_type IN ('user_retract', 'user_forget', 'retracted'))
    ORDER BY event.unit_id, event.unit_sequence DESC
  ), current_candidates AS (
    SELECT h.id AS head_id, 'active'::text AS candidate_kind, h.head_version, h.exposure_state,
      h.contradiction_group_id, h.current_assessment_id, h.current_unit_id AS unit_id
    FROM public.atomic_unit_head h
    WHERE h.tenant_id = p_tenant AND h.workspace_key = p_workspace
      AND h.current_unit_id IN (SELECT id FROM units)
      AND h.exposure_state = 'active' AND h.current_assessment_id IS NOT NULL
      AND (h.label_key COLLATE "C" < 'dev.' OR h.label_key COLLATE "C" >= 'dev/')
    UNION
    SELECT h.id, 'contested', h.head_version, h.exposure_state, h.contradiction_group_id, NULL::uuid, member.id
    FROM public.atomic_unit_head h
    JOIN transitions transition ON transition.contradiction_group_id = h.contradiction_group_id
    JOIN units member ON member.id = transition.unit_id
      AND member.subject_object_ref_id = h.subject_object_ref_id
      AND member.primary_scope_object_ref_id = h.primary_scope_object_ref_id
      AND member.label_key = h.label_key AND member.label_schema_version = h.label_semantic_major_version
    WHERE h.tenant_id = p_tenant AND h.workspace_key = p_workspace AND h.exposure_state = 'contested'
      AND h.contradiction_group_id IN (SELECT contradiction_group_id FROM transitions WHERE contradiction_group_id IS NOT NULL)
      AND (h.label_key COLLATE "C" < 'dev.' OR h.label_key COLLATE "C" >= 'dev/')
    UNION
    SELECT NULL::uuid, 'historical', NULL::bigint, 'active', NULL::uuid, NULL::uuid, units.id FROM units
  ), candidates AS (
    SELECT c.unit_id, c.head_id, c.candidate_kind, c.head_version, c.exposure_state, c.contradiction_group_id,
      c.current_assessment_id, false AS is_retracted_notice, NULL::timestamptz AS retired_at,
      NULL::text AS retirement_state, NULL::uuid AS superseding_unit_id, NULL::text AS reason_text
    FROM current_candidates c
    UNION ALL
    SELECT retired.unit_id, NULL::uuid, 'notice', NULL::bigint, 'inactive', NULL::uuid, NULL::uuid, true,
      event.retirement_at, retired.next_state, event.replacement_unit_id, event.retirement_reason_text
    FROM retired JOIN retirement_events event ON event.unit_id = retired.unit_id
    WHERE (retired.next_state = 'invalidated' AND event.retirement_type IN ('user_retract', 'user_forget', 'retracted'))
      OR (retired.next_state = 'superseded' AND event.retirement_type IN ('user_correct', 'source_update'))
  ), assessments AS MATERIALIZED (
    SELECT a.unit_id, a.id, a.created_at, a.resolved_authority_class, a.support_state, a.confirmation_state
    FROM public.atomic_unit_assessment a
    WHERE a.tenant_id = p_tenant AND a.workspace_key = p_workspace AND a.unit_id IN (SELECT id FROM units)
  ), latest_assessments AS (
    SELECT DISTINCT ON (unit_id) * FROM assessments ORDER BY unit_id, created_at DESC, id DESC
  )
  SELECT p_tenant, p_workspace, c.unit_id, c.head_id, c.candidate_kind, c.head_version, c.exposure_state,
    c.contradiction_group_id, c.current_assessment_id, c.is_retracted_notice, c.retired_at, c.retirement_state,
    c.superseding_unit_id, c.reason_text,
    COALESCE(fixed.resolved_authority_class, latest.resolved_authority_class),
    COALESCE(fixed.support_state, latest.support_state),
    COALESCE(fixed.confirmation_state, latest.confirmation_state)
  FROM candidates c
  LEFT JOIN assessments fixed ON fixed.id = c.current_assessment_id AND fixed.unit_id = c.unit_id
  LEFT JOIN latest_assessments latest ON latest.unit_id = c.unit_id AND c.current_assessment_id IS NULL
  WHERE COALESCE(fixed.id, latest.id) IS NOT NULL
    AND (c.is_retracted_notice OR NOT EXISTS (
      SELECT 1 FROM public.atomic_unit_trash trash
      WHERE trash.tenant_id = p_tenant AND trash.workspace_key = p_workspace
        AND trash.unit_id = c.unit_id AND trash.deleted_at IS NOT NULL))
    AND (c.is_retracted_notice OR NOT EXISTS (SELECT 1 FROM retired WHERE retired.unit_id = c.unit_id))
$rows$;

CREATE FUNCTION public.atomic_unit_search_population_refresh_v1(p_tenant uuid, p_workspace uuid, p_unit_ids uuid[])
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public
AS $refresh$
DECLARE
  units uuid[];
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
    INSERT INTO public.atomic_unit_search_population_v1
    SELECT * FROM public.atomic_unit_search_population_rows_v1(p_tenant, p_workspace, units);
  ELSE
    -- A snapshot from before the lock cannot recompute, and deleting rows a concurrent transaction
    -- already replaced would be a serialization failure for this writer. The reader computes these
    -- units live until the next READ COMMITTED refresh replaces all their rows.
    INSERT INTO public.atomic_unit_search_population_v1 (tenant_id, workspace_key, unit_id, candidate_kind)
    SELECT p_tenant, p_workspace, unit.id, 'recheck' FROM unnest(units) unit(id);
  END IF;
END;
$refresh$;

-- Units named by a trigger plus the members of the named contradiction groups, read after the group lock.
CREATE FUNCTION public.atomic_unit_search_population_touch_v1(p_tenant uuid, p_workspace uuid, p_unit_ids uuid[], p_group_ids uuid[])
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public
AS $touch$
DECLARE
  units uuid[] := p_unit_ids;
BEGIN
  IF EXISTS (SELECT 1 FROM unnest(p_group_ids) grp(id) WHERE grp.id IS NOT NULL) THEN
    PERFORM pg_advisory_xact_lock(21632, keys.lock_key)
    FROM (SELECT DISTINCT hashtext(grp.id::text) AS lock_key FROM unnest(p_group_ids) grp(id) WHERE grp.id IS NOT NULL ORDER BY 1) keys;
    SELECT units || coalesce(array_agg(t.unit_id), ARRAY[]::uuid[]) INTO units
    FROM public.atomic_unit_transition t
    WHERE t.tenant_id = p_tenant AND t.workspace_key = p_workspace
      AND t.contradiction_group_id = ANY(p_group_ids);
  END IF;
  PERFORM public.atomic_unit_search_population_refresh_v1(p_tenant, p_workspace, units);
END;
$touch$;

CREATE FUNCTION public.atomic_unit_search_population_unit_sync_v1()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public
AS $sync$
BEGIN
  PERFORM public.atomic_unit_search_population_touch_v1(changed.tenant_id, changed.workspace_key, array_agg(changed.id), ARRAY[]::uuid[])
  FROM new_rows changed GROUP BY changed.tenant_id, changed.workspace_key;
  RETURN NULL;
END;
$sync$;

-- Not named by the card: a unit whose label, label version, subject or scope changes can change its
-- contested membership and whether it belongs to the table at all. Row level, because these updates
-- are rare and a column list cannot be combined with transition tables.
CREATE FUNCTION public.atomic_unit_search_population_unit_change_v1()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public
AS $sync$
BEGIN
  PERFORM public.atomic_unit_search_population_touch_v1(NEW.tenant_id, NEW.workspace_key, ARRAY[NEW.id], ARRAY[]::uuid[]);
  RETURN NULL;
END;
$sync$;

CREATE FUNCTION public.atomic_unit_search_population_head_sync_v1()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public
AS $sync$
BEGIN
  IF TG_OP = 'UPDATE' THEN
    PERFORM public.atomic_unit_search_population_touch_v1(changed.tenant_id, changed.workspace_key,
      array_agg(changed.unit_id), array_agg(changed.group_id))
    FROM (
      SELECT tenant_id, workspace_key, current_unit_id AS unit_id, contradiction_group_id AS group_id FROM old_rows
      UNION ALL
      SELECT tenant_id, workspace_key, current_unit_id, contradiction_group_id FROM new_rows
    ) changed
    GROUP BY changed.tenant_id, changed.workspace_key;
  ELSE
    PERFORM public.atomic_unit_search_population_touch_v1(changed.tenant_id, changed.workspace_key,
      array_agg(changed.current_unit_id), array_agg(changed.contradiction_group_id))
    FROM new_rows changed GROUP BY changed.tenant_id, changed.workspace_key;
  END IF;
  RETURN NULL;
END;
$sync$;

CREATE FUNCTION public.atomic_unit_search_population_transition_sync_v1()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public
AS $sync$
BEGIN
  PERFORM public.atomic_unit_search_population_touch_v1(changed.tenant_id, changed.workspace_key,
    array_agg(changed.unit_id) || array_agg(changed.superseding_unit_id), array_agg(changed.contradiction_group_id))
  FROM new_rows changed GROUP BY changed.tenant_id, changed.workspace_key;
  RETURN NULL;
END;
$sync$;

CREATE FUNCTION public.atomic_unit_search_population_assessment_sync_v1()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public
AS $sync$
BEGIN
  PERFORM public.atomic_unit_search_population_touch_v1(changed.tenant_id, changed.workspace_key, array_agg(changed.unit_id), ARRAY[]::uuid[])
  FROM new_rows changed GROUP BY changed.tenant_id, changed.workspace_key;
  RETURN NULL;
END;
$sync$;

CREATE FUNCTION public.atomic_unit_search_population_trash_sync_v1()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public
AS $sync$
BEGIN
  IF TG_OP = 'INSERT' THEN
    PERFORM public.atomic_unit_search_population_touch_v1(changed.tenant_id, changed.workspace_key, array_agg(changed.unit_id), ARRAY[]::uuid[])
    FROM new_rows changed GROUP BY changed.tenant_id, changed.workspace_key;
  ELSIF TG_OP = 'DELETE' THEN
    PERFORM public.atomic_unit_search_population_touch_v1(changed.tenant_id, changed.workspace_key, array_agg(changed.unit_id), ARRAY[]::uuid[])
    FROM old_rows changed GROUP BY changed.tenant_id, changed.workspace_key;
  ELSE
    PERFORM public.atomic_unit_search_population_touch_v1(changed.tenant_id, changed.workspace_key, array_agg(changed.unit_id), ARRAY[]::uuid[])
    FROM (SELECT tenant_id, workspace_key, unit_id FROM old_rows UNION ALL SELECT tenant_id, workspace_key, unit_id FROM new_rows) changed
    GROUP BY changed.tenant_id, changed.workspace_key;
  END IF;
  RETURN NULL;
END;
$sync$;

REVOKE ALL ON FUNCTION public.atomic_unit_search_population_rows_v1(uuid, uuid, uuid[]),
  public.atomic_unit_search_population_refresh_v1(uuid, uuid, uuid[]),
  public.atomic_unit_search_population_touch_v1(uuid, uuid, uuid[], uuid[]),
  public.atomic_unit_search_population_unit_sync_v1(), public.atomic_unit_search_population_unit_change_v1(),
  public.atomic_unit_search_population_head_sync_v1(),
  public.atomic_unit_search_population_transition_sync_v1(), public.atomic_unit_search_population_assessment_sync_v1(),
  public.atomic_unit_search_population_trash_sync_v1()
  FROM PUBLIC, anon, authenticated, service_role, sara_app;
-- CREATE TRIGGER needs EXECUTE on the trigger function for the table owner; a trigger function
-- cannot be called directly.
GRANT EXECUTE ON FUNCTION public.atomic_unit_search_population_unit_sync_v1(), public.atomic_unit_search_population_unit_change_v1(),
  public.atomic_unit_search_population_head_sync_v1(),
  public.atomic_unit_search_population_transition_sync_v1(), public.atomic_unit_search_population_assessment_sync_v1(),
  public.atomic_unit_search_population_trash_sync_v1()
  TO sara_migration_admin;

SET LOCAL ROLE sara_migration_admin;

-- Triggers first, then the backfill, in one transaction: no write can slip between them.
CREATE TRIGGER atomic_unit_search_population_insert_v1 AFTER INSERT ON public.atomic_unit
  REFERENCING NEW TABLE AS new_rows FOR EACH STATEMENT EXECUTE FUNCTION public.atomic_unit_search_population_unit_sync_v1();
CREATE TRIGGER atomic_unit_search_population_update_v1
  AFTER UPDATE OF label_key, label_schema_version, subject_object_ref_id, primary_scope_object_ref_id ON public.atomic_unit
  FOR EACH ROW EXECUTE FUNCTION public.atomic_unit_search_population_unit_change_v1();
CREATE TRIGGER atomic_unit_search_population_insert_v1 AFTER INSERT ON public.atomic_unit_head
  REFERENCING NEW TABLE AS new_rows FOR EACH STATEMENT EXECUTE FUNCTION public.atomic_unit_search_population_head_sync_v1();
CREATE TRIGGER atomic_unit_search_population_update_v1 AFTER UPDATE ON public.atomic_unit_head
  REFERENCING OLD TABLE AS old_rows NEW TABLE AS new_rows FOR EACH STATEMENT EXECUTE FUNCTION public.atomic_unit_search_population_head_sync_v1();
CREATE TRIGGER atomic_unit_search_population_insert_v1 AFTER INSERT ON public.atomic_unit_transition
  REFERENCING NEW TABLE AS new_rows FOR EACH STATEMENT EXECUTE FUNCTION public.atomic_unit_search_population_transition_sync_v1();
CREATE TRIGGER atomic_unit_search_population_insert_v1 AFTER INSERT ON public.atomic_unit_assessment
  REFERENCING NEW TABLE AS new_rows FOR EACH STATEMENT EXECUTE FUNCTION public.atomic_unit_search_population_assessment_sync_v1();
CREATE TRIGGER atomic_unit_search_population_insert_v1 AFTER INSERT ON public.atomic_unit_trash
  REFERENCING NEW TABLE AS new_rows FOR EACH STATEMENT EXECUTE FUNCTION public.atomic_unit_search_population_trash_sync_v1();
CREATE TRIGGER atomic_unit_search_population_update_v1 AFTER UPDATE ON public.atomic_unit_trash
  REFERENCING OLD TABLE AS old_rows NEW TABLE AS new_rows FOR EACH STATEMENT EXECUTE FUNCTION public.atomic_unit_search_population_trash_sync_v1();
CREATE TRIGGER atomic_unit_search_population_delete_v1 AFTER DELETE ON public.atomic_unit_trash
  REFERENCING OLD TABLE AS old_rows FOR EACH STATEMENT EXECUTE FUNCTION public.atomic_unit_search_population_trash_sync_v1();

-- Backfill every tenant without per-unit locks (the triggers above hold the tables until commit).
SET LOCAL ROLE sara_rls_definer;
INSERT INTO public.atomic_unit_search_population_v1
SELECT population.*
FROM (
  SELECT u.tenant_id, u.workspace_key, array_agg(u.id) AS unit_ids
  FROM public.atomic_unit u
  WHERE u.label_key COLLATE "C" < 'dev.' OR u.label_key COLLATE "C" >= 'dev/'
  GROUP BY u.tenant_id, u.workspace_key
) scope
CROSS JOIN LATERAL public.atomic_unit_search_population_rows_v1(scope.tenant_id, scope.workspace_key, scope.unit_ids) population;
SET LOCAL ROLE sara_migration_admin;
ANALYZE public.atomic_unit_search_population_v1;
