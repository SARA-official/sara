import { render, screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'

import { expectNoAxeViolations } from '../../../../test/a11y/axe'
import { expectAccessibleName } from '../../../../test/a11y/helpers'

import { Label } from './Label'

describe('Label accessibility', () => {
  it('provides the associated control with an accessible name', () => {
    render(
      <>
        <Label htmlFor="labelled-control">Contact name</Label>
        <input id="labelled-control" />
      </>
    )

    const control = screen.getByLabelText('Contact name')
    expectAccessibleName(control)
    expect(control).toHaveAccessibleName('Contact name')
  })

  it('adds supplied text to the required indicator semantics', () => {
    render(
      <>
        <Label htmlFor="required-control" required requiredText="Required">
          Contact name
        </Label>
        <input id="required-control" required />
      </>
    )

    expect(screen.getByRole('textbox', { name: /Contact name Required/u })).toBeRequired()
  })

  it('has no detectable axe violations in a representative required state', async () => {
    const { container } = render(
      <>
        <Label htmlFor="axe-required-control" required requiredText="Required">
          Contact name
        </Label>
        <input id="axe-required-control" required />
      </>
    )

    await expectNoAxeViolations(container)
  })
})
