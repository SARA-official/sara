import { inactiveBudgetAttemptRunPredicate } from '../../../db/repositories/agentSession'
import { sql, type Kysely } from 'kysely'
import type { Database } from '../../../config/database'
import { AIUsagePricingService } from '../pricing/AIUsagePricingService'
import type {
  AIUsageCostEvent,
  AppendAIUsageCostEventResult,
  RecordEstimatedAIUsageCostInput,
} from '../pricing/types'
import { KyselyProviderAttemptLedger, providerInputExcludesCache, type NormalizedProviderUsage } from '../providerAttempt'
import type { AIProviderAttemptOutcomeTable } from '../../../config/database'
import { createAIBudgetProviderNotDeliveredProof } from './types'
import { KyselyAIBudgetReservationAuthority } from './AIBudgetReservationAuthority'
import type {
  AIBudgetAttemptCostContext,
  AIBudgetReservationAuthority,
  AIBudgetReservationBoundary,
  AIBudgetReservationDecision,
  AIBudgetReservationDecisionObserver,
  AIBudgetTransitionRow,
} from './types'

/** Only actionable terminal evidence or a stale unresolved attempt enters the bounded sweep.
 * Aliases belong to the canonical reservation/attempt/outcome join used below and by maintenance.
 */
export function aiBudgetRecoveryCandidate(input: { reservedBefore: Date; observedAt: Date }) {
  return sql<boolean>`
    b.lifecycle_state NOT IN ('settle', 'release') AND (
      (o.attempt_id IS NOT NULL AND (
        o.error_code IN ('PROVIDER_TRANSPORT_NOT_STARTED', 'PROVIDER_CANCELLED_BEFORE_TRANSPORT',
          'PROVIDER_CAPACITY_REJECTED_NO_USAGE')
        OR (o.http_status = 400 AND o.error_code = 'PROVIDER_HTTP_ERROR'
          AND o.provider_error_message LIKE '%maximum context length is%')
        OR (b.lifecycle_state = 'unknown-liability' AND o.usage_quality = 'unknown'
          AND b.estimate_quantity IS NOT NULL AND b.estimate_price_version_id IS NOT NULL)
        OR (o.usage_quality <> 'unknown' AND o.input_tokens IS NOT NULL AND o.output_tokens IS NOT NULL
          AND NOT EXISTS (SELECT 1 FROM public.ai_usage_cost_event AS missing_price
            WHERE missing_price.tenant_id=b.tenant_id AND missing_price.attempt_id=b.attempt_id
              AND missing_price.event_type='unknown' AND missing_price.sku <> 'usage_total'))
        OR EXISTS (SELECT 1 FROM public.ai_usage_cost_event AS cost
          WHERE cost.tenant_id=b.tenant_id AND cost.attempt_id=b.attempt_id
            AND cost.amount_micros IS NOT NULL AND cost.source_ref=b.attempt_id::text
            AND cost.idempotency_key LIKE b.attempt_id::text || '.actual.' || b.currency || '.%')
        OR EXISTS (SELECT 1 FROM public.ai_usage_reconciliation_current_v1 AS reconciliation
          WHERE reconciliation.tenant_id=b.tenant_id AND reconciliation.attempt_id=b.attempt_id
            AND reconciliation.reconciliation_state='exact' AND reconciliation.sku='usage_total'
            AND reconciliation.amount_micros IS NOT NULL AND reconciliation.currency=b.currency)
      ))
      OR (o.attempt_id IS NULL AND b.lifecycle_state IN ('reserve', 'unknown-liability')
        AND (
          (a.deadline_at IS NOT NULL AND a.deadline_at < ${input.observedAt}::timestamptz)
          OR (a.deadline_at IS NULL AND b.reserved_at < ${input.reservedBefore}::timestamptz)
        )
        AND ${inactiveBudgetAttemptRunPredicate(input.observedAt)})
    )`
}

/** Recheck only the concrete attempt batch discovered by the bounded event scan. */
export function aiBudgetRecoveryAttemptQuery(input: {
  tenantId: string
  attemptIds: readonly string[]
  reservedBefore: Date
  observedAt: Date
}) {
  return sql<{ attempt_id: string; attempt_started_at: Date; attempt_deadline_at: Date | null; outcome: AIProviderAttemptOutcomeTable | null }>`
    WITH selected_reservations AS MATERIALIZED (
      SELECT r.* FROM public.ai_budget_reservation r
      WHERE r.tenant_id=${input.tenantId}::uuid AND r.attempt_id=ANY(${input.attemptIds}::uuid[])
    ), b AS MATERIALIZED (
      SELECT r.*, latest.lifecycle_state
      FROM selected_reservations r
      CROSS JOIN LATERAL (
        SELECT e.lifecycle_state FROM public.ai_budget_reservation_event e
        WHERE e.tenant_id=r.tenant_id AND e.reservation_id=r.id
        ORDER BY e.event_sequence DESC LIMIT 1
      ) latest
    )
    SELECT DISTINCT ON (a.id) a.id AS attempt_id, a.started_at AS attempt_started_at,
      a.deadline_at AS attempt_deadline_at, row_to_json(o) AS outcome
    FROM b
    JOIN public.ai_provider_attempt a ON a.tenant_id=b.tenant_id AND a.id=b.attempt_id
    LEFT JOIN public.ai_provider_attempt_outcome o ON o.tenant_id=a.tenant_id AND o.attempt_id=a.id
    WHERE ${aiBudgetRecoveryCandidate(input)}
    ORDER BY a.id
  `
}

interface AIUsageCostRecorder {
  recordEstimatedCost(input: RecordEstimatedAIUsageCostInput): Promise<AppendAIUsageCostEventResult>
}

interface UsageComponent {
  sku: string
  unit: string
  quantity: number
}

interface ActualUsagePricingContext {
  components: UsageComponent[]
  promptTokenCount: number | null
}

function hasPricableUsageComponents(
  components: UsageComponent[] | null,
  usageQuality: Parameters<AIBudgetReservationBoundary['settleActual']>[0]['usageQuality']
): components is UsageComponent[] {
  if (components === null) return false
  if (usageQuality !== 'unknown') return true
  // Request-observed embedding item count is independent evidence. It may
  // price an item-based SKU while provider token coverage remains unknown.
  return (
    components.length > 0 &&
    components.every(
      (component) =>
        (component.sku === 'item_count' && component.unit === 'item') ||
        (component.sku === 'request_count' && component.unit === 'request')
    )
  )
}

function usageQuantity(value: number | undefined): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null
}

function safeUsageSum(values: readonly number[]): number | null {
  const total = values.reduce((sum, value) => sum + value, 0)
  return Number.isSafeInteger(total) && total >= 0 ? total : null
}

function actualUsageComponents(
  context: AIBudgetAttemptCostContext,
  usage: NormalizedProviderUsage
): ActualUsagePricingContext | null {
  if (context.protocol.toLowerCase().includes('control_plane')) {
    const requestCount = usageQuantity(usage.otherUnits?.request_count)
    return requestCount === null
      ? null
      : {
          components: [{ sku: 'request_count', unit: 'request', quantity: requestCount }],
          promptTokenCount: null,
        }
  }

  if (context.protocol.toLowerCase().includes('embedding')) {
    const inputTokens = usageQuantity(usage.inputTokens)
    if (inputTokens !== null) {
      return {
        components: [{ sku: 'input_tokens', unit: 'token', quantity: inputTokens }],
        promptTokenCount: inputTokens,
      }
    }
    const itemCount = usageQuantity(usage.otherUnits?.item_count)
    return itemCount === null
      ? null
      : {
          components: [{ sku: 'item_count', unit: 'item', quantity: itemCount }],
          promptTokenCount: null,
        }
  }

  let inputTokens = usageQuantity(usage.inputTokens)
  let outputTokens = usageQuantity(usage.outputTokens)
  if (inputTokens === null || outputTokens === null) return null
  if (
    Object.values(usage.otherUnits ?? {}).some(
      (value) => usageQuantity(value) === null || value > 0
    )
  ) {
    return null
  }

  const cachedInputTokens = usageQuantity(usage.cachedInputTokens)
  const cacheWriteInputTokens = usageQuantity(usage.cacheWriteInputTokens)
  const audioInputTokens = usageQuantity(usage.audioInputTokens)
  const audioOutputTokens = usageQuantity(usage.audioOutputTokens)
  if (
    (usage.cachedInputTokens !== undefined && cachedInputTokens === null) ||
    (usage.cacheWriteInputTokens !== undefined && cacheWriteInputTokens === null) ||
    (usage.audioInputTokens !== undefined && audioInputTokens === null) ||
    (usage.audioOutputTokens !== undefined && audioOutputTokens === null)
  ) {
    return null
  }

  const components: UsageComponent[] = []
  const inputAlreadyExcludesCache = providerInputExcludesCache(context.resolvedProvider, context.protocol)
  const promptTokenCount = inputAlreadyExcludesCache
    ? cachedInputTokens === null || cacheWriteInputTokens === null
      ? null
      : safeUsageSum([inputTokens, cachedInputTokens, cacheWriteInputTokens])
    : inputTokens
  if ((cachedInputTokens ?? 0) > 0) {
    if (!inputAlreadyExcludesCache) {
      if (cachedInputTokens! > inputTokens) return null
      inputTokens -= cachedInputTokens!
    }
    components.push({
      sku: 'cached_input_tokens',
      unit: 'token',
      quantity: cachedInputTokens!,
    })
  }
  if ((cacheWriteInputTokens ?? 0) > 0) {
    components.push({
      sku: 'cache_write_input_tokens',
      unit: 'token',
      quantity: cacheWriteInputTokens!,
    })
  }
  if ((audioInputTokens ?? 0) > 0) {
    if (audioInputTokens! > inputTokens) return null
    inputTokens -= audioInputTokens!
    components.push({
      sku: 'audio_input_tokens',
      unit: 'token',
      quantity: audioInputTokens!,
    })
  }
  if ((audioOutputTokens ?? 0) > 0) {
    if (audioOutputTokens! > outputTokens) return null
    outputTokens -= audioOutputTokens!
    components.push({
      sku: 'audio_output_tokens',
      unit: 'token',
      quantity: audioOutputTokens!,
    })
  }
  components.unshift({ sku: 'input_tokens', unit: 'token', quantity: inputTokens })
  components.push({ sku: 'output_tokens', unit: 'token', quantity: outputTokens })
  return { components, promptTokenCount }
}

function costKnown(event: AIUsageCostEvent): boolean {
  return event.eventType === 'estimated' && event.amountMicros !== null
}

function reportQuality(
  reservations: AIBudgetReservationDecision['reservations']
): AIBudgetReservationDecision['quality'] {
  if (reservations.length === 0) return 'unconfigured'
  if (reservations.every((row) => row.decisionQuality === 'complete')) return 'complete'
  if (reservations.some((row) => row.currentKnownLiabilityMicros > 0n)) return 'partial'
  return 'unknown'
}

export class ContentFreeAIBudgetDecisionObserver implements AIBudgetReservationDecisionObserver {
  observe(input: Parameters<AIBudgetReservationDecisionObserver['observe']>[0]): void {
    if (
      (input.warningCount === 0 && input.warningCode === null) ||
      input.duplicateCount === input.policyCount
    )
      return
    console.warn('[ai-budget] pre-egress threshold observation', {
      code: input.warningCode,
      configured: input.configured,
      policy_count: input.policyCount,
      warning_count: input.warningCount,
      would_block_count: input.wouldBlockCount,
      quality: input.quality,
      duplicate_count: input.duplicateCount,
      enforcement_active: input.enforcementActive,
    })
  }
}

export class AIBudgetReservationService implements AIBudgetReservationBoundary {
  private readonly authority: AIBudgetReservationAuthority
  private readonly recoveryCursors = new Map<string, string>()
  private readonly pricing: AIUsageCostRecorder
  private readonly now: () => Date
  private readonly fallbackCurrency: string
  private readonly decisionObserver: AIBudgetReservationDecisionObserver

  constructor(
    private readonly db: Kysely<Database>,
    dependencies: {
      authority?: AIBudgetReservationAuthority
      pricing?: AIUsageCostRecorder
      now?: () => Date
      fallbackCurrency?: string
      decisionObserver?: AIBudgetReservationDecisionObserver
    } = {}
  ) {
    this.authority = dependencies.authority ?? new KyselyAIBudgetReservationAuthority(db)
    this.pricing = dependencies.pricing ?? new AIUsagePricingService(db)
    this.now = dependencies.now ?? (() => new Date())
    this.fallbackCurrency = dependencies.fallbackCurrency ?? 'USD'
    this.decisionObserver =
      dependencies.decisionObserver ?? new ContentFreeAIBudgetDecisionObserver()
  }

  async reserve(
    input: Parameters<AIBudgetReservationBoundary['reserve']>[0]
  ): Promise<AIBudgetReservationDecision> {
    const reservations = await this.authority.reserve({
      ...input,
      reservedAt: input.reservedAt ?? this.now(),
    })
    const enforcementActive = reservations.some((row) => row.policyMode === 'enforce')
    const quality = reportQuality(reservations)
    const decision: AIBudgetReservationDecision = {
      configured: reservations.length > 0,
      mode: enforcementActive ? 'enforce' : 'observe/warn',
      enforcementActive,
      wouldBlock: reservations.some((row) => row.wouldBlock),
      quality,
      reservations,
    }
    try {
      await this.decisionObserver.observe({
        configured: decision.configured,
        policyCount: reservations.length,
        warningCount: reservations.filter((row) => row.warning).length,
        wouldBlockCount: reservations.filter((row) => row.wouldBlock).length,
        quality: decision.quality,
        duplicateCount: reservations.filter((row) => row.duplicate).length,
        enforcementActive,
        warningCode:
          reservations.length > 0 && quality !== 'complete' ? 'AI_BUDGET_COST_UNKNOWN' : null,
      })
    } catch {
      // The immutable reservation row remains the authoritative observable
      // snapshot even if a secondary runtime sink is temporarily unavailable.
      console.error('[ai-budget] threshold observation sink unavailable')
    }
    return decision
  }

  async settleActual(
    input: Parameters<AIBudgetReservationBoundary['settleActual']>[0]
  ): Promise<AIBudgetTransitionRow[]> {
    const observedAt = input.observedAt ?? this.now()
    const context = await this.authority.loadAttemptCostContext(input)
    const configuredCurrencies = await this.authority.listCostCurrencies({ ...input, context })
    const currencies =
      configuredCurrencies.length > 0 ? configuredCurrencies : [this.fallbackCurrency]
    const usagePricing = actualUsageComponents(context, input.usage)
    const components = usagePricing?.components ?? null
    const promptTokenCount = usagePricing?.promptTokenCount ?? null
    const transitions: AIBudgetTransitionRow[] = []

    for (const currency of currencies) {
      const events: AIUsageCostEvent[] = []
      const hasPricableUsage = hasPricableUsageComponents(components, input.usageQuality)
      if (!hasPricableUsage) {
        const recorded = await this.pricing.recordEstimatedCost({
          tenantId: input.tenantId,
          attemptId: input.attemptId,
          idempotencyKey: `${input.attemptId}.actual.${currency}.usage_total`,
          resolvedProvider: context.resolvedProvider,
          credentialAlias: context.credentialAlias,
          exactModel: context.exactModel,
          protocol: context.protocol,
          sku: 'usage_total',
          unit: 'unit',
          currency,
          occurredAt: context.startedAt,
          quantity: null,
          sourceRef: input.attemptId,
        })
        events.push(recorded.event)
      } else {
        // Together they need one price read and one insert. Every event is settled before a failure is passed on.
        const recorded = await Promise.allSettled(components.map(component => this.pricing.recordEstimatedCost({
            tenantId: input.tenantId,
            attemptId: input.attemptId,
            idempotencyKey: `${input.attemptId}.actual.${currency}.${component.sku}`,
            resolvedProvider: context.resolvedProvider,
            credentialAlias: context.credentialAlias,
            exactModel: context.exactModel,
            protocol: context.protocol,
            sku: component.sku,
            unit: component.unit,
            currency,
            occurredAt: context.startedAt,
            quantity: component.quantity,
            promptTokens: {
              mode: 'actual',
              count: promptTokenCount,
            },
            sourceRef: input.attemptId,
          })))
        for (const result of recorded) {
          if (result.status === 'rejected') throw result.reason
          events.push(result.value.event)
        }
      }

      const allKnown = events.length > 0 && events.every(costKnown)
      if (allKnown) {
        const total = events.reduce((sum, event) => sum + (event.amountMicros ?? 0n), 0n)
        transitions.push(
          ...(await this.authority.transition({
            tenantId: input.tenantId,
            attemptId: input.attemptId,
            currency,
            lifecycleState: 'settle',
            actualAmountMicros: total,
            costEventCount: events.length,
            reasonCode: 'actual_usage_priced',
            observedAt,
            idempotencyKey: `${input.attemptId}.budget.settle.${currency}`,
          }))
        )
      } else {
        const bounded = await this.authority.settleRequestBound?.({
          tenantId: input.tenantId, attemptId: input.attemptId, currency, observedAt,
        }) ?? []
        if (bounded.length > 0) {
          transitions.push(...bounded)
          continue
        }
        const missingUsage = !hasPricableUsage
        transitions.push(
          ...(await this.authority.transition({
            tenantId: input.tenantId,
            attemptId: input.attemptId,
            currency,
            lifecycleState: 'unknown-liability',
            actualAmountMicros: null,
            costEventCount: 0,
            reasonCode: missingUsage ? 'actual_usage_unknown' : 'actual_price_unknown',
            observedAt,
            idempotencyKey: `${input.attemptId}.budget.unknown.${currency}`,
          }))
        )
      }
    }
    return transitions
  }

  async retainUnknownLiability(
    input: Parameters<AIBudgetReservationBoundary['retainUnknownLiability']>[0]
  ): Promise<AIBudgetTransitionRow[]> {
    if (['provider_delivery_unknown', 'provider_response_unreadable',
      'failed_request_cost_settlement_failed', 'budget_settlement_failed'].includes(input.reasonCode)) {
      const bounded = await this.authority.settleRequestBound?.({
        tenantId: input.tenantId, attemptId: input.attemptId,
        currency: null, observedAt: input.observedAt ?? this.now(),
      }) ?? []
      if (bounded.length > 0) return bounded
    }
    return this.authority.transition({
      tenantId: input.tenantId,
      attemptId: input.attemptId,
      currency: null,
      lifecycleState: 'unknown-liability',
      actualAmountMicros: null,
      costEventCount: 0,
      reasonCode: input.reasonCode,
      observedAt: input.observedAt ?? this.now(),
      idempotencyKey: `${input.attemptId}.budget.unknown.${input.reasonCode}`,
    })
  }

  async releaseNotDelivered(
    input: Parameters<AIBudgetReservationBoundary['releaseNotDelivered']>[0]
  ): Promise<AIBudgetTransitionRow[]> {
    return this.authority.releaseNotDelivered({
      tenantId: input.tenantId,
      attemptId: input.attemptId,
      proofCode: input.proof.code,
      observedAt: input.observedAt ?? this.now(),
      idempotencyKey: `${input.attemptId}.budget.release`,
    })
  }

  async recoverTerminalReservations(input: {
    tenantId: string
    reservedBefore: Date
    observedAt?: Date
    limit?: number
    attemptIds?: readonly string[]
  }): Promise<{ recoveredCount: number; failedCount: number; limitReached: boolean;
    releasedCount: number; settledCount: number; skippedCount: number; orphanedCount: number }> {
    const observedAt = input.observedAt ?? this.now()
    const limit = Math.max(1, Math.min(input.limit ?? 100, 500))
    let attemptIds: string[]
    let hasMoreAttempts = false
    if (input.attemptIds !== undefined) {
      attemptIds = [...new Set(input.attemptIds)]
      if (attemptIds.length > limit) throw new Error('Budget recovery attempt batch exceeds its configured bound')
    } else {
      // Compatibility callers still have a complete keyset path, but page the attempt index
      // before fetching lifecycle/cost evidence. Production receives exact discovery IDs.
      const afterAttemptId = this.recoveryCursors.get(input.tenantId) ?? null
      const after = afterAttemptId === null ? sql`` : sql`AND r.attempt_id > ${afterAttemptId}::uuid`
      const page = await sql<{ attempt_id: string }>`
        SELECT DISTINCT ON (r.attempt_id) r.attempt_id
        FROM public.ai_budget_reservation r
        WHERE r.tenant_id=${input.tenantId}::uuid ${after}
        ORDER BY r.attempt_id LIMIT ${limit + 1}
      `.execute(this.db)
      attemptIds = page.rows.slice(0, limit).map(row => row.attempt_id)
      hasMoreAttempts = page.rows.length > limit
      if (hasMoreAttempts) this.recoveryCursors.set(input.tenantId, attemptIds[attemptIds.length - 1])
      else this.recoveryCursors.delete(input.tenantId)
    }
    const result = await aiBudgetRecoveryAttemptQuery({ ...input, observedAt, attemptIds }).execute(this.db)
    let recoveredCount = 0
    let failedCount = 0
    let orphanedCount = 0
    let releasedCount = 0
    let totalSettledCount = 0
    let skippedCount = 0
    for (const candidate of result.rows.slice(0, limit)) {
      try {
        const outcome = candidate.outcome
        if (!outcome) {
          // Deadline (or existing stale window without a deadline) elapsed; no active linked run lease.
          // Record abandonment, not provider usage; retain the request bound as visible estimated cost.
          const endedAt = candidate.attempt_deadline_at ?? observedAt
          await new KyselyProviderAttemptLedger(this.db).finish({
            tenantId: input.tenantId,
            attemptId: candidate.attempt_id,
            terminalStatus: 'unknown',
            usageQuality: 'unknown',
            errorClass: 'abandoned',
            errorCode: 'PROVIDER_ATTEMPT_ABANDONED_NO_OUTCOME',
            endedAt,
            latencyMs: endedAt.getTime() - candidate.attempt_started_at.getTime(),
          })
          const bounded = await this.authority.settleRequestBound?.({
            tenantId: input.tenantId, attemptId: candidate.attempt_id,
            currency: null, observedAt,
          }) ?? []
          if (bounded.length > 0) {
            const settled = bounded.filter(row => row.lifecycleState === 'settle' && !row.duplicate).length
            recoveredCount += settled
            totalSettledCount += settled
            if (settled === 0) skippedCount += 1
            continue
          }
          const retained = await this.retainUnknownLiability({ tenantId: input.tenantId, attemptId: candidate.attempt_id,
            observedAt, reasonCode: candidate.attempt_deadline_at === null
              ? 'orphan_attempt_without_deadline_stale' : 'orphan_attempt_deadline_expired' })
          orphanedCount += retained.filter(row => row.lifecycleState === 'unknown-liability' && !row.duplicate).length
          recoveredCount += 1
          skippedCount += 1
          continue
        }
        const proof = outcome.error_code === 'PROVIDER_TRANSPORT_NOT_STARTED' ? 'transport_not_started'
          : outcome.error_code === 'PROVIDER_CANCELLED_BEFORE_TRANSPORT' ? 'cancelled_before_transport'
          : outcome.error_code === 'PROVIDER_CAPACITY_REJECTED_NO_USAGE' ||
            (outcome.http_status === 400 && outcome.error_code === 'PROVIDER_HTTP_ERROR' &&
              outcome.provider_error_message?.includes('maximum context length is'))
            ? 'provider_capacity_rejection_no_usage'
          : null
        if (proof) {
          const releases = await this.releaseNotDelivered({ tenantId: input.tenantId, attemptId: candidate.attempt_id,
            observedAt, proof: createAIBudgetProviderNotDeliveredProof(proof) })
          const released = releases.filter(row => row.lifecycleState === 'release' && !row.duplicate).length
          releasedCount += released
          if (released === 0) skippedCount += 1
          recoveredCount += 1
          continue
        }
        if (outcome.usage_quality === 'unknown') {
          const bounded = await this.authority.settleRequestBound?.({
            tenantId: input.tenantId, attemptId: candidate.attempt_id,
            currency: null, observedAt,
          }) ?? []
          if (bounded.length > 0) {
            const settled = bounded.filter(row => row.lifecycleState === 'settle' && !row.duplicate).length
            recoveredCount += settled
            totalSettledCount += settled
            if (settled === 0) skippedCount += 1
            continue
          }
        }
        let settlementError: unknown
        let settledCount = 0
        if (outcome.usage_quality !== 'unknown' && outcome.input_tokens !== null && outcome.output_tokens !== null) {
          const usage: NormalizedProviderUsage = { inputTokens: outcome.input_tokens, outputTokens: outcome.output_tokens,
            ...(outcome.cached_input_tokens !== null ? { cachedInputTokens: outcome.cached_input_tokens } : {}),
            ...(outcome.cache_write_input_tokens !== null ? { cacheWriteInputTokens: outcome.cache_write_input_tokens } : {}),
            ...(outcome.audio_input_tokens !== null ? { audioInputTokens: outcome.audio_input_tokens } : {}),
            ...(outcome.audio_output_tokens !== null ? { audioOutputTokens: outcome.audio_output_tokens } : {}),
            ...(outcome.other_units ? { otherUnits: outcome.other_units } : {}) }
          try {
            const transitions = await this.settleActual({ tenantId: input.tenantId, attemptId: candidate.attempt_id,
              observedAt, usage, usageQuality: outcome.usage_quality })
            settledCount = transitions.filter(row => row.lifecycleState === 'settle' && !row.duplicate).length
            totalSettledCount += settledCount
          }
          catch (error) { settlementError = error }
        }
        // The reconciliation authority validates complete immutable component costs / exact billing
        // totals. It can supersede an old unknown marker; unpriced or ambiguous usage remains bound.
        const reconciled = await sql<{ transitioned_count: number | string }>`
          SELECT public.app_reconcile_ai_budget_attempt_observe(${input.tenantId}::uuid,
            ${candidate.attempt_id}::uuid, ${observedAt}::timestamptz) AS transitioned_count
        `.execute(this.db)
        const transitioned = Number(reconciled.rows[0]?.transitioned_count ?? 0)
        if (settlementError && transitioned === 0) throw settlementError
        recoveredCount += settledCount + transitioned
        totalSettledCount += transitioned
        if (settledCount + transitioned === 0) skippedCount += 1
      } catch {
        failedCount += 1
      }
    }
    return { recoveredCount, failedCount, limitReached: hasMoreAttempts,
      releasedCount, settledCount: totalSettledCount, skippedCount, orphanedCount }
  }

  async expireStale(
    input: Parameters<AIBudgetReservationBoundary['expireStale']>[0]
  ): Promise<number> {
    return this.authority.expireStale({
      tenantId: input.tenantId,
      reservedBefore: input.reservedBefore,
      observedAt: input.observedAt ?? this.now(),
      idempotencyKey: input.idempotencyKey,
      limit: Math.max(1, Math.min(input.limit ?? 100, 500)),
    })
  }
}
