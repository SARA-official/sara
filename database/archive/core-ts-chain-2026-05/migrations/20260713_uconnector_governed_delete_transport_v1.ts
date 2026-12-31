/**
 * Adds the provider-neutral DELETE transport vocabulary required by governed
 * Tool Broker writes. This migration does not enable a capability, authorize a
 * tenant, create a proposal, or execute an external mutation.
 */

import { sql, type Kysely } from 'kysely'

export const migrationSql = `
SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '30s';

ALTER TABLE public.uconnector_operation_binding
  DROP CONSTRAINT IF EXISTS uconnector_operation_binding_role_check,
  DROP CONSTRAINT IF EXISTS uconnector_operation_binding_method_check,
  DROP CONSTRAINT IF EXISTS uconnector_operation_binding_role_method_check;

ALTER TABLE public.uconnector_operation_binding
  ADD CONSTRAINT uconnector_operation_binding_role_check CHECK (
    operation_role IN ('list', 'get', 'create', 'update', 'comment', 'delete')
  ),
  ADD CONSTRAINT uconnector_operation_binding_method_check CHECK (
    method IN ('GET', 'POST', 'PUT', 'PATCH', 'DELETE')
  ),
  ADD CONSTRAINT uconnector_operation_binding_role_method_check CHECK (
    (operation_role IN ('list', 'get') AND method = 'GET')
    OR (operation_role IN ('create', 'update', 'comment') AND method IN ('POST', 'PUT', 'PATCH'))
    OR (operation_role = 'delete' AND method = 'DELETE')
  ) NOT VALID;

ALTER TABLE public.uconnector_write_request
  DROP CONSTRAINT IF EXISTS uconnector_write_request_role_check,
  DROP CONSTRAINT IF EXISTS uconnector_write_request_delete_target_check;

ALTER TABLE public.uconnector_write_request
  ADD CONSTRAINT uconnector_write_request_role_check CHECK (
    operation_role IN ('create', 'update', 'comment', 'delete')
  ),
  ADD CONSTRAINT uconnector_write_request_delete_target_check CHECK (
    operation_role <> 'delete' OR target_external_id IS NOT NULL
  );

ALTER TABLE public.uconnector_operation_binding ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.uconnector_operation_binding FORCE ROW LEVEL SECURITY;
ALTER TABLE public.uconnector_write_request ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.uconnector_write_request FORCE ROW LEVEL SECURITY;
`

export const rollbackSql = `
SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '30s';

DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM public.uconnector_operation_binding
    WHERE operation_role = 'delete' OR method = 'DELETE'
  ) OR EXISTS (
    SELECT 1 FROM public.uconnector_write_request
    WHERE operation_role = 'delete'
  ) THEN
    RAISE EXCEPTION USING
      ERRCODE = '23514',
      MESSAGE = 'Cannot roll back governed DELETE transport while DELETE bindings or requests exist';
  END IF;
END
$$;

ALTER TABLE public.uconnector_operation_binding
  DROP CONSTRAINT IF EXISTS uconnector_operation_binding_role_check,
  DROP CONSTRAINT IF EXISTS uconnector_operation_binding_method_check,
  DROP CONSTRAINT IF EXISTS uconnector_operation_binding_role_method_check;

ALTER TABLE public.uconnector_operation_binding
  ADD CONSTRAINT uconnector_operation_binding_role_check CHECK (
    operation_role IN ('list', 'get', 'create', 'update', 'comment')
  ),
  ADD CONSTRAINT uconnector_operation_binding_method_check CHECK (
    method IN ('GET', 'POST', 'PUT', 'PATCH')
  );

ALTER TABLE public.uconnector_write_request
  DROP CONSTRAINT IF EXISTS uconnector_write_request_role_check,
  DROP CONSTRAINT IF EXISTS uconnector_write_request_delete_target_check;

ALTER TABLE public.uconnector_write_request
  ADD CONSTRAINT uconnector_write_request_role_check CHECK (
    operation_role IN ('create', 'update', 'comment')
  );

ALTER TABLE public.uconnector_operation_binding ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.uconnector_operation_binding FORCE ROW LEVEL SECURITY;
ALTER TABLE public.uconnector_write_request ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.uconnector_write_request FORCE ROW LEVEL SECURITY;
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
