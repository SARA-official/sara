import { boardNumericUnitFromConfig, shiftDecimal } from '@sara/contracts'
export { shiftDecimal, minorUnitsFromDraft, normalizeBoardNumberDraft, boardNumberFromDraft } from '@sara/contracts'

/** One display path for stored numbers; numeric_unit remains the storage authority. */
export function formatBoardFieldNumber(
  locale: string,
  value: number,
  config: Record<string, unknown> = {}
): string {
  const unit = boardNumericUnitFromConfig(config)
  const format = config.format ?? (unit?.kind === 'minor_units' ? 'currency' : 'plain')
  const amount =
    unit?.kind === 'minor_units' ? shiftDecimal(String(value), unit.scale) : String(value)
  const decimals =
    typeof config.decimals === 'number' ? config.decimals : format === 'currency' ? 2 : undefined
  // Match the agreed German/Austrian UI reference (dot grouping, comma decimals).
  const displayLocale = locale.toLowerCase().startsWith('de-at') ? 'de-DE' : locale
  // ECMA-402 accepts decimal strings exactly; avoid losing a cent during unit conversion.
  const text = new Intl.NumberFormat(
    displayLocale,
    decimals === undefined
      ? {}
      : {
          minimumFractionDigits: decimals,
          maximumFractionDigits: decimals,
        }
  ).format(amount as unknown as number)
  return format === 'currency' && unit?.kind === 'minor_units'
    ? `${text} ${unit.currency}`
    : format === 'percent'
      ? `${text} %`
      : text
}

export function boardPhoneHref(value: string): string {
  return `tel:${value.trim().replace(/\s/gu, '')}`
}
