import { Client } from 'pg'
import { env } from '../config/env'
import { databaseSslOptions } from '../config/database-runtime'

interface Finding {
  check: string
  severity: 'critical' | 'warning'
  table_name?: string
  details: string
}

function formatFinding(finding: Finding): string {
  const table = finding.table_name ? ` ${finding.table_name}` : ''
  return `[${finding.severity}] ${finding.check}${table}: ${finding.details}`
}

async function main() {
  const client = new Client({
    connectionString: env.DATABASE_URL,
    ssl: databaseSslOptions(env.DATABASE_URL),
  })

  await client.connect()

  const findings: Finding[] = []

  const appRole = await client.query<{
    rolname: string
    rolsuper: boolean
    rolbypassrls: boolean
    rolcanlogin: boolean
  }>(`
    SELECT rolname, rolsuper, rolbypassrls, rolcanlogin
    FROM pg_roles
    WHERE rolname = 'sara_app'
  `)

  if (appRole.rowCount === 0) {
    findings.push({
      check: 'app-role',
      severity: 'critical',
      details: 'sara_app role does not exist',
    })
  } else {
    const [role] = appRole.rows
    if (role.rolsuper || role.rolbypassrls) {
      findings.push({
        check: 'app-role',
        severity: 'critical',
        details: `sara_app must not be superuser or BYPASSRLS; rolsuper=${role.rolsuper} rolbypassrls=${role.rolbypassrls}`,
      })
    }
  }

  const tenantRls = await client.query<{
    table_name: string
    relrowsecurity: boolean
    relforcerowsecurity: boolean
  }>(`
    SELECT c.oid::regclass::text AS table_name, c.relrowsecurity, c.relforcerowsecurity
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    JOIN information_schema.columns col
      ON col.table_schema = n.nspname
     AND col.table_name = c.relname
     AND col.column_name = 'tenant_id'
    WHERE n.nspname = 'public'
      AND c.relkind IN ('r', 'p')
      AND (NOT c.relrowsecurity OR NOT c.relforcerowsecurity)
    ORDER BY c.oid::regclass::text
  `)

  for (const row of tenantRls.rows) {
    findings.push({
      check: 'tenant-rls',
      severity: 'critical',
      table_name: row.table_name,
      details: `tenant table must have RLS and FORCE RLS; rls=${row.relrowsecurity} force=${row.relforcerowsecurity}`,
    })
  }

  const tenantGrants = await client.query<{
    table_name: string
    grants: string
  }>(`
    SELECT
      c.oid::regclass::text AS table_name,
      string_agg(DISTINCT tp.grantee || ':' || tp.privilege_type, ', ' ORDER BY tp.grantee || ':' || tp.privilege_type) AS grants
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    JOIN information_schema.columns col
      ON col.table_schema = n.nspname
     AND col.table_name = c.relname
     AND col.column_name = 'tenant_id'
    JOIN information_schema.table_privileges tp
      ON tp.table_schema = n.nspname
     AND tp.table_name = c.relname
     AND tp.grantee IN ('anon', 'authenticated')
    WHERE n.nspname = 'public'
      AND c.relkind IN ('r', 'p')
    GROUP BY c.oid::regclass::text
    ORDER BY c.oid::regclass::text
  `)

  for (const row of tenantGrants.rows) {
    findings.push({
      check: 'tenant-direct-grants',
      severity: 'critical',
      table_name: row.table_name,
      details: `tenant table has direct anon/auth grants: ${row.grants}`,
    })
  }

  const anyTableGrants = await client.query<{
    table_name: string
    grants: string
  }>(`
    SELECT
      c.oid::regclass::text AS table_name,
      string_agg(DISTINCT tp.grantee || ':' || tp.privilege_type, ', ' ORDER BY tp.grantee || ':' || tp.privilege_type) AS grants
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    JOIN information_schema.table_privileges tp
      ON tp.table_schema = n.nspname
     AND tp.table_name = c.relname
     AND tp.grantee IN ('anon', 'authenticated')
    WHERE n.nspname = 'public'
      AND c.relkind IN ('r', 'p')
    GROUP BY c.oid::regclass::text
    ORDER BY c.oid::regclass::text
  `)

  for (const row of anyTableGrants.rows) {
    findings.push({
      check: 'public-direct-grants',
      severity: 'warning',
      table_name: row.table_name,
      details: `public-schema table still has direct anon/auth grants: ${row.grants}`,
    })
  }

  const derivedTenantTables = await client.query<{
    table_name: string
    relrowsecurity: boolean
    relforcerowsecurity: boolean
    anon_auth_grants: string | null
  }>(`
    WITH target(table_name) AS (
      VALUES
        ('agent_events'),
        ('agent_model_config'),
        ('agent_steps'),
        ('agent_team_membership'),
        ('agent_todos'),
        ('ai_knowledge_embedding_batch_segment'),
        ('asset_derivatives'),
        ('asset_entity_links'),
        ('asset_folder_map'),
        ('asset_sources'),
        ('asset_tag_map'),
        ('asset_text'),
        ('asset_versions'),
        ('automation_action'),
        ('automation_aggregation'),
        ('automation_compiled'),
        ('automation_dedup'),
        ('automation_destination'),
        ('automation_filter'),
        ('automation_graph'),
        ('automation_guard'),
        ('automation_run_item'),
        ('automation_trigger'),
        ('calendar_attendee'),
        ('chat_message_attachments'),
        ('chat_messages'),
        ('chat_threads'),
        ('company_hats'),
        ('email_message_container'),
        ('external_contact_point_link'),
        ('external_container_state'),
        ('initiative_goal_current'),
        ('initiative_stakeholder'),
        ('initiative_tag'),
        ('integration_secret'),
        ('interaction_participant'),
        ('sync_item'),
        ('team_routing'),
        ('thread_participant')
    )
    SELECT
      t.table_name,
      c.relrowsecurity,
      c.relforcerowsecurity,
      string_agg(DISTINCT tp.grantee || ':' || tp.privilege_type, ', ' ORDER BY tp.grantee || ':' || tp.privilege_type)
        FILTER (WHERE tp.grantee IN ('anon', 'authenticated')) AS anon_auth_grants
    FROM target t
    JOIN pg_class c ON c.relname = t.table_name
    JOIN pg_namespace n ON n.oid = c.relnamespace AND n.nspname = 'public'
    LEFT JOIN information_schema.table_privileges tp
      ON tp.table_schema = n.nspname
     AND tp.table_name = c.relname
    WHERE c.relkind IN ('r', 'p')
    GROUP BY t.table_name, c.relrowsecurity, c.relforcerowsecurity
    ORDER BY t.table_name
  `)

  for (const row of derivedTenantTables.rows) {
    if (!row.relrowsecurity || !row.relforcerowsecurity || row.anon_auth_grants) {
      findings.push({
        check: 'derived-tenant-rls',
        severity: 'critical',
        table_name: row.table_name,
        details: `derived tenant-data table must have FORCE RLS and no anon/auth grants; rls=${row.relrowsecurity} force=${row.relforcerowsecurity} grants=${row.anon_auth_grants ?? '-'}`,
      })
    }
  }

  const privilegedOnlyPolicyTargets = await client.query<{
    table_name: string
  }>(`
    SELECT DISTINCT privileged.tablename AS table_name
    FROM pg_policies privileged
    JOIN pg_class c ON c.relname = privileged.tablename
    JOIN pg_namespace n ON n.oid = c.relnamespace AND n.nspname = privileged.schemaname
    WHERE privileged.schemaname = 'public'
      AND privileged.policyname = 'privileged_only'
      AND c.relkind IN ('r', 'p')
      AND NOT EXISTS (
        SELECT 1
        FROM pg_policies app_policy
        WHERE app_policy.schemaname = privileged.schemaname
          AND app_policy.tablename = privileged.tablename
          AND app_policy.roles::text[] && ARRAY['sara_app', 'public']
          AND (
            app_policy.policyname = 'sara_app_indirect_tenant_isolation'
            OR app_policy.policyname LIKE 'sara_app_%'
            OR app_policy.policyname LIKE '%_app_tenant_scope'
          )
      )
    ORDER BY privileged.tablename
  `)

  for (const row of privilegedOnlyPolicyTargets.rows) {
    findings.push({
      check: 'privileged-only-sara-app-policy',
      severity: 'critical',
      table_name: row.table_name,
      details: 'table has privileged_only but no matching sara_app policy',
    })
  }

  const sensitiveGlobals = await client.query<{
    table_name: string
    relrowsecurity: boolean
    relforcerowsecurity: boolean
    anon_auth_grants: string | null
  }>(`
    WITH target(table_name) AS (
      VALUES
        ('integration_oauth_client_config'),
        ('object_field_definition'),
        ('object_schema_profile'),
        ('context_pack_recipe'),
        ('relationship_type_definition')
    )
    SELECT
      t.table_name,
      c.relrowsecurity,
      c.relforcerowsecurity,
      string_agg(DISTINCT tp.grantee || ':' || tp.privilege_type, ', ' ORDER BY tp.grantee || ':' || tp.privilege_type)
        FILTER (WHERE tp.grantee IN ('anon', 'authenticated')) AS anon_auth_grants
    FROM target t
    LEFT JOIN pg_class c ON c.relname = t.table_name
    LEFT JOIN pg_namespace n ON n.oid = c.relnamespace AND n.nspname = 'public'
    LEFT JOIN information_schema.table_privileges tp
      ON tp.table_schema = 'public'
     AND tp.table_name = t.table_name
    GROUP BY t.table_name, c.relrowsecurity, c.relforcerowsecurity
    ORDER BY t.table_name
  `)

  for (const row of sensitiveGlobals.rows) {
    if (!row.relrowsecurity || !row.relforcerowsecurity || row.anon_auth_grants) {
      findings.push({
        check: 'sensitive-global',
        severity: 'critical',
        table_name: row.table_name,
        details: `expected FORCE RLS and no anon/auth grants; rls=${row.relrowsecurity} force=${row.relforcerowsecurity} grants=${row.anon_auth_grants ?? '-'}`,
      })
    }
  }

  const unsafeViews = await client.query<{
    view_name: string
    reloptions: string[] | null
  }>(`
    SELECT c.oid::regclass::text AS view_name, c.reloptions
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public'
      AND c.relkind = 'v'
      AND NOT (c.oid = to_regclass('public.atomic_unit_blocked_ref_use_v1')
        AND coalesce(c.reloptions, ARRAY[]::text[]) @> ARRAY['security_barrier=true']
        AND pg_get_userbyid(c.relowner) = 'sara_migration_admin'
        AND NOT has_table_privilege('anon', c.oid, 'SELECT')
        AND NOT has_table_privilege('authenticated', c.oid, 'SELECT')
        AND NOT has_table_privilege('service_role', c.oid, 'SELECT'))
      AND NOT (coalesce(c.reloptions, ARRAY[]::text[]) @> ARRAY['security_invoker=true'])
    ORDER BY c.oid::regclass::text
  `)

  for (const row of unsafeViews.rows) {
    findings.push({
      check: 'view-security-invoker',
      severity: 'critical',
      table_name: row.view_name,
      details:
        'public views must use security_invoker=true so underlying table RLS is not bypassed',
    })
  }

  await client.end()

  if (findings.length === 0) {
    console.log('DB isolation audit passed.')
    return
  }

  for (const finding of findings) {
    console.log(formatFinding(finding))
  }

  if (findings.some((finding) => finding.severity === 'critical')) {
    process.exitCode = 1
  }
}

main().catch((error) => {
  console.error(error)
  process.exit(1)
})
