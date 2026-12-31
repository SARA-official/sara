type Window = { from: string; to: string }

export function compareChangeTime(left: string, right: string) {
  const milliseconds = Date.parse(left) - Date.parse(right)
  if (milliseconds !== 0) return milliseconds
  // Date.parse truncates to milliseconds. The source keysets retain PostgreSQL microseconds.
  const fraction = (value: string) => (value.match(/\.(\d+)/u)?.[1] ?? '').replace(/0+$/u, '')
  const a = fraction(left), b = fraction(right)
  return a < b ? -1 : a > b ? 1 : 0
}

const instant = (value: string | null | undefined): value is string =>
  !!value && /^\d{4}-\d\d-\d\dT\d\d:\d\d(?::\d\d(?:\.\d+)?)?(?:Z|[+-]\d\d:\d\d)$/.test(value) &&
  Number.isFinite(Date.parse(value)) && new Date(value.slice(0, 10) + 'T00:00:00Z').toISOString().startsWith(value.slice(0, 10))

/** Time only. Rows, authorization and pagination have their own coverage. Keep the original bounds, including offsets. */
export function changeWindow({ from, to }: Window, cut: string | null | undefined) {
  if (!instant(cut) || !instant(from) || !instant(to) || compareChangeTime(from, to) >= 0)
    return { cut: null, observed: null, pending: null }
  const started = compareChangeTime(cut, from) > 0, ended = compareChangeTime(cut, to) >= 0
  return { cut, observed: started ? { from, to: ended ? to : cut } : null,
    pending: ended ? null : { from: started ? cut : from, to } }
}

export type ChangeTiming = ReturnType<typeof changeWindow>
const interval = (range: Window) => '[' + range.from + ', ' + range.to + ')'
export function changeWindowNote(window: Window, timing?: ChangeTiming) {
  const requested = 'Requested ' + interval(window) + '. '
  if (!timing?.cut) return requested + 'Observation boundary unknown. Observed and pending time are unverified.'
  return requested + 'Read boundary ' + timing.cut + '. ' +
    (timing.observed ? 'Observed ' + interval(timing.observed) + '. ' : 'No time observed in this window. ') +
    (timing.pending ? 'Pending ' + interval(timing.pending) + '. Only a later read can cover this time.' : 'No pending time.')
}
