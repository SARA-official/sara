import { describe, expect, it } from 'vitest'
import { resolveUiLocale } from '../locale-resolution'

describe('resolveUiLocale', () => {
  it('prefers a valid locale cookie', () => {
    expect(resolveUiLocale('de', 'en-GB,en;q=0.9')).toBe('de')
  })

  it('uses a supported Accept-Language locale when the cookie is absent', () => {
    expect(resolveUiLocale(null, 'de-AT,de;q=0.9,en;q=0.8')).toBe('de')
  })

  it('uses English when Accept-Language is missing or unsupported', () => {
    expect(resolveUiLocale(null, null)).toBe('en')
    expect(resolveUiLocale(null, 'fr-FR,fr;q=0.9')).toBe('en')
  })

  it('ignores malformed and hostile cookie values', () => {
    expect(resolveUiLocale('de\r\nX-Injected: 1', 'en-GB')).toBe('en')
  })
})
