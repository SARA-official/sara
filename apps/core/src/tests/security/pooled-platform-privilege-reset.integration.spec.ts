import { randomUUID } from 'node:crypto'
import pg from 'pg'
import { sql } from 'kysely'
import { afterAll, describe, expect, it, vi } from 'vitest'

import { installTenantContextPoolHardening } from '../../config/tenant-context-pool'
import { env } from '../../config/env'
import { createDatabase } from '../../config/database-runtime'
import { DatabaseConnectionScope } from '../../config/database-connection-scope'
import { createDbStatementCounterScope } from '../../config/db-statement-counter'
import { runWithDatabaseTenantContext } from '../../services/DatabaseTenantContext'

/**
 * G0-S1 regression suite (Decision 0002 §2), Postgres half.
 *
 * The context GUCs are session-scoped, so before G0-S1 a connection released after a
 * platform-admin request kept `app.is_platform_admin='true'` at the Postgres session level while
 * it idled in the pool. The only barrier was the JS memoization in the patched `query()` — one
 * unpatched query path was enough for cross-tenant access with platform privilege.
 *
 * These tests read the connection through `__saraTenantContextOriginalQuery`, the pre-patch
 * query function: that is exactly the unpatched path the finding is about, so what it observes
 * is the real Postgres session state and not something the patch arranged.
 */

interface PrivilegeProbe {
  elevated: boolean
  can_access: boolean
  tenant_id: string
}

/**
 * `app_can_access_tenant()` answers NULL, not false, once `app.tenant_id` is cleared: the
 * comparison against a NULL current tenant is unknown, and `false OR unknown` is unknown. RLS
 * denies on both, so the coalesce states the deny explicitly instead of asserting on NULL.
 */
const PROBE_SQL = `
  SELECT
    public.app_is_platform_admin() AS elevated,
    coalesce(public.app_can_access_tenant($1::uuid), false) AS can_access,
    coalesce(current_setting('app.tenant_id', true), '') AS tenant_id
`

const elevatedContext = {
  tenantId: randomUUID(),
  userId: randomUUID(),
  tenantRole: 'platform_admin',
  isPlatformAdmin: true,
}

// max: 1 — every checkout in this file is the same physical connection, which is what makes
// "released, then reused" observable at all.
const pool = new pg.Pool({ connectionString: env.DATABASE_URL, max: 1 })
installTenantContextPoolHardening(pool)
const adminUrl = process.env.PLATFORM_ADMIN_DATABASE_URL
if (!adminUrl) throw new Error('PLATFORM_ADMIN_DATABASE_URL is required for the admin pool security test')
const adminPool = new pg.Pool({ connectionString: adminUrl, max: 1 })
installTenantContextPoolHardening(adminPool, { privilegedPool: true })

function unpatchedQuery(
  client: pg.PoolClient
): (config: pg.QueryConfig) => Promise<pg.QueryResult> {
  const raw = (client as unknown as { __saraTenantContextOriginalQuery?: (config: any) => any })
    .__saraTenantContextOriginalQuery
  if (!raw) {
    throw new Error('Connection was not hardened: no unpatched query path to probe')
  }
  return raw as (config: pg.QueryConfig) => Promise<pg.QueryResult>
}

async function probeUnpatched(client: pg.PoolClient): Promise<PrivilegeProbe> {
  const result = await unpatchedQuery(client)({
    text: PROBE_SQL,
    values: [elevatedContext.tenantId],
  })
  return result.rows[0] as PrivilegeProbe
}

describe('pooled connections carry no platform privilege after release', () => {
  afterAll(async () => {
    // Let the last release's clearing statement settle before the pool tears its clients down.
    await new Promise((resolve) => setImmediate(resolve))
    await pool.end()
    await adminPool.end()
  })

  it('clears admin pool context and ordinary requests have no platform authority', async () => {
    const client = await adminPool.connect()
    await runWithDatabaseTenantContext(elevatedContext, async () => {
      const result = await client.query<PrivilegeProbe>(PROBE_SQL, [elevatedContext.tenantId])
      expect(result.rows[0]).toMatchObject({ elevated: true, tenant_id: elevatedContext.tenantId })
    })
    client.release()
    const reused = await adminPool.connect()
    try {
      expect((await probeUnpatched(reused)).tenant_id).toBe('')
    } finally { reused.release() }
    const ordinary = await pool.connect()
    try {
      const result = await runWithDatabaseTenantContext({ ...elevatedContext, isPlatformAdmin: false },
        () => ordinary.query<PrivilegeProbe>(PROBE_SQL, [randomUUID()]))
      expect(result.rows[0]).toMatchObject({ elevated: false, can_access: false })
    } finally { ordinary.release() }
  })

  it('does not leak the previous tenant to the next checkout of the same connection', async () => {
    const firstTenant = randomUUID()
    const secondTenant = randomUUID()

    const first = await pool.connect()
    await runWithDatabaseTenantContext(
      { tenantId: firstTenant, userId: randomUUID(), tenantRole: 'admin', isPlatformAdmin: false },
      async () => {
        await first.query('SELECT 1')
      }
    )
    first.release()

    const second = await pool.connect()
    try {
      const beforeContext = await probeUnpatched(second)
      expect(beforeContext.tenant_id).toBe(firstTenant)
      expect(beforeContext.elevated).toBe(false)

      await runWithDatabaseTenantContext(
        {
          tenantId: secondTenant,
          userId: randomUUID(),
          tenantRole: 'user',
          isPlatformAdmin: false,
        },
        async () => {
          const result = await second.query<{ tenant_id: string; elevated: boolean }>(
            `SELECT coalesce(current_setting('app.tenant_id', true), '') AS tenant_id,
                    public.app_is_platform_admin() AS elevated`
          )
          expect(result.rows[0].tenant_id).toBe(secondTenant)
          expect(result.rows[0].elevated).toBe(false)
        }
      )
    } finally {
      second.release()
    }
  })

  it('re-establishes an identical context after release rather than trusting the memo', async () => {
    const client = await adminPool.connect()
    await runWithDatabaseTenantContext(elevatedContext, async () => {
      await client.query('SELECT 1')
    })
    client.release()

    // Same context object, same context key: the pre-G0-S1 memoization would short-circuit here
    // and the query would run on whatever the connection happened to hold.
    const reused = await adminPool.connect()
    try {
      await runWithDatabaseTenantContext(elevatedContext, async () => {
        const result = await reused.query<PrivilegeProbe>(PROBE_SQL, [elevatedContext.tenantId])
        expect(result.rows[0].elevated).toBe(true)
        expect(result.rows[0].tenant_id).toBe(elevatedContext.tenantId)
      })
    } finally {
      reused.release()
    }

    const idle = await adminPool.connect()
    try {
      expect((await probeUnpatched(idle)).tenant_id).toBe('')
    } finally {
      idle.release()
    }
  })


  it('reapplies tenant authority after a retained admin savepoint restores the old session GUCs', async () => {
    const client = await pool.connect()
    const tenantContext = {
      tenantId: randomUUID(), userId: randomUUID(), tenantRole: 'user', isPlatformAdmin: false,
    }
    try {
      await runWithDatabaseTenantContext(elevatedContext, async () => {
        await client.query('BEGIN')
        await client.query('SAVEPOINT admin_scope')
      })
      await runWithDatabaseTenantContext(tenantContext, async () => {
        const before = await client.query<PrivilegeProbe>(PROBE_SQL, [elevatedContext.tenantId])
        expect(before.rows[0]).toMatchObject({ elevated: false, can_access: false, tenant_id: tenantContext.tenantId })
        await client.query('ROLLBACK TO SAVEPOINT admin_scope')
        // Positive control: PostgreSQL really restored the pre-savepoint tenant
        // settings. The following patched data query must not trust its stale memo.
        expect((await probeUnpatched(client)).tenant_id).toBe(elevatedContext.tenantId)
        const after = await client.query<PrivilegeProbe>(PROBE_SQL, [elevatedContext.tenantId])
        expect(after.rows[0]).toMatchObject({ elevated: false, can_access: false, tenant_id: tenantContext.tenantId })
        await client.query('ROLLBACK')
      })
    } finally {
      try { await unpatchedQuery(client)({ text: 'ROLLBACK' }) }
      finally { client.release() }
    }
  })

  it('can roll back an aborted transaction after an identity change before restoring tenant authority', async () => {
    const client = await pool.connect()
    const firstTenant = { tenantId: randomUUID(), userId: randomUUID(), tenantRole: 'user', isPlatformAdmin: false }
    const nextTenant = { ...firstTenant, tenantId: randomUUID(), userId: randomUUID() }
    try {
      await runWithDatabaseTenantContext(elevatedContext, () => client.query('BEGIN'))
      await runWithDatabaseTenantContext(firstTenant, async () => {
        await expect(client.query('SELECT 1 / 0')).rejects.toMatchObject({ code: '22012' })
      })
      await runWithDatabaseTenantContext(nextTenant, async () => {
        // A set_config issued before ROLLBACK would itself fail with 25P02.
        await expect(client.query('ROLLBACK')).resolves.toBeDefined()
        const restored = await client.query<PrivilegeProbe>(PROBE_SQL, [elevatedContext.tenantId])
        expect(restored.rows[0]).toMatchObject({ elevated: false, can_access: false, tenant_id: nextTenant.tenantId })
      })
    } finally {
      try { await unpatchedQuery(client)({ text: 'ROLLBACK' }) }
      finally { client.release() }
    }
  })

  it('uses one native Kysely backend throughout a request while every tenant/admin change remains effective', async () => {
    const oldPoolMax = process.env.DATABASE_POOL_MAX
    process.env.DATABASE_POOL_MAX = '1'
    const database = (() => {
      try { return createDatabase() }
      finally {
        if (oldPoolMax === undefined) delete process.env.DATABASE_POOL_MAX
        else process.env.DATABASE_POOL_MAX = oldPoolMax
      }
    })()
    const scope = new DatabaseConnectionScope()
    const tenant = { tenantId: randomUUID(), userId: randomUUID(), tenantRole: 'user', isPlatformAdmin: false }
    const probe = () => sql<{ pid: number; role: string; tenant_id: string; elevated: boolean; foreign_access: boolean }>`
      SELECT pg_backend_pid() AS pid, current_user AS role,
        coalesce(current_setting('app.tenant_id', true), '') AS tenant_id,
        public.app_is_platform_admin() AS elevated,
        coalesce(public.app_can_access_tenant(${elevatedContext.tenantId}::uuid), false) AS foreign_access
    `.execute(database).then(result => result.rows[0]!)
    const counter = createDbStatementCounterScope()
    try {
      const seen = await counter.run(() => scope.run(async () => [
        await runWithDatabaseTenantContext({ ...elevatedContext, isPlatformAdmin: false }, probe),
        await runWithDatabaseTenantContext(tenant, probe),
        await runWithDatabaseTenantContext(tenant, probe),
      ]))
      // Three business queries. Only the first context statement of a connection is a round trip
      // of its own; the next identity change travels with its statement.
      expect(counter.wireQueries()).toBe(4)
      expect(new Set(seen.map(row => row.pid)).size).toBe(1)
      expect(seen.every(row => row.role === 'sara_app')).toBe(true)
      expect(seen[0]).toMatchObject({ elevated: false, foreign_access: true, tenant_id: elevatedContext.tenantId })
      expect(seen[1]).toMatchObject({ elevated: false, foreign_access: false, tenant_id: tenant.tenantId })
      expect(seen[2]).toMatchObject({ elevated: false, foreign_access: false, tenant_id: tenant.tenantId })
      await scope.close()
      expect(counter.wireQueries()).toBe(4) // known ordinary context is retained
      const cleared = await runWithDatabaseTenantContext({}, probe)
      expect(cleared.pid).toBe(seen[0]!.pid)
      expect(cleared).toMatchObject({ elevated: false, foreign_access: false, tenant_id: '' })
      // Same ten real reads/actor, existing checkout path versus bounded request.
      // This is a wire-count proof, not a latency claim for the shared Demo.
      const compare = async (pinned: boolean) => {
        const measured = createDbStatementCounterScope()
        const wireAfterRead: number[] = []
        const step = new DatabaseConnectionScope()
        const read = () => runWithDatabaseTenantContext(tenant, async () => {
          const rows = []
          for (let i = 0; i < 10; i++) {
            rows.push(await probe())
            wireAfterRead.push(measured.wireQueries())
          }
          return rows
        })
        const rows = await measured.run(async () => {
          if (!pinned) return read()
          try { return await step.run(read) }
          finally { await step.close() }
        })
        return { rows, wireAfterRead, wire: measured.wireQueries() }
      }
      const baseline = await compare(false), pinned = await compare(true)
      expect(pinned.rows).toEqual(baseline.rows)
      // An internal task verifies the session GUCs on every checkout, even for the same actor. The
      // verification shares the round trip of the checkout's first read.
      expect(baseline.wireAfterRead).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10])
      expect(pinned.wireAfterRead).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10])
      expect(baseline.wire).toBe(10)
      expect(pinned.wire).toBe(10)
    } finally {
      try { await scope.close() }
      finally { await database.destroy() }
    }
  })

  it('shares one round trip between context and statement without ever running it under the old context', async () => {
    const own = new pg.Pool({ connectionString: env.DATABASE_URL, max: 1 })
    installTenantContextPoolHardening(own)
    const warned = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const tenantA = { tenantId: randomUUID(), userId: randomUUID(), tenantRole: 'user', isPlatformAdmin: false }
    const tenantB = { ...tenantA, tenantId: randomUUID(), userId: randomUUID() }
    const seen = 'SELECT current_setting(\'app.tenant_id\', true) AS tenant_id, $1::int AS n'
    const use = async <T>(context: typeof tenantA, work: (client: pg.PoolClient) => Promise<T>) => {
      const client = await own.connect()
      try { return await runWithDatabaseTenantContext(context, () => work(client)) }
      finally { client.release() }
    }
    const tenantSeen = (context: typeof tenantA) => use(context, async client =>
      (await client.query<{ tenant_id: string }>(seen, [1])).rows[0]!.tenant_id)
    try {
      expect(await tenantSeen(tenantA)).toBe(tenantA.tenantId)
      expect(await tenantSeen(tenantB)).toBe(tenantB.tenantId)
      // A failing statement takes the context of its round trip back; the next one applies it again.
      await use(tenantA, async client => {
        await expect(client.query('SELECT 1 / $1::int', [0])).rejects.toMatchObject({ code: '22012' })
        expect((await probeUnpatched(client)).tenant_id).toBe(tenantB.tenantId)
        expect((await client.query(seen, [1])).rows[0].tenant_id).toBe(tenantA.tenantId)
      })
      // BEGIN keeps the context in its own round trip, so a rollback cannot take it back.
      await use(tenantB, async client => {
        await client.query('BEGIN')
        expect((await client.query(seen, [1])).rows[0].tenant_id).toBe(tenantB.tenantId)
        await client.query('ROLLBACK')
        expect((await client.query(seen, [1])).rows[0].tenant_id).toBe(tenantB.tenantId)
      })
      expect(warned.mock.calls.some(([line]) => String(line).includes('tenant_context_drift'))).toBe(false)
      // A statement changed the session behind the pool's back: reported, and corrected first.
      await use(tenantA, async client => {
        await client.query(seen, [1])
        await unpatchedQuery(client)({ text: `SELECT set_config('app.tenant_id', '${tenantB.tenantId}', false)` })
      })
      expect(await tenantSeen(tenantA)).toBe(tenantA.tenantId)
      expect(warned.mock.calls.filter(([line]) => String(line).includes('tenant_context_drift'))).toHaveLength(1)
      // The context statement fails: the server must skip the statement behind it.
      await use(tenantA, async client => {
        await client.query('CREATE TEMP TABLE context_first_probe (n int)')
        await unpatchedQuery(client)({ text: 'DEALLOCATE sara_tenant_context_v1' })
      })
      await use(tenantB, async client => {
        await expect(client.query('INSERT INTO context_first_probe VALUES ($1)', [1]))
          .rejects.toMatchObject({ code: '26000' })
        const rows = await unpatchedQuery(client)({ text: 'SELECT count(*)::int AS n FROM context_first_probe' })
        expect(rows.rows[0].n).toBe(0)
      })
    } finally {
      warned.mockRestore()
      await own.end()
    }
  })

  it('shows each identity only its own rows in the first checks of a connection, also after a failed one', async () => {
    const adminDatabase = process.env.SARA_TEST_ADMIN_DATABASE_URL
    if (!adminDatabase) throw new Error('SARA_TEST_ADMIN_DATABASE_URL is required for the rows of this test')
    const a = { tenantId: randomUUID(), userId: randomUUID(), tenantRole: 'user', isPlatformAdmin: false }
    // Another workspace, and a colleague in the workspace of the first person.
    const b = { ...a, tenantId: randomUUID(), userId: randomUUID() }, colleague = { ...a, userId: randomUUID() }
    const identities = [a, b, colleague]
    const fixture = new pg.Client({ connectionString: adminDatabase })
    await fixture.connect()
    const contacts: string[] = []
    // The marker of the check before a send: it brings the context statement with the setting for a kept plan.
    const text = `/* named_plan:chat_disclosure_rows_v1 */ SELECT app_current_tenant_id()::text AS tenant, app_current_user_id()::text AS person,
      (SELECT array_agg(tenant_id::text) FROM contact WHERE id=ANY($1::uuid[])) AS contacts,
      (SELECT array_agg(user_id::text) FROM user_preferences WHERE user_id=ANY($2::uuid[])) AS preferences,
      current_setting('plan_cache_mode') AS mode, 1 / $3::int AS n`
    const only = (who: typeof a) => ({ tenant: who.tenantId, person: who.userId, contacts: [who.tenantId], preferences: [who.userId], mode: 'force_generic_plan', n: 1 })
    try {
      await fixture.query('BEGIN')
      await fixture.query('SET LOCAL session_replication_role=replica')
      for (const tenant of [a.tenantId, b.tenantId]) {
        const id = randomUUID()
        contacts.push(id)
        await fixture.query("INSERT INTO contact(id,tenant_id,first_name,last_name) VALUES ($1,$2,'Own','Row')", [id, tenant])
      }
      for (const who of identities) await fixture.query('INSERT INTO user_preferences(user_id) VALUES ($1)', [who.userId])
      await fixture.query('COMMIT')
      const everyone = identities.map(who => who.userId)
      // What the first check of the connection does, and what the connection has already run.
      for (const divisor of [1, 0]) for (const used of [false, true]) for (const next of [b, colleague]) {
        const own = new pg.Pool({ connectionString: env.DATABASE_URL, max: 1 })
        installTenantContextPoolHardening(own)
        const pids = new Set<number>()
        const as = async <T>(who: typeof a, work: (client: pg.PoolClient) => Promise<T>) => {
          const client = await own.connect()
          try {
            pids.add((client as unknown as { processID: number }).processID)
            return await runWithDatabaseTenantContext(who, () => work(client))
          } finally { client.release() }
        }
        const known = (client: pg.PoolClient) => Object.keys((client as unknown as { connection: { parsedStatements: object } }).connection.parsedStatements)
        const check = (client: pg.PoolClient, by = 1) => client.query(text, [contacts, everyone, by])
        try {
          if (used) await as(a, client => client.query('SELECT $1::int', [1]))
          await as(a, async client => {
            expect(known(client)).not.toContain('sara_chat_disclosure_context_v1')
            if (divisor) expect((await check(client)).rows[0]).toEqual(only(a))
            else await expect(check(client, 0)).rejects.toMatchObject({ code: '22012' })
            expect(known(client)).toContain('sara_chat_disclosure_context_v1')
            // From the first use on the connection keeps the plan. A plan for one use would count as a custom one.
            if (divisor) expect((await client.query("SELECT generic_plans::int AS kept, custom_plans::int AS made FROM pg_prepared_statements WHERE name LIKE 'chat_disclosure_rows_v1_%'")).rows)
              .toEqual([{ kept: 1, made: 0 }])
          })
          expect((await as(next, client => check(client))).rows[0]).toEqual(only(next))
          // The setting for the plan stays with the check, and the next statement keeps the identity.
          expect((await as(next, client => client.query("SELECT current_setting('plan_cache_mode') AS mode, app_current_user_id()::text AS person, $1::int AS n", [1]))).rows[0])
            .toEqual({ mode: 'auto', person: next.userId, n: 1 })
          // A later check that fails, and the first person again.
          await as(next, client => expect(check(client, 0)).rejects.toMatchObject({ code: '22012' }))
          expect((await as(a, client => check(client))).rows[0]).toEqual(only(a))
          expect(pids.size).toBe(1)
        } finally { await own.end() }
        // Side by side on a new connection: the second waits for both round trips of the first.
        const beside = new pg.Pool({ connectionString: env.DATABASE_URL, max: 1 })
        installTenantContextPoolHardening(beside)
        const logged = vi.spyOn(console, 'error').mockImplementation(() => {})
        const client = await beside.connect()
        try {
          const [first, second, third] = await Promise.allSettled([
            runWithDatabaseTenantContext(a, () => check(client, divisor)),
            runWithDatabaseTenantContext(next, () => check(client)),
            runWithDatabaseTenantContext(a, () => check(client)),
          ])
          if (divisor) expect((first as PromiseFulfilledResult<pg.QueryResult>).value.rows[0]).toEqual(only(a))
          else expect((first as PromiseRejectedResult).reason).toMatchObject({ code: '22012' })
          expect((second as PromiseFulfilledResult<pg.QueryResult>).value.rows[0]).toEqual(only(next))
          expect((third as PromiseFulfilledResult<pg.QueryResult>).value.rows[0]).toEqual(only(a))
        } finally {
          logged.mockRestore()
          client.release()
          await beside.end()
        }
      }
    } finally {
      await fixture.query('ROLLBACK')
      await fixture.query('DELETE FROM contact WHERE id=ANY($1::uuid[])', [contacts])
      await fixture.query('DELETE FROM user_preferences WHERE user_id=ANY($1::uuid[])', [identities.map(who => who.userId)])
      await fixture.end()
    }
  }, 60_000)

  it('keeps each statement under its own identity when several wait on one client', async () => {
    const own = new pg.Pool({ connectionString: env.DATABASE_URL, max: 1 })
    installTenantContextPoolHardening(own)
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {})
    const a = { tenantId: randomUUID(), userId: randomUUID(), tenantRole: 'user', isPlatformAdmin: false }
    const b = { ...a, tenantId: randomUUID(), userId: randomUUID() }
    const seen = "SELECT current_setting('app.tenant_id', true) AS tenant_id"
    const client = await own.connect()
    const as = (context: typeof a, text: string, values?: unknown[]) => runWithDatabaseTenantContext(context,
      () => client.query(text, values)).then(result => result.rows[0]?.tenant_id as string | undefined)
    try {
      await as(a, seen)
      // Shared then separate, separate then shared, and a sibling that trusts the memo.
      for (const [one, two] of [[seen, `${seen};`], [`${seen};`, seen], [seen, seen]] as const) {
        await as(a, seen)
        expect(await Promise.all([as(a, one), as(b, two), as(a, seen), as(b, `${seen};`), as(a, `${seen};`)]))
          .toEqual([a.tenantId, b.tenantId, a.tenantId, b.tenantId, a.tenantId])
      }
      // Indentation in front of another word must not send the pattern into backtracking.
      const started = Date.now()
      const indent = `\n${' '.repeat(200)}`
      await client.query('CREATE TEMP TABLE indented_probe (n int)')
      for (const [context, text] of [[b, 'SET statement_timeout = 0'], [a, 'BEGIN'], [b, 'LOCK TABLE indented_probe'],
        [a, 'ROLLBACK'], [b, '(SELECT 1)'], [a, 'SELECT 1'], [b, '/* a */ /* b */ '.repeat(40) + 'SHOW timezone']] as const) {
        await as(context, indent + text)
      }
      expect(Date.now() - started).toBeLessThan(2000)
      // pg refuses the second text of one name; the first runs and the connection stays usable.
      await as(a, seen)
      const named = (text: string) => runWithDatabaseTenantContext(b, () => client.query({ name: 'refused_probe', text }))
      const [first, second] = await Promise.allSettled([named(seen), named(`${seen} WHERE true`)])
      expect(first.status).toBe('fulfilled')
      expect(String((second as PromiseRejectedResult).reason)).toContain('Prepared statements must be unique')
      expect(await as(a, seen)).toBe(a.tenantId)
      // A failed statement on a raw client still names its caller.
      const failure = await (async function namedCaller() {
        await runWithDatabaseTenantContext(b, async () => { await client.query('SELECT 1 / $1::int', [0]) })
      })().then(() => undefined, (error: Error) => error)
      expect(failure?.stack).toContain('pooled-platform-privilege-reset')
      expect(logged.mock.calls.some(([line]) => String(line).includes('tenant_context_concurrent_identity'))).toBe(true)
    } finally {
      logged.mockRestore()
      client.release()
      await own.end()
    }
  }, 10_000)

  it('runs the next borrower under its own identity beside what a failed transaction left behind', async () => {
    const oldPoolMax = process.env.DATABASE_POOL_MAX
    process.env.DATABASE_POOL_MAX = '1'
    const database = createDatabase()
    if (oldPoolMax === undefined) delete process.env.DATABASE_POOL_MAX
    else process.env.DATABASE_POOL_MAX = oldPoolMax
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {})
    const a = { tenantId: randomUUID(), userId: randomUUID(), tenantRole: 'user', isPlatformAdmin: false }
    const b = { ...a, tenantId: randomUUID(), userId: randomUUID() }
    const who = (db: typeof database) => sql<{ t: string }>`SELECT current_setting('app.tenant_id', true) AS t`
      .execute(db).then(result => result.rows[0]!.t)
    try {
      for (let round = 0; round < 10; round++) {
        const left: Promise<unknown>[] = []
        await expect(runWithDatabaseTenantContext(a, () => database.transaction().execute(async trx => {
          const sibling = () => { const pending = who(trx as never); left.push(pending); return pending }
          await Promise.all([sql`SELECT 1 / ${0}::int`.execute(trx), sibling(), sibling(), sibling(), sibling()])
        }))).rejects.toMatchObject({ code: '22012' })
        const mine = await runWithDatabaseTenantContext(b, () => database.connection().execute(async connection => {
          const rows = []
          for (let i = 0; i < 5; i++) rows.push(await who(connection))
          return rows
        }))
        expect(mine).toEqual(Array(5).fill(b.tenantId))
        for (const outcome of await Promise.allSettled(left)) {
          if (outcome.status === 'fulfilled') expect(outcome.value).toBe(a.tenantId)
        }
      }
    } finally {
      logged.mockRestore()
      await database.destroy()
    }
  })

  it('refuses what is left of an ended transaction, without touching the next borrower', async () => {
    const oldPoolMax = process.env.DATABASE_POOL_MAX
    process.env.DATABASE_POOL_MAX = '1'
    const database = createDatabase()
    if (oldPoolMax === undefined) delete process.env.DATABASE_POOL_MAX
    else process.env.DATABASE_POOL_MAX = oldPoolMax
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {})
    const a = { tenantId: randomUUID(), userId: randomUUID(), tenantRole: 'user', isPlatformAdmin: false }
    const b = { ...a, tenantId: randomUUID(), userId: randomUUID() }
    const one = <T>(text: ReturnType<typeof sql<T>>, db: typeof database) => text.execute(db).then(result => result.rows[0])
    const count = (db: typeof database) => one(sql<{ n: number }>`SELECT count(*)::int AS n FROM pg_temp.left_probe`, db).then(row => row!.n)
    try {
      // One pooled connection, so the temporary table is there for every borrower.
      await sql`CREATE TEMP TABLE left_probe (n int UNIQUE DEFERRABLE INITIALLY DEFERRED)`.execute(database)
      for (let round = 0; round < 10; round++) {
        const left: Promise<unknown>[] = []
        const failed = runWithDatabaseTenantContext(a, () => database.transaction().execute(async trx => {
          const all = [sql`SELECT 1 / ${0}::int`.execute(trx), sql`SELECT ${1}::int`.execute(trx),
            sql`INSERT INTO pg_temp.left_probe VALUES (${round})`.execute(trx)]
          for (const statement of all) left.push(statement.then(() => 'ran', (error: Error) => error.message))
          await Promise.all(all)
        }))
        const next = runWithDatabaseTenantContext(b, () => database.transaction().execute(async trx => {
          await sql`SELECT ${1}::int`.execute(trx)
          return count(trx as never)
        }))
        await expect(failed).rejects.toMatchObject({ code: '22012' })
        await expect(next).resolves.toBe(0)
        // One may still reach the aborted transaction before its ROLLBACK; none runs after it.
        const outcomes = (await Promise.all(left)).slice(1) as string[]
        for (const outcome of outcomes) expect(outcome).toMatch(/STATEMENT_AFTER_TRANSACTION_END|transaction is aborted/)
        expect(outcomes.at(-1)).toContain('STATEMENT_AFTER_TRANSACTION_END')
      }
      expect(logged.mock.calls.some(([line]) => String(line).includes('statement_after_transaction_end'))).toBe(true)
      logged.mockClear()
      await runWithDatabaseTenantContext(a, async () => {
        // A transaction on a connection() scope ends itself, not the scope.
        await database.connection().execute(async connection => {
          await connection.transaction().execute(trx => sql`SELECT 1`.execute(trx))
          expect(await count(connection as never)).toBe(0)
          await expect(connection.transaction().execute(async () => { throw new Error('rolled back') })).rejects.toThrow('rolled back')
          expect(await count(connection as never)).toBe(0)
        })
        // A failed COMMIT keeps its own error; the ROLLBACK behind it passes.
        await expect(database.transaction().execute(async trx => {
          await sql`INSERT INTO pg_temp.left_probe VALUES (1), (1)`.execute(trx)
        })).rejects.toMatchObject({ code: '23505' })
        // Savepoints and a controlled transaction keep working up to their end.
        const controlled = await database.startTransaction().execute()
        const point = await controlled.savepoint('left_point').execute()
        await sql`INSERT INTO pg_temp.left_probe VALUES (100)`.execute(point)
        const back = await point.rollbackToSavepoint('left_point').execute()
        expect(await count(back as never)).toBe(0)
        await back.releaseSavepoint('left_point').execute()
        await back.commit().execute()
        // Kept beyond its transaction: refused, not run on a connection it no longer owns.
        let kept!: typeof database
        await database.transaction().execute(async trx => { kept = trx as never })
        await expect(count(kept)).rejects.toThrow('STATEMENT_AFTER_TRANSACTION_END')
        expect(await count(database)).toBe(0)
      })
      expect(logged.mock.calls.filter(([line]) => String(line).includes('statement_after_transaction_end'))).toHaveLength(1)
    } finally {
      logged.mockRestore()
      await database.destroy()
    }
  })

  it('allows the current tenant but rejects a foreign tenant with 42501 on the retained sara_app checkout', async () => {
    const client = await pool.connect()
    const tenantContext = { tenantId: randomUUID(), userId: randomUUID(), tenantRole: 'user', isPlatformAdmin: false }
    let created = false
    try {
      const role = await client.query<{ role: string }>('SELECT current_user AS role')
      expect(role.rows[0]?.role).toBe('sara_app')
      // A connection-local sentinel isolates this RLS proof from product tables,
      // source triggers and real data. FORCE also covers the table owner sara_app.
      await client.query('CREATE TEMP TABLE h2_context_rls_probe (tenant_id uuid NOT NULL)')
      created = true
      await client.query('ALTER TABLE h2_context_rls_probe ENABLE ROW LEVEL SECURITY')
      await client.query('ALTER TABLE h2_context_rls_probe FORCE ROW LEVEL SECURITY')
      await client.query(`CREATE POLICY h2_tenant_boundary ON h2_context_rls_probe
        USING (public.app_can_access_tenant(tenant_id))
        WITH CHECK (public.app_can_access_tenant(tenant_id))`)
      await runWithDatabaseTenantContext(tenantContext, async () => {
        await expect(client.query('INSERT INTO h2_context_rls_probe VALUES ($1::uuid)', [tenantContext.tenantId]))
          .resolves.toMatchObject({ rowCount: 1 })
        await expect(client.query('INSERT INTO h2_context_rls_probe VALUES ($1::uuid)', [elevatedContext.tenantId]))
          .rejects.toMatchObject({ code: '42501' })
        const visible = await client.query<{ tenant_id: string }>('SELECT tenant_id FROM h2_context_rls_probe')
        expect(visible.rows).toEqual([{ tenant_id: tenantContext.tenantId }])
      })
    } finally {
      try { if (created) await unpatchedQuery(client)({ text: 'DROP TABLE h2_context_rls_probe' }) }
      finally { client.release() }
    }
  })
})
