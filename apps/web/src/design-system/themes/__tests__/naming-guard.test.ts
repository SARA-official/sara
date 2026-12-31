import { readFileSync, readdirSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { describe, expect, it } from 'vitest'

import { BUILT_IN_THEME_PRESET_IDS, THEME_PRESETS } from '../tokens'

const THEME_DIRECTORY = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const WEB_DIRECTORY = resolve(THEME_DIRECTORY, '../../..')
const GENERATED_CSS = resolve(THEME_DIRECTORY, '../tokens/themes.generated.css')
const GENERATOR = resolve(WEB_DIRECTORY, 'scripts/generate-theme-css.mjs')
const TRANSLATIONS = [
  resolve(WEB_DIRECTORY, 'messages/en/settings.json'),
  resolve(WEB_DIRECTORY, 'messages/de/settings.json'),
]
const FORBIDDEN_TERMS = [
  ['calm', 'amber'].join(' '),
  ['micro', 'soft'].join(''),
  ['win', 'dows'].join(''),
  ['win', '95'].join(''),
  ['love', 'able'].join(''),
  ['fig', 'ma'].join(''),
  ['v', '0'].join(''),
]

function filesBelow(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name)
    if (entry.isDirectory()) return filesBelow(path)
    return entry.isFile() && /\.(?:css|mjs|ts)$/u.test(entry.name) ? [path] : []
  })
}

describe('theme implementation naming guard', () => {
  it('contains no retired, provenance, tool, or protected-brand labels', () => {
    const source = [...filesBelow(THEME_DIRECTORY), GENERATED_CSS, GENERATOR, ...TRANSLATIONS]
      .filter((path) => !path.endsWith('naming-guard.test.ts'))
      .map((path) => readFileSync(path, 'utf8'))
      .join('\n')
      .toLocaleLowerCase('en')

    for (const term of FORBIDDEN_TERMS) expect(source).not.toContain(term)
  })

  it('uses only canonical runtime IDs and message keys', () => {
    expect(THEME_PRESETS.map(({ id }) => id)).toEqual(BUILT_IN_THEME_PRESET_IDS)
    for (const preset of THEME_PRESETS) {
      expect(preset.nameKey).toBe(`appearance.themePresets.${preset.id}.name`)
      expect(preset.descriptionKey).toBe(`appearance.themePresets.${preset.id}.description`)
    }
  })
})
