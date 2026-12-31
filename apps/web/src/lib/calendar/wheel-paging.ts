/**
 * Horizontal trackpad paging: a two-finger swipe on a Mac trackpad arrives as a stream of
 * `wheel` events with a dominant `deltaX`, and a momentum tail after the fingers lift. One
 * gesture must page exactly once, and the next gesture must be accepted the moment it starts.
 *
 * There is no cooldown. The stream is summed until it crosses a threshold and pages once; after
 * that only the rest of THAT gesture is ignored — samples in the same direction that keep
 * decaying. A new gesture is recognised by its shape instead of by waiting: a change of
 * direction, a magnitude that rises again after the tail has decayed, or a pause in the stream.
 * Pure, so the arithmetic is testable without a DOM.
 */

export const WHEEL_PAGE_THRESHOLD_PX = 100
/** A pause this long ends a gesture: the next sample starts a new one. */
export const WHEEL_GESTURE_GAP_MS = 120
/** deltaX must beat deltaY by this factor, so diagonal scrolling in a time grid stays a scroll. */
export const WHEEL_DOMINANCE = 1.5
/** A tail counts as decayed once it has fallen to this share of the gesture's peak. */
export const WHEEL_DECAY_RATIO = 0.5
/** After decay, a sample this many times the tail's floor (and RISE_PX above it) is a new swipe. */
export const WHEEL_RISE_RATIO = 2
export const WHEEL_RISE_PX = 10
/** A sample against the spent gesture's direction must be at least this large to count. */
export const WHEEL_REVERSAL_MIN_PX = 3

const LINE_PX = 16
const PAGE_PX = 800

export interface WheelPagingState {
  /** Horizontal distance summed for the gesture in progress. */
  total: number
  lastAt: number
  /** Direction of the gesture that already paged and whose tail is being ignored; 0 if none. */
  spent: -1 | 0 | 1
  /** Largest sample magnitude since that gesture paged, and the smallest one after that peak. */
  peak: number
  floor: number
}

export interface WheelSample {
  deltaX: number
  deltaY: number
  /** 0 pixels, 1 lines, 2 pages; see WheelEvent.DOM_DELTA_*. */
  deltaMode?: number
  timeStamp: number
}

export const initialWheelPaging: WheelPagingState = {
  total: 0,
  lastAt: -Infinity,
  spent: 0,
  peak: 0,
  floor: 0,
}

function toPixels(delta: number, mode = 0) {
  return mode === 1 ? delta * LINE_PX : mode === 2 ? delta * PAGE_PX : delta
}

/** Whether a sample is a horizontal swipe at all; vertical and diagonal scrolling is not. */
export function isHorizontalWheel(sample: WheelSample): boolean {
  const dx = Math.abs(toPixels(sample.deltaX, sample.deltaMode))
  const dy = Math.abs(toPixels(sample.deltaY, sample.deltaMode))
  return dx !== 0 && dx >= dy * WHEEL_DOMINANCE
}

/**
 * Feed one wheel sample. `page` is -1 (back), 1 (forward) or 0; the caller pages only when it is
 * non-zero, and vertical samples leave the state untouched.
 */
export function stepWheelPaging(
  state: WheelPagingState,
  sample: WheelSample
): { state: WheelPagingState; page: -1 | 0 | 1 } {
  if (!isHorizontalWheel(sample)) return { state, page: 0 }
  const dx = toPixels(sample.deltaX, sample.deltaMode)
  const magnitude = Math.abs(dx)
  const direction = dx > 0 ? 1 : -1
  const now = sample.timeStamp
  const fresh = now - state.lastAt > WHEEL_GESTURE_GAP_MS

  let total = fresh ? 0 : state.total
  let spent = fresh ? 0 : state.spent

  if (spent !== 0) {
    if (direction === spent) {
      const decayed = state.floor <= state.peak * WHEEL_DECAY_RATIO
      const rising =
        decayed &&
        magnitude >= state.floor * WHEEL_RISE_RATIO &&
        magnitude >= state.floor + WHEEL_RISE_PX
      if (!rising) {
        // The rest of the gesture that already paged: fingers still moving, or momentum.
        // A new peak means the fingers are still accelerating, so the decay starts over.
        const peaking = magnitude > state.peak
        return {
          state: {
            total: 0,
            lastAt: now,
            spent,
            peak: peaking ? magnitude : state.peak,
            floor: peaking ? magnitude : Math.min(state.floor, magnitude),
          },
          page: 0,
        }
      }
    } else if (magnitude < WHEEL_REVERSAL_MIN_PX) {
      // Jitter against a fading tail is not a swipe back.
      return { state: { ...state, total: 0, lastAt: now }, page: 0 }
    }
    // A reversal, or a rise after decay: a new gesture, accepted at once.
    total = 0
    spent = 0
  }

  if (total !== 0 && Math.sign(total) !== direction) total = 0
  total += dx

  if (Math.abs(total) < WHEEL_PAGE_THRESHOLD_PX) {
    return { state: { total, lastAt: now, spent: 0, peak: 0, floor: 0 }, page: 0 }
  }

  return {
    state: { total: 0, lastAt: now, spent: direction, peak: magnitude, floor: magnitude },
    page: direction,
  }
}
