/**
 * Isolated-PostgreSQL proof that a Board query seeds a late tenant's native entity types.
 *
 * Runs against the disposable Schema V1 clone built by `pnpm test-db run --mode schema-v1`, where
 * Flyway has already applied every migration. The tenants under test are inserted by this spec, so
 * they are by construction created AFTER the BRD3 migrations and start with no native entity
 * types -- the state `BoardQueryService.runQuery` must repair on its first query, before its
 * repeatable-read, read-only snapshot opens.
 *
 * The query runs as `sara_app` under the tenant context through a real Kysely over a real pool, so
 * RLS, grants and the deferred epoch trigger are part of the evidence. A write attempted inside the
 * read-only snapshot would fail here with 25006, not pass silently.
 */

import { randomUUID } from 'node:crypto'
import { Kysely, PostgresDialect } from 'kysely'
import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { BoardQuery } from '@sara/contracts'

import type { Database } from '../../config/database'
import {
  BOARD_NATIVE_ENTITY_TYPE_SEED_V1,
  BOARD_NATIVE_FIELD_SEED_V1,
  BOARD_NATIVE_TASK_QUERY_FIELD_SEED_V1,
  BoardNativeEntityTypeEnsurer,
  type BoardNativeEntityTypeEnsureOutcome,
  type BoardNativeEntityTypeEnsurerLike,
} from '../../services/BoardNativeEntityTypeSeed'
import { BoardQueryService } from '../../services/BoardQueryService'

const adminUrl = process.env.SARA_TEST_ADMIN_DATABASE_URL || process.env.TEST_DATABASE_URL || ''
const adminPool = new pg.Pool({ connectionString: adminUrl, max: 2 })

const lateTenant = randomUUID()
const legacyTenant = randomUUID()
const secret = Buffer.alloc(32, 9)
const FIELD_COUNT = BOARD_NATIVE_FIELD_SEED_V1.length + BOARD_NATIVE_TASK_QUERY_FIELD_SEED_V1.length

/** A Kysely whose every connection acts as the restricted runtime role inside `tenantId`. */
function runtimeDatabase(tenantId: string): { db: Kysely<Database>; pool: pg.Pool } {
  const pool = new pg.Pool({ connectionString: adminUrl, max: 2 })
  pool.on('connect', (client) => {
    // Queued on the client in order, so they run before any query the pool hands out.
    void client.query('SET ROLE sara_app')
    void client.query("SELECT pg_catalog.set_config('app.tenant_id', $1, false)", [tenantId])
    void client.query("SELECT pg_catalog.set_config('app.is_platform_admin', 'false', false)")
  })
  return { db: new Kysely<Database>({ dialect: new PostgresDialect({ pool }) }), pool }
}

async function insertTenant(id: string): Promise<void> {
  await adminPool.query(
    `INSERT INTO public.tenant (id, name, status, settings)
     VALUES ($1, $2, 'active', '{}'::jsonb)`,
    [id, `Board query seed probe ${id.slice(0, 8)}`]
  )
}

async function epochOf(tenantId: string): Promise<bigint> {
  const result = await adminPool.query<{ epoch: string }>(
    'SELECT epoch FROM public.board_query_epoch WHERE tenant_id = $1',
    [tenantId]
  )
  expect(result.rows).toHaveLength(1)
  return BigInt(result.rows[0].epoch)
}

async function registryCounts(tenantId: string): Promise<{ types: string[]; fields: number }> {
  const types = await adminPool.query<{ key: string }>(
    'SELECT key FROM public.entity_type_definition WHERE tenant_id = $1 ORDER BY key',
    [tenantId]
  )
  const fields = await adminPool.query<{ count: string }>(
    'SELECT count(*)::text AS count FROM public.entity_field_definition WHERE tenant_id = $1',
    [tenantId]
  )
  return { types: types.rows.map((row) => row.key), fields: Number(fields.rows[0].count) }
}

/** Every registry row's identity and last write, so "wrote nothing" is a comparison, not a count. */
async function rowStamps(tenantId: string): Promise<string[]> {
  const result = await adminPool.query<{ stamp: string }>(
    `SELECT id::text || '@' || updated_at::text AS stamp FROM public.entity_type_definition
      WHERE tenant_id = $1
     UNION ALL
     SELECT id::text || '@' || updated_at::text FROM public.entity_field_definition
      WHERE tenant_id = $1
     ORDER BY 1`,
    [tenantId]
  )
  return result.rows.map((row) => row.stamp)
}

/** A real ensurer that also records what each call reported. */
function recordingEnsurer(): {
  ensurer: BoardNativeEntityTypeEnsurerLike
  outcomes: BoardNativeEntityTypeEnsureOutcome[]
} {
  const real = new BoardNativeEntityTypeEnsurer({ warn: () => undefined })
  const outcomes: BoardNativeEntityTypeEnsureOutcome[] = []
  return {
    outcomes,
    ensurer: {
      async ensure(db, tenantId) {
        const outcome = await real.ensure(db, tenantId)
        outcomes.push(outcome)
        return outcome
      },
    },
  }
}

function service(
  db: Kysely<Database>,
  ensurer: BoardNativeEntityTypeEnsurerLike,
  mode: 'legacy' | 'read_only' | 'schema' = 'read_only'
): BoardQueryService {
  return new BoardQueryService(db, mode, {
    now: () => Date.parse('2026-09-25T12:00:00.000Z'),
    cursorSecret: () => secret,
    nativeEntityTypes: ensurer,
  })
}

function runInput(tenantId: string) {
  const query: BoardQuery = {
    scope: { entity_type_key: 'task', board_id: null },
    filter: null,
    sort: [],
  }
  return {
    tenantId,
    principal: { id: randomUUID(), tenantRole: 'user' as const, isPlatformAdmin: false },
    query,
  }
}

const runtime = runtimeDatabase(lateTenant)
const legacyRuntime = runtimeDatabase(legacyTenant)

beforeAll(async () => {
  expect(adminUrl, 'SARA_TEST_ADMIN_DATABASE_URL must point at the disposable test clone').not.toBe(
    ''
  )
  await insertTenant(lateTenant)
  await insertTenant(legacyTenant)
})

afterAll(async () => {
  await runtime.db.destroy()
  await legacyRuntime.db.destroy()
  await adminPool
    .query('DELETE FROM public.tenant WHERE id = ANY($1::uuid[])', [[lateTenant, legacyTenant]])
    .catch(() => undefined)
  await adminPool.end()
})

describe('BRD4 Board query seeds a late tenant native entity types on Schema V1', () => {
  it('a tenant created after the migrations starts with no native entity types', async () => {
    expect(await registryCounts(lateTenant)).toEqual({ types: [], fields: 0 })
    expect(await epochOf(lateTenant)).toBe(1n)
  })

  it('the first Board query seeds them before its read-only snapshot, advancing the epoch once', async () => {
    const { ensurer, outcomes } = recordingEnsurer()
    const epochBefore = await epochOf(lateTenant)

    const response = await service(runtime.db, ensurer).runQuery(runInput(lateTenant))

    expect(response).toMatchObject({ storage_present: true, rows: [], has_more: false })
    expect(outcomes).toEqual([
      {
        status: 'seeded',
        inserted_types: BOARD_NATIVE_ENTITY_TYPE_SEED_V1.length,
        inserted_fields: FIELD_COUNT,
        titled_types: BOARD_NATIVE_ENTITY_TYPE_SEED_V1.length,
        shadowed_keys: [],
      },
    ])
    expect(await registryCounts(lateTenant)).toEqual({
      types: BOARD_NATIVE_ENTITY_TYPE_SEED_V1.map((row) => row.key).sort(),
      fields: FIELD_COUNT,
    })
    expect(await epochOf(lateTenant)).toBe(epochBefore + 1n)
  })

  it('a second Board query writes nothing and leaves the epoch unchanged', async () => {
    const epochBefore = await epochOf(lateTenant)
    const stampsBefore = await rowStamps(lateTenant)
    expect(stampsBefore.length).toBeGreaterThan(0)

    // A fresh ensurer is a fresh process: it has to probe the database, not answer from cache.
    const { ensurer, outcomes } = recordingEnsurer()
    const queries = service(runtime.db, ensurer)
    await queries.runQuery(runInput(lateTenant))
    await queries.runQuery(runInput(lateTenant))

    expect(outcomes.map((outcome) => outcome.status)).toEqual(['complete', 'cached'])
    expect(outcomes[0]).toMatchObject({ inserted_types: 0, inserted_fields: 0, titled_types: 0 })
    expect(await epochOf(lateTenant)).toBe(epochBefore)
    expect(await rowStamps(lateTenant)).toEqual(stampsBefore)
  })

  it('never seeds in legacy mode', async () => {
    const { ensurer, outcomes } = recordingEnsurer()

    await expect(
      service(legacyRuntime.db, ensurer, 'legacy').runQuery(runInput(legacyTenant))
    ).rejects.toMatchObject({ statusCode: 503 })

    expect(outcomes).toEqual([])
    expect(await registryCounts(legacyTenant)).toEqual({ types: [], fields: 0 })
    expect(await epochOf(legacyTenant)).toBe(1n)
  })
})
