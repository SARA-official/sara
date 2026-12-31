import { describe, expect, it } from 'vitest'

import type {
  BasePrimitiveProps,
  InteractiveStateProps,
  PrimitiveSize,
  PrimitiveTone,
  PrimitiveVariant,
} from '../_contract'

describe('primitive contract type surface', () => {
  it('supports the frozen base, state, and variant axes', () => {
    const base: BasePrimitiveProps = { className: 'consumer-class', 'data-testid': 'primitive' }
    const state: InteractiveStateProps = { disabled: true, loading: true, invalid: true }
    const variant: PrimitiveVariant = 'primary'
    const size: PrimitiveSize = 'md'
    const tone: PrimitiveTone = 'neutral'

    expect({ base, state, variant, size, tone }).toEqual({
      base,
      state,
      variant: 'primary',
      size: 'md',
      tone: 'neutral',
    })
  })
})
