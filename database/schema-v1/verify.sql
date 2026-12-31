-- Canonical Schema V1 structural and authority verification.
--
-- This verifier is deliberately data-independent. It runs after a data-free
-- Fresh install and after every later Flyway migration. Upgrade-only data
-- preservation and backfill checks remain in the separate cutover verifier.

\set ON_ERROR_STOP on

BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY NOT DEFERRABLE;
SET LOCAL search_path = pg_catalog, public;
SET LOCAL statement_timeout = '15min';
SET LOCAL lock_timeout = '2s';
SET LOCAL timezone = 'UTC';
SET LOCAL row_security = on;

DO $sara_schema_v1_platform_contract$
DECLARE
  missing_items TEXT;
BEGIN
  SELECT pg_catalog.string_agg(required_schema, ', ' ORDER BY required_schema)
  INTO missing_items
  FROM pg_catalog.unnest(ARRAY['auth', 'extensions', 'public', 'storage'])
    AS required(required_schema)
  WHERE pg_catalog.to_regnamespace(required_schema) IS NULL;

  IF missing_items IS NOT NULL THEN
    RAISE EXCEPTION 'Schema V1 required schemas are missing: %', missing_items;
  END IF;

  SELECT pg_catalog.string_agg(
    expected.schema_name || '.' || expected.relation_name,
    ', ' ORDER BY expected.schema_name, expected.relation_name
  )
  INTO missing_items
  FROM (VALUES
    ('auth', 'identities'),
    ('auth', 'users'),
    ('storage', 'buckets'),
    ('storage', 'objects')
  ) AS expected(schema_name, relation_name)
  WHERE NOT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_class AS relation_record
    JOIN pg_catalog.pg_namespace AS relation_namespace
      ON relation_namespace.oid = relation_record.relnamespace
    WHERE relation_namespace.nspname = expected.schema_name
      AND relation_record.relname = expected.relation_name
      AND relation_record.relkind IN ('r', 'p')
  );

  IF missing_items IS NOT NULL THEN
    RAISE EXCEPTION 'Schema V1 platform relations are missing: %', missing_items;
  END IF;

  SELECT pg_catalog.string_agg(
    'auth.' || expected.function_name || '()',
    ', ' ORDER BY expected.function_name
  )
  INTO missing_items
  FROM (VALUES ('jwt'), ('role'), ('uid')) AS expected(function_name)
  WHERE NOT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_proc AS routine_record
    JOIN pg_catalog.pg_namespace AS routine_namespace
      ON routine_namespace.oid = routine_record.pronamespace
    WHERE routine_namespace.nspname = 'auth'
      AND routine_record.proname = expected.function_name
      AND routine_record.pronargs = 0
  );

  IF missing_items IS NOT NULL THEN
    RAISE EXCEPTION 'Schema V1 platform auth helpers are missing: %', missing_items;
  END IF;

  SELECT pg_catalog.string_agg(
    expected.extension_name || '@' || expected.schema_name,
    ', ' ORDER BY expected.extension_name
  )
  INTO missing_items
  FROM (VALUES
    ('btree_gist', 'extensions'),
    ('pageinspect', 'public'),
    ('pgcrypto', 'extensions'),
    ('unaccent', 'public'),
    ('uuid-ossp', 'extensions'),
    ('vector', 'public')
  ) AS expected(extension_name, schema_name)
  WHERE NOT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_extension AS installed_extension
    JOIN pg_catalog.pg_namespace AS install_schema
      ON install_schema.oid = installed_extension.extnamespace
    WHERE installed_extension.extname = expected.extension_name
      AND install_schema.nspname = expected.schema_name
  );

  IF missing_items IS NOT NULL THEN
    RAISE EXCEPTION 'Schema V1 extensions are missing or misplaced: %', missing_items;
  END IF;
END
$sara_schema_v1_platform_contract$;

DO $sara_schema_v1_role_contract$
DECLARE
  runtime_role TEXT;
  governed_role TEXT;
  capability TEXT;
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_roles
    WHERE rolname = 'sara_migration_admin'
      AND NOT rolcanlogin AND NOT rolsuper AND NOT rolbypassrls
      AND NOT rolcreatedb AND NOT rolcreaterole AND NOT rolinherit
      AND NOT rolreplication
  ) THEN
    RAISE EXCEPTION 'Schema V1 migration administrator role differs';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_roles
    WHERE rolname = 'sara_rls_definer'
      AND NOT rolcanlogin AND NOT rolsuper AND rolbypassrls
      AND NOT rolcreatedb AND NOT rolcreaterole AND NOT rolinherit
      AND NOT rolreplication
  ) THEN
    RAISE EXCEPTION 'Schema V1 RLS definer role differs';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_roles
    WHERE rolname = 'sara_migration_executor'
      AND rolcanlogin AND NOT rolsuper AND NOT rolbypassrls
      AND NOT rolcreatedb AND NOT rolcreaterole AND NOT rolinherit
      AND NOT rolreplication
  ) THEN
    RAISE EXCEPTION 'Schema V1 migration executor role differs';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_roles
    WHERE rolname = 'sara_app'
      AND rolcanlogin AND NOT rolsuper AND NOT rolbypassrls
      AND NOT rolcreatedb AND NOT rolcreaterole AND NOT rolinherit
      AND NOT rolreplication
  ) THEN
    RAISE EXCEPTION 'Schema V1 application runtime role differs';
  END IF;

  FOREACH governed_role IN ARRAY ARRAY[
    'sara_migration_admin',
    'sara_rls_definer'
  ] LOOP
    IF NOT pg_catalog.pg_has_role(
      'sara_migration_executor', governed_role, 'MEMBER'
    ) OR NOT pg_catalog.pg_has_role(
      'sara_migration_executor', governed_role, 'SET'
    ) OR pg_catalog.pg_has_role(
      'sara_migration_executor', governed_role, 'USAGE'
    ) OR pg_catalog.pg_has_role(
      'sara_migration_executor', governed_role, 'MEMBER WITH ADMIN OPTION'
    ) THEN
      RAISE EXCEPTION
        'Schema V1 executor capability for % differs', governed_role;
    END IF;
  END LOOP;

  FOREACH runtime_role IN ARRAY ARRAY[
    'anon', 'authenticated', 'postgres', 'sara_app', 'service_role'
  ] LOOP
    IF NOT EXISTS (
      SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = runtime_role
    ) THEN
      RAISE EXCEPTION 'Schema V1 required role % is missing', runtime_role;
    END IF;

    FOREACH governed_role IN ARRAY ARRAY[
      'sara_migration_admin',
      'sara_migration_executor',
      'sara_rls_definer'
    ] LOOP
      FOREACH capability IN ARRAY ARRAY[
        'MEMBER', 'SET', 'USAGE', 'MEMBER WITH ADMIN OPTION'
      ] LOOP
        IF pg_catalog.pg_has_role(runtime_role, governed_role, capability) THEN
          RAISE EXCEPTION
            'Schema V1 runtime role % unexpectedly has % on %',
            runtime_role,
            capability,
            governed_role;
        END IF;
      END LOOP;
    END LOOP;
  END LOOP;

  IF EXISTS (
    SELECT 1
    FROM pg_catalog.pg_roles
    WHERE rolname IN (
      'sara_migration_admin', 'sara_migration_executor', 'sara_rls_definer'
    )
      AND rolconfig IS NOT NULL
  ) THEN
    RAISE EXCEPTION 'Schema V1 governed role has persistent startup settings';
  END IF;
END
$sara_schema_v1_role_contract$;

DO $sara_schema_v1_required_objects$
DECLARE
  missing_items TEXT;
  relation_name TEXT;
  owner_name TEXT;
BEGIN
  SELECT pg_catalog.string_agg(required_relation, ', ' ORDER BY required_relation)
  INTO missing_items
  FROM pg_catalog.unnest(ARRAY[
    'public.agent',
    'public.agent_session',
    'public.agent_session_run',
    'public.agent_session_step',
    'public.agent_session_wait',
    'public.agent_subprocess_dispatch',
    'public.agent_subprocess_result',
    'public.atomic_unit_representation_binding',
    'public.board_membership',
    'public.board_membership_origin',
    'public.board_scope',
    'public.board_view',
    'public.board_view_item_position',
    'public.custom_entity_record',
    'public.entity_type_definition',
    'public.object_ref',
    'public.rag_chunk',
    'public.tenant'
  ]) AS required(required_relation)
  WHERE pg_catalog.to_regclass(required_relation) IS NULL;

  IF missing_items IS NOT NULL THEN
    RAISE EXCEPTION 'Schema V1 relations are missing: %', missing_items;
  END IF;

  SELECT pg_catalog.string_agg(
    expected.table_name || '.' || expected.column_name,
    ', ' ORDER BY expected.table_name, expected.column_name
  )
  INTO missing_items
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
    FROM pg_catalog.pg_attribute AS column_record
    JOIN pg_catalog.pg_class AS relation_record
      ON relation_record.oid = column_record.attrelid
    JOIN pg_catalog.pg_namespace AS relation_namespace
      ON relation_namespace.oid = relation_record.relnamespace
    WHERE relation_namespace.nspname = 'public'
      AND relation_record.relname = expected.table_name
      AND column_record.attname = expected.column_name
      AND NOT column_record.attisdropped
      AND pg_catalog.format_type(
        column_record.atttypid, column_record.atttypmod
      ) = expected.data_type
      AND column_record.attnotnull = expected.not_null
  );

  IF missing_items IS NOT NULL THEN
    RAISE EXCEPTION 'Schema V1 additive columns differ: %', missing_items;
  END IF;

  FOREACH relation_name IN ARRAY ARRAY[
    'agent',
    'agent_session',
    'agent_session_run',
    'agent_session_step',
    'agent_session_wait',
    'agent_subprocess_dispatch',
    'agent_subprocess_result',
    'atomic_unit_representation_binding',
    'chat_turn',
    'custom_entity_record',
    'email_qualification',
    'entity_type_definition',
    'object_ref',
    'rag_chunk',
    'task',
    'tenant',
    'tool_broker_run',
    'workplanner_run'
  ] LOOP
    SELECT pg_catalog.pg_get_userbyid(relation_record.relowner)
    INTO owner_name
    FROM pg_catalog.pg_class AS relation_record
    WHERE relation_record.oid = pg_catalog.to_regclass('public.' || relation_name);

    IF owner_name IS DISTINCT FROM 'sara_migration_admin' THEN
      RAISE EXCEPTION
        'Schema V1 relation public.% owner is %, expected sara_migration_admin',
        relation_name,
        owner_name;
    END IF;
  END LOOP;

  FOREACH relation_name IN ARRAY ARRAY[
    'agent_session_wait',
    'agent_subprocess_dispatch',
    'agent_subprocess_result',
    'atomic_unit_representation_binding',
    'custom_entity_record',
    'entity_type_definition'
  ] LOOP
    IF NOT COALESCE((
      SELECT relation_record.relrowsecurity AND relation_record.relforcerowsecurity
      FROM pg_catalog.pg_class AS relation_record
      WHERE relation_record.oid = pg_catalog.to_regclass('public.' || relation_name)
    ), FALSE) THEN
      RAISE EXCEPTION 'Schema V1 relation public.% lacks forced RLS', relation_name;
    END IF;
  END LOOP;
END
$sara_schema_v1_required_objects$;

DO $sara_schema_v1_converged_effects$
DECLARE
  expected_ingress CONSTANT TEXT :=
    'CHECK (((ingress_environment IS NULL) OR (ingress_environment = ANY (ARRAY[''production''::text, ''dev''::text, ''demo''::text]))))';
  expected_worker CONSTANT TEXT :=
    'CHECK (((last_worker_environment IS NULL) OR (last_worker_environment = ANY (ARRAY[''production''::text, ''dev''::text, ''demo''::text]))))';
  target_table TEXT;
  constraint_name TEXT;
  expected_definition TEXT;
  actual_definition TEXT;
  heartbeat_source TEXT;
  qualification_options TEXT[];
BEGIN
  SELECT routine_record.prosrc
  INTO heartbeat_source
  FROM pg_catalog.pg_proc AS routine_record
  JOIN pg_catalog.pg_roles AS owner_role
    ON owner_role.oid = routine_record.proowner
  WHERE routine_record.oid =
      pg_catalog.to_regprocedure(
        'public.heartbeat_claim_enrich_lease(uuid,uuid,text,integer)'
      )
    AND owner_role.rolname = 'sara_migration_admin'
    AND routine_record.prokind = 'f'
    AND routine_record.prorettype = 'pg_catalog.jsonb'::pg_catalog.regtype
    AND NOT routine_record.proretset
    AND NOT routine_record.prosecdef
    AND routine_record.pronargs = 4
    AND routine_record.pronargdefaults = 1;

  IF heartbeat_source IS NULL
    OR position('enrich_next_retry_at <= v_now' IN heartbeat_source) = 0
    OR position('spam_state = ''done''' IN heartbeat_source) = 0
    OR position('not_eligible_or_already_claimed' IN heartbeat_source) = 0
  THEN
    RAISE EXCEPTION 'Schema V1 heartbeat failed-retry admission differs';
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
      RAISE EXCEPTION 'Schema V1 %.% differs', target_table, constraint_name;
    END IF;
  END LOOP;

  IF NOT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_constraint AS constraint_record
    WHERE constraint_record.conrelid =
        pg_catalog.to_regclass('public.agent_session_run')
      AND constraint_record.conname =
        'agent_session_run_tool_scope_snapshot_object'
      AND constraint_record.contype = 'c'
      AND constraint_record.convalidated
      AND NOT constraint_record.connoinherit
      AND pg_catalog.pg_get_constraintdef(constraint_record.oid, FALSE) =
        'CHECK ((jsonb_typeof(tool_scope_snapshot_json) = ''object''::text))'
  ) THEN
    RAISE EXCEPTION
      'Schema V1 agent_session_run tool-scope constraint differs';
  END IF;

  SELECT relation_record.reloptions
  INTO qualification_options
  FROM pg_catalog.pg_class AS relation_record
  WHERE relation_record.oid = pg_catalog.to_regclass('public.email_qualification');

  IF NOT COALESCE(
    qualification_options @> ARRAY[
      'autovacuum_vacuum_insert_threshold=2000',
      'autovacuum_vacuum_insert_scale_factor=0'
    ]::TEXT[],
    FALSE
  ) THEN
    RAISE EXCEPTION 'Schema V1 email_qualification reloptions differ';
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
    RAISE EXCEPTION 'Schema V1 idx_task_tenant_due differs';
  END IF;
END
$sara_schema_v1_converged_effects$;

DO $sara_schema_v1_rls_contract$
DECLARE
  relation_name TEXT;
  offender TEXT;
BEGIN
  SELECT pg_catalog.string_agg(
    relation_record.relname || '.' || constraint_record.conname,
    ', ' ORDER BY relation_record.relname, constraint_record.conname
  )
  INTO offender
  FROM pg_catalog.pg_constraint AS constraint_record
  JOIN pg_catalog.pg_class AS relation_record
    ON relation_record.oid = constraint_record.conrelid
  JOIN pg_catalog.pg_namespace AS relation_namespace
    ON relation_namespace.oid = relation_record.relnamespace
  WHERE relation_namespace.nspname = 'public'
    AND NOT constraint_record.convalidated
    AND relation_record.relname IN (
      'agent_session_run',
      'agent_session_step',
      'agent_session_wait',
      'agent_subprocess_dispatch',
      'agent_subprocess_result',
      'atomic_unit_representation_binding',
      'custom_entity_record',
      'entity_type_definition',
      'object_ref',
      'rag_chunk'
    );

  IF offender IS NOT NULL THEN
    RAISE EXCEPTION 'Schema V1 unvalidated constraints remain: %', offender;
  END IF;

  FOREACH relation_name IN ARRAY ARRAY[
    'agent_session_wait',
    'agent_subprocess_dispatch',
    'agent_subprocess_result',
    'custom_entity_record',
    'entity_type_definition'
  ] LOOP
    IF NOT EXISTS (
      SELECT 1
      FROM pg_catalog.pg_policy AS policy_record
      WHERE policy_record.polrelid =
        pg_catalog.to_regclass('public.' || relation_name)
    ) THEN
      RAISE EXCEPTION 'Schema V1 public.% has no RLS policy', relation_name;
    END IF;
  END LOOP;
END
$sara_schema_v1_rls_contract$;

DO $sara_schema_v1_boards_contract$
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
        policy_record.polqual, policy_record.polrelid, TRUE
      ) = 'app_can_access_tenant(tenant_id)'
      AND pg_catalog.pg_get_expr(
        policy_record.polwithcheck, policy_record.polrelid, TRUE
      ) = 'app_can_access_tenant(tenant_id)';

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

-- Exact runtime boundary converged during the final Schema V1 cutover. Physical
-- page inspection remains available only to the reviewed internal roles. The
-- seven measured relation boundaries deny browser roles directly while
-- preserving the exact Core/service ACL and policy contracts.
DO $sara_schema_v1_runtime_boundary$
DECLARE
  offender TEXT;
BEGIN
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
      ('contact_email_import_candidate', 'r'::"char", 'postgres', TRUE, TRUE),
      ('evidence_research_event', 'r'::"char", 'postgres', TRUE, TRUE),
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

  WITH expected_policy(relation_name, policy_name, role_name, command) AS (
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
    OR actual_policy.permissive IS DISTINCT FROM TRUE;

  IF offender IS NOT NULL THEN
    RAISE EXCEPTION 'Schema V1 Core-only relation policy set differs: %', offender;
  END IF;
END
$sara_schema_v1_runtime_boundary$;

COMMIT;
