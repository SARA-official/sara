import { randomUUID } from 'node:crypto'

import { sql, type Kysely } from 'kysely'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import type { Database } from '../../../config/database'
import { createTestDb, ensureTenant } from '../../../tests/heartbeat/test-fixtures'
import { ProviderAttemptAccounting } from '../ProviderAttemptAccounting'
import { KyselyAIBudgetReservationAuthority } from './AIBudgetReservationAuthority'
import { AIBudgetReservationService } from './AIBudgetReservationService'

describe('AIBudgetReservationService database authority', () => {
  let db: Kysely<Database>
  const tenantIds: string[] = []

  function providerAttempt(tenantId: string, attemptId: string, model: string, startedAt: Date) {
    return {
      id: attemptId,
      idempotency_key: `ar12-attempt:${attemptId}`,
      tenant_id: tenantId,
      actor_kind: 'service' as const,
      actor_user_id: null,
      service_principal: 'ar12-budget-proof',
      logical_request_id: `ar12-logical:${attemptId}`,
      trace_id: null,
      run_id: null,
      thread_id: null,
      job_id: null,
      message_id: null,
      batch_item_id: null,
      tool_round: null,
      retry_number: 0,
      parent_attempt_id: null,
      workload: 'ar12.budget.proof',
      runtime_key: 'ar12.budget.proof',
      lane: 'test',
      agent_id: null,
      hat_id: null,
      profile_id: null,
      binding_id: null,
      provider: 'openai',
      resolved_provider: 'openai',
      requested_model: model,
      resolved_model: model,
      credential_id: null,
      protocol: 'openai_embeddings',
      endpoint_fingerprint: 'a'.repeat(64),
      stream_requested: false,
      request_max_output_tokens: null,
      started_at: startedAt,
      deadline_at: null,
      created_at: startedAt,
    }
  }

  async function seedAuthority(input: { priced: boolean }) {
    const tenantId = randomUUID()
    const attemptId = randomUUID()
    const policyId = randomUUID()
    const priceId = randomUUID()
    const startedAt = new Date('2026-09-24T12:00:00.000Z')
    tenantIds.push(tenantId)
    await ensureTenant(db, tenantId)
    await db
      .insertInto('ai_provider_attempt')
      .values(
        providerAttempt(
          tenantId,
          attemptId,
          input.priced ? 'ar12-priced' : 'ar12-unpriced',
          startedAt
        )
      )
      .execute()
    await sql`
        INSERT INTO public.ai_budget_policy_version (
          id, scope, tenant_id, budget_key, currency, limit_micros,
          warning_threshold_bps, period_kind, period_timezone, mode,
          effective_from, effective_until, source_revision, created_by
        ) VALUES (
          ${policyId}::UUID, 'tenant', ${tenantId}::UUID, 'ar12-daily', 'USD', 100000,
          8000, 'day', 'UTC', 'observe',
          ${new Date('2026-09-01T00:00:00.000Z')}::TIMESTAMPTZ,
          ${new Date('2026-10-01T00:00:00.000Z')}::TIMESTAMPTZ,
          'ar12-budget-proof', 'test:AIBudgetReservationService'
        )
      `.execute(db)
    if (input.priced) {
      await sql`
          INSERT INTO public.ai_pricing_version (
            id, scope, tenant_id, resolved_provider, credential_alias, exact_model,
            protocol, sku, unit, currency, rate_micros, unit_quantity,
            effective_from, effective_until, source_kind, source_revision, created_by
          ) VALUES (
            ${priceId}::UUID, 'tenant', ${tenantId}::UUID, 'openai', NULL, 'ar12-priced',
            'openai_embeddings', 'input_tokens', 'token', 'USD', 2, 1,
            ${new Date('2026-09-01T00:00:00.000Z')}::TIMESTAMPTZ,
            ${new Date('2026-10-01T00:00:00.000Z')}::TIMESTAMPTZ,
            'manual', 'ar12-budget-proof', 'test:AIBudgetReservationService'
          )
        `.execute(db)
    }
    return { tenantId, attemptId, startedAt }
  }

  beforeAll(() => {
    db = createTestDb()
  })

  afterAll(async () => {
    try {
      for (const tenantId of tenantIds) {
        await db.transaction().execute(async (trx) => {
          await sql`SET LOCAL session_replication_role = replica`.execute(trx)
          await trx
            .deleteFrom('ai_budget_reservation_event')
            .where('tenant_id', '=', tenantId)
            .execute()
          await trx.deleteFrom('ai_budget_reservation').where('tenant_id', '=', tenantId).execute()
          await trx.deleteFrom('ai_usage_cost_event').where('tenant_id', '=', tenantId).execute()
          await trx
            .deleteFrom('ai_provider_attempt_outcome')
            .where('tenant_id', '=', tenantId)
            .execute()
          await trx.deleteFrom('ai_provider_attempt').where('tenant_id', '=', tenantId).execute()
          await sql`DELETE FROM public.ai_pricing_version WHERE tenant_id = ${tenantId}::UUID`.execute(
            trx
          )
          await sql`DELETE FROM public.ai_budget_policy_version WHERE tenant_id = ${tenantId}::UUID`.execute(
            trx
          )
          await trx.deleteFrom('tenant').where('id', '=', tenantId).execute()
        })
      }
    } finally {
      await db.destroy()
    }
  })

  it('settles a duplicate provider receipt once in the durable ledger', async () => {
    const fixture = await seedAuthority({ priced: true })

    await db.transaction().execute(async (trx) => {
      await sql`SELECT set_config('app.tenant_id', ${fixture.tenantId}, true)`.execute(trx)
      const service = new AIBudgetReservationService(trx)
      await service.reserve({
        tenantId: fixture.tenantId,
        attemptId: fixture.attemptId,
        idempotencyKey: `${fixture.attemptId}.budget.reserve`,
        estimate: { sku: 'input_tokens', unit: 'token', quantity: 5n, complete: true },
        reservedAt: fixture.startedAt,
      })
      const terminal = {
        tenantId: fixture.tenantId,
        attemptId: fixture.attemptId,
        usage: { inputTokens: 5 },
        usageQuality: 'provider_reported' as const,
      }
      const first = await service.settleActual(terminal)
      const duplicate = await service.settleActual(terminal)

      expect(first).toEqual([
        expect.objectContaining({ duplicate: false, lifecycleState: 'settle' }),
      ])
      expect(duplicate).toEqual([
        expect.objectContaining({ duplicate: true, lifecycleState: 'settle' }),
      ])
    })

    const [costCount, settlementCount, current] = await Promise.all([
      db
        .selectFrom('ai_usage_cost_event')
        .select(({ fn }) => fn.countAll<string>().as('count'))
        .where('tenant_id', '=', fixture.tenantId)
        .where('attempt_id', '=', fixture.attemptId)
        .executeTakeFirstOrThrow(),
      db
        .selectFrom('ai_budget_reservation_event')
        .select(({ fn }) => fn.countAll<string>().as('count'))
        .where('tenant_id', '=', fixture.tenantId)
        .where('attempt_id', '=', fixture.attemptId)
        .where('lifecycle_state', '=', 'settle')
        .executeTakeFirstOrThrow(),
      db
        .selectFrom('ai_budget_reservation_current_v1')
        .select([
          'lifecycle_state',
          'actual_amount_micros',
          'liability_amount_micros',
          'liability_quality',
        ])
        .where('tenant_id', '=', fixture.tenantId)
        .where('attempt_id', '=', fixture.attemptId)
        .executeTakeFirstOrThrow(),
    ])
    expect(Number(costCount.count)).toBe(1)
    expect(Number(settlementCount.count)).toBe(1)
    expect(current).toEqual({
      lifecycle_state: 'settle',
      actual_amount_micros: '10',
      liability_amount_micros: '10',
      liability_quality: 'known',
    })
  })

  it('keeps an unresolved provider attempt as unknown liability instead of zero cost', async () => {
    const fixture = await seedAuthority({ priced: false })
    const downstreamAttemptId = randomUUID()
    await db
      .insertInto('ai_provider_attempt')
      .values(
        providerAttempt(fixture.tenantId, downstreamAttemptId, 'ar12-unpriced', fixture.startedAt)
      )
      .execute()

    await db.transaction().execute(async (trx) => {
      await sql`SELECT set_config('app.tenant_id', ${fixture.tenantId}, true)`.execute(trx)
      const authority = new KyselyAIBudgetReservationAuthority(trx)
      const reserved = await authority.reserve({
        tenantId: fixture.tenantId,
        attemptId: fixture.attemptId,
        idempotencyKey: `${fixture.attemptId}.budget.reserve`,
        estimate: { sku: 'input_tokens', unit: 'token', quantity: 5n, complete: true },
        reservedAt: fixture.startedAt,
      })
      expect(reserved).toEqual([
        expect.objectContaining({
          estimateAmountMicros: null,
          estimateQuality: 'unknown',
          currentUnknownLiabilityCount: 1,
        }),
      ])
      await authority.transition({
        tenantId: fixture.tenantId,
        attemptId: fixture.attemptId,
        currency: 'USD',
        lifecycleState: 'unknown-liability',
        actualAmountMicros: null,
        costEventCount: 0,
        reasonCode: 'provider_delivery_unknown',
        observedAt: new Date('2026-09-24T12:01:00.000Z'),
        idempotencyKey: `${fixture.attemptId}.budget.unknown.provider_delivery_unknown`,
      })

      // A later reservation is the canonical downstream liability aggregation. The unresolved
      // predecessor contributes another unknown, never a synthetic zero-cost known liability.
      const downstream = await authority.reserve({
        tenantId: fixture.tenantId,
        attemptId: downstreamAttemptId,
        idempotencyKey: `${downstreamAttemptId}.budget.reserve`,
        estimate: { sku: 'input_tokens', unit: 'token', quantity: 3n, complete: true },
        reservedAt: fixture.startedAt,
      })
      expect(downstream).toEqual([
        expect.objectContaining({
          currentKnownLiabilityMicros: 0n,
          currentUnknownLiabilityCount: 2,
          decisionQuality: 'unknown',
        }),
      ])
    })

    const [current, outcomeCount] = await Promise.all([
      db
        .selectFrom('ai_budget_reservation_current_v1')
        .select(['lifecycle_state', 'liability_amount_micros', 'liability_quality'])
        .where('tenant_id', '=', fixture.tenantId)
        .where('attempt_id', '=', fixture.attemptId)
        .executeTakeFirstOrThrow(),
      db
        .selectFrom('ai_provider_attempt_outcome')
        .select(({ fn }) => fn.countAll<string>().as('count'))
        .where('tenant_id', '=', fixture.tenantId)
        .where('attempt_id', '=', fixture.attemptId)
        .executeTakeFirstOrThrow(),
    ])
    expect(Number(outcomeCount.count)).toBe(0)
    expect(current).toEqual({
      lifecycle_state: 'unknown-liability',
      liability_amount_micros: null,
      liability_quality: 'unknown',
    })
  })

  it('surfaces a missing-policy coverage denial after the no-delivery proof is accepted', async () => {
    const tenantId = randomUUID()
    const attemptId = randomUUID()
    tenantIds.push(tenantId)
    await ensureTenant(db, tenantId)

    const providerCallback = vi.fn(async () => ({ value: 'must-not-send' }))
    let observedError: unknown
    await db.transaction().execute(async (trx) => {
      await sql`SELECT set_config('app.tenant_id', ${tenantId}, true)`.execute(trx)
      const accounting = new ProviderAttemptAccounting(trx, {
        newAttemptId: () => attemptId,
        budgetRequired: () => true,
        runtimeIdentity: () => ({
          runtimeEnvironment: 'demo',
          processName: 'sara-core-worker-demo',
        }),
      })

      try {
        await accounting.execute({
          tenantId,
          servicePrincipal: 'ai-budget-coverage-integration-test',
          logicalRequestId: `coverage:${attemptId}`,
          idempotencyKey: `coverage:${attemptId}`,
          workload: 'ai-budget-coverage-test',
          runtimeKey: 'ai-budget-coverage-test',
          lane: 'test',
          provider: 'openai',
          model: 'no-active-policy',
          protocol: 'openai_chat_completions',
          endpoint: 'https://provider.invalid/v1/chat/completions',
          timeoutMs: 1000,
          reservationEstimate: {
            sku: 'input_tokens',
            unit: 'token',
            quantity: 1n,
            complete: true,
          },
          execute: providerCallback,
        })
      } catch (error) {
        observedError = error
      }
    })

    expect(observedError).toMatchObject({ code: 'AI_PROVIDER_BUDGET_COVERAGE_REQUIRED' })
    expect(providerCallback).not.toHaveBeenCalled()

    const persisted = await db.transaction().execute(async (trx) => {
      await sql`SELECT set_config('app.tenant_id', ${tenantId}, true)`.execute(trx)
      const outcome = await trx
        .selectFrom('ai_provider_attempt_outcome')
        .select(['terminal_status', 'error_class', 'error_code'])
        .where('tenant_id', '=', tenantId)
        .where('attempt_id', '=', attemptId)
        .executeTakeFirstOrThrow()
      const reservations = await trx
        .selectFrom('ai_budget_reservation')
        .select(({ fn }) => fn.countAll<string>().as('count'))
        .where('tenant_id', '=', tenantId)
        .where('attempt_id', '=', attemptId)
        .executeTakeFirstOrThrow()
      const events = await trx
        .selectFrom('ai_budget_reservation_event')
        .select(({ fn }) => fn.countAll<string>().as('count'))
        .where('tenant_id', '=', tenantId)
        .where('attempt_id', '=', attemptId)
        .executeTakeFirstOrThrow()
      return { outcome, reservations: Number(reservations.count), events: Number(events.count) }
    })

    expect(persisted.outcome).toEqual({
      terminal_status: 'failed',
      error_class: 'ProviderBudgetCoverageError',
      error_code: 'PROVIDER_TRANSPORT_NOT_STARTED',
    })
    expect(persisted.reservations).toBe(0)
    expect(persisted.events).toBe(0)
  })
})
