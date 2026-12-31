/**
 * Adds explicit, tenant-controlled write authorization to each uConnector
 * connection. Reads remain governed by verified connection health. A write
 * authorization revision lets proposals fail closed when a user disables or
 * re-enables writes after preview or confirmation.
 */

import { sql, type Kysely } from 'kysely'

export const migrationSql = `
SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '30s';

ALTER TABLE public.uconnector_connection
  ADD COLUMN IF NOT EXISTS writes_enabled BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS write_authorization_revision INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS writes_enabled_at TIMESTAMPTZ NULL,
  ADD COLUMN IF NOT EXISTS writes_enabled_by UUID NULL;

ALTER TABLE public.uconnector_connection
  DROP CONSTRAINT IF EXISTS uconnector_connection_write_authorization_check;

ALTER TABLE public.uconnector_connection
  ADD CONSTRAINT uconnector_connection_write_authorization_check CHECK (
    write_authorization_revision >= 0
    AND (
      (writes_enabled = FALSE AND writes_enabled_at IS NULL AND writes_enabled_by IS NULL)
      OR
      (writes_enabled = TRUE AND writes_enabled_at IS NOT NULL AND writes_enabled_by IS NOT NULL)
    )
  );

COMMENT ON COLUMN public.uconnector_connection.writes_enabled IS
  'Explicit tenant authorization for governed external writes. Reads do not depend on this flag.';
COMMENT ON COLUMN public.uconnector_connection.write_authorization_revision IS
  'Monotonic authorization revision frozen into governed write proposals and revalidated before dispatch.';
COMMENT ON COLUMN public.uconnector_connection.writes_enabled_at IS
  'Timestamp of the current explicit write authorization.';
COMMENT ON COLUMN public.uconnector_connection.writes_enabled_by IS
  'Tenant user who enabled the current write authorization.';
`

export const rollbackSql = `
SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '30s';

DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM public.uconnector_connection WHERE writes_enabled = TRUE
  ) THEN
    RAISE EXCEPTION USING
      ERRCODE = '23514',
      MESSAGE = 'Cannot remove uConnector write authorization while a connection has writes enabled';
  END IF;
END
$$;

ALTER TABLE public.uconnector_connection
  DROP CONSTRAINT IF EXISTS uconnector_connection_write_authorization_check,
  DROP COLUMN IF EXISTS writes_enabled_by,
  DROP COLUMN IF EXISTS writes_enabled_at,
  DROP COLUMN IF EXISTS write_authorization_revision,
  DROP COLUMN IF EXISTS writes_enabled;
`

export async function up(db: Kysely<unknown>): Promise<void> {
  await db.transaction().execute(async (trx) => {
    await sql.raw(migrationSql).execute(trx)
  })
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await db.transaction().execute(async (trx) => {
    await sql.raw(rollbackSql).execute(trx)
  })
}
