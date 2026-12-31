-- SARA fresh-isolated baseline: security bootstrap.
--
-- Evidence:
-- - DBB-CF-08 in docs/database-baseline/coordinator-contract-freeze-2026-07-23.md
-- - docs/database-baseline/lane-b-platform-security.md
--
-- This component is intentionally deny-first. It is valid only after the exact application-schema
-- component and before reference seeds and the migration ledger. It does not contain a runtime
-- password, mutate Supabase-owned auth/storage objects, or grant pageinspect/admin execution.

DO $security_roles$
DECLARE
  privileged_role text;
BEGIN
  IF to_regnamespace('public') IS NULL THEN
    RAISE EXCEPTION
      'SARA security bootstrap refused: application schema component has not created public'
      USING ERRCODE = '3F000';
  END IF;

  IF to_regclass('public.tenant') IS NULL
    OR to_regprocedure('public.app_current_tenant_id()') IS NULL
  THEN
    RAISE EXCEPTION
      'SARA security bootstrap refused: required application-schema objects are missing'
      USING ERRCODE = '42P01';
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_roles role_record
    WHERE role_record.rolname = current_user
      AND (role_record.rolsuper OR role_record.rolcreaterole)
  ) THEN
    RAISE EXCEPTION
      'SARA security bootstrap refused: executor % cannot control roles',
      current_user
      USING ERRCODE = '42501';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'sara_migration_admin'
  ) THEN
    CREATE ROLE sara_migration_admin
      NOLOGIN
      NOSUPERUSER
      NOBYPASSRLS
      NOCREATEDB
      NOCREATEROLE
      NOINHERIT
      NOREPLICATION;
  ELSE
    ALTER ROLE sara_migration_admin
      NOLOGIN
      NOSUPERUSER
      NOBYPASSRLS
      NOCREATEDB
      NOCREATEROLE
      NOINHERIT
      NOREPLICATION;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'sara_app'
  ) THEN
    CREATE ROLE sara_app
      LOGIN
      NOSUPERUSER
      NOBYPASSRLS
      NOCREATEDB
      NOCREATEROLE
      NOINHERIT
      NOREPLICATION;
  ELSE
    ALTER ROLE sara_app
      LOGIN
      NOSUPERUSER
      NOBYPASSRLS
      NOCREATEDB
      NOCREATEROLE
      NOINHERIT
      NOREPLICATION;
  END IF;

  -- The password/rotation contract is external. This component deliberately preserves any
  -- externally managed verifier instead of embedding or replacing one.
  EXECUTE format(
    'GRANT sara_migration_admin TO %I WITH ADMIN OPTION',
    current_user
  );

  FOREACH privileged_role IN ARRAY ARRAY[
    'postgres',
    'service_role',
    'supabase_admin',
    'supabase_auth_admin'
  ]
  LOOP
    IF EXISTS (
      WITH RECURSIVE memberships(member, granted_role) AS (
        SELECT membership.member, membership.roleid
        FROM pg_catalog.pg_auth_members membership
        UNION ALL
        SELECT memberships.member, membership.roleid
        FROM memberships
        JOIN pg_catalog.pg_auth_members membership
          ON membership.member = memberships.granted_role
      )
      SELECT 1
      FROM memberships
      JOIN pg_catalog.pg_roles member_role ON member_role.oid = memberships.member
      JOIN pg_catalog.pg_roles granted_role ON granted_role.oid = memberships.granted_role
      WHERE member_role.rolname = 'sara_app'
        AND granted_role.rolname = privileged_role
    ) THEN
      RAISE EXCEPTION
        'SARA security bootstrap refused: sara_app reaches privileged role %',
        privileged_role
        USING ERRCODE = '42501';
    END IF;
  END LOOP;

  EXECUTE format(
    'GRANT CONNECT ON DATABASE %I TO sara_app',
    current_database()
  );
END
$security_roles$;

-- The public schema and every non-extension SARA object are owned by the controlled NOLOGIN role.
ALTER SCHEMA public OWNER TO sara_migration_admin;

DO $security_ownership$
DECLARE
  object_record record;
BEGIN
  FOR object_record IN
    SELECT class_record.oid, class_record.relkind, class_record.relname
    FROM pg_catalog.pg_class class_record
    JOIN pg_catalog.pg_namespace namespace_record
      ON namespace_record.oid = class_record.relnamespace
    WHERE namespace_record.nspname = 'public'
      AND class_record.relkind IN ('m', 'p', 'r', 'S', 'v')
      AND NOT EXISTS (
        SELECT 1
        FROM pg_catalog.pg_depend dependency
        WHERE dependency.classid = 'pg_catalog.pg_class'::regclass
          AND dependency.objid = class_record.oid
          AND dependency.refclassid = 'pg_catalog.pg_extension'::regclass
          AND dependency.deptype = 'e'
      )
      AND (
        class_record.relkind <> 'S'
        OR NOT EXISTS (
          SELECT 1
          FROM pg_catalog.pg_depend ownership_dependency
          WHERE ownership_dependency.classid = 'pg_catalog.pg_class'::regclass
            AND ownership_dependency.objid = class_record.oid
            AND ownership_dependency.refclassid = 'pg_catalog.pg_class'::regclass
            AND ownership_dependency.deptype IN ('a', 'i')
        )
      )
    ORDER BY class_record.relkind, class_record.relname
  LOOP
    EXECUTE CASE object_record.relkind
      WHEN 'S' THEN format(
        'ALTER SEQUENCE public.%I OWNER TO sara_migration_admin',
        object_record.relname
      )
      WHEN 'v' THEN format(
        'ALTER VIEW public.%I OWNER TO sara_migration_admin',
        object_record.relname
      )
      WHEN 'm' THEN format(
        'ALTER MATERIALIZED VIEW public.%I OWNER TO sara_migration_admin',
        object_record.relname
      )
      ELSE format(
        'ALTER TABLE public.%I OWNER TO sara_migration_admin',
        object_record.relname
      )
    END;
  END LOOP;

  FOR object_record IN
    SELECT procedure_record.oid
    FROM pg_catalog.pg_proc procedure_record
    JOIN pg_catalog.pg_namespace namespace_record
      ON namespace_record.oid = procedure_record.pronamespace
    WHERE namespace_record.nspname = 'public'
      AND NOT EXISTS (
        SELECT 1
        FROM pg_catalog.pg_depend dependency
        WHERE dependency.classid = 'pg_catalog.pg_proc'::regclass
          AND dependency.objid = procedure_record.oid
          AND dependency.refclassid = 'pg_catalog.pg_extension'::regclass
          AND dependency.deptype = 'e'
      )
    ORDER BY procedure_record.oid::regprocedure::text
  LOOP
    EXECUTE format(
      'ALTER FUNCTION %s OWNER TO sara_migration_admin',
      object_record.oid::regprocedure
    );
  END LOOP;
END
$security_ownership$;

-- Schema and default privileges fail closed for all application/browser roles. Defaults are
-- established both for the canonical owner and for the isolated executor because component 40 is
-- applied later by that same controlled runner.
REVOKE CREATE ON SCHEMA public FROM PUBLIC, anon, authenticated, sara_app;
REVOKE CREATE ON SCHEMA extensions FROM PUBLIC, anon, authenticated, sara_app;
GRANT USAGE ON SCHEMA public, extensions TO sara_app;

ALTER DEFAULT PRIVILEGES IN SCHEMA public
  REVOKE ALL ON TABLES FROM PUBLIC, anon, authenticated, sara_app;
ALTER DEFAULT PRIVILEGES IN SCHEMA public
  REVOKE ALL ON SEQUENCES FROM PUBLIC, anon, authenticated, sara_app;
ALTER DEFAULT PRIVILEGES IN SCHEMA public
  REVOKE ALL ON FUNCTIONS FROM PUBLIC, anon, authenticated, sara_app;
ALTER DEFAULT PRIVILEGES IN SCHEMA public
  REVOKE ALL ON TYPES FROM PUBLIC, anon, authenticated, sara_app;

ALTER DEFAULT PRIVILEGES FOR ROLE sara_migration_admin IN SCHEMA public
  REVOKE ALL ON TABLES FROM PUBLIC, anon, authenticated, sara_app;
ALTER DEFAULT PRIVILEGES FOR ROLE sara_migration_admin IN SCHEMA public
  REVOKE ALL ON SEQUENCES FROM PUBLIC, anon, authenticated, sara_app;
ALTER DEFAULT PRIVILEGES FOR ROLE sara_migration_admin IN SCHEMA public
  REVOKE ALL ON FUNCTIONS FROM PUBLIC, anon, authenticated, sara_app;
ALTER DEFAULT PRIVILEGES FOR ROLE sara_migration_admin IN SCHEMA public
  REVOKE ALL ON TYPES FROM PUBLIC, anon, authenticated, sara_app;

REVOKE ALL PRIVILEGES ON ALL TABLES IN SCHEMA public
  FROM PUBLIC, anon, authenticated, sara_app;
REVOKE ALL PRIVILEGES ON ALL SEQUENCES IN SCHEMA public
  FROM PUBLIC, anon, authenticated, sara_app;
REVOKE ALL PRIVILEGES ON ALL FUNCTIONS IN SCHEMA public
  FROM PUBLIC, anon, authenticated, sara_app;
REVOKE ALL PRIVILEGES ON ALL FUNCTIONS IN SCHEMA extensions
  FROM PUBLIC, anon, authenticated, sara_app;

-- The application snapshot installs public-scoped extensions after creating public. The three
-- platform-scoped extensions must remain in extensions. Exact versions are observed and pinned by
-- the isolated rehearsal manifest; this component rejects absence or schema drift.
DO $security_extension_placement$
DECLARE
  extension_record record;
BEGIN
  FOR extension_record IN
    SELECT *
    FROM (
      VALUES
        ('btree_gist', 'extensions'),
        ('pgcrypto', 'extensions'),
        ('unaccent', 'public'),
        ('uuid-ossp', 'extensions'),
        ('vector', 'public')
    ) AS required_extension(extension_name, schema_name)
  LOOP
    IF NOT EXISTS (
      SELECT 1
      FROM pg_catalog.pg_extension installed_extension
      JOIN pg_catalog.pg_namespace install_schema
        ON install_schema.oid = installed_extension.extnamespace
      WHERE installed_extension.extname = extension_record.extension_name
        AND install_schema.nspname = extension_record.schema_name
        AND installed_extension.extversion IS NOT NULL
    ) THEN
      RAISE EXCEPTION
        'SARA security bootstrap refused: extension % is missing or not installed in %',
        extension_record.extension_name,
        extension_record.schema_name
        USING ERRCODE = '0A000';
    END IF;
  END LOOP;
END
$security_extension_placement$;

-- Every current tenant relation, including concrete partitions, is forced through RLS. A
-- policy-free relation remains deny-all; no synthetic permissive policy is added to the Atomic Unit
-- definer-only children.
DO $security_force_rls$
DECLARE
  relation_record record;
BEGIN
  FOR relation_record IN
    SELECT class_record.relname
    FROM pg_catalog.pg_class class_record
    JOIN pg_catalog.pg_namespace namespace_record
      ON namespace_record.oid = class_record.relnamespace
    WHERE namespace_record.nspname = 'public'
      AND class_record.relkind IN ('p', 'r')
      AND EXISTS (
        SELECT 1
        FROM pg_catalog.pg_attribute attribute_record
        WHERE attribute_record.attrelid = class_record.oid
          AND attribute_record.attname = 'tenant_id'
          AND attribute_record.attnum > 0
          AND NOT attribute_record.attisdropped
      )
    ORDER BY class_record.relname
  LOOP
    EXECUTE format(
      'ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY',
      relation_record.relname
    );
    EXECUTE format(
      'ALTER TABLE public.%I FORCE ROW LEVEL SECURITY',
      relation_record.relname
    );
  END LOOP;
END
$security_force_rls$;

-- The captured schema contains six current log children created without child RLS/policies. They
-- receive explicit fail-closed child policies so direct-child access agrees with tenant scope.
DO $security_current_log_partitions$
DECLARE
  partition_name text;
  select_policy_name text;
  insert_policy_name text;
BEGIN
  FOREACH partition_name IN ARRAY ARRAY[
    'audit_activity_y2026m08',
    'audit_activity_y2026m09',
    'audit_revisions_y2026m08',
    'audit_revisions_y2026m09',
    'interaction_debug_y2026m08',
    'interaction_debug_y2026m09'
  ]
  LOOP
    IF to_regclass(format('public.%I', partition_name)) IS NULL THEN
      RAISE EXCEPTION
        'SARA security bootstrap refused: expected current log partition is missing: %',
        partition_name
        USING ERRCODE = '42P01';
    END IF;

    select_policy_name := partition_name || '_tenant_select';
    insert_policy_name := partition_name || '_tenant_insert';
    IF NOT EXISTS (
      SELECT 1
      FROM pg_catalog.pg_policy policy_record
      WHERE policy_record.polrelid = to_regclass(format('public.%I', partition_name))
        AND policy_record.polname = select_policy_name
    ) THEN
      EXECUTE format(
        'CREATE POLICY %I ON public.%I FOR SELECT TO sara_app USING (public.app_can_access_tenant(tenant_id))',
        select_policy_name,
        partition_name
      );
    END IF;

    IF NOT EXISTS (
      SELECT 1
      FROM pg_catalog.pg_policy policy_record
      WHERE policy_record.polrelid = to_regclass(format('public.%I', partition_name))
        AND policy_record.polname = insert_policy_name
    ) THEN
      EXECUTE format(
        'CREATE POLICY %I ON public.%I FOR INSERT TO sara_app WITH CHECK (public.app_can_access_tenant(tenant_id))',
        insert_policy_name,
        partition_name
      );
    END IF;
  END LOOP;
END
$security_current_log_partitions$;

-- Replace the legacy partition creator. New audit/debug/log children are hardened and denied broad
-- ACLs in the same transaction that creates them.
CREATE OR REPLACE FUNCTION public.create_monthly_partition(
  target_table text,
  partition_month date
) RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $create_monthly_partition$
DECLARE
  start_ts timestamptz;
  end_ts timestamptz;
  partition_name text;
  select_policy_name text;
  insert_policy_name text;
BEGIN
  IF target_table NOT IN (
    'audit_activity',
    'audit_revisions',
    'interaction_event',
    'interaction_debug'
  ) THEN
    RAISE EXCEPTION 'Unsupported partitioned log table: %', target_table
      USING ERRCODE = '22023';
  END IF;

  start_ts := pg_catalog.date_trunc('month', partition_month)::timestamptz;
  end_ts := (
    pg_catalog.date_trunc('month', partition_month) + interval '1 month'
  )::timestamptz;
  partition_name := pg_catalog.format(
    '%s_y%sm%s',
    target_table,
    pg_catalog.to_char(start_ts, 'YYYY'),
    pg_catalog.to_char(start_ts, 'MM')
  );
  select_policy_name := partition_name || '_tenant_select';
  insert_policy_name := partition_name || '_tenant_insert';

  EXECUTE pg_catalog.format(
    'CREATE TABLE IF NOT EXISTS public.%I PARTITION OF public.%I FOR VALUES FROM (%L) TO (%L)',
    partition_name,
    target_table,
    start_ts,
    end_ts
  );
  EXECUTE pg_catalog.format(
    'ALTER TABLE public.%I OWNER TO sara_migration_admin',
    partition_name
  );
  EXECUTE pg_catalog.format(
    'ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY',
    partition_name
  );
  EXECUTE pg_catalog.format(
    'ALTER TABLE public.%I FORCE ROW LEVEL SECURITY',
    partition_name
  );
  EXECUTE pg_catalog.format(
    'REVOKE ALL PRIVILEGES ON TABLE public.%I FROM PUBLIC, anon, authenticated, sara_app',
    partition_name
  );

  IF NOT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_policy policy_record
    WHERE policy_record.polrelid = pg_catalog.to_regclass(
      pg_catalog.format('public.%I', partition_name)
    )
      AND policy_record.polname = select_policy_name
  ) THEN
    EXECUTE pg_catalog.format(
      'CREATE POLICY %I ON public.%I FOR SELECT TO sara_app USING (public.app_can_access_tenant(tenant_id))',
      select_policy_name,
      partition_name
    );
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_policy policy_record
    WHERE policy_record.polrelid = pg_catalog.to_regclass(
      pg_catalog.format('public.%I', partition_name)
    )
      AND policy_record.polname = insert_policy_name
  ) THEN
    EXECUTE pg_catalog.format(
      'CREATE POLICY %I ON public.%I FOR INSERT TO sara_app WITH CHECK (public.app_can_access_tenant(tenant_id))',
      insert_policy_name,
      partition_name
    );
  END IF;

  EXECUTE pg_catalog.format(
    'GRANT SELECT, INSERT ON TABLE public.%I TO sara_app',
    partition_name
  );
END
$create_monthly_partition$;

ALTER FUNCTION public.create_monthly_partition(text, date)
  OWNER TO sara_migration_admin;

-- Table privileges are reconstructed from policies that explicitly target sara_app. This is a
-- catalog-derived allowlist: an implicit-PUBLIC policy never creates a runtime grant, and a
-- policy-free relation remains inaccessible.
DO $security_policy_derived_table_rights$
DECLARE
  table_record record;
  command_record record;
BEGIN
  FOR table_record IN
    SELECT DISTINCT class_record.oid, class_record.relname
    FROM pg_catalog.pg_class class_record
    JOIN pg_catalog.pg_namespace namespace_record
      ON namespace_record.oid = class_record.relnamespace
    JOIN pg_catalog.pg_policy policy_record
      ON policy_record.polrelid = class_record.oid
    JOIN pg_catalog.pg_roles runtime_role
      ON runtime_role.rolname = 'sara_app'
    WHERE namespace_record.nspname = 'public'
      AND class_record.relkind IN ('p', 'r')
      AND runtime_role.oid = ANY(policy_record.polroles)
    ORDER BY class_record.relname
  LOOP
    FOR command_record IN
      SELECT DISTINCT CASE policy_record.polcmd
        WHEN 'r' THEN 'SELECT'
        WHEN 'a' THEN 'INSERT'
        WHEN 'w' THEN 'UPDATE'
        WHEN 'd' THEN 'DELETE'
        WHEN '*' THEN 'SELECT, INSERT, UPDATE, DELETE'
      END AS privilege_list
      FROM pg_catalog.pg_policy policy_record
      JOIN pg_catalog.pg_roles runtime_role
        ON runtime_role.rolname = 'sara_app'
      WHERE policy_record.polrelid = table_record.oid
        AND runtime_role.oid = ANY(policy_record.polroles)
      ORDER BY privilege_list
    LOOP
      EXECUTE format(
        'GRANT %s ON TABLE public.%I TO sara_app',
        command_record.privilege_list,
        table_record.relname
      );
    END LOOP;
  END LOOP;
END
$security_policy_derived_table_rights$;

-- Append-only and definer-controlled relations are narrower than a legacy FOR ALL policy. These
-- overrides are evidence-backed exceptions to the policy-derived table grant.
DO $security_restricted_runtime_tables$
DECLARE
  relation_name text;
BEGIN
  FOREACH relation_name IN ARRAY ARRAY[
    'ai_budget_policy_version',
    'ai_budget_reservation',
    'ai_budget_reservation_event',
    'ai_pricing_version',
    'ai_provider_attempt',
    'ai_provider_attempt_outcome',
    'ai_usage_cost_event',
    'ai_usage_reconciliation_batch',
    'ai_usage_reconciliation_event',
    'ai_usage_reconciliation_item',
    'ai_workload_resolution_event',
    'atomic_unit_au7_governance_decision',
    'audit_activity',
    'audit_activity_y2026m08',
    'audit_activity_y2026m09',
    'audit_revisions',
    'audit_revisions_y2026m08',
    'audit_revisions_y2026m09',
    'compatibility_access_event',
    'interaction_debug',
    'interaction_debug_y2026m08',
    'interaction_debug_y2026m09',
    'interaction_event',
    'platform_tenant_deletion_event',
    'settings_mutation_event',
    'upload_limit_usage_event'
  ]
  LOOP
    IF to_regclass(format('public.%I', relation_name)) IS NULL THEN
      RAISE EXCEPTION
        'SARA security bootstrap refused: restricted runtime relation is missing: %',
        relation_name
        USING ERRCODE = '42P01';
    END IF;
    EXECUTE format(
      'REVOKE UPDATE, DELETE ON TABLE public.%I FROM sara_app',
      relation_name
    );
  END LOOP;

  FOREACH relation_name IN ARRAY ARRAY[
    'ai_budget_policy_version',
    'ai_budget_reservation',
    'ai_budget_reservation_event',
    'ai_pricing_version',
    'atomic_unit_au7_governance_decision'
  ]
  LOOP
    EXECUTE format(
      'REVOKE INSERT ON TABLE public.%I FROM sara_app',
      relation_name
    );
  END LOOP;
END
$security_restricted_runtime_tables$;

-- Every SARA view is security-invoker and read-only to the runtime role. Any future/non-invoker
-- view is a hard baseline failure.
DO $security_views$
DECLARE
  view_record record;
BEGIN
  FOR view_record IN
    SELECT class_record.relname, class_record.reloptions
    FROM pg_catalog.pg_class class_record
    JOIN pg_catalog.pg_namespace namespace_record
      ON namespace_record.oid = class_record.relnamespace
    WHERE namespace_record.nspname = 'public'
      AND class_record.relkind = 'v'
    ORDER BY class_record.relname
  LOOP
    IF NOT COALESCE(view_record.reloptions, ARRAY[]::text[])
      @> ARRAY['security_invoker=true']
    THEN
      RAISE EXCEPTION
        'SARA security bootstrap refused: view public.% is not security_invoker',
        view_record.relname
        USING ERRCODE = '42501';
    END IF;
    EXECUTE format(
      'GRANT SELECT ON TABLE public.%I TO sara_app',
      view_record.relname
    );
  END LOOP;
END
$security_views$;

-- Runtime identity sequences support INSERT only. setval/UPDATE remains denied.
DO $security_sequences$
DECLARE
  sequence_name text;
BEGIN
  FOREACH sequence_name IN ARRAY ARRAY[
    'ai_budget_reservation_event_event_sequence_seq',
    'atomic_unit_au7_governance_decision_decision_sequence_seq',
    'review_event_event_sequence_seq',
    'tool_broker_capability_rollout_decision_decision_sequence_seq',
    'tool_broker_fallback_retirement_decision_decision_sequence_seq',
    'tool_broker_progress_event_sequence_seq',
    'tool_broker_session_event_sequence_seq',
    'workplanner_event_sequence_seq'
  ]
  LOOP
    IF to_regclass(format('public.%I', sequence_name)) IS NULL THEN
      RAISE EXCEPTION
        'SARA security bootstrap refused: expected runtime identity sequence is missing: %',
        sequence_name
        USING ERRCODE = '42P01';
    END IF;
    EXECUTE format(
      'GRANT USAGE, SELECT ON SEQUENCE public.%I TO sara_app',
      sequence_name
    );
    EXECUTE format(
      'REVOKE UPDATE ON SEQUENCE public.%I FROM sara_app',
      sequence_name
    );
  END LOOP;
END
$security_sequences$;

-- Exact extension-function allowlist needed by current defaults/search triggers. pageinspect is
-- intentionally absent.
DO $security_extension_functions$
DECLARE
  function_signature text;
  function_oid regprocedure;
BEGIN
  FOREACH function_signature IN ARRAY ARRAY[
    'extensions.digest(bytea,text)',
    'extensions.digest(text,text)',
    'extensions.uuid_generate_v4()',
    'public.unaccent(regdictionary,text)',
    'public.unaccent(text)'
  ]
  LOOP
    function_oid := to_regprocedure(function_signature);
    IF function_oid IS NULL THEN
      RAISE EXCEPTION
        'SARA security bootstrap refused: required extension function is missing: %',
        function_signature
        USING ERRCODE = '42883';
    END IF;
    EXECUTE format(
      'GRANT EXECUTE ON FUNCTION %s TO sara_app',
      function_oid
    );
  END LOOP;
END
$security_extension_functions$;

-- Directly callable SARA functions are name-allowlisted. Policy-expression dependencies are added
-- from pg_depend, so policies can execute only the exact functions they reference.
DO $security_runtime_functions$
DECLARE
  function_record record;
  allowed_names constant text[] := ARRAY[
    'app_expire_ai_budget_reservations_observe',
    'app_release_ai_budget_not_delivered_observe',
    'app_reserve_ai_budget',
    'app_reserve_ai_budget_observe',
    'app_transition_ai_budget_reservations_observe',
    'atomic_unit_compare_and_swap_fingerprint_key_v1',
    'atomic_unit_get_encrypted_fingerprint_key_v1',
    'atomic_unit_put_fingerprint_key_if_absent_v1',
    'atomic_unit_resolve_object_ref_v1',
    'atomic_unit_seal_candidate_v1',
    'confirm_invited_auth_user_email',
    'create_monthly_partition',
    'drop_partitions_older_than',
    'heartbeat_claim_enrich_lease',
    'heartbeat_claim_feed_lease',
    'heartbeat_claim_gate_lease',
    'heartbeat_claim_integration_lease',
    'heartbeat_claim_pipeline_run',
    'heartbeat_claim_spam_lease',
    'heartbeat_mark_pipeline_error',
    'heartbeat_mark_pipeline_success',
    'heartbeat_purge_email_brief',
    'heartbeat_purge_schedule_brief',
    'heartbeat_release_enrich_lease',
    'heartbeat_release_feed_lease',
    'heartbeat_release_gate_lease',
    'heartbeat_release_integration_lease',
    'heartbeat_release_spam_lease',
    'heartbeat_upsert_email_brief',
    'heartbeat_upsert_schedule_brief',
    'lookup_open_tenant_invitation_by_token',
    'lookup_telegram_tenant_credential_by_webhook_hash',
    'object_projection_visible_v1',
    'platform_tenant_row_inventory',
    'sara_email_sparse_candidate_lookup',
    'sara_email_sparse_candidate_page_lookup'
  ];
BEGIN
  FOR function_record IN
    SELECT allowed_function.oid
    FROM (
      SELECT procedure_record.oid
      FROM pg_catalog.pg_proc procedure_record
      JOIN pg_catalog.pg_namespace namespace_record
        ON namespace_record.oid = procedure_record.pronamespace
      WHERE namespace_record.nspname = 'public'
        AND procedure_record.proname = ANY(allowed_names)
      UNION
      SELECT referenced_procedure.oid
      FROM pg_catalog.pg_proc referenced_procedure
      JOIN pg_catalog.pg_namespace namespace_record
        ON namespace_record.oid = referenced_procedure.pronamespace
      JOIN pg_catalog.pg_depend dependency
        ON dependency.refclassid = 'pg_catalog.pg_proc'::regclass
        AND dependency.refobjid = referenced_procedure.oid
        AND dependency.classid = 'pg_catalog.pg_policy'::regclass
      JOIN pg_catalog.pg_policy policy_record
        ON policy_record.oid = dependency.objid
      JOIN pg_catalog.pg_roles runtime_role
        ON runtime_role.rolname = 'sara_app'
      WHERE namespace_record.nspname = 'public'
        AND runtime_role.oid = ANY(policy_record.polroles)
    ) allowed_function
    ORDER BY allowed_function.oid::regprocedure::text
  LOOP
    EXECUTE format(
      'GRANT EXECUTE ON FUNCTION %s TO sara_app',
      function_record.oid::regprocedure
    );
  END LOOP;

  IF EXISTS (
    SELECT 1
    FROM unnest(allowed_names) AS allowed(allowed_name)
    WHERE NOT EXISTS (
      SELECT 1
      FROM pg_catalog.pg_proc procedure_record
      JOIN pg_catalog.pg_namespace namespace_record
        ON namespace_record.oid = procedure_record.pronamespace
      WHERE namespace_record.nspname = 'public'
        AND procedure_record.proname = allowed.allowed_name
    )
  ) THEN
    RAISE EXCEPTION
      'SARA security bootstrap refused: the reviewed direct runtime function allowlist does not match the application schema'
      USING ERRCODE = '42883';
  END IF;
END
$security_runtime_functions$;

-- Post-component assertion. The runner invokes this once here and again with require_ledger=true
-- after component 40. Default privileges deny runtime access to component-40 objects meanwhile.
CREATE OR REPLACE FUNCTION public.sara_assert_security_contract_v1(
  require_ledger boolean DEFAULT false
) RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $security_assertion$
DECLARE
  role_record record;
  relation_record record;
  function_record record;
  ledger_name text;
BEGIN
  SELECT *
  INTO role_record
  FROM pg_catalog.pg_roles
  WHERE rolname = 'sara_app';

  IF role_record IS NULL
    OR NOT role_record.rolcanlogin
    OR role_record.rolsuper
    OR role_record.rolbypassrls
    OR role_record.rolcreatedb
    OR role_record.rolcreaterole
    OR role_record.rolreplication
  THEN
    RAISE EXCEPTION
      'SARA security assertion failed: sara_app role attributes are unsafe'
      USING ERRCODE = '42501';
  END IF;

  IF has_schema_privilege('sara_app', 'public', 'CREATE')
    OR has_schema_privilege('sara_app', 'extensions', 'CREATE')
    OR has_schema_privilege('anon', 'public', 'CREATE')
    OR has_schema_privilege('authenticated', 'public', 'CREATE')
  THEN
    RAISE EXCEPTION
      'SARA security assertion failed: an application/browser role can create in a protected schema'
      USING ERRCODE = '42501';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM pg_catalog.pg_class class_record
    JOIN pg_catalog.pg_namespace namespace_record
      ON namespace_record.oid = class_record.relnamespace
    JOIN pg_catalog.pg_roles owner_role
      ON owner_role.oid = class_record.relowner
    WHERE namespace_record.nspname = 'public'
      AND class_record.relkind IN ('m', 'p', 'r', 'S', 'v')
      AND owner_role.rolname = 'sara_app'
  ) THEN
    RAISE EXCEPTION
      'SARA security assertion failed: sara_app owns a SARA relation'
      USING ERRCODE = '42501';
  END IF;

  FOR relation_record IN
    SELECT class_record.relname
    FROM pg_catalog.pg_class class_record
    JOIN pg_catalog.pg_namespace namespace_record
      ON namespace_record.oid = class_record.relnamespace
    WHERE namespace_record.nspname = 'public'
      AND class_record.relkind IN ('p', 'r')
      AND EXISTS (
        SELECT 1
        FROM pg_catalog.pg_attribute attribute_record
        WHERE attribute_record.attrelid = class_record.oid
          AND attribute_record.attname = 'tenant_id'
          AND attribute_record.attnum > 0
          AND NOT attribute_record.attisdropped
      )
      AND (NOT class_record.relrowsecurity OR NOT class_record.relforcerowsecurity)
  LOOP
    RAISE EXCEPTION
      'SARA security assertion failed: tenant relation public.% lacks ENABLE/FORCE RLS',
      relation_record.relname
      USING ERRCODE = '42501';
  END LOOP;

  IF EXISTS (
    SELECT 1
    FROM pg_catalog.pg_class class_record
    JOIN pg_catalog.pg_namespace namespace_record
      ON namespace_record.oid = class_record.relnamespace
    WHERE namespace_record.nspname = 'public'
      AND class_record.relkind = 'v'
      AND NOT COALESCE(class_record.reloptions, ARRAY[]::text[])
        @> ARRAY['security_invoker=true']
  ) THEN
    RAISE EXCEPTION
      'SARA security assertion failed: a public view is not security_invoker'
      USING ERRCODE = '42501';
  END IF;

  FOR function_record IN
    SELECT procedure_record.oid
    FROM pg_catalog.pg_proc procedure_record
    JOIN pg_catalog.pg_namespace namespace_record
      ON namespace_record.oid = procedure_record.pronamespace
    JOIN pg_catalog.pg_roles owner_role
      ON owner_role.oid = procedure_record.proowner
    WHERE namespace_record.nspname = 'public'
      AND procedure_record.prosecdef
      AND (
        owner_role.rolname <> 'sara_migration_admin'
        OR NOT EXISTS (
          SELECT 1
          FROM unnest(COALESCE(procedure_record.proconfig, ARRAY[]::text[])) AS config(setting)
          WHERE config.setting LIKE 'search_path=%'
        )
        OR EXISTS (
          SELECT 1
          FROM pg_catalog.aclexplode(
            COALESCE(
              procedure_record.proacl,
              pg_catalog.acldefault('f', procedure_record.proowner)
            )
          ) acl
          WHERE acl.grantee = 0
            AND acl.privilege_type = 'EXECUTE'
        )
      )
  LOOP
    RAISE EXCEPTION
      'SARA security assertion failed: unsafe SECURITY DEFINER function %',
      function_record.oid::regprocedure
      USING ERRCODE = '42501';
  END LOOP;

  IF EXISTS (
    SELECT 1
    FROM pg_catalog.pg_proc procedure_record
    JOIN pg_catalog.pg_depend dependency
      ON dependency.classid = 'pg_catalog.pg_proc'::regclass
      AND dependency.objid = procedure_record.oid
      AND dependency.refclassid = 'pg_catalog.pg_extension'::regclass
      AND dependency.deptype = 'e'
    JOIN pg_catalog.pg_extension extension_record
      ON extension_record.oid = dependency.refobjid
    WHERE extension_record.extname = 'pageinspect'
      AND (
        has_function_privilege('sara_app', procedure_record.oid, 'EXECUTE')
        OR has_function_privilege('anon', procedure_record.oid, 'EXECUTE')
        OR has_function_privilege('authenticated', procedure_record.oid, 'EXECUTE')
      )
  ) THEN
    RAISE EXCEPTION
      'SARA security assertion failed: pageinspect is executable by an application/browser role'
      USING ERRCODE = '42501';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM pg_catalog.pg_class class_record
    JOIN pg_catalog.pg_namespace namespace_record
      ON namespace_record.oid = class_record.relnamespace
    WHERE namespace_record.nspname = 'public'
      AND class_record.relkind IN ('p', 'r', 'v')
      AND (
        has_table_privilege('anon', class_record.oid, 'SELECT,INSERT,UPDATE,DELETE')
        OR has_table_privilege(
          'authenticated',
          class_record.oid,
          'SELECT,INSERT,UPDATE,DELETE'
        )
      )
  ) THEN
    RAISE EXCEPTION
      'SARA security assertion failed: a browser role has direct public relation access'
      USING ERRCODE = '42501';
  END IF;

  IF require_ledger THEN
    FOREACH ledger_name IN ARRAY ARRAY[
      'sara_database_baseline',
      'sara_schema_migration'
    ]
    LOOP
      IF to_regclass(format('public.%I', ledger_name)) IS NULL THEN
        RAISE EXCEPTION
          'SARA security assertion failed: required ledger table is missing: %',
          ledger_name
          USING ERRCODE = '42P01';
      END IF;

      IF EXISTS (
        SELECT 1
        FROM pg_catalog.pg_class class_record
        JOIN pg_catalog.pg_roles owner_role
          ON owner_role.oid = class_record.relowner
        WHERE class_record.oid = to_regclass(format('public.%I', ledger_name))
          AND (
            owner_role.rolname <> 'sara_migration_admin'
            OR NOT class_record.relrowsecurity
            OR NOT class_record.relforcerowsecurity
            OR has_table_privilege(
              'sara_app',
              class_record.oid,
              'INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER'
            )
          )
      ) THEN
        RAISE EXCEPTION
          'SARA security assertion failed: ledger table is not runtime-immutable: %',
          ledger_name
          USING ERRCODE = '42501';
      END IF;
    END LOOP;
  END IF;
END
$security_assertion$;

ALTER FUNCTION public.sara_assert_security_contract_v1(boolean)
  OWNER TO sara_migration_admin;
REVOKE ALL PRIVILEGES
  ON FUNCTION public.sara_assert_security_contract_v1(boolean)
  FROM PUBLIC, anon, authenticated, sara_app;

SELECT public.sara_assert_security_contract_v1(false);
