import { describe, expect, it } from 'vitest'

import {
  enforceToolBrokerPersistenceBudget,
  TOOL_BROKER_PERSISTENCE_PARTIAL_SCHEMA,
  TOOL_BROKER_RESULT_BACKING_REFERENCE_SCHEMA,
  TOOL_BROKER_RUN_RESULT_MAX_BYTES,
  serializeToolBrokerPersistenceValue,
} from './ToolBrokerPersistenceBudget'

describe('Tool Broker persistence budgets', () => {
  it('preserves safe bounded objects and arrays without changing their shape', () => {
    const object = { status: 'completed', records: [{ ref: 'invoice:1' }] }
    const array = [{ code: 'retry', attempt: 1 }]

    expect(
      enforceToolBrokerPersistenceBudget({ value: object, maxBytes: 4_096, field: 'result_json' })
    ).toEqual(object)
    expect(
      enforceToolBrokerPersistenceBudget({ value: array, maxBytes: 4_096, field: 'retries_json' })
    ).toEqual(array)
  })

  it('redacts credentials before persistence even when the value is below budget', () => {
    expect(
      enforceToolBrokerPersistenceBudget({
        value: {
          authorization: 'Bearer secret-token-that-must-not-persist',
          nested: { api_key: 'secret-api-key', safe: 'visible' },
        },
        maxBytes: 4_096,
        field: 'safe_detail_json',
      })
    ).toEqual({
      authorization: '[redacted]',
      nested: { api_key: '[redacted]', safe: 'visible' },
    })
  })

  it('preserves below-budget nested Context facts through persisted JSON and repeat bounding', () => {
    const value = {
      status: 'success',
      result: {
        semantic_resolution: {
          semantic_claims: [
            {
              claim_id: 'claim-1',
              value: { assertion: { details: { text: 'The train leaves at 08:15.' } } },
              lineage: { source: { revision: { ref: 'source:1', version: 7 } } },
            },
          ],
        },
        atomic_context: {
          current: [{ assertion: { value: { text: 'The train leaves at 08:15.' } } }],
        },
      },
    }
    const wireValue: unknown = JSON.parse(JSON.stringify(value))
    const bound = (input: unknown) =>
      enforceToolBrokerPersistenceBudget({
        value: input,
        maxBytes: TOOL_BROKER_RUN_RESULT_MAX_BYTES,
        field: 'result_json',
      })

    expect(Buffer.byteLength(JSON.stringify(value), 'utf8')).toBeLessThan(
      TOOL_BROKER_RUN_RESULT_MAX_BYTES
    )
    const persisted: unknown = JSON.parse(JSON.stringify(bound(value)))
    expect(persisted).toEqual(wireValue)
    expect(bound(persisted)).toEqual(wireValue)
    expect(JSON.stringify(persisted)).not.toContain('[max-depth]')
  })

  it('does not turn cyclic persistence input into a successful bounded payload', () => {
    const value: Record<string, unknown> = {}
    value.self = value

    expect(() =>
      enforceToolBrokerPersistenceBudget({ value, maxBytes: 4_096, field: 'result_json' })
    ).toThrow('Sensitive persistence payload cannot be represented as JSON.')
  })

  it('compacts oversized values without copying raw payload prefixes', () => {
    const bounded = enforceToolBrokerPersistenceBudget({
      value: {
        status: 'success',
        records: Array.from({ length: 2_000 }, (_, index) => ({
          ref: `invoice:${index % 100}`,
          raw_provider_payload: 'sensitive-source-content-'.repeat(20),
        })),
        next_cursor: 'cursor-2',
        has_more: true,
        result: {
          read_adapter_meta: { continuation: { token: 'nested-cursor' } },
          coverage: { has_more: false },
        },
      },
      maxBytes: 4_096,
      field: 'result_json',
    }) as Record<string, any>

    const serialized = JSON.stringify(bounded)
    expect(Buffer.byteLength(serialized, 'utf8')).toBeLessThanOrEqual(4_096)
    expect(bounded).toMatchObject({
      schema: TOOL_BROKER_PERSISTENCE_PARTIAL_SCHEMA,
      status: 'partial',
      partial: true,
      field: 'result_json',
      truncation: {
        reason: 'max_persisted_bytes_exceeded',
        omitted_raw_payload: true,
      },
      resume: { cursor: 'cursor-2', has_more: true },
    })
    expect(new Set(bounded.references).size).toBe(bounded.references.length)
    expect(bounded.references).toHaveLength(100)
    expect(serialized).not.toContain('sensitive-source-content')
  })

  it('binds an oversized envelope to the exact redacted JSON bytes in immutable backing', () => {
    const value = {
      records: 'x'.repeat(20_000),
      authorization: 'Bearer secret-that-must-not-persist',
    }
    const serialized = serializeToolBrokerPersistenceValue(value)
    const backing = {
      schema: TOOL_BROKER_RESULT_BACKING_REFERENCE_SCHEMA,
      asset_version_id: '00000000-0000-4000-8000-000000000001',
      sha256: serialized.sha256,
      size_bytes: serialized.byte_length,
      expires_at: '2026-10-28T00:00:00.000Z',
      retention_policy: 'tool-broker-result-30d-v1',
    } as const

    const bounded = enforceToolBrokerPersistenceBudget({
      value,
      maxBytes: 4_096,
      field: 'result_json',
      backing,
    }) as Record<string, any>

    expect(JSON.parse(serialized.bytes.toString('utf8'))).toEqual({
      records: 'x'.repeat(20_000),
      authorization: '[redacted]',
    })
    expect(bounded.backing).toEqual(backing)
    expect(bounded.truncation).toMatchObject({
      original_bytes: serialized.byte_length,
      original_sha256: serialized.sha256,
    })
    expect(Buffer.byteLength(JSON.stringify(bounded), 'utf8')).toBeLessThanOrEqual(4_096)
  })

  it('preserves nested workspace continuation metadata when top-level paging is absent', () => {
    const bounded = enforceToolBrokerPersistenceBudget({
      value: {
        status: 'success',
        records: Array.from({ length: 2_000 }, (_, index) => ({
          ref: `workspace:${index}`,
          raw_provider_payload: 'sensitive-source-content-'.repeat(20),
        })),
        result: {
          read_adapter_meta: { continuation: { supported: true, token: 'nested-cursor' } },
          coverage: { has_more: true },
        },
      },
      maxBytes: 4_096,
      field: 'result_json',
    }) as Record<string, any>

    expect(bounded.resume).toEqual({
      cursor: 'nested-cursor',
      has_more: true,
      supported: true,
    })
  })

  it('preserves the normalized Broker continuation before the read-adapter fallback', () => {
    const bounded = enforceToolBrokerPersistenceBudget({
      value: {
        status: 'partial',
        records: Array.from({ length: 2_000 }, (_, index) => ({
          ref: `document:${index}`,
          raw_provider_payload: 'sensitive-source-content-'.repeat(20),
        })),
        result: {
          continuation: { supported: true, token: 'document-continuation' },
          read_adapter_meta: { continuation: { supported: true, token: 'adapter-fallback' } },
          coverage: { has_more: true },
        },
      },
      maxBytes: 4_096,
      field: 'result_json',
    }) as Record<string, any>

    expect(bounded.resume).toEqual({
      cursor: 'document-continuation',
      has_more: true,
      supported: true,
    })
  })

  it('keeps continuation support distinct when no continuation token exists', () => {
    const compact = (continuation: Record<string, unknown>, hasMore?: boolean) =>
      enforceToolBrokerPersistenceBudget({
        value: {
          records: Array.from({ length: 2_000 }, (_, index) => ({
            ref: `workspace:${index}`,
            raw_provider_payload: 'sensitive-source-content-'.repeat(20),
          })),
          result: {
            read_adapter_meta: { continuation },
            ...(hasMore === undefined ? {} : { coverage: { has_more: hasMore } }),
          },
        },
        maxBytes: 4_096,
        field: 'result_json',
      }) as Record<string, any>

    expect(compact({ supported: true, token: null }, false).resume).toEqual({
      cursor: null,
      has_more: false,
      supported: true,
    })
    expect(compact({ supported: false, token: null }, false).resume).toEqual({
      cursor: null,
      has_more: false,
      supported: false,
    })
    expect(compact({ token: null }, false).resume).toEqual({
      cursor: null,
      has_more: false,
    })
    expect(compact({ supported: false, token: null }).resume).toEqual({
      cursor: null,
      has_more: null,
      supported: false,
    })
  })

  it('preserves executable resume state in the outermost persistence fallback', () => {
    const value = Object.fromEntries(
      Array.from({ length: 64 }, (_, index) => [
        `${String(index).padStart(2, '0')}-${'k'.repeat(118)}`,
        index,
      ])
    )
    Object.assign(value, {
      records: Array.from({ length: 2_000 }, (_, index) => ({
        ref: `document:${index}`,
        raw_provider_payload: 'sensitive-source-content-'.repeat(20),
      })),
      result: {
        continuation: { supported: true, token: 'opaque-document-continuation' },
        coverage: { status: 'partial', has_more: true },
      },
    })

    const bounded = enforceToolBrokerPersistenceBudget({
      value,
      maxBytes: 1_024,
      field: 'result_json',
    }) as Record<string, any>
    const serialized = JSON.stringify(bounded)

    expect(Buffer.byteLength(serialized, 'utf8')).toBeLessThanOrEqual(1_024)
    expect(bounded).toMatchObject({
      schema: TOOL_BROKER_PERSISTENCE_PARTIAL_SCHEMA,
      status: 'partial',
      partial: true,
      resume: {
        cursor: 'opaque-document-continuation',
        has_more: true,
        supported: true,
      },
    })
    expect(serialized).not.toContain('sensitive-source-content')
  })

  it('never truncates an opaque continuation token that fits the persistence budget', () => {
    const token = `opaque-${'t'.repeat(1_500)}`
    const bounded = enforceToolBrokerPersistenceBudget({
      value: {
        records: 'x'.repeat(100_000),
        result: {
          continuation: { supported: true, token },
          coverage: { status: 'partial', has_more: true },
        },
      },
      maxBytes: 4_096,
      field: 'result_json',
    }) as Record<string, any>

    expect(Buffer.byteLength(JSON.stringify(bounded), 'utf8')).toBeLessThanOrEqual(4_096)
    expect(bounded.resume).toEqual({ cursor: token, has_more: true, supported: true })
  })

  it('drops optional field metadata before a fitting opaque continuation', () => {
    const token = `opaque-${'t'.repeat(750)}`
    const bounded = enforceToolBrokerPersistenceBudget({
      value: {
        records: 'x'.repeat(100_000),
        result: {
          continuation: { supported: true, token },
          coverage: { status: 'partial', has_more: true },
        },
      },
      maxBytes: 1_024,
      field: 'result_json',
    }) as Record<string, any>

    expect(Buffer.byteLength(JSON.stringify(bounded), 'utf8')).toBeLessThanOrEqual(1_024)
    expect(bounded).not.toHaveProperty('field')
    expect(bounded.resume).toEqual({ cursor: token, has_more: true, supported: true })
  })

  it('omits rather than corrupts a resume token that cannot fit the persistence budget', () => {
    const token = `opaque-${'t'.repeat(3_000)}`
    const bounded = enforceToolBrokerPersistenceBudget({
      value: {
        records: 'x'.repeat(100_000),
        result: {
          continuation: { supported: true, token },
          coverage: { status: 'partial', has_more: true },
        },
      },
      maxBytes: 1_024,
      field: 'result_json',
    }) as Record<string, any>
    const serialized = JSON.stringify(bounded)

    expect(Buffer.byteLength(serialized, 'utf8')).toBeLessThanOrEqual(1_024)
    expect(bounded.resume).toBeNull()
    expect(bounded.truncation).toMatchObject({ resume_state_omitted: true })
    expect(serialized).not.toContain(token.slice(0, 1_000))
  })
})
