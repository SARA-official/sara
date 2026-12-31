-- Registered-phase replacement for the `$sara_schema_v1_runtime_boundary$` block of
-- database/schema-v1/verify.sql. Registered verification can inspect Flyway history.
-- scripts/db-v1/lib.mjs splices this block in place of that one; verify.sql itself stays
-- byte-identical, because it is one of the four sha256-pinned baseline payloads.
-- Decision E7b (ii), ledger event.
--
-- M2 was folded into the immutable baseline, which pins the contact-canonical expectations:
--   * contact: relkind r, owner sara_migration_admin, RLS and FORCE RLS on;
--     ACL {sara_migration_admin: all eight, sara_app: DELETE/INSERT/SELECT/UPDATE, service_role:
--     all eight}, granted by the owner; policies sara_app_tenant_isolation (sara_app, *) and
--     tenant_rls (PUBLIC, *), both permissive.
--   * person: relkind v, owner sara_migration_admin, no RLS (a security_invoker view; the table's
--     RLS applies to the invoker), the same ACL as contact, and no policy.
-- S117 transfers contact_email_import_candidate and evidence_research_event. The owner and owner
-- ACL entry for each table must match that table's successful Flyway batch. After an internal task the promotion
-- link also requires a restrictive SELECT policy alongside its permissive tenant policy.

DO $sara_schema_v1_runtime_boundary$
DECLARE
  offender TEXT;
  contact_import_owner TEXT;
  research_event_owner TEXT;
  private_unit_dependents_applied BOOLEAN;
  verification_role CONSTANT TEXT := pg_catalog.current_setting('role');
BEGIN
  -- The migration executor can assume the history owner without inheriting its privileges.
  SET LOCAL ROLE sara_migration_admin;
  SELECT
    CASE WHEN pg_catalog.bool_or(version = '20261204141624')
      THEN 'sara_migration_admin' ELSE 'postgres' END,
    CASE WHEN pg_catalog.bool_or(version = '20261204141632')
      THEN 'sara_migration_admin' ELSE 'postgres' END,
    COALESCE(pg_catalog.bool_or(version = '20261215130000'), FALSE)
  INTO contact_import_owner, research_event_owner, private_unit_dependents_applied
  FROM sara_migrations.flyway_schema_history
  WHERE success AND version IN ('20261204141624', '20261204141632', '20261215130000');
  PERFORM pg_catalog.set_config('role', verification_role, TRUE);

  WITH pageinspect_routine AS (
    SELECT routine_record.oid,
           owner_role.rolname AS owner_name,
           (
             SELECT pg_catalog.count(*)
             FROM pg_catalog.aclexplode(
               COALESCE(
                 routine_record.proacl,
                 pg_catalog.acldefault('f', routine_record.proowner)
               )
             ) AS privilege
             LEFT JOIN pg_catalog.pg_roles AS grantee_role
               ON grantee_role.oid = privilege.grantee
             LEFT JOIN pg_catalog.pg_roles AS grantor_role
               ON grantor_role.oid = privilege.grantor
             WHERE privilege.grantee = 0
               OR grantee_role.rolname NOT IN (
                 'postgres',
                 'sara_migration_admin',
                 'supabase_admin'
               )
               OR privilege.privilege_type <> 'EXECUTE'
               OR privilege.is_grantable
               OR grantor_role.rolname <> 'supabase_admin'
           ) AS invalid_acl_count,
           (
             SELECT pg_catalog.count(*)
             FROM pg_catalog.aclexplode(
               COALESCE(
                 routine_record.proacl,
                 pg_catalog.acldefault('f', routine_record.proowner)
               )
             ) AS privilege
           ) AS acl_count
    FROM pg_catalog.pg_proc AS routine_record
    JOIN pg_catalog.pg_depend AS dependency_record
      ON dependency_record.classid = 'pg_catalog.pg_proc'::pg_catalog.regclass
     AND dependency_record.objid = routine_record.oid
     AND dependency_record.refclassid =
       'pg_catalog.pg_extension'::pg_catalog.regclass
     AND dependency_record.deptype = 'e'
    JOIN pg_catalog.pg_extension AS extension_record
      ON extension_record.oid = dependency_record.refobjid
    JOIN pg_catalog.pg_namespace AS extension_namespace
      ON extension_namespace.oid = extension_record.extnamespace
    JOIN pg_catalog.pg_roles AS extension_owner
      ON extension_owner.oid = extension_record.extowner
    JOIN pg_catalog.pg_roles AS owner_role
      ON owner_role.oid = routine_record.proowner
    WHERE extension_record.extname = 'pageinspect'
      AND extension_namespace.nspname = 'public'
      AND extension_owner.rolname = 'supabase_admin'
  )
  SELECT pg_catalog.string_agg(oid::TEXT, ', ' ORDER BY oid)
  INTO offender
  FROM pageinspect_routine
  WHERE owner_name <> 'supabase_admin'
    OR pg_catalog.has_function_privilege('anon', oid, 'EXECUTE')
    OR pg_catalog.has_function_privilege('authenticated', oid, 'EXECUTE')
    OR pg_catalog.has_function_privilege('service_role', oid, 'EXECUTE')
    OR pg_catalog.has_function_privilege('sara_app', oid, 'EXECUTE')
    OR NOT pg_catalog.has_function_privilege(
      'sara_migration_admin', oid, 'EXECUTE'
    )
    OR NOT pg_catalog.has_function_privilege('supabase_admin', oid, 'EXECUTE')
    OR invalid_acl_count <> 0
    OR acl_count <> 3;

  IF offender IS NOT NULL OR (
    SELECT pg_catalog.count(*)
    FROM pg_catalog.pg_proc AS routine_record
    JOIN pg_catalog.pg_depend AS dependency_record
      ON dependency_record.classid = 'pg_catalog.pg_proc'::pg_catalog.regclass
     AND dependency_record.objid = routine_record.oid
     AND dependency_record.refclassid =
       'pg_catalog.pg_extension'::pg_catalog.regclass
     AND dependency_record.deptype = 'e'
    JOIN pg_catalog.pg_extension AS extension_record
      ON extension_record.oid = dependency_record.refobjid
    WHERE extension_record.extname = 'pageinspect'
  ) <> 31 THEN
    RAISE EXCEPTION
      'Schema V1 pageinspect owner, count, or runtime ACL differs: %',
      COALESCE(offender, 'routine-count');
  END IF;

  WITH expected_relation(
    relation_name, relation_kind, owner_name, rls_enabled, force_rls
  ) AS (
    VALUES
      ('atomic_unit_memory_promotion_link', 'r'::"char", 'supabase_admin', TRUE, TRUE),
      ('brd_apply_20260907_audit', 'r'::"char", 'supabase_admin', TRUE, TRUE),
      ('contact', 'r'::"char", 'sara_migration_admin', TRUE, TRUE),
      ('contact_email_import_candidate', 'r'::"char", contact_import_owner, TRUE, TRUE),
      ('evidence_research_event', 'r'::"char", research_event_owner, TRUE, TRUE),
      ('evidence_research_run', 'r'::"char", 'sara_migration_admin', TRUE, TRUE),
      ('person', 'v'::"char", 'sara_migration_admin', FALSE, FALSE),
      ('runtime_instance_heartbeat', 'r'::"char", 'postgres', TRUE, FALSE)
  )
  SELECT pg_catalog.string_agg(
    expected_relation.relation_name,
    ', ' ORDER BY expected_relation.relation_name
  )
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
    OR owner_role.rolname IS DISTINCT FROM expected_relation.owner_name
    OR relation_record.relrowsecurity IS DISTINCT FROM expected_relation.rls_enabled
    OR relation_record.relforcerowsecurity IS DISTINCT FROM expected_relation.force_rls
    OR pg_catalog.has_table_privilege(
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
      'Schema V1 Core-only relation owner/kind/RLS/browser ACL differs: %',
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
      ('contact', 'sara_app', ARRAY['DELETE','INSERT','SELECT','UPDATE']::TEXT[]),
      ('contact', 'sara_migration_admin',
       ARRAY['DELETE','INSERT','MAINTAIN','REFERENCES','SELECT','TRIGGER','TRUNCATE','UPDATE']::TEXT[]),
      ('contact', 'service_role',
       ARRAY['DELETE','INSERT','MAINTAIN','REFERENCES','SELECT','TRIGGER','TRUNCATE','UPDATE']::TEXT[]),
      ('contact_email_import_candidate', contact_import_owner,
       ARRAY['DELETE','INSERT','MAINTAIN','REFERENCES','SELECT','TRIGGER','TRUNCATE','UPDATE']::TEXT[]),
      ('contact_email_import_candidate', 'sara_app',
       ARRAY['DELETE','INSERT','SELECT','UPDATE']::TEXT[]),
      ('contact_email_import_candidate', 'service_role',
       ARRAY['DELETE','INSERT','MAINTAIN','REFERENCES','SELECT','TRIGGER','TRUNCATE','UPDATE']::TEXT[]),
      ('evidence_research_event', research_event_owner,
       ARRAY['DELETE','INSERT','MAINTAIN','REFERENCES','SELECT','TRIGGER','TRUNCATE','UPDATE']::TEXT[]),
      ('evidence_research_event', 'sara_app', ARRAY['DELETE','INSERT','SELECT','UPDATE']::TEXT[]),
      ('evidence_research_event', 'service_role',
       ARRAY['DELETE','INSERT','MAINTAIN','REFERENCES','SELECT','TRIGGER','TRUNCATE','UPDATE']::TEXT[]),
      ('evidence_research_run', 'sara_app', ARRAY['DELETE','INSERT','SELECT','UPDATE']::TEXT[]),
      ('evidence_research_run', 'sara_migration_admin',
       ARRAY['DELETE','INSERT','MAINTAIN','REFERENCES','SELECT','TRIGGER','TRUNCATE','UPDATE']::TEXT[]),
      ('evidence_research_run', 'service_role',
       ARRAY['DELETE','INSERT','MAINTAIN','REFERENCES','SELECT','TRIGGER','TRUNCATE','UPDATE']::TEXT[]),
      ('person', 'sara_app', ARRAY['DELETE','INSERT','SELECT','UPDATE']::TEXT[]),
      ('person', 'sara_migration_admin',
       ARRAY['DELETE','INSERT','MAINTAIN','REFERENCES','SELECT','TRIGGER','TRUNCATE','UPDATE']::TEXT[]),
      ('person', 'service_role',
       ARRAY['DELETE','INSERT','MAINTAIN','REFERENCES','SELECT','TRIGGER','TRUNCATE','UPDATE']::TEXT[]),
      ('runtime_instance_heartbeat', 'postgres',
       ARRAY['DELETE','INSERT','MAINTAIN','REFERENCES','SELECT','TRIGGER','TRUNCATE','UPDATE']::TEXT[]),
      ('runtime_instance_heartbeat', 'sara_app', ARRAY['DELETE','INSERT','SELECT','UPDATE']::TEXT[]),
      ('runtime_instance_heartbeat', 'service_role',
       ARRAY['DELETE','INSERT','MAINTAIN','REFERENCES','SELECT','TRIGGER','TRUNCATE','UPDATE']::TEXT[])
  ), actual_acl AS (
    SELECT relation_record.relname AS relation_name,
           grantee_role.rolname AS grantee_name,
           pg_catalog.array_agg(
             privilege.privilege_type ORDER BY privilege.privilege_type
           ) AS privileges,
           pg_catalog.bool_or(privilege.is_grantable) AS has_grant_option,
           pg_catalog.bool_and(
             grantor_role.rolname = owner_role.rolname
           ) AS owner_granted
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
        'atomic_unit_memory_promotion_link',
        'brd_apply_20260907_audit',
        'contact',
        'contact_email_import_candidate',
        'evidence_research_event',
        'evidence_research_run',
        'person',
        'runtime_instance_heartbeat'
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
    RAISE EXCEPTION 'Schema V1 Core-only relation ACL differs: %', offender;
  END IF;

  WITH baseline_policy(relation_name, policy_name, role_name, command) AS (
    VALUES
      ('atomic_unit_memory_promotion_link',
       'atomic_unit_memory_promotion_tenant_policy', 'PUBLIC', '*'),
      ('contact', 'sara_app_tenant_isolation', 'sara_app', '*'),
      ('contact', 'tenant_rls', 'PUBLIC', '*'),
      ('contact_email_import_candidate', 'sara_app_tenant_isolation', 'sara_app', '*'),
      ('evidence_research_event', 'evidence_research_event_run_read', 'authenticated', 'r'),
      ('evidence_research_event', 'sara_app_tenant_isolation', 'sara_app', '*'),
      ('evidence_research_run', 'evidence_research_run_thread_read', 'authenticated', 'r'),
      ('evidence_research_run', 'sara_app_tenant_isolation', 'sara_app', '*'),
      ('runtime_instance_heartbeat',
       'sara_app_runtime_instance_heartbeat_access', 'sara_app', '*')
  ), expected_policy AS (
    SELECT baseline_policy.*, TRUE AS permissive FROM baseline_policy
    UNION ALL
    SELECT 'atomic_unit_memory_promotion_link', 'visible_parent_atomic_unit_id', 'sara_app', 'r', FALSE
    WHERE private_unit_dependents_applied
  ), actual_policy AS (
    SELECT relation_record.relname AS relation_name,
           policy_record.polname AS policy_name,
           CASE
             WHEN policy_record.polroles = ARRAY[0::OID] THEN 'PUBLIC'
             WHEN pg_catalog.array_length(policy_record.polroles, 1) = 1
               THEN policy_role.rolname
             ELSE NULL
           END AS role_name,
           policy_record.polcmd::TEXT AS command,
           policy_record.polpermissive AS permissive
    FROM pg_catalog.pg_policy AS policy_record
    JOIN pg_catalog.pg_class AS relation_record
      ON relation_record.oid = policy_record.polrelid
    JOIN pg_catalog.pg_namespace AS relation_namespace
      ON relation_namespace.oid = relation_record.relnamespace
    LEFT JOIN pg_catalog.pg_roles AS policy_role
      ON policy_role.oid = policy_record.polroles[1]
    WHERE relation_namespace.nspname = 'public'
      AND relation_record.relname IN (
        'atomic_unit_memory_promotion_link',
        'brd_apply_20260907_audit',
        'contact',
        'contact_email_import_candidate',
        'evidence_research_event',
        'evidence_research_run',
        'person',
        'runtime_instance_heartbeat'
      )
  )
  SELECT pg_catalog.string_agg(
    COALESCE(expected_policy.relation_name, actual_policy.relation_name) || ':' ||
      COALESCE(expected_policy.policy_name, actual_policy.policy_name),
    ', ' ORDER BY
      COALESCE(expected_policy.relation_name, actual_policy.relation_name),
      COALESCE(expected_policy.policy_name, actual_policy.policy_name)
  )
  INTO offender
  FROM expected_policy
  FULL JOIN actual_policy USING (relation_name, policy_name, role_name, command)
  WHERE expected_policy.policy_name IS NULL
    OR actual_policy.policy_name IS NULL
    OR actual_policy.permissive IS DISTINCT FROM expected_policy.permissive;

  IF offender IS NOT NULL THEN
    RAISE EXCEPTION 'Schema V1 Core-only relation policy set differs: %', offender;
  END IF;
END
$sara_schema_v1_runtime_boundary$;
