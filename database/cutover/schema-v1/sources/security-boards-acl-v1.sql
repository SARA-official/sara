-- Schema-V1 cutover — explicit security delta: boards foundation ACL convergence.
--
-- Authority: SARA-Schema-V1-Plan-2026-09-12, 02_REGELN_UND_ENVIRONMENT.md §6.
-- Target contract: runtime role sara_app keeps its exact grants; the existing
-- operational access via postgres stays untouched; unnecessary direct grants
-- for PUBLIC, anon, authenticated and service_role are removed from the five
-- board foundation tables and their ten functions.
--
-- Measured justification (read-only, 2026-09-12): the extra grants are Supabase
-- default-privilege artifacts, not part of the reviewed BRD1/BRD2 contract.
-- service_role holds BYPASSRLS, so its direct grants are the only board access
-- path that RLS does not neutralize; no Core board service uses service_role,
-- anon or authenticated (BoardService/BoardMembershipService/TaskBoardService
-- all run through the sara_app tenant pool). anon/authenticated are already
-- default-deny via FORCE RLS with no policies for them.
--
-- Scope guard: exactly the board objects below. No schema-wide REVOKE action,
-- no platform objects, no other product tables. Standardrichtung: übernehmen
-- statt löschen — this delta removes only grants that were measured unnecessary.
-- Idempotent: REVOKE of a non-existent grant is a no-op in PostgreSQL.

DO $boards_acl_convergence_v1$
DECLARE
  table_target TEXT;
  function_target TEXT;
  current_acl_count INTEGER;
  board_tables CONSTANT TEXT[] := ARRAY[
    'board_scope',
    'board_membership',
    'board_membership_origin',
    'board_view',
    'board_view_item_position'
  ];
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
  PERFORM pg_catalog.set_config('search_path', 'pg_catalog, public', TRUE);

  -- These objects are owned by supabase_admin on the measured cutover target.
  -- sara_migration_admin has neither ownership nor grant options, so entering
  -- that role would make the first REVOKE fail. Keep the owners unchanged and
  -- require the direct, explicitly authorized cutover administrator instead.
  IF session_user <> current_user
    OR current_user <> 'supabase_admin'
    OR NOT (SELECT role_record.rolsuper
            FROM pg_catalog.pg_roles AS role_record
            WHERE role_record.rolname = current_user)
  THEN
    RAISE EXCEPTION
      'boards ACL convergence requires a direct supabase_admin superuser session';
  END IF;

  -- Preflight: every named object must exist; a renamed or missing object is a
  -- hard stop, never a silently skipped revoke. The measured pre-state and the
  -- converged state are the only accepted ACL members; this prevents a scoped
  -- REVOKE from laundering an unrelated grant drift.
  FOREACH table_target IN ARRAY board_tables LOOP
    IF to_regclass('public.' || table_target) IS NULL THEN
      RAISE EXCEPTION 'boards ACL convergence: table public.% is missing', table_target;
    END IF;

    IF NOT EXISTS (
      SELECT 1
      FROM pg_catalog.pg_class AS relation_record
      JOIN pg_catalog.pg_namespace AS relation_namespace
        ON relation_namespace.oid = relation_record.relnamespace
      JOIN pg_catalog.pg_roles AS owner_role ON owner_role.oid = relation_record.relowner
      WHERE relation_namespace.nspname = 'public'
        AND relation_record.relname = table_target
        AND relation_record.relkind = 'r'
        AND owner_role.rolname = 'supabase_admin'
        AND relation_record.relrowsecurity
        AND relation_record.relforcerowsecurity
    ) THEN
      RAISE EXCEPTION
        'boards ACL convergence: table public.% does not match the measured owner/RLS authority',
        table_target;
    END IF;

    SELECT count(*)
    INTO current_acl_count
    FROM pg_catalog.pg_class AS relation_record
    CROSS JOIN LATERAL pg_catalog.aclexplode(
      COALESCE(relation_record.relacl, pg_catalog.acldefault('r', relation_record.relowner))
    ) AS privilege
    LEFT JOIN pg_catalog.pg_roles AS grantee_role ON grantee_role.oid = privilege.grantee
    LEFT JOIN pg_catalog.pg_roles AS grantor_role ON grantor_role.oid = privilege.grantor
    WHERE relation_record.oid = pg_catalog.to_regclass('public.' || table_target)
      AND (
        privilege.grantee = 0
        OR grantee_role.rolname NOT IN (
          'supabase_admin', 'postgres', 'sara_app',
          'anon', 'authenticated', 'service_role'
        )
        OR privilege.is_grantable
        OR grantor_role.rolname <> 'supabase_admin'
        OR (
          grantee_role.rolname IN ('supabase_admin', 'postgres', 'anon', 'authenticated', 'service_role')
          AND privilege.privilege_type NOT IN (
            'SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER', 'MAINTAIN'
          )
        )
        OR (
          grantee_role.rolname = 'sara_app'
          AND privilege.privilege_type NOT IN ('SELECT', 'INSERT', 'UPDATE', 'DELETE')
        )
      );
    IF current_acl_count <> 0 THEN
      RAISE EXCEPTION
        'boards ACL convergence: table public.% has an unreviewed ACL member, grant option, or grantor',
        table_target;
    END IF;

    SELECT count(*)
    INTO current_acl_count
    FROM pg_catalog.pg_class AS relation_record
    CROSS JOIN LATERAL pg_catalog.aclexplode(
      COALESCE(relation_record.relacl, pg_catalog.acldefault('r', relation_record.relowner))
    ) AS privilege
    JOIN pg_catalog.pg_roles AS grantee_role ON grantee_role.oid = privilege.grantee
    WHERE relation_record.oid = pg_catalog.to_regclass('public.' || table_target);
    IF current_acl_count NOT IN (20, 44) THEN
      RAISE EXCEPTION
        'boards ACL convergence: table public.% is neither the measured 44-entry pre-state nor the exact 20-entry target (got %)',
        table_target,
        current_acl_count;
    END IF;
  END LOOP;
  FOREACH function_target IN ARRAY board_functions LOOP
    IF to_regprocedure(function_target) IS NULL THEN
      RAISE EXCEPTION 'boards ACL convergence: function % is missing', function_target;
    END IF;

    IF NOT EXISTS (
      SELECT 1
      FROM pg_catalog.pg_proc AS routine_record
      JOIN pg_catalog.pg_roles AS owner_role ON owner_role.oid = routine_record.proowner
      WHERE routine_record.oid = pg_catalog.to_regprocedure(function_target)
        AND owner_role.rolname = 'supabase_admin'
        AND NOT routine_record.prosecdef
    ) THEN
      RAISE EXCEPTION
        'boards ACL convergence: function % does not match the measured owner/security authority',
        function_target;
    END IF;

    SELECT count(*)
    INTO current_acl_count
    FROM pg_catalog.pg_proc AS routine_record
    CROSS JOIN LATERAL pg_catalog.aclexplode(
      COALESCE(routine_record.proacl, pg_catalog.acldefault('f', routine_record.proowner))
    ) AS privilege
    LEFT JOIN pg_catalog.pg_roles AS grantee_role ON grantee_role.oid = privilege.grantee
    LEFT JOIN pg_catalog.pg_roles AS grantor_role ON grantor_role.oid = privilege.grantor
    WHERE routine_record.oid = pg_catalog.to_regprocedure(function_target)
      AND (
        privilege.grantee = 0
        OR grantee_role.rolname NOT IN (
          'supabase_admin', 'postgres', 'sara_app',
          'anon', 'authenticated', 'service_role'
        )
        OR privilege.privilege_type <> 'EXECUTE'
        OR privilege.is_grantable
        OR grantor_role.rolname <> 'supabase_admin'
      );
    IF current_acl_count <> 0 THEN
      RAISE EXCEPTION
        'boards ACL convergence: function % has an unreviewed ACL member, grant option, or grantor',
        function_target;
    END IF;

    SELECT count(*)
    INTO current_acl_count
    FROM pg_catalog.pg_proc AS routine_record
    CROSS JOIN LATERAL pg_catalog.aclexplode(
      COALESCE(routine_record.proacl, pg_catalog.acldefault('f', routine_record.proowner))
    ) AS privilege
    WHERE routine_record.oid = pg_catalog.to_regprocedure(function_target);
    IF current_acl_count NOT IN (3, 6) THEN
      RAISE EXCEPTION
        'boards ACL convergence: function % is neither the measured 6-entry pre-state nor the exact 3-entry target (got %)',
        function_target,
        current_acl_count;
    END IF;
  END LOOP;

  FOREACH table_target IN ARRAY board_tables LOOP
    EXECUTE format(
      'REVOKE ALL ON TABLE public.%I FROM PUBLIC, anon, authenticated, service_role',
      table_target
    );
    -- sara_app keeps exactly its reviewed runtime grant; postgres is not touched.
    EXECUTE format(
      'GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.%I TO sara_app',
      table_target
    );
  END LOOP;

  FOREACH function_target IN ARRAY board_functions LOOP
    EXECUTE format(
      'REVOKE ALL ON FUNCTION %s FROM PUBLIC, anon, authenticated, service_role',
      function_target
    );
    EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO sara_app', function_target);
  END LOOP;
END
$boards_acl_convergence_v1$;

-- Postcondition of this delta, catalog-derived.
DO $boards_acl_convergence_postcondition$
DECLARE
  offending TEXT;
  actual_count INTEGER;
  table_target TEXT;
  function_target TEXT;
  board_tables CONSTANT TEXT[] := ARRAY[
    'board_scope',
    'board_membership',
    'board_membership_origin',
    'board_view',
    'board_view_item_position'
  ];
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
  SELECT string_agg(DISTINCT grantee, ', ' ORDER BY grantee)
  INTO offending
  FROM (
    SELECT CASE
      WHEN privilege.grantee = 0 THEN 'PUBLIC'
      ELSE privilege.grantee::regrole::text
    END AS grantee
    FROM pg_catalog.pg_class c
    JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    CROSS JOIN LATERAL pg_catalog.aclexplode(
      COALESCE(c.relacl, pg_catalog.acldefault('r', c.relowner))
    ) AS privilege
    WHERE n.nspname = 'public'
      AND c.relname = ANY (board_tables)
    UNION ALL
    SELECT CASE
      WHEN privilege.grantee = 0 THEN 'PUBLIC'
      ELSE privilege.grantee::regrole::text
    END
    FROM pg_catalog.pg_proc p
    CROSS JOIN LATERAL pg_catalog.aclexplode(
      COALESCE(p.proacl, pg_catalog.acldefault('f', p.proowner))
    ) AS privilege
    WHERE p.oid = ANY (
      ARRAY(SELECT pg_catalog.to_regprocedure(identity) FROM unnest(board_functions) AS identity)
    )
  ) AS entries
  WHERE grantee IN ('PUBLIC', 'anon', 'authenticated', 'service_role');

  IF offending IS NOT NULL THEN
    RAISE EXCEPTION 'boards ACL convergence incomplete; direct grants remain for: %', offending;
  END IF;

  FOREACH table_target IN ARRAY board_tables LOOP
    SELECT count(*)
    INTO actual_count
    FROM pg_catalog.pg_class AS relation_record
    CROSS JOIN LATERAL pg_catalog.aclexplode(
      COALESCE(relation_record.relacl, pg_catalog.acldefault('r', relation_record.relowner))
    ) AS privilege
    LEFT JOIN pg_catalog.pg_roles AS grantee_role ON grantee_role.oid = privilege.grantee
    LEFT JOIN pg_catalog.pg_roles AS grantor_role ON grantor_role.oid = privilege.grantor
    WHERE relation_record.oid = pg_catalog.to_regclass('public.' || table_target)
      AND (
        privilege.grantee = 0
        OR (
          grantee_role.rolname IN ('supabase_admin', 'postgres')
          AND privilege.privilege_type IN (
            'SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER', 'MAINTAIN'
          )
        )
        OR (
          grantee_role.rolname = 'sara_app'
          AND privilege.privilege_type IN ('SELECT', 'INSERT', 'UPDATE', 'DELETE')
        )
      )
      AND NOT privilege.is_grantable
      AND grantor_role.rolname = 'supabase_admin';
    IF actual_count <> 20 THEN
      RAISE EXCEPTION
        'boards ACL convergence: table public.% does not have the exact 20-entry owner/postgres/sara_app ACL (got %)',
        table_target,
        actual_count;
    END IF;
    SELECT count(*)
    INTO actual_count
    FROM pg_catalog.pg_class AS relation_record
    CROSS JOIN LATERAL pg_catalog.aclexplode(
      COALESCE(relation_record.relacl, pg_catalog.acldefault('r', relation_record.relowner))
    ) AS privilege
    WHERE relation_record.oid = pg_catalog.to_regclass('public.' || table_target);
    IF actual_count <> 20 THEN
      RAISE EXCEPTION
        'boards ACL convergence: table public.% has an unexpected extra ACL entry',
        table_target;
    END IF;
  END LOOP;

  FOREACH function_target IN ARRAY board_functions LOOP
    SELECT count(*)
    INTO actual_count
    FROM pg_catalog.pg_proc AS routine_record
    CROSS JOIN LATERAL pg_catalog.aclexplode(
      COALESCE(routine_record.proacl, pg_catalog.acldefault('f', routine_record.proowner))
    ) AS privilege
    JOIN pg_catalog.pg_roles AS grantee_role ON grantee_role.oid = privilege.grantee
    JOIN pg_catalog.pg_roles AS grantor_role ON grantor_role.oid = privilege.grantor
    WHERE routine_record.oid = pg_catalog.to_regprocedure(function_target)
      AND grantee_role.rolname IN ('supabase_admin', 'postgres', 'sara_app')
      AND privilege.privilege_type = 'EXECUTE'
      AND NOT privilege.is_grantable
      AND grantor_role.rolname = 'supabase_admin';
    IF actual_count <> 3 THEN
      RAISE EXCEPTION
        'boards ACL convergence: function % does not have the exact owner/postgres/sara_app EXECUTE ACL',
        function_target;
    END IF;
    SELECT count(*)
    INTO actual_count
    FROM pg_catalog.pg_proc AS routine_record
    CROSS JOIN LATERAL pg_catalog.aclexplode(
      COALESCE(routine_record.proacl, pg_catalog.acldefault('f', routine_record.proowner))
    ) AS privilege
    WHERE routine_record.oid = pg_catalog.to_regprocedure(function_target);
    IF actual_count <> 3 THEN
      RAISE EXCEPTION
        'boards ACL convergence: function % has an unexpected extra ACL entry',
        function_target;
    END IF;
  END LOOP;
END
$boards_acl_convergence_postcondition$;
