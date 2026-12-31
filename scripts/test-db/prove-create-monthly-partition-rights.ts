/*
 * Proof for plan item 24.2 (TD-017): EXECUTE on create_monthly_partition(text, date) is removed from PUBLIC,
 * anon and authenticated by the chain, without OWNER TO postgres and without anything the migration role
 * cannot do.
 *
 *   pnpm test-db run --mode schema-v1 --timeout 900 -- pnpm exec tsx scripts/test-db/prove-create-monthly-partition-rights.ts
 *
 * The test database is built by `cli.mjs fresh` from the pinned baseline, so its state AT START is the
 * proof that a database created from the chain converges (owner sara_migration_admin, no anon/authenticated).
 * The other states are emulated inside rolled-back transactions:
 *   baseline   owner postgres, EXECUTE for anon/authenticated (what schema.sql says, what Shared had)
 *   demo-hand  owner postgres, grants already revoked by hand (what Demo has since 2026-10-24 17:41Z)
 * and the migration file is run as Flyway runs it: SET ROLE sara_migration_executor, SET ROLE sara_migration_admin.
 * Report: PROOF_REPORT (JSON) or stdout; PROOF_VERBOSE=1 adds error messages. Non-zero exit on any deviation.
 */
import assert from 'node:assert/strict'
import { readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import pg from 'pg'
import { resolveProofTarget } from './proof-target'

const FN = 'public.create_monthly_partition(text, date)'
const FAMILIES = ['audit_activity', 'audit_revisions', 'interaction_event', 'interaction_debug']
const NEW_MONTH = '2031-01-01'
const EXISTING_MONTH = "date_trunc('month', now())::date"
const migrationDir = resolve(process.cwd(), 'database/migrations')
const migrationFile = readdirSync(migrationDir).find((name) =>
  /__create_monthly_partition_revoke_public_anon_authenticated\.sql$/u.test(name)
)
assert.ok(migrationFile, 'revoke migration not found')
const MIGRATION_SQL = readFileSync(resolve(migrationDir, migrationFile), 'utf8')

type Row = Record<string, unknown>

async function main() {
  const target = await resolveProofTarget()
  const c = new pg.Client({ connectionString: target.url })
  await c.connect()
  const report: Record<string, unknown> = {
    started: new Date().toISOString(),
    migration: migrationFile,
  }
  const failures: string[] = []

  const state = async (): Promise<Row> =>
    (
      await c.query(
        `SELECT pg_get_userbyid(p.proowner) AS owner, p.proacl::text AS acl, p.prosecdef,
                has_function_privilege('anon', p.oid, 'EXECUTE') AS anon,
                has_function_privilege('authenticated', p.oid, 'EXECUTE') AS authenticated,
                has_function_privilege('service_role', p.oid, 'EXECUTE') AS service_role,
                has_function_privilege('sara_app', p.oid, 'EXECUTE') AS sara_app,
                EXISTS (SELECT 1 FROM aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a WHERE a.grantee = 0) AS public_exec
           FROM pg_proc p WHERE p.oid = $1::regprocedure`,
        [FN]
      )
    ).rows[0]

  async function inTx<T>(body: () => Promise<T>): Promise<T> {
    await c.query('BEGIN')
    try {
      return await body()
    } finally {
      await c.query('ROLLBACK')
    }
  }
  async function attempt(sql: string): Promise<string> {
    await c.query('SAVEPOINT a')
    try {
      await c.query(sql)
      await c.query('RELEASE SAVEPOINT a')
      return 'ok'
    } catch (e) {
      await c.query('ROLLBACK TO SAVEPOINT a')
      const err = e as { code?: string; message?: string }
      return process.env.PROOF_VERBOSE ? `${err.code}: ${err.message}` : (err.code ?? 'error')
    }
  }
  const asFlyway = async () => {
    await c.query('SET LOCAL ROLE sara_migration_executor')
    await c.query('SET LOCAL ROLE sara_migration_admin') // flyway.initSql
  }
  const resetRole = () => c.query('RESET ROLE')
  const baselineEmulation = async () => {
    await c.query(`ALTER FUNCTION ${FN} OWNER TO postgres`)
    await c.query(`GRANT EXECUTE ON FUNCTION ${FN} TO anon, authenticated, service_role, sara_app`)
  }
  const callAs = async (role: string, family: string, month: string) => {
    await c.query(`SET LOCAL ROLE ${role}`)
    const result = await attempt(`SELECT public.create_monthly_partition('${family}', ${month})`)
    await resetRole()
    return result
  }

  try {
    // 0. state of a database created from the chain
    report.at_start_fresh_chain = await state()
    const s0 = report.at_start_fresh_chain as Row
    // on the long-lived Demo copy this is simply the Demo state (informational); only a fresh chain must converge
    if (target.disposable) {
      if (s0.owner !== 'sara_migration_admin' || s0.anon || s0.authenticated || s0.public_exec)
        failures.push('fresh chain did not converge: ' + JSON.stringify(s0))
      if (!s0.sara_app || !s0.service_role)
        failures.push('fresh chain lost EXECUTE for sara_app/service_role')
    }

    // 1. why a pure migration cannot do it: baseline state, Flyway's role
    report.baseline_flyway_role = await inTx(async () => {
      await baselineEmulation()
      const before = await state()
      await asFlyway()
      const out = {
        before,
        revoke_in_migration_file: await attempt(MIGRATION_SQL),
        grant_postgres_to_migration_admin: await attempt('GRANT postgres TO sara_migration_admin'),
        alter_owner: await attempt(`ALTER FUNCTION ${FN} OWNER TO sara_migration_admin`),
      }
      await resetRole()
      return out
    })
    const b = report.baseline_flyway_role as Record<string, string>
    if (!b.revoke_in_migration_file.startsWith('42501'))
      failures.push('revoke as migration role did not fail with 42501')

    // 2. convergence by an administrator (cli.mjs: fresh/adopt, or the one statement for a live database)
    report.converged = await inTx(async () => {
      await baselineEmulation()
      await c.query(`ALTER FUNCTION ${FN} OWNER TO sara_migration_admin`)
      await asFlyway()
      const first = await attempt(MIGRATION_SQL)
      const second = await attempt(MIGRATION_SQL)
      await resetRole()
      return { first_run: first, second_run: second, after: await state() }
    })
    const cv = report.converged as { first_run: string; second_run: string; after: Row }
    if (cv.first_run !== 'ok' || cv.second_run !== 'ok')
      failures.push('migration after owner convergence failed')
    if (
      cv.after.anon ||
      cv.after.authenticated ||
      cv.after.public_exec ||
      !cv.after.sara_app ||
      !cv.after.service_role
    )
      failures.push('converged ACL wrong: ' + JSON.stringify(cv.after))

    // 3. database whose grants were removed by hand (Demo): owner stays postgres, migration is a no-op
    report.demo_by_hand = await inTx(async () => {
      await baselineEmulation()
      await c.query(`REVOKE EXECUTE ON FUNCTION ${FN} FROM PUBLIC, anon, authenticated`)
      await asFlyway()
      const run = await attempt(MIGRATION_SQL)
      await resetRole()
      return { run, after: await state() }
    })
    const dh = report.demo_by_hand as { run: string; after: Row }
    if (dh.run !== 'ok' || dh.after.owner !== 'postgres')
      failures.push('hand-revoked state: migration not a clean no-op')

    // 4. the function still works through sara_app after the owner change: every family, an EXISTING month
    //    (the call the Core's log maintenance makes; CREATE TABLE IF NOT EXISTS is a no-op, the ACL/RLS/policy
    //    shaping runs), plus the two denied roles and service_role
    report.partition_calls = await inTx(async () => {
      await baselineEmulation()
      await c.query(`ALTER FUNCTION ${FN} OWNER TO sara_migration_admin`)
      await asFlyway()
      await c.query(MIGRATION_SQL)
      await resetRole()
      const out: Record<string, unknown> = {}
      for (const family of FAMILIES) {
        const first = await callAs('sara_app', family, EXISTING_MONTH)
        const again = await callAs('sara_app', family, EXISTING_MONTH)
        out[family] = { first, again }
        if (first !== 'ok' || again !== 'ok')
          failures.push(
            `existing-month call as sara_app failed for ${family}: ${JSON.stringify(out[family])}`
          )
      }
      for (const role of ['anon', 'authenticated']) {
        out[`${role}_call`] = await callAs(role, 'audit_activity', EXISTING_MONTH)
        if (!String(out[`${role}_call`]).startsWith('42501'))
          failures.push(`${role} could still call the function`)
      }
      out.service_role_call = await callAs('service_role', 'audit_activity', EXISTING_MONTH)
      if (out.service_role_call !== 'ok') failures.push('service_role lost the call')
      return out
    })

    // 5. informational, NOT part of 24.2: a NEW month (not pre-created) through sara_app, per owner
    report.informational_new_month_as_sara_app = await inTx(async () => {
      const out: Record<string, string> = {}
      await baselineEmulation()
      out.owner_postgres = await callAs('sara_app', 'audit_activity', `'${NEW_MONTH}'::date`)
      await c.query(`ALTER FUNCTION ${FN} OWNER TO sara_migration_admin`)
      out.owner_sara_migration_admin = await callAs(
        'sara_app',
        'audit_activity',
        `'${NEW_MONTH}'::date`
      )
      return out
    })
  } finally {
    await c.query('ROLLBACK').catch(() => undefined)
    await c.end()
  }
  report.failures = failures
  report.verdict = failures.length === 0 ? 'PASS' : 'FAIL'
  const json = JSON.stringify(report, null, 2)
  if (process.env.PROOF_REPORT) writeFileSync(process.env.PROOF_REPORT, json + '\n')
  console.log(json)
  if (failures.length > 0) process.exit(1)
}

main().catch((error) => {
  console.error(error)
  process.exit(1)
})
