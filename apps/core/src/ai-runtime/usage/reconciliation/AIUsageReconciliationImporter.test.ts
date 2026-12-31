import type { Kysely } from 'kysely'
import { describe, expect, it } from 'vitest'
import type { Database } from '../../../config/database'
import {
  getDatabaseTenantContext,
  type DatabaseTenantContext,
} from '../../../services/DatabaseTenantContext'
import { AIUsageReconciliationImporter } from './AIUsageReconciliationImporter'
import type {
  AIUsageReconciliationAuditRecord,
  AIUsageReconciliationBatchRecord,
  AIUsageReconciliationRepository,
  AIUsageReconciliationStoredItem,
  AIUsageReconciliationTransaction,
  AppendAIUsageReconciliationBatch,
  AppendAIUsageReconciliationEvent,
  AppendAIUsageReconciliationItem,
  AppendProviderReportedCost,
} from './AIUsageReconciliationRepository'
import {
  AI_USAGE_RECONCILIATION_IMPORT_SCHEMA,
  parseAIUsageReconciliationImport,
} from './contracts'

const TENANT = '11111111-1111-4111-8111-111111111111'
const OTHER_TENANT = '22222222-2222-4222-8222-222222222222'
const ACTOR = '33333333-3333-4333-8333-333333333333'
const CREDENTIAL = '44444444-4444-4444-8444-444444444444'
const ATTEMPT_EXACT = '55555555-5555-4555-8555-555555555555'
const ATTEMPT_UNKNOWN = '66666666-6666-4666-8666-666666666666'
const ATTEMPT_EUR = '77777777-7777-4777-8777-777777777777'
const IMPORTED_AT = new Date('2026-07-19T12:00:00.000Z')

function sourceItem(
  providerRecordId: string,
  providerRequestId: string | null,
  amountMicros: string | null,
  currency: string | null
) {
  return {
    provider_record_id: providerRecordId,
    provider_request_id: providerRequestId,
    reported_model: 'gpt-5.4-mini',
    sku: 'input',
    unit: 'token',
    quantity: '1000',
    amount_micros: amountMicros,
    currency,
    occurred_at: '2026-07-19T10:00:00.000Z',
    evidence_available_at: '2026-07-19T10:05:00.000Z',
  }
}

function parsed(overrides: Record<string, unknown> = {}) {
  return parseAIUsageReconciliationImport({
    schema: AI_USAGE_RECONCILIATION_IMPORT_SCHEMA,
    tenant_id: TENANT,
    idempotency_key: 'provider-import-2026-07-19-1',
    reason_code: 'PROVIDER_USAGE_RECONCILIATION',
    resolved_provider: 'openai',
    credential_alias: CREDENTIAL,
    source_kind: 'usage_export',
    source_ref: 'openai-export-2026-07-19',
    period_from: '2026-07-19T00:00:00.000Z',
    period_until: '2026-07-20T00:00:00.000Z',
    items: [
      sourceItem('record-exact', 'request-exact', '2000', 'USD'),
      sourceItem('record-unknown', 'request-unknown', null, null),
      sourceItem('record-eur', 'request-eur', '1700', 'EUR'),
      sourceItem('record-unmatched', 'request-missing', '3000', 'USD'),
      sourceItem('record-ambiguous', 'request-ambiguous', '4000', 'USD'),
      sourceItem('record-delayed', null, '5000', 'USD'),
    ],
    ...overrides,
  })
}

interface PendingItem {
  id: string
  input: AppendAIUsageReconciliationItem
}

class MemoryReconciliationRepository implements AIUsageReconciliationRepository {
  batches: AIUsageReconciliationBatchRecord[] = []
  audits = new Map<string, AIUsageReconciliationAuditRecord>()
  pendingItems: PendingItem[] = []
  storedItems = new Map<string, AIUsageReconciliationStoredItem[]>()
  costEvents: AppendProviderReportedCost[] = []
  contextAtTransactionStart: DatabaseTenantContext | null = null
  candidateLookups: Array<{
    tenantId: string
    resolvedProvider: string
    credentialAlias: string | null
    providerRequestId: string
  }> = []
  failEventForProviderRecord: string | null = null
  candidateAttempts = new Map<string, string[]>([
    ['request-exact', [ATTEMPT_EXACT]],
    ['request-unknown', [ATTEMPT_UNKNOWN]],
    ['request-eur', [ATTEMPT_EUR]],
    ['request-missing', []],
    [
      'request-ambiguous',
      ['88888888-8888-4888-8888-888888888888', '99999999-9999-4999-8999-999999999999'],
    ],
  ])

  async transaction<T>(
    callback: (transaction: AIUsageReconciliationTransaction) => Promise<T>
  ): Promise<T> {
    this.contextAtTransactionStart = getDatabaseTenantContext()
    const snapshot = structuredClone({
      batches: this.batches,
      audits: this.audits,
      pendingItems: this.pendingItems,
      storedItems: this.storedItems,
      costEvents: this.costEvents,
      contextAtTransactionStart: this.contextAtTransactionStart,
    })
    try {
      return await callback(this.transactionPort())
    } catch (error) {
      this.batches = snapshot.batches
      this.audits = snapshot.audits
      this.pendingItems = snapshot.pendingItems
      this.storedItems = snapshot.storedItems
      this.costEvents = snapshot.costEvents
      this.contextAtTransactionStart = snapshot.contextAtTransactionStart
      throw error
    }
  }

  private transactionPort(): AIUsageReconciliationTransaction {
    return {
      targetTenantExists: async (tenantId) => tenantId === TENANT,
      appendBatch: (input) => this.appendBatch(input),
      findBatchByIdempotencyKey: async (key) =>
        this.batches.find((batch) => batch.idempotencyKey === key) ?? null,
      findBatchBySource: async (provider, digest) =>
        this.batches.find(
          (batch) => batch.resolvedProvider === provider && batch.sourceDigest === digest
        ) ?? null,
      appendItem: (input) => this.appendItem(input),
      findExactAttemptCandidates: async (input) => {
        this.candidateLookups.push({ ...input })
        return input.tenantId === TENANT &&
          input.resolvedProvider === 'openai' &&
          input.credentialAlias === CREDENTIAL
          ? [...(this.candidateAttempts.get(input.providerRequestId) ?? [])]
          : []
      },
      appendProviderReportedCost: async (input) => {
        this.costEvents.push(input)
        return input.id
      },
      appendEvent: (input) => this.appendEvent(input),
      appendAudit: async (input) => {
        this.audits.set(`${input.tenantId}:${input.idempotencyKey}`, {
          actorId: input.actorId,
          reasonCode: input.reasonCode,
          sourceDigest: input.sourceDigest,
          batchId: input.batchId,
        })
      },
      findAudit: async (tenantId, key) => this.audits.get(`${tenantId}:${key}`) ?? null,
      loadItems: async (batchId, tenantId) =>
        this.batches.some((batch) => batch.id === batchId && batch.tenantId === tenantId)
          ? structuredClone(this.storedItems.get(batchId) ?? [])
          : [],
    }
  }

  private async appendBatch(
    input: AppendAIUsageReconciliationBatch
  ): Promise<AIUsageReconciliationBatchRecord | null> {
    if (
      this.batches.some(
        (batch) =>
          batch.idempotencyKey === input.idempotencyKey ||
          (batch.resolvedProvider === input.resolvedProvider &&
            batch.sourceDigest === input.sourceDigest)
      )
    ) {
      return null
    }
    const batch: AIUsageReconciliationBatchRecord = {
      id: `aaaaaaaa-aaaa-4aaa-8aaa-${String(this.batches.length + 1).padStart(12, '0')}`,
      ...input,
      declaredItemCount: BigInt(input.declaredItemCount),
    }
    this.batches.push(batch)
    return batch
  }

  private async appendItem(input: AppendAIUsageReconciliationItem): Promise<string> {
    const id = `bbbbbbbb-bbbb-4bbb-8bbb-${String(this.pendingItems.length + 1).padStart(12, '0')}`
    this.pendingItems.push({ id, input })
    return id
  }

  private async appendEvent(input: AppendAIUsageReconciliationEvent): Promise<void> {
    const pending = this.pendingItems.find((item) => item.id === input.itemId)
    if (!pending) throw new Error('missing pending item')
    if (pending.input.providerRecordId === this.failEventForProviderRecord) {
      throw new Error('fixture event persistence failure')
    }
    const rows = this.storedItems.get(pending.input.batchId) ?? []
    rows.push({
      providerRecordId: pending.input.providerRecordId,
      reconciliationState: input.reconciliationState,
      reasonCode: input.reasonCode,
      matchedAttemptId: input.attemptId,
      providerReportedCostRecorded: input.relatedCostEventId !== null,
      quantity: pending.input.quantity,
      amountMicros: pending.input.amountMicros,
      currency: pending.input.currency,
      occurredAt: pending.input.occurredAt,
      evidenceAvailableAt: pending.input.evidenceAvailableAt,
    })
    rows.sort((left, right) => left.providerRecordId.localeCompare(right.providerRecordId))
    this.storedItems.set(pending.input.batchId, rows)
  }
}

function service(repository = new MemoryReconciliationRepository()) {
  let costId = 0
  return {
    repository,
    importer: new AIUsageReconciliationImporter({} as Kysely<Database>, {
      repository,
      now: () => IMPORTED_AT,
      newCostEventId: () => `cccccccc-cccc-4ccc-8ccc-${String(++costId).padStart(12, '0')}`,
    }),
  }
}

const context = {
  actorId: ACTOR,
  targetTenantId: TENANT,
  isPlatformAdmin: true,
  requestId: 'request-1',
  correlationId: 'trace-1',
}

describe('AIUsageReconciliationImporter', () => {
  it('records exact, unmatched, ambiguous, and delayed evidence without guessed matches', async () => {
    const { importer, repository } = service()
    const result = await importer.importBatch(parsed(), context)

    expect(result.state_counts).toEqual({ exact: 3, unmatched: 1, disputed: 1, delayed: 1 })
    expect(result.items.find((item) => item.provider_record_id === 'record-exact')).toMatchObject({
      reconciliation_state: 'exact',
      matched_attempt_id: ATTEMPT_EXACT,
      provider_reported_cost_recorded: true,
    })
    expect(
      result.items.find((item) => item.provider_record_id === 'record-unmatched')
    ).toMatchObject({ reconciliation_state: 'unmatched', matched_attempt_id: null })
    expect(
      result.items.find((item) => item.provider_record_id === 'record-ambiguous')
    ).toMatchObject({ reconciliation_state: 'disputed', matched_attempt_id: null })
    expect(result.items.find((item) => item.provider_record_id === 'record-delayed')).toMatchObject(
      { reconciliation_state: 'delayed', matched_attempt_id: null }
    )
    expect(repository.contextAtTransactionStart).toMatchObject({
      tenantId: TENANT,
      userId: ACTOR,
      tenantRole: 'platform_admin',
    })
  })

  it('preserves mixed currencies and unknown amounts while appending only matched numeric costs', async () => {
    const { importer, repository } = service()
    const result = await importer.importBatch(parsed(), context)

    expect(repository.costEvents.map((event) => event.currency).sort()).toEqual(['EUR', 'USD'])
    expect(repository.costEvents).toHaveLength(2)
    expect(result.items.find((item) => item.provider_record_id === 'record-unknown')).toMatchObject(
      {
        reconciliation_state: 'exact',
        amount_micros: null,
        currency: null,
        provider_reported_cost_recorded: false,
      }
    )
  })

  it('reconciles later numeric evidence for the same exact attempt without rewriting the unknown report', async () => {
    const { importer, repository } = service()
    const unknownInput = parsed({
      idempotency_key: 'provider-import-unknown-2026-07-19',
      source_ref: 'openai-export-2026-07-19-initial',
      items: [sourceItem('record-unknown', 'request-unknown', null, null)],
    })
    const unknownResult = await importer.importBatch(unknownInput, context)
    const unknownItem = unknownResult.items[0]

    expect(unknownItem).toMatchObject({
      provider_record_id: 'record-unknown',
      reconciliation_state: 'exact',
      reason_code: 'exact_identity_cost_unknown',
      matched_attempt_id: ATTEMPT_UNKNOWN,
      provider_reported_cost_recorded: false,
      amount_micros: null,
      currency: null,
    })

    const laterInput = parsed({
      idempotency_key: 'provider-import-known-2026-07-19',
      source_ref: 'openai-export-2026-07-19-reconciled',
      items: [
        {
          ...sourceItem('record-unknown', 'request-unknown', '2750', 'USD'),
          evidence_available_at: '2026-07-19T11:00:00.000Z',
        },
      ],
    })
    const laterResult = await importer.importBatch(laterInput, context)

    expect(laterResult).toMatchObject({
      target_tenant_id: TENANT,
      resolved_provider: 'openai',
      credential_alias: CREDENTIAL,
      source_ref: 'openai-export-2026-07-19-reconciled',
      items: [
        {
          provider_record_id: 'record-unknown',
          reconciliation_state: 'exact',
          reason_code: 'exact_provider_reported_cost',
          matched_attempt_id: ATTEMPT_UNKNOWN,
          provider_reported_cost_recorded: true,
          amount_micros: '2750',
          currency: 'USD',
        },
      ],
    })
    expect(laterResult.source_digest).not.toBe(unknownResult.source_digest)
    expect(laterInput.idempotencyKey).not.toBe(unknownInput.idempotencyKey)
    expect(laterInput.sourceRef).not.toBe(unknownInput.sourceRef)

    // The initial source stays immutable while the later source contributes one numeric ledger row.
    expect(unknownItem).toMatchObject({ amount_micros: null, currency: null })
    expect(repository.storedItems.get(unknownResult.batch_id)?.[0]).toMatchObject({
      providerRecordId: 'record-unknown',
      matchedAttemptId: ATTEMPT_UNKNOWN,
      providerReportedCostRecorded: false,
      amountMicros: null,
      currency: null,
    })
    expect(repository.costEvents).toEqual([
      expect.objectContaining({
        tenantId: TENANT,
        attemptId: ATTEMPT_UNKNOWN,
        amountMicros: 2750n,
        currency: 'USD',
        sourceRef: 'record-unknown',
      }),
    ])
    expect(repository.batches.map((batch) => batch.credentialAlias)).toEqual([
      CREDENTIAL,
      CREDENTIAL,
    ])
    expect(repository.candidateLookups).toEqual([
      {
        tenantId: TENANT,
        resolvedProvider: 'openai',
        credentialAlias: CREDENTIAL,
        providerRequestId: 'request-unknown',
      },
      {
        tenantId: TENANT,
        resolvedProvider: 'openai',
        credentialAlias: CREDENTIAL,
        providerRequestId: 'request-unknown',
      },
    ])

    const replay = await importer.importBatch(laterInput, context)
    expect(JSON.stringify(replay)).toBe(JSON.stringify(laterResult))
    expect(repository.batches).toHaveLength(2)
    expect(repository.pendingItems).toHaveLength(2)
    expect(repository.costEvents).toHaveLength(1)
    expect(repository.audits).toHaveProperty('size', 2)
    expect(repository.candidateLookups).toHaveLength(2)
  })

  it('returns a byte-equivalent result on an idempotent retry and performs no duplicate writes', async () => {
    const { importer, repository } = service()
    const first = await importer.importBatch(parsed(), context)
    const firstSerialized = JSON.stringify(first)
    const second = await importer.importBatch(parsed(), context)

    expect(JSON.stringify(second)).toBe(firstSerialized)
    expect(repository.batches).toHaveLength(1)
    expect(repository.pendingItems).toHaveLength(6)
    expect(repository.costEvents).toHaveLength(2)
  })

  it('fails conflicting immutable payload, actor, and reason reuse with stable errors', async () => {
    const { importer } = service()
    await importer.importBatch(parsed(), context)

    await expect(
      importer.importBatch(parsed({ source_ref: 'different-provider-export' }), context)
    ).rejects.toMatchObject({ code: 'AI_RECONCILIATION_IDEMPOTENCY_CONFLICT', statusCode: 409 })
    await expect(
      importer.importBatch(parsed(), { ...context, actorId: OTHER_TENANT })
    ).rejects.toMatchObject({ code: 'AI_RECONCILIATION_IDEMPOTENCY_CONFLICT', statusCode: 409 })
    await expect(
      importer.importBatch(parsed({ reason_code: 'MANUAL_RETRY' }), context)
    ).rejects.toMatchObject({ code: 'AI_RECONCILIATION_IDEMPOTENCY_CONFLICT', statusCode: 409 })
  })

  it('enforces platform role, verified actor, and exact target before opening a transaction', async () => {
    const { importer, repository } = service()
    await expect(
      importer.importBatch(parsed(), { ...context, isPlatformAdmin: false })
    ).rejects.toMatchObject({ code: 'AI_RECONCILIATION_PLATFORM_ADMIN_REQUIRED', statusCode: 403 })
    await expect(
      importer.importBatch(parsed(), { ...context, actorId: 'not-an-actor' })
    ).rejects.toMatchObject({ code: 'AI_RECONCILIATION_ACTOR_REQUIRED', statusCode: 403 })
    await expect(
      importer.importBatch(parsed(), { ...context, targetTenantId: OTHER_TENANT })
    ).rejects.toMatchObject({ code: 'AI_RECONCILIATION_TARGET_MISMATCH', statusCode: 400 })
    expect(repository.batches).toHaveLength(0)
  })

  it('fails a valid but unavailable explicit target without creating immutable rows', async () => {
    const { importer, repository } = service()
    const input = parsed({ tenant_id: OTHER_TENANT })
    await expect(
      importer.importBatch(input, { ...context, targetTenantId: OTHER_TENANT })
    ).rejects.toMatchObject({ code: 'AI_RECONCILIATION_TARGET_NOT_FOUND', statusCode: 404 })
    expect(repository.batches).toHaveLength(0)
    expect(repository.costEvents).toHaveLength(0)
  })

  it('rolls back the whole batch, normalized items, cost events, and audit on failure', async () => {
    const repository = new MemoryReconciliationRepository()
    repository.failEventForProviderRecord = 'record-unmatched'
    const { importer } = service(repository)

    await expect(importer.importBatch(parsed(), context)).rejects.toThrow(
      'fixture event persistence failure'
    )
    expect(repository.batches).toHaveLength(0)
    expect(repository.pendingItems).toHaveLength(0)
    expect(repository.costEvents).toHaveLength(0)
    expect(repository.audits.size).toBe(0)

    repository.failEventForProviderRecord = null
    await expect(importer.importBatch(parsed(), context)).resolves.toMatchObject({ item_count: 6 })
  })
})
