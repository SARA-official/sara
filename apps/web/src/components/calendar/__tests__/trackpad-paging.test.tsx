/**
 * The hook around every calendar view: it pages on a horizontal swipe, calls preventDefault only
 * on the event that pages, and stays out of the way of a drag and of vertical scrolling.
 */
import { render } from '@testing-library/react'
import { useRef } from 'react'
import { describe, expect, it, vi } from 'vitest'
import { useTrackpadPaging } from '../use-calendar-format'

function Surface({
  onShift,
  dragging = false,
}: {
  onShift: (direction: -1 | 1) => void
  dragging?: boolean
}) {
  const ref = useRef<HTMLDivElement | null>(null)
  useTrackpadPaging(ref, onShift)
  return (
    <div ref={ref} data-testid="surface">
      <div data-dragging={dragging || undefined} />
    </div>
  )
}

function wheel(target: HTMLElement, deltaX: number, deltaY = 0) {
  const event = new WheelEvent('wheel', { deltaX, deltaY, bubbles: true, cancelable: true })
  target.dispatchEvent(event)
  return event
}

describe('useTrackpadPaging', () => {
  it('pages once and prevents only the paging event', () => {
    const onShift = vi.fn()
    const { getByTestId } = render(<Surface onShift={onShift} />)
    const surface = getByTestId('surface')
    const first = wheel(surface, 60)
    const second = wheel(surface, 60)
    const tail = wheel(surface, 60)
    expect(onShift).toHaveBeenCalledTimes(1)
    expect(onShift).toHaveBeenCalledWith(1)
    expect([first.defaultPrevented, second.defaultPrevented, tail.defaultPrevented]).toEqual([
      false,
      true,
      false,
    ])
  })

  it('lets vertical scrolling through untouched', () => {
    const onShift = vi.fn()
    const { getByTestId } = render(<Surface onShift={onShift} />)
    const events = [1, 2, 3, 4].map(() => wheel(getByTestId('surface'), 40, 120))
    expect(onShift).not.toHaveBeenCalled()
    expect(events.some((event) => event.defaultPrevented)).toBe(false)
  })

  it('does nothing while a drag or resize is in flight', () => {
    const onShift = vi.fn()
    const { getByTestId } = render(<Surface onShift={onShift} dragging />)
    for (let index = 0; index < 5; index += 1) wheel(getByTestId('surface'), -80)
    expect(onShift).not.toHaveBeenCalled()
  })
})
