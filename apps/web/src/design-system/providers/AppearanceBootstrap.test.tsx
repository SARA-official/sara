import { beforeEach, describe, expect, it } from 'vitest'
import { ROOT_ATTRIBUTE } from '@sara/contracts'
import { serializeAppearanceCookie } from '@/lib/appearance-cookie'
import { APPEARANCE_BOOTSTRAP_SCRIPT } from './appearance-bootstrap-script'

function runBootstrap() {
  window.eval(APPEARANCE_BOOTSTRAP_SCRIPT)
}

describe('appearance bootstrap', () => {
  beforeEach(() => {
    localStorage.clear()
    document.cookie = 'SARA_APPEARANCE=; Path=/; Max-Age=0'
    document.documentElement.classList.remove('dark')
    document.documentElement.removeAttribute(ROOT_ATTRIBUTE.themePreset)
    document.documentElement.removeAttribute(ROOT_ATTRIBUTE.density)
    document.documentElement.style.removeProperty('color-scheme')
    document.documentElement.style.removeProperty('--sara-color-bg-canvas')
    Object.defineProperty(window, 'matchMedia', {
      configurable: true,
      value: () => ({ matches: false }),
    })
  })

  it.each([
    { prefersDark: false, resolvedMode: 'light' },
    { prefersDark: true, resolvedMode: 'dark' },
  ])(
    'resolves system mode to $resolvedMode before hydration and exposes it to native controls',
    ({ prefersDark, resolvedMode }) => {
      Object.defineProperty(window, 'matchMedia', {
        configurable: true,
        value: (query: string) => ({
          matches: query === '(prefers-color-scheme: dark)' && prefersDark,
        }),
      })
      document.cookie = serializeAppearanceCookie(
        {
          v: 1,
          p: 'sara-calm',
          m: 'system',
          d: 'comfortable',
          c: 'normal',
          t: 'normal',
          r: 'normal',
          x: 'system',
          u: null,
        },
        false
      )

      runBootstrap()

      expect(document.documentElement.classList.contains('dark')).toBe(prefersDark)
      expect(document.documentElement.style.colorScheme).toBe(resolvedMode)
      expect(localStorage.getItem('theme')).toBe('system')
    }
  )

  it('applies a user-scoped dark custom theme before hydration', () => {
    localStorage.setItem(
      'sara.appearance.v2.user.user-1',
      JSON.stringify({ themePreset: 'custom', density: 'compact' })
    )
    localStorage.setItem(
      'sara.custom-theme.v1.user.user-1',
      JSON.stringify({
        customTheme: {
          version: 1,
          name: 'Custom',
          basePresetId: 'sara-calm',
          light: {},
          dark: {},
        },
        cssVariables: {
          light: { '--sara-color-bg-canvas': '210 50% 13.3%' },
          dark: { '--sara-color-bg-canvas': '210 100% 93.3%' },
        },
      })
    )
    document.cookie = serializeAppearanceCookie(
      {
        v: 1,
        p: 'custom',
        m: 'dark',
        d: 'compact',
        c: 'normal',
        t: 'large',
        r: 'increased',
        x: 'always',
        u: 'user-1',
      },
      false
    )

    runBootstrap()

    expect(document.documentElement).toHaveAttribute(ROOT_ATTRIBUTE.themePreset, 'custom')
    expect(document.documentElement).toHaveAttribute(ROOT_ATTRIBUTE.density, 'compact')
    expect(document.documentElement).toHaveClass('dark')
    expect(document.documentElement.style.colorScheme).toBe('dark')
    expect(localStorage.getItem('theme')).toBe('dark')
    expect(document.documentElement.style.getPropertyValue('--sara-color-bg-canvas')).toBe(
      '210 100% 93.3%'
    )
  })

  it('ignores an invalid cookie and unsafe custom CSS values', () => {
    localStorage.setItem(
      'sara.appearance.v2.guest',
      JSON.stringify({ themePreset: 'custom', density: 'compact' })
    )
    localStorage.setItem(
      'sara.custom-theme.v1.guest',
      JSON.stringify({
        customTheme: {
          version: 1,
          name: 'Custom',
          basePresetId: 'sara-calm',
          light: {},
          dark: {},
        },
        cssVariables: {
          light: {
            '--sara-color-bg-canvas': 'url(https://invalid.example)',
            '--unowned-variable': '210 50% 13.3%',
          },
        },
      })
    )
    document.cookie = 'SARA_APPEARANCE=%7B%22v%22%3A2%7D; Path=/'

    runBootstrap()

    expect(document.documentElement).toHaveAttribute(ROOT_ATTRIBUTE.themePreset, 'custom')
    expect(document.documentElement.style.getPropertyValue('--sara-color-bg-canvas')).toBe('')
    expect(document.documentElement.style.getPropertyValue('--unowned-variable')).toBe('')
  })
})
