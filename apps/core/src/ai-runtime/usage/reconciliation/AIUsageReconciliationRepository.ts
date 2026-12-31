import { randomUUID } from 'node:crypto'
import { sql, type Kysely, type Transaction } from 'kysely'
import type { Database } from '../../../config/database'
import { writeSettingsMutationAudit } from '../../../settings/SettingsAuditService'
import { KyselyAIUsageCostEventLedger } from '../pricing/AIUsagePricingService'
import type { AIUsageReconciliationImportState, AIUsageReconciliationSourceKind } from './contracts'

export interface AIUsageReconciliationBatchRecord {
  id: string
  idempotencyKey: string
  tenantId: string
  resolvedProvider: string
  credentialAlias: string | null
  sourceKind: AIUsageReconciliationSourceKind
  sourceRef: string
  sourceDigest: string
  periodFrom: Date
  periodUntil: Date
  declaredItemCount: bigint
  importedAt: Date
  createdBy: string
}

export interface AppendAIUsageReconciliationBatch {
  idempotencyKey: string
  tenantId: string
  resolvedProvider: string
  credentialAlias: string | null
  sourceKind: AIUsageReconciliationSourceKind
  sourceRef: string
  sourceDigest: string
  periodFrom: Date
  periodUntil: Date
  declaredItemCount: number
  importedAt: Date
  createdBy: string
}

export interface AppendAIUsageReconciliationItem {
  batchId: string
  tenantId: string
  resolvedProvider: string
  credentialAlias: string | null
  providerRecordId: string
  providerRequestId: string | null
  reportedModel: string | null
  sku: string
  unit: string
  quantity: bigint | null
  amountMicros: bigint | null
  currency: string | null
  occurredAt: Date
  evidenceAvailableAt: Date
}

export interface AppendAIUsageReconciliationEvent {
  itemId: string
  tenantId: string
  attemptId: string | null
  relatedCostEventId: string | null
  idempotencyKey: string
  reconciliationState: AIUsageReconciliationImportState
  matchConfidenceBps: number
  reasonCode: string
  matchVersion: string
  observedAt: Date
  createdBy: string
}

export interface AppendProviderReportedCost {
  id: string
  tenantId: string
  attemptId: string
  idempotencyKey: string
  sku: string
  unit: string
  quantity: bigint | null
  amountMicros: bigint
  currency: string
  sourceRef: string
  occurredAt: Date
  createdAt: Date
}

export interface AIUsageReconciliationAuditRecord {
  actorId: string | null
  reasonCode: string
  sourceDigest: string | null
  batchId: string | null
}

export interface AIUsageReconciliationStoredItem {
  providerRecordId: string
  reconciliationState: AIUsageReconciliationImportState
  reasonCode: string
  matchedAttemptId: string | null
  providerReportedCostRecorded: boolean
  quantity: bigint | null
  amountMicros: bigint | null
  currency: string | null
  occurredAt: Date
  evidenceAvailableAt: Date
}

export interface AIUsageReconciliationTransaction {
  targetTenantExists(tenantId: string): Promise<boolean>
  appendBatch(
    input: AppendAIUsageReconciliationBatch
  ): Promise<AIUsageReconciliationBatchRecord | null>
  findBatchByIdempotencyKey(key: string): Promise<AIUsageReconciliationBatchRecord | null>
  findBatchBySource(
    resolvedProvider: string,
    sourceDigest: string
  ): Promise<AIUsageReconciliationBatchRecord | null>
  appendItem(input: AppendAIUsageReconciliationItem): Promise<string>
  findExactAttemptCandidates(input: {
    tenantId: string
    resolvedProvider: string
    credentialAlias: string | null
    providerRequestId: string
  }): Promise<string[]>
  appendProviderReportedCost(input: AppendProviderReportedCost): Promise<string>
  reconcileBudgetAttempt?(input: { tenantId: string; attemptId: string; observedAt: Date }): Promise<void>
  appendEvent(input: AppendAIUsageReconciliationEvent): Promise<void>
  appendAudit(input: {
    tenantId: string
    actorId: string
    reasonCode: string
    idempotencyKey: string
    requestId: string | null
    correlationId: string | null
    batchId: string
    sourceDigest: string
    resolvedProvider: string
    itemCount: number
  }): Promise<void>
  findAudit(
    tenantId: string,
    idempotencyKey: string
  ): Promise<AIUsageReconciliationAuditRecord | null>
  loadItems(batchId: string, tenantId: string): Promise<AIUsageReconciliationStoredItem[]>
}

export interface AIUsageReconciliationRepository {
  transaction<T>(
    callback: (transaction: AIUsageReconciliationTransaction) => Promise<T>
  ): Promise<T>
}

interface BatchRow {
  id: string
  idempotency_key: string
  tenant_id: string
  resolved_provider: string
  credential_alias: string | null
  source_kind: AIUsageReconciliationSourceKind
  source_ref: string
  source_digest: string
  period_from: Date
  period_until: Date
  declared_item_count: string
  imported_at: Date
  created_by: string
}

function mapBatch(row: BatchRow): AIUsageReconciliationBatchRecord {
  return {
    id: row.id,
    idempotencyKey: row.idempotency_key,
    tenantId: row.tenant_id,
    resolvedProvider: row.resolved_provider,
    credentialAlias: row.credential_alias,
    sourceKind: row.source_kind,
    sourceRef: row.source_ref,
    sourceDigest: row.source_digest,
    periodFrom: row.period_from,
    periodUntil: row.period_until,
    declaredItemCount: BigInt(row.declared_item_count),
    importedAt: row.imported_at,
    createdBy: row.created_by,
  }
}

class KyselyAIUsageReconciliationTransaction implements AIUsageReconciliationTransaction {
  constructor(private readonly transaction: Transaction<Database>) {}

  async targetTenantExists(tenantId: string): Promise<boolean> {
    const row = await this.transaction
      .selectFrom('tenant')
      .select('id')
      .where('id', '=', tenantId)
      .executeTakeFirst()
    return row?.id === tenantId
  }

  async appendBatch(
    input: AppendAIUsageReconciliationBatch
  ): Promise<AIUsageReconciliationBatchRecord | null> {
    const result = await sql<BatchRow>`
      INSERT INTO public.ai_usage_reconciliation_batch (
        idempotency_key,
        tenant_id,
        resolved_provider,
        credential_alias,
        source_kind,
        source_ref,
        source_digest,
        period_from,
        period_until,
        declared_item_count,
        imported_at,
        created_by
      ) VALUES (
        ${input.idempotencyKey},
        ${input.tenantId}::uuid,
        ${input.resolvedProvider},
        ${input.credentialAlias}::uuid,
        ${input.sourceKind},
        ${input.sourceRef},
        ${input.sourceDigest},
        ${input.periodFrom},
        ${input.periodUntil},
        ${input.declaredItemCount},
        ${input.importedAt},
        ${input.createdBy}
      )
      ON CONFLICT DO NOTHING
      RETURNING
        id,
        idempotency_key,
        tenant_id,
        resolved_provider,
        credential_alias,
        source_kind,
        source_ref,
        source_digest,
        period_from,
        period_until,
        declared_item_count::text,
        imported_at,
        created_by
    `.execute(this.transaction)
    return result.rows[0] ? mapBatch(result.rows[0]) : null
  }

  async findBatchByIdempotencyKey(key: string): Promise<AIUsageReconciliationBatchRecord | null> {
    const result = await sql<BatchRow>`
      SELECT
        id,
        idempotency_key,
        tenant_id,
        resolved_provider,
        credential_alias,
        source_kind,
        source_ref,
        source_digest,
        period_from,
        period_until,
        declared_item_count::text,
        imported_at,
        created_by
      FROM public.ai_usage_reconciliation_batch
      WHERE idempotency_key = ${key}
      LIMIT 1
    `.execute(this.transaction)
    return result.rows[0] ? mapBatch(result.rows[0]) : null
  }

  async findBatchBySource(
    resolvedProvider: string,
    sourceDigest: string
  ): Promise<AIUsageReconciliationBatchRecord | null> {
    const result = await sql<BatchRow>`
      SELECT
        id,
        idempotency_key,
        tenant_id,
        resolved_provider,
        credential_alias,
        source_kind,
        source_ref,
        source_digest,
        period_from,
        period_until,
        declared_item_count::text,
        imported_at,
        created_by
      FROM public.ai_usage_reconciliation_batch
      WHERE resolved_provider = ${resolvedProvider}
        AND source_digest = ${sourceDigest}
      LIMIT 1
    `.execute(this.transaction)
    return result.rows[0] ? mapBatch(result.rows[0]) : null
  }

  async appendItem(input: AppendAIUsageReconciliationItem): Promise<string> {
    const result = await sql<{ id: string }>`
      INSERT INTO public.ai_usage_reconciliation_item (
        batch_id,
        tenant_id,
        resolved_provider,
        credential_alias,
        provider_record_id,
        provider_request_id,
        reported_model,
        sku,
        unit,
        quantity,
        amount_micros,
        currency,
        occurred_at,
        evidence_available_at
      ) VALUES (
        ${input.batchId}::uuid,
        ${input.tenantId}::uuid,
        ${input.resolvedProvider},
        ${input.credentialAlias}::uuid,
        ${input.providerRecordId},
        ${input.providerRequestId},
        ${input.reportedModel},
        ${input.sku},
        ${input.unit},
        ${input.quantity?.toString() ?? null}::bigint,
        ${input.amountMicros?.toString() ?? null}::bigint,
        ${input.currency},
        ${input.occurredAt},
        ${input.evidenceAvailableAt}
      )
      RETURNING id
    `.execute(this.transaction)
    const row = result.rows[0]
    if (!row) throw new Error('Reconciliation item insert returned no row')
    return row.id
  }

  async findExactAttemptCandidates(input: {
    tenantId: string
    resolvedProvider: string
    credentialAlias: string | null
    providerRequestId: string
  }): Promise<string[]> {
    let query = this.transaction
      .selectFrom('ai_provider_attempt as attempt')
      .innerJoin('ai_provider_attempt_outcome as outcome', (join) =>
        join
          .onRef('outcome.tenant_id', '=', 'attempt.tenant_id')
          .onRef('outcome.attempt_id', '=', 'attempt.id')
      )
      .select('attempt.id')
      .where('attempt.tenant_id', '=', input.tenantId)
      .where('attempt.resolved_provider', '=', input.resolvedProvider)
      .where('outcome.provider_request_id', '=', input.providerRequestId)
      .limit(2)

    query = input.credentialAlias
      ? query.where('attempt.credential_id', '=', input.credentialAlias)
      : query.where('attempt.credential_id', 'is', null)

    const rows = await query.execute()
    return rows.map((row) => row.id)
  }

  async appendProviderReportedCost(input: AppendProviderReportedCost): Promise<string> {
    const ledger = new KyselyAIUsageCostEventLedger(this.transaction as unknown as Kysely<Database>)
    const result = await ledger.append({
      id: input.id,
      tenantId: input.tenantId,
      attemptId: input.attemptId,
      idempotencyKey: input.idempotencyKey,
      eventType: 'provider_reported',
      sku: input.sku,
      unit: input.unit,
      quantity: input.quantity,
      amountMicros: input.amountMicros,
      currency: input.currency,
      priceVersionId: null,
      relatedCostEventId: null,
      reasonCode: 'provider_reconciliation_exact',
      calculationVersion: 'provider-reconciliation-import-v1',
      sourceRef: input.sourceRef,
      occurredAt: input.occurredAt,
      createdAt: input.createdAt,
    })
    return result.event.id
  }

  async appendEvent(input: AppendAIUsageReconciliationEvent): Promise<void> {
    await sql`
      INSERT INTO public.ai_usage_reconciliation_event (
        item_id,
        tenant_id,
        attempt_id,
        related_cost_event_id,
        idempotency_key,
        reconciliation_state,
        match_confidence_bps,
        reason_code,
        match_version,
        observed_at,
        created_by
      ) VALUES (
        ${input.itemId}::uuid,
        ${input.tenantId}::uuid,
        ${input.attemptId}::uuid,
        ${input.relatedCostEventId}::uuid,
        ${input.idempotencyKey},
        ${input.reconciliationState},
        ${input.matchConfidenceBps},
        ${input.reasonCode},
        ${input.matchVersion},
        ${input.observedAt},
        ${input.createdBy}
      )
    `.execute(this.transaction)
  }

  async appendAudit(input: {
    tenantId: string
    actorId: string
    reasonCode: string
    idempotencyKey: string
    requestId: string | null
    correlationId: string | null
    batchId: string
    sourceDigest: string
    resolvedProvider: string
    itemCount: number
  }): Promise<void> {
    await writeSettingsMutationAudit(this.transaction, {
      tenantId: input.tenantId,
      scope: 'tenant',
      actorUserId: input.actorId,
      actorKind: 'platform_admin',
      capability: 'platform.ai_usage_reconciliation.import',
      settingKey: 'ai_usage_reconciliation_batch',
      operation: 'publish',
      afterValue: {
        batch_id: input.batchId,
        target_tenant_id: input.tenantId,
        source_digest: input.sourceDigest,
        resolved_provider: input.resolvedProvider,
        item_count: input.itemCount,
      },
      reason: input.reasonCode,
      requestId: input.requestId,
      correlationId: input.correlationId,
      idempotencyKey: input.idempotencyKey,
    })
  }

  async findAudit(
    tenantId: string,
    idempotencyKey: string
  ): Promise<AIUsageReconciliationAuditRecord | null> {
    const result = await sql<{
      actor_id: string | null
      reason_code: string
      source_digest: string | null
      batch_id: string | null
    }>`
      SELECT
        actor_user_id::text AS actor_id,
        reason AS reason_code,
        after_value ->> 'source_digest' AS source_digest,
        after_value ->> 'batch_id' AS batch_id
      FROM public.settings_mutation_event
      WHERE tenant_id = ${tenantId}::uuid
        AND idempotency_key = ${idempotencyKey}
      LIMIT 1
    `.execute(this.transaction)
    const row = result.rows[0]
    return row
      ? {
          actorId: row.actor_id,
          reasonCode: row.reason_code,
          sourceDigest: row.source_digest,
          batchId: row.batch_id,
        }
      : null
  }

  async reconcileBudgetAttempt(input: { tenantId: string; attemptId: string; observedAt: Date }): Promise<void> {
    await sql`SELECT public.app_reconcile_ai_budget_attempt_observe(
      ${input.tenantId}::uuid, ${input.attemptId}::uuid, ${input.observedAt}::timestamptz
    )`.execute(this.transaction)
  }

  async loadItems(batchId: string, tenantId: string): Promise<AIUsageReconciliationStoredItem[]> {
    const result = await sql<{
      provider_record_id: string
      reconciliation_state: AIUsageReconciliationImportState
      reason_code: string
      attempt_id: string | null
      related_cost_event_id: string | null
      quantity: string | null
      amount_micros: string | null
      currency: string | null
      occurred_at: Date
      evidence_available_at: Date
    }>`
      SELECT
        item.provider_record_id,
        first_event.reconciliation_state,
        first_event.reason_code,
        first_event.attempt_id,
        first_event.related_cost_event_id,
        item.quantity::text,
        item.amount_micros::text,
        item.currency,
        item.occurred_at,
        item.evidence_available_at
      FROM public.ai_usage_reconciliation_item AS item
      JOIN LATERAL (
        SELECT
          event.reconciliation_state,
          event.reason_code,
          event.attempt_id,
          event.related_cost_event_id
        FROM public.ai_usage_reconciliation_event AS event
        WHERE event.item_id = item.id
          AND event.tenant_id = ${tenantId}::uuid
        ORDER BY event.created_at ASC, event.id ASC
        LIMIT 1
      ) AS first_event ON true
      WHERE item.batch_id = ${batchId}::uuid
        AND item.tenant_id = ${tenantId}::uuid
      ORDER BY item.provider_record_id ASC
    `.execute(this.transaction)
    return result.rows.map((row) => ({
      providerRecordId: row.provider_record_id,
      reconciliationState: row.reconciliation_state,
      reasonCode: row.reason_code,
      matchedAttemptId: row.attempt_id,
      providerReportedCostRecorded: row.related_cost_event_id !== null,
      quantity: row.quantity === null ? null : BigInt(row.quantity),
      amountMicros: row.amount_micros === null ? null : BigInt(row.amount_micros),
      currency: row.currency,
      occurredAt: row.occurred_at,
      evidenceAvailableAt: row.evidence_available_at,
    }))
  }
}

export class KyselyAIUsageReconciliationRepository implements AIUsageReconciliationRepository {
  constructor(private readonly db: Kysely<Database>) {}

  async transaction<T>(
    callback: (transaction: AIUsageReconciliationTransaction) => Promise<T>
  ): Promise<T> {
    return this.db
      .transaction()
      .execute((transaction) =>
        callback(new KyselyAIUsageReconciliationTransaction(transaction))
      )
  }
}

export function newAIUsageReconciliationCostEventId(): string {
  return randomUUID()
}
