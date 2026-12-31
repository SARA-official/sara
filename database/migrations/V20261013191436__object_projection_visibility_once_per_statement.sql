-- Plan item 1.2 ("the knowledge page comes in seconds").
-- Row security on the stored object projections is decided with one flat statement per projection,
-- and once per statement for projection lineage rows, instead of a nested function chain per row.
--
-- VISIBILITY IS UNCHANGED. A projection is visible exactly when: the caller's tenant
-- (app.tenant_id) is the projection's tenant, the projection's object_ref exists and is neither
-- deleted nor no_ai_usage, and every unit in its lineage is visible. A unit is visible exactly when
-- its subject, primary-scope and (if set) value object_ref and every derivation-source and evidence
-- object_ref exist and are neither deleted nor no_ai_usage. Tenant isolation and the lineage rule
-- are the same predicates as before, written out in one statement.
--
-- Measured on Demo 2026-10-13 as sara_app with the owner's tenant context (the admission lineage
-- read of one 250-unit knowledge page): 209.8 s before. The cause is not a missing index -- every
-- lookup below already has one. SECURITY DEFINER SQL functions are never inlined, so each call of
-- object_projection_visible_v1 walked all lineage rows of the projection and, per row, entered
-- atomic_unit_visible_v1, which entered atomic_unit_object_ref_visible_v1 five or more times; every
-- nested entry is set up and planned again (about 1 ms per unit, 264 ms per call for 250 units).
-- The lineage policy made that call once per ROW of the same projection: 250 x 264 ms per scan.
--
-- What this migration does, and nothing else:
--   1. REPLACES THE BODY of public.atomic_unit_visible_v1(uuid, uuid, uuid). Signature, owner
--      (sara_migration_admin), SECURITY DEFINER, search_path and ACL are unchanged; CREATE OR
--      REPLACE keeps them. The only textual change is that each call of
--      public.atomic_unit_object_ref_visible_v1(t, r) is written out as that function's own body.
--   2. ADDS public.object_projection_visible_flat_v1(uuid, uuid, uuid): the body of
--      object_projection_visible_v1 with its two nested function calls written out the same way.
--   3. ADDS public.object_projection_visible_set_v1(): the projections of the caller's tenant
--      that satisfy the same predicate, as (tenant_id, workspace_key, projection_id) rows.
--   4. Re-points the six sara_app policies that call object_projection_visible_v1:
--      five single-projection uses to the flat function, and the lineage SELECT policy to an
--      uncorrelated IN (SELECT ... FROM object_projection_visible_set_v1()), which PostgreSQL
--      evaluates once per statement as a hashed sub-plan instead of once per row.
--
-- Why a new function instead of CREATE OR REPLACE object_projection_visible_v1: that function is
-- owned by postgres (baseline schema.sql and the live clusters), and Flyway runs as
-- sara_migration_admin, which is not a member of postgres ("must be owner of function", measured
-- on Demo 2026-10-13). The six policies sit on tables owned by sara_migration_admin, so they can be
-- re-pointed. object_projection_visible_v1 stays in place, unchanged and no longer referenced by a
-- policy. The baseline package under database/schema-v1/ is not touched; this migration wins on a
-- cluster it has been applied to.
--
-- Security context. The old function ran as postgres (BYPASSRLS) for object_projection and
-- object_projection_unit; the new functions run as sara_migration_admin, whose own policies on
-- those tables (semantic_payload_owner_*_select) admit exactly "app_current_tenant_id() =
-- tenant_id", a condition the function body already requires. atomic_unit, the two source tables
-- and object_ref were already read as sara_migration_admin through the nested functions.
--
-- Cost shape to know: object_projection_visible_set_v1() examines every lineage row of the
-- caller's tenant once per statement that reads object_projection_unit (Demo: 61 projections,
-- 3,960 lineage rows). It grows with the tenant's stored projections, not with the rows a statement
-- touches.
--
-- Additive: no table, column, index, row, grant on a table, or owner is changed. Locks: ALTER POLICY
-- takes ACCESS EXCLUSIVE on object_projection, object_projection_unit, object_projection_head and
-- object_projection_transition for a catalog update only; lock_timeout bounds the wait to 2 seconds,
-- so the migration fails cleanly instead of queueing behind a long read of those tables.
SET LOCAL lock_timeout = '2s';
SET LOCAL search_path TO 'pg_catalog', 'public', 'pg_temp';

CREATE OR REPLACE FUNCTION public.atomic_unit_visible_v1(
  target_tenant_id uuid,
  target_workspace_key uuid,
  target_unit_id uuid
)
 RETURNS boolean
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'public'
AS $atomic_unit_visible_v1$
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
  )
$atomic_unit_visible_v1$;

CREATE OR REPLACE FUNCTION public.object_projection_visible_flat_v1(
  target_tenant_id uuid,
  target_workspace_key uuid,
  target_projection_id uuid
)
 RETURNS boolean
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'public'
AS $object_projection_visible_flat_v1$
  SELECT EXISTS (
    SELECT 1 FROM public.object_projection AS projection_record
    WHERE projection_record.tenant_id = target_tenant_id
      AND projection_record.workspace_key = target_workspace_key
      AND projection_record.id = target_projection_id
      AND public.app_current_tenant_id() = projection_record.tenant_id
      AND (
        public.app_current_tenant_id() = projection_record.tenant_id
        AND EXISTS (
          SELECT 1
          FROM public.object_ref AS object_record
          WHERE object_record.tenant_id = projection_record.tenant_id
            AND object_record.id = projection_record.object_ref_id
            AND object_record.deleted_at IS NULL
            AND object_record.no_ai_usage = FALSE
        )
      )
      AND NOT EXISTS (
        SELECT 1 FROM public.object_projection_unit AS lineage_record
        WHERE lineage_record.tenant_id = projection_record.tenant_id
          AND lineage_record.workspace_key = projection_record.workspace_key
          AND lineage_record.projection_id = projection_record.id
          AND NOT EXISTS (
            SELECT 1
            FROM public.atomic_unit AS unit_record
            WHERE unit_record.tenant_id = lineage_record.tenant_id
              AND unit_record.workspace_key = lineage_record.workspace_key
              AND unit_record.id = lineage_record.unit_id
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
          )
      )
  )
$object_projection_visible_flat_v1$;

CREATE OR REPLACE FUNCTION public.object_projection_visible_set_v1()
 RETURNS TABLE (tenant_id uuid, workspace_key uuid, projection_id uuid)
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'public'
AS $object_projection_visible_set_v1$
  SELECT projection_record.tenant_id, projection_record.workspace_key, projection_record.id
  FROM public.object_projection AS projection_record
  WHERE projection_record.tenant_id = public.app_current_tenant_id()
    AND public.app_current_tenant_id() = projection_record.tenant_id
    AND (
      public.app_current_tenant_id() = projection_record.tenant_id
      AND EXISTS (
        SELECT 1
        FROM public.object_ref AS object_record
        WHERE object_record.tenant_id = projection_record.tenant_id
          AND object_record.id = projection_record.object_ref_id
          AND object_record.deleted_at IS NULL
          AND object_record.no_ai_usage = FALSE
      )
    )
    AND NOT EXISTS (
      SELECT 1 FROM public.object_projection_unit AS lineage_record
      WHERE lineage_record.tenant_id = projection_record.tenant_id
        AND lineage_record.workspace_key = projection_record.workspace_key
        AND lineage_record.projection_id = projection_record.id
        AND NOT EXISTS (
          SELECT 1
          FROM public.atomic_unit AS unit_record
          WHERE unit_record.tenant_id = lineage_record.tenant_id
            AND unit_record.workspace_key = lineage_record.workspace_key
            AND unit_record.id = lineage_record.unit_id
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
        )
    )
$object_projection_visible_set_v1$;

REVOKE ALL ON FUNCTION public.object_projection_visible_flat_v1(uuid, uuid, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.object_projection_visible_flat_v1(uuid, uuid, uuid) TO sara_app, service_role;
REVOKE ALL ON FUNCTION public.object_projection_visible_set_v1() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.object_projection_visible_set_v1() TO sara_app, service_role;

COMMENT ON FUNCTION public.object_projection_visible_flat_v1(uuid, uuid, uuid) IS
  'Row-security predicate for one stored projection: same rule as object_projection_visible_v1, as one flat statement.';
COMMENT ON FUNCTION public.object_projection_visible_set_v1() IS
  'Row-security helper: the projections of the current tenant that object_projection_visible_flat_v1 admits, for one evaluation per statement.';

ALTER POLICY sara_app_object_projection_select ON public.object_projection
  USING (public.object_projection_visible_flat_v1(tenant_id, workspace_key, id));

ALTER POLICY sara_app_object_projection_unit_select ON public.object_projection_unit
  USING (
    (tenant_id, workspace_key, projection_id) IN (
      SELECT visible_projection.tenant_id, visible_projection.workspace_key, visible_projection.projection_id
      FROM public.object_projection_visible_set_v1() AS visible_projection
    )
    AND public.atomic_unit_visible_v1(tenant_id, workspace_key, unit_id)
  );

ALTER POLICY sara_app_object_projection_head_select ON public.object_projection_head
  USING (
    public.app_current_tenant_id() = tenant_id
    AND public.atomic_unit_object_ref_visible_v1(tenant_id, object_ref_id)
    AND (
      current_projection_id IS NULL
      OR public.object_projection_visible_flat_v1(tenant_id, workspace_key, current_projection_id)
    )
  );

ALTER POLICY sara_app_object_projection_head_insert ON public.object_projection_head
  WITH CHECK (
    public.app_current_tenant_id() = tenant_id
    AND public.atomic_unit_object_ref_visible_v1(tenant_id, object_ref_id)
    AND public.object_projection_visible_flat_v1(tenant_id, workspace_key, current_projection_id)
  );

ALTER POLICY sara_app_object_projection_head_update ON public.object_projection_head
  USING (
    public.app_current_tenant_id() = tenant_id
    AND public.atomic_unit_object_ref_visible_v1(tenant_id, object_ref_id)
  )
  WITH CHECK (
    public.app_current_tenant_id() = tenant_id
    AND public.atomic_unit_object_ref_visible_v1(tenant_id, object_ref_id)
    AND (
      current_projection_id IS NULL
      OR public.object_projection_visible_flat_v1(tenant_id, workspace_key, current_projection_id)
    )
  );

ALTER POLICY sara_app_object_projection_transition_insert ON public.object_projection_transition
  WITH CHECK (
    public.app_current_tenant_id() = tenant_id
    AND public.atomic_unit_object_ref_visible_v1(tenant_id, object_ref_id)
    AND (
      prior_projection_id IS NULL
      OR public.object_projection_visible_flat_v1(tenant_id, workspace_key, prior_projection_id)
    )
    AND (
      new_projection_id IS NULL
      OR public.object_projection_visible_flat_v1(tenant_id, workspace_key, new_projection_id)
    )
  );

-- Fail the migration rather than leave a half re-pointed policy set or a function with the wrong owner.
DO $object_projection_visibility_assert$
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_catalog.pg_policies
    WHERE schemaname = 'public'
      AND (COALESCE(qual, '') || ' ' || COALESCE(with_check, '')) LIKE '%object_projection_visible_v1(%'
  ) THEN
    RAISE EXCEPTION 'a policy still calls object_projection_visible_v1';
  END IF;
  IF (
    SELECT count(*) FROM pg_catalog.pg_proc AS function_record
    JOIN pg_catalog.pg_namespace AS schema_record ON schema_record.oid = function_record.pronamespace
    WHERE schema_record.nspname = 'public'
      AND function_record.proname IN (
        'atomic_unit_visible_v1', 'object_projection_visible_flat_v1', 'object_projection_visible_set_v1'
      )
      AND function_record.prosecdef
      AND pg_catalog.pg_get_userbyid(function_record.proowner) = 'sara_migration_admin'
      AND function_record.proconfig = ARRAY['search_path=pg_catalog, public']
  ) <> 3 THEN
    RAISE EXCEPTION 'projection visibility functions are not SECURITY DEFINER owned by sara_migration_admin with the pinned search_path';
  END IF;
END
$object_projection_visibility_assert$;
