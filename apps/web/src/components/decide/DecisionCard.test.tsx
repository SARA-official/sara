import { fireEvent, render } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { DecisionCard } from './DecisionCard'

beforeEach(() => {
  vi.stubGlobal('PointerEvent', class extends MouseEvent {
    pointerId: number
    pointerType: string
    constructor(type: string, init: PointerEventInit = {}) {
      super(type, init)
      this.pointerId = init.pointerId ?? 1
      this.pointerType = init.pointerType ?? 'touch'
    }
  })
})
afterEach(() => vi.unstubAllGlobals())

it('restores the historical direction badges above 50px and preserves the existing action threshold and cancellation', () => {
  const onSwipe = vi.fn()
  const { container, rerender } = render(<DecisionCard title="TEST" label="Entwurf" actions={null} disabled={false} onSwipe={onSwipe}>Text</DecisionCard>)
  const card = container.querySelector('section')!
  Object.defineProperty(card, 'setPointerCapture', { value: vi.fn() })
  const down = () => fireEvent.pointerDown(card, { clientX: 200, clientY: 100, pointerId: 1 })
  const move = (x: number, y = 100) => fireEvent.pointerMove(card, { clientX: x, clientY: y, pointerId: 1 })
  const up = (x: number) => fireEvent.pointerUp(card, { clientX: x, clientY: 100, pointerId: 1 })
  down(); move(250)
  expect(container.querySelector('[data-swipe-direction]')).toBeNull()
  move(251)
  expect(container.querySelector('[data-swipe-direction="right"]')).toHaveTextContent('Freigeben')
  expect(container.querySelector('[data-swipe-direction="right"] svg')).not.toBeNull()
  up(251)
  expect(onSwipe).not.toHaveBeenCalled()
  expect(container.querySelector('[data-swipe-direction]')).toBeNull()
  down(); move(120)
  expect(container.querySelector('[data-swipe-direction="left"]')).toHaveTextContent('Verwerfen')
  up(120)
  expect(onSwipe).toHaveBeenLastCalledWith('left')
  down(); move(280); up(280)
  expect(onSwipe).toHaveBeenLastCalledWith('right')
  down(); move(280); fireEvent.pointerCancel(card, { pointerId: 1 })
  expect(container.querySelector('[data-swipe-direction]')).toBeNull()
  down(); move(210, 180); move(280)
  expect(container.querySelector('[data-swipe-direction]')).toBeNull()
  rerender(<DecisionCard title="TEST" label="Entwurf" actions={null} disabled onSwipe={onSwipe}>Text</DecisionCard>)
  down(); move(280)
  expect(container.querySelector('[data-swipe-direction]')).toBeNull()
})

it('keeps a SARA info gesture truthful: both directions mark it done', () => {
  const { container } = render(<DecisionCard title="TEST" label="Info" actions={null} disabled={false} onSwipe={vi.fn()} swipeDoneLabel="Erledigt">Text</DecisionCard>)
  const card = container.querySelector('section')!
  Object.defineProperty(card, 'setPointerCapture', { value: vi.fn() })
  fireEvent.pointerDown(card, { clientX: 200, clientY: 100, pointerId: 1 })
  fireEvent.pointerMove(card, { clientX: 120, clientY: 100, pointerId: 1 })
  expect(container.querySelector('[data-swipe-direction="left"]')).toHaveTextContent('Erledigt')
  expect(container.querySelector('[data-swipe-direction="left"]')).not.toHaveTextContent('Verwerfen')
})
