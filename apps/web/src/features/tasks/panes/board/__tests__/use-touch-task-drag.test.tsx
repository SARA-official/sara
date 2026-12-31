import { useRef } from 'react'
import { act, cleanup, fireEvent, render } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { useTouchTaskDrag } from '../use-touch-task-drag'

const move = vi.fn()
const start = vi.fn()
const end = vi.fn()
const originalHitTest = Object.getOwnPropertyDescriptor(document, 'elementFromPoint')

function Card() {
  const bodyRef = useRef<HTMLButtonElement>(null)
  const drag = useTouchTaskDrag({
    taskId: 'test-task',
    status: 'todo',
    bodyRef,
    disabled: false,
    ghostClassName: 'test-ghost',
    onDragStart: start,
    onDragEnd: end,
    onMoveTask: move,
  })
  return (
    <div data-sara-tasks-region="board-lanes">
      <section data-sara-tasks-column="todo">
        <ul>
          <li data-sara-tasks-card="test-task" onPointerDown={drag.onPointerDown}>
            <button ref={bodyRef} type="button">
              Test task
            </button>
          </li>
        </ul>
      </section>
      <section data-sara-tasks-column="in_progress" data-testid="destination" />
    </div>
  )
}

function pointer(target: EventTarget, type: string, x = 100, y = 100) {
  const event = new Event(type, { bubbles: true, cancelable: true })
  Object.assign(event, {
    pointerType: 'touch',
    pointerId: 1,
    isPrimary: true,
    clientX: x,
    clientY: y,
  })
  fireEvent(target, event)
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.clearAllMocks()
  Object.defineProperty(document, 'elementFromPoint', {
    configurable: true,
    value: vi.fn(() => document.querySelector('[data-testid="destination"]')),
  })
})
afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  if (originalHitTest) Object.defineProperty(document, 'elementFromPoint', originalHitTest)
  else Reflect.deleteProperty(document, 'elementFromPoint')
  vi.useRealTimers()
})

describe('native task touch drag', () => {
  it('moves through the existing command only after a long press and a cross-lane drop', () => {
    const { getByRole } = render(<Card />)
    pointer(getByRole('button'), 'pointerdown')
    act(() => vi.advanceTimersByTime(299))
    expect(start).not.toHaveBeenCalled()
    act(() => vi.advanceTimersByTime(1))
    expect(start).toHaveBeenCalledWith('test-task')
    pointer(document, 'pointermove', 200, 120)
    expect(move).not.toHaveBeenCalled()
    pointer(document, 'pointerup', 200, 120)
    expect(move).toHaveBeenCalledTimes(1)
    expect(move).toHaveBeenCalledWith('test-task', 'in_progress', undefined)
    expect(end).toHaveBeenCalledTimes(1)
    expect(document.querySelector('.test-ghost')).toBeNull()
  })

  it('leaves a swipe before activation to native scrolling without a move', () => {
    const { getByRole } = render(<Card />)
    pointer(getByRole('button'), 'pointerdown')
    pointer(document, 'pointermove', 100, 120)
    act(() => vi.advanceTimersByTime(400))
    pointer(document, 'pointerup', 100, 120)
    expect(start).not.toHaveBeenCalled()
    expect(move).not.toHaveBeenCalled()
  })

  it('cancels an activated drag without writing and removes the drag copy', () => {
    const { getByRole } = render(<Card />)
    pointer(getByRole('button'), 'pointerdown')
    act(() => vi.advanceTimersByTime(300))
    pointer(document, 'pointercancel')
    pointer(document, 'pointerup', 200, 120)
    expect(move).not.toHaveBeenCalled()
    expect(end).toHaveBeenCalledTimes(1)
    expect(document.querySelector('.test-ghost')).toBeNull()
  })

  it('does not write for a same-lane drop or a press released before activation', () => {
    const { getByRole } = render(<Card />)
    const button = getByRole('button')
    pointer(button, 'pointerdown')
    pointer(document, 'pointerup')
    act(() => vi.advanceTimersByTime(400))
    expect(start).not.toHaveBeenCalled()
    vi.mocked(document.elementFromPoint).mockReturnValue(button)
    pointer(button, 'pointerdown')
    act(() => vi.advanceTimersByTime(300))
    pointer(document, 'pointerup')
    expect(move).not.toHaveBeenCalled()
  })
})
