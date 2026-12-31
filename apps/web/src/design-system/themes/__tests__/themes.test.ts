import { describe, expect, it } from 'vitest'

import { checkThemeContrast } from '../contrast'
import { isSixDigitHexColor } from '../theme-css'
import {
  BUILT_IN_THEME_PRESET_IDS,
  DEFAULT_THEME_PRESET_ID,
  getBuiltInThemePreset,
  isBuiltInThemePresetId,
  THEME_PRESETS,
} from '../tokens'

const EXPECTED_IDS = [
  'sara-calm',
  'corporate',
  'nordic',
  'dark-night',
  'sunset',
  'amber-hearth',
  'forest-moss',
  'monochrome-quiet',
  'queendos-95',
  'hacker-terminal',
  'miami-80s',
  'aurora',
] as const

describe('built-in theme catalogue', () => {
  it('exports the exact twelve preset IDs with SARA Calm first', () => {
    expect(BUILT_IN_THEME_PRESET_IDS).toEqual(EXPECTED_IDS)
    expect(THEME_PRESETS.map(({ id }) => id)).toEqual(EXPECTED_IDS)
    expect(new Set(BUILT_IN_THEME_PRESET_IDS).size).toBe(12)
    expect(DEFAULT_THEME_PRESET_ID).toBe('sara-calm')
  })

  it('falls back safely and recognizes only built-in IDs', () => {
    expect(getBuiltInThemePreset('unsupported').id).toBe(DEFAULT_THEME_PRESET_ID)
    expect(isBuiltInThemePresetId('aurora')).toBe(true)
    expect(isBuiltInThemePresetId('custom')).toBe(false)
    expect(isBuiltInThemePresetId(null)).toBe(false)
  })

  it('keeps complete Light and Dark palettes with strict source colors', () => {
    for (const preset of THEME_PRESETS) {
      expect(Object.keys(preset.dark).sort(), preset.id).toEqual(Object.keys(preset.light).sort())
      for (const mode of ['light', 'dark'] as const) {
        expect(Object.values(preset[mode]).every(isSixDigitHexColor), `${preset.id}:${mode}`).toBe(
          true
        )
      }
    }
  })

  it('keeps the SARA Calm critical contrast pairs valid in both modes', () => {
    const calm = getBuiltInThemePreset(DEFAULT_THEME_PRESET_ID)
    expect(checkThemeContrast(calm.light).errors).toEqual([])
    expect(checkThemeContrast(calm.dark).errors).toEqual([])
  })

  // Contrast used to be checked against SARA Calm only, and a narrower version of this test
  // deliberately scoped itself to two pairs while recording that a full check "surfaces
  // nordic:light failing two of the pre-existing five pairs ... a real, separate defect that
  // predates this change". That defect was reported and then sat. It was rediscovered on
  // 2026-09-20 from the other direction -- axe-core over the rendered contacts surface found
  // eleven of the twelve presets missing AA -- and the two measurements agreed to the second
  // decimal (sunset:dark, white on #f95738: 3.26 here, 3.25 rendered).
  //
  // So the scope is now every pair, every preset, both modes. A narrowed contrast test is a
  // contrast test that reports on one preset and implies twelve.
  it('keeps every contrast pair valid in every preset, both modes', () => {
    for (const preset of THEME_PRESETS) {
      for (const mode of ['light', 'dark'] as const) {
        expect(checkThemeContrast(preset[mode]).errors, `${preset.id}:${mode}`).toEqual([])
      }
    }
  })

  // The muted-text pair is a warning rather than an error in checkThemeContrast. It is held to
  // the same floor here because every preset now clears it: a warning nobody can regress past is
  // worth more than a warning everybody scrolls by.
  it('keeps muted text on the canvas above the AA floor in every preset, both modes', () => {
    for (const preset of THEME_PRESETS) {
      for (const mode of ['light', 'dark'] as const) {
        expect(checkThemeContrast(preset[mode]).warnings, `${preset.id}:${mode}`).toEqual([])
      }
    }
  })
})
