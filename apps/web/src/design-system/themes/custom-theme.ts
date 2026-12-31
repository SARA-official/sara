import {
  CUSTOM_THEME_EDITABLE_KEYS,
  getBuiltInThemePreset,
  isBuiltInThemePresetId,
  type CustomThemeEditableKey,
  type ThemePalette,
  type UserCustomTheme,
} from './tokens'
import {
  isSixDigitHexColor,
  semanticVariablesFromPalette,
  type ThemeCssVariableMap,
} from './theme-css'

export type ThemeMode = 'light' | 'dark'

export interface CustomThemeValidationError {
  code:
    | 'INVALID_BASE_PRESET'
    | 'INVALID_COLOR'
    | 'INVALID_NAME'
    | 'INVALID_SHAPE'
    | 'INVALID_UPDATED_AT'
    | 'INVALID_VERSION'
    | 'UNKNOWN_ROLE'
  path: string
}

export interface SanitizedThemeOverrides {
  errors: readonly CustomThemeValidationError[]
  value: Partial<Pick<ThemePalette, CustomThemeEditableKey>>
}

export interface SanitizedUserCustomTheme {
  errors: readonly CustomThemeValidationError[]
  value: UserCustomTheme | null
}

const EDITABLE_KEY_SET = new Set<string>(CUSTOM_THEME_EDITABLE_KEYS)
const CUSTOM_THEME_NAME_MAX_LENGTH = 64

export function sanitizeCustomThemeName(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const name = value.trim()
  if (name.length === 0 || name.length > CUSTOM_THEME_NAME_MAX_LENGTH) return null
  if (/\p{Cc}/u.test(name)) return null
  return name
}

export function sanitizeThemeOverrides(
  input: unknown,
  path = 'overrides'
): SanitizedThemeOverrides {
  const errors: CustomThemeValidationError[] = []
  const value: Partial<Pick<ThemePalette, CustomThemeEditableKey>> = {}

  if (typeof input !== 'object' || input === null || Array.isArray(input)) {
    return { errors: [{ code: 'INVALID_SHAPE', path }], value }
  }

  for (const [key, color] of Object.entries(input)) {
    if (!EDITABLE_KEY_SET.has(key)) {
      errors.push({ code: 'UNKNOWN_ROLE', path: `${path}.${key}` })
      continue
    }
    if (!isSixDigitHexColor(color)) {
      errors.push({ code: 'INVALID_COLOR', path: `${path}.${key}` })
      continue
    }
    value[key as CustomThemeEditableKey] = color
  }

  return { errors, value }
}

export function sanitizeUserCustomTheme(input: unknown): SanitizedUserCustomTheme {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) {
    return { errors: [{ code: 'INVALID_SHAPE', path: 'customTheme' }], value: null }
  }

  const candidate = input as Record<string, unknown>
  const errors: CustomThemeValidationError[] = []
  const name = sanitizeCustomThemeName(candidate.name)
  const light = sanitizeThemeOverrides(candidate.light, 'customTheme.light')
  const dark = sanitizeThemeOverrides(candidate.dark, 'customTheme.dark')
  errors.push(...light.errors, ...dark.errors)

  if (candidate.version !== 1) errors.push({ code: 'INVALID_VERSION', path: 'customTheme.version' })
  if (name === null) errors.push({ code: 'INVALID_NAME', path: 'customTheme.name' })
  if (!isBuiltInThemePresetId(candidate.basePresetId)) {
    errors.push({ code: 'INVALID_BASE_PRESET', path: 'customTheme.basePresetId' })
  }
  if (
    typeof candidate.updatedAt !== 'string' ||
    !Number.isFinite(Date.parse(candidate.updatedAt))
  ) {
    errors.push({ code: 'INVALID_UPDATED_AT', path: 'customTheme.updatedAt' })
  }

  const hasStructuralError = errors.some(({ code }) =>
    [
      'INVALID_BASE_PRESET',
      'INVALID_NAME',
      'INVALID_SHAPE',
      'INVALID_UPDATED_AT',
      'INVALID_VERSION',
    ].includes(code)
  )
  if (hasStructuralError || name === null || !isBuiltInThemePresetId(candidate.basePresetId)) {
    return { errors, value: null }
  }

  return {
    errors,
    value: {
      version: 1,
      name,
      basePresetId: candidate.basePresetId,
      light: light.value,
      dark: dark.value,
      updatedAt: candidate.updatedAt as string,
    },
  }
}

export function resolveUserTheme(customTheme: UserCustomTheme, mode: ThemeMode): ThemePalette {
  const base = getBuiltInThemePreset(customTheme.basePresetId)[mode]
  const overrides = sanitizeThemeOverrides(customTheme[mode]).value
  return { ...base, ...overrides }
}

export function resolveCustomThemeCssVariables(
  customTheme: UserCustomTheme,
  mode: ThemeMode
): ThemeCssVariableMap {
  return semanticVariablesFromPalette(resolveUserTheme(customTheme, mode))
}
