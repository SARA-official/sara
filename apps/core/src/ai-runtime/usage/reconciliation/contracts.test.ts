import { describe, expect, it } from 'vitest'
import {
  AI_USAGE_RECONCILIATION_IMPORT_SCHEMA,
  AIUsageReconciliationImportError,
  parseAIUsageReconciliationImport,
} from './contracts'

const TENANT = '11111111-1111-4111-8111-111111111111'

function item(providerRecordId = 'record-1') {
  return {
    provider_record_id: providerRecordId,
    provider_request_id: `request-${providerRecordId}`,
    reported_model: 'gpt-5.4-mini',
    sku: 'input',
    unit: 'token',
    quantity: '1200',
    amount_micros: '2400',
    currency: 'USD',
    occurred_at: '2026-07-19T10:00:00.000Z',
    evidence_available_at: '2026-07-19T10:05:00.000Z',
  }
}

function body() {
  return {
    schema: AI_USAGE_RECONCILIATION_IMPORT_SCHEMA,
    tenant_id: TENANT,
    idempotency_key: 'provider-import-2026-07-19-1',
    reason_code: 'PROVIDER_USAGE_RECONCILIATION',
    resolved_provider: 'openai',
    credential_alias: '22222222-2222-4222-8222-222222222222',
    source_kind: 'usage_export',
    source_ref: 'openai-export-2026-07-19',
    period_from: '2026-07-19T00:00:00.000Z',
    period_until: '2026-07-20T00:00:00.000Z',
    items: [item('record-2'), item('record-1')],
  }
}

describe('AI usage reconciliation import contract', () => {
  it('normalizes identifiers, integer amounts, timestamps, and item order', () => {
    const parsed = parseAIUsageReconciliationImport(body())
    expect(parsed.tenantId).toBe(TENANT)
    expect(parsed.items.map((entry) => entry.providerRecordId)).toEqual(['record-1', 'record-2'])
    expect(parsed.items[0]?.quantity).toBe(1200n)
    expect(parsed.items[0]?.amountMicros).toBe(2400n)
    expect(parsed.items[0]?.occurredAt.toISOString()).toBe('2026-07-19T10:00:00.000Z')
    expect(parsed.sourceDigest).toMatch(/^[0-9a-f]{64}$/)
  })

  it('computes the same canonical digest independent of source item ordering', () => {
    const forward = parseAIUsageReconciliationImport(body())
    const reversedBody = body()
    reversedBody.items.reverse()
    const reversed = parseAIUsageReconciliationImport(reversedBody)
    expect(reversed.sourceDigest).toBe(forward.sourceDigest)

    const verified = parseAIUsageReconciliationImport({
      ...body(),
      source_digest: forward.sourceDigest,
    })
    expect(verified.sourceDigest).toBe(forward.sourceDigest)
  })

  it('fails a caller-supplied digest mismatch before any persistence', () => {
    expect(() =>
      parseAIUsageReconciliationImport({ ...body(), source_digest: '0'.repeat(64) })
    ).toThrowError(
      expect.objectContaining<Partial<AIUsageReconciliationImportError>>({
        code: 'AI_RECONCILIATION_DIGEST_MISMATCH',
      })
    )
  })

  it('rejects raw invoice, prompt, response, and unknown fields', () => {
    for (const forbiddenField of ['raw_invoice', 'prompt', 'response', 'usage_payload']) {
      expect(() =>
        parseAIUsageReconciliationImport({ ...body(), [forbiddenField]: 'sensitive-content' })
      ).toThrowError(
        expect.objectContaining<Partial<AIUsageReconciliationImportError>>({
          code: 'AI_RECONCILIATION_INVALID_IMPORT',
        })
      )
    }
  })

  it('requires paired numeric cost and currency while preserving unknown amounts', () => {
    const unknown = body()
    unknown.items = [
      { ...item(), amount_micros: null as unknown as string, currency: null as unknown as string },
    ]
    const parsed = parseAIUsageReconciliationImport(unknown)
    expect(parsed.items[0]?.amountMicros).toBeNull()
    expect(parsed.items[0]?.currency).toBeNull()

    const partial = body()
    partial.items = [{ ...item(), currency: null as unknown as string }]
    expect(() => parseAIUsageReconciliationImport(partial)).toThrowError(
      expect.objectContaining({ code: 'AI_RECONCILIATION_INVALID_IMPORT' })
    )
  })

  it('rejects duplicate provider records and unbounded free-text reasons', () => {
    const duplicate = body()
    duplicate.items = [item(), item()]
    expect(() => parseAIUsageReconciliationImport(duplicate)).toThrowError(
      expect.objectContaining({ code: 'AI_RECONCILIATION_INVALID_IMPORT' })
    )
    expect(() =>
      parseAIUsageReconciliationImport({ ...body(), reason_code: 'because this looks expensive' })
    ).toThrowError(expect.objectContaining({ code: 'AI_RECONCILIATION_INVALID_IMPORT' }))
  })
})
