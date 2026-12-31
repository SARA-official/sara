import { randomUUID } from 'node:crypto'
import { setTimeout as wait } from 'node:timers/promises'

import { sql, type Kysely } from 'kysely'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { Database } from '../../../config/database'
import { runWithDatabaseTenantContext } from '../../../services/DatabaseTenantContext'
import {
  createTenantContextTestDb,
  createTestDb,
  ensureTenant,
  requireDraftMigrationTestDatabaseUrl,
} from '../../../tests/heartbeat/test-fixtures'
import { KyselyAIUsageAccountingRepository } from './AIUsageAccountingRepository'
import { AIUsageAccountingService } from './AIUsageAccountingService'
import { refreshAIUsageDayTotals } from './AIUsageDayTotals'

const DAY = '2026-10-02'
const at = (time: string) => new Date(`${DAY}T${time}Z`)
const from = new Date('2026-10-01T00:00:00Z')
const to = new Date('2026-10-04T00:00:00Z')

describe('AI usage day totals', () => {
  let admin: Kysely<Database>
  let app: Kysely<Database>
  let service: AIUsageAccountingService
  const tenantId = randomUUID()
  const strangerId = randomUUID()
  const attemptId = randomUUID()

  const as = <T>(tenant: string, work: () => Promise<T>) => runWithDatabaseTenantContext(
    { tenantId: tenant, userId: null, tenantRole: 'admin', isPlatformAdmin: false }, work)
  const report = (reader = tenantId) => as(reader, () => service.getReport({
    scope: 'tenant', tenantId, from, to, bucket: 'day', provider: null, model: null, workload: null,
    currency: null, unmatchedLimit: 1,
  }))
  const cost = (amount: number, key: string, type: string) => sql`INSERT INTO public.ai_usage_cost_event (
      tenant_id, attempt_id, idempotency_key, event_type, sku, unit, quantity, amount_micros,
      currency, reason_code, calculation_version, occurred_at, created_at
    ) VALUES (${tenantId}::uuid, ${attemptId}::uuid, ${key}, ${type}, 'input_tokens', 'token', 1, ${amount},
      'USD', 'test', 'test', ${at('10:00:00')}, ${at('10:00:00')})`
  const stored = async () => (await sql<{ total: boolean; changes: string }>`SELECT
    EXISTS (SELECT 1 FROM public.ai_usage_day_total WHERE tenant_id = ${tenantId}::uuid AND day = ${DAY}) AS total,
    (SELECT count(*) FROM public.ai_usage_day_change WHERE tenant_id = ${tenantId}::uuid)::text AS changes`.execute(admin)).rows[0]
  /** Statements on the usage tables that wait for a lock. */
  const waiting = async () => Number((await sql<{ count: string }>`SELECT count(*)::text AS count FROM pg_stat_activity
    WHERE datname = current_database() AND wait_event_type = 'Lock' AND query LIKE '%ai_usage%'`.execute(admin)).rows[0]!.count)
  const untilWaiting = async () => {
    const patience = Date.now() + 10_000
    while (await waiting() === 0 && Date.now() < patience) await wait(20)
    expect(await waiting()).toBe(1)
  }
  const shown = async () => (await report()).groups[0]!.costs[0]!.effective_amount_micros
  /** The old statement: the views themselves, without totals. */
  const fromRows = async () => (await sql<{ amount: string }>`SELECT sum(cost.effective_amount_micros)::text AS amount
    FROM public.ai_usage_cost_projection_v1 AS cost WHERE cost.tenant_id = ${tenantId}::uuid`.execute(admin)).rows[0]!.amount

  beforeAll(async () => {
    requireDraftMigrationTestDatabaseUrl()
    admin = createTestDb()
    app = createTenantContextTestDb()
    service = new AIUsageAccountingService(new KyselyAIUsageAccountingRepository(app))
    await ensureTenant(admin, tenantId)
    await ensureTenant(admin, strangerId)
    await as(tenantId, () => app.transaction().execute(async trx => {
      await sql`INSERT INTO public.ai_provider_attempt (id, idempotency_key, tenant_id, actor_kind, service_principal,
        logical_request_id, workload, runtime_key, lane, provider, resolved_provider, requested_model, resolved_model,
        protocol, endpoint_fingerprint, started_at, created_at
      ) VALUES (${attemptId}::uuid, ${attemptId}, ${tenantId}::uuid, 'service', 'usage-test', ${attemptId}, 'usage.test',
        'usage.test', 'test', 'openai', 'openai', 'usage-model', 'usage-model', 'openai_embeddings', ${'a'.repeat(64)},
        ${at('09:30:00')}, ${at('09:30:00')})`.execute(trx)
      await cost(700, `${attemptId}.first`, 'provider_reported').execute(trx)
    }))
  })
  afterAll(async () => {
    await admin?.transaction().execute(async trx => {
      await sql`SET LOCAL session_replication_role = replica`.execute(trx)
      for (const table of ['ai_budget_reservation_event', 'ai_budget_reservation', 'ai_usage_cost_event', 'ai_provider_attempt', 'ai_usage_day_total', 'ai_usage_day_change']) {
        await sql`DELETE FROM ${sql.table(`public.${table}`)} WHERE tenant_id = ${tenantId}::uuid`.execute(trx)
      }
      await trx.deleteFrom('tenant').where('id', 'in', [tenantId, strangerId]).execute()
    })
    await Promise.all([admin?.destroy(), app?.destroy()])
  })

  it('answers the same from the rows, from the total and after a late row that changes the day', async () => {
    const amounts = async () => (await report()).groups.map(group => [group.bucket_start.slice(0, 10), group.model,
      group.attempts.total, group.costs[0]?.effective_amount_micros])
    expect(await amounts()).toEqual([[DAY, 'usage-model', 1, '700']])

    await refreshAIUsageDayTotals(app, new Date('2026-10-06T00:30:00Z'))
    expect(await stored()).toEqual({ total: true, changes: '0' })
    expect(await amounts()).toEqual([[DAY, 'usage-model', 1, '700']])
    // Every closed day since the first attempt, also the empty ones; the 5th ended only half an hour ago.
    expect((await sql<{ day: string }>`SELECT DISTINCT day::text FROM public.ai_usage_day_total
      WHERE tenant_id = ${tenantId}::uuid ORDER BY day`.execute(admin)).rows.map(row => row.day))
      .toEqual(['2026-10-02', '2026-10-03', '2026-10-04'])
    // The total itself is read: a wrong number planted there shows.
    await sql`UPDATE public.ai_usage_day_total SET costs = jsonb_set(costs, '{0,effective}', '"1"')
      WHERE tenant_id = ${tenantId}::uuid AND day = ${DAY}`.execute(admin)
    expect((await amounts())[0]![3]).toBe('1')

    // The row says 10:00 on that day; it is written now. Its own time must not hide it.
    await as(tenantId, () => cost(-200, `${attemptId}.late`, 'adjustment').execute(app))
    expect(await stored()).toEqual({ total: true, changes: '1' })
    expect((await amounts())[0]![3]).toBe('500')
    await refreshAIUsageDayTotals(app)
    expect(await stored()).toEqual({ total: true, changes: '0' })
    expect((await amounts())[0]![3]).toBe('500')
    expect(await fromRows()).toBe('500')
  })

  it('changes the day when a reservation of that day is settled later', async () => {
    const reservationId = randomUUID()
    const state = (lifecycle: string, amount: number) => admin.transaction().execute(async trx => {
      // Only the ledger rows matter here; policy, price and the budget counter have their own tests.
      await sql`SET LOCAL session_replication_role = replica`.execute(trx)
      await sql`INSERT INTO public.ai_budget_reservation (id, tenant_id, attempt_id, policy_version_id, budget_key, currency,
        policy_mode, period_kind, period_timezone, period_start, period_end, estimate_sku, estimate_unit, estimate_complete,
        estimate_quantity, estimate_amount_micros, estimate_quality, estimate_price_version_id, decision_limit_micros,
        decision_known_liability_micros, decision_unknown_liability_count, decision_utilization_bps, decision_warning,
        decision_would_block, decision_quality, decision_recorded_at, idempotency_key, reserved_at
      ) VALUES (${reservationId}::uuid, ${tenantId}::uuid, ${attemptId}::uuid, ${randomUUID()}::uuid, 'ai-cost-total', 'USD',
        'enforce', 'day', 'UTC', ${at('00:00:00')}, ${new Date('2026-10-03T00:00:00Z')}, 'input_tokens', 'token', true,
        1, 900, 'known', ${randomUUID()}::uuid, 1000, 0, 0, 0, false, false, 'complete', ${at('09:30:00')}, ${reservationId},
        ${at('09:30:00')}) ON CONFLICT DO NOTHING`.execute(trx)
      await sql`INSERT INTO public.ai_budget_reservation_event (tenant_id, reservation_id, attempt_id, idempotency_key,
        lifecycle_state, liability_amount_micros, liability_quality, actual_amount_micros, cost_event_count, delivery_state,
        reason_code, observed_at
      ) VALUES (${tenantId}::uuid, ${reservationId}::uuid, ${attemptId}::uuid, ${`${reservationId}.${lifecycle}`}, ${lifecycle},
        ${amount}, 'known', ${lifecycle === 'settle' ? amount : null}, ${lifecycle === 'settle' ? 1 : 0},
        ${lifecycle === 'settle' ? 'delivered' : 'not_sent'}, 'test', ${at('09:30:00')})`.execute(trx)
    })
    const reserved = async () => (await report()).reservation_observation.statuses.map(status =>
      [status.lifecycle_counts.reserve, status.lifecycle_counts.settle, status.known_liability_amount_micros])
    await state('reserve', 900)
    await refreshAIUsageDayTotals(app)
    expect(await stored()).toEqual({ total: true, changes: '0' })
    expect(await reserved()).toEqual([[1, 0, '900']])
    await state('settle', 650)
    expect(await reserved()).toEqual([[0, 1, '650']])
    await refreshAIUsageDayTotals(app)
    expect(await stored()).toEqual({ total: true, changes: '0' })
    expect(await reserved()).toEqual([[0, 1, '650']])
  })

  it('stops after the day at hand and goes on from there when it is run again', async () => {
    await sql`DELETE FROM public.ai_usage_day_total WHERE tenant_id = ${tenantId}::uuid`.execute(admin)
    const now = new Date('2026-10-06T12:00:00Z')
    const stop = new AbortController()
    const days: string[] = []
    const onDay = (day: { tenantId: string; day: string }) => {
      if (day.tenantId !== tenantId) return
      days.push(day.day)
      stop.abort()
    }
    await refreshAIUsageDayTotals(app, now, { pauseMs: 10, signal: stop.signal, onDay })
    expect(days).toEqual(['2026-10-05'])
    await refreshAIUsageDayTotals(app, now, { onDay })
    expect(days).toEqual(['2026-10-05', '2026-10-04', '2026-10-03', '2026-10-02'])
    expect(await stored()).toMatchObject({ total: true })
  })

  it('loses no row that is written while the total of its day is made, whoever commits first', async () => {
    await refreshAIUsageDayTotals(app)

    // The writer has written but not committed; the maker cannot see the row, finishes and commits first.
    await as(tenantId, () => cost(1_000, `${attemptId}.stir-1`, 'adjustment').execute(app))
    await as(tenantId, () => app.transaction().execute(async writer => {
      await cost(10, `${attemptId}.writer-last`, 'adjustment').execute(writer)
      await refreshAIUsageDayTotals(app)
      expect(await stored()).toEqual({ total: true, changes: '0' })
      expect(await shown()).toBe('1500')
    }))
    expect(await stored()).toEqual({ total: true, changes: '1' })
    expect(await shown()).toBe('1510')

    // The maker has read the rows and stands before its end; the writer writes and commits first.
    let made: Promise<unknown> = Promise.resolve()
    await expect(admin.transaction().execute(async trx => {
      await sql`SELECT 1 FROM public.ai_usage_day_total WHERE tenant_id = ${tenantId}::uuid AND day = ${DAY} FOR UPDATE`.execute(trx)
      made = refreshAIUsageDayTotals(app)
      await untilWaiting()
      await as(tenantId, () => cost(5, `${attemptId}.writer-first`, 'adjustment').execute(app))
      throw new Error('let the maker go on')
    })).rejects.toThrow('let the maker go on')
    await made
    expect(await stored()).toEqual({ total: true, changes: '1' })
    expect(await shown()).toBe('1515')
    await refreshAIUsageDayTotals(app)
    expect(await stored()).toEqual({ total: true, changes: '0' })
    expect(await shown()).toBe('1515')
    expect(await fromRows()).toBe('1515')
  })

  it('counts a repair that removes rows, also one with the row triggers switched off', async () => {
    await admin.transaction().execute(async trx => {
      await sql`SET LOCAL session_replication_role = replica`.execute(trx)
      await sql`DELETE FROM public.ai_usage_cost_event WHERE idempotency_key = ${`${attemptId}.stir-1`}`.execute(trx)
    })
    expect(await shown()).toBe('515')
    await refreshAIUsageDayTotals(app)
    expect(await stored()).toEqual({ total: true, changes: '0' })
    expect(await shown()).toBe('515')
  })

  it('shows a foreign tenant nothing, neither the report nor the totals', async () => {
    const foreign = await report(strangerId)
    expect(foreign.groups).toEqual([])
    expect(foreign.coverage.attempt_count).toBe(0)
    for (const table of ['ai_usage_day_total', 'ai_usage_day_change']) {
      const seen = await as(strangerId, () => sql<{ rows: string }>`SELECT count(*)::text AS rows
        FROM ${sql.table(`public.${table}`)} WHERE tenant_id = ${tenantId}::uuid`.execute(app))
      expect(seen.rows[0]!.rows).toBe('0')
    }
  })

  it('ends the statement in the database when the reader leaves', async () => {
    await as(tenantId, () => cost(1, `${attemptId}.open`, 'adjustment').execute(app))
    const reader = new AbortController()
    // The platform's reader has a login of its own here. The tests reach sara_app from the administrator's
    // login, and nobody but an administrator may cancel that one.
    const read = () => runWithDatabaseTenantContext({ tenantId: null, userId: null, tenantRole: 'platform_admin', isPlatformAdmin: true },
      () => service.getReport({ scope: 'platform', tenantId, from, to, bucket: 'day', provider: null, model: null,
        workload: null, currency: null, unmatchedLimit: 1 }, reader.signal))
    let left: Promise<unknown> = Promise.resolve()
    await admin.transaction().execute(async trx => {
      // Stands in for a long read: whoever needs this table waits.
      await sql`LOCK TABLE public.ai_usage_cost_event IN ACCESS EXCLUSIVE MODE`.execute(trx)
      left = read().then(() => 'answered', () => 'ended')
      await untilWaiting()
      reader.abort()
      expect(await Promise.race([left, wait(5_000, 'still running')])).toBe('ended')
      expect(await waiting()).toBe(0)
    })
    await left
    expect((await report()).groups).toHaveLength(1)
  })
})
