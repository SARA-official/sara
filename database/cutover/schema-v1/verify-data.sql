-- Schema-V1 cutover -- independent post-commit verification (read-only).
--
-- Run in a fresh direct session after upgrade.sql commits and before the epoch
-- marker or Flyway baseline is registered. This file re-derives the V1 effects
-- from catalogs and data; it does not trust the in-transaction postconditions.
-- capture-data-evidence.sql provides the separate pre/post PK-set proof.

\set ON_ERROR_STOP on

BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY NOT DEFERRABLE;
SET LOCAL search_path = pg_catalog, public;
SET LOCAL statement_timeout = '15min';
SET LOCAL lock_timeout = '2s';
SET LOCAL timezone = 'UTC';

DO $v1_verify_registration_order$
BEGIN
  IF session_user <> current_user THEN
    RAISE EXCEPTION 'v1 verify requires a fresh direct session without SET ROLE';
  END IF;
  IF current_user NOT IN ('postgres', 'supabase_admin') THEN
    RAISE EXCEPTION 'v1 verify caller must be postgres or supabase_admin, got %', current_user;
  END IF;
  IF pg_catalog.to_regclass('public.sara_v1_epoch') IS NOT NULL THEN
    RAISE EXCEPTION
      'v1 verify must complete before the epoch marker is created or populated';
  END IF;
END
$v1_verify_registration_order$;

-- Exact reviewed effects for 0815, 0824, 0906, and 0911.
DO $v1_verify_existing_object_effects$
DECLARE
  expected_ingress CONSTANT TEXT :=
    'CHECK (((ingress_environment IS NULL) OR (ingress_environment = ANY (ARRAY[''production''::text, ''dev''::text, ''demo''::text]))))';
  expected_worker CONSTANT TEXT :=
    'CHECK (((last_worker_environment IS NULL) OR (last_worker_environment = ANY (ARRAY[''production''::text, ''dev''::text, ''demo''::text]))))';
  target_table TEXT;
  constraint_name TEXT;
  expected_definition TEXT;
  actual_definition TEXT;
  qualification_options TEXT[];
  heartbeat_source TEXT;
BEGIN
  SELECT routine_record.prosrc
  INTO heartbeat_source
  FROM pg_catalog.pg_proc AS routine_record
  JOIN pg_catalog.pg_roles AS owner_role ON owner_role.oid = routine_record.proowner
  WHERE routine_record.oid =
      'public.heartbeat_claim_enrich_lease(uuid,uuid,text,integer)'::regprocedure
    AND owner_role.rolname = 'sara_migration_admin'
    AND routine_record.prokind = 'f'
    AND routine_record.prorettype = 'pg_catalog.jsonb'::regtype
    AND NOT routine_record.proretset
    AND NOT routine_record.prosecdef
    AND routine_record.pronargs = 4
    AND routine_record.pronargdefaults = 1;
  IF heartbeat_source IS NULL
    OR position('enrich_next_retry_at <= v_now' IN heartbeat_source) = 0
    OR position('spam_state = ''done''' IN heartbeat_source) = 0
    OR position('not_eligible_or_already_claimed' IN heartbeat_source) = 0
  THEN
    RAISE EXCEPTION 'v1 verify: heartbeat failed-retry admission differs';
  END IF;

  FOR target_table, constraint_name, expected_definition IN
    SELECT * FROM (VALUES
      ('agent_session_run', 'agent_session_run_ingress_environment_check', expected_ingress),
      ('agent_session_run', 'agent_session_run_last_worker_environment_check', expected_worker),
      ('chat_turn', 'chat_turn_ingress_environment_check', expected_ingress),
      ('chat_turn', 'chat_turn_last_worker_environment_check', expected_worker),
      ('tool_broker_run', 'tool_broker_run_ingress_environment_check', expected_ingress),
      ('tool_broker_run', 'tool_broker_run_last_worker_environment_check', expected_worker),
      ('workplanner_run', 'workplanner_run_ingress_environment_check', expected_ingress),
      ('workplanner_run', 'workplanner_run_worker_environment_check', expected_worker)
    ) AS expected(table_name, name, definition)
  LOOP
    SELECT pg_catalog.pg_get_constraintdef(constraint_record.oid, FALSE)
    INTO actual_definition
    FROM pg_catalog.pg_constraint AS constraint_record
    WHERE constraint_record.conrelid = pg_catalog.to_regclass('public.' || target_table)
      AND constraint_record.conname = constraint_name
      AND constraint_record.contype = 'c'
      AND constraint_record.convalidated;
    IF actual_definition IS DISTINCT FROM expected_definition THEN
      RAISE EXCEPTION 'v1 verify: %.% differs', target_table, constraint_name;
    END IF;
  END LOOP;

  SELECT relation_record.reloptions
  INTO qualification_options
  FROM pg_catalog.pg_class AS relation_record
  WHERE relation_record.oid = 'public.email_qualification'::regclass;
  IF NOT COALESCE(
    qualification_options @> ARRAY[
      'autovacuum_vacuum_insert_threshold=2000',
      'autovacuum_vacuum_insert_scale_factor=0'
    ]::TEXT[],
    FALSE
  ) THEN
    RAISE EXCEPTION 'v1 verify: email_qualification reloptions differ';
  END IF;

  SELECT pg_catalog.pg_get_indexdef(index_relation.oid)
  INTO actual_definition
  FROM pg_catalog.pg_class AS index_relation
  JOIN pg_catalog.pg_namespace AS index_namespace
    ON index_namespace.oid = index_relation.relnamespace
  WHERE index_namespace.nspname = 'public'
    AND index_relation.relname = 'idx_task_tenant_due';
  IF actual_definition IS DISTINCT FROM
    'CREATE INDEX idx_task_tenant_due ON public.task USING btree (tenant_id, due_date) WHERE (deleted_at IS NULL)'
  THEN
    RAISE EXCEPTION 'v1 verify: idx_task_tenant_due differs';
  END IF;
END
$v1_verify_existing_object_effects$;

-- Exact additive relations and columns from BRD3/AU/Agent storage.
DO $v1_verify_additive_effects$
DECLARE
  relation_name TEXT;
  owner_name TEXT;
  missing_column TEXT;
BEGIN
  FOREACH relation_name IN ARRAY ARRAY[
    'entity_type_definition',
    'custom_entity_record',
    'atomic_unit_representation_binding',
    'agent_session_wait',
    'agent_subprocess_dispatch',
    'agent_subprocess_result'
  ] LOOP
    IF pg_catalog.to_regclass('public.' || relation_name) IS NULL THEN
      RAISE EXCEPTION 'v1 verify: public.% is missing', relation_name;
    END IF;
  END LOOP;

  SELECT pg_catalog.string_agg(expected.table_name || '.' || expected.column_name, ', '
    ORDER BY expected.table_name, expected.column_name)
  INTO missing_column
  FROM (VALUES
    ('object_ref', 'entity_type_definition_id', 'uuid', FALSE),
    ('rag_chunk', 'owner_kind', 'text', TRUE),
    ('rag_chunk', 'owner_atomic_unit_id', 'uuid', FALSE),
    ('rag_chunk', 'owner_head_key', 'text', FALSE),
    ('rag_chunk', 'owner_head_version', 'integer', FALSE),
    ('rag_chunk', 'owner_virtual_provider_id', 'text', FALSE),
    ('rag_chunk', 'owner_virtual_provider_version', 'text', FALSE),
    ('rag_chunk', 'owner_subject_object_ref_id', 'uuid', FALSE),
    ('rag_chunk', 'owner_primary_scope_object_ref_id', 'uuid', FALSE),
    ('rag_chunk', 'owner_source_object_ref_id', 'uuid', FALSE),
    ('rag_chunk', 'owner_source_version', 'integer', FALSE),
    ('rag_chunk', 'owner_source_hash', 'text', FALSE),
    ('agent_session_step', 'attempt', 'integer', TRUE),
    ('agent_session_step', 'input_hash', 'text', FALSE),
    ('agent_session_step', 'status', 'text', TRUE),
    ('agent_session_step', 'checkpoint_json', 'jsonb', FALSE),
    ('agent_session_step', 'started_at', 'timestamp with time zone', FALSE),
    ('agent_session_step', 'completed_at', 'timestamp with time zone', FALSE),
    ('agent_session_step', 'core_engine_idempotency_key', 'text', FALSE),
    ('agent_session_run', 'lease_owner', 'text', FALSE),
    ('agent_session_run', 'lease_expires_at', 'timestamp with time zone', FALSE),
    ('agent_session_run', 'lease_generation', 'bigint', TRUE)
  ) AS expected(table_name, column_name, data_type, not_null)
  WHERE NOT EXISTS (
    SELECT 1
    FROM information_schema.columns AS column_record
    WHERE column_record.table_schema = 'public'
      AND column_record.table_name = expected.table_name
      AND column_record.column_name = expected.column_name
      AND column_record.data_type = expected.data_type
      AND (column_record.is_nullable = 'NO') = expected.not_null
  );
  IF missing_column IS NOT NULL THEN
    RAISE EXCEPTION 'v1 verify: additive columns differ: %', missing_column;
  END IF;

  FOREACH relation_name IN ARRAY ARRAY[
    'agent',
    'agent_session',
    'agent_session_run',
    'agent_session_step',
    'chat_turn',
    'email_qualification',
    'object_ref',
    'rag_chunk',
    'task',
    'tenant',
    'tool_broker_run',
    'workplanner_run',
    'entity_type_definition',
    'custom_entity_record',
    'atomic_unit_representation_binding',
    'agent_session_wait',
    'agent_subprocess_dispatch',
    'agent_subprocess_result'
  ] LOOP
    SELECT pg_catalog.pg_get_userbyid(relation_record.relowner)
    INTO owner_name
    FROM pg_catalog.pg_class AS relation_record
    WHERE relation_record.oid = pg_catalog.to_regclass('public.' || relation_name);
    IF owner_name IS DISTINCT FROM 'sara_migration_admin' THEN
      RAISE EXCEPTION 'v1 verify: public.% owner is %, expected sara_migration_admin',
        relation_name,
        owner_name;
    END IF;
  END LOOP;

  FOREACH relation_name IN ARRAY ARRAY[
    'entity_type_definition',
    'custom_entity_record',
    'atomic_unit_representation_binding',
    'agent_session_wait',
    'agent_subprocess_dispatch',
    'agent_subprocess_result'
  ] LOOP
    IF NOT (
      SELECT relation_record.relrowsecurity AND relation_record.relforcerowsecurity
      FROM pg_catalog.pg_class AS relation_record
      WHERE relation_record.oid = pg_catalog.to_regclass('public.' || relation_name)
    ) THEN
      RAISE EXCEPTION 'v1 verify: public.% lacks forced RLS', relation_name;
    END IF;
  END LOOP;
END
$v1_verify_additive_effects$;

-- Ruling-A logging hardening, including unchanged owner/ACL authority.
DO $v1_verify_logging$
DECLARE
  offender TEXT;
  creator_definition TEXT;
  creator_acl_count INTEGER;
BEGIN
  SELECT pg_catalog.string_agg(child_relation.relname, ', ' ORDER BY child_relation.relname)
  INTO offender
  FROM pg_catalog.pg_inherits AS inheritance
  JOIN pg_catalog.pg_class AS parent_relation ON parent_relation.oid = inheritance.inhparent
  JOIN pg_catalog.pg_namespace AS parent_namespace ON parent_namespace.oid = parent_relation.relnamespace
  JOIN pg_catalog.pg_class AS child_relation ON child_relation.oid = inheritance.inhrelid
  JOIN pg_catalog.pg_namespace AS child_namespace ON child_namespace.oid = child_relation.relnamespace
  WHERE parent_namespace.nspname = 'public'
    AND child_namespace.nspname = 'public'
    AND parent_relation.relname IN (
      'audit_activity', 'audit_revisions', 'interaction_debug', 'interaction_event'
    )
    AND child_relation.relkind = 'r'
    AND child_relation.relname ~
      ('^' || parent_relation.relname || '_y[0-9]{4}m(0[1-9]|1[0-2])$')
    AND (
      child_relation.relowner <> parent_relation.relowner
      OR child_relation.relacl IS DISTINCT FROM parent_relation.relacl
      OR NOT child_relation.relrowsecurity
      OR NOT child_relation.relforcerowsecurity
      OR NOT EXISTS (
        SELECT 1
        FROM pg_catalog.pg_policy AS policy_record
        WHERE policy_record.polrelid = child_relation.oid
          AND policy_record.polname = 'sara_app_tenant_isolation'
          AND policy_record.polcmd = '*'
          AND policy_record.polpermissive
          AND policy_record.polroles = ARRAY[
            (SELECT role_record.oid FROM pg_catalog.pg_roles AS role_record
             WHERE role_record.rolname = 'sara_app')
          ]::OID[]
          AND pg_catalog.pg_get_expr(policy_record.polqual, policy_record.polrelid, TRUE)
            = 'app_can_access_tenant(tenant_id)'
          AND pg_catalog.pg_get_expr(policy_record.polwithcheck, policy_record.polrelid, TRUE)
            = 'app_can_access_tenant(tenant_id)'
      )
    );
  IF offender IS NOT NULL THEN
    RAISE EXCEPTION 'v1 verify: logging child authority/security differs: %', offender;
  END IF;

  SELECT pg_catalog.pg_get_functiondef(routine_record.oid)
  INTO creator_definition
  FROM pg_catalog.pg_proc AS routine_record
  JOIN pg_catalog.pg_roles AS owner_role ON owner_role.oid = routine_record.proowner
  WHERE routine_record.oid = 'public.create_monthly_partition(text,date)'::regprocedure
    AND owner_role.rolname = 'postgres'
    AND routine_record.prosecdef
    AND routine_record.proconfig = ARRAY['search_path=public']::TEXT[];
  IF creator_definition IS NULL
    OR position('IF target_table = ''interaction_event'' THEN' IN creator_definition) > 0
    OR position('ENABLE ROW LEVEL SECURITY' IN creator_definition) = 0
    OR position('FORCE ROW LEVEL SECURITY' IN creator_definition) = 0
    OR position('sara_app_tenant_isolation' IN creator_definition) = 0
  THEN
    RAISE EXCEPTION 'v1 verify: create_monthly_partition differs from ruling A';
  END IF;

  SELECT count(*)
  INTO creator_acl_count
  FROM pg_catalog.pg_proc AS routine_record
  CROSS JOIN LATERAL pg_catalog.aclexplode(
    COALESCE(routine_record.proacl, pg_catalog.acldefault('f', routine_record.proowner))
  ) AS privilege
  JOIN pg_catalog.pg_roles AS grantee_role ON grantee_role.oid = privilege.grantee
  JOIN pg_catalog.pg_roles AS grantor_role ON grantor_role.oid = privilege.grantor
  WHERE routine_record.oid = 'public.create_monthly_partition(text,date)'::regprocedure
    AND grantee_role.rolname IN (
      'postgres', 'anon', 'authenticated', 'service_role', 'sara_app'
    )
    AND privilege.privilege_type = 'EXECUTE'
    AND NOT privilege.is_grantable
    AND grantor_role.rolname = 'postgres';
  IF creator_acl_count <> 5 OR (
    SELECT count(*)
    FROM pg_catalog.pg_proc AS routine_record
    CROSS JOIN LATERAL pg_catalog.aclexplode(
      COALESCE(routine_record.proacl, pg_catalog.acldefault('f', routine_record.proowner))
    ) AS privilege
    WHERE routine_record.oid = 'public.create_monthly_partition(text,date)'::regprocedure
  ) <> 5 THEN
    RAISE EXCEPTION 'v1 verify: create_monthly_partition ACL changed unexpectedly';
  END IF;
END
$v1_verify_logging$;

-- Exact Boards owner, direct ACL, grantor/grant-option, function, and policy
-- contract. PUBLIC is OID 0 and is checked explicitly rather than cast to a
-- role name.
DO $v1_verify_boards$
DECLARE
  table_target TEXT;
  function_target TEXT;
  actual_count INTEGER;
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
  FOREACH table_target IN ARRAY board_tables LOOP
    IF NOT EXISTS (
      SELECT 1
      FROM pg_catalog.pg_class AS relation_record
      JOIN pg_catalog.pg_roles AS owner_role ON owner_role.oid = relation_record.relowner
      WHERE relation_record.oid = pg_catalog.to_regclass('public.' || table_target)
        AND relation_record.relkind = 'r'
        AND owner_role.rolname = 'supabase_admin'
        AND relation_record.relrowsecurity
        AND relation_record.relforcerowsecurity
    ) THEN
      RAISE EXCEPTION 'v1 verify: board table public.% owner/RLS differs', table_target;
    END IF;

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
        OR privilege.is_grantable
        OR grantor_role.rolname <> 'supabase_admin'
        OR (grantee_role.rolname IN ('supabase_admin', 'postgres')
          AND privilege.privilege_type NOT IN (
            'SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER', 'MAINTAIN'
          ))
        OR (grantee_role.rolname = 'sara_app'
          AND privilege.privilege_type NOT IN ('SELECT', 'INSERT', 'UPDATE', 'DELETE'))
        OR grantee_role.rolname NOT IN ('supabase_admin', 'postgres', 'sara_app')
      );
    IF actual_count <> 0 THEN
      RAISE EXCEPTION 'v1 verify: board table public.% has an unexpected ACL entry', table_target;
    END IF;

    SELECT count(*)
    INTO actual_count
    FROM pg_catalog.pg_class AS relation_record
    CROSS JOIN LATERAL pg_catalog.aclexplode(
      COALESCE(relation_record.relacl, pg_catalog.acldefault('r', relation_record.relowner))
    ) AS privilege
    WHERE relation_record.oid = pg_catalog.to_regclass('public.' || table_target);
    IF actual_count <> 20 THEN
      RAISE EXCEPTION 'v1 verify: board table public.% has % ACL entries, expected 20',
        table_target,
        actual_count;
    END IF;

    SELECT count(*)
    INTO actual_count
    FROM pg_catalog.pg_policy AS policy_record
    WHERE policy_record.polrelid = pg_catalog.to_regclass('public.' || table_target)
      AND policy_record.polname = 'sara_app_tenant_isolation'
      AND policy_record.polcmd = '*'
      AND policy_record.polpermissive
      AND policy_record.polroles = ARRAY[
        (SELECT role_record.oid FROM pg_catalog.pg_roles AS role_record
         WHERE role_record.rolname = 'sara_app')
      ]::OID[]
      AND pg_catalog.pg_get_expr(policy_record.polqual, policy_record.polrelid, TRUE)
        = 'app_can_access_tenant(tenant_id)'
      AND pg_catalog.pg_get_expr(policy_record.polwithcheck, policy_record.polrelid, TRUE)
        = 'app_can_access_tenant(tenant_id)';
    IF actual_count <> 1 OR (
      SELECT count(*) FROM pg_catalog.pg_policy AS policy_record
      WHERE policy_record.polrelid = pg_catalog.to_regclass('public.' || table_target)
    ) <> 1 THEN
      RAISE EXCEPTION 'v1 verify: board table public.% policy set differs', table_target;
    END IF;
  END LOOP;

  FOREACH function_target IN ARRAY board_functions LOOP
    IF NOT EXISTS (
      SELECT 1
      FROM pg_catalog.pg_proc AS routine_record
      JOIN pg_catalog.pg_roles AS owner_role ON owner_role.oid = routine_record.proowner
      WHERE routine_record.oid = pg_catalog.to_regprocedure(function_target)
        AND owner_role.rolname = 'supabase_admin'
        AND NOT routine_record.prosecdef
    ) THEN
      RAISE EXCEPTION 'v1 verify: board function % owner/security differs', function_target;
    END IF;

    SELECT count(*)
    INTO actual_count
    FROM pg_catalog.pg_proc AS routine_record
    CROSS JOIN LATERAL pg_catalog.aclexplode(
      COALESCE(routine_record.proacl, pg_catalog.acldefault('f', routine_record.proowner))
    ) AS privilege
    LEFT JOIN pg_catalog.pg_roles AS grantee_role ON grantee_role.oid = privilege.grantee
    LEFT JOIN pg_catalog.pg_roles AS grantor_role ON grantor_role.oid = privilege.grantor
    WHERE routine_record.oid = pg_catalog.to_regprocedure(function_target)
      AND (
        privilege.grantee = 0
        OR grantee_role.rolname NOT IN ('supabase_admin', 'postgres', 'sara_app')
        OR privilege.privilege_type <> 'EXECUTE'
        OR privilege.is_grantable
        OR grantor_role.rolname <> 'supabase_admin'
      );
    IF actual_count <> 0 THEN
      RAISE EXCEPTION 'v1 verify: board function % has an unexpected ACL entry', function_target;
    END IF;

    SELECT count(*)
    INTO actual_count
    FROM pg_catalog.pg_proc AS routine_record
    CROSS JOIN LATERAL pg_catalog.aclexplode(
      COALESCE(routine_record.proacl, pg_catalog.acldefault('f', routine_record.proowner))
    ) AS privilege
    WHERE routine_record.oid = pg_catalog.to_regprocedure(function_target);
    IF actual_count <> 3 THEN
      RAISE EXCEPTION 'v1 verify: board function % ACL differs', function_target;
    END IF;
  END LOOP;
END
$v1_verify_boards$;

-- The adopted database must expose neither physical page inspection nor
-- direct relation access to browser/runtime roles. Exact internal grants and
-- the measured policy set remain intact; tenant-bearing tables are forced
-- through RLS even when the current caller owns the relation.
DO $v1_verify_runtime_boundary$
DECLARE
  actual_count INTEGER;
  offender TEXT;
BEGIN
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
      'v1 verify: pageinspect placement/owner differs from the reviewed contract';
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
  JOIN pg_catalog.pg_roles AS owner_role
    ON owner_role.oid = routine_record.proowner
  WHERE extension_record.extname = 'pageinspect'
    AND (
      owner_role.rolname <> 'supabase_admin'
      OR pg_catalog.has_function_privilege('anon', routine_record.oid, 'EXECUTE')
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
    WHERE extension_record.extname = 'pageinspect'
  ) <> 31 THEN
    RAISE EXCEPTION
      'v1 verify: pageinspect routine count, owner, or effective EXECUTE differs';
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
    RAISE EXCEPTION 'v1 verify: pageinspect direct ACL differs';
  END IF;

  WITH expected_relation(relation_name, relation_kind, owner_name, force_rls) AS (
    VALUES
      ('atomic_unit_memory_promotion_link', 'r'::"char", 'supabase_admin', TRUE),
      ('brd_apply_20260907_audit', 'r'::"char", 'supabase_admin', TRUE),
      ('contact', 'v'::"char", 'postgres', FALSE),
      ('contact_email_import_candidate', 'r'::"char", 'postgres', TRUE),
      ('evidence_research_event', 'r'::"char", 'postgres', TRUE),
      ('evidence_research_run', 'r'::"char", 'sara_migration_admin', TRUE),
      ('runtime_instance_heartbeat', 'r'::"char", 'postgres', FALSE)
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
    OR owner_role.rolname IS DISTINCT FROM expected_relation.owner_name
    OR (expected_relation.force_rls AND (
      NOT relation_record.relrowsecurity OR NOT relation_record.relforcerowsecurity
    ));
  IF offender IS NOT NULL THEN
    RAISE EXCEPTION
      'v1 verify: Core-only relation owner/kind/RLS differs: %',
      offender;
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
    RAISE EXCEPTION 'v1 verify: browser relation access remains: %', offender;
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
    RAISE EXCEPTION 'v1 verify: Core-only relation ACL differs: %', offender;
  END IF;

  WITH expected_policy(relation_name, policy_name, role_name, command) AS (
    VALUES
      ('atomic_unit_memory_promotion_link',
       'atomic_unit_memory_promotion_tenant_policy', 'PUBLIC', '*'),
      ('contact_email_import_candidate', 'sara_app_tenant_isolation', 'sara_app', '*'),
      ('evidence_research_event', 'evidence_research_event_run_read', 'authenticated', 'r'),
      ('evidence_research_event', 'sara_app_tenant_isolation', 'sara_app', '*'),
      ('evidence_research_run', 'evidence_research_run_thread_read', 'authenticated', 'r'),
      ('evidence_research_run', 'sara_app_tenant_isolation', 'sara_app', '*'),
      ('runtime_instance_heartbeat',
       'sara_app_runtime_instance_heartbeat_access', 'sara_app', '*')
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
        'atomic_unit_memory_promotion_link', 'brd_apply_20260907_audit',
        'contact_email_import_candidate', 'evidence_research_event',
        'evidence_research_run', 'runtime_instance_heartbeat'
      )
  )
  SELECT pg_catalog.string_agg(
    COALESCE(expected_policy.relation_name, actual_policy.relation_name) || ':' ||
      COALESCE(expected_policy.policy_name, actual_policy.policy_name),
    ', ' ORDER BY COALESCE(expected_policy.relation_name, actual_policy.relation_name),
      COALESCE(expected_policy.policy_name, actual_policy.policy_name)
  )
  INTO offender
  FROM expected_policy
  FULL JOIN actual_policy USING (relation_name, policy_name, role_name, command)
  WHERE expected_policy.policy_name IS NULL
    OR actual_policy.policy_name IS NULL
    OR actual_policy.permissive IS DISTINCT FROM TRUE;
  IF offender IS NOT NULL THEN
    RAISE EXCEPTION 'v1 verify: Core-only relation policy set differs: %', offender;
  END IF;
END
$v1_verify_runtime_boundary$;

-- No failed validation may be hidden by the transaction, and every new
-- tenant-bearing relation must carry a policy.
DO $v1_verify_structural$
DECLARE
  offender TEXT;
  relation_name TEXT;
BEGIN
  SELECT pg_catalog.string_agg(relation_record.relname || '.' || constraint_record.conname,
    ', ' ORDER BY relation_record.relname, constraint_record.conname)
  INTO offender
  FROM pg_catalog.pg_constraint AS constraint_record
  JOIN pg_catalog.pg_class AS relation_record ON relation_record.oid = constraint_record.conrelid
  JOIN pg_catalog.pg_namespace AS relation_namespace
    ON relation_namespace.oid = relation_record.relnamespace
  WHERE relation_namespace.nspname = 'public'
    AND NOT constraint_record.convalidated
    AND relation_record.relname IN (
      'entity_type_definition', 'custom_entity_record',
      'atomic_unit_representation_binding', 'agent_session_wait',
      'agent_subprocess_dispatch', 'agent_subprocess_result',
      'agent_session_step', 'agent_session_run', 'rag_chunk', 'object_ref'
    );
  IF offender IS NOT NULL THEN
    RAISE EXCEPTION 'v1 verify: unvalidated constraints remain: %', offender;
  END IF;

  FOREACH relation_name IN ARRAY ARRAY[
    'entity_type_definition',
    'custom_entity_record',
    'agent_session_wait',
    'agent_subprocess_dispatch',
    'agent_subprocess_result'
  ] LOOP
    IF NOT EXISTS (
      SELECT 1 FROM pg_catalog.pg_policy AS policy_record
      WHERE policy_record.polrelid = pg_catalog.to_regclass('public.' || relation_name)
    ) THEN
      RAISE EXCEPTION 'v1 verify: public.% has no RLS policy', relation_name;
    END IF;
  END LOOP;
END
$v1_verify_structural$;

-- Data-dependent effects: exact backfill shape, complete tenant seed, and no
-- premature writes into the explicitly inactive AU/Agent storage.
DO $v1_verify_data$
DECLARE
  inactive_relation TEXT;
  row_total BIGINT;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM public.tenant) THEN
    RAISE EXCEPTION 'v1 verify: tenant table is empty after cutover';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.object_ref) THEN
    RAISE EXCEPTION 'v1 verify: object_ref table is empty after cutover';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM public.agent_session_step
    WHERE status <> 'completed'
      OR completed_at IS DISTINCT FROM created_at
      OR started_at IS DISTINCT FROM
        created_at - pg_catalog.make_interval(secs => latency_ms / 1000.0)
  ) THEN
    RAISE EXCEPTION 'v1 verify: agent_session_step backfill differs from the reviewed rule';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM public.rag_chunk
    WHERE owner_kind <> 'source'
      OR owner_atomic_unit_id IS NOT NULL
      OR owner_head_key IS NOT NULL
      OR owner_head_version IS NOT NULL
      OR owner_virtual_provider_id IS NOT NULL
      OR owner_virtual_provider_version IS NOT NULL
      OR owner_subject_object_ref_id IS NOT NULL
      OR owner_primary_scope_object_ref_id IS NOT NULL
      OR owner_source_object_ref_id IS NOT NULL
      OR owner_source_version IS NOT NULL
      OR owner_source_hash IS NOT NULL
  ) THEN
    RAISE EXCEPTION 'v1 verify: pre-existing rag_chunk rows were not preserved as source-owned';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM public.tenant AS tenant_record
    CROSS JOIN (VALUES
      ('task', 'task'),
      ('note', 'notes'),
      ('company', 'company'),
      ('initiative', 'initiative'),
      ('initiative_goal', 'initiative_goal'),
      ('initiative_deliverable', 'initiative_deliverable'),
      ('ai_proposal', 'ai_proposal'),
      ('calendar_event', 'calendar_event'),
      ('email_message', 'email_message'),
      ('email_thread', 'email_thread'),
      ('asset', 'assets')
    ) AS native_type(type_key, backing_table)
    WHERE pg_catalog.to_regclass('public.' || native_type.backing_table) IS NOT NULL
      AND NOT EXISTS (
        SELECT 1
        FROM public.entity_type_definition AS definition
        WHERE definition.tenant_id = tenant_record.id
          AND definition.key = native_type.type_key
          AND definition.entity_kind = 'system'
          AND definition.backing_type = 'native_table'
          AND definition.backing_table = native_type.backing_table
          AND definition.schema_version = 1
          AND definition.status = 'active'
      )
  ) THEN
    RAISE EXCEPTION 'v1 verify: native entity-type seed is incomplete for at least one tenant';
  END IF;

  FOREACH inactive_relation IN ARRAY ARRAY[
    'custom_entity_record',
    'atomic_unit_representation_binding',
    'agent_session_wait',
    'agent_subprocess_dispatch',
    'agent_subprocess_result'
  ] LOOP
    EXECUTE pg_catalog.format('SELECT count(*) FROM public.%I', inactive_relation)
      INTO row_total;
    IF row_total <> 0 THEN
      RAISE EXCEPTION
        'v1 verify: inactive relation public.% contains % unexpected rows',
        inactive_relation,
        row_total;
    END IF;
  END LOOP;
END
$v1_verify_data$;

COMMIT;
