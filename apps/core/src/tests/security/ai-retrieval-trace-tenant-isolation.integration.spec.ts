import { randomUUID } from 'node:crypto'

import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

/**
 * AU5.product-release — role/RLS evidence for the knowledge trace / inspection surface.
 *
 * Before this file the only DB-layer evidence for `public.ai_retrieval_trace` was a *static*
 * assertion on migration SQL text (`database/baseline/tests/security-contract.test.mjs`, the
 * "all tenant relations are forced through RLS" case). That proves the generic hardening
 * migration `20260515_db_isolation_hardening_v1` *says* the right thing; it proves nothing about
 * what PostgreSQL actually does. This file turns that text assertion into a live denial proof
 * against a real database.
 *
 * The proof rests on three properties, and every one of them is load-bearing:
 *
 *  1. **No tenant predicate in the SQL.** Every read below is `SELECT id, tenant_id FROM
 *     public.ai_retrieval_trace` with no WHERE clause at all. A test that filters by tenant in
 *     SQL proves nothing — it would pass identically on a table with row security switched off,
 *     because the *application* would be doing the filtering. Here the only thing that can
 *     remove tenant B's row from tenant A's result set is the policy
 *     `sara_app_tenant_isolation ... USING (public.app_can_access_tenant(tenant_id))`.
 *  2. **Both directions.** A sees exactly A and never B; B sees exactly B and never A. A
 *     one-directional test cannot tell isolation apart from an empty result.
 *  3. **A privileged negative control.** The same unfiltered query, run with RLS bypassed
 *     (superuser), must return BOTH rows. Without it, a test whose seed silently failed — or
 *     one connected to the wrong database — would return nothing at all in both directions and
 *     look exactly like a pass.
 *
 * The tenant context is set the way production sets it and is not invented here:
 * `public.app_can_access_tenant(uuid)` delegates to `public.app_current_tenant_id()`, which reads
 * `current_setting('app.tenant_id', true)`. So the runtime connection does `SET ROLE sara_app`
 * and `set_config('app.tenant_id', …)` — identical to the runtime fixture used by the AU6
 * projection rehearsal (`AtomicUnitProjectionStore.integration.fixtures.ts:configureRuntimePool`).
 *
 * Runs only against the isolated harness, never the shared database:
 *   pnpm test-db run --mode baseline --timeout 900 -- pnpm test:integration:core -- \
 *     src/tests/security/ai-retrieval-trace-tenant-isolation.integration.spec.ts
 */

const adminDatabaseUrl =
  process.env.SARA_TEST_ADMIN_DATABASE_URL ??
  process.env.SARA_MIGRATION_DATABASE_URL ??
  process.env.ADMIN_DATABASE_URL

/*
 * Skipping without an admin URL is right for a bare `vitest` invocation and wrong under the
 * integration runner, which always sets one: there a missing URL is a broken lane, and a silent
 * skip renders as a green run that proved nothing. `scripts/validation/run-core-integration.ts`
 * sets SARA_INTEGRATION_TESTS=1, so the two cases are distinguishable and are treated differently.
 */
if (process.env.SARA_INTEGRATION_TESTS === '1' && !adminDatabaseUrl) {
  throw new Error(
    'ai-retrieval-trace-tenant-isolation ran under the integration runner without an admin database URL. ' +
      'The runner sets SARA_TEST_ADMIN_DATABASE_URL; its absence means this proof would have been skipped silently.'
  )
}

const proof = adminDatabaseUrl ? describe.sequential : describe.skip

interface TraceRow {
  readonly id: string
  readonly tenant_id: string
}

const tenantA = randomUUID()
const tenantB = randomUUID()
const traceA = randomUUID()
const traceB = randomUUID()

// Deliberately no WHERE clause: RLS is the only thing that can filter this.
const UNFILTERED_TRACE_READ = 'SELECT id, tenant_id FROM public.ai_retrieval_trace'

let adminPool: pg.Pool
let runtimePool: pg.Pool

async function seedTrace(tenantId: string, traceId: string, label: string): Promise<void> {
  await adminPool.query(
    `INSERT INTO public.ai_retrieval_trace (
       id, tenant_id, consumer_type, consumer_id, query_text, query_hash, token_estimate
     ) VALUES ($1::uuid, $2::uuid, 'chat', $3, $4, $5, 42)`,
    [traceId, tenantId, `au5-rls-${label}`, `AU5 RLS probe ${label}`, `${label}`.repeat(16)]
  )
}

/**
 * Runs `fn` on a connection that looks like a production application connection: the restricted
 * `sara_app` role (which holds neither SUPERUSER nor BYPASSRLS) plus the `app.tenant_id` GUC that
 * `public.app_current_tenant_id()` reads.
 */
async function asTenant<T>(
  tenantId: string,
  fn: (client: pg.PoolClient) => Promise<T>
): Promise<T> {
  const client = await runtimePool.connect()
  try {
    await client.query('SET ROLE sara_app')
    await client.query(
      `SELECT set_config('app.tenant_id', $1, false),
              set_config('app.tenant_role', 'admin', false),
              set_config('app.is_platform_admin', 'false', false)`,
      [tenantId]
    )
    return await fn(client)
  } finally {
    // Destroyed rather than returned to the pool: a later checkout must never inherit one
    // tenant's role or GUC and pass by accident.
    client.release(true)
  }
}

proof(
  'AU5 role/RLS evidence: ai_retrieval_trace tenant isolation is enforced by PostgreSQL',
  () => {
    beforeAll(async () => {
      adminPool = new pg.Pool({ connectionString: adminDatabaseUrl, max: 2 })
      runtimePool = new pg.Pool({ connectionString: adminDatabaseUrl, max: 2 })
      await adminPool.query(
        'INSERT INTO public.tenant (id, name) VALUES ($1::uuid, $2), ($3::uuid, $4)',
        [tenantA, `AU5 RLS A ${tenantA}`, tenantB, `AU5 RLS B ${tenantB}`]
      )
      await seedTrace(tenantA, traceA, 'a')
      await seedTrace(tenantB, traceB, 'b')
    }, 30_000)

    afterAll(async () => {
      if (adminPool) {
        await adminPool.query('DELETE FROM public.ai_retrieval_trace WHERE id = ANY($1::uuid[])', [
          [traceA, traceB],
        ])
        await adminPool.query('DELETE FROM public.tenant WHERE id = ANY($1::uuid[])', [
          [tenantA, tenantB],
        ])
      }
      await runtimePool?.end()
      await adminPool?.end()
    }, 30_000)

    it('has row security enabled on the table under test', async () => {
      const security = await adminPool.query<{
        relrowsecurity: boolean
        relforcerowsecurity: boolean
      }>(
        `SELECT relrowsecurity, relforcerowsecurity
         FROM pg_class
        WHERE oid = 'public.ai_retrieval_trace'::regclass`
      )
      expect(security.rows[0]?.relrowsecurity).toBe(true)
      expect(security.rows[0]?.relforcerowsecurity).toBe(true)

      const policies = await adminPool.query<{ policyname: string; qual: string | null }>(
        `SELECT policyname, qual FROM pg_policies
        WHERE schemaname = 'public' AND tablename = 'ai_retrieval_trace'`
      )
      expect(policies.rows.map((row) => row.policyname)).toContain('sara_app_tenant_isolation')

      // The application role must not be able to opt out of the policy it is subject to.
      const role = await adminPool.query<{ rolsuper: boolean; rolbypassrls: boolean }>(
        `SELECT rolsuper, rolbypassrls FROM pg_roles WHERE rolname = 'sara_app'`
      )
      expect(role.rows[0]?.rolsuper).toBe(false)
      expect(role.rows[0]?.rolbypassrls).toBe(false)
    })

    it('negative control: with RLS bypassed the same unfiltered query returns BOTH tenants', async () => {
      // This is what makes the two denial assertions below meaningful. If the seed had failed, or
      // the suite were pointed at the wrong database, every read would return nothing and the
      // denial assertions would pass vacuously. This control fails in exactly that case.
      const bypassed = await adminPool.query<TraceRow>(UNFILTERED_TRACE_READ)
      const ids = bypassed.rows.map((row) => row.id)
      expect(ids).toContain(traceA)
      expect(ids).toContain(traceB)
    })

    it('tenant A sees its own trace row and never the row of tenant B', async () => {
      const visible = await asTenant(tenantA, async (client) =>
        client.query<TraceRow>(UNFILTERED_TRACE_READ)
      )
      const ids = visible.rows.map((row) => row.id)
      expect(ids).toContain(traceA)
      expect(ids).not.toContain(traceB)
      // Stronger than "B's row is missing": nothing at all outside tenant A is reachable.
      expect(visible.rows.every((row) => row.tenant_id === tenantA)).toBe(true)
    })

    it('tenant B sees its own trace row and never the row of tenant A', async () => {
      const visible = await asTenant(tenantB, async (client) =>
        client.query<TraceRow>(UNFILTERED_TRACE_READ)
      )
      const ids = visible.rows.map((row) => row.id)
      expect(ids).toContain(traceB)
      expect(ids).not.toContain(traceA)
      expect(visible.rows.every((row) => row.tenant_id === tenantB)).toBe(true)
    })

    it('a connection with no tenant context reaches no trace row at all', async () => {
      // `app_current_tenant_id()` returns NULL, so `app_can_access_tenant` is false for every row.
      // A missing GUC must fail closed, not open.
      const client = await runtimePool.connect()
      try {
        await client.query('SET ROLE sara_app')
        await client.query('SELECT set_config($1, NULL, false)', ['app.tenant_id'])
        await client.query('SELECT set_config($1, $2, false)', ['app.is_platform_admin', 'false'])
        const visible = await client.query<TraceRow>(UNFILTERED_TRACE_READ)
        expect(visible.rows).toHaveLength(0)
      } finally {
        client.release(true)
      }
    })

    it('the write side of the policy refuses a cross-tenant insert', async () => {
      // Same policy, WITH CHECK side: tenant A must not be able to plant a row into tenant B.
      await expect(
        asTenant(tenantA, async (client) =>
          client.query(
            `INSERT INTO public.ai_retrieval_trace (id, tenant_id, consumer_type, query_hash)
           VALUES ($1::uuid, $2::uuid, 'chat', $3)`,
            [randomUUID(), tenantB, 'x'.repeat(16)]
          )
        )
      ).rejects.toThrow(/row-level security/i)
    })
  }
)
