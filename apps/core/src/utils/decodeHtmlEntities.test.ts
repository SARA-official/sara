import { describe, expect, it } from 'vitest'
import { decodeHtmlEntities } from './decodeHtmlEntities'

describe('decodeHtmlEntities', () => {
  it('decodes named and numeric HTML character references', () => {
    expect(decodeHtmlEntities('&copy; &NotEqualTilde; &#39; &#x1F600;')).toBe("© ≂̸ ' 😀")
  })

  it('decodes only one layer and preserves unknown references', () => {
    expect(decodeHtmlEntities('&amp;amp; &unknownReference;')).toBe('&amp; &unknownReference;')
  })
})
