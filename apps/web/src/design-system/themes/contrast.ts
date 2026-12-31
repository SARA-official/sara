import { isSixDigitHexColor } from './theme-css'
import type { ThemePalette } from './tokens'

export type ContrastPair =
  | 'action-text-on-primary-action'
  | 'inverse-text-on-inverse-surface'
  | 'link-text-on-canvas'
  | 'muted-text-on-canvas'
  | 'primary-text-on-canvas'
  | 'primary-text-on-surface'
  | 'secondary-text-on-canvas'
  | 'selection-text-on-selection-surface'

export interface ContrastFailure {
  pair: ContrastPair
  ratio: number
  required: number
}

export interface ThemeContrastResult {
  errors: readonly ContrastFailure[]
  ok: boolean
  warnings: readonly ContrastFailure[]
}

const REQUIRED_NORMAL_TEXT_RATIO = 4.5

/*
 * Status colours (info, success, warning, danger) are global tokens, not per-preset or custom-theme
 * roles (decided 2026-11-11), so `checkThemeContrast` does not test them. These are the
 * minimum ratios the global palette in tokens/colors.{light,dark}.css was approved against.
 */
export const STATUS_MIN_CONTRAST = {
  textOnBg: 7,
  iconLight: 3,
  iconDark: 4.5,
  onSolidOnSolid: 4.5,
} as const

function linearChannel(channel: number): number {
  const scaled = channel / 255
  return scaled <= 0.04045 ? scaled / 12.92 : ((scaled + 0.055) / 1.055) ** 2.4
}

export function relativeLuminance(hex: string): number {
  if (!isSixDigitHexColor(hex)) throw new Error('INVALID_HEX_COLOR')
  const red = linearChannel(Number.parseInt(hex.slice(1, 3), 16))
  const green = linearChannel(Number.parseInt(hex.slice(3, 5), 16))
  const blue = linearChannel(Number.parseInt(hex.slice(5, 7), 16))
  return 0.2126 * red + 0.7152 * green + 0.0722 * blue
}

export function contrastRatio(first: string, second: string): number {
  const lighter = Math.max(relativeLuminance(first), relativeLuminance(second))
  const darker = Math.min(relativeLuminance(first), relativeLuminance(second))
  return (lighter + 0.05) / (darker + 0.05)
}

function evaluatePair(
  pair: ContrastPair,
  foreground: string,
  background: string,
  required = REQUIRED_NORMAL_TEXT_RATIO
): ContrastFailure | null {
  const ratio = contrastRatio(foreground, background)
  return ratio < required ? { pair, ratio: Number(ratio.toFixed(2)), required } : null
}

export function checkThemeContrast(palette: ThemePalette): ThemeContrastResult {
  const errors = [
    evaluatePair('primary-text-on-canvas', palette.textPrimary, palette.bgCanvas),
    evaluatePair('primary-text-on-surface', palette.textPrimary, palette.bgSurface),
    evaluatePair('action-text-on-primary-action', palette.actionPrimaryText, palette.actionPrimary),
    evaluatePair('secondary-text-on-canvas', palette.textSecondary, palette.bgCanvas),
    evaluatePair('link-text-on-canvas', palette.textLink, palette.bgCanvas),
    // The two pairs newly promoted to per-preset roles that actually pair text on a background;
    // the other six (bgSurfaceSubtle, bgMuted, borderFocus, actionPrimaryActive) are surfaces and
    // a border, not text, so they have no contrast pair here — same as every other border/surface
    // role above (borderDefault, borderStrong, bgHover, ... are not checked here either).
    evaluatePair('selection-text-on-selection-surface', palette.selectionText, palette.selectionBg),
    evaluatePair('inverse-text-on-inverse-surface', palette.textInverse, palette.bgInverse),
  ].filter((failure): failure is ContrastFailure => failure !== null)
  const warnings = [
    evaluatePair('muted-text-on-canvas', palette.textMuted, palette.bgCanvas),
  ].filter((failure): failure is ContrastFailure => failure !== null)

  return { errors, ok: errors.length === 0, warnings }
}
