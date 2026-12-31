import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import Fastify from 'fastify'
import { Kysely, PostgresDialect } from 'kysely'
import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

import type { Database } from '../../config/database'
import { memoryInspectionRoutes } from '../../routes/memory-inspection'
import {
  AtomicUnitMemoryInspectionService,
  MEMORY_INSPECTION_OBJECT_TYPES,
} from './AtomicUnitMemoryInspectionService'

vi.mock('./AtomicUnitProductionRuntime', () => ({
  getAtomicUnitProductionRuntime: () => { throw new Error('not used with injected inspection ports') },
}))
vi.mock('../../middleware/auth', () => ({
  requireAuth: async (request: { tenantId: string; user: { id: string; tenant_id: string } }) => {
    request.tenantId = tenantId
    request.user = { id: userId, tenant_id: tenantId }
  },
}))

const databaseUrl = process.env.SARA_ATOMIC_UNITS_REHEARSAL_DATABASE_URL
const integration = databaseUrl ? describe.sequential : describe.skip
const tenantId = randomUUID()
const otherTenantId = randomUUID()
const userId = randomUUID()
const colleagueId = randomUUID()
const foreignUserId = randomUUID()
const fixtureSchema = `memory_cache_176_${randomUUID().replaceAll('-', '')}`
const migration = readFileSync(new URL(
  '../../../../../database/migrations/V20261103113500__memory_inspection_overview_cache.sql', import.meta.url
), 'utf8')
const decouplingMigration = readFileSync(new URL(
  '../../../../../database/migrations/V20261106004500__memory_overview_decouple_invalidation.sql', import.meta.url
), 'utf8')
const savedRows = MEMORY_INSPECTION_OBJECT_TYPES.map(object_type => ({
  object_type, object_count: 13, unit_count: 29,
  latest_observed_at: '2026-11-01T10:00:00.000Z', wiki_available: true,
}))

function deferred() {
  let resolve!: () => void
  const promise = new Promise<void>(done => { resolve = done })
  return { promise, resolve }
}

integration('1.76 persisted overview cache, isolation and source invalidation', () => {
  let admin: pg.Pool
  let pool: pg.Pool
  let db: Kysely<Database>
  let service: AtomicUnitMemoryInspectionService
  let sleep = false
  let computations = 0
  let sleepStarted = deferred()
  let persisted = deferred()
  let computeGate: { entered: ReturnType<typeof deferred>; resume: ReturnType<typeof deferred> } | null = null

  async function actor<T>(action: (client: pg.PoolClient) => Promise<T>) {
    const client = await admin.connect()
    try {
      await client.query('BEGIN')
      await client.query('SET LOCAL ROLE sara_app')
      await client.query(`SELECT set_config('app.tenant_id',$1,true), set_config('app.user_id',$2,true),
        set_config('app.is_platform_admin','false',true)`, [tenantId, userId])
      const result = await action(client)
      await client.query('COMMIT')
      return result
    } catch (error) {
      await client.query('ROLLBACK')
      throw error
    } finally { client.release() }
  }

  async function seedSaved(computedAt: Date | null = new Date()) {
    await admin.query('DELETE FROM public.memory_inspection_overview_dirty WHERE tenant_id IN ($1,$2)', [tenantId, otherTenantId])
    await admin.query(`INSERT INTO public.memory_inspection_overview_cache
      (tenant_id,user_id,object_types,computed_at) VALUES
      ($1,$2,$6::jsonb,$7),($1,$3,$6::jsonb,$7),($4,$5,$6::jsonb,$7)
      ON CONFLICT (tenant_id,user_id) DO UPDATE
      SET object_types=EXCLUDED.object_types,computed_at=EXCLUDED.computed_at`,
    [tenantId, userId, colleagueId, otherTenantId, foreignUserId, JSON.stringify(savedRows), computedAt])
  }

  beforeAll(async () => {
    admin = new pg.Pool({ connectionString: databaseUrl, max: 2 })
    // schema-v1's harness normally applies the migration through Flyway. Standalone
    // rehearsals apply this exact immutable file once, rather than a test copy.
    const exists = await admin.query(`SELECT to_regclass('public.memory_inspection_overview_cache') AS relation`)
    if (!exists.rows[0].relation) {
      const client = await admin.connect()
      try {
        await client.query('BEGIN')
        await client.query(migration)
        await client.query('COMMIT')
      } catch (error) {
        await client.query('ROLLBACK')
        throw error
      } finally { client.release() }
    }
    const dirty = await admin.query(`SELECT to_regclass('public.memory_inspection_overview_dirty') AS relation`)
    if (!dirty.rows[0].relation) {
      const client = await admin.connect()
      try {
        await client.query('BEGIN')
        await client.query(decouplingMigration)
        await client.query('COMMIT')
      } catch (error) {
        await client.query('ROLLBACK')
        throw error
      } finally { client.release() }
    }
    await admin.query(`INSERT INTO public.tenant(id,name) VALUES ($1,'1.76 cache fixture'),($2,'1.76 foreign cache fixture')`,
      [tenantId, otherTenantId])
    await admin.query(`CREATE SCHEMA "${fixtureSchema}";
      CREATE TABLE "${fixtureSchema}".head (tenant_id uuid NOT NULL, revision int NOT NULL DEFAULT 1);
      CREATE TABLE "${fixtureSchema}".link (tenant_id uuid NOT NULL);
      CREATE TRIGGER head_dirty AFTER INSERT OR UPDATE OR DELETE ON "${fixtureSchema}".head
        FOR EACH ROW EXECUTE FUNCTION public.memory_inspection_overview_invalidate_v1();
      CREATE TRIGGER link_dirty AFTER INSERT ON "${fixtureSchema}".link
        FOR EACH ROW EXECUTE FUNCTION public.memory_inspection_overview_invalidate_v1();
      GRANT USAGE ON SCHEMA "${fixtureSchema}" TO sara_app;
      GRANT SELECT,INSERT,UPDATE,DELETE ON ALL TABLES IN SCHEMA "${fixtureSchema}" TO sara_app;`)
    pool = new pg.Pool({ connectionString: databaseUrl, max: 2 })
    const adapter = {
      connect: async () => {
        const client = await pool.connect()
        await client.query('SET ROLE sara_app')
        await client.query(`SELECT set_config('app.tenant_id',$1,false), set_config('app.user_id',$2,false),
          set_config('app.is_platform_admin','false',false)`, [tenantId, userId])
        let didPersist = false
        return {
          query: async (statement: string, parameters: unknown[]) => {
            if (statement.includes('SELECT o.object_type,')) {
              computations += 1
              // The service has already selected xmin when its compute statement starts.
              const gate = computeGate
              if (gate) {
                gate.entered.resolve()
                await gate.resume.promise
              }
              if (sleep) {
                sleepStarted.resolve()
                await client.query('SELECT pg_sleep(10)')
              }
            }
            const result = await client.query(statement, parameters)
            if (/UPDATE public\.memory_inspection_overview_cache/u.test(statement)) didPersist = true
            return result
          },
          release: () => {
            client.release()
            if (didPersist) persisted.resolve()
          },
        }
      },
      end: () => pool.end(),
    }
    db = new Kysely<Database>({ dialect: new PostgresDialect({ pool: adapter as unknown as pg.Pool }) })
    service = new AtomicUnitMemoryInspectionService({ db, contextRead: { execute: async () => ({ context: undefined }) } })
  })

  afterAll(async () => {
    if (db) await db.destroy()
    if (admin) {
      await admin.query(`DROP SCHEMA IF EXISTS "${fixtureSchema}" CASCADE`)
      await admin.query('DELETE FROM public.memory_inspection_overview_dirty WHERE tenant_id IN ($1,$2)', [tenantId, otherTenantId])
      await admin.query('DELETE FROM public.memory_inspection_overview_cache WHERE tenant_id IN ($1,$2)', [tenantId, otherTenantId])
      await admin.query('DELETE FROM public.tenant WHERE id IN ($1,$2)', [tenantId, otherTenantId])
      await admin.end()
    }
  })

  it('applies the migration with forced actor RLS and binds both real source triggers to its definer function', async () => {
    const metadata = await admin.query(`SELECT c.relrowsecurity,c.relforcerowsecurity,r.rolname AS owner
      FROM pg_class c JOIN pg_roles r ON r.oid=c.relowner
      WHERE c.oid='public.memory_inspection_overview_cache'::regclass`)
    expect(metadata.rows).toEqual([{ relrowsecurity: true, relforcerowsecurity: true, owner: 'sara_migration_admin' }])
    const triggers = await admin.query(`SELECT tgname,tgtype::int AS events,
      tgfoid='public.memory_inspection_overview_invalidate_v1()'::regprocedure AS correct_function
      FROM pg_trigger WHERE tgname IN ('memory_inspection_overview_head_dirty','memory_inspection_overview_link_dirty')
      ORDER BY tgname`)
    expect(triggers.rows).toEqual([
      { tgname: 'memory_inspection_overview_head_dirty', events: 29, correct_function: true },
      { tgname: 'memory_inspection_overview_link_dirty', events: 5, correct_function: true },
    ])
    expect((await admin.query(`SELECT prosecdef FROM pg_proc
      WHERE oid='public.memory_inspection_overview_invalidate_v1()'::regprocedure`)).rows[0].prosecdef).toBe(true)
  })

  it('allows only the authenticated actor cache and denies other users and tenants', async () => {
    await seedSaved()
    const readable = await actor(client => client.query(`SELECT tenant_id,user_id FROM public.memory_inspection_overview_cache`))
    expect(readable.rows).toEqual([{ tenant_id: tenantId, user_id: userId }])
    expect((await actor(client => client.query(`UPDATE public.memory_inspection_overview_cache SET computed_at=NULL
      WHERE user_id=$1 OR tenant_id=$2`, [colleagueId, otherTenantId]))).rowCount).toBe(0)
    await expect(actor(client => client.query(`INSERT INTO public.memory_inspection_overview_cache
      (tenant_id,user_id,object_types) VALUES ($1,$2,'[]')`, [otherTenantId, userId])))
      .rejects.toMatchObject({ code: '42501' })
    await expect(actor(client => client.query(`UPDATE public.memory_inspection_overview_cache SET user_id=$1
      WHERE tenant_id=$2 AND user_id=$3`, [randomUUID(), tenantId, userId])))
      .rejects.toMatchObject({ code: '42501' })
    await expect(actor(client => client.query(`SELECT public.memory_inspection_overview_invalidate_v1()`)))
      .rejects.toMatchObject({ code: '42501' })
    expect((await actor(client => client.query(`UPDATE public.memory_inspection_overview_cache
      SET computed_at=clock_timestamp() WHERE tenant_id=$1 AND user_id=$2`, [tenantId, userId]))).rowCount).toBe(1)
  })

  it('marks every actor of the changed tenant through head insert/update/delete and link insert without updating the cache', async () => {
    const mutations = [
      `INSERT INTO "${fixtureSchema}".head (tenant_id) VALUES ($1)`,
      `UPDATE "${fixtureSchema}".head SET revision=revision+1 WHERE tenant_id=$1`,
      `DELETE FROM "${fixtureSchema}".head WHERE tenant_id=$1`,
      `INSERT INTO "${fixtureSchema}".link (tenant_id) VALUES ($1)`,
    ]
    for (const mutation of mutations) {
      await seedSaved()
      await actor(client => client.query(mutation, [tenantId]))
      const rows = await admin.query(`SELECT tenant_id,user_id,object_types,computed_at
        FROM public.memory_inspection_overview_cache WHERE tenant_id IN ($1,$2)`, [tenantId, otherTenantId])
      expect(rows.rows.filter(row => row.tenant_id === tenantId)).toHaveLength(2)
      expect(rows.rows.filter(row => row.tenant_id === tenantId).every(row => row.computed_at instanceof Date)).toBe(true)
      const marks = await admin.query(`SELECT tenant_id,user_id FROM public.memory_inspection_overview_dirty
        WHERE tenant_id IN ($1,$2) ORDER BY user_id`, [tenantId, otherTenantId])
      expect(marks.rows).toEqual([userId, colleagueId].sort().map(user_id => ({ tenant_id: tenantId, user_id })))
      expect(rows.rows.find(row => row.tenant_id === otherTenantId)?.computed_at).toBeInstanceOf(Date)
      for (const row of rows.rows) expect(row.object_types).toEqual(savedRows)
    }
    // Even trigger depth does not grant access to a different tenant.
    await seedSaved()
    await actor(client => client.query(`INSERT INTO "${fixtureSchema}".link (tenant_id) VALUES ($1)`, [otherTenantId]))
    expect((await admin.query(`SELECT computed_at FROM public.memory_inspection_overview_cache
      WHERE tenant_id=$1`, [otherTenantId])).rows[0].computed_at).toBeInstanceOf(Date)
  })

  it('keeps dirty marks actor scoped and denies runtime forgery', async () => {
    await seedSaved()
    await actor(client => client.query(`INSERT INTO "${fixtureSchema}".head (tenant_id) VALUES ($1)`, [tenantId]))
    expect((await actor(client => client.query(`SELECT tenant_id,user_id FROM public.memory_inspection_overview_dirty`))).rows)
      .toEqual([{ tenant_id: tenantId, user_id: userId }])
    expect((await actor(client => client.query(`DELETE FROM public.memory_inspection_overview_dirty
      WHERE user_id=$1 OR tenant_id=$2`, [colleagueId, otherTenantId]))).rowCount).toBe(0)
    await expect(actor(client => client.query(`INSERT INTO public.memory_inspection_overview_dirty
      (tenant_id,user_id,source_transaction) VALUES ($1,$2,txid_current())`, [tenantId, userId])))
      .rejects.toMatchObject({ code: '42501' })
    expect((await actor(client => client.query(`DELETE FROM public.memory_inspection_overview_dirty`))).rowCount).toBe(1)
    expect((await admin.query(`SELECT user_id FROM public.memory_inspection_overview_dirty WHERE tenant_id=$1`, [tenantId])).rows)
      .toEqual([{ user_id: colleagueId }])
  })

  it('does not wait on a locked cache row or another long source transaction', async () => {
    await seedSaved()
    const holder = await admin.connect()
    try {
      await holder.query('BEGIN')
      await holder.query(`UPDATE public.memory_inspection_overview_cache SET computed_at=NULL WHERE tenant_id=$1`, [tenantId])
      await holder.query('SET LOCAL ROLE sara_app')
      await holder.query(`SELECT set_config('app.tenant_id',$1,true),set_config('app.user_id',$2,true)`, [tenantId, userId])
      // Two head writes in this long transaction still produce just one mark per actor.
      await holder.query(`INSERT INTO "${fixtureSchema}".head (tenant_id) VALUES ($1),($1)`, [tenantId])
      const started = performance.now()
      await actor(async client => {
        await client.query("SET LOCAL lock_timeout='500ms'")
        await client.query(`INSERT INTO "${fixtureSchema}".head (tenant_id) VALUES ($1),($1)`, [tenantId])
      })
      expect(performance.now() - started).toBeLessThan(1_000)
      expect((await admin.query(`SELECT count(*)::int AS count FROM public.memory_inspection_overview_dirty WHERE tenant_id=$1`, [tenantId])).rows)
        .toEqual([{ count: 2 }])
      await holder.query('ROLLBACK')
    } finally {
      await holder.query('ROLLBACK')
      holder.release()
    }
  })

  it('retains the mark from a long source transaction committing during refresh', async () => {
    await seedSaved(null)
    const holder = await admin.connect()
    const gate = { entered: deferred(), resume: deferred() }
    try {
      await holder.query('BEGIN')
      await holder.query('SET LOCAL ROLE sara_app')
      await holder.query(`SELECT set_config('app.tenant_id',$1,true),set_config('app.user_id',$2,true)`, [tenantId, userId])
      await holder.query(`INSERT INTO "${fixtureSchema}".head (tenant_id) VALUES ($1)`, [tenantId])
      computeGate = gate
      persisted = deferred()
      await service.cachedOverview({ tenantId, userId })
      await gate.entered.promise
      await holder.query('COMMIT')
      computeGate = null
      gate.resume.resolve()
      await persisted.promise
      // The older transaction id must not be mistaken for an already consumed watermark.
      expect((await admin.query(`SELECT user_id FROM public.memory_inspection_overview_dirty
        WHERE tenant_id=$1 AND user_id=$2`, [tenantId, userId])).rows).toEqual([{ user_id: userId }])
      persisted = deferred()
      expect((await service.cachedOverview({ tenantId, userId })).stale).toBe(true)
      await persisted.promise
      expect((await service.cachedOverview({ tenantId, userId })).stale).toBe(false)
      // Refreshing one actor must leave the colleague's invalidation intact.
      expect((await admin.query(`SELECT user_id FROM public.memory_inspection_overview_dirty WHERE tenant_id=$1`, [tenantId])).rows)
        .toEqual([{ user_id: colleagueId }])
    } finally {
      computeGate = null
      gate.resume.resolve()
      await holder.query('ROLLBACK')
      holder.release()
    }
  })

  it('returns all seven zero rows immediately on first use, then reads the persisted computation', async () => {
    await admin.query(`DELETE FROM public.memory_inspection_overview_cache WHERE tenant_id=$1 AND user_id=$2`, [tenantId, userId])
    persisted = deferred()
    const started = performance.now()
    const first = await service.cachedOverview({ tenantId, userId })
    expect(performance.now() - started).toBeLessThan(300)
    expect(first.stale).toBe(true)
    expect(first.computed_at).toBeNull()
    expect(first.object_types.map(row => row.object_type)).toEqual([...MEMORY_INSPECTION_OBJECT_TYPES])
    expect(first.object_types.every(row => row.object_count === 0 && row.unit_count === 0)).toBe(true)
    await persisted.promise
    const next = await service.cachedOverview({ tenantId, userId })
    expect(next.stale).toBe(false)
    expect(next.computed_at).toEqual(expect.any(String))
    expect(next.object_types).toEqual(first.object_types)
  })

  it('does not overwrite a source invalidation that occurs after the computation captured its cache revision', async () => {
    await seedSaved(null)
    const gate = { entered: deferred(), resume: deferred() }
    computeGate = gate
    persisted = deferred()
    try {
      const snapshot = await service.cachedOverview({ tenantId, userId })
      expect(snapshot).toMatchObject({ object_types: savedRows, stale: true, computed_at: null })
      await gate.entered.promise
      // Updating NULL to NULL is still a new row revision. A timestamp-only guard
      // would miss this second invalidation while xmin must reject the stale write.
      await admin.query(`UPDATE public.memory_inspection_overview_cache SET computed_at=NULL
        WHERE tenant_id=$1 AND user_id=$2`, [tenantId, userId])
      computeGate = null
      gate.resume.resolve()
      await persisted.promise
      const saved = await admin.query(`SELECT object_types,computed_at FROM public.memory_inspection_overview_cache
        WHERE tenant_id=$1 AND user_id=$2`, [tenantId, userId])
      expect(saved.rows).toEqual([{ object_types: savedRows, computed_at: null }])
    } finally {
      computeGate = null
      gate.resume.resolve()
    }
  })

  it('answers 200 with the saved stale snapshot during a five-second background timeout and returns the connection', async () => {
    const oldTime = new Date(Date.now() - 120_000)
    await seedSaved(oldTime)
    await actor(client => client.query(`INSERT INTO "${fixtureSchema}".head (tenant_id) VALUES ($1)`, [tenantId]))
    sleep = true
    sleepStarted = deferred()
    const failed = deferred()
    const errors: unknown[][] = []
    const log = vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
      errors.push(args)
      failed.resolve()
    })
    const app = Fastify({ logger: false })
    await app.register(memoryInspectionRoutes, { service, authorize: async () => {} })
    const before = computations
    const started = performance.now()
    try {
      const first = await app.inject({ method: 'GET', url: '/api/knowledge/memory/overview' })
      expect(performance.now() - started).toBeLessThan(300)
      expect(first.statusCode).toBe(200)
      expect(first.json()).toMatchObject({ object_types: savedRows, stale: true, computed_at: oldTime.toISOString() })
      await sleepStarted.promise
      const parallel = await Promise.all(Array.from({ length: 20 }, () =>
        app.inject({ method: 'GET', url: '/api/knowledge/memory/overview' })))
      expect(parallel.every(response => response.statusCode === 200 && response.json().stale === true)).toBe(true)
      await failed.promise
      expect(computations - before).toBe(1)
      expect(performance.now() - started).toBeGreaterThanOrEqual(4_900)
      expect(errors).toHaveLength(1)
      expect(errors[0]?.[1]).toMatchObject({ code: '57014' })
      const saved = await admin.query(`SELECT object_types,computed_at FROM public.memory_inspection_overview_cache
        WHERE tenant_id=$1 AND user_id=$2`, [tenantId, userId])
      expect(saved.rows).toEqual([{ object_types: savedRows, computed_at: oldTime }])
      expect((await admin.query(`SELECT user_id FROM public.memory_inspection_overview_dirty
        WHERE tenant_id=$1 AND user_id=$2`, [tenantId, userId])).rows).toEqual([{ user_id: userId }])
      expect((await pool.query('SELECT 1 AS free')).rows).toEqual([{ free: 1 }])
    } finally {
      sleep = false
      log.mockRestore()
      await app.close()
    }
  })
})
