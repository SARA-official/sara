import { describe, expect, it } from 'vitest'

import {
  INITIAL_SCROLL_INTENT,
  reduceScrollIntent,
  startScrollIntent,
  type ScrollIntentState,
} from './scroll-intent'

const MAX = 1_000

function run(tops: number[], from = 500): { state: ScrollIntentState; changes: number } {
  let state = startScrollIntent(INITIAL_SCROLL_INTENT, from)
  let changes = 0
  for (const top of tops) {
    const next = reduceScrollIntent(state, top, MAX)
    if (next.direction !== state.direction) changes += 1
    state = next
  }
  return { state, changes }
}

describe('scroll intent hysteresis', () => {
  it('ignores movement below 24px in one direction', () => {
    expect(run([498, 496, 494, 492, 490]).state.direction).toBe('tail') // 10px up
    expect(run([498, 480]).state.direction).toBe('tail') // 20px up
  })

  it('flips to up only after 24px accumulated upward', () => {
    const { state, changes } = run(Array.from({ length: 13 }, (_, i) => 500 - 2 * (i + 1)))
    expect(state.direction).toBe('up')
    expect(changes).toBe(1)
  })

  it('resets the accumulator on reversal so jitter never toggles', () => {
    // 10px up, 10px down, repeated: never 24px in one direction.
    const jitter: number[] = []
    for (let i = 0; i < 6; i += 1) jitter.push(490, 500)
    expect(run(jitter).changes).toBe(0)
  })

  it('needs a full 24px back down to restore after reading up', () => {
    const up = run([470, 460]).state // 40px up
    expect(up.direction).toBe('up')
    const small = reduceScrollIntent(up, 475, MAX) // +15
    expect(small.direction).toBe('up')
    const full = reduceScrollIntent(small, 490, MAX) // +30 total
    expect(full.direction).toBe('down')
  })

  it('slow 2px steps up then down change state once per sustained direction', () => {
    const steps: number[] = []
    for (let t = 498; t >= 400; t -= 2) steps.push(t)
    for (let t = 402; t <= 500; t += 2) steps.push(t)
    const { changes, state } = run(steps)
    expect(changes).toBe(2)
    expect(state.direction).toBe('down')
  })

  it('ignores rubber-band overscroll past either edge', () => {
    const atTop = startScrollIntent({ ...INITIAL_SCROLL_INTENT, direction: 'up' }, 30)
    expect(reduceScrollIntent(atTop, -40, MAX)).toBe(atTop)
    const afterBounce = reduceScrollIntent(atTop, 0, MAX)
    expect(afterBounce.direction).toBe('up')

    const atBottom = startScrollIntent(INITIAL_SCROLL_INTENT, 990)
    expect(reduceScrollIntent(atBottom, MAX + 60, MAX)).toBe(atBottom)
  })

  it('reports the tail within 8px of the end', () => {
    const up = run([440]).state
    expect(up.direction).toBe('up')
    expect(reduceScrollIntent(up, 992, MAX).direction).toBe('tail')
    expect(reduceScrollIntent(up, 991, MAX).direction).not.toBe('tail')
  })

  it('primes on the first sample when no pointer start was seen', () => {
    const primed = reduceScrollIntent(INITIAL_SCROLL_INTENT, 500, MAX)
    expect(primed.direction).toBe('tail')
    expect(primed.lastTop).toBe(500)
  })
})
