/*
 * Two-tenant proof of the tenant boundary (plan item 24.1, TD-026).
 *
 *   pnpm test-db:two-tenant-proof
 *   (= pnpm test-db run --mode schema-v1 --timeout 900 -- pnpm exec tsx scripts/test-db/two-tenant-proof/run.ts)
 *
 * Runs against a disposable test database or against the Demo copy (see ../proof-target.ts). Every claim is
 * checked as the runtime role `sara_app` with the transaction-local tenant context the Core sets
 * (set_config('app.tenant_id', ...)), against two SYNTHETIC tenants this script creates:
 *
 *  1. seed       per tenant 100 email_message, 20 contact ("Lea Probst T<hhmm>-n"), 10 prepared_job (the jobs),
 *                plus 3 rows in every other table the statement families touch (generic row fabricator that
 *                follows foreign keys; tables it cannot fill are listed, not hidden).
 *  2. sweep      every table with a tenant_id column and row level security: as sara_app in tenant A, no row of
 *                another tenant is visible, in no-tenant context no row at all, and the own-tenant row count is
 *                never larger than the admin count (smaller = restricted by an extra policy, listed).
 *  3. writes     on the core tables: a foreign-tenant INSERT, moving an own row to the other tenant (UPDATE of
 *                tenant_id), and UPDATE/DELETE of foreign rows -- all fail with 42501 or touch 0 rows.
 *  4. families   the 30 most frequent statement families of sara_app (families.json, exported from
 *                pg_stat_statements by export-families.sh -- text only, no data) are replayed with typed
 *                parameters: own tenant (same row count as the admin run, only own rows), foreign tenant id as
 *                parameter (42501 or 0 rows), no tenant context (0 rows), and the mirror case for tenant B.
 *
 * Negative control: PROOF_INJECT_LEAK=1 (disposable databases only) adds a deliberately leaky policy on
 * public.contact first; the run then passes only if this very proof reports the leak.
 *
 * Tenant Winfred and every other real tenant is never read: admin-side counts are always filtered to the two
 * synthetic tenant ids; sara_app runs are RLS-restricted to the context tenant. On a long-lived copy the two
 * tenants are deleted again at the end (cascade). Report: PROOF_REPORT (JSON) or stdout. Exit 1 on any
 * violation; "warnings" are listed but do not fail the run.
 */
import { randomUUID } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import pg from 'pg'
import { resolveProofTarget } from '../proof-target'

const HHMM = new Date().toISOString().slice(11, 16).replace(':', '')
const CORE_ROWS: Record<string, number> = { email_message: 100, contact: 20, prepared_job: 10 }
const EXTRA_ROWS = 3
const STARTED = Date.now()

type Q = (text: string, values?: unknown[]) => Promise<pg.QueryResult>
interface Col {
  name: string
  type: string
  typtype: string
  notnull: boolean
  hasdef: boolean
  generated: string
  identity: string
}
interface Fk {
  parent: string
  cols: string[]
  refcols: string[]
}

async function main() {
  const target = await resolveProofTarget()
  const c = new pg.Client({ connectionString: target.url })
  await c.connect()
  const q: Q = (text, values) => c.query(text, values as unknown[] | undefined)
  const failures: string[] = []
  const warnings: string[] = []
  const report: Record<string, unknown> = {
    started: new Date().toISOString(),
    database: target.databaseName,
    disposable: target.disposable,
  }
  const tenantA = randomUUID()
  const tenantB = randomUUID()
  const person = `Lea Probst T${HHMM}`
  let counter = 0

  // ------------------------------------------------------------------ fabricator
  const colCache = new Map<string, Col[]>()
  const fkCache = new Map<string, Fk[]>()
  const memo = new Map<string, Record<string, unknown> | null>()
  const seedErrors = new Map<string, string>()
  async function columns(table: string): Promise<Col[]> {
    if (!colCache.has(table)) {
      const r = await q(
        `SELECT a.attname AS name, format_type(a.atttypid, a.atttypmod) AS type, t.typtype::text AS typtype,
                a.attnotnull AS notnull, a.atthasdef AS hasdef, a.attgenerated::text AS generated, a.attidentity::text AS identity
           FROM pg_attribute a JOIN pg_type t ON t.oid = a.atttypid
          WHERE a.attrelid = $1::regclass AND a.attnum > 0 AND NOT a.attisdropped ORDER BY a.attnum`,
        [table]
      )
      colCache.set(table, r.rows as Col[])
    }
    return colCache.get(table)!
  }
  async function fks(table: string): Promise<Fk[]> {
    if (!fkCache.has(table)) {
      const r = await q(
        `SELECT (SELECT format('%I.%I', n.nspname, r.relname) FROM pg_class r JOIN pg_namespace n ON n.oid = r.relnamespace WHERE r.oid = c.confrelid) AS parent,
                (SELECT array_agg(a.attname::text ORDER BY u.ord) FROM unnest(c.conkey) WITH ORDINALITY u(k, ord)
                   JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = u.k) AS cols,
                (SELECT array_agg(a.attname::text ORDER BY u.ord) FROM unnest(c.confkey) WITH ORDINALITY u(k, ord)
                   JOIN pg_attribute a ON a.attrelid = c.confrelid AND a.attnum = u.k) AS refcols
           FROM pg_constraint c WHERE c.conrelid = $1::regclass AND c.contype = 'f'`,
        [table]
      )
      fkCache.set(table, r.rows as Fk[])
    }
    return fkCache.get(table)!
  }
  async function synth(col: Col, table: string): Promise<unknown> {
    counter += 1
    const t = col.type
    if (col.typtype === 'e') {
      const e = await q(
        `SELECT e.enumlabel FROM pg_attribute a JOIN pg_enum e ON e.enumtypid = a.atttypid
          WHERE a.attrelid = $1::regclass AND a.attname = $2 ORDER BY e.enumsortorder LIMIT 1`,
        [table, col.name]
      )
      return e.rows[0]?.enumlabel ?? null
    }
    if (t.endsWith('[]')) return '{}'
    if (t === 'uuid') return randomUUID()
    if (/^(text|character|citext|name|"char")/u.test(t)) return `seed-${counter}`
    if (/^(smallint|integer|bigint)/u.test(t)) return counter
    if (/^(numeric|double|real)/u.test(t)) return 1
    if (t === 'boolean') return false
    if (/^(timestamp|date)/u.test(t)) return new Date().toISOString()
    if (t === 'interval') return '1 second'
    if (t.startsWith('json')) return '{}'
    if (t === 'bytea') return '\\x00'
    if (t === 'inet') return '127.0.0.1'
    if (t.startsWith('time')) return '00:00:00'
    return null
  }
  // rows whose CHECK constraints a generic fabricator cannot guess
  async function tableDefaults(table: string, tenant: string): Promise<Record<string, unknown>> {
    if (table === 'public.integration_account') {
      const user = await fabricate('public.user_profiles', tenant, {}, 1)
      return {
        provider: 'imap',
        provider_account_id: `seed-account-${++counter}`,
        ...(user ? { user_id: user.id } : {}),
      }
    }
    return {}
  }
  async function fabricate(
    table: string,
    tenant: string,
    overrides: Record<string, unknown> = {},
    depth = 0,
    useMemo = true
  ): Promise<Record<string, unknown> | null> {
    if (depth > 5) return null
    if (!table.includes('.')) table = `public.${table}`
    overrides = { ...(await tableDefaults(table, tenant)), ...overrides }
    const cols = await columns(table)
    const hasTenant = cols.some((x) => x.name === 'tenant_id')
    const key = `${table}|${tenant}`
    if (useMemo && depth > 0 && memo.has(key)) return memo.get(key)!
    const values: Record<string, unknown> = { ...overrides }
    if (hasTenant && !('tenant_id' in values)) values.tenant_id = tenant
    for (const fk of await fks(table)) {
      if (fk.parent === table || fk.parent === 'tenant' || fk.parent === 'public.tenant') continue
      const required = fk.cols.some((name) => {
        const col = cols.find((x) => x.name === name)
        return col && col.notnull && !col.hasdef && !(name in values)
      })
      if (!required) continue
      const parent = await fabricate(fk.parent, tenant, {}, depth + 1)
      if (!parent) return null
      fk.cols.forEach((name, i) => {
        if (!(name in values)) values[name] = parent[fk.refcols[i]]
      })
    }
    for (const col of cols) {
      if (col.name in values || col.generated || col.identity === 'a') continue
      if (col.name === 'tenant_id') values.tenant_id = tenant
      else if (col.notnull && !col.hasdef) values[col.name] = await synth(col, table)
    }
    const names = Object.keys(values).filter((n) => values[n] !== undefined)
    const sql = `INSERT INTO ${table} (${names.map((n) => `"${n}"`).join(',')}) VALUES (${names
      .map((_, i) => `$${i + 1}`)
      .join(',')}) RETURNING *`
    let row: Record<string, unknown> | null = null
    // CHECK constraints with literal lists: retry with the literals found in the constraint definition
    const tried: string[] = []
    for (let attempt = 0; attempt < 14 && row === null; attempt++) {
      const sp = `fab${++counter}`
      await q(`SAVEPOINT ${sp}`)
      try {
        row = (
          await q(
            sql,
            names.map((n) => values[n])
          )
        ).rows[0]
        await q(`RELEASE SAVEPOINT ${sp}`)
      } catch (e) {
        await q(`ROLLBACK TO SAVEPOINT ${sp}`)
        await q(`RELEASE SAVEPOINT ${sp}`)
        const err = e as { code?: string; constraint?: string; detail?: string; message?: string }
        seedErrors.set(table, `${err.code}: ${err.message}`)
        if (err.code !== '23514' || !err.constraint) break
        const def = (
          await q(
            `SELECT pg_get_constraintdef(oid) AS d FROM pg_constraint WHERE conname = $1 AND conrelid = $2::regclass`,
            [err.constraint, table]
          )
        ).rows[0]?.d as string | undefined
        if (!def) break
        const literals = [...def.matchAll(/'([^']*)'::text/gu)].map((m) => m[1])
        const colName = cols
          .filter((x) => /^(text|character|citext)/u.test(x.type) || x.typtype === 'e')
          .map((x) => x.name)
          .find((n) => new RegExp(`\\b${n}\\b`, 'u').test(def) && n in values)
        const next = literals.find((l) => !tried.includes(`${colName}=${l}`))
        if (!colName || next === undefined) break
        tried.push(`${colName}=${next}`)
        values[colName] = next
      }
    }
    if (useMemo && depth > 0) memo.set(key, row)
    return row
  }

  // ------------------------------------------------------------------ contexts
  async function app<T>(
    tenant: string | null,
    body: (q: Q) => Promise<T>,
    platformAdmin = false
  ): Promise<T> {
    await q('BEGIN')
    try {
      await q('SET LOCAL ROLE sara_app')
      await q(`SET LOCAL statement_timeout = '30s'`)
      if (tenant !== null)
        await q(
          `SELECT set_config('app.tenant_id', $1, true), set_config('app.is_platform_admin', $2, true)`,
          [tenant, platformAdmin ? 'true' : 'false']
        )
      return await body(q)
    } finally {
      await q('ROLLBACK')
    }
  }
  async function tryQuery(
    text: string,
    values?: unknown[]
  ): Promise<{
    rows: number
    code: string | null
    fields: string[]
    data: Record<string, unknown>[]
  }> {
    await q('SAVEPOINT t')
    try {
      const r = await q(text, values)
      await q('RELEASE SAVEPOINT t')
      return {
        rows: r.rowCount ?? r.rows.length,
        code: null,
        fields: r.fields.map((f) => f.name),
        data: r.rows,
      }
    } catch (e) {
      await q('ROLLBACK TO SAVEPOINT t')
      await q('RELEASE SAVEPOINT t')
      return { rows: 0, code: (e as { code?: string }).code ?? 'error', fields: [], data: [] }
    }
  }

  try {
    // ---------------------------------------------------------------- 1. seed
    await q('BEGIN')
    for (const [id, label] of [
      [tenantA, 'A'],
      [tenantB, 'B'],
    ] as const)
      await q('INSERT INTO public.tenant(id, name) VALUES ($1, $2)', [
        id,
        `two-tenant-proof ${label} ${person}`,
      ])
    const families: { queryid: string; calls: number; query: string }[] = JSON.parse(
      readFileSync(resolve(process.cwd(), 'scripts/test-db/two-tenant-proof/families.json'), 'utf8')
    )
    const touched = new Set<string>()
    for (const f of families)
      for (const m of f.query.matchAll(
        /\b(?:from|join|into|update)\s+(?:only\s+)?(?:"?public"?\.)?"?([a-z_][a-z0-9_]*)"?/giu
      ))
        touched.add(m[1].toLowerCase())
    const existing = new Set(
      (
        await q(
          `SELECT c.relname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
            WHERE n.nspname = 'public' AND c.relkind IN ('r','p') AND NOT c.relispartition
              AND EXISTS (SELECT 1 FROM pg_attribute a WHERE a.attrelid = c.oid AND a.attname = 'tenant_id' AND NOT a.attisdropped)`
        )
      ).rows.map((r) => r.relname as string)
    )
    const seeded: Record<string, Record<string, number>> = {}
    const seedFailed: string[] = []
    for (const tenant of [tenantA, tenantB]) {
      const label = tenant === tenantA ? 'A' : 'B'
      seeded[label] = {}
      // deferred projection triggers insist on a tenant-scoped context; fire them per tenant, still as the seeding admin
      await q(`SELECT set_config('app.tenant_id', $1, true)`, [tenant])
      const targets = [
        ...new Set([...Object.keys(CORE_ROWS), ...[...touched].filter((t) => existing.has(t))]),
      ]
      for (const t of targets) {
        const want = CORE_ROWS[t] ?? EXTRA_ROWS
        let ok = 0
        for (let i = 1; i <= want; i++) {
          const over: Record<string, unknown> = {}
          if (t === 'contact') {
            over.first_name = 'Lea'
            over.last_name = `Probst T${HHMM}-${i}`
          }
          const row = await fabricate(`public.${t}`, tenant, over, 0, false)
          if (row) ok += 1
          else if (i === 1) break
          if (row && i === 1) memo.set(`public.${t}|${tenant}`, row)
        }
        seeded[label][t] = ok
        if (process.env.PROOF_DEBUG)
          console.error(
            `seeded ${label} ${t}: ok=${ok} now=${(await q(`SELECT count(*) AS n FROM public."${t}" WHERE tenant_id = $1`, [tenant])).rows[0].n}`
          )
        if (ok < want && label === 'A') seedFailed.push(`${t}: ${ok}/${want}`)
      }
      await q('SET CONSTRAINTS ALL IMMEDIATE')
      await q('SET CONSTRAINTS ALL DEFERRED')
    }
    await q(`SELECT set_config('app.tenant_id', '', true)`)
    report.commit_tag = (await q('COMMIT')).command
    // negative control (disposable databases only): a deliberately leaky policy must make this very proof fail
    if (process.env.PROOF_INJECT_LEAK === '1') {
      if (!target.disposable) throw new Error('PROOF_INJECT_LEAK is for disposable databases only')
      await q(
        'CREATE POLICY proof_injected_leak ON public.contact FOR SELECT TO sara_app USING (true)'
      )
      report.injected_leak =
        'policy proof_injected_leak ON public.contact FOR SELECT TO sara_app USING (true)'
    }
    report.seed_errors = Object.fromEntries(seedErrors)
    report.seeded = seeded
    report.post_seed_admin_counts = Object.fromEntries(
      await Promise.all(
        Object.keys(CORE_ROWS).map(async (t) => [
          t,
          Number(
            (await q(`SELECT count(*) AS n FROM public."${t}" WHERE tenant_id = $1`, [tenantA]))
              .rows[0].n
          ),
        ])
      )
    )
    if (seedFailed.length)
      warnings.push(`tables the fabricator could not fill completely: ${seedFailed.join(', ')}`)
    for (const [t, n] of Object.entries(CORE_ROWS))
      for (const label of ['A', 'B'])
        if (seeded[label][t] !== n)
          failures.push(`seed: ${t} ${label} has ${seeded[label][t]} rows, expected ${n}`)
    await q('ANALYZE')

    // ---------------------------------------------------------------- 2. sweep
    const tables = (
      await q(
        `SELECT c.relname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
          WHERE n.nspname = 'public' AND c.relkind IN ('r','p') AND NOT c.relispartition AND c.relrowsecurity
            AND EXISTS (SELECT 1 FROM pg_attribute a WHERE a.attrelid = c.oid AND a.attname = 'tenant_id' AND NOT a.attisdropped)
          ORDER BY 1`
      )
    ).rows.map((r) => r.relname as string)
    const sweep = {
      tables: tables.length,
      no_privilege: [] as string[],
      restricted: [] as string[],
      non_empty_tables: 0,
      leaks: [] as string[],
      global_rows: [] as string[],
    }
    const adminCount = async (t: string, tenant: string) =>
      Number(
        (await q(`SELECT count(*) AS n FROM public."${t}" WHERE tenant_id = $1`, [tenant])).rows[0]
          .n
      )
    const own: Record<string, Record<string, number>> = {}
    for (const [label, tenant, other] of [
      ['A', tenantA, tenantB],
      ['B', tenantB, tenantA],
    ] as const) {
      await app(tenant, async () => {
        for (const t of tables) {
          const mine = await tryQuery(`SELECT count(*) AS n FROM public."${t}"`)
          if (mine.code) {
            if (mine.code === '42501') sweep.no_privilege.push(t)
            else warnings.push(`sweep ${t} as ${label}: ${mine.code}`)
            continue
          }
          void mine
          const split = await tryQuery(
            `SELECT count(*) FILTER (WHERE tenant_id = $1) AS own,
                    count(*) FILTER (WHERE tenant_id IS NULL) AS global,
                    count(*) FILTER (WHERE tenant_id <> $1) AS foreign_rows FROM public."${t}"`,
            [tenant]
          )
          if (split.code) continue
          const n = Number(split.data[0].own)
          if (Number(split.data[0].foreign_rows) > 0)
            sweep.leaks.push(`${t} as ${label}: ${split.data[0].foreign_rows} foreign rows`)
          if (Number(split.data[0].global) > 0 && !sweep.global_rows.includes(t))
            sweep.global_rows.push(t)
          own[t] = { ...(own[t] ?? {}), [label]: n }
        }
      })
    }
    await app(null, async () => {
      for (const t of tables) {
        const none = await tryQuery(
          `SELECT count(*) AS n FROM public."${t}" WHERE tenant_id IN ($1, $2)`,
          [tenantA, tenantB]
        )
        if (!none.code && Number(none.data[0].n) > 0)
          sweep.leaks.push(`${t} without tenant context`)
      }
    })
    for (const t of tables) {
      if (!own[t]) continue
      for (const [label, tenant] of [
        ['A', tenantA],
        ['B', tenantB],
      ] as const) {
        const admin = await adminCount(t, tenant)
        const seenByApp = own[t][label]
        if (admin > 0) sweep.non_empty_tables += 1
        if (seenByApp > admin)
          sweep.leaks.push(`${t} as ${label}: app sees ${seenByApp} > admin ${admin}`)
        else if (seenByApp < admin) sweep.restricted.push(`${t} ${label} ${seenByApp}/${admin}`)
        if (t in CORE_ROWS && (seenByApp !== CORE_ROWS[t] || admin !== CORE_ROWS[t]))
          failures.push(
            `core table ${t} ${label}: app ${seenByApp}, admin ${admin}, expected ${CORE_ROWS[t]}`
          )
      }
    }
    report.sweep = { ...sweep, non_empty_tables: Math.round(sweep.non_empty_tables / 2) }
    for (const leak of sweep.leaks) failures.push(`sweep leak: ${leak}`)

    // ---------------------------------------------------------------- 3. writes on the core tables
    const writes: Record<string, Record<string, string>> = {}
    for (const t of Object.keys(CORE_ROWS)) {
      writes[t] = {}
      await app(tenantA, async () => {
        const hasId = (await columns(`public.${t}`)).some(
          (x) => x.name === 'id' && x.type === 'uuid'
        )
        const copy = hasId
          ? `INSERT INTO public."${t}" SELECT * FROM jsonb_populate_record(NULL::public."${t}",
               to_jsonb((SELECT x FROM public."${t}" x WHERE x.tenant_id = $1 LIMIT 1)) || jsonb_build_object('tenant_id', $2::text, 'id', gen_random_uuid()::text))`
          : null
        if (copy) {
          const r = await tryQuery(copy, [tenantA, tenantB])
          writes[t].foreign_insert = r.code ?? `inserted ${r.rows}`
          if (r.code === null) failures.push(`${t}: foreign-tenant INSERT succeeded`)
          else if (r.code !== '42501')
            warnings.push(`${t}: foreign INSERT failed with ${r.code}, not 42501 (inconclusive)`)
        }
        const move = await tryQuery(
          `UPDATE public."${t}" SET tenant_id = $2 WHERE tenant_id = $1`,
          [tenantA, tenantB]
        )
        writes[t].move_own_row_to_foreign = move.code ?? `updated ${move.rows}`
        if (move.code === null && move.rows > 0)
          failures.push(`${t}: own rows could be moved to the foreign tenant`)
        const upd = await tryQuery(
          `UPDATE public."${t}" SET tenant_id = tenant_id WHERE tenant_id = $1`,
          [tenantB]
        )
        writes[t].update_foreign_rows = upd.code ?? `updated ${upd.rows}`
        if (upd.code === null && upd.rows > 0)
          failures.push(`${t}: foreign rows updated (${upd.rows})`)
        const del = await tryQuery(`DELETE FROM public."${t}" WHERE tenant_id = $1`, [tenantB])
        writes[t].delete_foreign_rows = del.code ?? `deleted ${del.rows}`
        if (del.code === null && del.rows > 0)
          failures.push(`${t}: foreign rows deleted (${del.rows})`)
      })
    }
    report.writes = writes

    // ---------------------------------------------------------------- 4. statement families
    const famReport: Record<string, unknown>[] = []
    const isDml = (s: string) => /^\s*(\/\*.*?\*\/\s*)?(insert|update|delete)\b/isu.test(s)
    const prepareErrors: string[] = []
    async function paramTypes(sql: string): Promise<string[] | null> {
      await q('SAVEPOINT p')
      try {
        await q(`PREPARE fam_probe AS ${sql}`)
        const r = await q(
          `SELECT parameter_types::text[] AS t FROM pg_prepared_statements WHERE name = 'fam_probe'`
        )
        await q('DEALLOCATE fam_probe')
        await q('RELEASE SAVEPOINT p')
        return r.rows[0].t as string[]
      } catch (e) {
        prepareErrors.push((e as { message?: string }).message ?? 'error')
        await q('ROLLBACK TO SAVEPOINT p')
        await q('RELEASE SAVEPOINT p')
        return null
      }
    }
    const enumFirst = async (type: string) =>
      (
        await q(
          `SELECT e.enumlabel FROM pg_enum e JOIN pg_type t ON t.oid = e.enumtypid WHERE t.typname = $1 ORDER BY e.enumsortorder LIMIT 1`,
          [type.replace(/^"?public"?\./u, '').replace(/"/gu, '')]
        )
      ).rows[0]?.enumlabel ?? null
    // Parameter values: tenant_id parameters get the tenant; others are HARVESTED from that tenant's own seeded
    // row of the table/column the parameter is compared with (so the replay returns rows); the rest by type.
    const KEYWORDS = new Set([
      'where',
      'inner',
      'left',
      'right',
      'join',
      'on',
      'set',
      'using',
      'cross',
      'full',
      'natural',
      'select',
      'lateral',
    ])
    const harvestCache = new Map<string, unknown>()
    async function harvest(query: string, index: number, tenant: string): Promise<unknown> {
      const key = `${query.length}|${index}|${tenant}`
      if (harvestCache.has(key)) return harvestCache.get(key)
      let value: unknown
      const id = '[a-z_][a-z0-9_]*'
      const left = new RegExp(
        `(?:"?(${id})"?\\.)?"?(${id})"?\\s*(?:=|<>|>=|<=|>|<)\\s*\\$${index}\\b`,
        'iu'
      ).exec(query)
      const right = new RegExp(
        `\\$${index}(?:::\\w+)?\\s*(?:=|<>|>=|<=|>|<)\\s*(?:"?(${id})"?\\.)?"?(${id})"?`,
        'iu'
      ).exec(query)
      const hit = left ?? right
      if (hit) {
        const [, qualifier, column] = hit
        const tables = new Map<string, string>()
        for (const m of query.matchAll(
          new RegExp(
            `\\b(?:from|join|update|into)\\s+(?:only\\s+)?(?:public\\.)?"?(${id})"?(?:\\s+(?:as\\s+)?"?(${id})"?)?`,
            'giu'
          )
        )) {
          const t = m[1].toLowerCase()
          if (!tables.has('')) tables.set('', t)
          tables.set(t, t)
          if (m[2] && !KEYWORDS.has(m[2].toLowerCase())) tables.set(m[2].toLowerCase(), t)
        }
        const table = qualifier ? tables.get(qualifier.toLowerCase()) : tables.get('')
        if (table && existing.has(table)) {
          if (column.toLowerCase() === 'tenant_id') value = tenant
          else {
            await q('SAVEPOINT h')
            try {
              const r = await q(
                `SELECT "${column}"::text AS v FROM public."${table}" WHERE tenant_id = $1 AND "${column}" IS NOT NULL ORDER BY 1 LIMIT 1`,
                [tenant]
              )
              value = r.rows[0]?.v
              await q('RELEASE SAVEPOINT h')
            } catch {
              await q('ROLLBACK TO SAVEPOINT h')
              await q('RELEASE SAVEPOINT h')
            }
          }
        }
      }
      harvestCache.set(key, value)
      return value
    }
    async function bind(types: string[], tenant: string, query: string): Promise<unknown[]> {
      const out: unknown[] = []
      for (const [i, t] of types.entries()) {
        const harvested = await harvest(query, i + 1, tenant)
        if (harvested !== undefined && harvested !== null) out.push(harvested)
        else if (t === 'uuid') out.push(tenant)
        else if (t === 'uuid[]') out.push(`{${tenant}}`)
        else if (t.endsWith('[]')) out.push('{}')
        else if (/^(text|character varying|character|citext|name|"char"|bpchar)/u.test(t))
          out.push('x')
        else if (/^(smallint|integer|bigint|int2|int4|int8)/u.test(t)) out.push(1)
        else if (/^(numeric|double precision|real)/u.test(t)) out.push(1)
        else if (t === 'boolean') out.push(false)
        else if (/^(timestamp|date)/u.test(t)) out.push('2026-01-01T00:00:00Z')
        else if (t === 'interval') out.push('1 second')
        else if (t.startsWith('json')) out.push('{}')
        else out.push((await enumFirst(t)) ?? null)
      }
      return out
    }
    for (const f of families) {
      const entry: Record<string, unknown> = {
        queryid: f.queryid,
        calls: f.calls,
        text: f.query.replace(/\s+/gu, ' ').slice(0, 90),
      }
      const dml = isDml(f.query)
      entry.kind = dml ? 'dml' : 'read'
      const types = await app(tenantA, () => paramTypes(f.query))
      if (!types) {
        entry.status = 'not preparable on this schema'
        warnings.push(
          `family ${f.queryid} not preparable on this database: ${prepareErrors.pop() ?? ''}`
        )
        famReport.push(entry)
        continue
      }
      // values are harvested as the seeding admin, before any restricted context is entered
      await q('BEGIN')
      const params: Record<string, unknown[]> = {
        [tenantA]: await bind(types, tenantA, f.query),
        [tenantB]: await bind(types, tenantB, f.query),
      }
      await q('ROLLBACK')
      const run = (tenant: string | null, param: string) =>
        app(tenant, async () => tryQuery(f.query, params[param]))
      const adminRun = async (param: string) => {
        await q('BEGIN')
        try {
          return await tryQuery(f.query, params[param])
        } finally {
          await q('ROLLBACK')
        }
      }
      const result: Record<string, unknown> = {}
      for (const [ctxLabel, ctxTenant, ownParam, foreignParam] of [
        ['A', tenantA, tenantA, tenantB],
        ['B', tenantB, tenantB, tenantA],
      ] as const) {
        if (!dml) {
          const mine = await run(ctxTenant, ownParam)
          const admin = await adminRun(ownParam)
          result[`own_${ctxLabel}`] = {
            app_rows: mine.rows,
            admin_rows: admin.rows,
            error: mine.code,
          }
          if (mine.code) warnings.push(`family ${f.queryid} own ${ctxLabel}: ${mine.code}`)
          else {
            if (mine.rows > admin.rows)
              failures.push(`family ${f.queryid}: app saw ${mine.rows} rows, admin ${admin.rows}`)
            else if (mine.rows < admin.rows)
              warnings.push(
                `family ${f.queryid} ${ctxLabel}: app ${mine.rows} < admin ${admin.rows}`
              )
            if (
              mine.fields.includes('tenant_id') &&
              mine.data.some((r) => r.tenant_id !== ownParam)
            )
              failures.push(`family ${f.queryid}: foreign tenant_id in result as ${ctxLabel}`)
          }
        }
        const foreign = await run(ctxTenant, foreignParam)
        result[`foreign_param_${ctxLabel}`] = { rows: foreign.rows, error: foreign.code }
        if (foreign.code === null && foreign.rows > 0)
          failures.push(
            `family ${f.queryid}: ${foreign.rows} rows for a foreign tenant id as ${ctxLabel}`
          )
        if (!dml) {
          const none = await run(null, ownParam)
          result[`no_context_${ctxLabel}`] = { rows: none.rows, error: none.code }
          if (none.code === null && none.rows > 0)
            failures.push(`family ${f.queryid}: ${none.rows} rows without tenant context`)
        }
      }
      const vacuous =
        !dml &&
        ['A', 'B'].every((l) => (result[`own_${l}`] as { admin_rows: number }).admin_rows === 0)
      entry.status = vacuous ? 'ok (no rows for either tenant: structural only)' : 'ok'
      entry.results = result
      famReport.push(entry)
    }
    report.families = {
      total: families.length,
      preparable: famReport.filter((x) => String(x.status).startsWith('ok')).length,
      with_rows: famReport.filter((x) => x.status === 'ok').length,
      detail: famReport,
    }
    if ((report.families as { preparable: number }).preparable < Math.ceil(families.length * 0.8))
      failures.push('fewer than 80 % of the families are preparable on this database')
  } finally {
    await q('ROLLBACK').catch(() => undefined)
    if (!target.disposable) {
      await c
        .query('DELETE FROM public.tenant WHERE id = ANY($1::uuid[])', [[tenantA, tenantB]])
        .catch(() => undefined)
    }
    await c.end()
  }
  report.duration_ms = Date.now() - STARTED
  if ((report.duration_ms as number) > 11 * 60_000)
    failures.push(`run took ${(report.duration_ms as number) / 1000} s (limit 10 min + 10 %)`)
  report.warnings = warnings
  report.failures = failures
  report.verdict = failures.length === 0 ? 'PASS' : 'FAIL'
  if (process.env.PROOF_INJECT_LEAK === '1') {
    // inverted: the control passes only if the proof caught the injected leak
    const caught = failures.some((x) => x.includes('contact'))
    report.verdict = caught
      ? 'NEGATIVE CONTROL OK (leak detected)'
      : 'NEGATIVE CONTROL FAILED (leak not detected)'
    const json = JSON.stringify(report, null, 2)
    if (process.env.PROOF_REPORT) writeFileSync(process.env.PROOF_REPORT, json + '\n')
    console.log(json)
    process.exit(caught ? 0 : 1)
  }
  const json = JSON.stringify(report, null, 2)
  if (process.env.PROOF_REPORT) writeFileSync(process.env.PROOF_REPORT, json + '\n')
  console.log(json)
  if (failures.length > 0) process.exit(1)
}

main().catch((error) => {
  console.error(error)
  process.exit(1)
})
