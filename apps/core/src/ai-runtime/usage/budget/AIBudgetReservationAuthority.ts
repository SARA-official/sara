import { sql, type Kysely } from 'kysely'
import type { Database } from '../../../config/database'
import { ConcurrentWrites } from '../ConcurrentWrites'
import type {
  AIBudgetAttemptCostContext,
  AIBudgetReservationAuthority,
  AIBudgetReservationDecisionRow,
  AIBudgetTransitionRow,
} from './types'

function databaseBigInt(value: string | number | bigint, field: string): bigint {
  try {
    return BigInt(value)
  } catch {
    throw new Error(`${field} is not a database integer`)
  }
}

function databaseCount(value: string | number | bigint, field: string): number {
  const count = Number(value)
  if (!Number.isSafeInteger(count) || count < 0) {
    throw new Error(`${field} exceeded the safe integer range`)
  }
  return count
}

interface RawReservationDecisionRow {
  reservation_id: string
  policy_version_id: string
  budget_key: string
  currency: string
  policy_mode: 'observe' | 'warn' | 'enforce'
  period_start: Date
  period_end: Date
  estimate_amount_micros: string | null
  estimate_quality: 'known' | 'partial' | 'unknown'
  limit_micros: string
  current_known_liability_micros: string
  current_unknown_liability_count: string
  utilization_bps: string
  warning: boolean
  would_block: boolean
  decision_quality: 'complete' | 'partial' | 'unknown'
  duplicate: boolean
}

interface RawTransitionRow {
  reservation_id: string
  policy_version_id: string
  currency: string
  lifecycle_state: 'settle' | 'release' | 'unknown-liability'
  liability_amount_micros: string | null
  liability_quality: 'known' | 'partial' | 'unknown'
  duplicate: boolean
}

function reservationDecision(row: RawReservationDecisionRow): AIBudgetReservationDecisionRow {
  return {
    reservationId: row.reservation_id,
    policyVersionId: row.policy_version_id,
    budgetKey: row.budget_key,
    currency: row.currency,
    policyMode: row.policy_mode,
    periodStart: row.period_start,
    periodEnd: row.period_end,
    estimateAmountMicros:
      row.estimate_amount_micros === null
        ? null
        : databaseBigInt(row.estimate_amount_micros, 'estimate_amount_micros'),
    estimateQuality: row.estimate_quality,
    limitMicros: databaseBigInt(row.limit_micros, 'limit_micros'),
    currentKnownLiabilityMicros: databaseBigInt(
      row.current_known_liability_micros,
      'current_known_liability_micros'
    ),
    currentUnknownLiabilityCount: databaseCount(
      row.current_unknown_liability_count,
      'current_unknown_liability_count'
    ),
    utilizationBps: databaseBigInt(row.utilization_bps, 'utilization_bps'),
    warning: row.warning,
    wouldBlock: row.would_block,
    decisionQuality: row.decision_quality,
    duplicate: row.duplicate,
  }
}

function transitionResult(row: RawTransitionRow): AIBudgetTransitionRow {
  return {
    reservationId: row.reservation_id,
    policyVersionId: row.policy_version_id,
    currency: row.currency,
    lifecycleState: row.lifecycle_state,
    liabilityAmountMicros:
      row.liability_amount_micros === null
        ? null
        : databaseBigInt(row.liability_amount_micros, 'liability_amount_micros'),
    liabilityQuality: row.liability_quality,
    duplicate: row.duplicate,
  }
}

type ReserveInput = Parameters<AIBudgetReservationAuthority['reserve']>[0]
type TransitionInput = Parameters<AIBudgetReservationAuthority['transition']>[0]

function byPosition<T extends { position: string | number }, O>(count: number, rows: readonly T[], map: (row: T) => O): O[][] {
  const results = Array.from({ length: count }, (): O[] => [])
  for (const row of rows) results[Number(row.position) - 1]!.push(map(row))
  return results
}

export class KyselyAIBudgetReservationAuthority implements AIBudgetReservationAuthority {
  private readonly reservations: ConcurrentWrites<ReserveInput, AIBudgetReservationDecisionRow[]>
  private readonly transitions: ConcurrentWrites<TransitionInput, AIBudgetTransitionRow[]>

  constructor(private readonly db: Kysely<Database>) {
    this.reservations = ConcurrentWrites.of(db, 'budget_reserve', inputs => this.reserveEach(inputs))
    this.transitions = ConcurrentWrites.of(db, 'budget_transition', inputs => this.transitionEach(inputs))
  }

  async reserve(input: ReserveInput): Promise<AIBudgetReservationDecisionRow[]> {
    const inputBound = input.estimate.inputQuantity
    const outputBound = input.estimate.outputQuantity
    if (inputBound === undefined || outputBound === undefined) return this.reservations.run(input)
    const result = await sql<RawReservationDecisionRow>`
      SELECT * FROM public.app_reserve_ai_budget_text_v3(
        ${input.tenantId}::UUID, ${input.attemptId}::UUID, ${input.idempotencyKey}::TEXT,
        ${inputBound.toString()}::BIGINT, ${outputBound.toString()}::BIGINT,
        ${input.estimate.complete}::BOOLEAN, ${input.reservedAt}::TIMESTAMPTZ
      )
    `.execute(this.db)
    return result.rows.map(reservationDecision)
  }

  /** The database function decides each call in order. A later call sees what the earlier ones reserved. */
  private async reserveEach(inputs: ReserveInput[]): Promise<AIBudgetReservationDecisionRow[][]> {
    const { rows } = await sql<RawReservationDecisionRow & { position: string }>`
      SELECT request.position, decision.*
      FROM unnest(
        ${inputs.map(input => input.tenantId)}::UUID[],
        ${inputs.map(input => input.attemptId)}::UUID[],
        ${inputs.map(input => input.idempotencyKey)}::TEXT[],
        ${inputs.map(input => input.estimate.sku)}::TEXT[],
        ${inputs.map(input => input.estimate.unit)}::TEXT[],
        ${inputs.map(input => input.estimate.quantity?.toString() ?? null)}::BIGINT[],
        ${inputs.map(input => input.estimate.complete)}::BOOLEAN[],
        ${inputs.map(input => input.reservedAt)}::TIMESTAMPTZ[]
      ) WITH ORDINALITY AS request(tenant_id, attempt_id, idempotency_key, sku, unit, quantity, complete, reserved_at, position)
      CROSS JOIN LATERAL public.app_reserve_ai_budget_v2(
        request.tenant_id, request.attempt_id, request.idempotency_key, request.sku, request.unit,
        request.quantity, request.complete, request.reserved_at
      ) AS decision
    `.execute(this.db)
    return byPosition(inputs.length, rows, reservationDecision)
  }

  transition(input: TransitionInput): Promise<AIBudgetTransitionRow[]> {
    return this.transitions.run(input)
  }

  private async transitionEach(inputs: TransitionInput[]): Promise<AIBudgetTransitionRow[][]> {
    const { rows } = await sql<RawTransitionRow & { position: string }>`
      SELECT request.position, result.*
      FROM unnest(
        ${inputs.map(input => input.tenantId)}::UUID[],
        ${inputs.map(input => input.attemptId)}::UUID[],
        ${inputs.map(input => input.currency)}::TEXT[],
        ${inputs.map(input => input.lifecycleState)}::TEXT[],
        ${inputs.map(input => input.actualAmountMicros?.toString() ?? null)}::BIGINT[],
        ${inputs.map(input => input.costEventCount)}::INTEGER[],
        ${inputs.map(input => input.reasonCode)}::TEXT[],
        ${inputs.map(input => input.observedAt)}::TIMESTAMPTZ[],
        ${inputs.map(input => input.idempotencyKey)}::TEXT[]
      ) WITH ORDINALITY AS request(tenant_id, attempt_id, currency, state, amount, events, reason, observed_at, idempotency_key, position)
      CROSS JOIN LATERAL public.app_transition_ai_budget_reservations_observe(
        request.tenant_id, request.attempt_id, request.currency, request.state, request.amount,
        request.events, request.reason, request.observed_at, request.idempotency_key
      ) AS result
    `.execute(this.db)
    return byPosition(inputs.length, rows, transitionResult)
  }

  async settleRequestBound(input: {
    tenantId: string
    attemptId: string
    currency: string | null
    observedAt: Date
  }): Promise<AIBudgetTransitionRow[]> {
    const result = await sql<RawTransitionRow>`
      SELECT * FROM public.app_settle_ai_budget_request_bound_observe(
        ${input.tenantId}::UUID, ${input.attemptId}::UUID,
        ${input.currency}::TEXT, ${input.observedAt}::TIMESTAMPTZ
      )
    `.execute(this.db)
    return result.rows.map(row => ({
      reservationId: row.reservation_id, policyVersionId: row.policy_version_id,
      currency: row.currency, lifecycleState: row.lifecycle_state,
      liabilityAmountMicros: row.liability_amount_micros === null ? null
        : databaseBigInt(row.liability_amount_micros, 'liability_amount_micros'),
      liabilityQuality: row.liability_quality, duplicate: row.duplicate,
    }))
  }

  async releaseNotDelivered(
    input: Parameters<AIBudgetReservationAuthority['releaseNotDelivered']>[0]
  ): Promise<AIBudgetTransitionRow[]> {
    // Provider-failure proofs (429/5xx or timeout, no usage) have their own narrow database
    // authority; the pre-transport proofs keep the original one unchanged.
    const providerFailureProof =
      input.proofCode === 'provider_error_no_usage' ||
      input.proofCode === 'provider_timeout_no_response' ||
      input.proofCode === 'provider_capacity_rejection_no_usage'
    const result = providerFailureProof
      ? await sql<RawTransitionRow>`
      SELECT *
      FROM public.app_release_ai_budget_provider_failure_observe(
        ${input.tenantId}::UUID,
        ${input.attemptId}::UUID,
        ${input.proofCode}::TEXT,
        ${input.observedAt}::TIMESTAMPTZ,
        ${input.idempotencyKey}::TEXT
      )
    `.execute(this.db)
      : await sql<RawTransitionRow>`
      SELECT *
      FROM public.app_release_ai_budget_not_delivered_observe(
        ${input.tenantId}::UUID,
        ${input.attemptId}::UUID,
        ${input.proofCode}::TEXT,
        ${input.observedAt}::TIMESTAMPTZ,
        ${input.idempotencyKey}::TEXT
      )
    `.execute(this.db)

    return result.rows.map((row) => ({
      reservationId: row.reservation_id,
      policyVersionId: row.policy_version_id,
      currency: row.currency,
      lifecycleState: row.lifecycle_state,
      liabilityAmountMicros:
        row.liability_amount_micros === null
          ? null
          : databaseBigInt(row.liability_amount_micros, 'liability_amount_micros'),
      liabilityQuality: row.liability_quality,
      duplicate: row.duplicate,
    }))
  }

  async expireStale(
    input: Parameters<AIBudgetReservationAuthority['expireStale']>[0]
  ): Promise<number> {
    const result = await sql<{ expired_count: number | string }>`
      SELECT public.app_expire_ai_budget_reservations_observe(
        ${input.tenantId}::UUID,
        ${input.reservedBefore}::TIMESTAMPTZ,
        ${input.observedAt}::TIMESTAMPTZ,
        ${input.idempotencyKey}::TEXT,
        ${input.limit}::INTEGER
      ) AS expired_count
    `.execute(this.db)
    const row = result.rows[0]
    if (!row) throw new Error('Budget expiry authority returned no result')
    return databaseCount(row.expired_count, 'expired_count')
  }

  async loadAttemptCostContext(input: {
    tenantId: string
    attemptId: string
  }): Promise<AIBudgetAttemptCostContext> {
    const row = await this.db
      .selectFrom('ai_provider_attempt')
      .select([
        'tenant_id',
        'id as attempt_id',
        'resolved_provider',
        'credential_id',
        'resolved_model',
        'protocol',
        'lane',
        'started_at',
      ])
      .where('tenant_id', '=', input.tenantId)
      .where('id', '=', input.attemptId)
      .executeTakeFirstOrThrow()

    return {
      tenantId: row.tenant_id,
      attemptId: row.attempt_id,
      resolvedProvider: row.resolved_provider,
      credentialAlias: row.credential_id,
      exactModel: row.resolved_model,
      protocol: row.protocol,
      lane: row.lane,
      startedAt: row.started_at,
    }
  }

  async listCostCurrencies(input: {
    tenantId: string
    attemptId: string
    context: AIBudgetAttemptCostContext
  }): Promise<string[]> {
    const result = await sql<{ currency: string }>`
      SELECT DISTINCT currency
      FROM (
        SELECT reservation.currency
        FROM public.ai_budget_reservation AS reservation
        WHERE reservation.tenant_id = ${input.tenantId}::UUID
          AND reservation.attempt_id = ${input.attemptId}::UUID
        UNION
        SELECT price.currency
        FROM public.ai_pricing_version AS price
        WHERE price.resolved_provider = ${input.context.resolvedProvider}
          AND price.exact_model = ${input.context.exactModel}
          AND price.protocol = ${input.context.protocol}
          AND price.effective_from <= ${input.context.startedAt}
          AND ${input.context.startedAt} < price.effective_until
          AND (
            price.scope = 'platform'
            OR (price.scope = 'tenant' AND price.tenant_id = ${input.tenantId}::UUID)
          )
      ) AS currencies
      ORDER BY currency
    `.execute(this.db)
    return result.rows.map((row) => row.currency)
  }
}
