/**
 * While a card is dragged, a column scrolls by itself when the pointer is near its top or bottom
 * edge. `dragover` repeats about every 50ms even when the pointer is still, so one small step per
 * event gives a steady scroll without a timer to clean up.
 */

const EDGE = 56
const MAX_STEP = 18

export function autoScrollNearEdges(scroller: HTMLElement, clientY: number): void {
  if (scroller.scrollHeight <= scroller.clientHeight) return
  const rect = scroller.getBoundingClientRect()
  const fromTop = clientY - rect.top
  const fromBottom = rect.bottom - clientY
  if (fromTop < EDGE) {
    scroller.scrollTop -= Math.ceil(MAX_STEP * (1 - Math.max(fromTop, 0) / EDGE))
  } else if (fromBottom < EDGE) {
    scroller.scrollTop += Math.ceil(MAX_STEP * (1 - Math.max(fromBottom, 0) / EDGE))
  }
}
