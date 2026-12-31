/**
 * Migration: retain canonical source-address hashes on materialized Atomic Unit derivations.
 *
 * The original shadow-foundation migration retained this identity on candidates but omitted it
 * from materialized derivation rows. This additive compatibility migration fails closed when
 * legacy rows cannot be backfilled exactly; it never invents a lineage identity.
 */

import { sql, type Kysely } from 'kysely'

export const migrationSql = `
SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '30s';

ALTER TABLE public.atomic_unit_derivation_source
  ADD COLUMN IF NOT EXISTS canonical_address_hash BYTEA NULL;

DO $$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM public.atomic_unit_derivation_source
    WHERE canonical_address_hash IS NULL
  ) THEN
    RAISE EXCEPTION USING
      ERRCODE = '23514',
      MESSAGE = 'Atomic Unit derivation rows require an exact canonical-address backfill before migration';
  END IF;
END
$$;

ALTER TABLE public.atomic_unit_derivation_source
  ALTER COLUMN canonical_address_hash SET NOT NULL;

ALTER TABLE public.atomic_unit_derivation_source
  DROP CONSTRAINT IF EXISTS atomic_unit_derivation_hash_check,
  DROP CONSTRAINT IF EXISTS atomic_unit_derivation_identity_unique,
  DROP CONSTRAINT IF EXISTS atomic_unit_derivation_operation_unique;

ALTER TABLE public.atomic_unit_derivation_source
  ADD CONSTRAINT atomic_unit_derivation_hash_check CHECK (
    octet_length(source_hash) = 32 AND octet_length(canonical_address_hash) = 32
  ),
  ADD CONSTRAINT atomic_unit_derivation_identity_unique UNIQUE (
    tenant_id, workspace_key, unit_id, canonical_address_hash,
    source_version, source_hash, consumption_role
  ),
  ADD CONSTRAINT atomic_unit_derivation_operation_unique UNIQUE (
    tenant_id, workspace_key, unit_id, origin_operation_id,
    canonical_address_hash, consumption_role
  );

CREATE INDEX IF NOT EXISTS idx_atomic_unit_derivation_address
  ON public.atomic_unit_derivation_source (
    tenant_id, workspace_key, canonical_address_hash, unit_id, id
  );
`

export const rollbackSql = `
DROP INDEX IF EXISTS public.idx_atomic_unit_derivation_address;

ALTER TABLE public.atomic_unit_derivation_source
  DROP CONSTRAINT IF EXISTS atomic_unit_derivation_hash_check,
  DROP CONSTRAINT IF EXISTS atomic_unit_derivation_identity_unique,
  DROP CONSTRAINT IF EXISTS atomic_unit_derivation_operation_unique;

ALTER TABLE public.atomic_unit_derivation_source
  ADD CONSTRAINT atomic_unit_derivation_hash_check CHECK (octet_length(source_hash) = 32),
  ADD CONSTRAINT atomic_unit_derivation_identity_unique UNIQUE (
    tenant_id, workspace_key, unit_id, source_object_ref_id,
    source_version, source_hash, consumption_role
  ),
  ADD CONSTRAINT atomic_unit_derivation_operation_unique UNIQUE (
    tenant_id, workspace_key, unit_id, origin_operation_id,
    source_object_ref_id, consumption_role
  );

ALTER TABLE public.atomic_unit_derivation_source
  DROP COLUMN IF EXISTS canonical_address_hash;
`

export async function up(db: Kysely<unknown>): Promise<void> {
  await sql.raw(migrationSql).execute(db)
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql.raw(rollbackSql).execute(db)
}
