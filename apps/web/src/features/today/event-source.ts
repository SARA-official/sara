/**
 * Event provenance and the viewer's own answer, as Core sends them on Today events and on
 * /api/calendar/events (10.78 T1). Declared locally and read structurally: the web build does not
 * depend on the contracts package carrying the T1 fields, and an event without them is simply
 * "no information" (nothing is drawn, nothing is invented).
 */
export type OwnResponseStatus = 'accepted' | 'tentative' | 'needsAction' | 'declined' | 'unknown'

export interface EventSourceView {
  provider: string | null
  account_label: string | null
  account_email: string | null
  calendar_name: string | null
}

export interface EventMeta {
  source?: EventSourceView | null
  own_response_status?: OwnResponseStatus | null
}

/** Strongest answer wins when copies of one event exist: accepted > tentative > needsAction > declined. */
const STRENGTH: Record<OwnResponseStatus, number> = { accepted: 4, tentative: 3, needsAction: 2, declined: 1, unknown: 0 }

export function strongestStatus(
  a: OwnResponseStatus | null | undefined,
  b: OwnResponseStatus | null | undefined
): OwnResponseStatus | null {
  if (!a) return b ?? null
  if (!b) return a
  return STRENGTH[b] > STRENGTH[a] ? b : a
}

export function eventMeta(event: unknown): EventMeta {
  const e = event as EventMeta | null
  return { source: e?.source ?? null, own_response_status: e?.own_response_status ?? null }
}

export const isDeclined = (status: OwnResponseStatus | null | undefined) => status === 'declined'

/** Tags only for answers that change how the event reads; accepted and no-self events stay untagged. */
export type StatusTag = 'open' | 'tentative' | 'declined'
export function statusTag(status: OwnResponseStatus | null | undefined): StatusTag | null {
  if (status === 'needsAction') return 'open'
  if (status === 'tentative') return 'tentative'
  if (status === 'declined') return 'declined'
  return null
}

/** The account the event comes from: label, else address, else the calendar's name; null when nothing is known. */
export function accountText(source: EventSourceView | null | undefined): string | null {
  return source?.account_label || source?.account_email || source?.calendar_name || null
}

const norm = (value: string) => value.trim().replace(/\s+/gu, ' ').toLowerCase()

/**
 * An overlap is not a collision when one of its two bars is an event the viewer declined. Bars are
 * matched to events by label and time, because the saved overlap carries no event id.
 */
export function overlapIsDeclined(
  bars: ReadonlyArray<{ label: string; start: number; end: number }>,
  events: ReadonlyArray<{ label: string; start: number; end: number; own_response_status?: OwnResponseStatus | null }>
): boolean {
  return bars.some((bar) =>
    events.some(
      (event) =>
        event.own_response_status === 'declined' &&
        norm(event.label) === norm(bar.label) &&
        event.start === bar.start &&
        event.end === bar.end
    )
  )
}
