-- Registered-phase replacement for the `$sara_schema_v1_boards_contract$` block of
-- database/schema-v1/verify.sql. scripts/db-v1/lib.mjs splices this block in place of that one
-- when it verifies a registered database; verify.sql itself stays byte-identical, because it is
-- one of the four sha256-pinned baseline payloads.
--
-- Why: the board ownership transfer (scripts/db-v1/board-ownership-transfer.sql) moves the five
-- board tables and their ten functions from supabase_admin to sara_migration_admin. The pinned
-- block names supabase_admin as owner, grantor and grantee, so it cannot pass after the transfer.
--
-- The registered contract allows the ownership transfer:
--   * the owner may be supabase_admin OR sara_migration_admin, and no third role;
--   * every ACL entry must be granted by the object's own owner;
--   * the grantee allowlist is {owner, postgres, sara_app}, with the owner holding the privileges
--     the pinned block allows supabase_admin.
-- The RLS and FORCE RLS flags, the 20 table and 3 function ACL entry counts, the single
-- sara_app_tenant_isolation policy and the NOT SECURITY DEFINER check are unchanged.
-- S117 rewrites that policy in batches 19 and 20. Each table must match the predicate
-- that its own successful Flyway history entry establishes.

DO $sara_schema_v1_boards_contract$
DECLARE
  table_target TEXT;
  function_target TEXT;
  actual_count INTEGER;
  policy_batch TEXT;
  applied_policy_batches TEXT[];
  expected_predicate TEXT;
  verification_role CONSTANT TEXT := pg_catalog.current_setting('role');
  board_functions CONSTANT TEXT[] := ARRAY[
    'public.board_scope_validate_object_type_v1()',
    'public.board_scope_touch_updated_at_v1()',
    'public.board_identity_keys_immutable_v1()',
    'public.board_membership_validate_object_ref_v1()',
    'public.board_membership_origin_validate_v1()',
    'public.board_view_item_position_validate_v1()',
    'public.board_membership_touch_updated_at_v1()',
    'public.board_view_ensure_legacy_kanban_v1()',
    'public.board_membership_resolve_v1(uuid, uuid)',
    'public.board_membership_origin_resolve_v1()'
  ];
BEGIN
  -- The migration executor can assume the history owner without inheriting its privileges.
  SET LOCAL ROLE sara_migration_admin;
  SELECT ARRAY(
    SELECT version
    FROM sara_migrations.flyway_schema_history
    WHERE success AND version IN ('20261204141618', '20261204141619')
  ) INTO applied_policy_batches;
  PERFORM pg_catalog.set_config('role', verification_role, TRUE);

  FOR table_target, policy_batch IN
    VALUES
      ('board_scope', '20261204141619'),
      ('board_membership', '20261204141618'),
      ('board_membership_origin', '20261204141618'),
      ('board_view', '20261204141619'),
      ('board_view_item_position', '20261204141619')
  LOOP
    expected_predicate := CASE WHEN policy_batch = ANY(applied_policy_batches)
      THEN '((tenant_id IS NOT NULL) AND (( SELECT app_is_platform_admin() AS app_is_platform_admin) OR (tenant_id = ( SELECT app_current_tenant_id() AS app_current_tenant_id))))'
      ELSE 'app_can_access_tenant(tenant_id)'
    END;

    IF NOT EXISTS (
      SELECT 1
      FROM pg_catalog.pg_class AS relation_record
      JOIN pg_catalog.pg_roles AS owner_role
        ON owner_role.oid = relation_record.relowner
      WHERE relation_record.oid =
          pg_catalog.to_regclass('public.' || table_target)
        AND relation_record.relkind = 'r'
        AND owner_role.rolname IN ('supabase_admin', 'sara_migration_admin')
        AND relation_record.relrowsecurity
        AND relation_record.relforcerowsecurity
    ) THEN
      RAISE EXCEPTION 'Schema V1 board table public.% authority differs', table_target;
    END IF;

    SELECT pg_catalog.count(*)
    INTO actual_count
    FROM pg_catalog.pg_class AS relation_record
    CROSS JOIN LATERAL pg_catalog.aclexplode(
      COALESCE(
        relation_record.relacl,
        pg_catalog.acldefault('r', relation_record.relowner)
      )
    ) AS privilege
    LEFT JOIN pg_catalog.pg_roles AS grantee_role
      ON grantee_role.oid = privilege.grantee
    LEFT JOIN pg_catalog.pg_roles AS grantor_role
      ON grantor_role.oid = privilege.grantor
    WHERE relation_record.oid =
        pg_catalog.to_regclass('public.' || table_target)
      AND (
        privilege.grantee = 0
        OR privilege.is_grantable
        OR privilege.grantor <> relation_record.relowner
        OR (
          (
            privilege.grantee = relation_record.relowner
            OR grantee_role.rolname = 'postgres'
          )
          AND privilege.privilege_type NOT IN (
            'SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE',
            'REFERENCES', 'TRIGGER', 'MAINTAIN'
          )
        )
        OR (
          grantee_role.rolname = 'sara_app'
          AND privilege.privilege_type NOT IN (
            'SELECT', 'INSERT', 'UPDATE', 'DELETE'
          )
        )
        OR (
          privilege.grantee <> relation_record.relowner
          AND grantee_role.rolname NOT IN ('postgres', 'sara_app')
        )
      );

    IF actual_count <> 0 THEN
      RAISE EXCEPTION 'Schema V1 board table public.% ACL differs', table_target;
    END IF;

    SELECT pg_catalog.count(*)
    INTO actual_count
    FROM pg_catalog.pg_class AS relation_record
    CROSS JOIN LATERAL pg_catalog.aclexplode(
      COALESCE(
        relation_record.relacl,
        pg_catalog.acldefault('r', relation_record.relowner)
      )
    ) AS privilege
    WHERE relation_record.oid =
      pg_catalog.to_regclass('public.' || table_target);

    IF actual_count <> 20 THEN
      RAISE EXCEPTION
        'Schema V1 board table public.% has % ACL entries, expected 20',
        table_target,
        actual_count;
    END IF;

    SELECT pg_catalog.count(*)
    INTO actual_count
    FROM pg_catalog.pg_policy AS policy_record
    WHERE policy_record.polrelid =
        pg_catalog.to_regclass('public.' || table_target)
      AND policy_record.polname = 'sara_app_tenant_isolation'
      AND policy_record.polcmd = '*'
      AND policy_record.polpermissive
      AND policy_record.polroles = ARRAY[
        (SELECT role_record.oid
         FROM pg_catalog.pg_roles AS role_record
         WHERE role_record.rolname = 'sara_app')
      ]::OID[]
      AND pg_catalog.pg_get_expr(
        policy_record.polqual, policy_record.polrelid, FALSE
      ) = expected_predicate
      AND pg_catalog.pg_get_expr(
        policy_record.polwithcheck, policy_record.polrelid, FALSE
      ) = expected_predicate;

    IF actual_count <> 1 OR (
      SELECT pg_catalog.count(*)
      FROM pg_catalog.pg_policy AS policy_record
      WHERE policy_record.polrelid =
        pg_catalog.to_regclass('public.' || table_target)
    ) <> 1 THEN
      RAISE EXCEPTION 'Schema V1 board table public.% policy differs', table_target;
    END IF;
  END LOOP;

  FOREACH function_target IN ARRAY board_functions LOOP
    IF NOT EXISTS (
      SELECT 1
      FROM pg_catalog.pg_proc AS routine_record
      JOIN pg_catalog.pg_roles AS owner_role
        ON owner_role.oid = routine_record.proowner
      WHERE routine_record.oid = pg_catalog.to_regprocedure(function_target)
        AND owner_role.rolname IN ('supabase_admin', 'sara_migration_admin')
        AND NOT routine_record.prosecdef
    ) THEN
      RAISE EXCEPTION 'Schema V1 board function % authority differs', function_target;
    END IF;

    SELECT pg_catalog.count(*)
    INTO actual_count
    FROM pg_catalog.pg_proc AS routine_record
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
    WHERE routine_record.oid = pg_catalog.to_regprocedure(function_target)
      AND (
        privilege.grantee = 0
        OR (
          privilege.grantee <> routine_record.proowner
          AND grantee_role.rolname NOT IN ('postgres', 'sara_app')
        )
        OR privilege.privilege_type <> 'EXECUTE'
        OR privilege.is_grantable
        OR privilege.grantor <> routine_record.proowner
      );

    IF actual_count <> 0 THEN
      RAISE EXCEPTION 'Schema V1 board function % ACL differs', function_target;
    END IF;

    SELECT pg_catalog.count(*)
    INTO actual_count
    FROM pg_catalog.pg_proc AS routine_record
    CROSS JOIN LATERAL pg_catalog.aclexplode(
      COALESCE(
        routine_record.proacl,
        pg_catalog.acldefault('f', routine_record.proowner)
      )
    ) AS privilege
    WHERE routine_record.oid = pg_catalog.to_regprocedure(function_target);

    IF actual_count <> 3 THEN
      RAISE EXCEPTION 'Schema V1 board function % ACL entry count differs', function_target;
    END IF;
  END LOOP;
END
$sara_schema_v1_boards_contract$;
