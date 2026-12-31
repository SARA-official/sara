import { describe, expect, it } from 'vitest'

import { SUBPROCESS_MAX_JSON_DEPTH, assertBoundedCanonicalSubprocessJson } from './boundedJson'

describe('subprocess bounded canonical JSON', () => {
  it('canonicalizes object key order before measuring persistence identity', () => {
    expect(
      assertBoundedCanonicalSubprocessJson(
        { z: 1, nested: { b: true, a: null } },
        { label: 'fixture', maxBytes: 1_024 }
      )
    ).toBe('{"nested":{"a":null,"b":true},"z":1}')
  })

  it('rejects JSON that exceeds the subprocess depth budget', () => {
    let value: unknown = 'leaf'
    for (let index = 0; index <= SUBPROCESS_MAX_JSON_DEPTH; index += 1) {
      value = { nested: value }
    }
    expect(() =>
      assertBoundedCanonicalSubprocessJson(value, { label: 'fixture', maxBytes: 16_384 })
    ).toThrow(`fixture exceeds maximum JSON depth ${SUBPROCESS_MAX_JSON_DEPTH}`)
  })

  it('rejects cycles and non-finite values instead of coercing them', () => {
    const cycle: Record<string, unknown> = {}
    cycle.self = cycle
    expect(() =>
      assertBoundedCanonicalSubprocessJson(cycle, { label: 'fixture', maxBytes: 1_024 })
    ).toThrow('fixture contains a JSON cycle')
    expect(() =>
      assertBoundedCanonicalSubprocessJson(
        { value: Number.NaN },
        { label: 'fixture', maxBytes: 64 }
      )
    ).toThrow('fixture contains a non-finite number')
  })
})
