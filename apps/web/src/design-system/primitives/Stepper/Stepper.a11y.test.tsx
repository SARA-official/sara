import { render, screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'

import { expectNoAxeViolations } from '../../../../test/a11y/axe'
import { expectNotColorOnly } from '../../../../test/a11y/helpers'
import { Stepper, type StepperStep } from './Stepper'

const STEPS: StepperStep[] = [
  { label: 'Preparing', state: 'done', stateLabel: 'done' },
  { label: 'Transcript', state: 'current', stateLabel: 'running' },
  { label: 'Outline', state: 'pending', stateLabel: 'pending' },
  { label: 'Slides', state: 'failed', stateLabel: 'failed' },
]

describe('Stepper accessibility', () => {
  it('has no automated violations', async () => {
    const { container } = render(<Stepper label="Run" steps={STEPS} />)
    const results = await expectNoAxeViolations(container)
    expect(results.violations).toHaveLength(0)
  })

  it('never carries a step’s state by colour alone', () => {
    render(<Stepper label="Run" steps={STEPS} />)
    for (const [name, state] of [
      ['Preparing: done', 'done'],
      ['Transcript: running', 'running'],
      ['Outline: pending', 'pending'],
      ['Slides: failed', 'failed'],
    ] as const) {
      expect(() => expectNotColorOnly(screen.getByRole('listitem', { name }), state)).not.toThrow()
    }
  })
})
