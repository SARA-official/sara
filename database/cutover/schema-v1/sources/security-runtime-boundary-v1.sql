-- Close the measured gap between the adopted database and the Schema-V1
-- Core-only runtime boundary. This step changes only ACL/RLS metadata. It is
-- catalog-derived for pageinspect so every extension-owned overload is
-- covered, including overloads added by the pinned extension version.

DO $schema_v1_runtime_boundary_precondition$
DECLARE
  actual_count INTEGER;
  offender TEXT;
BEGIN
  IF session_user <> current_user
    OR current_user <> 'supabase_admin'
    OR NOT (SELECT role_record.rolsuper
            FROM pg_catalog.pg_roles AS role_record
            WHERE role_record.rolname = current_user)
  THEN
    RAISE EXCEPTION
      'schema-v1 runtime-boundary convergence requires direct supabase_admin';
  END IF;

  SELECT count(*)
  INTO actual_count
  FROM pg_catalog.pg_extension AS extension_record
  JOIN pg_catalog.pg_namespace AS extension_namespace
    ON extension_namespace.oid = extension_record.extnamespace
  JOIN pg_catalog.pg_roles AS owner_role
    ON owner_role.oid = extension_record.extowner
  WHERE extension_record.extname = 'pageinspect'
    AND extension_namespace.nspname = 'public'
    AND owner_role.rolname = 'supabase_admin';
  IF actual_count <> 1 THEN
    RAISE EXCEPTION
      'schema-v1 runtime-boundary convergence requires pageinspect in public owned by supabase_admin';
  END IF;

  SELECT count(*)
  INTO actual_count
  FROM pg_catalog.pg_proc AS routine_record
  JOIN pg_catalog.pg_depend AS dependency_record
    ON dependency_record.classid = 'pg_catalog.pg_proc'::regclass
   AND dependency_record.objid = routine_record.oid
   AND dependency_record.refclassid = 'pg_catalog.pg_extension'::regclass
   AND dependency_record.deptype = 'e'
  JOIN pg_catalog.pg_extension AS extension_record
    ON extension_record.oid = dependency_record.refobjid
  WHERE extension_record.extname = 'pageinspect';
  IF actual_count <> 31 THEN
    RAISE EXCEPTION
      'schema-v1 runtime-boundary convergence found % pageinspect routines, expected 31',
      actual_count;
  END IF;

  SELECT pg_catalog.string_agg(
    routine_record.oid::regprocedure::TEXT,
    ', ' ORDER BY routine_record.oid::regprocedure::TEXT
  )
  INTO offender
  FROM pg_catalog.pg_proc AS routine_record
  JOIN pg_catalog.pg_depend AS dependency_record
    ON dependency_record.classid = 'pg_catalog.pg_proc'::regclass
   AND dependency_record.objid = routine_record.oid
   AND dependency_record.refclassid = 'pg_catalog.pg_extension'::regclass
   AND dependency_record.deptype = 'e'
  JOIN pg_catalog.pg_extension AS extension_record
    ON extension_record.oid = dependency_record.refobjid
  JOIN pg_catalog.pg_roles AS owner_role
    ON owner_role.oid = routine_record.proowner
  WHERE extension_record.extname = 'pageinspect'
    AND owner_role.rolname <> 'supabase_admin';
  IF offender IS NOT NULL THEN
    RAISE EXCEPTION
      'schema-v1 runtime-boundary convergence found pageinspect routines with unexpected owners: %',
      offender;
  END IF;

  WITH expected_relation(relation_name, relation_kind, owner_name) AS (
    VALUES
      ('atomic_unit_memory_promotion_link', 'r'::"char", 'supabase_admin'),
      ('brd_apply_20260907_audit', 'r'::"char", 'supabase_admin'),
      ('contact', 'v'::"char", 'postgres'),
      ('contact_email_import_candidate', 'r'::"char", 'postgres'),
      ('evidence_research_event', 'r'::"char", 'postgres'),
      ('evidence_research_run', 'r'::"char", 'sara_migration_admin'),
      ('runtime_instance_heartbeat', 'r'::"char", 'postgres')
  )
  SELECT pg_catalog.string_agg(expected_relation.relation_name, ', '
    ORDER BY expected_relation.relation_name)
  INTO offender
  FROM expected_relation
  LEFT JOIN pg_catalog.pg_class AS relation_record
    ON relation_record.oid = pg_catalog.to_regclass(
      'public.' || expected_relation.relation_name
    )
  LEFT JOIN pg_catalog.pg_roles AS owner_role
    ON owner_role.oid = relation_record.relowner
  WHERE relation_record.oid IS NULL
    OR relation_record.relkind <> expected_relation.relation_kind
    OR owner_role.rolname IS DISTINCT FROM expected_relation.owner_name;
  IF offender IS NOT NULL THEN
    RAISE EXCEPTION
      'schema-v1 runtime-boundary convergence relation prerequisite differs: %',
      offender;
  END IF;
END
$schema_v1_runtime_boundary_precondition$;

REVOKE ALL PRIVILEGES ON SCHEMA public FROM PUBLIC;
REVOKE sara_migration_admin, sara_rls_definer, sara_migration_executor
  FROM supabase_admin;

DO $schema_v1_revoke_pageinspect_runtime$
DECLARE
  routine_record RECORD;
BEGIN
  FOR routine_record IN
    SELECT procedure_record.oid::regprocedure AS signature
    FROM pg_catalog.pg_proc AS procedure_record
    JOIN pg_catalog.pg_depend AS dependency_record
      ON dependency_record.classid = 'pg_catalog.pg_proc'::regclass
     AND dependency_record.objid = procedure_record.oid
     AND dependency_record.refclassid = 'pg_catalog.pg_extension'::regclass
     AND dependency_record.deptype = 'e'
    JOIN pg_catalog.pg_extension AS extension_record
      ON extension_record.oid = dependency_record.refobjid
    WHERE extension_record.extname = 'pageinspect'
    ORDER BY procedure_record.oid::regprocedure::TEXT
  LOOP
    EXECUTE pg_catalog.format(
      'REVOKE ALL PRIVILEGES ON FUNCTION %s FROM PUBLIC, anon, authenticated, service_role, sara_app',
      routine_record.signature
    );
    -- sara_migration_admin previously inherited EXECUTE through PUBLIC. Keep
    -- that authority explicitly while removing the runtime/browser path.
    EXECUTE pg_catalog.format(
      'GRANT EXECUTE ON FUNCTION %s TO sara_migration_admin',
      routine_record.signature
    );
  END LOOP;
END
$schema_v1_revoke_pageinspect_runtime$;

DO $schema_v1_revoke_browser_relations$
DECLARE
  relation_name TEXT;
BEGIN
  FOREACH relation_name IN ARRAY ARRAY[
    'atomic_unit_memory_promotion_link',
    'brd_apply_20260907_audit',
    'contact',
    'contact_email_import_candidate',
    'evidence_research_event',
    'evidence_research_run',
    'runtime_instance_heartbeat'
  ] LOOP
    EXECUTE pg_catalog.format(
      'REVOKE ALL PRIVILEGES ON TABLE public.%I FROM PUBLIC, anon, authenticated',
      relation_name
    );
  END LOOP;

  FOREACH relation_name IN ARRAY ARRAY[
    'atomic_unit_memory_promotion_link',
    'brd_apply_20260907_audit',
    'contact_email_import_candidate',
    'evidence_research_event',
    'evidence_research_run'
  ] LOOP
    EXECUTE pg_catalog.format(
      'ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY',
      relation_name
    );
    EXECUTE pg_catalog.format(
      'ALTER TABLE public.%I FORCE ROW LEVEL SECURITY',
      relation_name
    );
  END LOOP;
END
$schema_v1_revoke_browser_relations$;

DO $schema_v1_runtime_boundary_postcondition$
DECLARE
  actual_count INTEGER;
  offender TEXT;
BEGIN
  IF pg_catalog.has_schema_privilege('public', 'public', 'USAGE')
    OR pg_catalog.has_schema_privilege('public', 'public', 'CREATE')
  THEN
    RAISE EXCEPTION
      'schema-v1 runtime-boundary convergence left PUBLIC access on schema public';
  END IF;

  SELECT count(*)
  INTO actual_count
  FROM pg_catalog.pg_auth_members AS membership
  JOIN pg_catalog.pg_roles AS granted_role ON granted_role.oid = membership.roleid
  JOIN pg_catalog.pg_roles AS member_role ON member_role.oid = membership.member
  WHERE member_role.rolname = 'supabase_admin'
    AND granted_role.rolname IN (
      'sara_migration_admin', 'sara_migration_executor', 'sara_rls_definer'
    );
  IF actual_count <> 0 THEN
    RAISE EXCEPTION
      'schema-v1 runtime-boundary convergence left administrator self-membership';
  END IF;

  SELECT count(*)
  INTO actual_count
  FROM pg_catalog.pg_proc AS routine_record
  JOIN pg_catalog.pg_depend AS dependency_record
    ON dependency_record.classid = 'pg_catalog.pg_proc'::regclass
   AND dependency_record.objid = routine_record.oid
   AND dependency_record.refclassid = 'pg_catalog.pg_extension'::regclass
   AND dependency_record.deptype = 'e'
  JOIN pg_catalog.pg_extension AS extension_record
    ON extension_record.oid = dependency_record.refobjid
  WHERE extension_record.extname = 'pageinspect'
    AND (
      pg_catalog.has_function_privilege('anon', routine_record.oid, 'EXECUTE')
      OR pg_catalog.has_function_privilege(
        'authenticated', routine_record.oid, 'EXECUTE'
      )
      OR pg_catalog.has_function_privilege(
        'service_role', routine_record.oid, 'EXECUTE'
      )
      OR pg_catalog.has_function_privilege('sara_app', routine_record.oid, 'EXECUTE')
      OR NOT pg_catalog.has_function_privilege(
        'sara_migration_admin', routine_record.oid, 'EXECUTE'
      )
      OR NOT pg_catalog.has_function_privilege(
        'supabase_admin', routine_record.oid, 'EXECUTE'
      )
    );
  IF actual_count <> 0 THEN
    RAISE EXCEPTION
      'schema-v1 runtime-boundary convergence left % pageinspect EXECUTE violations',
      actual_count;
  END IF;

  SELECT count(*)
  INTO actual_count
  FROM pg_catalog.pg_proc AS routine_record
  JOIN pg_catalog.pg_depend AS dependency_record
    ON dependency_record.classid = 'pg_catalog.pg_proc'::regclass
   AND dependency_record.objid = routine_record.oid
   AND dependency_record.refclassid = 'pg_catalog.pg_extension'::regclass
   AND dependency_record.deptype = 'e'
  JOIN pg_catalog.pg_extension AS extension_record
    ON extension_record.oid = dependency_record.refobjid
  CROSS JOIN LATERAL pg_catalog.aclexplode(
    COALESCE(
      routine_record.proacl,
      pg_catalog.acldefault('f', routine_record.proowner)
    )
  ) AS privilege
  LEFT JOIN pg_catalog.pg_roles AS grantee_role
    ON grantee_role.oid = privilege.grantee
  LEFT JOIN pg_catalog.pg_roles AS grantor_role
    ON grantor_role.oid = privilege.grantor
  WHERE extension_record.extname = 'pageinspect'
    AND (
      privilege.grantee = 0
      OR grantee_role.rolname NOT IN (
        'supabase_admin', 'postgres', 'sara_migration_admin'
      )
      OR privilege.privilege_type <> 'EXECUTE'
      OR privilege.is_grantable
      OR grantor_role.rolname <> 'supabase_admin'
    );
  IF actual_count <> 0 OR (
    SELECT count(*)
    FROM pg_catalog.pg_proc AS routine_record
    JOIN pg_catalog.pg_depend AS dependency_record
      ON dependency_record.classid = 'pg_catalog.pg_proc'::regclass
     AND dependency_record.objid = routine_record.oid
     AND dependency_record.refclassid = 'pg_catalog.pg_extension'::regclass
     AND dependency_record.deptype = 'e'
    JOIN pg_catalog.pg_extension AS extension_record
      ON extension_record.oid = dependency_record.refobjid
    CROSS JOIN LATERAL pg_catalog.aclexplode(
      COALESCE(
        routine_record.proacl,
        pg_catalog.acldefault('f', routine_record.proowner)
      )
    ) AS privilege
    WHERE extension_record.extname = 'pageinspect'
  ) <> 93 THEN
    RAISE EXCEPTION
      'schema-v1 runtime-boundary convergence produced an unexpected pageinspect ACL';
  END IF;

  WITH target_relation(relation_name) AS (
    VALUES
      ('atomic_unit_memory_promotion_link'),
      ('brd_apply_20260907_audit'),
      ('contact'),
      ('contact_email_import_candidate'),
      ('evidence_research_event'),
      ('evidence_research_run'),
      ('runtime_instance_heartbeat')
  )
  SELECT pg_catalog.string_agg(target_relation.relation_name, ', '
    ORDER BY target_relation.relation_name)
  INTO offender
  FROM target_relation
  JOIN pg_catalog.pg_class AS relation_record
    ON relation_record.oid = pg_catalog.to_regclass(
      'public.' || target_relation.relation_name
    )
  WHERE pg_catalog.has_table_privilege(
      'anon', relation_record.oid,
      'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER,MAINTAIN'
    )
    OR pg_catalog.has_table_privilege(
      'authenticated', relation_record.oid,
      'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER,MAINTAIN'
    )
    OR EXISTS (
      SELECT 1
      FROM pg_catalog.aclexplode(
        COALESCE(
          relation_record.relacl,
          pg_catalog.acldefault('r', relation_record.relowner)
        )
      ) AS privilege
      WHERE privilege.grantee = 0
    );
  IF offender IS NOT NULL THEN
    RAISE EXCEPTION
      'schema-v1 runtime-boundary convergence left browser relation access: %',
      offender;
  END IF;

  WITH forced_relation(relation_name) AS (
    VALUES
      ('atomic_unit_memory_promotion_link'),
      ('brd_apply_20260907_audit'),
      ('contact_email_import_candidate'),
      ('evidence_research_event'),
      ('evidence_research_run')
  )
  SELECT pg_catalog.string_agg(forced_relation.relation_name, ', '
    ORDER BY forced_relation.relation_name)
  INTO offender
  FROM forced_relation
  JOIN pg_catalog.pg_class AS relation_record
    ON relation_record.oid = pg_catalog.to_regclass(
      'public.' || forced_relation.relation_name
    )
  WHERE NOT relation_record.relrowsecurity
    OR NOT relation_record.relforcerowsecurity;
  IF offender IS NOT NULL THEN
    RAISE EXCEPTION
      'schema-v1 runtime-boundary convergence did not force tenant RLS: %',
      offender;
  END IF;

  WITH expected_acl(relation_name, grantee_name, privileges) AS (
    VALUES
      ('atomic_unit_memory_promotion_link', 'postgres',
       ARRAY['DELETE','INSERT','MAINTAIN','REFERENCES','SELECT','TRIGGER','TRUNCATE','UPDATE']::TEXT[]),
      ('atomic_unit_memory_promotion_link', 'sara_app', ARRAY['INSERT','SELECT']::TEXT[]),
      ('atomic_unit_memory_promotion_link', 'service_role',
       ARRAY['DELETE','INSERT','MAINTAIN','REFERENCES','SELECT','TRIGGER','TRUNCATE','UPDATE']::TEXT[]),
      ('atomic_unit_memory_promotion_link', 'supabase_admin',
       ARRAY['DELETE','INSERT','MAINTAIN','REFERENCES','SELECT','TRIGGER','TRUNCATE','UPDATE']::TEXT[]),
      ('brd_apply_20260907_audit', 'postgres',
       ARRAY['DELETE','INSERT','MAINTAIN','REFERENCES','SELECT','TRIGGER','TRUNCATE','UPDATE']::TEXT[]),
      ('brd_apply_20260907_audit', 'supabase_admin',
       ARRAY['DELETE','INSERT','MAINTAIN','REFERENCES','SELECT','TRIGGER','TRUNCATE','UPDATE']::TEXT[]),
      ('contact', 'postgres',
       ARRAY['DELETE','INSERT','MAINTAIN','REFERENCES','SELECT','TRIGGER','TRUNCATE','UPDATE']::TEXT[]),
      ('contact', 'sara_app', ARRAY['DELETE','INSERT','SELECT','UPDATE']::TEXT[]),
      ('contact', 'service_role',
       ARRAY['DELETE','INSERT','MAINTAIN','REFERENCES','SELECT','TRIGGER','TRUNCATE','UPDATE']::TEXT[]),
      ('contact_email_import_candidate', 'postgres',
       ARRAY['DELETE','INSERT','MAINTAIN','REFERENCES','SELECT','TRIGGER','TRUNCATE','UPDATE']::TEXT[]),
      ('contact_email_import_candidate', 'sara_app',
       ARRAY['DELETE','INSERT','SELECT','UPDATE']::TEXT[]),
      ('contact_email_import_candidate', 'service_role',
       ARRAY['DELETE','INSERT','MAINTAIN','REFERENCES','SELECT','TRIGGER','TRUNCATE','UPDATE']::TEXT[]),
      ('evidence_research_event', 'postgres',
       ARRAY['DELETE','INSERT','MAINTAIN','REFERENCES','SELECT','TRIGGER','TRUNCATE','UPDATE']::TEXT[]),
      ('evidence_research_event', 'sara_app', ARRAY['DELETE','INSERT','SELECT','UPDATE']::TEXT[]),
      ('evidence_research_event', 'service_role',
       ARRAY['DELETE','INSERT','MAINTAIN','REFERENCES','SELECT','TRIGGER','TRUNCATE','UPDATE']::TEXT[]),
      ('evidence_research_run', 'sara_app', ARRAY['DELETE','INSERT','SELECT','UPDATE']::TEXT[]),
      ('evidence_research_run', 'sara_migration_admin',
       ARRAY['DELETE','INSERT','MAINTAIN','REFERENCES','SELECT','TRIGGER','TRUNCATE','UPDATE']::TEXT[]),
      ('evidence_research_run', 'service_role',
       ARRAY['DELETE','INSERT','MAINTAIN','REFERENCES','SELECT','TRIGGER','TRUNCATE','UPDATE']::TEXT[]),
      ('runtime_instance_heartbeat', 'postgres',
       ARRAY['DELETE','INSERT','MAINTAIN','REFERENCES','SELECT','TRIGGER','TRUNCATE','UPDATE']::TEXT[]),
      ('runtime_instance_heartbeat', 'sara_app', ARRAY['DELETE','INSERT','SELECT','UPDATE']::TEXT[]),
      ('runtime_instance_heartbeat', 'service_role',
       ARRAY['DELETE','INSERT','MAINTAIN','REFERENCES','SELECT','TRIGGER','TRUNCATE','UPDATE']::TEXT[])
  ), actual_acl AS (
    SELECT relation_record.relname AS relation_name,
           grantee_role.rolname AS grantee_name,
           pg_catalog.array_agg(privilege.privilege_type
             ORDER BY privilege.privilege_type) AS privileges,
           pg_catalog.bool_or(privilege.is_grantable) AS has_grant_option,
           pg_catalog.bool_and(grantor_role.rolname = owner_role.rolname) AS owner_granted
    FROM pg_catalog.pg_class AS relation_record
    JOIN pg_catalog.pg_namespace AS relation_namespace
      ON relation_namespace.oid = relation_record.relnamespace
    JOIN pg_catalog.pg_roles AS owner_role
      ON owner_role.oid = relation_record.relowner
    CROSS JOIN LATERAL pg_catalog.aclexplode(
      COALESCE(
        relation_record.relacl,
        pg_catalog.acldefault('r', relation_record.relowner)
      )
    ) AS privilege
    JOIN pg_catalog.pg_roles AS grantee_role
      ON grantee_role.oid = privilege.grantee
    JOIN pg_catalog.pg_roles AS grantor_role
      ON grantor_role.oid = privilege.grantor
    WHERE relation_namespace.nspname = 'public'
      AND relation_record.relname IN (
        'atomic_unit_memory_promotion_link', 'brd_apply_20260907_audit',
        'contact', 'contact_email_import_candidate', 'evidence_research_event',
        'evidence_research_run', 'runtime_instance_heartbeat'
      )
    GROUP BY relation_record.relname, grantee_role.rolname
  )
  SELECT pg_catalog.string_agg(
    COALESCE(expected_acl.relation_name, actual_acl.relation_name) || ':' ||
      COALESCE(expected_acl.grantee_name, actual_acl.grantee_name),
    ', ' ORDER BY COALESCE(expected_acl.relation_name, actual_acl.relation_name),
      COALESCE(expected_acl.grantee_name, actual_acl.grantee_name)
  )
  INTO offender
  FROM expected_acl
  FULL JOIN actual_acl USING (relation_name, grantee_name)
  WHERE expected_acl.privileges IS DISTINCT FROM actual_acl.privileges
    OR actual_acl.has_grant_option IS DISTINCT FROM FALSE
    OR actual_acl.owner_granted IS DISTINCT FROM TRUE;
  IF offender IS NOT NULL THEN
    RAISE EXCEPTION
      'schema-v1 runtime-boundary convergence changed required relation ACLs: %',
      offender;
  END IF;
END
$schema_v1_runtime_boundary_postcondition$;
