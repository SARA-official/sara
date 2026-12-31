import { describe, expect, it } from 'vitest'

import {
  delegateWorkRequestSchema,
  strictCanonicalDelegationJson,
  type DelegateWorkRequest,
} from './request'

function request(expectedOutputSchema: unknown): DelegateWorkRequest {
  return {
    target_employee_id: '10000000-0000-4000-8000-000000000001',
    work_kind: 'accountable_task',
    title: 'Research sources',
    objective: 'Return ref-backed findings.',
    definition_of_done: ['Return one result.'],
    expected_output_schema_json: expectedOutputSchema as Record<string, unknown>,
    context_refs: [],
    evidence_refs: [],
    mandate_scopes: ['research'],
    allowed_tools: ['search'],
    denied_tools: [],
    data_scopes: ['case:1'],
    write_scopes: [],
    budget_requested: {
      input_tokens: 10,
      output_tokens: 10,
      tool_calls: 1,
      cost_micros: 10,
    },
    deadline_at: '2099-08-15T12:00:00.000Z',
  }
}

describe('P17 strict delegation JSON boundary', () => {
  it('preserves omitted allowed_tools so CoreEngine can derive the current policy intersection', () => {
    const { allowed_tools: _explicitTools, ...withoutAllowedTools } = request({ type: 'object' })
    const parsed = delegateWorkRequestSchema.parse(withoutAllowedTools)

    expect(parsed).not.toHaveProperty('allowed_tools')
    expect(delegateWorkRequestSchema.parse(request({ type: 'object' })).allowed_tools).toEqual([
      'search',
    ])
  })

  it('uses locale-independent code-unit key ordering recursively', () => {
    expect(strictCanonicalDelegationJson({ z: 1, ä: 2, a: { β: 3, b: 4 } })).toBe(
      '{"a":{"b":4,"β":3},"z":1,"ä":2}'
    )
  })

  it.each([
    ['undefined', { value: undefined }],
    ['function', { value: () => undefined }],
    ['symbol value', { value: Symbol('invalid') }],
    ['non-finite number', { value: Number.POSITIVE_INFINITY }],
    ['non-plain object', { value: new Date('2026-08-14T00:00:00.000Z') }],
  ])('rejects %s rather than silently coercing or dropping it', (_label, schema) => {
    expect(delegateWorkRequestSchema.safeParse(request(schema)).success).toBe(false)
  })

  it('rejects cyclic objects rather than recursing or hashing a partial value', () => {
    const cyclic: Record<string, unknown> = {}
    cyclic.self = cyclic
    expect(delegateWorkRequestSchema.safeParse(request(cyclic)).success).toBe(false)
  })

  it('rejects accessor and symbol-key properties that JSON.stringify would silently reinterpret', () => {
    const accessor: Record<string, unknown> = {}
    Object.defineProperty(accessor, 'value', { enumerable: true, get: () => 'hidden effect' })
    const symbolKey = { value: 'visible', [Symbol('hidden')]: 'ignored' }
    expect(delegateWorkRequestSchema.safeParse(request(accessor)).success).toBe(false)
    expect(delegateWorkRequestSchema.safeParse(request(symbolKey)).success).toBe(false)
  })
})
