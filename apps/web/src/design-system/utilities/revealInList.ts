/**
 * Brings an item of a sideways scrolling row (tabs, segments) into view by moving the row only. `scrollIntoView` also
 * scrolls every ancestor, so a tab row further down pulled the whole page to itself on load. Never moves the focus.
 */
export function revealInList(list: HTMLElement | null | undefined, item: HTMLElement | null | undefined): void {
  if (!list || !item || list.scrollWidth <= list.clientWidth) return
  const frame = list.getBoundingClientRect()
  const box = item.getBoundingClientRect()
  if (box.left < frame.left) list.scrollLeft += box.left - frame.left
  else if (box.right > frame.right) list.scrollLeft += box.right - frame.right
}

/**
 * Reveals the item now and again whenever the row or one of its items changes its width (a web font, a count, a turned
 * phone), until the reader moves the row. Returns the cleanup for an effect.
 */
export function keepInList(list: HTMLElement | null | undefined, item: HTMLElement | null | undefined): () => void {
  revealInList(list, item)
  if (!list || !item || typeof ResizeObserver === 'undefined') return () => undefined
  const observer = new ResizeObserver(() => revealInList(list, item))
  observer.observe(list)
  for (const child of list.children) observer.observe(child)
  const stop = () => {
    observer.disconnect()
    for (const type of ['wheel', 'touchstart', 'pointerdown'] as const) list.removeEventListener(type, stop)
  }
  for (const type of ['wheel', 'touchstart', 'pointerdown'] as const) list.addEventListener(type, stop, { passive: true })
  return stop
}
