import { render, screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'

import { expectNoAxeViolations } from '../../../../test/a11y/axe'
import { expectAccessibleName, expectNotColorOnly } from '../../../../test/a11y/helpers'

import { Field } from './Field'

describe('Field accessibility', () => {
  it('gives the control an accessible name and ordered description references', () => {
    render(
      <Field label="Project name" description="Visible to the workspace" error="Enter a name">
        <input />
      </Field>
    )

    const control = screen.getByLabelText('Project name')
    const description = screen.getByText('Visible to the workspace')
    const error = screen.getByRole('alert')

    expectAccessibleName(control)
    expect(control).toHaveAccessibleName('Project name')
    expect(control).toHaveAttribute('aria-describedby', `${description.id} ${error.id}`)
  })

  it('announces and non-colorfully exposes the invalid state', () => {
    render(
      <Field label="Project name" error="Enter a name">
        <input />
      </Field>
    )

    const control = screen.getByLabelText('Project name')
    const error = screen.getByRole('alert')

    expect(error).toHaveAttribute('aria-live', 'polite')
    expect(control).toHaveAttribute('aria-errormessage', error.id)
    expectNotColorOnly(control, 'Enter a name')
  })

  it('keeps Field-owned required and error truth when the child explicitly supplies false', () => {
    render(
      <>
        <p id="external-help">External help</p>
        <Field label="Project name" error="Enter a name" required requiredText="Required">
          <input
            required={false}
            aria-required={false}
            aria-invalid={false}
            aria-describedby="external-help"
          />
        </Field>
      </>
    )

    const control = screen.getByRole('textbox', { name: /Project name Required/u })
    const error = screen.getByRole('alert')

    expect(control).toBeRequired()
    expect(control).toHaveAttribute('aria-required', 'true')
    expect(control).toHaveAttribute('aria-invalid', 'true')
    expect(control).toHaveAttribute('aria-describedby', `external-help ${error.id}`)
  })

  it('has no detectable axe violations in a representative required error state', async () => {
    const { container } = render(
      <Field
        label="Project name"
        description="Visible to the workspace"
        error="Enter a name"
        required
        requiredText="Required"
      >
        <input />
      </Field>
    )

    await expectNoAxeViolations(container)
  })
})
