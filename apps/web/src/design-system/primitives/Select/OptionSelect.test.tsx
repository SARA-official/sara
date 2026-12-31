import { render, screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'

import { expectNoAxeViolations } from '../../../../test/a11y/axe'
import { Field } from '../Field'
import { OptionSelect } from './OptionSelect'

const options = [
  { value: '', label: 'All' },
  { value: 'week', label: 'This week' },
]

describe('OptionSelect', () => {
  it('shows the label of an empty value and posts the caller value', () => {
    const { container } = render(
      <OptionSelect aria-label="Period" name="period" value="" onValueChange={() => undefined} options={options} />
    )
    expect(screen.getByRole('combobox', { name: 'Period' })).toHaveTextContent('All')
    expect(container.querySelector('input[name="period"]')).toHaveValue('')
  })

  it('takes label, description and error from Field', async () => {
    const { container } = render(
      <Field label="Period" error="Choose a period">
        <OptionSelect value="week" onValueChange={() => undefined} options={options} />
      </Field>
    )
    const trigger = screen.getByRole('combobox', { name: 'Period' })
    expect(trigger).toHaveTextContent('This week')
    expect(trigger).toHaveAttribute('aria-invalid', 'true')
    await expectNoAxeViolations(container)
  })
})
