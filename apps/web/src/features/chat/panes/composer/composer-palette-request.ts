/**
 * A request from outside the composer to open its command palette (the Today phone field's ⌘ door).
 * The companion's composer may not be mounted yet when the request is made, so it is remembered until
 * the composer consumes it on mount, and announced with an event for a composer that is already there.
 */
const EVENT = 'sara:composer-palette-request'
let pending = false

export function requestComposerPalette(): void {
  pending = true
  window.dispatchEvent(new Event(EVENT))
}

/** Called by the composer: returns true once if a request is waiting. */
export function consumeComposerPaletteRequest(): boolean {
  const waiting = pending
  pending = false
  return waiting
}

export function onComposerPaletteRequest(listener: () => void): () => void {
  window.addEventListener(EVENT, listener)
  return () => window.removeEventListener(EVENT, listener)
}
