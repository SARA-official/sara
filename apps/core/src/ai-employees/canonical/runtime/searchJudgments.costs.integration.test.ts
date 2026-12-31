import { randomUUID } from 'node:crypto'
import { sql } from 'kysely'
import * as pg from 'pg'
import { afterAll, beforeAll, expect, it, vi } from 'vitest'
import { getDatabase } from '../../../config/database'
import { DatabaseConnectionScope } from '../../../config/database-connection-scope'
import { AIBudgetReservationMaintenanceService } from '../../../ai-runtime/usage/budget/AIBudgetReservationMaintenanceService'
import { AIBudgetReservationService } from '../../../ai-runtime/usage/budget/AIBudgetReservationService'
import { runWithDatabaseTenantContext } from '../../../services/DatabaseTenantContext'
import { buildReadAdapterResult, runReadAdapterWithDeadline } from '../../../services/read-adapters/ReadAdapter'
import { createTestDb, ensureTenant } from '../../../tests/heartbeat/test-fixtures'
import { createTurnCosts } from '../round/turnCosts'
import { selectSearchEntries } from './searchJudgments'

// Real ledger, budget, prices, credential and endpoint policy. Only the provider's answer is made up.
const provider = vi.hoisted(() => ({ sent: 0, answer: async () => {} }))
vi.mock('../../../services/providerEgress', async original => ({
  ...await original<typeof import('../../../services/providerEgress')>(),
  providerFetch: async (_url: string, init: RequestInit, options: { beforeTransport?: () => void; onTransportStarted?: () => void }) => {
    init.signal?.throwIfAborted()
    options.beforeTransport?.()
    options.onTransportStarted?.()
    provider.sent++
    await provider.answer()
    const { questions } = JSON.parse(String(init.body)) as { questions: Record<string, unknown> }
    return new Response(JSON.stringify({ model: 'jev-latest', usage: { input_tokens: 60, output_tokens: 24 },
      answers: Object.fromEntries(Object.keys(questions).map(key => [key, { type: 'choice', choice: 'needed', confidence: 0.9,
        probabilities: { needed: 0.9, helpful: 0.1, unrelated: 0 } }])) }), { status: 200 })
  },
}))
vi.mock('../../../lib/encryption', async original => ({
  ...await original<typeof import('../../../lib/encryption')>(), decryptApiKeyAsync: async () => 'test-only',
}))
vi.mock('../../../ai-runtime/profiles/RuntimeProfileResolver', async original => {
  const { testResolvedProfile } = await import('../../../ai-runtime/testHelpers')
  const jev = { provider: 'typesafe', protocol: 'typesafe_systemone', model: 'jev-latest' } as const
  return { ...await original<typeof import('../../../ai-runtime/profiles/RuntimeProfileResolver')>(),
    RuntimeProfileResolver: class { resolveOptional = async () => ({ ...testResolvedProfile(jev, jev), profile_id: null, binding_id: null }) } }
})

const admin = createTestDb(), db = getDatabase()
const from = new Date(Date.now() - 86_400_000), until = new Date(Date.now() + 86_400_000)
const waits = { statements: 0, credential: 0, policy: 0, waited: 0, queued: 0, beforePage: 0, statementsBeforePage: 0 }
const wait = (ms: number) => new Promise<void>(resolve => { setTimeout(resolve, ms) })

beforeAll(() => {
  const query = pg.Client.prototype.query as (...args: unknown[]) => unknown
  vi.spyOn(pg.Client.prototype, 'query').mockImplementation(function (this: pg.Client, ...args: unknown[]) {
    const text = String((args[0] as { text?: string } | undefined)?.text ?? args[0])
    waits.statements++
    if (/from "tenant_api_keys"/u.test(text)) waits.credential++
    if (/from "provider_endpoint_policy"/u.test(text)) waits.policy++
    return query.apply(this, args)
  } as never)
  const provide = DatabaseConnectionScope.prototype.provideConnection
  vi.spyOn(DatabaseConnectionScope.prototype, 'provideConnection').mockImplementation(function (this: DatabaseConnectionScope, root, consumer) {
    const asked = performance.now()
    return provide.call(this, root, connection => {
      const ms = performance.now() - asked
      waits.waited += ms
      if (ms > 5) waits.queued++
      return consumer(connection)
    }) as never
  })
})
afterAll(async () => { vi.restoreAllMocks(); await db.destroy(); await admin.destroy() })

async function tenant(userId: string) {
  const id = randomUUID()
  await ensureTenant(admin, id)
  await sql`INSERT INTO auth.users (id, aud, role, email, encrypted_password, raw_app_meta_data, raw_user_meta_data, created_at, updated_at)
    VALUES (${userId}, 'authenticated', 'authenticated', ${userId + '@example.test'}, '', ${JSON.stringify({ tenant_id: id })}::jsonb,
      ${JSON.stringify({ tenant_id: id, full_name: 'Judgment' })}::jsonb, now(), now())`.execute(admin)
  await sql`INSERT INTO public.ai_budget_policy_version (id, scope, tenant_id, budget_key, currency, limit_micros,
      warning_threshold_bps, period_kind, period_timezone, mode, effective_from, effective_until, source_revision, created_by)
    VALUES (${randomUUID()}::uuid, 'tenant', ${id}::uuid, 'judgment-daily', 'USD', 1000000000, 8000, 'day', 'UTC', 'enforce',
      ${from}, ${until}, 'judgment-proof', 'test:searchJudgments')`.execute(admin)
  for (const sku of ['usage_total', 'input_tokens', 'output_tokens']) await sql`INSERT INTO public.ai_pricing_version (id, scope, tenant_id,
      resolved_provider, credential_alias, exact_model, protocol, sku, unit, currency, rate_micros, unit_quantity,
      effective_from, effective_until, source_kind, source_revision, created_by)
    VALUES (${randomUUID()}::uuid, 'tenant', ${id}::uuid, 'typesafe', NULL, 'jev-latest', 'typesafe_systemone', ${sku}, 'token', 'USD', 1, 1,
      ${from}, ${until}, 'manual', 'judgment-proof', 'test:searchJudgments')`.execute(admin)
  await sql`INSERT INTO public.tenant_api_keys (tenant_id, provider, provider_type, provider_name, key_encrypted, key_iv, key_salt, key_tag)
    VALUES (${id}::uuid, 'typesafe', 'typesafe', 'typesafe', 'x', 'x', 'x', 'x')`.execute(admin)
  return id
}

const candidates = Array.from({ length: 144 }, (_, i) => ({ id: String(i), text: 'Original ' + i, vector: null }))
const emptyResult = buildReadAdapterResult<{ id: string }>({
  records: [], sourceRefs: [], examinedCount: 0, hasMore: false, predicateExhausted: false,
  negativeClaimsAllowed: false, authority: { entity: 'atomic_unit', source_of_truth: 'atomic_unit',
    tenant_scoped: true, read_path: 'canonical_domain_service' },
  queryShape: 'knowledge.deadline_unserved', answerContract: 'fact',
})
const statement = (seconds: number) => sql`SELECT pg_sleep(${seconds})`.execute(db)

/** Parallel searches of one turn: twelve judgments each, a source check, the page, then the end of the turn. */
async function turn(searches: number, options: { window?: number; stop?: AbortController; check?: number; crash?: boolean } = {}) {
  const userId = randomUUID(), tenantId = await tenant(userId)
  Object.assign(waits, { statements: 0, credential: 0, policy: 0, waited: 0, queued: 0, beforePage: 0, statementsBeforePage: 0 })
  provider.sent = 0
  const scope = new DatabaseConnectionScope(4), costs = createTurnCosts()
  let pages: PromiseSettledResult<number>[] = [], delivered = 0
  let bookLate!: () => void
  const late = new Promise<void>(resolve => { bookLate = resolve })
  const begun = performance.now()
  await runWithDatabaseTenantContext({ tenantId, userId }, () => scope.run(async () => {
    const read = costs.whileReading(async (question: string) => {
      const result = await runReadAdapterWithDeadline({ emptyResult, signal: options.stop?.signal,
        timeoutMs: options.window ?? 15_000, waitWhileProgressMs: 60_000,
        continuation: { token: 'same-turn', retain: () => {} },
        read: async signal => {
          await statement(options.check ?? 0.1)
          const vectorsReady = statement(0.3).then(() => {})
          const selected = await selectSearchEntries(db, { tenantId, userId, question, signal, candidates, vectorsReady,
            settling: costs.settling, beforeSettlement: options.crash ? () => late : costs.beforeSettlement,
            recheck: async () => { await statement(options.check ?? 0.1); return new Set(candidates.map(entry => entry.id)) } })
          for (let i = 0; i < 6; i++) await statement(0.02)
          return { ...emptyResult, records: selected.ids.map(id => ({ id })) }
        } })
      return result.records.length
    })
    pages = await Promise.allSettled(Array.from({ length: searches }, (_, i) => read('Question ' + i)))
    delivered = performance.now() - begun
    waits.beforePage = Math.round(waits.waited)
    waits.statementsBeforePage = waits.statements
    // A worker that ends here never books what still waits.
    if (!options.crash) await costs.settled()
  }))
  const ended = performance.now() - begun
  await scope.close()
  const { rows: [stored] } = await sql<{ attempts: number; sent: number; cancelled: number; costs: number; amount: number; settled: number; released: number; open: number }>`SELECT
    (SELECT count(*)::int FROM ai_provider_attempt WHERE tenant_id=${tenantId}::uuid) attempts,
    (SELECT count(*)::int FROM ai_provider_attempt_outcome WHERE tenant_id=${tenantId}::uuid AND terminal_status='succeeded') sent,
    (SELECT count(*)::int FROM ai_provider_attempt_outcome WHERE tenant_id=${tenantId}::uuid AND error_code='PROVIDER_CANCELLED_BEFORE_TRANSPORT') cancelled,
    (SELECT count(DISTINCT attempt_id)::int FROM ai_usage_cost_event WHERE tenant_id=${tenantId}::uuid) costs,
    (SELECT coalesce(sum(liability_amount_micros),0)::int FROM ai_budget_reservation_current_v1 WHERE tenant_id=${tenantId}::uuid) amount,
    (SELECT count(*)::int FROM ai_budget_reservation_current_v1 WHERE tenant_id=${tenantId}::uuid AND lifecycle_state='settle') settled,
    (SELECT count(*)::int FROM ai_budget_reservation_current_v1 WHERE tenant_id=${tenantId}::uuid AND lifecycle_state='release') released,
    (SELECT count(*)::int FROM ai_budget_reservation_current_v1 WHERE tenant_id=${tenantId}::uuid AND lifecycle_state NOT IN ('settle','release')) open`.execute(admin)
  return { late: async () => { bookLate(); await costs.settled() }, tenantId, pages, stored: stored!, sent: provider.sent, ...waits, waited: Math.round(waits.waited),
    deliveredMs: Math.round(delivered), endedMs: Math.round(ended) }
}

it('books every judgment of four parallel searches after their pages, from shared reads', async () => {
  provider.answer = () => wait(150)
  const result = await turn(4)
  console.info('[judgment-costs]', JSON.stringify(result))
  expect(result.pages.map(page => page.status === 'fulfilled' && page.value)).toEqual([40, 40, 40, 40])
  expect(result.sent).toBe(48)
  expect(result.stored).toMatchObject({ attempts: 48, sent: 48, cancelled: 0, costs: 48, settled: 48, released: 0, open: 0 })
  expect(result.credential).toBeLessThanOrEqual(12)
  expect(result.policy).toBeLessThanOrEqual(12)
})

it('books every judgment that was sent when the user stops the turn', async () => {
  const stop = new AbortController()
  provider.answer = async () => { if (provider.sent === 20) stop.abort(new Error('stopped')); await wait(50) }
  const result = await turn(4, { stop })
  console.info('[judgment-costs stopped]', JSON.stringify(result))
  expect(result.pages.some(page => page.status === 'rejected')).toBe(true)
  // The rest of an attempt that never left is released; nothing stays open and nothing sent is missing.
  await runWithDatabaseTenantContext({ tenantId: result.tenantId, userId: null }, () =>
    new AIBudgetReservationService(db).recoverTerminalReservations({ tenantId: result.tenantId, reservedBefore: new Date(Date.now() + 1000) }))
  const { rows } = await sql<{ error: string | null; status: string; state: string; costs: number }>`SELECT o.error_code error, o.terminal_status status,
      r.lifecycle_state state, (SELECT count(*)::int FROM ai_usage_cost_event c WHERE c.tenant_id=a.tenant_id AND c.attempt_id=a.id) costs
    FROM ai_provider_attempt a JOIN ai_provider_attempt_outcome o ON o.tenant_id=a.tenant_id AND o.attempt_id=a.id
    JOIN ai_budget_reservation_current_v1 r ON r.tenant_id=a.tenant_id AND r.attempt_id=a.id WHERE a.tenant_id=${result.tenantId}::uuid`.execute(admin)
  expect(rows.length).toBeGreaterThanOrEqual(result.sent)
  for (const row of rows) expect(row).toMatchObject(row.status === 'succeeded' ? { state: 'settle' }
    : row.error === 'PROVIDER_CANCELLED_BEFORE_TRANSPORT' ? { state: 'release', costs: 0 } : { state: expect.stringMatching(/settle|unknown-liability/u) })
  for (const row of rows) if (row.status === 'succeeded') expect(row.costs).toBeGreaterThan(0)
})

it('loses no cost when the worker ends before anything was booked', async () => {
  provider.answer = () => wait(50)
  const normal = await turn(1), result = await turn(1, { crash: true })
  expect(result.stored).toMatchObject({ attempts: 12, sent: 12, costs: 0, settled: 0, open: 12 })
  // The next heartbeat run finds the stored outcomes with their open reservations. No waiting age applies.
  const maintenance = await new AIBudgetReservationMaintenanceService(db).runOnce({ cursor: null })
  const read = async () => (await sql<{ settled: number; costs: number; events: number; amount: string }>`SELECT
    (SELECT count(*)::int FROM ai_budget_reservation_current_v1 WHERE tenant_id=${result.tenantId}::uuid AND lifecycle_state='settle') settled,
    (SELECT count(DISTINCT attempt_id)::int FROM ai_usage_cost_event WHERE tenant_id=${result.tenantId}::uuid) costs,
    (SELECT count(*)::int FROM ai_usage_cost_event WHERE tenant_id=${result.tenantId}::uuid) events,
    (SELECT sum(liability_amount_micros)::text FROM ai_budget_reservation_current_v1 WHERE tenant_id=${result.tenantId}::uuid) amount`.execute(admin)).rows[0]!
  const booked = await read()
  console.info('[judgment-costs crash]', JSON.stringify({ maintenance, booked }))
  expect(normal.stored).toMatchObject({ settled: 12, costs: 12 })
  expect(booked).toMatchObject({ settled: 12, costs: 12, amount: String(normal.stored.amount) })
  // A long read may be overtaken by that heartbeat. The turn's own booking afterwards changes nothing.
  await result.late()
  expect(await read()).toEqual(booked)
})
