type WeekdaySources = { owner_instruction: string; counterpart_message: string }
type WeekdayValidation = {
  status: 'unrestricted' | 'restricted' | 'unknown'
  days: number[]
  evidence: unknown[]
  errors: string[]
}

const record = (value: unknown): Record<string, unknown> | null =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null
const escape = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
const normalized = (value: string, locale: string) => value.normalize('NFKC')
  .toLocaleLowerCase(locale).replace(/\s+/gu, ' ').trim()
const dayLabel = (value: string, locale: string) => normalized(value, locale).replace(/[\p{P}\p{S}]+$/gu, '').trimEnd()

/** Validate the model's source-bound day data; never infer scheduling intent from prose. */
export function validateAppointmentWeekdays(value: unknown, sources: WeekdaySources): WeekdayValidation {
  const input = record(value)
  const evidence = Array.isArray(input?.constraints) ? input.constraints : value === undefined ? [] : [value]
  const unknown = (errors: string[]): WeekdayValidation => ({ status: 'unknown', days: [], evidence, errors })
  if (!input || input.status === 'unknown') return unknown(['Weekday constraints could not be established.'])
  if (!Array.isArray(input.constraints)) return unknown(['Weekday constraints must be an array.'])
  if (input.status === 'unrestricted') return input.constraints.length === 0
    ? { status: 'unrestricted', days: [], evidence, errors: [] }
    : unknown(['Unrestricted weekday availability cannot include restrictions.'])
  if (input.status !== 'restricted' || input.constraints.length === 0)
    return unknown(['Restricted weekday availability requires source-bound constraints.'])

  const errors: string[] = []
  let allowed = new Set([0, 1, 2, 3, 4, 5, 6])
  for (const [index, raw] of input.constraints.entries()) {
    const item = record(raw), path = `constraints[${index}]`
    if (!item) { errors.push(`${path} must be an object.`); continue }
    const source = item.source === 'owner_instruction' || item.source === 'counterpart_message' ? item.source : null
    if (!source || typeof item.quote !== 'string' || !item.quote.trim() || !sources[source].includes(item.quote)) {
      errors.push(`${path} does not quote its exact authorized source.`)
      continue
    }
    if (typeof item.locale !== 'string' || !item.locale.trim()) {
      errors.push(`${path}.locale must identify the quoted weekday language.`)
      continue
    }
    let locale: string
    try {
      const canonical = Intl.getCanonicalLocales(item.locale)[0]
      if (!canonical || Intl.DateTimeFormat.supportedLocalesOf([canonical]).length === 0) throw new Error('Unsupported locale')
      locale = canonical
    } catch { errors.push(`${path}.locale is unsupported.`); continue }
    if (!Array.isArray(item.days) || item.days.length === 0) {
      errors.push(`${path}.days must contain explicit weekday data.`)
      continue
    }

    const days = new Set<number>()
    for (const [dayIndex, rawDay] of item.days.entries()) {
      const day = record(rawDay), dayPath = `${path}.days[${dayIndex}]`
      if (!day || typeof day.weekday !== 'number' || !Number.isInteger(day.weekday) || day.weekday < 0 || day.weekday > 6 ||
          typeof day.label !== 'string' || !day.label.trim()) {
        errors.push(`${dayPath} must name one weekday from 0 through 6.`)
        continue
      }
      const label = dayLabel(day.label, locale)
      const date = new Date(Date.UTC(2026, 10, 1 + day.weekday)) // Sunday is 0, as in the calendar reader.
      const labels = (['long', 'short'] as const).map(weekday =>
        dayLabel(new Intl.DateTimeFormat(locale, { weekday, timeZone: 'UTC' }).format(date), locale))
      const inQuote = label && new RegExp(`(?<![\\p{L}\\p{N}\\p{M}\\p{Pc}])${escape(label)}(?![\\p{L}\\p{N}\\p{M}\\p{Pc}])`, 'u')
        .test(normalized(item.quote, locale))
      // German recurring weekday forms append -s (Dienstags, Donnerstags).
      // This normalizes quoted day data; it never infers a workflow or a restriction.
      const matchesDay = labels.includes(label) || (locale.split('-')[0] === 'de' &&
        labels.some(base => `${base}s` === label))
      if (!matchesDay || !inQuote) {
        errors.push(`${dayPath} does not bind its weekday number to a quoted localized label.`)
        continue
      }
      days.add(day.weekday)
    }
    allowed = new Set([...allowed].filter(day => days.has(day)))
  }
  return errors.length ? unknown(errors)
    : { status: 'restricted', days: [...allowed], evidence, errors: [] }
}
