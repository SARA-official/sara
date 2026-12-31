import { Kysely, PostgresDialect, sql, type Transaction } from 'kysely'
import pg from 'pg'

import { tenantContextProof } from '../config/tenant-context-pool'
import type { Database } from '../config/database'
import {
  ATOMIC_UNIT_FINGERPRINT_WRAPPING_KEY_VERSION_V2,
  createAtomicUnitFingerprintRuntime,
} from '../services/atomic-units/AtomicUnitRuntimeFactory'

const usage = [
  'Usage: pnpm -C apps/core exec tsx src/scripts/rewrap-atomic-unit-fingerprint-keys.ts',
  '       [--dry-run | --probe | --execute]',
  'Set SARA_MIGRATION_DATABASE_URL to the maintenance connection for the target database.',
  'Dry run (default): count all rows by wrapping-key version. No KEK is needed.',
  '--probe: decrypt each existing row through the fingerprint service and report counts.',
  '--execute: rewrap every existing row to platform-v2 and verify its fingerprint is unchanged.',
].join('\n')

type Mode = '--dry-run' | '--probe' | '--execute'

async function run(transaction: Transaction<Database>, mode: Mode) {
  // The maintenance login inventories metadata only. If RLS would hide rows, PostgreSQL
  // rejects the census instead of returning an incomplete total.
  await sql`SET LOCAL row_security = off`.execute(transaction)
  const keys = await transaction
    .withSchema('public')
    .selectFrom('atomic_unit_tenant_fingerprint_key')
    .select(['tenant_id', 'wrap_key_version'])
    .orderBy('tenant_id')
    .execute()

  if (mode === '--dry-run') {
    const counts = new Map<string, number>()
    for (const { wrap_key_version: version } of keys) {
      counts.set(version, (counts.get(version) ?? 0) + 1)
    }
    return { total: keys.length, byWrappingKeyVersion: Object.fromEntries(counts) }
  }

  // Every key operation uses the same restricted role and tenant check as Core.
  await sql`SET LOCAL row_security = on`.execute(transaction)
  await sql`SET LOCAL ROLE sara_app`.execute(transaction)
  const { fingerprints } = createAtomicUnitFingerprintRuntime(transaction)
  let readable = 0

  for (const { tenant_id: tenantId } of keys) {
    await sql`
      SELECT set_config('app.tenant_id', ${tenantId}, true),
             set_config('app.user_id', '', true),
             set_config('app.tenant_role', '', true),
             set_config('app.is_platform_admin', 'false', true),
             set_config('app.tenant_proof', ${tenantContextProof(tenantId, '', '')}, true)
    `.execute(transaction)

    // This public fingerprint path decrypts and validates the stored envelope without
    // provisioning missing rows or returning key material.
    const checkFingerprint = () =>
      fingerprints.operationOutcomeHash(tenantId, 'atomic-unit-fingerprint-key-rewrap')
    if (mode === '--probe') {
      try {
        await checkFingerprint()
        readable++
      } catch {
        // Count every unreadable row without exposing identifiers or key data.
      }
      continue
    }

    const before = await checkFingerprint()
    await fingerprints.rewrapTenantKey(tenantId, ATOMIC_UNIT_FINGERPRINT_WRAPPING_KEY_VERSION_V2)
    const after = await checkFingerprint()
    if (before.value !== after.value || before.keyVersion !== after.keyVersion) {
      throw new Error('Fingerprint changed during key rewrap.')
    }
  }

  if (mode === '--probe') {
    return { total: keys.length, readable, unreadable: keys.length - readable }
  }
  return { total: keys.length, verified: keys.length }
}

async function main(args: string[]) {
  if (args.length === 1 && args[0] === '--help') {
    console.log(usage)
    return
  }
  const mode = args[0] ?? '--dry-run'
  if (args.length > 1 || (mode !== '--dry-run' && mode !== '--probe' && mode !== '--execute')) {
    console.error(usage)
    process.exitCode = 2
    return
  }

  const connectionString = process.env.SARA_MIGRATION_DATABASE_URL?.trim()
  if (!connectionString) {
    console.error('SARA_MIGRATION_DATABASE_URL is required.')
    process.exitCode = 1
    return
  }

  const db = new Kysely<Database>({
    dialect: new PostgresDialect({ pool: new pg.Pool({ connectionString }) }),
  })
  try {
    const result = await db
      .transaction()
      .setAccessMode(mode === '--execute' ? 'read write' : 'read only')
      .setIsolationLevel('repeatable read')
      .execute((transaction) => run(transaction, mode))
    console.log(JSON.stringify(result))
    if ((result.unreadable ?? 0) > 0) process.exitCode = 1
  } finally {
    await db.destroy()
  }
}

void main(process.argv.slice(2)).catch(() => {
  console.error(
    'Fingerprint key operation failed. Check the database role, KEK configuration and concurrent changes.'
  )
  process.exitCode = 1
})
