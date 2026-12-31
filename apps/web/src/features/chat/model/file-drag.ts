/**
 * Whether a drag is a file drag, and how deep inside the drop target the pointer is.
 *
 * Both are pure so the two ways this goes wrong are provable without a browser:
 *
 * - **A drag that carries text is not a file drag.** Dragging a selection out of the conversation
 *   must keep the browser's own behaviour, so the overlay never appears for it and no `drop` is
 *   swallowed. `Files` in `dataTransfer.types` is the browser's own answer; the file list itself is
 *   empty until the drop, so it cannot decide the earlier events.
 * - **Crossing a child must not flicker the overlay.** `dragenter`/`dragleave` fire per element, so
 *   moving from the column into the composer inside it reports a leave for the column. Counting the
 *   enters against the leaves is what keeps the overlay standing: it goes only when the count
 *   reaches zero, which is the pointer leaving the pane itself.
 *
 * The count never goes below zero — a leave without a matching enter (a drag that started outside
 * the window, or one the browser ended with `dragend` elsewhere) must not wedge the overlay on.
 */

/** The drag data type a browser reports while files are being dragged. */
const DRAGGED_FILE_TYPE = 'Files'

export function dragCarriesFiles(
  types: readonly string[] | ArrayLike<string> | null | undefined
): boolean {
  if (!types) return false
  for (let index = 0; index < types.length; index += 1) {
    if (types[index] === DRAGGED_FILE_TYPE) return true
  }
  return false
}

/** `enter` counts one element deeper, `leave` one back out, clamped at zero. */
export function nextFileDragDepth(current: number, event: 'enter' | 'leave'): number {
  if (event === 'enter') return current + 1
  return Math.max(0, current - 1)
}

/** True while the pointer is inside the drop target with files. Drives the overlay. */
export function isFileDragActive(depth: number): boolean {
  return depth > 0
}
