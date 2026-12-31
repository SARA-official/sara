import { readKnowledge } from '../db/repositories/knowledgeRead'
import { resolve } from 'node:path'

import dotenv from 'dotenv'
import { Pool } from 'pg'

/**
 * One-off metadata backfill: every live email Atomic Unit carried the
 * EXTRACTION day in `observed_at` (all 54 units on 2026-09-01) instead of the SOURCE time of the
 * mail the statement comes from (sent 2024-06-05..2026-08-31). The materialization fix writes the
 * source time for new units; this script corrects the existing rows in place.
 *
 * Why a narrow UPDATE instead of a service: `atomic_unit` rows are app-immutable by design
 * (`sara_app` holds SELECT/INSERT only, the Kysely column type forbids updates), so no canonical
 * mutation path exists — deliberately. This is a metadata correction, not a semantic mutation:
 * `observed_at` is NOT part of the semantic fingerprint (see
 * `AtomicUnitFingerprintService.semanticFingerprint` — subject, scope, label, value, qualifiers,
 * validity only), so dedupe identity, heads, and evidence rows are untouched, and
 * delete/recreate would destroy assessment and head lineage for nothing. The script therefore
 * runs on the maintenance connection (`SARA_MIGRATION_DATABASE_URL` / `ADMIN_DATABASE_URL`, or
 * the local supabase admin URL when the app URL points at the local cluster).
 *
 * Provenance: unit -> atomic_unit_evidence -> object_ref (object_type='email_message') ->
 * email_message, source time = COALESCE(sent_at, received_at, ingested_at) — the same expression
 * the fixed materialization path writes. Only units citing exactly ONE distinct source message
 * are touched; anything else is reported and skipped.
 *
 * Report mode (default) prints every count and a sample without writing; `--live` applies the
 * UPDATE. Idempotent: the predicate is `observed_at IS DISTINCT FROM source_time`, so a second
 * live run updates 0 rows. Positive control: the run fails (exit 1) when no email unit maps to a
 * source mail at all — a zero that would otherwise silently approve a broken join.
 *
 * Usage (from apps/core):
 *   pnpm exec tsx src/scripts/atomic-units-backfill-email-observed-at.ts [--live] [--tenant-id <uuid>]
 */
dotenv.config({ path: resolve(process.cwd(), '../../.env'), override: false, quiet: true })
dotenv.config({ path: resolve(process.cwd(), '../../.env.local'), override: false, quiet: true })

const LOCAL_SUPABASE_ADMIN_DATABASE_URL = 'postgresql://postgres:postgres@127.0.0.1:54322/postgres'

function adminDatabaseUrl(): string {
  const explicit =
    process.env.SARA_MIGRATION_DATABASE_URL?.trim() || process.env.ADMIN_DATABASE_URL?.trim()
  if (explicit) return explicit
  const appUrl = process.env.DATABASE_URL ?? ''
  if (appUrl.includes('@127.0.0.1:54322/') || appUrl.includes('@localhost:54322/')) {
    return LOCAL_SUPABASE_ADMIN_DATABASE_URL
  }
  throw new Error(
    'No maintenance connection: set SARA_MIGRATION_DATABASE_URL or ADMIN_DATABASE_URL ' +
      '(sara_app cannot UPDATE atomic_unit by design).'
  )
}

function option(name: string): string | null {
  const index = process.argv.indexOf(name)
  return index >= 0 ? (process.argv[index + 1]?.trim() ?? null) : null
}

/** unit -> its single source mail's time; `messages` counts DISTINCT cited source messages. */
const MAPPING_SQL = `
  SELECT u.id AS unit_id,
         u.tenant_id,
         u.observed_at,
         count(DISTINCT r.object_id) AS messages,
         min(COALESCE(m.sent_at, m.received_at, m.ingested_at)) AS source_time
  FROM ${readKnowledge('unit').qualified} u
  JOIN ${readKnowledge('evidence').qualified} e
    ON e.tenant_id = u.tenant_id AND e.unit_id = u.id
  JOIN public.object_ref r
    ON r.tenant_id = e.tenant_id AND r.id = e.evidence_object_ref_id
   AND r.object_type = 'email_message'
  JOIN public.email_message m
    ON m.tenant_id = u.tenant_id AND m.id = r.object_id::uuid
  WHERE u.label_key LIKE 'email.%'
    AND ($1::uuid IS NULL OR u.tenant_id = $1::uuid)
  GROUP BY u.id, u.tenant_id, u.observed_at
`

async function main(): Promise<void> {
  if (process.argv.includes('--help')) {
    process.stdout.write(
      'Usage: pnpm exec tsx src/scripts/atomic-units-backfill-email-observed-at.ts ' +
        '[--live] [--tenant-id <uuid>]\n' +
        '  Report mode prints the mapping and counts without writing; --live applies the UPDATE.\n'
    )
    return
  }
  const live = process.argv.includes('--live')
  const tenantId = option('--tenant-id')
  if (tenantId && !/^[0-9a-f-]{36}$/i.test(tenantId)) throw new Error('--tenant-id must be a UUID')

  const pool = new Pool({ connectionString: adminDatabaseUrl(), max: 1 })
  try {
    const totalResult = await pool.query(
      `SELECT count(*)::int AS total FROM ${readKnowledge('unit').qualified} u
       WHERE u.label_key LIKE 'email.%' AND ($1::uuid IS NULL OR u.tenant_id = $1::uuid)`,
      [tenantId]
    )
    const total: number = totalResult.rows[0].total
    const mapping = await pool.query<{
      unit_id: string
      tenant_id: string
      observed_at: Date | null
      messages: string
      source_time: Date | null
    }>(MAPPING_SQL, [tenantId])

    const ambiguous = mapping.rows.filter((row) => Number(row.messages) !== 1)
    const unmapped = total - mapping.rows.length
    const eligible = mapping.rows.filter(
      (row) => Number(row.messages) === 1 && row.source_time !== null
    )
    const pending = eligible.filter(
      (row) => (row.observed_at?.getTime() ?? -1) !== row.source_time!.getTime()
    )
    const alreadyCorrect = eligible.length - pending.length

    process.stdout.write(
      `email units total:            ${total}\n` +
        `mapped to a source mail:      ${mapping.rows.length}\n` +
        `unmapped (no email evidence): ${unmapped}\n` +
        `ambiguous (>1 source mail):   ${ambiguous.length}\n` +
        `would update:                 ${pending.length}\n` +
        `already carry source time:    ${alreadyCorrect}\n`
    )
    for (const row of pending.slice(0, 5)) {
      process.stdout.write(
        `sample: unit=${row.unit_id} observed_at=${row.observed_at?.toISOString() ?? 'null'} ` +
          `-> source_time=${row.source_time!.toISOString()}\n`
      )
    }
    // Positive control: a run that finds NO email unit joined to a source mail proves nothing
    // about the data — it is the failure mode of a broken join and must not read as success.
    if (total === 0 || mapping.rows.length === 0) {
      process.stdout.write('FAIL positive control: no email unit maps to a source mail.\n')
      process.exitCode = 1
      return
    }
    if (unmapped > 0 || ambiguous.length > 0) {
      process.stdout.write(
        'WARN: unmapped/ambiguous units are skipped; list them with the mapping SQL if needed.\n'
      )
    }
    if (!live) {
      process.stdout.write('report mode: nothing written (use --live to apply).\n')
      return
    }

    const update = await pool.query(
      `WITH mapped AS (${MAPPING_SQL})
       UPDATE public.atomic_unit u
       SET observed_at = mapped.source_time
       FROM mapped
       WHERE u.tenant_id = mapped.tenant_id AND u.id = mapped.unit_id
         AND mapped.messages = 1 AND mapped.source_time IS NOT NULL
         AND u.observed_at IS DISTINCT FROM mapped.source_time`,
      [tenantId]
    )
    process.stdout.write(`updated:                      ${update.rowCount}\n`)
    const distribution = await pool.query(
      `SELECT count(DISTINCT observed_at::date)::int AS distinct_days,
              min(observed_at) AS min_observed, max(observed_at) AS max_observed
       FROM ${readKnowledge('unit').qualified} u
       WHERE u.label_key LIKE 'email.%' AND ($1::uuid IS NULL OR u.tenant_id = $1::uuid)`,
      [tenantId]
    )
    const row = distribution.rows[0]
    process.stdout.write(
      `after: distinct_days=${row.distinct_days} min=${row.min_observed?.toISOString()} ` +
        `max=${row.max_observed?.toISOString()}\n`
    )
    if (update.rowCount !== pending.length) {
      process.stdout.write(
        `WARN: updated ${update.rowCount} != reported pending ${pending.length} ` +
          '(concurrent write between report and update?)\n'
      )
    }
  } finally {
    await pool.end()
  }
}

main().catch((error) => {
  process.stderr.write(`${error instanceof Error ? (error.stack ?? error.message) : error}\n`)
  process.exit(1)
})
