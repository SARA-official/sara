-- Keep invoker visibility and the existing per-unit lock key.
-- VOLATILE takes a fresh READ COMMITTED snapshot after a competing writer releases the lock.
SET LOCAL search_path = pg_catalog, public, pg_temp;

create function public.atomic_unit_next_transition_sequence_v1(t uuid, u uuid) returns bigint
language plpgsql volatile security invoker set search_path=pg_catalog,public,pg_temp as $sequence$
declare checked uuid; last_seq bigint;
begin
 select id into strict checked from public.atomic_unit where tenant_id=t and id=u;
 perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('atomic-unit-transition-sequence:'||checked::text,0));
 select unit_sequence into last_seq from public.atomic_unit_transition
 where tenant_id=t and workspace_key='00000000-0000-0000-0000-000000000000'::uuid and unit_id=u
 order by unit_sequence desc limit 1;
 return coalesce(last_seq,0)+1;
end $sequence$;
revoke all on function public.atomic_unit_next_transition_sequence_v1(uuid,uuid) from public;
grant execute on function public.atomic_unit_next_transition_sequence_v1(uuid,uuid) to sara_app;

-- The epoch predicate can use the full transition index prefix only with a fixed workspace.
DO $guard$
BEGIN
 IF NOT EXISTS (SELECT FROM pg_constraint WHERE conrelid='public.atomic_unit_transition'::regclass
   AND conname='atomic_unit_transition_workspace_check' AND convalidated
   AND pg_get_constraintdef(oid)='CHECK ((workspace_key = ''00000000-0000-0000-0000-000000000000''::uuid))')
 THEN RAISE EXCEPTION 'Transition workspace is not fixed'; END IF;
END
$guard$;

-- Static PL/pgSQL statements reuse their plans. CREATE OR REPLACE retains ownership and ACLs.
CREATE OR REPLACE FUNCTION public.atomic_unit_blocked_object_ref_set_v1()
 RETURNS TABLE(object_ref_id uuid)
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'public'
 SET enable_indexscan TO 'on'
AS $function$
BEGIN
  RETURN QUERY
  SELECT object_record.id
  FROM public.object_ref AS object_record
  WHERE object_record.tenant_id = public.app_current_tenant_id()
    AND (object_record.deleted_at IS NOT NULL OR object_record.no_ai_usage);
END
$function$;

CREATE OR REPLACE FUNCTION public.atomic_unit_candidate_visible_v1(target_tenant_id uuid, target_workspace_key uuid, target_candidate_id uuid, target_candidate_created_at timestamp with time zone)
 RETURNS boolean
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'public'
AS $function$
BEGIN
  RETURN (
  SELECT EXISTS (
    SELECT 1
    FROM public.atomic_unit_candidate AS candidate_record
    WHERE candidate_record.tenant_id = target_tenant_id
      AND candidate_record.workspace_key = target_workspace_key
      AND candidate_record.id = target_candidate_id
      AND candidate_record.created_at = target_candidate_created_at
      AND candidate_record.sealed_at IS NOT NULL
      AND public.app_current_tenant_id() = candidate_record.tenant_id
      AND public.atomic_unit_object_ref_visible_v1(
        candidate_record.tenant_id, candidate_record.subject_object_ref_id
      )
      AND public.atomic_unit_object_ref_visible_v1(
        candidate_record.tenant_id, candidate_record.primary_scope_object_ref_id
      )
      AND (
        candidate_record.value_object_ref_id IS NULL
        OR public.atomic_unit_object_ref_visible_v1(
          candidate_record.tenant_id, candidate_record.value_object_ref_id
        )
      )
      AND (
        candidate_record.terminal_artifact_object_ref_id IS NULL
        OR public.atomic_unit_object_ref_visible_v1(
          candidate_record.tenant_id, candidate_record.terminal_artifact_object_ref_id
        )
      )
      AND NOT EXISTS (
        SELECT 1
        FROM public.atomic_unit_candidate_source AS source_record
        WHERE source_record.tenant_id = candidate_record.tenant_id
          AND source_record.workspace_key = candidate_record.workspace_key
          AND source_record.candidate_id = candidate_record.id
          AND source_record.candidate_created_at = candidate_record.created_at
          AND NOT public.atomic_unit_object_ref_visible_v1(
            source_record.tenant_id, source_record.source_object_ref_id
          )
      )
      AND NOT EXISTS (
        SELECT 1
        FROM public.atomic_unit_candidate_evidence AS evidence_record
        WHERE evidence_record.tenant_id = candidate_record.tenant_id
          AND evidence_record.workspace_key = candidate_record.workspace_key
          AND evidence_record.candidate_id = candidate_record.id
          AND evidence_record.candidate_created_at = candidate_record.created_at
          AND NOT public.atomic_unit_object_ref_visible_v1(
            evidence_record.tenant_id, evidence_record.evidence_object_ref_id
          )
      )
  ));
END
$function$;

CREATE OR REPLACE FUNCTION public.atomic_unit_object_ref_visible_v1(target_tenant_id uuid, target_object_ref_id uuid)
 RETURNS boolean
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'public'
AS $function$
BEGIN
  RETURN (
  SELECT
    public.app_current_tenant_id() = target_tenant_id
    AND EXISTS (
      SELECT 1
      FROM public.object_ref AS object_record
      WHERE object_record.tenant_id = target_tenant_id
        AND object_record.id = target_object_ref_id
        AND object_record.deleted_at IS NULL
        AND object_record.no_ai_usage = FALSE
    ));
END
$function$;

CREATE OR REPLACE FUNCTION public.atomic_unit_resolve_object_ref_v1(target_tenant_id uuid, target_object_ref_id uuid)
 RETURNS TABLE(object_ref_id uuid, object_type text, object_id text)
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'public'
AS $function$
BEGIN
  RETURN QUERY
  SELECT
    object_record.id,
    object_record.object_type,
    object_record.object_id::text
  FROM public.object_ref AS object_record
  WHERE public.app_current_tenant_id() = target_tenant_id
    AND object_record.tenant_id = target_tenant_id
    AND object_record.id = target_object_ref_id
    AND object_record.deleted_at IS NULL
    AND object_record.no_ai_usage = FALSE;
END
$function$;

SET LOCAL ROLE sara_rls_definer;
CREATE OR REPLACE FUNCTION public.atomic_unit_search_population_rows_v1(p_tenant uuid, p_workspace uuid, p_unit_ids uuid[])
 RETURNS SETOF atomic_unit_search_population_v1
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'public'
AS $function$
BEGIN
  RETURN QUERY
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
    AND (c.is_retracted_notice OR NOT EXISTS (SELECT 1 FROM retired WHERE retired.unit_id = c.unit_id));
END
$function$;

SET LOCAL ROLE sara_migration_admin;

CREATE OR REPLACE FUNCTION public.atomic_unit_visible_v1(target_tenant_id uuid, target_workspace_key uuid, target_unit_id uuid)
 RETURNS boolean
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'public'
AS $function$
BEGIN
  RETURN (
  SELECT EXISTS (
    SELECT 1
    FROM public.atomic_unit AS unit_record
    WHERE unit_record.tenant_id = target_tenant_id
      AND unit_record.workspace_key = target_workspace_key
      AND unit_record.id = target_unit_id
      AND public.app_current_tenant_id() = unit_record.tenant_id
      AND (
        public.app_current_tenant_id() = unit_record.tenant_id
        AND EXISTS (
          SELECT 1
          FROM public.object_ref AS object_record
          WHERE object_record.tenant_id = unit_record.tenant_id
            AND object_record.id = unit_record.subject_object_ref_id
            AND object_record.deleted_at IS NULL
            AND object_record.no_ai_usage = FALSE
        )
      )
      AND (
        public.app_current_tenant_id() = unit_record.tenant_id
        AND EXISTS (
          SELECT 1
          FROM public.object_ref AS object_record
          WHERE object_record.tenant_id = unit_record.tenant_id
            AND object_record.id = unit_record.primary_scope_object_ref_id
            AND object_record.deleted_at IS NULL
            AND object_record.no_ai_usage = FALSE
        )
      )
      AND (
        unit_record.value_object_ref_id IS NULL
        OR (
          public.app_current_tenant_id() = unit_record.tenant_id
          AND EXISTS (
            SELECT 1
            FROM public.object_ref AS object_record
            WHERE object_record.tenant_id = unit_record.tenant_id
              AND object_record.id = unit_record.value_object_ref_id
              AND object_record.deleted_at IS NULL
              AND object_record.no_ai_usage = FALSE
          )
        )
      )
      AND NOT EXISTS (
        SELECT 1
        FROM public.atomic_unit_derivation_source AS source_record
        WHERE source_record.tenant_id = unit_record.tenant_id
          AND source_record.workspace_key = unit_record.workspace_key
          AND source_record.unit_id = unit_record.id
          AND NOT (
            public.app_current_tenant_id() = source_record.tenant_id
            AND EXISTS (
              SELECT 1
              FROM public.object_ref AS object_record
              WHERE object_record.tenant_id = source_record.tenant_id
                AND object_record.id = source_record.source_object_ref_id
                AND object_record.deleted_at IS NULL
                AND object_record.no_ai_usage = FALSE
            )
          )
      )
      AND NOT EXISTS (
        SELECT 1
        FROM public.atomic_unit_evidence AS evidence_record
        WHERE evidence_record.tenant_id = unit_record.tenant_id
          AND evidence_record.workspace_key = unit_record.workspace_key
          AND evidence_record.unit_id = unit_record.id
          AND NOT (
            public.app_current_tenant_id() = evidence_record.tenant_id
            AND EXISTS (
              SELECT 1
              FROM public.object_ref AS object_record
              WHERE object_record.tenant_id = evidence_record.tenant_id
                AND object_record.id = evidence_record.evidence_object_ref_id
                AND object_record.deleted_at IS NULL
                AND object_record.no_ai_usage = FALSE
            )
          )
      )
  ));
END
$function$;

CREATE OR REPLACE FUNCTION public.runtime_configuration_epoch_user_unit_v1(p_tenant_id uuid, p_unit_id uuid)
 RETURNS boolean
 LANGUAGE plpgsql
 SET search_path TO 'pg_catalog', 'public'
AS $function$
BEGIN
  RETURN (
  WITH profile_heads AS (
    SELECT head.current_unit_id, head.contradiction_group_id
    FROM public.atomic_unit_head head JOIN public.object_ref subject
      ON subject.tenant_id = head.tenant_id AND subject.id = head.subject_object_ref_id
    WHERE head.tenant_id = p_tenant_id AND subject.object_type IN ('user', 'tenant')
      AND head.exposure_state IN ('active', 'contested')
  ), participants AS (
    SELECT current_unit_id AS id FROM profile_heads WHERE current_unit_id IS NOT NULL
    UNION SELECT transition.unit_id FROM public.atomic_unit_transition transition
      WHERE transition.tenant_id = p_tenant_id AND transition.workspace_key = '00000000-0000-0000-0000-000000000000'::uuid AND transition.contradiction_group_id = ANY (
        ARRAY(SELECT contradiction_group_id FROM profile_heads WHERE contradiction_group_id IS NOT NULL))
  )
  SELECT p_unit_id IS NOT NULL AND (EXISTS (SELECT 1 FROM participants WHERE id = p_unit_id)
    OR EXISTS (SELECT 1 FROM public.atomic_unit_transition relation
      WHERE relation.tenant_id = p_tenant_id AND relation.workspace_key = '00000000-0000-0000-0000-000000000000'::uuid
        AND (relation.unit_id = p_unit_id OR relation.superseding_unit_id = p_unit_id)
        AND (relation.unit_id = ANY (ARRAY(SELECT id FROM participants))
          OR relation.superseding_unit_id = ANY (ARRAY(SELECT id FROM participants))))));
END
$function$;

-- Point reads use the original scalar visibility predicate inside the existing SELECT policy.
-- The independent restrictive notebook and parent checks remain in force.
alter policy sara_app_atomic_unit_select on public.atomic_unit using (
 tenant_id = (select public.app_current_tenant_id())
 and case when (select current_setting('app.atomic_unit_visibility_mode',true)) = 'point'
 then public.atomic_unit_visible_v1(tenant_id,workspace_key,id)
 else (tenant_id,workspace_key,id) not in (select tenant_id,workspace_key,unit_id from public.atomic_unit_blocked_unit_set_v1()) end
);
alter policy sara_app_atomic_unit_select on public.atomic_unit_transition using (
 tenant_id=public.app_current_tenant_id() and case
 when (select current_setting('app.atomic_unit_visibility_mode',true))='point' then public.atomic_unit_visible_v1(tenant_id,workspace_key,unit_id)
 when (select current_setting('app.atomic_unit_visibility_mode',true))='bulk' then
 (tenant_id,workspace_key,unit_id) not in (select tenant_id,workspace_key,unit_id from public.atomic_unit_blocked_unit_set_v1())
 else not exists(select from public.atomic_unit_blocked_ref_use_v1 b where b.tenant_id=atomic_unit_transition.tenant_id
 and b.workspace_key=atomic_unit_transition.workspace_key and b.unit_id=atomic_unit_transition.unit_id offset 0) end
);
alter policy sara_app_atomic_unit_select on public.atomic_unit_head using (
 tenant_id=(select public.app_current_tenant_id()) and workspace_key='00000000-0000-0000-0000-000000000000'::uuid
 and case when (select current_setting('app.atomic_unit_visibility_mode',true))='point' then
 public.atomic_unit_object_ref_visible_v1(tenant_id,subject_object_ref_id) and public.atomic_unit_object_ref_visible_v1(tenant_id,primary_scope_object_ref_id)
 and (current_unit_id is null or public.atomic_unit_visible_v1(tenant_id,workspace_key,current_unit_id))
 else subject_object_ref_id not in (select object_ref_id from public.atomic_unit_blocked_object_ref_set_v1())
 and primary_scope_object_ref_id not in (select object_ref_id from public.atomic_unit_blocked_object_ref_set_v1())
 and (current_unit_id is null or (tenant_id,workspace_key,current_unit_id) not in (select tenant_id,workspace_key,unit_id from public.atomic_unit_blocked_unit_set_v1())) end
);
