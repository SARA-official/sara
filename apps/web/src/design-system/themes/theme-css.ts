import type { ThemePalette } from './tokens'

export const THEME_ROLE_TO_CSS_VARIABLE = {
  bgCanvas: '--sara-color-bg-canvas',
  bgPanel: '--sara-color-bg-panel',
  bgRecessed: '--sara-color-bg-recessed',
  bgSurface: '--sara-color-bg-surface',
  bgSurfaceRaised: '--sara-color-bg-surface-raised',
  bgControl: '--sara-color-bg-control',
  bgHover: '--sara-color-bg-hover',
  textPrimary: '--sara-color-text-primary',
  textSecondary: '--sara-color-text-secondary',
  textMuted: '--sara-color-text-muted',
  textMeta: '--sara-color-text-meta',
  textLink: '--sara-color-text-link',
  borderQuiet: '--sara-color-border-quiet',
  borderDefault: '--sara-color-border-default',
  borderStrong: '--sara-color-border-strong',
  actionPrimary: '--sara-color-action-primary',
  actionPrimaryHover: '--sara-color-action-primary-hover',
  actionPrimaryText: '--sara-color-action-primary-text',
  accentIndicator: '--sara-color-agent-accent',
  accentSurfaceSubtle: '--sara-color-bg-accent-subtle',
  accentSurfaceFocus: '--sara-color-bg-accent-focus',
  // Promoted roles: see the block comment on `ThemePalette` in ./tokens for why these eight moved
  // here from the base tokens (colors.light.css / colors.dark.css), which still define them as a
  // fallback for anything rendered before a `data-theme-preset` is known.
  bgSurfaceSubtle: '--sara-color-bg-surface-subtle',
  bgMuted: '--sara-color-bg-muted',
  bgInverse: '--sara-color-bg-inverse',
  textInverse: '--sara-color-text-inverse',
  borderFocus: '--sara-color-border-focus',
  actionPrimaryActive: '--sara-color-action-primary-active',
  selectionBg: '--sara-color-selection-bg',
  selectionText: '--sara-color-selection-text',
} as const satisfies Partial<Record<keyof ThemePalette, `--sara-color-${string}`>>

export type ThemeCssRole = keyof typeof THEME_ROLE_TO_CSS_VARIABLE
export type SemanticCssVariable = (typeof THEME_ROLE_TO_CSS_VARIABLE)[ThemeCssRole]
export type ThemeCssVariableMap = Readonly<Record<SemanticCssVariable, string>>

export function isSixDigitHexColor(value: unknown): value is `#${string}` {
  return typeof value === 'string' && /^#[0-9A-Fa-f]{6}$/u.test(value)
}

export function hexToHslChannels(hex: string): string {
  if (!isSixDigitHexColor(hex)) throw new Error('INVALID_HEX_COLOR')

  const red = Number.parseInt(hex.slice(1, 3), 16) / 255
  const green = Number.parseInt(hex.slice(3, 5), 16) / 255
  const blue = Number.parseInt(hex.slice(5, 7), 16) / 255
  const maximum = Math.max(red, green, blue)
  const minimum = Math.min(red, green, blue)
  const lightness = (maximum + minimum) / 2
  let hue = 0
  let saturation = 0

  if (maximum !== minimum) {
    const delta = maximum - minimum
    saturation = lightness > 0.5 ? delta / (2 - maximum - minimum) : delta / (maximum + minimum)
    if (maximum === red) hue = (green - blue) / delta + (green < blue ? 6 : 0)
    else if (maximum === green) hue = (blue - red) / delta + 2
    else hue = (red - green) / delta + 4
    hue /= 6
  }

  return `${Number((hue * 360).toFixed(1))} ${Number((saturation * 100).toFixed(1))}% ${Number((lightness * 100).toFixed(1))}%`
}

export function semanticVariablesFromPalette(palette: ThemePalette): ThemeCssVariableMap {
  return Object.fromEntries(
    Object.entries(THEME_ROLE_TO_CSS_VARIABLE).map(([role, variable]) => [
      variable,
      hexToHslChannels(palette[role as ThemeCssRole]),
    ])
  ) as Record<SemanticCssVariable, string>
}
