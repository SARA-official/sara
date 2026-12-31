/**
 * Migration: Version E canonical AI Employee runtime
 *
 * Historical rows retain their original version identifiers. This migration
 * changes insertion defaults only; guarded live-work reconciliation is handled
 * by the explicit agent-loop:reconcile-version-e command.
 */

import { sql, type Kysely } from 'kysely'

export const migrationSql = `
ALTER TABLE IF EXISTS public.task
  ALTER COLUMN agent_loop_version SET DEFAULT 'v2_E';

ALTER TABLE IF EXISTS public.agent_session
  ALTER COLUMN agent_loop_version SET DEFAULT 'v2_E';

ALTER TABLE IF EXISTS public.agent_session_run
  ALTER COLUMN agent_loop_version SET DEFAULT 'v2_E';

ALTER TABLE IF EXISTS public.action_log
  ALTER COLUMN agent_loop_version SET DEFAULT 'v2_E';

ALTER TABLE IF EXISTS public.ai_employee_task_trigger
  ALTER COLUMN agent_loop_version SET DEFAULT 'v2_E';

ALTER TABLE IF EXISTS public.ai_chore
  ALTER COLUMN agent_loop_version SET DEFAULT 'v2_E';

ALTER TABLE IF EXISTS public.chat_threads
  ALTER COLUMN agent_loop_version SET DEFAULT 'v2_E';
`

export const rollbackSql = `
ALTER TABLE IF EXISTS public.task
  ALTER COLUMN agent_loop_version SET DEFAULT 'legacy_A';

ALTER TABLE IF EXISTS public.agent_session
  ALTER COLUMN agent_loop_version SET DEFAULT 'legacy_A';

ALTER TABLE IF EXISTS public.agent_session_run
  ALTER COLUMN agent_loop_version SET DEFAULT 'legacy_A';

ALTER TABLE IF EXISTS public.action_log
  ALTER COLUMN agent_loop_version SET DEFAULT 'legacy_A';

ALTER TABLE IF EXISTS public.ai_employee_task_trigger
  ALTER COLUMN agent_loop_version SET DEFAULT 'legacy_A';

ALTER TABLE IF EXISTS public.ai_chore
  ALTER COLUMN agent_loop_version SET DEFAULT 'v2_D';

ALTER TABLE IF EXISTS public.chat_threads
  ALTER COLUMN agent_loop_version DROP DEFAULT;
`

export async function up(db: Kysely<any>): Promise<void> {
  await sql.raw(migrationSql).execute(db)
}

export async function down(db: Kysely<any>): Promise<void> {
  await sql.raw(rollbackSql).execute(db)
}
