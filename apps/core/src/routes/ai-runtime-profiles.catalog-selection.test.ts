import { describe, expect, it } from 'vitest'
import { findCatalogRowForSelection } from './ai-runtime-profiles'

const canonical = { selection_model: 'sel:deepseek-flash', legacy_aliases: [{ selection_model: 'sel:deepseek-v4-flash' }] }
const other = { selection_model: 'sel:other', legacy_aliases: [] }

describe('a saved profile model is found in the catalog', () => {
  it('by its own selection', () => {
    expect(findCatalogRowForSelection([other, canonical], 'sel:deepseek-flash')).toBe(canonical)
  })

  it('by a retired name, so a profile saved before the rename can still be saved', () => {
    expect(findCatalogRowForSelection([other, canonical], 'sel:deepseek-v4-flash')).toBe(canonical)
  })

  it('not at all when the credential no longer serves it', () => {
    expect(findCatalogRowForSelection([other], 'sel:deepseek-v4-flash')).toBeUndefined()
  })
})
