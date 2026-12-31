'use client'

import * as React from 'react'

import {
  BUILT_IN_THEME_PRESET_IDS,
  ROOT_ATTRIBUTE,
  type BuiltInThemePresetId,
} from '@sara/contracts/src/appearance-preferences'

import styles from './design-system-preview.module.css'
import type { PreviewLocale } from './preview-copy'

export type ReviewMode = 'light' | 'dark'

export interface ThemeReviewRootState {
  preset: BuiltInThemePresetId
  mode: ReviewMode
  density: string
  contrast: string
  textScale: string
  readingSpacing: string
  reducedMotion: string
}

const REVIEW_COPY = {
  en: {
    legend: 'Theme preset',
    modeLegend: 'Colour mode',
    hint: 'Applied to the document root, the same way the app sets it, so portalled layers follow.',
    light: 'Light',
    dark: 'Dark',
  },
  de: {
    legend: 'Theme-Preset',
    modeLegend: 'Farbmodus',
    hint: 'Wird wie in der App auf das Dokument-Root gesetzt, damit auch Overlays folgen.',
    light: 'Hell',
    dark: 'Dunkel',
  },
} as const

const ATTRIBUTES = [
  ROOT_ATTRIBUTE.themePreset,
  ROOT_ATTRIBUTE.density,
  ROOT_ATTRIBUTE.contrast,
  ROOT_ATTRIBUTE.textScale,
  ROOT_ATTRIBUTE.readingSpacing,
  ROOT_ATTRIBUTE.reducedMotion,
] as const

/**
 * Apply the preview selection to <html> exactly like appearance-bootstrap-script does (attributes plus the
 * `dark` class and colour-scheme), because the generated theme CSS is keyed on `:root[data-theme-preset]` and
 * `:root.dark[...]`. Portalled primitives (Dialog, Sheet, Popover, Select, Tooltip, DropdownMenu) render under
 * <body>, so only the root carries their theme, density and text scale. The previous root state is restored
 * when the preview unmounts, so the app's own theming is never changed.
 */
export function useThemeReviewRoot(state: ThemeReviewRootState): void {
  const saved = React.useRef<{
    attributes: Array<[string, string | null]>
    dark: boolean
    colorScheme: string
  } | null>(null)

  React.useEffect(() => {
    const root = document.documentElement
    if (!saved.current) {
      saved.current = {
        attributes: ATTRIBUTES.map((name) => [name, root.getAttribute(name)]),
        dark: root.classList.contains('dark'),
        colorScheme: root.style.colorScheme,
      }
    }
    root.setAttribute(ROOT_ATTRIBUTE.themePreset, state.preset)
    root.setAttribute(ROOT_ATTRIBUTE.density, state.density)
    root.setAttribute(ROOT_ATTRIBUTE.contrast, state.contrast)
    root.setAttribute(ROOT_ATTRIBUTE.textScale, state.textScale)
    root.setAttribute(ROOT_ATTRIBUTE.readingSpacing, state.readingSpacing)
    root.setAttribute(ROOT_ATTRIBUTE.reducedMotion, state.reducedMotion)
    root.classList.toggle('dark', state.mode === 'dark')
    root.style.colorScheme = state.mode
  }, [state])

  React.useEffect(
    () => () => {
      const root = document.documentElement
      const previous = saved.current
      if (!previous) return
      for (const [name, value] of previous.attributes) {
        if (value === null) root.removeAttribute(name)
        else root.setAttribute(name, value)
      }
      root.classList.toggle('dark', previous.dark)
      root.style.colorScheme = previous.colorScheme
      saved.current = null
    },
    [],
  )
}

function presetLabel(id: string): string {
  return id.replace(/-/g, ' ')
}

export function ThemeReviewControls({
  locale,
  preset,
  mode,
  onPresetChange,
  onModeChange,
}: {
  locale: PreviewLocale
  preset: BuiltInThemePresetId
  mode: ReviewMode
  onPresetChange: (preset: BuiltInThemePresetId) => void
  onModeChange: (mode: ReviewMode) => void
}) {
  const copy = REVIEW_COPY[locale]
  return (
    <>
      <fieldset className={styles.choiceControl}>
        <legend>{copy.legend}</legend>
        <div className={styles.choiceList}>
          {BUILT_IN_THEME_PRESET_IDS.map((id) => (
            <label key={id} className={styles.choice}>
              <input
                type="radio"
                name="preview-theme-preset"
                value={id}
                checked={preset === id}
                onChange={() => onPresetChange(id)}
              />
              <span>{presetLabel(id)}</span>
            </label>
          ))}
        </div>
        <small>{copy.hint}</small>
      </fieldset>
      <fieldset className={styles.choiceControl}>
        <legend>{copy.modeLegend}</legend>
        <div className={styles.choiceList}>
          {(['light', 'dark'] as const).map((value) => (
            <label key={value} className={styles.choice}>
              <input
                type="radio"
                name="preview-color-mode"
                value={value}
                checked={mode === value}
                onChange={() => onModeChange(value)}
              />
              <span>{copy[value]}</span>
            </label>
          ))}
        </div>
      </fieldset>
    </>
  )
}
