import { describe, expect, it } from 'vitest'
import {
  PUBLIC_ID_ALPHABET,
  PUBLIC_ID_BODY_LENGTH,
  generatePublicId,
  type PublicIdPrefix,
} from './public-id'

const PREFIXES: PublicIdPrefix[] = ['art', 'rev', 'out', 'op']

describe('generatePublicId', () => {
  it('emits prefix + underscore + 22 body characters for every pinned prefix', () => {
    for (const prefix of PREFIXES) {
      const id = generatePublicId(prefix)
      expect(id.startsWith(`${prefix}_`)).toBe(true)
      expect(id.slice(prefix.length + 1)).toHaveLength(PUBLIC_ID_BODY_LENGTH)
      expect(id).toMatch(new RegExp(`^${prefix}_[^_]{22}$`))
    }
  })

  it('draws only from the frozen Crockford-style alphabet (no i, l, o, 0, 1, 9)', () => {
    expect(PUBLIC_ID_ALPHABET).toBe('abcdefghjkmnpqrstuvwxyz2345678')
    for (const prefix of PREFIXES) {
      const id = generatePublicId(prefix)
      for (const char of id.slice(prefix.length + 1)) {
        expect(PUBLIC_ID_ALPHABET.includes(char)).toBe(true)
      }
    }
    expect(PUBLIC_ID_ALPHABET).not.toMatch(/[ilo019]/)
  })

  it('yields collision-free samples across a large draw and covers the whole alphabet', () => {
    const seen = new Set<string>()
    const bodyChars = new Set<string>()
    for (let i = 0; i < 4000; i += 1) {
      const id = generatePublicId('art')
      expect(seen.has(id)).toBe(false)
      seen.add(id)
      for (const char of id.slice(4)) bodyChars.add(char)
    }
    // 4000 ids carry 88 000 draws over 30 symbols: a missing symbol would be astronomically
    // improbable, so full coverage doubles as the uniformity floor of the rejection sampler.
    expect([...bodyChars].sort().join('')).toBe([...PUBLIC_ID_ALPHABET].sort().join(''))
  })
})
