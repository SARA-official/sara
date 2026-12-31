import { describe, expect, it } from 'vitest'

import {
  resolveCustomThemeCssVariables,
  resolveUserTheme,
  sanitizeCustomThemeName,
  sanitizeThemeOverrides,
  sanitizeUserCustomTheme,
} from '../custom-theme'
import { THEME_ROLE_TO_CSS_VARIABLE } from '../theme-css'
import { getBuiltInThemePreset, type UserCustomTheme } from '../tokens'

const CUSTOM_THEME = {
  version: 1,
  name: 'Quiet focus',
  basePresetId: 'nordic',
  light: { actionPrimary: '#123456' },
  dark: { bgCanvas: '#010203' },
  updatedAt: '2026-09-15T08:00:00.000Z',
} satisfies UserCustomTheme

describe('custom theme sanitization', () => {
  it('keeps allowlisted six-digit colors and reports discarded values', () => {
    const result = sanitizeThemeOverrides({
      actionPrimary: '#123456',
      bgCanvas: 'hsl(0 0% 0%)',
      backgroundImage: 'url(example.invalid)',
    })

    expect(result.value).toEqual({ actionPrimary: '#123456' })
    expect(result.errors).toEqual([
      { code: 'INVALID_COLOR', path: 'overrides.bgCanvas' },
      { code: 'UNKNOWN_ROLE', path: 'overrides.backgroundImage' },
    ])
  })

  it('sanitizes a complete payload without promoting unknown role names', () => {
    const result = sanitizeUserCustomTheme({
      ...CUSTOM_THEME,
      name: '  Quiet focus  ',
      light: { ...CUSTOM_THEME.light, geometry: '#FFFFFF' },
    })

    expect(result.value).toEqual(CUSTOM_THEME)
    expect(result.errors).toEqual([{ code: 'UNKNOWN_ROLE', path: 'customTheme.light.geometry' }])
  })

  it('rejects invalid structural fields and unsafe names', () => {
    expect(sanitizeCustomThemeName('   ')).toBeNull()
    expect(sanitizeCustomThemeName(`unsafe${String.fromCharCode(0)}name`)).toBeNull()
    expect(sanitizeUserCustomTheme({ ...CUSTOM_THEME, basePresetId: 'custom' }).value).toBeNull()
    expect(sanitizeUserCustomTheme({ ...CUSTOM_THEME, version: 2 }).value).toBeNull()
  })
})

describe('custom theme resolution', () => {
  it('inherits unchanged roles independently for Light and Dark', () => {
    const nordic = getBuiltInThemePreset('nordic')
    expect(resolveUserTheme(CUSTOM_THEME, 'light')).toEqual({
      ...nordic.light,
      actionPrimary: '#123456',
    })
    expect(resolveUserTheme(CUSTOM_THEME, 'dark')).toEqual({
      ...nordic.dark,
      bgCanvas: '#010203',
    })
  })

  it('returns only allowlisted HSL-channel semantic variables', () => {
    const variables = resolveCustomThemeCssVariables(CUSTOM_THEME, 'light')
    expect(Object.keys(variables).sort()).toEqual(Object.values(THEME_ROLE_TO_CSS_VARIABLE).sort())
    expect(variables['--sara-color-action-primary']).toBe('210 65.4% 20.4%')
    expect(Object.values(variables).every((value) => !value.includes('hsl('))).toBe(true)
  })
})
