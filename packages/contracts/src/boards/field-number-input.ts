import { boardNumericUnitFromConfig } from './entity-schema'

export function shiftDecimal(value: string, digits: number): string {
  if (digits === 0) return value
  const negative = value.startsWith('-')
  const unsigned = negative ? value.slice(1) : value
  const [whole = '0', fraction = ''] = unsigned.split('.')
  const padded = whole.padStart(digits + 1, '0')
  const cut = padded.length - digits
  const shifted = `${padded.slice(0, cut)}.${padded.slice(cut)}${fraction}`
  return `${negative ? '-' : ''}${shifted}`
}

export function minorUnitsFromDraft(value: string, scale: number): number | null {
  const match = /^(-?)(\d+)(?:\.(\d+))?$/u.exec(value.trim())
  if (!match || (match[3]?.length ?? 0) > scale) return null
  const amount = Number(`${match[1] ?? ''}${match[2] ?? '0'}${(match[3] ?? '').padEnd(scale, '0')}`)
  return Number.isSafeInteger(amount) ? amount : null
}

/** Read locale grouping without confusing German 5.000 with five. Canonical decimals remain usable. */
export function normalizeBoardNumberDraft(value: string, locale = 'en'): string | null {
  let text = value.trim().replace(/[\s\u00a0\u202f]/gu, '')
  const commaDecimal = new Intl.NumberFormat(locale).format(1.1).includes(',')
  if (commaDecimal) {
    if (text.includes(',')) {
      if (!/^[+-]?(?:\d{1,3}(?:\.\d{3})+|\d+)(?:,\d+)?$/u.test(text)) return null
      text = text.replace(/\./gu, '').replace(',', '.')
    } else if (/^[+-]?\d{1,3}(?:\.\d{3})+$/u.test(text)) text = text.replace(/\./gu, '')
  } else if (text.includes(',')) {
    if (!/^[+-]?\d{1,3}(?:,\d{3})+(?:\.\d+)?$/u.test(text)) return null
    text = text.replace(/,/gu, '')
  }
  return /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/u.test(text)
    ? text.replace(/^\+/u, '')
    : null
}

export function boardNumberFromDraft(
  value: string,
  locale = 'en',
  config: Record<string, unknown> = {},
  legacyScale?: number
): number | null {
  const normalized = normalizeBoardNumberDraft(
    config.format === 'percent' ? value.replace(/%\s*$/u, '') : value,
    locale
  )
  if (normalized === null) return null
  const unit = boardNumericUnitFromConfig(config)
  const scale = unit?.kind === 'minor_units' ? unit.scale : legacyScale
  const parsed =
    scale !== undefined && scale > 0 ? minorUnitsFromDraft(normalized, scale) : Number(normalized)
  if (parsed === null || !Number.isFinite(parsed)) return null
  return config.format === 'percent' && (parsed < 0 || parsed > 100) ? null : parsed
}

/** Human text uses the field's declared unit; it never introduces a second currency setting. */
export function boardNumberFromHumanValue(
  value: string,
  locale = 'en',
  config: Record<string, unknown> = {}
): number | null {
  const unit = boardNumericUnitFromConfig(config)
  if (unit === null) return null
  const format = config.format ?? (unit.kind === 'minor_units' ? 'currency' : 'plain')
  let text = value.trim()
  if (format === 'percent') {
    text = text.replace(/(?:%|Prozent|percent)\s*$/iu, '').trim()
  } else if (format === 'currency') {
    const currency = unit.kind === 'minor_units' ? unit.currency : 'EUR'
    const suffix = currency === 'EUR' ? '(?:EUR|Euro|Euros|€)' : currency
    text = text.replace(new RegExp(`${suffix}\\s*$`, 'iu'), '').trim()
  }
  try {
    return boardNumberFromDraft(text, locale, config)
  } catch {
    return null
  }
}
