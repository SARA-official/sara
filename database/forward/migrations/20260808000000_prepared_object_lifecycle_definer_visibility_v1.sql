DO $prepared_lifecycle_definer_role_contract$
DECLARE
  migration_role pg_catalog.pg_roles%ROWTYPE;
  target_oid OID := pg_catalog.to_regprocedure(
    'public.invalidate_prepared_state_on_object_ref_change_v1()'
  );
  function_owner TEXT;
  function_definition_sha256 TEXT;
  function_language TEXT;
  function_result TEXT;
  function_security_definer BOOLEAN;
  function_search_path TEXT[];
  overload_count INTEGER;
  execute_acl_drift_count INTEGER;
  trigger_count INTEGER;
  matching_trigger_count INTEGER;
BEGIN
  SELECT *
  INTO migration_role
  FROM pg_catalog.pg_roles
  WHERE rolname = 'sara_migration_admin';

  IF NOT FOUND
    OR migration_role.rolcanlogin
    OR migration_role.rolsuper
    OR migration_role.rolbypassrls
    OR migration_role.rolcreatedb
    OR migration_role.rolcreaterole
    OR migration_role.rolinherit
    OR migration_role.rolreplication
  THEN
    RAISE EXCEPTION
      'sara_migration_admin must retain the exact NOLOGIN, NOBYPASSRLS migration-owner contract';
  END IF;

  IF target_oid IS NULL THEN
    RAISE EXCEPTION 'prepared object lifecycle trigger function is missing';
  END IF;

  SELECT count(*)::INTEGER
  INTO overload_count
  FROM pg_catalog.pg_proc AS function_record
  JOIN pg_catalog.pg_namespace AS namespace_record
    ON namespace_record.oid = function_record.pronamespace
  WHERE namespace_record.nspname = 'public'
    AND function_record.proname = 'invalidate_prepared_state_on_object_ref_change_v1';

  IF overload_count <> 1 THEN
    RAISE EXCEPTION 'prepared object lifecycle trigger function is overloaded';
  END IF;

  SELECT
    owner_role.rolname,
    pg_catalog.encode(
      pg_catalog.sha256(
        pg_catalog.convert_to(pg_catalog.pg_get_functiondef(function_record.oid), 'UTF8')
      ),
      'hex'
    ),
    language_record.lanname,
    pg_catalog.pg_get_function_result(function_record.oid),
    function_record.prosecdef,
    function_record.proconfig
  INTO
    function_owner,
    function_definition_sha256,
    function_language,
    function_result,
    function_security_definer,
    function_search_path
  FROM pg_catalog.pg_proc AS function_record
  JOIN pg_catalog.pg_namespace AS namespace_record
    ON namespace_record.oid = function_record.pronamespace
  JOIN pg_catalog.pg_roles AS owner_role
    ON owner_role.oid = function_record.proowner
  JOIN pg_catalog.pg_language AS language_record
    ON language_record.oid = function_record.prolang
  WHERE function_record.oid = target_oid
    AND function_record.prokind = 'f'
    AND function_record.pronargs = 0;

  IF function_owner IS DISTINCT FROM 'sara_migration_admin'
    OR function_definition_sha256 IS DISTINCT FROM
      '4c967e4b1eecf9ba2da8b3e1c753374d911d0cdc670bda22b3784477f1751fbe'
    OR function_language IS DISTINCT FROM 'plpgsql'
    OR function_result IS DISTINCT FROM 'trigger'
    OR function_security_definer IS DISTINCT FROM TRUE
    OR function_search_path IS DISTINCT FROM ARRAY['search_path=pg_catalog, public']::TEXT[]
  THEN
    RAISE EXCEPTION
      'prepared object lifecycle trigger function metadata differs from the attested contract';
  END IF;

  WITH expected(grantor_name, grantee_name, privilege_type, is_grantable) AS (
    VALUES ('sara_migration_admin', 'sara_migration_admin', 'EXECUTE', FALSE)
  ),
  observed(grantor_name, grantee_name, privilege_type, is_grantable) AS (
    SELECT
      pg_catalog.pg_get_userbyid(privilege.grantor),
      CASE
        WHEN privilege.grantee = 0 THEN 'PUBLIC'
        ELSE pg_catalog.pg_get_userbyid(privilege.grantee)
      END,
      privilege.privilege_type,
      privilege.is_grantable
    FROM pg_catalog.pg_proc AS function_record
    CROSS JOIN LATERAL pg_catalog.aclexplode(
      COALESCE(function_record.proacl, pg_catalog.acldefault('f', function_record.proowner))
    ) AS privilege
    WHERE function_record.oid = target_oid
  ),
  drift AS (
    (SELECT * FROM observed EXCEPT ALL SELECT * FROM expected)
    UNION ALL
    (SELECT * FROM expected EXCEPT ALL SELECT * FROM observed)
  )
  SELECT count(*)::INTEGER
  INTO execute_acl_drift_count
  FROM drift;

  IF execute_acl_drift_count <> 0 THEN
    RAISE EXCEPTION 'prepared object lifecycle trigger function EXECUTE ACL is not owner-only';
  END IF;

  SELECT
    count(*)::INTEGER,
    count(*) FILTER (
      WHERE namespace_record.nspname = 'public'
        AND relation_record.relname = 'object_ref'
        AND trigger_record.tgname = 'object_ref_invalidate_prepared_state_v1'
        AND trigger_record.tgenabled = 'O'
    )::INTEGER
  INTO trigger_count, matching_trigger_count
  FROM pg_catalog.pg_trigger AS trigger_record
  JOIN pg_catalog.pg_class AS relation_record
    ON relation_record.oid = trigger_record.tgrelid
  JOIN pg_catalog.pg_namespace AS namespace_record
    ON namespace_record.oid = relation_record.relnamespace
  WHERE trigger_record.tgfoid = target_oid
    AND NOT trigger_record.tgisinternal;

  IF trigger_count <> 1 OR matching_trigger_count <> 1 THEN
    RAISE EXCEPTION 'prepared object lifecycle trigger dependency differs from the exact contract';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM unnest(ARRAY[
      'prepared_object_requirement',
      'prepared_job',
      'verified_snippet',
      'source_text_segment',
      'prepared_object_evidence',
      'prepared_object_field',
      'prepared_object_item',
      'prepared_object_question',
      'prepared_object_dependency',
      'prepared_object_projection',
      'prepared_object_metadata',
      'prepared_object_signal',
      'prepared_source_chain',
      'prepared_source_chain_edge',
      'prepared_visual_evidence_page'
    ]::TEXT[]) AS expected(relation_name)
    LEFT JOIN pg_catalog.pg_class AS relation_record
      ON relation_record.oid = pg_catalog.to_regclass('public.' || expected.relation_name)
    LEFT JOIN pg_catalog.pg_roles AS owner_role
      ON owner_role.oid = relation_record.relowner
    WHERE relation_record.oid IS NULL
      OR NOT relation_record.relrowsecurity
      OR NOT relation_record.relforcerowsecurity
      OR owner_role.rolname IS DISTINCT FROM 'sara_migration_admin'
  ) THEN
    RAISE EXCEPTION
      'prepared object lifecycle relations must retain forced RLS and migration-owner ownership';
  END IF;
END
$prepared_lifecycle_definer_role_contract$;

-- The canonical migration owner also owns this SECURITY DEFINER trigger function. FORCE RLS still
-- applies to that NOLOGIN, NOBYPASSRLS role, so each policy is limited to the exact command the
-- trigger performs, requires an active trigger stack, and remains fenced by canonical tenant
-- context. Direct SET ROLE access continues to see no rows.

CREATE POLICY prepared_lifecycle_owner_requirement_select_v1
  ON public.prepared_object_requirement
  FOR SELECT
  TO sara_migration_admin
  USING (
    pg_catalog.pg_trigger_depth() > 0
    AND public.app_current_tenant_id() = tenant_id
  );

CREATE POLICY prepared_lifecycle_owner_requirement_update_v1
  ON public.prepared_object_requirement
  FOR UPDATE
  TO sara_migration_admin
  USING (
    pg_catalog.pg_trigger_depth() > 0
    AND public.app_current_tenant_id() = tenant_id
  )
  WITH CHECK (
    pg_catalog.pg_trigger_depth() > 0
    AND public.app_current_tenant_id() = tenant_id
  );

CREATE POLICY prepared_lifecycle_owner_job_select_v1
  ON public.prepared_job
  FOR SELECT
  TO sara_migration_admin
  USING (
    pg_catalog.pg_trigger_depth() > 0
    AND public.app_current_tenant_id() = tenant_id
  );

CREATE POLICY prepared_lifecycle_owner_job_update_v1
  ON public.prepared_job
  FOR UPDATE
  TO sara_migration_admin
  USING (
    pg_catalog.pg_trigger_depth() > 0
    AND public.app_current_tenant_id() = tenant_id
  )
  WITH CHECK (
    pg_catalog.pg_trigger_depth() > 0
    AND public.app_current_tenant_id() = tenant_id
  );

CREATE POLICY prepared_lifecycle_owner_verified_snippet_select_v1
  ON public.verified_snippet
  FOR SELECT
  TO sara_migration_admin
  USING (
    pg_catalog.pg_trigger_depth() > 0
    AND public.app_current_tenant_id() = tenant_id
  );

CREATE POLICY prepared_lifecycle_owner_verified_snippet_delete_v1
  ON public.verified_snippet
  FOR DELETE
  TO sara_migration_admin
  USING (
    pg_catalog.pg_trigger_depth() > 0
    AND public.app_current_tenant_id() = tenant_id
  );

CREATE POLICY prepared_lifecycle_owner_source_text_select_v1
  ON public.source_text_segment
  FOR SELECT
  TO sara_migration_admin
  USING (
    pg_catalog.pg_trigger_depth() > 0
    AND public.app_current_tenant_id() = tenant_id
  );

CREATE POLICY prepared_lifecycle_owner_source_text_delete_v1
  ON public.source_text_segment
  FOR DELETE
  TO sara_migration_admin
  USING (
    pg_catalog.pg_trigger_depth() > 0
    AND public.app_current_tenant_id() = tenant_id
  );

CREATE POLICY prepared_lifecycle_owner_evidence_select_v1
  ON public.prepared_object_evidence
  FOR SELECT
  TO sara_migration_admin
  USING (
    pg_catalog.pg_trigger_depth() > 0
    AND public.app_current_tenant_id() = tenant_id
  );

CREATE POLICY prepared_lifecycle_owner_evidence_delete_v1
  ON public.prepared_object_evidence
  FOR DELETE
  TO sara_migration_admin
  USING (
    pg_catalog.pg_trigger_depth() > 0
    AND public.app_current_tenant_id() = tenant_id
  );

CREATE POLICY prepared_lifecycle_owner_field_select_v1
  ON public.prepared_object_field
  FOR SELECT
  TO sara_migration_admin
  USING (
    pg_catalog.pg_trigger_depth() > 0
    AND public.app_current_tenant_id() = tenant_id
  );

CREATE POLICY prepared_lifecycle_owner_field_delete_v1
  ON public.prepared_object_field
  FOR DELETE
  TO sara_migration_admin
  USING (
    pg_catalog.pg_trigger_depth() > 0
    AND public.app_current_tenant_id() = tenant_id
  );

CREATE POLICY prepared_lifecycle_owner_item_select_v1
  ON public.prepared_object_item
  FOR SELECT
  TO sara_migration_admin
  USING (
    pg_catalog.pg_trigger_depth() > 0
    AND public.app_current_tenant_id() = tenant_id
  );

CREATE POLICY prepared_lifecycle_owner_item_delete_v1
  ON public.prepared_object_item
  FOR DELETE
  TO sara_migration_admin
  USING (
    pg_catalog.pg_trigger_depth() > 0
    AND public.app_current_tenant_id() = tenant_id
  );

CREATE POLICY prepared_lifecycle_owner_question_select_v1
  ON public.prepared_object_question
  FOR SELECT
  TO sara_migration_admin
  USING (
    pg_catalog.pg_trigger_depth() > 0
    AND public.app_current_tenant_id() = tenant_id
  );

CREATE POLICY prepared_lifecycle_owner_question_delete_v1
  ON public.prepared_object_question
  FOR DELETE
  TO sara_migration_admin
  USING (
    pg_catalog.pg_trigger_depth() > 0
    AND public.app_current_tenant_id() = tenant_id
  );

CREATE POLICY prepared_lifecycle_owner_dependency_select_v1
  ON public.prepared_object_dependency
  FOR SELECT
  TO sara_migration_admin
  USING (
    pg_catalog.pg_trigger_depth() > 0
    AND public.app_current_tenant_id() = tenant_id
  );

CREATE POLICY prepared_lifecycle_owner_dependency_delete_v1
  ON public.prepared_object_dependency
  FOR DELETE
  TO sara_migration_admin
  USING (
    pg_catalog.pg_trigger_depth() > 0
    AND public.app_current_tenant_id() = tenant_id
  );

CREATE POLICY prepared_lifecycle_owner_projection_select_v1
  ON public.prepared_object_projection
  FOR SELECT
  TO sara_migration_admin
  USING (
    pg_catalog.pg_trigger_depth() > 0
    AND public.app_current_tenant_id() = tenant_id
  );

CREATE POLICY prepared_lifecycle_owner_projection_update_v1
  ON public.prepared_object_projection
  FOR UPDATE
  TO sara_migration_admin
  USING (
    pg_catalog.pg_trigger_depth() > 0
    AND public.app_current_tenant_id() = tenant_id
  )
  WITH CHECK (
    pg_catalog.pg_trigger_depth() > 0
    AND public.app_current_tenant_id() = tenant_id
  );

CREATE POLICY prepared_lifecycle_owner_projection_delete_v1
  ON public.prepared_object_projection
  FOR DELETE
  TO sara_migration_admin
  USING (
    pg_catalog.pg_trigger_depth() > 0
    AND public.app_current_tenant_id() = tenant_id
  );

CREATE POLICY prepared_lifecycle_owner_metadata_select_v1
  ON public.prepared_object_metadata
  FOR SELECT
  TO sara_migration_admin
  USING (
    pg_catalog.pg_trigger_depth() > 0
    AND public.app_current_tenant_id() = tenant_id
  );

CREATE POLICY prepared_lifecycle_owner_metadata_update_v1
  ON public.prepared_object_metadata
  FOR UPDATE
  TO sara_migration_admin
  USING (
    pg_catalog.pg_trigger_depth() > 0
    AND public.app_current_tenant_id() = tenant_id
  )
  WITH CHECK (
    pg_catalog.pg_trigger_depth() > 0
    AND public.app_current_tenant_id() = tenant_id
  );

CREATE POLICY prepared_lifecycle_owner_metadata_delete_v1
  ON public.prepared_object_metadata
  FOR DELETE
  TO sara_migration_admin
  USING (
    pg_catalog.pg_trigger_depth() > 0
    AND public.app_current_tenant_id() = tenant_id
  );

CREATE POLICY prepared_lifecycle_owner_signal_select_v1
  ON public.prepared_object_signal
  FOR SELECT
  TO sara_migration_admin
  USING (
    pg_catalog.pg_trigger_depth() > 0
    AND public.app_current_tenant_id() = tenant_id
  );

CREATE POLICY prepared_lifecycle_owner_signal_update_v1
  ON public.prepared_object_signal
  FOR UPDATE
  TO sara_migration_admin
  USING (
    pg_catalog.pg_trigger_depth() > 0
    AND public.app_current_tenant_id() = tenant_id
  )
  WITH CHECK (
    pg_catalog.pg_trigger_depth() > 0
    AND public.app_current_tenant_id() = tenant_id
  );

CREATE POLICY prepared_lifecycle_owner_signal_delete_v1
  ON public.prepared_object_signal
  FOR DELETE
  TO sara_migration_admin
  USING (
    pg_catalog.pg_trigger_depth() > 0
    AND public.app_current_tenant_id() = tenant_id
  );

CREATE POLICY prepared_lifecycle_owner_source_chain_select_v1
  ON public.prepared_source_chain
  FOR SELECT
  TO sara_migration_admin
  USING (
    pg_catalog.pg_trigger_depth() > 0
    AND public.app_current_tenant_id() = tenant_id
  );

CREATE POLICY prepared_lifecycle_owner_source_chain_update_v1
  ON public.prepared_source_chain
  FOR UPDATE
  TO sara_migration_admin
  USING (
    pg_catalog.pg_trigger_depth() > 0
    AND public.app_current_tenant_id() = tenant_id
  )
  WITH CHECK (
    pg_catalog.pg_trigger_depth() > 0
    AND public.app_current_tenant_id() = tenant_id
  );

CREATE POLICY prepared_lifecycle_owner_source_chain_delete_v1
  ON public.prepared_source_chain
  FOR DELETE
  TO sara_migration_admin
  USING (
    pg_catalog.pg_trigger_depth() > 0
    AND public.app_current_tenant_id() = tenant_id
  );

CREATE POLICY prepared_lifecycle_owner_source_chain_edge_select_v1
  ON public.prepared_source_chain_edge
  FOR SELECT
  TO sara_migration_admin
  USING (
    pg_catalog.pg_trigger_depth() > 0
    AND public.app_current_tenant_id() = tenant_id
  );

CREATE POLICY prepared_lifecycle_owner_source_chain_edge_update_v1
  ON public.prepared_source_chain_edge
  FOR UPDATE
  TO sara_migration_admin
  USING (
    pg_catalog.pg_trigger_depth() > 0
    AND public.app_current_tenant_id() = tenant_id
  )
  WITH CHECK (
    pg_catalog.pg_trigger_depth() > 0
    AND public.app_current_tenant_id() = tenant_id
  );

CREATE POLICY prepared_lifecycle_owner_visual_evidence_select_v1
  ON public.prepared_visual_evidence_page
  FOR SELECT
  TO sara_migration_admin
  USING (
    pg_catalog.pg_trigger_depth() > 0
    AND public.app_current_tenant_id() = tenant_id
  );

CREATE POLICY prepared_lifecycle_owner_visual_evidence_update_v1
  ON public.prepared_visual_evidence_page
  FOR UPDATE
  TO sara_migration_admin
  USING (
    pg_catalog.pg_trigger_depth() > 0
    AND public.app_current_tenant_id() = tenant_id
  )
  WITH CHECK (
    pg_catalog.pg_trigger_depth() > 0
    AND public.app_current_tenant_id() = tenant_id
  );

CREATE POLICY prepared_lifecycle_owner_visual_evidence_delete_v1
  ON public.prepared_visual_evidence_page
  FOR DELETE
  TO sara_migration_admin
  USING (
    pg_catalog.pg_trigger_depth() > 0
    AND public.app_current_tenant_id() = tenant_id
  );
