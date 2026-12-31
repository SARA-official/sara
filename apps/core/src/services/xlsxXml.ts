/** Small readers for parsed SpreadsheetML nodes. */
export function toArray<T>(value: T | T[] | null | undefined): T[] {
  if (value == null) return []
  return Array.isArray(value) ? value : [value]
}

export function positiveInteger(value: any): number | null {
  const parsed = Number(value)
  return Number.isInteger(parsed) && parsed > 0 ? parsed : null
}

export function scalarSpreadsheetValue(value: any): string {
  if (value == null) return ''
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
    return String(value)
  }
  if (typeof value === 'object' && '#text' in value) return String(value['#text'] ?? '')
  return ''
}

export function collectSpreadsheetText(value: any): string {
  if (value == null) return ''
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
    return String(value)
  }
  if (Array.isArray(value)) return value.map((item) => collectSpreadsheetText(item)).join('')
  if (typeof value === 'object') {
    const direct = scalarSpreadsheetValue(value.t)
    if (direct) return direct
    return toArray(value.r)
      .map((item) => collectSpreadsheetText(item))
      .join('')
  }
  return ''
}
