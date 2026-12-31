import { render, screen } from '@testing-library/react'
import { createRef } from 'react'
import { describe, expect, it } from 'vitest'

import { Stepper, type StepperStep } from './Stepper'

const STEPS: StepperStep[] = [
  { label: 'Preparing', state: 'done', stateLabel: 'done' },
  { label: 'Transcript', state: 'current', stateLabel: 'running' },
  { label: 'Outline', state: 'pending', stateLabel: 'pending' },
  { label: 'Slides', state: 'failed', stateLabel: 'failed' },
]

describe('Stepper', () => {
  it('lists every step in order with its state in words, not only in colour', () => {
    render(<Stepper label="Run" steps={STEPS} />)
    const steps = screen.getAllByRole('listitem')
    expect(steps.map((step) => step.textContent)).toEqual([
      'Preparing',
      'Transcript',
      'Outline',
      'Slides',
    ])
    /* A list item takes no name from its content, so the state word travels in the name itself. */
    expect(steps.map((step) => step.getAttribute('aria-label'))).toEqual([
      'Preparing: done',
      'Transcript: running',
      'Outline: pending',
      'Slides: failed',
    ])
    expect(steps.map((step) => step.getAttribute('data-state'))).toEqual([
      'done',
      'current',
      'pending',
      'failed',
    ])
  })

  it('keeps the state word in the text for a label that is not a string', () => {
    render(
      <Stepper
        label="Run"
        steps={[{ label: <em key="outline">Outline</em>, state: 'current', stateLabel: 'running' }]}
      />
    )
    const step = screen.getByRole('listitem')
    expect(step).not.toHaveAttribute('aria-label')
    expect(step.textContent).toBe('Outline running')
  })

  it('marks the step the run is in, and only that one', () => {
    render(<Stepper label="Run" steps={STEPS} />)
    expect(screen.getByRole('listitem', { name: 'Transcript: running' })).toHaveAttribute(
      'aria-current',
      'step'
    )
    expect(screen.getAllByRole('listitem')[0]).not.toHaveAttribute('aria-current')
    expect(screen.getAllByRole('listitem')[3]).not.toHaveAttribute('aria-current')
  })

  it('is reachable on a keyboard, because a background run has no other handle', () => {
    render(<Stepper label="Run" steps={STEPS} />)
    for (const step of screen.getAllByRole('listitem')) {
      expect(step).toHaveAttribute('tabindex', '0')
    }
    expect(screen.getByRole('list', { name: 'Run' })).toBeInTheDocument()
  })

  it('takes its column count from the steps it is given', () => {
    render(<Stepper label="Run" steps={STEPS.slice(0, 3)} />)
    expect(screen.getByRole('list', { name: 'Run' })).toHaveStyle({
      '--sara-stepper-columns': '3',
    })
  })

  it('merges the consumer’s class last and forwards its ref', () => {
    const ref = createRef<HTMLOListElement>()
    render(<Stepper ref={ref} label="Run" steps={STEPS} className="consumer-class" />)
    const strip = screen.getByRole('list', { name: 'Run' })
    expect(strip.className.endsWith('consumer-class')).toBe(true)
    expect(ref.current).toBe(strip)
  })

  it('renders an empty run as an empty strip rather than guessing a step', () => {
    render(<Stepper label="Run" steps={[]} />)
    expect(screen.queryByRole('listitem')).not.toBeInTheDocument()
  })
})
