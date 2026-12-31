import { describe, expect, it } from 'vitest'

import deSettings from '../../../messages/de/settings.json'
import enSettings from '../../../messages/en/settings.json'
import {
  BUILT_IN_THEME_PRESET_IDS,
  CUSTOM_THEME_EDITABLE_KEYS,
} from '@/design-system/themes/tokens'

describe('appearance theme messages', () => {
  it.each([
    ['en', enSettings],
    ['de', deSettings],
  ] as const)('keeps the %s catalogue and custom editor complete', (_locale, messages) => {
    for (const presetId of BUILT_IN_THEME_PRESET_IDS) {
      expect(messages.appearance.themePresets[presetId].name).toBeTruthy()
      expect(messages.appearance.themePresets[presetId].description).toBeTruthy()
    }
    for (const role of CUSTOM_THEME_EDITABLE_KEYS) {
      expect(messages.appearance.customTheme.roles[role]).toBeTruthy()
    }

    expect(messages.appearance.themeMode.options).toMatchObject({
      light: expect.any(String),
      dark: expect.any(String),
      system: expect.any(String),
    })
  })
})
