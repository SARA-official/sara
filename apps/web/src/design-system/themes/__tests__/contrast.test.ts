import { describe, expect, it } from 'vitest'

import { checkThemeContrast, contrastRatio, relativeLuminance } from '../contrast'
import { getBuiltInThemePreset } from '../tokens'

describe('theme contrast checks', () => {
  it('implements WCAG relative luminance and contrast ratios', () => {
    expect(relativeLuminance('#000000')).toBe(0)
    expect(relativeLuminance('#FFFFFF')).toBe(1)
    expect(contrastRatio('#000000', '#FFFFFF')).toBe(21)
    expect(() => contrastRatio('black', '#FFFFFF')).toThrow('INVALID_HEX_COLOR')
  })

  it('returns structured critical failures and non-critical warnings', () => {
    const palette = {
      ...getBuiltInThemePreset('sara-calm').light,
      textPrimary: '#777777',
      textSecondary: '#888888',
      textMuted: '#AAAAAA',
      textLink: '#999999',
      actionPrimary: '#FFFFFF',
      actionPrimaryText: '#FFFFFF',
    } as const
    const result = checkThemeContrast(palette)

    expect(result.ok).toBe(false)
    expect(result.errors.map(({ pair }) => pair)).toEqual([
      'primary-text-on-canvas',
      'primary-text-on-surface',
      'action-text-on-primary-action',
      'secondary-text-on-canvas',
      'link-text-on-canvas',
    ])
    expect(result.errors.every(({ ratio, required }) => ratio < required)).toBe(true)
    expect(result.warnings.map(({ pair }) => pair)).toEqual(['muted-text-on-canvas'])
  })
})
