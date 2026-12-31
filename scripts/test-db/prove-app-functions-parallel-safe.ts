/*
 * Proof for plan item 20.4: the app_* tenant-context functions are PARALLEL SAFE.
 *
 * Runs only against an isolated test database or the Demo copy (see proof-target.ts), e.g.
 *   pnpm test-db run --mode schema-v1 --timeout 900 -- pnpm exec tsx scripts/test-db/prove-app-functions-parallel-safe.ts
 * or against the Demo copy (sara-demo-copy) with SARA_PROOF_DEMO_COPY=1 and TEST_DATABASE_URL for it
 * (it then removes its two synthetic tenants again).
 *
 * What it proves, with two synthetic tenants and PROOF_ROWS (default 400000) prepared_job rows each:
 *  1. catalog: the functions and their labels (proparallel) at the start; the policies that call them.
 *  2. plan: as sara_app with tenant A, the same three queries are planned and run three times with the
 *     functions labelled PARALLEL UNSAFE and PARALLEL SAFE (each in a rolled-back transaction). The report
 *     lists the plan top node, whether a Gather appears, workers launched, median/min/max execution time.
 *  3. behaviour: in BOTH labelings and also with a FORCED parallel plan (costs zero) the row counts for
 *     tenant A, tenant B, no tenant, platform admin are identical, a foreign tenant_id is invisible (0 rows),
 *     inserting a foreign row fails with 42501, updating foreign rows touches 0 rows. A forced Gather proves the
 *     transaction-local app.tenant_id reaches the parallel workers.
 * The script writes a JSON report (PROOF_REPORT or stdout) and exits non-zero on any behaviour difference.
 */
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { writeFileSync } from 'node:fs'
import pg from 'pg'
import { resolveProofTarget } from './proof-target'

const FUNCTIONS = [
  'app_can_access_tenant(uuid)',
  'app_current_tenant_id()',
  'app_current_tenant_role()',
  'app_current_user_id()',
  'app_is_platform_admin()',
]
const ROWS = Number(process.env.PROOF_ROWS ?? 400000)
const RUNS = 3

const QUERIES: Record<string, string> = {
  count: 'SELECT count(*) AS n FROM public.prepared_job',
  group_counts:
    'SELECT count(*) AS n FROM (SELECT lane, status, count(*) FROM public.prepared_job GROUP BY lane, status) g',
  rank_count: `SELECT count(*) AS n FROM (
      SELECT id, row_number() OVER (PARTITION BY lane, priority_class ORDER BY created_at, id) AS rn
      FROM public.prepared_job WHERE status IN ('pending','retry_scheduled')
    ) r WHERE rn <= 100`,
}

type PlanNode = { 'Node Type': string; 'Workers Launched'?: number; Plans?: PlanNode[] }
function walk(node: PlanNode, f: (n: PlanNode) => void) {
  f(node)
  for (const child of node.Plans ?? []) walk(child, f)
}
function median(xs: number[]) {
  const s = [...xs].sort((a, b) => a - b)
  return s[Math.floor(s.length / 2)]
}

async function main() {
  const target = await resolveProofTarget()
  const c = new pg.Client({ connectionString: target.url })
  await c.connect()
  const report: Record<string, unknown> = {
    started: new Date().toISOString(),
    rows_per_tenant: ROWS,
  }
  const failures: string[] = []
  try {
    const catalog = await c.query(
      `SELECT p.oid::regprocedure::text AS fn, p.proparallel, p.provolatile, p.prosecdef,
              pg_get_userbyid(p.proowner) AS owner, p.proacl::text AS acl, md5(pg_get_functiondef(p.oid)) AS body_md5
         FROM pg_proc p WHERE p.oid = ANY($1::regprocedure[]) ORDER BY 1`,
      [FUNCTIONS.map((f) => `public.${f}`)]
    )
    report.catalog_at_start = catalog.rows
    const policies = await c.query(
      `SELECT count(DISTINCT schemaname||'.'||tablename) AS tables_using_app_can_access_tenant
         FROM pg_policies WHERE qual ILIKE '%app_can_access_tenant%' OR with_check ILIKE '%app_can_access_tenant%'`
    )
    report.policy_tables = policies.rows[0]

    // ---- synthetic data: two tenants, ROWS prepared_job each
    const tenantA = randomUUID()
    const tenantB = randomUUID()
    for (const [id, name] of [
      [tenantA, 'proof-parallel-A'],
      [tenantB, 'proof-parallel-B'],
    ]) {
      await c.query('INSERT INTO public.tenant(id,name) VALUES($1,$2)', [id, `${name}-${id}`])
    }
    for (const t of [tenantA, tenantB]) {
      await c.query(
        `INSERT INTO public.prepared_job(tenant_id, lane, source_hash, job_version, idempotency_key, priority_class, status, created_at)
         SELECT $1::uuid, 'lane_' || (g % 9), 'h' || g, 'v1', 'k' || g, 'p' || (g % 6),
                (ARRAY['pending','running','completed','retry_scheduled','completed','completed'])[1 + g % 6],
                now() - (g || ' seconds')::interval
           FROM generate_series(1, $2::int) g`,
        [t, ROWS]
      )
    }
    await c.query('ANALYZE public.prepared_job')
    const size = await c.query(
      `SELECT pg_size_pretty(pg_total_relation_size('public.prepared_job')) AS s`
    )
    report.table_size = size.rows[0].s

    // ---- one measured session per labeling
    async function session<T>(
      label: 'u' | 's',
      body: (q: (sql: string, params?: unknown[]) => Promise<pg.QueryResult>) => Promise<T>,
      forceParallel = false
    ): Promise<T> {
      await c.query('BEGIN')
      try {
        for (const f of FUNCTIONS) {
          await c.query(`ALTER FUNCTION public.${f} PARALLEL ${label === 's' ? 'SAFE' : 'UNSAFE'}`)
        }
        await c.query('SET LOCAL ROLE sara_app')
        // Demo-like planner settings; forcing makes every scan a parallel candidate
        await c.query(`SET LOCAL work_mem = '16MB'`)
        await c.query(`SET LOCAL max_parallel_workers_per_gather = 2`)
        if (forceParallel) {
          await c.query(`SET LOCAL parallel_setup_cost = 0`)
          await c.query(`SET LOCAL parallel_tuple_cost = 0`)
          await c.query(`SET LOCAL min_parallel_table_scan_size = 0`)
        }
        return await body((sql, params) => c.query(sql, params as unknown[] | undefined))
      } finally {
        await c.query('ROLLBACK')
      }
    }
    const setTenant = (
      q: (s: string, p?: unknown[]) => Promise<pg.QueryResult>,
      tenant: string,
      admin = false
    ) =>
      q(
        `SELECT set_config('app.tenant_id', $1, true), set_config('app.is_platform_admin', $2, true)`,
        [tenant, admin ? 'true' : 'false']
      )

    const plans: Record<string, Record<string, unknown>> = {}
    for (const label of ['u', 's'] as const) {
      plans[label] = {}
      await session(label, async (q) => {
        await setTenant(q, tenantA)
        for (const [name, sql] of Object.entries(QUERIES)) {
          const times: number[] = []
          let gather = false
          let workers = 0
          let top = ''
          let result = ''
          for (let i = 0; i < RUNS; i++) {
            const r = await q(`EXPLAIN (ANALYZE, FORMAT JSON) ${sql}`)
            const doc = (
              r.rows[0]['QUERY PLAN'] as { Plan: PlanNode; 'Execution Time': number }[]
            )[0]
            times.push(doc['Execution Time'])
            top = doc.Plan['Node Type']
            walk(doc.Plan, (n) => {
              if (n['Node Type'].startsWith('Gather')) {
                gather = true
                workers = Math.max(workers, n['Workers Launched'] ?? 0)
              }
            })
          }
          result = String((await q(sql)).rows[0].n)
          plans[label][name] = {
            gather,
            workers_launched: workers,
            top_node: top,
            ms_median: Math.round(median(times)),
            ms_min: Math.round(Math.min(...times)),
            ms_max: Math.round(Math.max(...times)),
            result,
          }
        }
      })
    }
    report.plans = { unsafe: plans.u, safe: plans.s }

    // ---- behaviour, in both labelings, normal and forced-parallel
    const behaviour: Record<string, unknown> = {}
    const baseline: Record<string, string> = {}
    for (const forced of [false, true]) {
      for (const label of ['u', 's'] as const) {
        const key = `${label === 's' ? 'safe' : 'unsafe'}${forced ? '+forced_parallel' : ''}`
        const out: Record<string, string> = {}
        await session(
          label,
          async (q) => {
            const count = async () =>
              String((await q('SELECT count(*) AS n FROM public.prepared_job')).rows[0].n)
            await setTenant(q, tenantA)
            out.tenant_a = await count()
            out.tenant_a_sees_b = String(
              (
                await q('SELECT count(*) AS n FROM public.prepared_job WHERE tenant_id = $1', [
                  tenantB,
                ])
              ).rows[0].n
            )
            await setTenant(q, tenantB)
            out.tenant_b = await count()
            await setTenant(q, '')
            out.no_tenant = await count()
            await setTenant(q, tenantA, true)
            out.platform_admin = await count()
            await setTenant(q, tenantA)
            await q('SAVEPOINT s1')
            try {
              await q(
                `INSERT INTO public.prepared_job(tenant_id, lane, source_hash, job_version, idempotency_key)
                 VALUES($1,'lane_x','h','v1','foreign-insert')`,
                [tenantB]
              )
              out.foreign_insert = 'ALLOWED'
            } catch (e) {
              out.foreign_insert = (e as { code?: string }).code ?? 'error'
              await q('ROLLBACK TO SAVEPOINT s1')
            }
            const upd = await q(
              `UPDATE public.prepared_job SET attempt = attempt WHERE tenant_id = $1`,
              [tenantB]
            )
            out.foreign_update_rows = String(upd.rowCount)
          },
          forced
        )
        behaviour[key] = out
        if (key === 'unsafe') Object.assign(baseline, out)
        else
          for (const [k, v] of Object.entries(out))
            if (baseline[k] !== v) failures.push(`${key}: ${k}=${v}, baseline ${baseline[k]}`)
      }
    }
    report.behaviour = behaviour
    // forced-parallel plan really used workers (otherwise the tenant GUC propagation was not exercised)
    const forcedPlan = await session(
      's',
      async (q) => {
        await setTenant(q, tenantA)
        const r = await q(`EXPLAIN (ANALYZE, FORMAT JSON) ${QUERIES.count}`)
        const doc = (r.rows[0]['QUERY PLAN'] as { Plan: PlanNode }[])[0]
        let workers = 0
        walk(doc.Plan, (n) => {
          if (n['Node Type'].startsWith('Gather'))
            workers = Math.max(workers, n['Workers Launched'] ?? 0)
        })
        return workers
      },
      true
    )
    report.forced_parallel_workers_launched_safe = forcedPlan
    if (forcedPlan < 1)
      failures.push('forced parallel plan launched no workers: GUC propagation not exercised')

    const b = behaviour['unsafe'] as Record<string, string>
    assert.equal(b.tenant_a, String(ROWS))
    assert.equal(b.tenant_b, String(ROWS))
    assert.equal(b.no_tenant, '0')
    assert.equal(b.platform_admin, String(ROWS * 2))
    assert.equal(b.tenant_a_sees_b, '0')
    assert.equal(b.foreign_insert, '42501')
    assert.equal(b.foreign_update_rows, '0')

    // labels were only changed inside rolled-back transactions
    const after = await c.query(
      `SELECT p.oid::regprocedure::text AS fn, p.proparallel FROM pg_proc p WHERE p.oid = ANY($1::regprocedure[]) ORDER BY 1`,
      [FUNCTIONS.map((f) => `public.${f}`)]
    )
    assert.deepEqual(
      after.rows,
      (catalog.rows as { fn: string; proparallel: string }[]).map((r) => ({
        fn: r.fn,
        proparallel: r.proparallel,
      }))
    )
  } finally {
    await c.query('ROLLBACK').catch(() => undefined)
    if (!target.disposable) {
      // long-lived copy: remove the synthetic tenants again (all their rows cascade)
      await c
        .query('DELETE FROM public.tenant WHERE name LIKE $1', ['proof-parallel-%'])
        .catch(() => undefined)
    }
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
