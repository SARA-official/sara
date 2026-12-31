/*
 * Proof for plan item 24.5: the additive migration that gives the existing audit journal
 * (public.audit_activity) one nullable jsonb `detail` column, so an all-tenant recovery call can be
 * written as exactly one row with its parameters, affected tenant ids, dry-run flag and outcome.
 *
 *   pnpm test-db run --mode schema-v1 --timeout 600 -- pnpm exec tsx scripts/test-db/prove-recovery-audit-detail.ts
 *
 * Everything runs in rolled-back transactions on the disposable test database (nothing is kept):
 *   1. the column exists on the partitioned parent and on every partition, nullable, jsonb, no default;
 *   2. the migration file re-applied as Flyway runs it (SET ROLE sara_migration_executor, then
 *      sara_migration_admin) after the column was dropped adds it back, within the 2s lock_timeout, and
 *      is idempotent when run again;
 *   3. as sara_app: a row written with detail is readable, a legacy row without detail still inserts
 *      (detail IS NULL), the platform operator sees the row of another tenant's operator context while an
 *      unrelated tenant context does not (the existing sara_app_tenant_isolation policy covers the column);
 *   4. the grant is the existing one (sara_app has INSERT and SELECT) -- no new GRANT is in the migration.
 * Report: PROOF_REPORT (JSON file path) or stdout. Non-zero exit on any deviation.
 */
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import pg from 'pg'
import { resolveProofTarget } from './proof-target'

const migrationDir = resolve(process.cwd(), 'database/migrations')
const migrationFile = readdirSync(migrationDir).find((name) =>
  /__audit_activity_detail_for_recovery_audit\.sql$/u.test(name)
)
assert.ok(migrationFile, 'audit detail migration not found')
const MIGRATION_SQL = readFileSync(resolve(migrationDir, migrationFile), 'utf8')

async function main() {
  const target = await resolveProofTarget()
  assert.ok(
    target.disposable,
    'this proof drops and re-adds a column: disposable test database only'
  )
  const c = new pg.Client({ connectionString: target.url })
  await c.connect()
  const report: Record<string, unknown> = {
    started: new Date().toISOString(),
    migration: migrationFile,
  }
  const failures: string[] = []

  async function inTx<T>(body: () => Promise<T>): Promise<T> {
    await c.query('BEGIN')
    try {
      return await body()
    } finally {
      await c.query('ROLLBACK')
    }
  }
  const setContext = (tenant: string, user: string, platformAdmin: boolean) =>
    c.query(
      `SELECT set_config('app.tenant_id',$1,true), set_config('app.user_id',$2,true),
              set_config('app.tenant_role','admin',true), set_config('app.is_platform_admin',$3,true)`,
      [tenant, user, platformAdmin ? 'true' : 'false']
    )

  try {
    // 1. column shape on parent and partitions
    const cols = (
      await c.query(
        `SELECT c.relname, a.attname, format_type(a.atttypid,a.atttypmod) AS type, a.attnotnull,
                pg_get_expr(d.adbin,d.adrelid) AS default_expr
           FROM pg_class c
           JOIN pg_namespace n ON n.oid=c.relnamespace AND n.nspname='public'
           JOIN pg_attribute a ON a.attrelid=c.oid AND a.attname='detail' AND NOT a.attisdropped
           LEFT JOIN pg_attrdef d ON d.adrelid=c.oid AND d.adnum=a.attnum
          WHERE c.relname='audit_activity' OR c.relname LIKE 'audit\\_activity\\_y%' OR c.relname='audit_activity_default'`
      )
    ).rows
    const partitions = (
      await c.query(
        `SELECT count(*)::int AS n FROM pg_inherits WHERE inhparent='public.audit_activity'::regclass`
      )
    ).rows[0].n
    report.detail_columns = { relations_with_column: cols.length, partitions }
    if (cols.length !== partitions + 1)
      failures.push(`column on ${cols.length} relations, expected ${partitions + 1}`)
    for (const col of cols) {
      if (col.type !== 'jsonb' || col.attnotnull || col.default_expr)
        failures.push(`bad column shape on ${col.relname}`)
    }

    // 2. the migration as Flyway runs it, from the pre-migration shape
    report.migration_run = await inTx(async () => {
      await c.query('SET LOCAL ROLE sara_migration_admin')
      await c.query('ALTER TABLE public.audit_activity DROP COLUMN detail')
      await c.query('SET LOCAL ROLE sara_migration_executor')
      await c.query('SET LOCAL ROLE sara_migration_admin')
      const t0 = Date.now()
      await c.query(MIGRATION_SQL)
      const first = Date.now() - t0
      const after = (
        await c.query(
          `SELECT count(*)::int AS n FROM pg_attribute a JOIN pg_class c ON c.oid=a.attrelid
            WHERE a.attname='detail' AND NOT a.attisdropped
              AND (c.relname='audit_activity' OR c.relname LIKE 'audit\\_activity\\_y%' OR c.relname='audit_activity_default')`
        )
      ).rows[0].n
      await c.query(MIGRATION_SQL) // idempotent second run
      return { first_run_ms: first, relations_with_column_after: after }
    })
    if (
      (report.migration_run as { relations_with_column_after: number })
        .relations_with_column_after !==
      partitions + 1
    )
      failures.push('migration did not add the column to the parent and every partition')

    // 3. behaviour as sara_app under the existing policy
    report.behaviour = await inTx(async () => {
      const operatorTenant = randomUUID()
      const otherTenant = randomUUID()
      const user = randomUUID()
      await setContext(operatorTenant, user, true)
      await c.query(
        `INSERT INTO public.tenant (id, name) VALUES ($1,'proof-24-5-operator'), ($2,'proof-24-5-other')`,
        [operatorTenant, otherTenant]
      )
      await c.query('SET LOCAL ROLE sara_app')
      await setContext(operatorTenant, user, true)
      const detail = {
        version: 1,
        route: '/api/processes/recovery/expired-object-enrichment-jobs/dry-run',
        dry_run: true,
        affected_tenant_ids: [randomUUID()],
        outcome: 'success',
      }
      const insert = `INSERT INTO public.audit_activity
        (id, tenant_id, trace_id, actor_type, actor_id, source, action, status, entity_type, entity_id, detail)
        VALUES ($1,$2,$3,'user',$4,$5,'update','success',$6,$7,$8::jsonb)`
      await c.query(insert, [
        randomUUID(),
        operatorTenant,
        randomUUID(),
        user,
        'process_recovery_route',
        'process_recovery',
        detail.route,
        JSON.stringify(detail),
      ])
      await c.query(
        `INSERT INTO public.audit_activity (id, tenant_id, trace_id, actor_type, actor_id, source, action, status, entity_type, entity_id)
         VALUES ($1,$2,$3,'user',$4,'legacy','create','success','legacy_entity','x')`,
        [randomUUID(), operatorTenant, randomUUID(), user]
      )
      const own = (
        await c.query(
          `SELECT detail->>'route' AS route, detail->'affected_tenant_ids' AS tenants FROM public.audit_activity WHERE entity_type='process_recovery'`
        )
      ).rows
      const legacy = (
        await c.query(
          `SELECT detail IS NULL AS detail_null FROM public.audit_activity WHERE entity_type='legacy_entity'`
        )
      ).rows
      // a plain (non platform) context of another tenant must not see the operator tenant's row
      await setContext(otherTenant, randomUUID(), false)
      const foreign = (
        await c.query(
          `SELECT count(*)::int AS n FROM public.audit_activity WHERE entity_type='process_recovery'`
        )
      ).rows[0].n
      // the platform operator of another tenant sees it (cross-tenant Verlauf read)
      await setContext(otherTenant, randomUUID(), true)
      const operatorView = (
        await c.query(
          `SELECT count(*)::int AS n FROM public.audit_activity WHERE entity_type='process_recovery'`
        )
      ).rows[0].n
      await c.query('RESET ROLE')
      return {
        own_rows: own.length,
        own_route: own[0]?.route,
        legacy_detail_null: legacy[0]?.detail_null,
        foreign_tenant_rows: foreign,
        other_operator_rows: operatorView,
      }
    })
    const b = report.behaviour as Record<string, unknown>
    if (b.own_rows !== 1)
      failures.push('operator-context read did not return exactly the one written row')
    if (b.legacy_detail_null !== true)
      failures.push('legacy insert without detail did not leave detail NULL')
    if (b.foreign_tenant_rows !== 0)
      failures.push('tenant isolation leaked the audit row to an unrelated tenant')
    if (b.other_operator_rows !== 1)
      failures.push('platform operator cannot read the cross-tenant audit row')

    // 4. grants unchanged
    const grants = (
      await c.query(
        `SELECT has_table_privilege('sara_app','public.audit_activity','INSERT') AS i,
                has_table_privilege('sara_app','public.audit_activity','SELECT') AS s`
      )
    ).rows[0]
    report.grants = grants
    if (!grants.i || !grants.s) failures.push('sara_app lacks INSERT/SELECT on audit_activity')
    if (/\bGRANT\b|OWNER TO/iu.test(MIGRATION_SQL.replace(/--.*$/gmu, '')))
      failures.push('migration contains GRANT or OWNER TO')
    if (!/SET LOCAL lock_timeout='2s'/u.test(MIGRATION_SQL))
      failures.push('migration lacks SET LOCAL lock_timeout')
  } finally {
    await c.end()
  }

  report.failures = failures
  report.result = failures.length ? 'FAIL' : 'PASS'
  const out = JSON.stringify(report, null, 2)
  if (process.env.PROOF_REPORT) writeFileSync(process.env.PROOF_REPORT, out)
  console.log(out)
  if (failures.length) process.exit(1)
}

main().catch((error) => {
  console.error(error)
  process.exit(1)
})
