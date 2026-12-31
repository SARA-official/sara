import { randomUUID } from 'node:crypto'
import Redis from 'ioredis'
import { sql } from 'kysely'
import { afterAll, expect, it, vi } from 'vitest'

import * as database from '../../config/database'
import { createTestDb, ensureTenant } from '../../tests/heartbeat/test-fixtures'
import { BILLING_MEMORY_LUA } from '../gateway/providerBillingMemory'
import { ROUTE_BYPASSED_429_COOLDOWN } from '../gateway/providerRoute429Cooldown'
import { testResolvedProfile } from '../testHelpers'
import { buildAIWorkloadSettingsProjection } from '../workloads/settingsProjection'
import { KyselyProviderAttemptLedger } from './providerAttempt'

const db = createTestDb()
afterAll(async () => { await db.destroy() })

it('upgrades a live legacy refusal once and preserves the first verified attempt', async () => {
  if (!process.env.REDIS_URL) throw new Error('The Redis integration fixture is required.')
  const redis = new Redis(process.env.REDIS_URL)
  const key = 'test:billing-memory:' + randomUUID()
  const reject = (tokenPlanAttemptId?: string) => redis.eval(BILLING_MEMORY_LUA, 1, key, 'reject',
    JSON.stringify({ httpStatus: 402, errorStatus: null, tokenPlanAttemptId }))
  try {
    await reject()
    const first = randomUUID()
    await reject(first)
    await reject(randomUUID())
    await reject()
    expect(JSON.parse(String(await redis.eval(BILLING_MEMORY_LUA, 1, key, 'admit', randomUUID()))))
      .toMatchObject({ rejection: { tokenPlanAttemptId: first } })
    expect(JSON.parse(String(await redis.eval(BILLING_MEMORY_LUA, 1, key, 'inspect', ''))))
      .toMatchObject({ tokenPlanAttemptId: first })
  } finally {
    await redis.del(key)
    redis.disconnect()
  }
})

it('inherits the test budget only within the same request or run, keeping native test provenance', async () => {
  const tenant = randomUUID(), agent = randomUUID(), session = randomUUID(), testTrace = randomUUID()
  const request = randomUUID(), run = randomUUID(), otherRun = randomUUID()
  await db.transaction().execute(async trx => {
    await ensureTenant(trx, tenant)
    await sql`SELECT set_config('app.tenant_id', ${tenant}, true)`.execute(trx)
    await sql`INSERT INTO agent(id,tenant_id,name,display_name,agent_key,role)
      VALUES (${agent},${tenant},'Test','Test',${agent},'communicator')`.execute(trx)
    await sql`INSERT INTO agent_session(id,tenant_id,session_type,source_entity_type,source_entity_id,agent_id)
      VALUES (${session},${tenant},'chat','chat_thread',${randomUUID()},${agent})`.execute(trx)
    // Only the trace identifies test traffic. This leaves an untagged child
    // with the same run to exercise the inheritance branch independently.
    await sql`INSERT INTO agent_session_run(id,tenant_id,session_id,tool_scope_snapshot_json)
      VALUES (${testTrace},${tenant},${session},'{"origin":"lane_test"}')`.execute(trx)
    await sql`INSERT INTO ai_budget_policy_version(scope,tenant_id,budget_key,currency,limit_micros,
      warning_threshold_bps,period_kind,mode,effective_from,effective_until,source_revision,created_by)
      SELECT 'tenant',${tenant}::uuid,key,'USD',1000000,8000,'day','enforce',
        now() - interval '1 day',now() + interval '1 day','test','test:provider-failover'
      FROM (VALUES ('ai-cost-total'), ('ai-cost-test')) AS keys(key)`.execute(trx)
    await sql`SET LOCAL ROLE sara_app`.execute(trx)
    const ledger = new KyselyProviderAttemptLedger(trx)
    async function reserve(logicalRequestId: string, runId: string, traceId: string, parentAttemptId?: string) {
      const id = randomUUID(), at = new Date(), provider = parentAttemptId ? 'deepseek' : 'tokenplan'
      await ledger.start({ tenantId: tenant, attemptId: id, idempotencyKey: id, actorKind: 'service',
        servicePrincipal: 'provider-failover-test', logicalRequestId, runId, traceId, parentAttemptId,
        retryNumber: parentAttemptId ? 1 : 0, workload: 'chat.primary', runtimeKey: 'canonical_agent.chat',
        lane: 'chat', provider, resolvedProvider: provider, requestedModel: 'test', resolvedModel: 'test',
        protocol: 'openai_chat_completions', endpointFingerprint: 'a'.repeat(64), streamRequested: false, startedAt: at })
      const { rows } = await sql<{ budget_key: string }>`SELECT budget_key FROM app_reserve_ai_budget_v2(
        ${tenant}::uuid, ${id}::uuid, ${id}, 'usage_total', 'token', 1::bigint, true, ${at}::timestamptz)
        WHERE budget_key IN ('ai-cost-total','ai-cost-test') AND currency = 'USD'`.execute(trx)
      return { id, pots: rows.map(row => row.budget_key) }
    }
    const test = await reserve(request, run, testTrace)
    expect(test.pots).toEqual(['ai-cost-test'])
    expect((await reserve(request, otherRun, randomUUID(), test.id)).pots).toEqual(['ai-cost-test'])
    expect((await reserve(randomUUID(), run, randomUUID(), test.id)).pots).toEqual(['ai-cost-test'])
    const owner = await reserve(randomUUID(), otherRun, randomUUID(), test.id)
    expect(owner.pots).toEqual(['ai-cost-total'])
    expect((await reserve(randomUUID(), randomUUID(), testTrace, owner.id)).pots).toEqual(['ai-cost-test'])
    await sql`SAVEPOINT foreign_reservation`.execute(trx)
    await expect(sql`SELECT * FROM app_reserve_ai_budget_v2(${randomUUID()}::uuid, ${test.id}::uuid,
      'foreign', 'usage_total', 'token', 1::bigint, true, now())`.execute(trx)).rejects.toMatchObject({ code: '42501' })
    await sql`ROLLBACK TO SAVEPOINT foreign_reservation`.execute(trx)
  })
})

it.each(['first', 'remembered', 'legacy', 'cooldown', 'working'])('counts Token Plan usage and last answer: %s', async mode => {
  const tenantId = randomUUID(), primary = randomUUID(), runId = randomUUID()
  const working = mode === 'working', remembered = mode === 'remembered', cooldown = mode === 'cooldown'
  const primaryModel = 'deepseek-v4.1-flash-1214'
  await db.transaction().execute(async trx => {
    await ensureTenant(trx, tenantId)
    await sql`SELECT set_config('app.tenant_id', ${tenantId}, true)`.execute(trx)
    await sql`SET LOCAL ROLE sara_app`.execute(trx)
    const ledger = new KyselyProviderAttemptLedger(trx)
    const start = { tenantId, actorKind: 'service' as const, servicePrincipal: 'provider-failover-test',
      workload: 'canonical_agent.chat', runtimeKey: 'canonical_agent.chat', lane: 'chat',
      endpointFingerprint: 'a'.repeat(64), streamRequested: false }
    const earlier = new Date(Date.now() - (remembered ? 25 * 3600000 : 1000))
    const primaryRun = remembered ? randomUUID() : runId
    await ledger.start({ ...start, attemptId: primary, idempotencyKey: primary, runId: primaryRun,
      logicalRequestId: primaryRun, retryNumber: 0, provider: 'tokenplan', resolvedProvider: 'tokenplan',
      requestedModel: primaryModel, resolvedModel: primaryModel, protocol: 'openai_chat_completions', startedAt: earlier })
    await ledger.finish({ tenantId, attemptId: primary, terminalStatus: working ? 'succeeded' : 'failed',
      httpStatus: working ? 200 : cooldown ? null : 402, endedAt: earlier, latencyMs: 0,
      errorCode: working ? null : cooldown ? ROUTE_BYPASSED_429_COOLDOWN : 'PROVIDER_HTTP_ERROR' })
    if (!working) {
      const id = randomUUID(), now = new Date()
      await ledger.start({ ...start, attemptId: id, idempotencyKey: id, runId, logicalRequestId: runId,
        retryNumber: 1, parentAttemptId: primary, provider: 'deepseek', resolvedProvider: 'deepseek',
        requestedModel: 'deepseek-flash', resolvedModel: 'deepseek-flash', protocol: 'deepseek_chat_completions', startedAt: now })
      await ledger.finish({ tenantId, attemptId: id, terminalStatus: 'succeeded', httpStatus: 200, endedAt: now, latencyMs: 0 })
    }
    const connection = vi.spyOn(database, 'getDatabase').mockReturnValue(trx)
    try {
      const view = await buildAIWorkloadSettingsProjection({ tenantId, userId: randomUUID(), lastCalls: true,
        resolver: { resolve: async () => testResolvedProfile({ tenant_id: tenantId }) } })
      const usage = view.unlisted_usage_24h?.find(row => row.workload === 'canonical_agent.chat')?.route_usage_24h
      expect(usage).toEqual({ token_plan: remembered ? 0 : 1, direct: 0, other: 0, fallbacks: working ? [] : [
        { from_provider: 'tokenplan', to_provider: 'deepseek', reason: cooldown ? ROUTE_BYPASSED_429_COOLDOWN : 'PROVIDER_HTTP_ERROR', count: 1 },
      ] })
      expect(view.workloads.find(row => row.workload === 'chat.primary')?.last_call)
        .toMatchObject({ fallback_from: working ? null : primaryModel })
    } finally { connection.mockRestore() }
  })
})
