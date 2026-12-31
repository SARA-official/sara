/**
 * Whether a failed request never left this machine: its name was not found, or the connection to it,
 * including the TLS handshake, never opened. The egress layer marks such errors where they happen. A connection
 * that opened and broke later never counts, because the text may have arrived.
 */
const marks = new WeakMap<object, boolean>()

function* chain(error: unknown): Generator<Record<string, unknown>> {
  for (let current = error as any, depth = 0; current && typeof current === 'object' && depth < 8; current = current.cause, depth++) yield current
}

export function markNeverConnected(error: unknown, value: boolean): void {
  for (const entry of value ? [error] : chain(error)) if (entry && typeof entry === 'object') marks.set(entry, value)
}

export function neverConnected(error: unknown): boolean {
  for (const entry of chain(error)) {
    const mark = marks.get(entry)
    if (mark !== undefined) return mark
    if (entry.code === 'ENOTFOUND' || entry.code === 'EAI_AGAIN') return true
  }
  return false
}
