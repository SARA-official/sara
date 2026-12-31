import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { sql, type Kysely } from 'kysely'

const migrationPath = join(
  __dirname,
  '../../../../supabase/migrations/20260717122000_tenant_prompt_governance.sql'
)

export const migrationSql = readFileSync(migrationPath, 'utf8')

/**
 * Forward compensation, not a return to global prompt ownership.
 *
 * If activation must be rolled back, Core's prompt routes remain quarantined
 * and this compensation removes normal runtime access. Tenant columns, tenant
 * ownership, composite integrity constraints, and data are intentionally kept.
 */
export const rollbackSql = `
DO $$
DECLARE
  target_table text;
  policy_record record;
BEGIN
  FOREACH target_table IN ARRAY ARRAY[
    'prompt_profiles',
    'system_prompts',
    'ai_modes',
    'ai_mode_versions'
  ] LOOP
    FOR policy_record IN
      SELECT policyname
      FROM pg_policies
      WHERE schemaname = 'public' AND tablename = target_table
    LOOP
      EXECUTE format('DROP POLICY %I ON public.%I', policy_record.policyname, target_table);
    END LOOP;

    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'sara_app') THEN
      EXECUTE format('REVOKE ALL ON public.%I FROM sara_app', target_table);
    END IF;
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
      EXECUTE format('REVOKE ALL ON public.%I FROM authenticated', target_table);
    END IF;

    EXECUTE format(
      'CREATE POLICY privileged_only ON public.%I FOR ALL TO public USING (CURRENT_USER = ANY (ARRAY[''postgres''::name, ''service_role''::name, ''supabase_admin''::name, ''supabase_auth_admin''::name])) WITH CHECK (CURRENT_USER = ANY (ARRAY[''postgres''::name, ''service_role''::name, ''supabase_admin''::name, ''supabase_auth_admin''::name]))',
      target_table
    );
  END LOOP;
END $$;
`

export async function up(db: Kysely<unknown>): Promise<void> {
  await sql.raw(migrationSql).execute(db)
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql.raw(rollbackSql).execute(db)
}
