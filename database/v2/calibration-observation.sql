-- Read-only observation used to review database/v2/baseline-contract.json.
-- Run only through the isolated test lifecycle after its exact pre-v2 fixture.
-- This query emits catalog facts and aggregate counts; it emits no row payloads.

SELECT jsonb_pretty(
  jsonb_build_object(
    'server_version_num',
    current_setting('server_version_num'),
    'extensions',
    (
      SELECT jsonb_agg(
        jsonb_build_object(
          'name', extension_record.extname,
          'schema', namespace_record.nspname,
          'version', extension_record.extversion
        )
        ORDER BY namespace_record.nspname, extension_record.extname
      )
      FROM pg_catalog.pg_extension AS extension_record
      JOIN pg_catalog.pg_namespace AS namespace_record
        ON namespace_record.oid = extension_record.extnamespace
    ),
    'event_triggers',
    (
      SELECT jsonb_agg(
        jsonb_build_object(
          'name', event_trigger.evtname,
          'event', event_trigger.evtevent,
          'enabled_mode', event_trigger.evtenabled,
          'function_identity',
            function_schema.nspname || '.' || function_record.proname || '('
              || pg_catalog.pg_get_function_identity_arguments(function_record.oid) || ')',
          'tags', COALESCE(event_trigger.evttags, ARRAY[]::text[])
        )
        ORDER BY event_trigger.evtname
      )
      FROM pg_catalog.pg_event_trigger AS event_trigger
      JOIN pg_catalog.pg_proc AS function_record
        ON function_record.oid = event_trigger.evtfoid
      JOIN pg_catalog.pg_namespace AS function_schema
        ON function_schema.oid = function_record.pronamespace
    ),
    'functions',
    (
      WITH wanted(identity) AS (
        VALUES
          ('public.app_can_access_tenant(uuid)'),
          ('public.app_current_tenant_id()'),
          ('public.app_is_platform_admin()'),
          ('public.assert_memory_firewall_tenant_integrity()'),
          ('public.sara_assert_security_contract_v1(boolean)'),
          (
            'public.sara_asset_document_parent_candidate_page_lookup(uuid,text[],jsonb,text[],text[],text,uuid[],timestamptz,timestamptz,integer,integer)'
          )
      )
      SELECT jsonb_agg(
        jsonb_build_object(
          'identity', wanted.identity,
          'present', function_record.oid IS NOT NULL,
          'security_definer', function_record.prosecdef,
          'volatility', function_record.provolatile,
          'owner', owner_role.rolname,
          'config', COALESCE(function_record.proconfig, ARRAY[]::text[])
        )
        ORDER BY wanted.identity
      )
      FROM wanted
      LEFT JOIN pg_catalog.pg_proc AS function_record
        ON function_record.oid = to_regprocedure(wanted.identity)
      LEFT JOIN pg_catalog.pg_roles AS owner_role
        ON owner_role.oid = function_record.proowner
    ),
    'rls_relations',
    (
      SELECT jsonb_agg(
        jsonb_build_object(
          'schema', namespace_record.nspname,
          'name', relation_record.relname,
          'owner', owner_role.rolname,
          'enabled', relation_record.relrowsecurity,
          'forced', relation_record.relforcerowsecurity
        )
        ORDER BY namespace_record.nspname, relation_record.relname
      )
      FROM pg_catalog.pg_class AS relation_record
      JOIN pg_catalog.pg_namespace AS namespace_record
        ON namespace_record.oid = relation_record.relnamespace
      JOIN pg_catalog.pg_roles AS owner_role
        ON owner_role.oid = relation_record.relowner
      WHERE namespace_record.nspname = 'public'
        AND relation_record.relname = ANY (
          ARRAY[
            'ai_pricing_version',
            'context_pack_recipe',
            'object_enrichment_recipe',
            'object_field_definition',
            'object_schema_profile',
            'platform_runtime_settings',
            'relationship_type_definition'
          ]
        )
    ),
    'policies',
    (
      SELECT jsonb_agg(
        jsonb_build_object(
          'schema', namespace_record.nspname,
          'relation', relation_record.relname,
          'name', policy_record.polname,
          'command', policy_record.polcmd,
          'permissive', policy_record.polpermissive,
          'roles',
            ARRAY(
              SELECT COALESCE(role_record.rolname::text, 'public')
              FROM unnest(policy_record.polroles) AS policy_role(role_oid)
              LEFT JOIN pg_catalog.pg_roles AS role_record
                ON role_record.oid = policy_role.role_oid
              ORDER BY COALESCE(role_record.rolname::text, 'public')
            ),
          'using',
            pg_catalog.pg_get_expr(
              policy_record.polqual,
              policy_record.polrelid,
              true
            ),
          'with_check',
            pg_catalog.pg_get_expr(
              policy_record.polwithcheck,
              policy_record.polrelid,
              true
            )
        )
        ORDER BY namespace_record.nspname, relation_record.relname, policy_record.polname
      )
      FROM pg_catalog.pg_policy AS policy_record
      JOIN pg_catalog.pg_class AS relation_record
        ON relation_record.oid = policy_record.polrelid
      JOIN pg_catalog.pg_namespace AS namespace_record
        ON namespace_record.oid = relation_record.relnamespace
      WHERE namespace_record.nspname = 'public'
        AND relation_record.relname = ANY (
          ARRAY[
            'ai_pricing_version',
            'context_pack_recipe',
            'object_enrichment_recipe',
            'object_field_definition',
            'object_schema_profile',
            'platform_runtime_settings',
            'relationship_type_definition'
          ]
        )
    ),
    'runtime_roles',
    (
      SELECT jsonb_agg(to_jsonb(role_facts) ORDER BY role_facts.rolname)
      FROM (
        SELECT
          role_record.rolname,
          role_record.rolcanlogin,
          role_record.rolsuper,
          role_record.rolbypassrls,
          role_record.rolcreatedb,
          role_record.rolcreaterole,
          role_record.rolinherit,
          role_record.rolreplication
        FROM pg_catalog.pg_roles AS role_record
        WHERE role_record.rolname = ANY (
          ARRAY['anon', 'authenticated', 'sara_app', 'service_role', 'supabase_admin']
        )
      ) AS role_facts
    ),
    'not_valid_constraints',
    (
      SELECT jsonb_agg(
        jsonb_build_object(
          'schema', namespace_record.nspname,
          'table', relation_record.relname,
          'constraint_name', constraint_record.conname,
          'type', constraint_record.contype
        )
        ORDER BY
          namespace_record.nspname,
          relation_record.relname,
          constraint_record.conname
      )
      FROM pg_catalog.pg_constraint AS constraint_record
      JOIN pg_catalog.pg_class AS relation_record
        ON relation_record.oid = constraint_record.conrelid
      JOIN pg_catalog.pg_namespace AS namespace_record
        ON namespace_record.oid = relation_record.relnamespace
      WHERE namespace_record.nspname = 'public'
        AND constraint_record.contype IN ('f', 'c')
        AND NOT constraint_record.convalidated
    ),
    'disabled_fk_enforcement',
    (
      SELECT COALESCE(
        jsonb_agg(
          jsonb_build_object(
            'schema', namespace_record.nspname,
            'table', relation_record.relname,
            'constraint_name', constraint_record.conname
          )
          ORDER BY
            namespace_record.nspname,
            relation_record.relname,
            constraint_record.conname
        ),
        '[]'::jsonb
      )
      FROM pg_catalog.pg_constraint AS constraint_record
      JOIN pg_catalog.pg_class AS relation_record
        ON relation_record.oid = constraint_record.conrelid
      JOIN pg_catalog.pg_namespace AS namespace_record
        ON namespace_record.oid = relation_record.relnamespace
      WHERE namespace_record.nspname = 'public'
        AND constraint_record.contype = 'f'
        AND EXISTS (
          SELECT 1
          FROM pg_catalog.pg_trigger AS trigger_record
          WHERE trigger_record.tgconstraint = constraint_record.oid
            AND trigger_record.tgenabled NOT IN ('O', 'A')
        )
    ),
    'public_fk_constraints',
    (
      SELECT count(*)
      FROM pg_catalog.pg_constraint AS constraint_record
      JOIN pg_catalog.pg_class AS relation_record
        ON relation_record.oid = constraint_record.conrelid
      JOIN pg_catalog.pg_namespace AS namespace_record
        ON namespace_record.oid = relation_record.relnamespace
      WHERE namespace_record.nspname = 'public'
        AND constraint_record.contype = 'f'
    ),
    'seed_counts',
    (
      SELECT jsonb_object_agg(seed_count.name, seed_count.row_count)
      FROM (
        SELECT 'ai_pricing_version' AS name, count(*) AS row_count
        FROM public.ai_pricing_version
        UNION ALL
        SELECT 'context_pack_recipe', count(*) FROM public.context_pack_recipe
        UNION ALL
        SELECT 'object_enrichment_recipe', count(*) FROM public.object_enrichment_recipe
        UNION ALL
        SELECT 'object_field_definition', count(*) FROM public.object_field_definition
        UNION ALL
        SELECT 'object_schema_profile', count(*) FROM public.object_schema_profile
        UNION ALL
        SELECT 'platform_runtime_settings', count(*) FROM public.platform_runtime_settings
        UNION ALL
        SELECT 'relationship_type_definition', count(*)
        FROM public.relationship_type_definition
      ) AS seed_count
    )
  )
);

-- Compact, complete security surface for application relations and public
-- routines. Migration-control relations are covered by their own ledger
-- contract. The isolated lifecycle identity relation is ignored only in a
-- syntactically bounded sara_test_* database, so the same query remains closed
-- on a production target.
SET ROLE sara_migration_admin;

WITH included_relations AS (
  SELECT
    relation_record.oid,
    namespace_record.nspname AS schema_name,
    relation_record.relname,
    relation_record.relkind,
    relation_record.relowner,
    relation_record.relacl,
    relation_record.relrowsecurity,
    relation_record.relforcerowsecurity,
    owner_role.rolname AS owner_name
  FROM pg_catalog.pg_class AS relation_record
  JOIN pg_catalog.pg_namespace AS namespace_record
    ON namespace_record.oid = relation_record.relnamespace
  JOIN pg_catalog.pg_roles AS owner_role
    ON owner_role.oid = relation_record.relowner
  WHERE namespace_record.nspname = 'public'
    AND relation_record.relkind IN ('r', 'p', 'v', 'm', 'S', 'f')
    AND relation_record.relname NOT IN (
      'sara_database_baseline',
      'sara_schema_migration',
      'sara_legacy_shared_forward_adoption',
      'sara_legacy_shared_forward_migration',
      'sara_db_v2_adoption',
      'sara_db_v2_migration'
    )
    AND NOT (
      relation_record.relname = 'sara_test_server_identity'
      AND current_database() ~ '^sara_test_[a-z0-9][a-z0-9_]{0,62}$'
    )
),
schema_acl_rows AS (
  SELECT
    namespace_record.nspname AS identity,
    jsonb_build_array(
      namespace_record.nspname,
      owner_role.rolname,
      (
        SELECT COALESCE(
          jsonb_agg(
            jsonb_build_array(
              pg_catalog.pg_get_userbyid(expanded_acl.grantor),
              CASE
                WHEN expanded_acl.grantee = 0 THEN 'PUBLIC'
                ELSE pg_catalog.pg_get_userbyid(expanded_acl.grantee)
              END,
              expanded_acl.privilege_type,
              expanded_acl.is_grantable
            )
            ORDER BY
              CASE
                WHEN expanded_acl.grantee = 0 THEN 'PUBLIC'
                ELSE pg_catalog.pg_get_userbyid(expanded_acl.grantee)
              END,
              pg_catalog.pg_get_userbyid(expanded_acl.grantor),
              expanded_acl.privilege_type,
              expanded_acl.is_grantable
          ),
          '[]'::jsonb
        )
        FROM pg_catalog.aclexplode(
          COALESCE(
            namespace_record.nspacl,
            pg_catalog.acldefault('n'::"char", namespace_record.nspowner)
          )
        ) AS expanded_acl
      )
    )::text AS canonical
  FROM pg_catalog.pg_namespace AS namespace_record
  JOIN pg_catalog.pg_roles AS owner_role
    ON owner_role.oid = namespace_record.nspowner
  WHERE namespace_record.nspname = 'public'
),
relation_rows AS (
  SELECT
    included_relations.schema_name || '.' || included_relations.relname
      || ':' || included_relations.relkind::text AS identity,
    jsonb_build_array(
      included_relations.schema_name,
      included_relations.relname,
      included_relations.relkind,
      included_relations.owner_name,
      included_relations.relrowsecurity,
      included_relations.relforcerowsecurity,
      (
        SELECT COALESCE(
          jsonb_agg(
            jsonb_build_array(
              pg_catalog.pg_get_userbyid(expanded_acl.grantor),
              CASE
                WHEN expanded_acl.grantee = 0 THEN 'PUBLIC'
                ELSE pg_catalog.pg_get_userbyid(expanded_acl.grantee)
              END,
              expanded_acl.privilege_type,
              expanded_acl.is_grantable
            )
            ORDER BY
              CASE
                WHEN expanded_acl.grantee = 0 THEN 'PUBLIC'
                ELSE pg_catalog.pg_get_userbyid(expanded_acl.grantee)
              END,
              pg_catalog.pg_get_userbyid(expanded_acl.grantor),
              expanded_acl.privilege_type,
              expanded_acl.is_grantable
          ),
          '[]'::jsonb
        )
        FROM pg_catalog.aclexplode(
          COALESCE(
            included_relations.relacl,
            pg_catalog.acldefault(
              CASE
                WHEN included_relations.relkind = 'S' THEN 'S'::"char"
                ELSE 'r'::"char"
              END,
              included_relations.relowner
            )
          )
        ) AS expanded_acl
      ),
      (
        SELECT COALESCE(
          jsonb_agg(
            jsonb_build_array(
              attribute_record.attname,
              pg_catalog.pg_get_userbyid(expanded_acl.grantor),
              CASE
                WHEN expanded_acl.grantee = 0 THEN 'PUBLIC'
                ELSE pg_catalog.pg_get_userbyid(expanded_acl.grantee)
              END,
              expanded_acl.privilege_type,
              expanded_acl.is_grantable
            )
            ORDER BY
              attribute_record.attname,
              CASE
                WHEN expanded_acl.grantee = 0 THEN 'PUBLIC'
                ELSE pg_catalog.pg_get_userbyid(expanded_acl.grantee)
              END,
              pg_catalog.pg_get_userbyid(expanded_acl.grantor),
              expanded_acl.privilege_type,
              expanded_acl.is_grantable
          ),
          '[]'::jsonb
        )
        FROM pg_catalog.pg_attribute AS attribute_record
        CROSS JOIN LATERAL pg_catalog.aclexplode(attribute_record.attacl) AS expanded_acl
        WHERE attribute_record.attrelid = included_relations.oid
          AND attribute_record.attnum > 0
          AND NOT attribute_record.attisdropped
          AND attribute_record.attacl IS NOT NULL
      )
    )::text AS canonical
  FROM included_relations
),
policy_rows AS (
  SELECT
    included_relations.schema_name || '.' || included_relations.relname
      || '.' || policy_record.polname AS identity,
    jsonb_build_array(
      included_relations.schema_name,
      included_relations.relname,
      policy_record.polname,
      policy_record.polcmd,
      policy_record.polpermissive,
      (
        SELECT COALESCE(
          jsonb_agg(
            CASE
              WHEN policy_role.role_oid = 0 THEN 'PUBLIC'
              ELSE pg_catalog.pg_get_userbyid(policy_role.role_oid)
            END
            ORDER BY
              CASE
                WHEN policy_role.role_oid = 0 THEN 'PUBLIC'
                ELSE pg_catalog.pg_get_userbyid(policy_role.role_oid)
              END
          ),
          '[]'::jsonb
        )
        FROM unnest(policy_record.polroles) AS policy_role(role_oid)
      ),
      pg_catalog.pg_get_expr(
        policy_record.polqual,
        policy_record.polrelid,
        TRUE
      ),
      pg_catalog.pg_get_expr(
        policy_record.polwithcheck,
        policy_record.polrelid,
        TRUE
      )
    )::text AS canonical
  FROM pg_catalog.pg_policy AS policy_record
  JOIN included_relations
    ON included_relations.oid = policy_record.polrelid
),
function_acl_rows AS (
  SELECT
    namespace_record.nspname || '.' || function_record.proname || '('
      || pg_catalog.pg_get_function_identity_arguments(function_record.oid)
      || '):' || function_record.prokind::text AS identity,
    jsonb_build_array(
      namespace_record.nspname,
      function_record.proname,
      pg_catalog.pg_get_function_identity_arguments(function_record.oid),
      function_record.prokind,
      owner_role.rolname,
      (
        SELECT COALESCE(
          jsonb_agg(
            jsonb_build_array(
              pg_catalog.pg_get_userbyid(expanded_acl.grantor),
              CASE
                WHEN expanded_acl.grantee = 0 THEN 'PUBLIC'
                ELSE pg_catalog.pg_get_userbyid(expanded_acl.grantee)
              END,
              expanded_acl.privilege_type,
              expanded_acl.is_grantable
            )
            ORDER BY
              CASE
                WHEN expanded_acl.grantee = 0 THEN 'PUBLIC'
                ELSE pg_catalog.pg_get_userbyid(expanded_acl.grantee)
              END,
              pg_catalog.pg_get_userbyid(expanded_acl.grantor),
              expanded_acl.privilege_type,
              expanded_acl.is_grantable
          ),
          '[]'::jsonb
        )
        FROM pg_catalog.aclexplode(
          COALESCE(
            function_record.proacl,
            pg_catalog.acldefault('f'::"char", function_record.proowner)
          )
        ) AS expanded_acl
      )
    )::text AS canonical
  FROM pg_catalog.pg_proc AS function_record
  JOIN pg_catalog.pg_namespace AS namespace_record
    ON namespace_record.oid = function_record.pronamespace
  JOIN pg_catalog.pg_roles AS owner_role
    ON owner_role.oid = function_record.proowner
  WHERE namespace_record.nspname = 'public'
)
SELECT jsonb_pretty(
  jsonb_build_object(
    'schema_acl',
    (
      SELECT jsonb_build_object(
        'count', count(*),
        'sha256',
        pg_catalog.encode(
          pg_catalog.sha256(
            pg_catalog.convert_to(
              COALESCE(
                string_agg(
                  schema_acl_rows.canonical,
                  E'\n'
                  ORDER BY schema_acl_rows.identity
                ),
                ''
              ),
              'UTF8'
            )
          ),
          'hex'
        )
      )
      FROM schema_acl_rows
    ),
    'relations',
    (
      SELECT jsonb_build_object(
        'count', count(*),
        'sha256',
        pg_catalog.encode(
          pg_catalog.sha256(
            pg_catalog.convert_to(
              COALESCE(
                string_agg(relation_rows.canonical, E'\n' ORDER BY relation_rows.identity),
                ''
              ),
              'UTF8'
            )
          ),
          'hex'
        )
      )
      FROM relation_rows
    ),
    'policies',
    (
      SELECT jsonb_build_object(
        'count', count(*),
        'sha256',
        pg_catalog.encode(
          pg_catalog.sha256(
            pg_catalog.convert_to(
              COALESCE(
                string_agg(policy_rows.canonical, E'\n' ORDER BY policy_rows.identity),
                ''
              ),
              'UTF8'
            )
          ),
          'hex'
        )
      )
      FROM policy_rows
    ),
    'function_acls',
    (
      SELECT jsonb_build_object(
        'count', count(*),
        'sha256',
        pg_catalog.encode(
          pg_catalog.sha256(
            pg_catalog.convert_to(
              COALESCE(
                string_agg(
                  function_acl_rows.canonical,
                  E'\n'
                  ORDER BY function_acl_rows.identity
                ),
                ''
              ),
              'UTF8'
            )
          ),
          'hex'
        )
      )
      FROM function_acl_rows
    )
  )
);

RESET ROLE;
