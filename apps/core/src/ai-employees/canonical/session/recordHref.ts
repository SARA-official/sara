const PLACES: Record<string, string> = { contact: '/contacts/', person: '/contacts/', company: '/companies/', note: '/notes?note=', task: '/tasks?task=', calendar_event: '/calendar?eventId=', board: '/boards/', initiative: '/initiatives/' }
/** Where the app shows a record. */
export function recordHref(ref: string): string | undefined {
  const [kind, id] = ref.split(':')
  return kind && /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(id ?? '') && PLACES[kind] ? PLACES[kind] + id : undefined
}

/** The record an address of the app shows. */
export function recordAt(href: string): string | undefined {
  const found = Object.entries(PLACES).find(([, place]) => href.startsWith(place))
  const ref = found && found[0] + ':' + href.slice(found[1].length)
  return ref && recordHref(ref) ? ref : undefined
}
