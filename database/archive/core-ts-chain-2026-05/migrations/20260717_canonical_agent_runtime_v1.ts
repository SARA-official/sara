/**
 * Migration: one canonical agent runtime.
 *
 * The previously applied cutover migration remains immutable. This migration
 * normalizes persisted runtime ownership and tenant model bindings so active
 * code no longer needs a lettered runtime identity.
 */

import { sql, type Kysely } from 'kysely'

const LOOP_TABLES = [
  'task',
  'agent_session_run',
  'action_log',
  'ai_employee_task_trigger',
  'chat_threads',
  'chat_turn',
] as const

export const migrationSql = `
ALTER TABLE IF EXISTS public.agent_session
  ALTER COLUMN agent_loop_version SET DEFAULT 'canonical';

-- Several historical runtimes can own sessions for the same logical source.
-- Promote exactly one preferred session and retain the others as audit history
-- instead of violating the source-identity uniqueness constraint.
WITH ranked_sessions AS (
  SELECT
    id,
    ROW_NUMBER() OVER (
      PARTITION BY tenant_id, session_type, source_entity_type, source_entity_id, agent_id
      ORDER BY
        CASE agent_loop_version
          WHEN 'canonical' THEN 0
          WHEN 'v2_E' THEN 1
          WHEN 'v2_D' THEN 2
          WHEN 'v2_C' THEN 3
          WHEN 'v2_B' THEN 4
          ELSE 5
        END,
        updated_at DESC NULLS LAST,
        created_at DESC NULLS LAST,
        id DESC
    ) AS runtime_rank
  FROM public.agent_session
  WHERE source_entity_type IS NOT NULL
    AND source_entity_id IS NOT NULL
)
UPDATE public.agent_session AS session
SET agent_loop_version = 'canonical'
FROM ranked_sessions AS ranked
WHERE session.id = ranked.id
  AND ranked.runtime_rank = 1
  AND session.agent_loop_version IS DISTINCT FROM 'canonical';

UPDATE public.agent_session
SET agent_loop_version = 'canonical'
WHERE (source_entity_type IS NULL OR source_entity_id IS NULL)
  AND agent_loop_version IS DISTINCT FROM 'canonical';

${LOOP_TABLES.map(
  (table) => `ALTER TABLE IF EXISTS public.${table}
  ALTER COLUMN agent_loop_version SET DEFAULT 'canonical';

UPDATE public.${table}
SET agent_loop_version = 'canonical'
WHERE agent_loop_version IS DISTINCT FROM 'canonical';`
).join('\n\n')}

DO $canonicalize_optional_ai_chore$
BEGIN
  IF to_regclass('public.ai_chore') IS NOT NULL THEN
    EXECUTE 'ALTER TABLE public.ai_chore ALTER COLUMN agent_loop_version SET DEFAULT ''canonical''';
    EXECUTE 'UPDATE public.ai_chore SET agent_loop_version = ''canonical'' WHERE agent_loop_version IS DISTINCT FROM ''canonical''';
  END IF;
END
$canonicalize_optional_ai_chore$;

UPDATE public.ai_runtime_profile
SET profile_key = 'canonical_agent.' || split_part(profile_key, '.', 2),
    label = regexp_replace(label, '^.*? (Tool Intent|Relationship)', 'Canonical agent runtime \\1'),
    updated_at = NOW()
WHERE split_part(profile_key, '.', 2) IN ('tool_intent_normalizer', 'relationship_research')
  AND profile_key NOT LIKE 'canonical_agent.%';

UPDATE public.ai_runtime_profile_binding
SET runtime_key = 'canonical_agent.' || split_part(runtime_key, '.', 2),
    updated_at = NOW()
WHERE split_part(runtime_key, '.', 2) IN (
  'chat',
  'tool_intent_normalizer',
  'relationship_research'
)
  AND runtime_key NOT LIKE 'canonical_agent.%';
`

export const rollbackSql = `
ALTER TABLE IF EXISTS public.agent_session
  ALTER COLUMN agent_loop_version DROP DEFAULT;

${LOOP_TABLES.map(
  (table) => `ALTER TABLE IF EXISTS public.${table}
  ALTER COLUMN agent_loop_version DROP DEFAULT;`
).join('\n\n')}

DO $rollback_optional_ai_chore$
BEGIN
  IF to_regclass('public.ai_chore') IS NOT NULL THEN
    EXECUTE 'ALTER TABLE public.ai_chore ALTER COLUMN agent_loop_version DROP DEFAULT';
  END IF;
END
$rollback_optional_ai_chore$;
`

export async function up(db: Kysely<any>): Promise<void> {
  await sql.raw(migrationSql).execute(db)
}

export async function down(db: Kysely<any>): Promise<void> {
  await sql.raw(rollbackSql).execute(db)
}
