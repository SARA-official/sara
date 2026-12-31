/**
 * Scroll intent for the mobile primary scroll owner. This is the ONE place that decides whether
 * the reader is moving up, down, or resting at the tail; the composer (and any later edge handle)
 * only reads the published `data-primary-scroll-direction` attribute.
 *
 * Pure so the hysteresis is testable without a DOM:
 * - a direction change needs >= SCROLL_INTENT_THRESHOLD_PX accumulated in ONE direction, and the
 *   accumulator restarts on every reversal, so small back-and-forth jitter never toggles it;
 * - overscroll (iOS rubber band: scrollTop < 0 or > max) is ignored entirely;
 * - being within SCROLL_TAIL_THRESHOLD_PX of the end is 'tail'.
 */
export type PrimaryScrollDirection = 'up' | 'down' | 'tail'

export const SCROLL_INTENT_THRESHOLD_PX = 24
export const SCROLL_TAIL_THRESHOLD_PX = 8

export interface ScrollIntentState {
  direction: PrimaryScrollDirection
  /** scrollTop of the previous accepted sample; null until the first sample or pointer start. */
  lastTop: number | null
  /** Signed distance travelled in the current direction since the last reversal. */
  accumulated: number
}

export const INITIAL_SCROLL_INTENT: ScrollIntentState = {
  direction: 'tail',
  lastTop: null,
  accumulated: 0,
}

export function startScrollIntent(state: ScrollIntentState, scrollTop: number): ScrollIntentState {
  return { ...state, lastTop: Math.max(0, scrollTop), accumulated: 0 }
}

export function reduceScrollIntent(
  state: ScrollIntentState,
  scrollTop: number,
  maximumScrollTop: number
): ScrollIntentState {
  const max = Math.max(0, maximumScrollTop)
  // Momentum / rubber-band bounce past either edge says nothing about the reader's intent.
  if (!Number.isFinite(scrollTop) || scrollTop < 0 || scrollTop > max) return state

  if (max - scrollTop <= SCROLL_TAIL_THRESHOLD_PX) {
    return { direction: 'tail', lastTop: scrollTop, accumulated: 0 }
  }
  if (state.lastTop === null) return { ...state, lastTop: scrollTop, accumulated: 0 }

  const delta = scrollTop - state.lastTop
  if (delta === 0) return state
  const sameWay = state.accumulated !== 0 && Math.sign(delta) === Math.sign(state.accumulated)
  const accumulated = sameWay ? state.accumulated + delta : delta

  let direction = state.direction
  if (accumulated <= -SCROLL_INTENT_THRESHOLD_PX) direction = 'up'
  else if (accumulated >= SCROLL_INTENT_THRESHOLD_PX) direction = 'down'
  return { direction, lastTop: scrollTop, accumulated }
}
