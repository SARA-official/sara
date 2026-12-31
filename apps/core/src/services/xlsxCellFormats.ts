/** Makes date, time and percent cells readable and names the currency. Every other number stays exactly as stored. */
import { toArray } from './xlsxXml'

export type XlsxCellFormat =
  | { kind: 'percent' }
  | { kind: 'currency'; sign: string }
  | { kind: 'temporal'; date: boolean; time: boolean; elapsed: 'h' | 'm' | 's' | null }

export interface XlsxCellFormats {
  /** Indexed by a cell's style attribute. */
  styles: Array<XlsxCellFormat | null>
  date1904: boolean
}

function temporal(date: boolean, time: boolean): XlsxCellFormat {
  return { kind: 'temporal', date, time, elapsed: null }
}

/** Format ids that styles.xml uses without declaring a format code (27..58 are the CJK dates). */
function builtinFormat(id: number): XlsxCellFormat | null {
  if (id === 9 || id === 10) return { kind: 'percent' }
  if ((id >= 14 && id <= 17) || (id >= 27 && id <= 31) || id === 36 ||
      (id >= 50 && id <= 54) || id === 57 || id === 58) return temporal(true, false)
  if ((id >= 18 && id <= 21) || (id >= 32 && id <= 35) || id === 45 || id === 47 ||
      id === 55 || id === 56) return temporal(false, true)
  if (id === 22) return temporal(true, true)
  if (id === 46) return { kind: 'temporal', date: false, time: true, elapsed: 'h' }
  return null
}

const CURRENCIES = new Set(Intl.supportedValuesOf('currency'))
/** The currency a number format prints beside the number: "€", [$€-407], [$CHF-807] or "EUR". Digits alone name none. */
function currencySign(code: string): string | null {
  const positive = code.split(';')[0]
  const tagged = /\[\$([^\]-]+)(?:-[^\]]*)?\]/.exec(positive)?.[1].trim()
  const printed = positive.replace(/\[[^\]]*\]/g, '')
  return tagged || /\p{Sc}/u.exec(printed)?.[0] || printed.match(/\b(?:[A-Z]{3}|Euro)\b/g)?.find((word) => word === 'Euro' || CURRENCIES.has(word)) || null
}

export function classifyXlsxFormatCode(code: string): XlsxCellFormat | null {
  // Only the first section (positive numbers) decides; literals and colour/locale tags do not.
  const bare = code.replace(/"[^"]*"|\\.|_.|\*./g, '').split(';')[0]
  const elapsed = /\[(h|m|s)+\]/i.exec(bare)?.[1].toLowerCase() as 'h' | 'm' | 's' | undefined
  const tokens = bare.replace(/\[[^\]]*\]/g, '').toLowerCase()
  if (tokens.includes('%')) return { kind: 'percent' }
  // Digit placeholders mean a number; the zeros of "ss.000" are fractions of a second.
  if (/[#?0]/.test(tokens.replace(/s\.0+/g, 's'))) {
    const sign = currencySign(code)
    return sign ? { kind: 'currency', sign } : null
  }
  if (elapsed) return { kind: 'temporal', date: false, time: true, elapsed }
  // Letters no date code uses: a word such as "Standard", not a date.
  if (/[cfiklnoqruvwxz]/.test(tokens)) return null
  const time = /[hs]/.test(tokens)
  const date = /[yd]/.test(tokens) || (!time && tokens.includes('m'))
  return date || time ? temporal(date, time) : null
}

export function parseXlsxCellFormats(parsedStyles: any, parsedWorkbook: any): XlsxCellFormats {
  const codes = new Map<number, string>()
  for (const format of toArray<any>(parsedStyles?.styleSheet?.numFmts?.numFmt)) {
    codes.set(Number(format?.['@_numFmtId']), String(format?.['@_formatCode'] ?? ''))
  }
  const styles = toArray<any>(parsedStyles?.styleSheet?.cellXfs?.xf).map((xf) => {
    const id = Number(xf?.['@_numFmtId'] ?? 0)
    const code = codes.get(id)
    return code === undefined ? builtinFormat(id) : classifyXlsxFormatCode(code)
  })
  const date1904 = ['1', 'true'].includes(String(parsedWorkbook?.workbook?.workbookPr?.['@_date1904'] ?? ''))
  return { styles, date1904 }
}

/** Only the date and time styles: percentages and numbers stay raw for callers that calculate. */
export function temporalFormats(formats: XlsxCellFormats | null): XlsxCellFormats | null {
  return formats && { ...formats, styles: formats.styles.map((style) => (style?.kind === 'temporal' ? style : null)) }
}

/** Moves the decimal point two places on the digits, so no binary rounding is introduced. */
function timesHundred(value: number): string {
  const [mantissa, exponent = '0'] = String(Math.abs(value)).split('e')
  const [whole, fraction = ''] = mantissa.split('.')
  let digits = whole + fraction
  let point = whole.length + Number(exponent) + 2
  if (point < 1) { digits = '0'.repeat(1 - point) + digits; point = 1 }
  digits = digits.padEnd(point, '0')
  const integer = digits.slice(0, point).replace(/^0+(?=\d)/, '')
  const rest = digits.slice(point)
  return `${value < 0 ? '-' : ''}${integer}${rest ? `.${rest}` : ''}`
}

const DAY_MS = 86_400_000
const pad = (value: number, width = 2) => String(value).padStart(width, '0')

function clock(ms: number, hours: number): string {
  const seconds = Math.floor(ms / 1000) % 60
  const millis = ms % 1000
  const tail = seconds || millis ? `:${pad(seconds)}${millis ? `.${pad(millis, 3)}` : ''}` : ''
  return `${pad(hours)}:${pad(Math.floor(ms / 60_000) % 60)}${tail}`
}

/** A part the format hides but the value carries (date or time of day) is shown, never dropped. */
function formatSerial(serial: number, format: Extract<XlsxCellFormat, { kind: 'temporal' }>, date1904: boolean): string | null {
  if (serial < 0) return null
  const total = Math.round(serial * DAY_MS)
  if (format.elapsed === 'h') return clock(total, Math.floor(total / 3_600_000))
  if (format.elapsed) return format.elapsed === 'm' ? `${total / 60_000} min` : `${total / 1000} s`
  const days = Math.floor(total / DAY_MS)
  const ms = total % DAY_MS
  const time = clock(ms, Math.floor(ms / 3_600_000))
  if (days === 0 && (!format.date || (!date1904 && ms > 0))) return time
  // The 1900 system counts a 29 February 1900 (serial 60) that never existed.
  if (!date1904 && (days === 0 || days === 60)) return null
  const epoch = date1904 ? Date.UTC(1904, 0, 1) : Date.UTC(1899, 11, days < 60 ? 31 : 30)
  const day = new Date(epoch + days * DAY_MS)
  if (!(day.getUTCFullYear() <= 9999)) return null
  const date = day.toISOString().slice(0, 10)
  return format.time || ms > 0 ? `${date} ${time}` : date
}

/** The readable form of a numeric cell, or the stored text when there is nothing to translate. */
export function formatXlsxNumber(raw: string, style: unknown, formats: XlsxCellFormats | null): string {
  const format = formats?.styles[Number(style ?? 0)]
  const value = Number(raw)
  if (!format || !raw.trim() || !Number.isFinite(value)) return raw
  if (format.kind === 'percent') return `${timesHundred(value)} %`
  if (format.kind === 'currency') return `${raw.trim()} ${format.sign}`
  return formatSerial(value, format, formats!.date1904) ?? raw
}
