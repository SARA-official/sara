export function shortKeyDate(value: string, locale: string, timeZone?: string): string {
  const date = new Date(value)
  return Number.isNaN(date.getTime())
    ? value
    : new Intl.DateTimeFormat(locale === 'en' ? 'en-GB' : locale, {
        day: 'numeric',
        month: 'short',
        year: 'numeric',
        timeZone,
      }).format(date)
}

export function keyUsageAge(
  value: string,
  locale: string,
  timeZone?: string,
  now = Date.now()
): string {
  const seconds = Math.max(0, (now - Date.parse(value)) / 1000)
  if (!Number.isFinite(seconds)) return value
  if (seconds >= 7 * 86400) return shortKeyDate(value, locale, timeZone)
  const formatter = new Intl.RelativeTimeFormat(locale, { numeric: 'auto', style: 'short' })
  const compact = (text: string) =>
    locale.startsWith('en') ? text.replace(/hr\.?/g, 'h').replace(/min\./g, 'min') : text
  if (seconds < 3600) return compact(formatter.format(-Math.floor(seconds / 60), 'minute'))
  if (seconds < 86400) return compact(formatter.format(-Math.floor(seconds / 3600), 'hour'))
  return formatter.format(-Math.floor(seconds / 86400), 'day')
}

export function unusedKeyMonths(lastUsed: string | null, now = Date.now()): number | null {
  if (!lastUsed) return null
  const days = (now - Date.parse(lastUsed)) / 86400000
  return Number.isFinite(days) && days >= 30 ? Math.max(1, Math.round(days / 30)) : 0
}

export function compactMaskedKey(masked: string): string {
  return masked.replace(/[•*·]{2,}/g, '••••')
}
