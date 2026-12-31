import { readFileSync } from 'node:fs'
import path from 'node:path'

import { describe, expect, it } from 'vitest'

const readWebSource = (relativePath: string) =>
  readFileSync(path.resolve(process.cwd(), relativePath), 'utf8')

describe('appearance settings ownership', () => {
  it('keeps the complete appearance controls on the canonical settings page', () => {
    const canonicalSurface = readWebSource('src/components/settings/AppearanceSettingsPage.tsx')

    expect(canonicalSurface).toContain('<ThemeSwitcher />')
    expect(canonicalSurface).toContain('<ThemePresetSelector')
    expect(canonicalSurface).toContain('<CustomThemeEditor')
    expect(canonicalSurface).toContain('<DensitySelector />')
  })

  it.each([
    'src/components/settings/profile/ProfileSettingsPage.tsx',
    // The live navigation source of the settings rail (SettingsLayout) and the browser title.
    'src/components/settings/settings-navigation.ts',
  ])('links the secondary entry point in %s without remounting full controls', (sourcePath) => {
    const source = readWebSource(sourcePath)

    expect(source).toContain('/settings/appearance')
    expect(source).not.toContain('@/components/settings/ThemeSwitcher')
    expect(source).not.toContain('@/components/settings/DensitySelector')
  })
})
