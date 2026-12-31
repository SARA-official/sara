/**
 * Migration: Tool Broker session foreign-key repair v1
 *
 * The original composite session reference used `ON DELETE SET NULL` without a
 * column list. PostgreSQL would then attempt to clear both `tenant_id` and
 * `tool_broker_session_id`, but Broker runs must retain their tenant scope.
 */

import { sql, type Kysely } from 'kysely'

export const migrationSql = `
ALTER TABLE public.tool_broker_run
  DROP CONSTRAINT IF EXISTS tool_broker_run_session_tenant_fkey;
ALTER TABLE public.tool_broker_run
  ADD CONSTRAINT tool_broker_run_session_tenant_fkey
  FOREIGN KEY (tenant_id, tool_broker_session_id)
  REFERENCES public.tool_broker_session (tenant_id, id)
  ON DELETE SET NULL (tool_broker_session_id);
`

export const rollbackSql = `
ALTER TABLE public.tool_broker_run
  DROP CONSTRAINT IF EXISTS tool_broker_run_session_tenant_fkey;
ALTER TABLE public.tool_broker_run
  ADD CONSTRAINT tool_broker_run_session_tenant_fkey
  FOREIGN KEY (tenant_id, tool_broker_session_id)
  REFERENCES public.tool_broker_session (tenant_id, id)
  ON DELETE RESTRICT;
`

export async function up(db: Kysely<any>): Promise<void> {
  await db.transaction().execute(async (trx) => {
    await sql.raw(migrationSql).execute(trx)
  })
}

export async function down(db: Kysely<any>): Promise<void> {
  await db.transaction().execute(async (trx) => {
    await sql.raw(rollbackSql).execute(trx)
  })
}
