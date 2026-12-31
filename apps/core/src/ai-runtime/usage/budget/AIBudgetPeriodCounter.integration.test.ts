import { createHash, randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

import { sql, type Kysely } from 'kysely'
import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { Database } from '../../../config/database'
import {
  createTestDb,
  ensureTenant,
  requireDraftMigrationTestDatabaseUrl,
} from '../../../tests/heartbeat/test-fixtures'

type Role = 'sara_app' | 'service_role'
type Fixture = { tenantId: string; attemptId: string; startedAt: Date }
type Decision = { would_block: boolean; duplicate: boolean; reservation_id: string }
const startedAt = new Date('2026-09-30T23:59:00Z')
const later = new Date('2026-10-02T12:00:00Z')

describe('AI budget period counter database authority', () => {
  let db: Kysely<Database>
  const tenantIds: string[] = []

  async function asRole<T>(tenantId: string, role: Role, action: (trx: Kysely<Database>) => Promise<T>) {
    return db.transaction().execute(async (trx) => {
      await sql`SET LOCAL ROLE ${sql.raw(role)}`.execute(trx)
      await sql`SELECT set_config('app.tenant_id', ${tenantId}, true)`.execute(trx)
      const identity = await sql<{ role: string }>`SELECT current_user AS role`.execute(trx)
      expect(identity.rows[0].role).toBe(role)
      return action(trx)
    })
  }

  async function attempt(tenantId: string, at = startedAt) {
    const attemptId = randomUUID()
    await sql`INSERT INTO public.ai_provider_attempt (
      id, idempotency_key, tenant_id, actor_kind, service_principal, logical_request_id,
      workload, runtime_key, lane, provider, resolved_provider, requested_model,
      resolved_model, protocol, endpoint_fingerprint, started_at
    ) VALUES (${attemptId}::uuid, ${attemptId}, ${tenantId}::uuid, 'service',
      'counter-test', ${attemptId}, 'counter.test', 'counter.test', 'test', 'openai',
      'openai', 'counter-priced', 'counter-priced', 'openai_embeddings', ${'a'.repeat(64)}, ${at})`.execute(db)
    return { tenantId, attemptId, startedAt: at }
  }

  async function seed(periods: Array<'day' | 'month'> = ['day']) {
    const tenantId = randomUUID()
    tenantIds.push(tenantId)
    await ensureTenant(db, tenantId)
    for (const period of periods) {
      await sql`INSERT INTO public.ai_budget_policy_version (
        id, scope, tenant_id, budget_key, currency, limit_micros, warning_threshold_bps,
        period_kind, period_timezone, mode, effective_from, effective_until, source_revision, created_by
      ) VALUES (${randomUUID()}::uuid, 'tenant', ${tenantId}::uuid, 'counter-test', 'USD',
        10, 8000, ${period}, 'UTC', 'enforce', '2026-09-01', '2026-11-01',
        'counter-test', 'test:AIBudgetPeriodCounter')`.execute(db)
    }
    await sql`INSERT INTO public.ai_pricing_version (
      id, scope, tenant_id, resolved_provider, exact_model, protocol, sku, unit, currency,
      rate_micros, unit_quantity, effective_from, effective_until, source_kind, source_revision, created_by
    ) VALUES (${randomUUID()}::uuid, 'tenant', ${tenantId}::uuid, 'openai', 'counter-priced',
      'openai_embeddings', 'input_tokens', 'token', 'USD', 1, 1, '2026-09-01',
      '2026-11-01', 'manual', 'counter-test', 'test:AIBudgetPeriodCounter')`.execute(db)
    return attempt(tenantId)
  }

  async function reserve(trx: Kysely<Database>, f: Fixture, quantity = 6, observe = false) {
    return (await sql<Decision>`SELECT * FROM ${sql.raw(observe
      ? 'public.app_reserve_ai_budget_observe_v2' : 'public.app_reserve_ai_budget_v2')}(
      ${f.tenantId}::uuid, ${f.attemptId}::uuid, ${`${f.attemptId}.reserve`},
      'input_tokens', 'token', ${quantity}::bigint, true, ${f.startedAt}::timestamptz
    )`.execute(trx)).rows
  }

  // This is the old canonical CROSS JOIN LATERAL aggregate, including partial amounts
  // and excluding reservations without events. No provider-cost sum substitutes for it.
  async function snapshot(tenantId: string, reader: Kysely<Database> = db) {
    const result = await sql<{
      period_kind: string; period_start: Date; known: string; unknown: string;
      expected_known: string; expected_unknown: string
    }>`SELECT c.period_kind, c.period_start,
      c.known_liability_micros::text AS known, c.unknown_liability_count::text AS unknown,
      expected.known::text AS expected_known, expected.unknown::text AS expected_unknown
      FROM public.ai_budget_period_counter c CROSS JOIN LATERAL (
        SELECT COALESCE(sum(COALESCE(e.liability_amount_micros, 0)::numeric), 0) AS known,
          count(*) FILTER (WHERE e.liability_quality <> 'known') AS unknown
        FROM public.ai_budget_reservation r CROSS JOIN LATERAL (
          SELECT liability_amount_micros, liability_quality
          FROM public.ai_budget_reservation_event e
          WHERE e.tenant_id = r.tenant_id AND e.reservation_id = r.id
          ORDER BY e.event_sequence DESC LIMIT 1
        ) e WHERE r.tenant_id = c.tenant_id AND r.budget_key = c.budget_key
          AND r.currency = c.currency AND r.period_kind = c.period_kind
          AND r.period_timezone = c.period_timezone AND r.period_start = c.period_start
      ) expected WHERE c.tenant_id = ${tenantId}::uuid
      ORDER BY c.period_kind, c.period_start`.execute(reader)
    for (const row of result.rows) {
      expect(row.known).toBe(row.expected_known)
      expect(row.unknown).toBe(row.expected_unknown)
    }
    return result.rows
  }

  async function settle(trx: Kysely<Database>, f: Fixture, amount = 3) {
    await sql`INSERT INTO public.ai_usage_cost_event (
      tenant_id, attempt_id, idempotency_key, event_type, sku, unit, quantity, amount_micros,
      currency, reason_code, calculation_version, source_ref, occurred_at
    ) VALUES (${f.tenantId}::uuid, ${f.attemptId}::uuid, ${`${f.attemptId}.actual.USD.input_tokens`},
      'provider_reported', 'input_tokens', 'token', ${amount}, ${amount}, 'USD',
      'provider_usage', 'counter-test', ${f.attemptId}, ${later})`.execute(trx)
    return sql`SELECT * FROM public.app_transition_ai_budget_reservations_observe(
      ${f.tenantId}::uuid, ${f.attemptId}::uuid, 'USD', 'settle', ${amount}::bigint,
      1, 'provider_usage', ${later}::timestamptz, ${`${f.attemptId}.settle`})`.execute(trx)
  }

  beforeAll(() => {
    requireDraftMigrationTestDatabaseUrl()
    db = createTestDb()
  })
  afterAll(async () => {
    if (!db) return
    try {
      for (const tenantId of tenantIds) await db.transaction().execute(async (trx) => {
        await sql`SET LOCAL session_replication_role = replica`.execute(trx)
        for (const table of ['ai_budget_reservation_event', 'ai_budget_period_counter',
          'ai_budget_reservation', 'ai_usage_cost_event', 'ai_provider_attempt_outcome',
          'ai_provider_attempt', 'ai_pricing_version', 'ai_budget_policy_version']) {
          await sql`DELETE FROM ${sql.table(`public.${table}`)} WHERE tenant_id = ${tenantId}::uuid`.execute(trx)
        }
        await trx.deleteFrom('tenant').where('id', '=', tenantId).execute()
      })
    } finally { await db.destroy() }
  })

  it('seeds historical settled and partial day/month liabilities with the exact migration INSERT', async () => {
    const settled = await seed(['day', 'month'])
    const expiring = await attempt(settled.tenantId)
    const migration = readFileSync(fileURLToPath(new URL(
      '../../../../../../database/migrations/V20261023021500__ai_budget_period_counter.sql',
      import.meta.url
    )), 'utf8')
    const seedStart = migration.indexOf('INSERT INTO public.ai_budget_period_counter (')
    const seedEnd = migration.indexOf('ALTER TABLE public.ai_budget_reservation FORCE ROW LEVEL SECURITY;', seedStart)
    expect(seedStart).toBeGreaterThanOrEqual(0)
    expect(seedEnd).toBeGreaterThan(seedStart)
    const seedInsert = migration.slice(seedStart, seedEnd).trim()
    const rollback = new Error('intentional historical seed proof rollback')

    await expect(db.transaction().execute(async (trx) => {
      // Model pre-migration history without disabling its immutable ledger/scope guards.
      // The DDL and the full-table rebuild below are confined to this guarded isolated TX.
      await sql`ALTER TABLE public.ai_budget_reservation_event
        DISABLE TRIGGER ai_budget_period_counter_event_insert`.execute(trx)
      await sql`SET LOCAL ROLE service_role`.execute(trx)
      await sql`SELECT set_config('app.tenant_id', ${settled.tenantId}, true)`.execute(trx)
      const oldReserve = (f: Fixture) => sql`SELECT * FROM public.app_reserve_ai_budget(
        ${f.tenantId}::uuid, ${f.attemptId}::uuid, ${`${f.attemptId}.reserve`},
        'input_tokens', 'token', 6::bigint, true, ${f.startedAt}::timestamptz)`.execute(trx)
      await oldReserve(settled)
      await settle(trx, settled, 3)
      await oldReserve(expiring)
      const expired = await sql<{ count: number }>`SELECT public.app_expire_ai_budget_reservations_observe(
        ${expiring.tenantId}::uuid, '2026-10-01'::timestamptz, ${later}::timestamptz,
        'counter.seed.expire', 100) AS count`.execute(trx)
      expect(expired.rows[0].count).toBe(2)
      await sql`RESET ROLE`.execute(trx)
      // The source INSERT seeds every ledger period, so remove every isolated counter row;
      // rollback restores counters belonging to the other seven cases as well.
      await sql`DELETE FROM public.ai_budget_period_counter`.execute(trx)
      await sql.raw(seedInsert).execute(trx)
      const seeded = await snapshot(settled.tenantId, trx)
      expect(seeded.map((row) => [row.period_kind, row.period_start.toISOString(), row.known, row.unknown]))
        .toEqual([
          ['day', '2026-09-30T00:00:00.000Z', '9', '1'],
          ['month', '2026-09-01T00:00:00.000Z', '9', '1'],
        ])
      throw rollback
    })).rejects.toBe(rollback)

    expect(await snapshot(settled.tenantId)).toEqual([])
    const restored = await sql<{ reservations: string; trigger_enabled: string }>`SELECT
      (SELECT count(*)::text FROM public.ai_budget_reservation
        WHERE tenant_id = ${settled.tenantId}::uuid) AS reservations,
      (SELECT tgenabled::text FROM pg_trigger
        WHERE tgrelid = 'public.ai_budget_reservation_event'::regclass
          AND tgname = 'ai_budget_period_counter_event_insert') AS trigger_enabled`.execute(db)
    expect(restored.rows[0]).toEqual({ reservations: '0', trigger_enabled: 'O' })
  })

  it('serializes concurrent reservations at the cap under both actual writer roles', async () => {
    const first = await seed()
    const second = await attempt(first.tenantId)
    const decisions = await Promise.all([
      asRole(first.tenantId, 'sara_app', (trx) => reserve(trx, first)),
      asRole(first.tenantId, 'service_role', (trx) => reserve(trx, second)),
    ])
    expect(decisions.flat().filter((row) => !row.would_block)).toHaveLength(1)
    expect(decisions.flat().filter((row) => row.would_block)).toHaveLength(1)
    expect(await snapshot(first.tenantId)).toEqual([
      expect.objectContaining({ known: '12', unknown: '0' }),
    ])
  })

  it('replays the immutable decision and rejects changed duplicate input without changing the counter', async () => {
    const f = await seed()
    const original = await asRole(f.tenantId, 'sara_app', (trx) => reserve(trx, f))
    const before = await snapshot(f.tenantId)
    const duplicate = await asRole(f.tenantId, 'sara_app', (trx) => reserve(trx, f))
    expect(duplicate).toEqual(original.map((row) => ({ ...row, duplicate: true })))
    await expect(asRole(f.tenantId, 'sara_app', (trx) => reserve(trx, f, 7)))
      .rejects.toMatchObject({ code: '23514' })
    expect(await snapshot(f.tenantId)).toEqual(before)
  })

  it('rolls back old postgres-owned settlement and updates the original UTC day/month on late settlement', async () => {
    const f = await seed(['day', 'month'])
    await asRole(f.tenantId, 'service_role', (trx) => reserve(trx, f, 6, true))
    const before = await snapshot(f.tenantId)
    const rollback = new Error('intentional counter rollback')
    await expect(asRole(f.tenantId, 'service_role', async (trx) => {
      await settle(trx, f)
      throw rollback
    })).rejects.toBe(rollback)
    expect(await snapshot(f.tenantId)).toEqual(before)
    await asRole(f.tenantId, 'service_role', (trx) => settle(trx, f))
    const after = await snapshot(f.tenantId)
    expect(after).toHaveLength(2)
    expect(after.map((row) => [row.period_kind, row.period_start.toISOString(), row.known, row.unknown]))
      .toEqual([
        ['day', '2026-09-30T00:00:00.000Z', '3', '0'],
        ['month', '2026-09-01T00:00:00.000Z', '3', '0'],
      ])
  })

  it('maintains partial expiry and proven no-delivery release through unchanged old authorities', async () => {
    const expiring = await seed()
    // The previous code must remain safe between migration and activation or after rollback.
    await asRole(expiring.tenantId, 'sara_app', (trx) => sql`
      SELECT * FROM public.app_reserve_ai_budget(${expiring.tenantId}::uuid,
        ${expiring.attemptId}::uuid, ${`${expiring.attemptId}.reserve`},
        'input_tokens', 'token', 6::bigint, true, ${expiring.startedAt}::timestamptz)`.execute(trx))
    expect(await snapshot(expiring.tenantId)).toEqual([
      expect.objectContaining({ known: '6', unknown: '0' }),
    ])
    await asRole(expiring.tenantId, 'sara_app', (trx) => sql`
      SELECT public.app_expire_ai_budget_reservations_observe(${expiring.tenantId}::uuid,
        '2026-10-01'::timestamptz, ${later}::timestamptz, 'counter.expire', 100)`.execute(trx))
    expect(await snapshot(expiring.tenantId)).toEqual([
      expect.objectContaining({ known: '6', unknown: '1' }),
    ])
    const releasing = await seed()
    await asRole(releasing.tenantId, 'service_role', (trx) => reserve(trx, releasing))
    await asRole(releasing.tenantId, 'service_role', async (trx) => {
      await sql`INSERT INTO public.ai_provider_attempt_outcome (
        tenant_id, attempt_id, terminal_status, ended_at, latency_ms, usage_parser_version, error_code
      ) VALUES (${releasing.tenantId}::uuid, ${releasing.attemptId}::uuid, 'failed', ${later},
        1, 'counter-test', 'PROVIDER_TRANSPORT_NOT_STARTED')`.execute(trx)
      await sql`SELECT * FROM public.app_release_ai_budget_not_delivered_observe(
        ${releasing.tenantId}::uuid, ${releasing.attemptId}::uuid, 'transport_not_started',
        ${later}::timestamptz, 'counter.release')`.execute(trx)
    })
    expect(await snapshot(releasing.tenantId)).toEqual([
      expect.objectContaining({ known: '0', unknown: '0' }),
    ])
  })

  it('denies cross-tenant v2 calls and direct counter writes for runtime roles', async () => {
    const f = await seed()
    const other = await seed()
    for (const role of ['sara_app', 'service_role'] as const) {
      await expect(asRole(other.tenantId, role, (trx) => reserve(trx, f)))
        .rejects.toMatchObject({ code: '42501' })
      await expect(asRole(f.tenantId, role, (trx) => reserve(trx, other, 6, true)))
        .rejects.toMatchObject({ code: '42501' })
      await expect(asRole(f.tenantId, role, (trx) => sql`
        UPDATE public.ai_budget_period_counter SET known_liability_micros = 0
        WHERE tenant_id = ${f.tenantId}::uuid`.execute(trx)))
        .rejects.toMatchObject({ code: '42501' })
    }
    expect(await snapshot(f.tenantId)).toEqual([])
  })

  it('keeps the newer event when an older sequence waits for its counter lock and commits last', async () => {
    const f = await seed()
    const [reservation] = await asRole(f.tenantId, 'service_role', (trx) => reserve(trx, f))
    const allocated = await sql<{ sequence: string }>`SELECT nextval(pg_get_serial_sequence(
      'public.ai_budget_reservation_event', 'event_sequence'))::text AS sequence`.execute(db)
    const olderSequence = allocated.rows[0].sequence
    const connectionString = requireDraftMigrationTestDatabaseUrl()
    const older = new pg.Client({ connectionString })
    const newer = new pg.Client({ connectionString })
    let pendingOlder: Promise<{ error: unknown }> | undefined
    try {
      await Promise.all([older.connect(), newer.connect()])
      for (const client of [older, newer]) {
        await client.query('BEGIN')
        await client.query('SET LOCAL ROLE service_role')
        await client.query("SET LOCAL statement_timeout = '4s'")
        await client.query("SELECT set_config('app.tenant_id', $1, true)", [f.tenantId])
        expect((await client.query('SELECT current_user AS role')).rows[0].role).toBe('service_role')
      }
      const olderPid = (await older.query('SELECT pg_backend_pid() AS pid')).rows[0].pid
      const newerPid = (await newer.query('SELECT pg_backend_pid() AS pid')).rows[0].pid
      const columns = `tenant_id, reservation_id, attempt_id, idempotency_key,
        lifecycle_state, liability_amount_micros, liability_quality, cost_event_count,
        delivery_state, reason_code, observed_at`
      const values = `$1, $2, $3, $4, 'unknown-liability', $5, 'partial', 0,
        'delivery_unknown', 'counter.race', $6`
      const parameters = [f.tenantId, reservation.reservation_id, f.attemptId]
      // B owns the counter row lock, but its newer event is still uncommitted.
      const inserted = await newer.query(`INSERT INTO public.ai_budget_reservation_event (${columns})
        VALUES (${values}) RETURNING event_sequence::text`,
        [...parameters, 'counter.race.newer', 9, later])
      expect(BigInt(inserted.rows[0].event_sequence)).toBeGreaterThan(BigInt(olderSequence))
      // Handle rejection immediately while the controller observes the actual lock wait.
      pendingOlder = older.query(`INSERT INTO public.ai_budget_reservation_event
        (event_sequence, ${columns}) OVERRIDING SYSTEM VALUE
        VALUES ($7, ${values})`, [...parameters, 'counter.race.older', 2, later, olderSequence])
        .then(() => ({ error: null }), (error: unknown) => ({ error }))
      let blockedByNewer = false
      const deadline = Date.now() + 2000
      while (Date.now() < deadline) {
        const wait = await sql<{ blocked: boolean }>`SELECT ${newerPid}::integer =
          ANY(pg_blocking_pids(${olderPid}::integer)) AS blocked`.execute(db)
        if (wait.rows[0].blocked) { blockedByNewer = true; break }
        await new Promise((resolve) => setTimeout(resolve, 10))
      }
      expect(blockedByNewer).toBe(true)
      await newer.query('COMMIT')
      const completion = await pendingOlder
      if (completion.error) throw completion.error
      await older.query('COMMIT')
      expect(await snapshot(f.tenantId)).toEqual([
        expect.objectContaining({ known: '9', unknown: '1' }),
      ])
    } finally {
      // Release B first even on a failed barrier, so A cannot strand a test connection.
      await newer.query('ROLLBACK').catch(() => undefined)
      await pendingOlder
      await older.query('ROLLBACK').catch(() => undefined)
      await Promise.all([older.end(), newer.end()])
    }
  })

  it('preserves old postgres function bodies/owners and gives v2 only its intended definer authority', async () => {
    const baseline = readFileSync(fileURLToPath(new URL('../../../../../../database/schema-v1/schema.sql', import.meta.url)), 'utf8')
    const oldNames = ['app_reserve_ai_budget', 'app_reserve_ai_budget_observe',
      'app_transition_ai_budget_reservations_observe', 'app_release_ai_budget_not_delivered_observe',
      'app_expire_ai_budget_reservations_observe']
    const names = [...oldNames, 'app_reserve_ai_budget_v2', 'app_reserve_ai_budget_observe_v2']
    const metadata = await sql<{ proname: string; owner: string; prosrc: string; prosecdef: boolean; public_execute: boolean }>`
      SELECT p.proname, pg_get_userbyid(p.proowner) AS owner, p.prosrc, p.prosecdef,
        EXISTS (SELECT 1 FROM aclexplode(COALESCE(p.proacl, acldefault('f', p.proowner))) a
          WHERE a.grantee = 0 AND a.privilege_type = 'EXECUTE') AS public_execute
      FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
      WHERE n.nspname = 'public' AND p.proname IN (${sql.join(names)})`.execute(db)
    expect(metadata.rows).toHaveLength(names.length)
    for (const row of metadata.rows) {
      expect(row.prosecdef).toBe(true)
      expect(row.public_execute).toBe(false)
      if (oldNames.includes(row.proname)) {
        expect(row.owner).toBe('postgres')
        const declaration = baseline.slice(baseline.indexOf(`CREATE FUNCTION public.${row.proname}(`))
        const delimiter = declaration.match(/\n    AS (\$[^$]*\$)/u)?.[1]
        expect(delimiter).toBeDefined()
        if (!delimiter) throw new Error('Canonical function body delimiter is missing')
        const bodyStart = declaration.indexOf(`AS ${delimiter}`) + 3 + delimiter.length
        const body = declaration.slice(bodyStart, declaration.indexOf(`${delimiter};`, bodyStart))
        const hash = (source: string) => createHash('sha256').update(source.trim()).digest('hex')
        expect(hash(row.prosrc)).toBe(hash(body))
      } else {
        expect(row.owner).toBe('sara_migration_admin')
      }
    }
  })
})
