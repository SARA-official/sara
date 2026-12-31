import { describe, expect, it } from 'vitest'
import {
  initialWheelPaging,
  stepWheelPaging,
  WHEEL_GESTURE_GAP_MS,
  WHEEL_PAGE_THRESHOLD_PX,
  type WheelPagingState,
  type WheelSample,
} from '../wheel-paging'

/** Feed samples in order; return every non-zero page and the final state. */
function run(samples: WheelSample[], state: WheelPagingState = initialWheelPaging) {
  const pages: number[] = []
  for (const sample of samples) {
    const step = stepWheelPaging(state, sample)
    state = step.state
    if (step.page !== 0) pages.push(step.page)
  }
  return { pages, state }
}

/** A trackpad gesture: `count` events of `dx` px, 16 ms apart, from `start`. */
const gesture = (dx: number, count: number, start = 0, dy = 0): WheelSample[] =>
  Array.from({ length: count }, (_, index) => ({
    deltaX: dx,
    deltaY: dy,
    timeStamp: start + index * 16,
  }))

/** A Mac swipe: ~150 ms of fingers ramping up, then momentum decaying for about a second. */
function swipe(direction: 1 | -1, start: number) {
  const ramp = [3, 6, 11, 18, 26, 33, 38, 41, 42]
  const samples: WheelSample[] = ramp.map((delta, index) => ({
    deltaX: direction * delta,
    deltaY: 0,
    timeStamp: start + index * 16,
  }))
  const peakAt = start + ramp.length * 16
  for (let elapsed = 0; ; elapsed += 16) {
    const delta = Math.round(42 * Math.exp(-elapsed / 260))
    if (delta < 1) break
    samples.push({ deltaX: direction * delta, deltaY: 0, timeStamp: peakAt + elapsed })
  }
  return { samples, peakAt }
}

describe('trackpad wheel paging', () => {
  it('pages only once the horizontal sum crosses the threshold', () => {
    expect(run(gesture(10, 9)).pages).toEqual([])
    expect(WHEEL_PAGE_THRESHOLD_PX).toBe(100)
    expect(run(gesture(10, 10)).pages).toEqual([1])
  })

  it('pages forward for a positive deltaX and back for a negative one', () => {
    expect(run(gesture(25, 5)).pages).toEqual([1])
    expect(run(gesture(-25, 5)).pages).toEqual([-1])
  })

  it('pages exactly once per gesture, momentum tail included', () => {
    // 60 events over ~1 s: fingers plus a long momentum tail, never pausing.
    expect(run(gesture(30, 60)).pages).toEqual([1])
  })

  it('accepts the next gesture after a pause, with no cooldown', () => {
    const first = gesture(40, 3, 0)
    const next = gesture(40, 3, 32 + WHEEL_GESTURE_GAP_MS + 20)
    expect(run([...first, ...next]).pages).toEqual([1, 1])
  })

  it('accepts a swipe back at once, in the middle of the momentum tail', () => {
    const forward = swipe(1, 0)
    for (const gap of [150, 300, 600, 1000]) {
      const back = swipe(-1, forward.peakAt + gap)
      const cut = forward.samples.filter((sample) => sample.timeStamp < back.samples[0].timeStamp)
      expect(run([...cut, ...back.samples]).pages).toEqual([1, -1])
    }
  })

  it('accepts a second swipe in the same direction once the tail has decayed', () => {
    const first = swipe(1, 0)
    const second = swipe(1, first.peakAt + 300)
    const cut = first.samples.filter((sample) => sample.timeStamp < second.samples[0].timeStamp)
    expect(run([...cut, ...second.samples]).pages).toEqual([1, 1])
  })

  it('does not page twice while the fingers keep accelerating past the threshold', () => {
    const deltas = [3, 6, 11, 18, 26, 33, 38, 41, 42, 60, 80, 100, 120, 90, 60, 40, 25, 15, 9, 5, 2]
    const samples = deltas.map((deltaX, index) => ({ deltaX, deltaY: 0, timeStamp: index * 16 }))
    expect(run(samples).pages).toEqual([1])
  })

  it('ignores jitter in a decaying tail', () => {
    const jittered = swipe(1, 0).samples.map((sample, index) => ({
      ...sample,
      deltaX: sample.deltaX + [2, -1, 0][index % 3],
    }))
    expect(run(jittered).pages).toEqual([1])
  })

  it('starts a fresh sum after a pause and after a change of direction', () => {
    const slow = [...gesture(60, 1, 0), ...gesture(60, 1, WHEEL_GESTURE_GAP_MS + 1)]
    expect(run(slow).pages).toEqual([])
    expect(
      run([...gesture(60, 1, 0), ...gesture(-60, 1, 16), ...gesture(60, 1, 32)]).pages
    ).toEqual([])
  })

  it('ignores scrolling where deltaY dominates, so the time grid still scrolls', () => {
    expect(run(gesture(40, 20, 0, 40)).pages).toEqual([])
    expect(run(gesture(40, 20, 0, 30)).pages).toEqual([])
    expect(run(gesture(40, 20, 0, 20)).pages).toEqual([1])
  })

  it('normalizes line-mode deltas to pixels', () => {
    expect(run([{ deltaX: 7, deltaY: 0, deltaMode: 1, timeStamp: 0 }]).pages).toEqual([1])
  })
})
