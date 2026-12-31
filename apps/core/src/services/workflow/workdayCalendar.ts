import Holidays from 'date-holidays'

/** Profile's working days use JavaScript weekdays: Sunday = 0, Monday = 1. */
export interface HolidayProfile {
  timezone?: string
  language?: string
  working_hours?: { days?: number[] }
  holidays?: { regions: string[] }
}

export interface RoutineHoliday {
  date: string
  name: string
  regions: string[]
}

export interface HolidayRegion {
  code: string
  name: string
  regions: Array<{ code: string; name: string }>
}

function calendarFor(code: string, language = 'de'): Holidays {
  if (code.split('-').length > 3)
    throw new Error('Die gewählte Feiertagsregion ist nicht verfügbar.')
  const [country, state, region] = code.split('-')
  const catalogue = new Holidays()
  if (!catalogue.getCountries(language)[country]) {
    throw new Error('Das gewählte Feiertagsland ist nicht verfügbar.')
  }
  if (state && !catalogue.getStates(country, language)?.[state]) {
    throw new Error('Die gewählte Feiertagsregion ist nicht verfügbar.')
  }
  if (region && !catalogue.getRegions(country, state, language)?.[region]) {
    throw new Error('Die gewählte Feiertagsregion ist nicht verfügbar.')
  }
  return new Holidays({ country, state, region }, { languages: [language], types: ['public'] })
}

export function holidayRegions(language = 'de'): HolidayRegion[] {
  const catalogue = new Holidays()
  return Object.entries(catalogue.getCountries(language)).map(([code, name]) => ({
    code,
    name,
    regions: Object.entries(catalogue.getStates(code, language) || {}).flatMap(
      ([state, stateName]) => [
        { code: `${code}-${state}`, name: stateName },
        ...Object.entries(catalogue.getRegions(code, state, language) || {}).map(
          ([region, regionName]) => ({
            code: `${code}-${state}-${region}`,
            name: `${stateName} · ${regionName}`,
          })
        ),
      ]
    ),
  }))
}

/** Uses the holiday package's own timezone data; UTC has no implied country. */
export function defaultRegionsForTimeZone(timeZone: string): string[] {
  if (['UTC', 'Etc/UTC', 'Etc/GMT', 'GMT'].includes(timeZone)) return []
  // Holiday data shares Zurich's clock with Liechtenstein. IANA zone.tab assigns
  // the selected Zurich zone to Switzerland; Vaduz is Liechtenstein's own zone.
  // https://data.iana.org/time-zones/tzdb/zone.tab
  if (timeZone === 'Europe/Zurich') return ['CH']
  if (timeZone === 'Europe/Vaduz') return ['LI']
  const catalogue = new Holidays()
  const countries = Object.keys(catalogue.getCountries())
  const matches = countries.filter((country) =>
    new Holidays(country).getTimezones().includes(timeZone)
  )
  return matches.length === 1 ? matches : []
}

export function regionsForProfile(profile: HolidayProfile): string[] {
  return profile.holidays?.regions ?? defaultRegionsForTimeZone(profile.timezone || 'Europe/Vienna')
}

/** Local calendar dates, inclusive at both ends, independent of the server timezone. */
export function holidaysFor(
  regions: string[],
  from: string,
  to: string,
  language = 'de'
): RoutineHoliday[] {
  if (!/^\d{4}-\d{2}-\d{2}$/u.test(from) || !/^\d{4}-\d{2}-\d{2}$/u.test(to) || from > to) {
    throw new Error('Der Zeitraum für die Feiertage ist ungültig.')
  }
  const result = new Map<string, RoutineHoliday>()
  for (const region of new Set(regions)) {
    const calendar = calendarFor(region, language)
    for (let year = Number(from.slice(0, 4)); year <= Number(to.slice(0, 4)); year += 1) {
      for (const holiday of calendar.getHolidays(year, language)) {
        const date = holiday.date.slice(0, 10)
        if (holiday.type !== 'public' || date < from || date > to) continue
        const key = `${date}:${holiday.name}`
        const existing = result.get(key)
        if (existing) existing.regions.push(region)
        else result.set(key, { date, name: holiday.name, regions: [region] })
      }
    }
  }
  return [...result.values()].sort(
    (left, right) => left.date.localeCompare(right.date) || left.name.localeCompare(right.name)
  )
}

export function isWorkday(date: string, profile: HolidayProfile): boolean {
  const weekday = new Date(`${date}T12:00:00Z`).getUTCDay()
  const days = profile.working_hours?.days ?? [1, 2, 3, 4, 5]
  return (
    days.includes(weekday) &&
    holidaysFor(regionsForProfile(profile), date, date, profile.language).length === 0
  )
}

/** month is 1–12. Null means the month contains no selected working day. */
export function firstWorkdayOfMonth(
  year: number,
  month: number,
  profile: HolidayProfile
): string | null {
  const lastDay = new Date(Date.UTC(year, month, 0)).getUTCDate()
  const prefix = `${year}-${String(month).padStart(2, '0')}`
  const holidays = new Set(
    holidaysFor(
      regionsForProfile(profile),
      `${prefix}-01`,
      `${prefix}-${lastDay}`,
      profile.language
    ).map((day) => day.date)
  )
  const days = profile.working_hours?.days ?? [1, 2, 3, 4, 5]
  for (let day = 1; day <= lastDay; day += 1) {
    const date = `${prefix}-${String(day).padStart(2, '0')}`
    if (days.includes(new Date(Date.UTC(year, month - 1, day)).getUTCDay()) && !holidays.has(date))
      return date
  }
  return null
}
