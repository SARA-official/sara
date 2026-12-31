import { DEFAULT_UI_LOCALE, type UiLocale } from './locale'

/**
 * Accessibility preferences currently have no dedicated backend columns. They are persisted as
 * client-side contract data in `user_preferences.additional_preferences`; schema work belongs to
 * its owning migration milestone.
 */

export const THEME_MODES = ['light', 'dark', 'system'] as const
export type ThemeMode = (typeof THEME_MODES)[number]
export const SHIPPED_THEME = 'light' as const

export function resolveShippedTheme(_preference: ThemeMode): typeof SHIPPED_THEME {
  return SHIPPED_THEME
}

export const BUILT_IN_THEME_PRESET_IDS = [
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

export type BuiltInThemePresetId = (typeof BUILT_IN_THEME_PRESET_IDS)[number]
export type ThemePresetSelection = BuiltInThemePresetId | 'custom'

export interface UserCustomTheme {
  version: 1
  name: string
  basePresetId: BuiltInThemePresetId
  light: Record<string, string>
  dark: Record<string, string>
  updatedAt: string
}

export const DENSITY_MODES = ['comfortable', 'compact'] as const
export type DensityMode = (typeof DENSITY_MODES)[number]

export const LEGACY_DENSITY_VALUES = ['spacious'] as const
export type LegacyDensityValue = (typeof LEGACY_DENSITY_VALUES)[number]

export function normalizeDensity(value: unknown): DensityMode {
  return value === 'compact' ? 'compact' : 'comfortable'
}

export const CONTRAST_MODES = ['normal', 'high'] as const
export type ContrastMode = (typeof CONTRAST_MODES)[number]

export const TEXT_SCALES = ['normal', 'large', 'x-large'] as const
export type TextScale = (typeof TEXT_SCALES)[number]

export const READING_SPACINGS = ['normal', 'increased'] as const
export type ReadingSpacing = (typeof READING_SPACINGS)[number]

export const REDUCED_MOTION_MODES = ['system', 'always'] as const
export type ReducedMotionMode = (typeof REDUCED_MOTION_MODES)[number]

export interface AppearancePreferences {
  theme: ThemeMode
  density: DensityMode
  ui_locale: UiLocale
}

export interface A11yPreferences {
  contrastMode: ContrastMode
  textScale: TextScale
  readingSpacing: ReadingSpacing
  reducedMotion: ReducedMotionMode
}

export const DEFAULT_APPEARANCE: AppearancePreferences = {
  theme: 'system',
  density: 'comfortable',
  ui_locale: DEFAULT_UI_LOCALE,
}

export const DEFAULT_A11Y: A11yPreferences = {
  contrastMode: 'normal',
  textScale: 'normal',
  readingSpacing: 'normal',
  reducedMotion: 'system',
}

export const ROOT_ATTRIBUTE = {
  themePreset: 'data-theme-preset',
  density: 'data-density',
  contrast: 'data-contrast',
  textScale: 'data-text-scale',
  readingSpacing: 'data-reading-spacing',
  reducedMotion: 'data-reduced-motion',
} as const
