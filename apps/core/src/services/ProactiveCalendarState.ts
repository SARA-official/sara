/** Only meaningful calendar fields establish continuity; sync timestamps never do. */
export function proactiveCalendarState(value: Record<string, unknown>): string | null {
  const starts = value.starts_at ?? value.start_time ?? value.start_date
  const ends = value.ends_at ?? value.end_time ?? value.end_date
  if (!Object.hasOwn(value, 'title') || !starts || !ends || !value.status || !Array.isArray(value.attendees)) return null
  if (typeof value.attendee_count === 'number' && value.attendee_count > value.attendees.length) return null
  const instant = (at: unknown) => {
    const text = String(at)
    // Keep the instant previously derived from node-postgres's local-midnight Date.
    const dateTime = typeof at === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(at) ? `${at}T00:00:00` : text
    return Number.isFinite(Date.parse(dateTime)) ? new Date(dateTime).toISOString() : text
  }
  const participants = value.attendees.map(item => {
    const row = item as Record<string, unknown>
    return JSON.stringify([row.email ?? null, row.name ?? null, row.response_status ?? null, row.is_organizer ?? false, row.is_self ?? false])
  }).sort()
  return JSON.stringify([value.title, instant(starts), instant(ends), value.status, participants])
}
