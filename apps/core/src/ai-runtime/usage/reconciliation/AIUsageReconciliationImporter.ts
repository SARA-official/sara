import { createHash } from 'node:crypto'
import type { Kysely } from 'kysely'
import type { Database } from '../../../config/database'
import { getDatabase } from '../../../config/database'
import { getPlatformAdminDatabase, PlatformAdminPoolUnavailableError } from '../../../config/platform-admin-pool'
import { runWithDatabaseTenantContext } from '../../../services/DatabaseTenantContext'
import {
  AI_USAGE_RECONCILIATION_RESULT_SCHEMA,
  AIUsageReconciliationImportError,
  type AIUsageReconciliationImportResult,
  type AIUsageReconciliationImportState,
  type NormalizedAIUsageReconciliationImport,
  type NormalizedAIUsageReconciliationItem,
} from './contracts'
import {
  KyselyAIUsageReconciliationRepository,
  newAIUsageReconciliationCostEventId,
  type AIUsageReconciliationBatchRecord,
  type AIUsageReconciliationRepository,
  type AIUsageReconciliationStoredItem,
  type AIUsageReconciliationTransaction,
} from './AIUsageReconciliationRepository'

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const MATCH_VERSION = 'provider-identity-exact-v1'

export interface AIUsageReconciliationImportContext {
  actorId: string
  targetTenantId: string
  isPlatformAdmin: boolean
  requestId?: string | null
  correlationId?: string | null
}

interface ImporterDependencies {
  repository?: AIUsageReconciliationRepository
  now?: () => Date
  newCostEventId?: () => string
}

interface MatchDecision {
  state: AIUsageReconciliationImportState
  reasonCode: string
  attemptId: string | null
}

function stableKey(prefix: string, ...parts: string[]): string {
  const digest = createHash('sha256').update(parts.join('\u0000')).digest('hex')
  return `${prefix}:${digest}`
}

function reconciliationAuditKey(idempotencyKey: string): string {
  return stableKey('ai-recon-audit-v1', idempotencyKey)
}

function sameDate(left: Date, right: Date): boolean {
  return left.getTime() === right.getTime()
}

function batchMatches(
  batch: AIUsageReconciliationBatchRecord,
  input: NormalizedAIUsageReconciliationImport,
  actorId: string
): boolean {
  return (
    batch.idempotencyKey === input.idempotencyKey &&
    batch.tenantId === input.tenantId &&
    batch.resolvedProvider === input.resolvedProvider &&
    batch.credentialAlias === input.credentialAlias &&
    batch.sourceKind === input.sourceKind &&
    batch.sourceRef === input.sourceRef &&
    batch.sourceDigest === input.sourceDigest &&
    sameDate(batch.periodFrom, input.periodFrom) &&
    sameDate(batch.periodUntil, input.periodUntil) &&
    batch.declaredItemCount === BigInt(input.items.length) &&
    batch.createdBy === actorId
  )
}

function resultFromRows(
  batch: AIUsageReconciliationBatchRecord,
  rows: AIUsageReconciliationStoredItem[]
): AIUsageReconciliationImportResult {
  const stateCounts: Record<AIUsageReconciliationImportState, number> = {
    exact: 0,
    unmatched: 0,
    disputed: 0,
    delayed: 0,
  }
  for (const row of rows) stateCounts[row.reconciliationState] += 1

  return {
    schema: AI_USAGE_RECONCILIATION_RESULT_SCHEMA,
    batch_id: batch.id,
    target_tenant_id: batch.tenantId,
    resolved_provider: batch.resolvedProvider,
    credential_alias: batch.credentialAlias,
    source_kind: batch.sourceKind,
    source_ref: batch.sourceRef,
    source_digest: batch.sourceDigest,
    period_from: batch.periodFrom.toISOString(),
    period_until: batch.periodUntil.toISOString(),
    imported_at: batch.importedAt.toISOString(),
    item_count: rows.length,
    state_counts: stateCounts,
    items: rows.map((row) => ({
      provider_record_id: row.providerRecordId,
      reconciliation_state: row.reconciliationState,
      reason_code: row.reasonCode,
      matched_attempt_id: row.matchedAttemptId,
      provider_reported_cost_recorded: row.providerReportedCostRecorded,
      quantity: row.quantity?.toString() ?? null,
      amount_micros: row.amountMicros?.toString() ?? null,
      currency: row.currency,
      occurred_at: row.occurredAt.toISOString(),
      evidence_available_at: row.evidenceAvailableAt.toISOString(),
    })),
  }
}

function validateContext(
  input: NormalizedAIUsageReconciliationImport,
  context: AIUsageReconciliationImportContext
): void {
  if (!context.isPlatformAdmin) {
    throw new AIUsageReconciliationImportError(
      'AI_RECONCILIATION_PLATFORM_ADMIN_REQUIRED',
      'Platform administrator authorization is required',
      403
    )
  }
  if (!UUID_PATTERN.test(context.actorId)) {
    throw new AIUsageReconciliationImportError(
      'AI_RECONCILIATION_ACTOR_REQUIRED',
      'A verified platform actor is required',
      403
    )
  }
  if (!UUID_PATTERN.test(context.targetTenantId) || context.targetTenantId !== input.tenantId) {
    throw new AIUsageReconciliationImportError(
      'AI_RECONCILIATION_TARGET_MISMATCH',
      'The verified target tenant does not match the import target',
      400
    )
  }
}

async function decideMatch(
  transaction: AIUsageReconciliationTransaction,
  input: NormalizedAIUsageReconciliationImport,
  item: NormalizedAIUsageReconciliationItem
): Promise<MatchDecision> {
  if (item.providerRequestId === null) {
    return {
      state: 'delayed',
      reasonCode: 'provider_request_id_delayed',
      attemptId: null,
    }
  }

  const candidates = await transaction.findExactAttemptCandidates({
    tenantId: input.tenantId,
    resolvedProvider: input.resolvedProvider,
    credentialAlias: input.credentialAlias,
    providerRequestId: item.providerRequestId,
  })
  if (candidates.length === 0) {
    return { state: 'unmatched', reasonCode: 'provider_attempt_not_found', attemptId: null }
  }
  if (candidates.length !== 1) {
    return { state: 'disputed', reasonCode: 'ambiguous_exact_identity', attemptId: null }
  }
  return {
    state: 'exact',
    reasonCode:
      item.amountMicros === null ? 'exact_identity_cost_unknown' : 'exact_provider_reported_cost',
    attemptId: candidates[0],
  }
}

export class AIUsageReconciliationImporter {
  private readonly repository: AIUsageReconciliationRepository
  private readonly now: () => Date
  private readonly newCostEventId: () => string

  constructor(db: Kysely<Database>, dependencies: ImporterDependencies = {}) {
    this.repository = dependencies.repository ?? new KyselyAIUsageReconciliationRepository(db)
    this.now = dependencies.now ?? (() => new Date())
    this.newCostEventId = dependencies.newCostEventId ?? newAIUsageReconciliationCostEventId
  }

  async importBatch(
    input: NormalizedAIUsageReconciliationImport,
    context: AIUsageReconciliationImportContext
  ): Promise<AIUsageReconciliationImportResult> {
    validateContext(input, context)
    const importedAt = this.now()
    if (!Number.isFinite(importedAt.getTime())) {
      throw new AIUsageReconciliationImportError(
        'AI_RECONCILIATION_CLOCK_INVALID',
        'The reconciliation import clock is invalid',
        500
      )
    }

    return runWithDatabaseTenantContext(
      {
        tenantId: input.tenantId,
        userId: context.actorId,
        tenantRole: 'platform_admin',
        isPlatformAdmin: true,
      },
      () =>
        this.repository.transaction(async (transaction) => {
          if (!(await transaction.targetTenantExists(input.tenantId))) {
            throw new AIUsageReconciliationImportError(
              'AI_RECONCILIATION_TARGET_NOT_FOUND',
              'The explicit target tenant is unavailable',
              404
            )
          }

          const appended = await transaction.appendBatch({
            idempotencyKey: input.idempotencyKey,
            tenantId: input.tenantId,
            resolvedProvider: input.resolvedProvider,
            credentialAlias: input.credentialAlias,
            sourceKind: input.sourceKind,
            sourceRef: input.sourceRef,
            sourceDigest: input.sourceDigest,
            periodFrom: input.periodFrom,
            periodUntil: input.periodUntil,
            declaredItemCount: input.items.length,
            importedAt,
            createdBy: context.actorId,
          })

          if (!appended) {
            return this.resolveReplay(transaction, input, context)
          }

          await this.appendItems(transaction, appended, input, context.actorId)
          const auditKey = reconciliationAuditKey(input.idempotencyKey)
          await transaction.appendAudit({
            tenantId: input.tenantId,
            actorId: context.actorId,
            reasonCode: input.reasonCode,
            idempotencyKey: auditKey,
            requestId: context.requestId ?? null,
            correlationId: context.correlationId ?? null,
            batchId: appended.id,
            sourceDigest: input.sourceDigest,
            resolvedProvider: input.resolvedProvider,
            itemCount: input.items.length,
          })

          return this.loadResult(transaction, appended)
        })
    )
  }

  private async resolveReplay(
    transaction: AIUsageReconciliationTransaction,
    input: NormalizedAIUsageReconciliationImport,
    context: AIUsageReconciliationImportContext
  ): Promise<AIUsageReconciliationImportResult> {
    const existing = await transaction.findBatchByIdempotencyKey(input.idempotencyKey)
    if (!existing) {
      const existingSource = await transaction.findBatchBySource(
        input.resolvedProvider,
        input.sourceDigest
      )
      if (existingSource) {
        throw new AIUsageReconciliationImportError(
          'AI_RECONCILIATION_SOURCE_ALREADY_IMPORTED',
          'This canonical provider source was already imported with another idempotency key',
          409
        )
      }
      throw new AIUsageReconciliationImportError(
        'AI_RECONCILIATION_CONCURRENT_CONFLICT',
        'The reconciliation import conflicted with another immutable import',
        409
      )
    }
    if (!batchMatches(existing, input, context.actorId)) {
      throw new AIUsageReconciliationImportError(
        'AI_RECONCILIATION_IDEMPOTENCY_CONFLICT',
        'The idempotency key was already used for a different immutable import',
        409
      )
    }

    const audit = await transaction.findAudit(
      input.tenantId,
      reconciliationAuditKey(input.idempotencyKey)
    )
    if (
      !audit ||
      audit.actorId !== context.actorId ||
      audit.reasonCode !== input.reasonCode ||
      audit.sourceDigest !== input.sourceDigest ||
      audit.batchId !== existing.id
    ) {
      throw new AIUsageReconciliationImportError(
        'AI_RECONCILIATION_IDEMPOTENCY_CONFLICT',
        'The idempotency key was already used with different actor or reason evidence',
        409
      )
    }

    return this.loadResult(transaction, existing)
  }

  private async appendItems(
    transaction: AIUsageReconciliationTransaction,
    batch: AIUsageReconciliationBatchRecord,
    input: NormalizedAIUsageReconciliationImport,
    actorId: string
  ): Promise<void> {
    for (const item of input.items) {
      const itemId = await transaction.appendItem({
        batchId: batch.id,
        tenantId: input.tenantId,
        resolvedProvider: input.resolvedProvider,
        credentialAlias: input.credentialAlias,
        providerRecordId: item.providerRecordId,
        providerRequestId: item.providerRequestId,
        reportedModel: item.reportedModel,
        sku: item.sku,
        unit: item.unit,
        quantity: item.quantity,
        amountMicros: item.amountMicros,
        currency: item.currency,
        occurredAt: item.occurredAt,
        evidenceAvailableAt: item.evidenceAvailableAt,
      })
      const match = await decideMatch(transaction, input, item)
      let relatedCostEventId: string | null = null
      if (
        match.state === 'exact' &&
        match.attemptId &&
        item.amountMicros !== null &&
        item.currency
      ) {
        relatedCostEventId = await transaction.appendProviderReportedCost({
          id: this.newCostEventId(),
          tenantId: input.tenantId,
          attemptId: match.attemptId,
          idempotencyKey: stableKey(
            'ai-recon-cost-v1',
            input.tenantId,
            input.sourceDigest,
            item.providerRecordId
          ),
          sku: item.sku,
          unit: item.unit,
          quantity: item.quantity,
          amountMicros: item.amountMicros,
          currency: item.currency,
          sourceRef: item.providerRecordId,
          occurredAt: item.occurredAt,
          createdAt: batch.importedAt,
        })
      }

      await transaction.appendEvent({
        itemId,
        tenantId: input.tenantId,
        attemptId: match.attemptId,
        relatedCostEventId,
        idempotencyKey: stableKey(
          'ai-recon-event-v1',
          input.tenantId,
          input.sourceDigest,
          item.providerRecordId
        ),
        reconciliationState: match.state,
        matchConfidenceBps: match.state === 'exact' ? 10_000 : 0,
        reasonCode: match.reasonCode,
        matchVersion: MATCH_VERSION,
        observedAt: batch.importedAt,
        createdBy: actorId,
      })
    }
  }

  private async loadResult(
    transaction: AIUsageReconciliationTransaction,
    batch: AIUsageReconciliationBatchRecord
  ): Promise<AIUsageReconciliationImportResult> {
    const rows = await transaction.loadItems(batch.id, batch.tenantId)
    // Import and budget projection commit together. The database authority accepts only a full,
    // exact attempt total, so component-only imports cannot silently make unknown usage free.
    if (transaction.reconcileBudgetAttempt) {
      const attempts = new Set(rows.filter(row => row.reconciliationState === 'exact' &&
        row.providerReportedCostRecorded && row.matchedAttemptId).map(row => row.matchedAttemptId!))
      for (const attemptId of attempts) await transaction.reconcileBudgetAttempt({
        tenantId: batch.tenantId, attemptId, observedAt: batch.importedAt })
    }
    if (BigInt(rows.length) !== batch.declaredItemCount) {
      throw new AIUsageReconciliationImportError(
        'AI_RECONCILIATION_INCOMPLETE_IMPORT',
        'The immutable import does not contain its declared normalized item count',
        409
      )
    }
    return resultFromRows(batch, rows)
  }
}

/**
 * The import is a platform-admin write: it runs on the sara_platform_admin pool. Resolved per
 * transaction, never at import time, so a missing PLATFORM_ADMIN_DATABASE_URL fails this one route with a
 * 503 and does not stop Core from booting. There is no application-pool or session-setting fallback.
 */
const platformAdminRepository: AIUsageReconciliationRepository = {
  transaction(callback) {
    try {
      const { db } = getPlatformAdminDatabase()
      return new KyselyAIUsageReconciliationRepository(db).transaction(callback)
    } catch (error) {
      if (error instanceof PlatformAdminPoolUnavailableError) {
        return Promise.reject(
          new AIUsageReconciliationImportError(
            'AI_RECONCILIATION_PLATFORM_ADMIN_POOL_UNAVAILABLE',
            error.message,
            error.statusCode
          )
        )
      }
      throw error
    }
  },
}

export const aiUsageReconciliationImporter = new AIUsageReconciliationImporter(getDatabase(), {
  repository: platformAdminRepository,
})
