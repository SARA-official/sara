import { randomUUID } from 'node:crypto'
import { Kysely, PostgresDialect, sql, type LogEvent } from 'kysely'
import * as pg from 'pg'
import { afterAll, describe, expect, it } from 'vitest'
import { DatabaseConnectionScope } from '../../config/database-connection-scope'
import type { Database } from '../../config/database'
import { createTestDb, ensureTenant } from '../../tests/heartbeat/test-fixtures'
import { AIBudgetReservationService } from './budget/AIBudgetReservationService'
import { KyselyProviderAttemptLedger } from './providerAttempt'

const at = new Date('2026-09-24T12:00:00.000Z'), from = new Date('2026-09-01T00:00:00.000Z'), until = new Date('2026-10-01T00:00:00.000Z')

/** One write connection, like the single write slot of a chat turn. */
describe('bookkeeping of parallel judgments', () => {
  const admin = createTestDb()
  const statements: string[] = []
  const lane = new Kysely<Database>({
    dialect: new PostgresDialect({ pool: new pg.Pool({ connectionString: process.env.SARA_TEST_ADMIN_DATABASE_URL, max: 1, idleTimeoutMillis: 0 }) }),
    log: (event: LogEvent) => { statements.push(event.query.sql) },
  })
  afterAll(async () => { await lane.destroy(); await admin.destroy() })

  async function tenant() {
    const id = randomUUID()
    await ensureTenant(admin, id)
    await sql`INSERT INTO public.ai_budget_policy_version (id, scope, tenant_id, budget_key, currency, limit_micros,
        warning_threshold_bps, period_kind, period_timezone, mode, effective_from, effective_until, source_revision, created_by)
      VALUES (${randomUUID()}::uuid, 'tenant', ${id}::uuid, 'judgment-daily', 'USD', 1000, 8000, 'day', 'UTC', 'enforce',
        ${from}, ${until}, 'judgment-proof', 'test:ConcurrentWrites')`.execute(admin)
    for (const sku of ['usage_total', 'input_tokens', 'output_tokens']) await sql`INSERT INTO public.ai_pricing_version (id, scope, tenant_id,
        resolved_provider, credential_alias, exact_model, protocol, sku, unit, currency, rate_micros, unit_quantity,
        effective_from, effective_until, source_kind, source_revision, created_by)
      VALUES (${randomUUID()}::uuid, 'tenant', ${id}::uuid, 'typesafe', NULL, 'jev-proof', 'typesafe_systemone', ${sku}, 'token', 'USD', 1, 1,
        ${from}, ${until}, 'manual', 'judgment-proof', 'test:ConcurrentWrites')`.execute(admin)
    await sql`SELECT set_config('app.tenant_id', ${id}, false)`.execute(lane)
    return id
  }

  const start = (tenantId: string, attemptId: string) => ({
    attemptId, idempotencyKey: attemptId, tenantId, actorKind: 'service' as const, servicePrincipal: 'judgment-proof',
    logicalRequestId: attemptId, retryNumber: 0, workload: 'judgment.proof', runtimeKey: 'judgment.proof', lane: 'test',
    provider: 'typesafe', resolvedProvider: 'typesafe', requestedModel: 'jev-proof', resolvedModel: 'jev-proof',
    protocol: 'typesafe_systemone', endpointFingerprint: 'a'.repeat(64), streamRequested: false, startedAt: at,
  })
  const reserve = (tenantId: string, attemptId: string, quantity = 100n) => ({
    tenantId, attemptId, idempotencyKey: `${attemptId}.budget.reserve`, reservedAt: at,
    estimate: { sku: 'usage_total' as const, unit: 'token' as const, quantity, complete: true },
  })

  async function judgment(tenantId: string, attemptId: string) {
    const ledger = new KyselyProviderAttemptLedger(lane), budget = new AIBudgetReservationService(lane)
    await ledger.start(start(tenantId, attemptId))
    const decision = await budget.reserve(reserve(tenantId, attemptId))
    await new Promise(resolve => setTimeout(resolve, 20)) // the provider answers
    await ledger.finish({ attemptId, tenantId, terminalStatus: 'succeeded', endedAt: at, latencyMs: 20, httpStatus: 200,
      usage: { inputTokens: 60, outputTokens: 0 }, usageQuality: 'provider_reported' })
    const counted = performance.now()
    await budget.settleActual({ tenantId, attemptId, usage: { inputTokens: 60, outputTokens: 0 }, usageQuality: 'provider_reported', observedAt: at })
    return { decision, counted }
  }

  async function run(count: number, together: boolean) {
    const tenantId = await tenant(), scope = new DatabaseConnectionScope(4), ids = Array.from({ length: count }, () => randomUUID())
    statements.length = 0
    const begun = performance.now()
    const all = () => Promise.all(ids.map(id => judgment(tenantId, id)))
    const results = together ? await scope.run(all) : await all()
    const settled = performance.now()
    await scope.close()
    const sent = statements.length
    const writes = statements.filter(text => /insert into|app_reserve_ai_budget|app_transition_ai_budget/iu.test(text)).length
    const stored = await sql<{ attempts: number; outcomes: number; costs: number; settled: number; liability: string }>`SELECT
      (SELECT count(*)::int FROM ai_provider_attempt WHERE tenant_id=${tenantId}::uuid) attempts,
      (SELECT count(*)::int FROM ai_provider_attempt_outcome WHERE tenant_id=${tenantId}::uuid) outcomes,
      (SELECT count(*)::int FROM ai_usage_cost_event WHERE tenant_id=${tenantId}::uuid) costs,
      (SELECT count(*)::int FROM ai_budget_reservation_current_v1 WHERE tenant_id=${tenantId}::uuid AND lifecycle_state='settle') settled,
      (SELECT sum(liability_amount_micros)::text FROM ai_budget_reservation_current_v1 WHERE tenant_id=${tenantId}::uuid) liability`.execute(admin)
    return { sent, writes, counted: Math.max(...results.map(result => result.counted)) - begun, total: settled - begun, stored: stored.rows[0],
      decisions: results.map(({ decision }) => decision.reservations.map(row =>
        [row.estimateAmountMicros, row.currentKnownLiabilityMicros, row.wouldBlock, row.warning, row.duplicate].join('|')).join()).sort() }
  }

  it.each([12, 24])('stores and decides %i judgments exactly as one by one, in fewer statements', async count => {
    const before = await run(count, false), after = await run(count, true)
    console.info('[judgment-bookkeeping]', JSON.stringify({ count, before: { statements: before.sent, writes: before.writes, countedMs: Math.round(before.counted), settledMs: Math.round(before.total) },
      after: { statements: after.sent, writes: after.writes, countedMs: Math.round(after.counted), settledMs: Math.round(after.total) } }))
    expect(after.stored).toEqual(before.stored)
    expect(after.stored).toMatchObject({ attempts: count, outcomes: count, settled: count })
    // Every call was decided against the sum of the calls before it, also past the limit of ten calls.
    expect(after.decisions).toEqual(before.decisions)
    expect(new Set(after.decisions).size).toBe(count)
    // Writes share the slot. Price and policy reads stay one per call, on the turn's other connections.
    expect(before.writes).toBe(6 * count)
    expect(after.writes).toBeLessThanOrEqual(12)
  })

  it('sends every call when a stored bundle loses its answer, and still refuses a foreign duplicate', async () => {
    const tenantId = await tenant()
    // The statement commits, then the connection is gone before its answer arrives.
    let cut = false
    const pool = new pg.Pool({ connectionString: process.env.SARA_TEST_ADMIN_DATABASE_URL, max: 1 })
    pool.on('error', () => {})
    pool.on('connect', client => {
      client.on('error', () => {})
      const query = client.query.bind(client) as (...args: unknown[]) => Promise<unknown>
      client.query = (async (...args: unknown[]) => {
        const result = await query(...args)
        if (cut || !JSON.stringify(args[0]).includes('ai_provider_attempt')) return result
        cut = true
        await (client as unknown as { end(): Promise<void> }).end()
        throw new Error('Connection terminated unexpectedly')
      }) as never
    })
    const broken = new Kysely<Database>({ dialect: new PostgresDialect({ pool }) })
    try {
      const ledger = new KyselyProviderAttemptLedger(broken), ids = Array.from({ length: 12 }, () => randomUUID())
      const foreign = randomUUID()
      await new KyselyProviderAttemptLedger(lane).start({ ...start(tenantId, foreign), idempotencyKey: 'taken' })
      const scope = new DatabaseConnectionScope(4)
      const results = await scope.run(() => Promise.all([...ids.map(id => ledger.start(start(tenantId, id))),
        ledger.start({ ...start(tenantId, randomUUID()), idempotencyKey: 'taken' })]))
      await scope.close()
      expect(cut).toBe(true)
      expect(results.slice(0, 12)).toEqual(ids.map(id => expect.objectContaining({ attemptId: id, duplicate: false })))
      expect(results[12]).toMatchObject({ attemptId: foreign, duplicate: true })
      const { rows } = await sql<{ count: number }>`SELECT count(*)::int count FROM ai_provider_attempt WHERE tenant_id=${tenantId}::uuid`.execute(admin)
      expect(rows[0]!.count).toBe(13)
    } finally { await broken.destroy() }
  })

  it('refuses only the call whose reservation is not allowed', async () => {
    const tenantId = await tenant(), ledger = new KyselyProviderAttemptLedger(lane), budget = new AIBudgetReservationService(lane)
    const [ended, open, missing] = [randomUUID(), randomUUID(), randomUUID()]
    await ledger.start(start(tenantId, ended))
    await ledger.start(start(tenantId, open))
    await ledger.finish({ attemptId: ended, tenantId, terminalStatus: 'cancelled', endedAt: at, latencyMs: 0 })
    const scope = new DatabaseConnectionScope(4)
    const results = await scope.run(() => Promise.allSettled([ended, open, missing].map(id => budget.reserve(reserve(tenantId, id)))))
    await scope.close()
    expect(results.map(result => result.status)).toEqual(['rejected', 'fulfilled', 'rejected'])
    const { rows } = await sql<{ attempt_id: string }>`SELECT attempt_id FROM ai_budget_reservation WHERE tenant_id=${tenantId}::uuid`.execute(admin)
    expect(rows.map(row => row.attempt_id)).toEqual([open])
  })
})
