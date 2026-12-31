import { describe, expect, it } from 'vitest'
import { toJsonSafeArray } from './chatJson'

describe('chat JSON normalization', () => {
  it('preserves nested source metadata as a JSON array', () => {
    expect(
      toJsonSafeArray([
        {
          title: 'Moco: Invoices',
          description: 'A quoted "source" with Unicode: Österreich',
          evidence_ids: ['ev_1', 'ev_2'],
          nested: { count: 3, active: true },
        },
      ])
    ).toEqual([
      {
        title: 'Moco: Invoices',
        description: 'A quoted "source" with Unicode: Österreich',
        evidence_ids: ['ev_1', 'ev_2'],
        nested: { count: 3, active: true },
      },
    ])
  })

  it('normalizes values that JSON cannot represent directly', () => {
    expect(
      toJsonSafeArray([
        {
          created_at: new Date('2026-07-10T00:00:00.000Z'),
          amount: 12n,
          invalid_number: Number.NaN,
          omitted: undefined,
        },
      ])
    ).toEqual([
      {
        created_at: '2026-07-10T00:00:00.000Z',
        amount: '12',
        invalid_number: null,
      },
    ])
  })

  it('breaks circular references without dropping the surrounding source', () => {
    const source: Record<string, unknown> = { title: 'Circular source' }
    source.self = source

    expect(toJsonSafeArray([source])).toEqual([{ title: 'Circular source', self: null }])
  })

  it('returns an empty array for non-array inputs', () => {
    expect(toJsonSafeArray(null)).toEqual([])
    expect(toJsonSafeArray({ title: 'not an array' })).toEqual([])
  })
})
