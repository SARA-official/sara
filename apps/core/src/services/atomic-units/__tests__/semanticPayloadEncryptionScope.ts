import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

import type pg from 'pg'

/**
 * Applies the Database-v0 semantic payload encryption scope to an isolated test database.
 *
 * `database/forward/manifest.json` stops before this segment, so a `--mode baseline` database does
 * not carry it and every Atomic Unit suite that depends on post-v2 behavior fails for reasons that
 * have nothing to do with the code under test. Two of those reasons are measured and distinct:
 *
 * - **Definer visibility.** The Atomic Unit resolvers — `atomic_unit_resolve_object_ref_v1`,
 *   `atomic_unit_object_ref_visible_v1` and their siblings — are SECURITY DEFINER functions the
 *   canonical baseline installs owned by `sara_migration_admin`, a role with neither superuser nor
 *   BYPASSRLS. Every table they read is FORCE ROW LEVEL SECURITY, so forced RLS applies to the
 *   definer itself. The only definer policy a baseline database has is
 *   `memory_firewall_definer_object_ref_select`, whose `USING (pg_trigger_depth() > 0)` denies
 *   every call outside a trigger, so those resolvers return nothing at all. This migration adds the
 *   21 tenant-scoped `semantic_payload_owner_*` policies they need.
 * - **Key-version column type.** This migration converts `value_key_version` and
 *   `qualifiers_key_version` from INTEGER to TEXT. `AtomicUnitPayloadRowCodec` writes a string key
 *   version, so against a baseline database a protected payload insert fails with
 *   `invalid input syntax for type integer`.
 *
 * Applied the way the canonical runner applies a forward migration — one transaction under
 * `SET LOCAL ROLE sara_migration_admin` — so ownership matches what the production chain produced,
 * which is the whole point: a definer owned by a superuser would silently bypass the RLS these
 * suites exist to exercise.
 *
 * Safe for several suites sharing one database. An advisory lock serializes concurrent callers and
 * the applied-check makes it idempotent. Canonical ownership of the one function this migration
 * replaces is restored first, because `AtomicUnitProjectionStore.integration.test.ts` legitimately
 * drops and recreates `atomic_unit_compatibility_record_fence_v2` as the superuser pool role;
 * without that step a later apply fails with "must be owner of function".
 */
const MIGRATION_PATH = resolve(
  process.cwd(),
  '../..',
  'database/forward/migrations/20260801000000_semantic_payload_encryption_scope_v1.sql'
)

const LOCK_KEY = 'sara.atomic-units.semantic-payload-encryption-scope.v1'

/** The one pre-existing function the migration replaces; see the note on ownership above. */
const REPLACED_FUNCTION = 'public.atomic_unit_compatibility_record_fence_v2()'

export async function ensureSemanticPayloadEncryptionScope(pool: pg.Pool): Promise<void> {
  const client = await pool.connect()
  try {
    await client.query('BEGIN')
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1)::bigint)', [LOCK_KEY])

    const applied = await client.query<{ applied: boolean }>(
      `SELECT EXISTS (
         SELECT 1 FROM pg_catalog.pg_attribute
         WHERE attrelid = to_regclass('public.atomic_unit_candidate')
           AND attname = 'value_key_version'
           AND format_type(atttypid, atttypmod) = 'text'
       ) AS applied`
    )
    if (applied.rows[0]?.applied) {
      await client.query('COMMIT')
      return
    }

    await client.query(
      `DO $$
       BEGIN
         IF to_regprocedure('${REPLACED_FUNCTION}') IS NOT NULL THEN
           ALTER FUNCTION ${REPLACED_FUNCTION} OWNER TO sara_migration_admin;
         END IF;
       END
       $$`
    )
    await client.query('SET LOCAL ROLE sara_migration_admin')
    await client.query(readFileSync(MIGRATION_PATH, 'utf8'))
    await client.query('COMMIT')
  } catch (error) {
    await client.query('ROLLBACK')
    throw error
  } finally {
    client.release()
  }
}
