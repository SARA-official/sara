import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'

import { expectNoAxeViolations } from '../../../../test/a11y/axe'
import {
  expectAccessibleName,
  expectKeyboardOperable,
  expectNotColorOnly,
  expectTargetSize,
  expectVisibleFocus,
} from '../../../../test/a11y/helpers'
import { Checkbox } from './Checkbox'
import styles from './Checkbox.module.css'

describe('Checkbox accessibility', () => {
  it('provides a named, focusable standalone target', async () => {
    render(<Checkbox aria-label="Selection" />)
    const checkbox = screen.getByRole('checkbox')

    await expectAccessibleName(checkbox)
    await expectTargetSize(checkbox, {
      min: 44,
      token: '--sara-control-height-lg',
      source: {
        file: 'src/design-system/primitives/Checkbox/Checkbox.module.css',
        selector: '.root',
        appliedClass: styles.root,
      },
    })
    await expectVisibleFocus(checkbox, {
      widthToken: '--sara-border-width-focus',
      colorToken: '--sara-color-border-focus',
      source: {
        file: 'src/design-system/primitives/Checkbox/Checkbox.module.css',
        selector: '.root:focus-visible',
        appliedClass: styles.root,
      },
    })
    await expectKeyboardOperable(checkbox)
  })

  it('announces and operates checked state from the keyboard', async () => {
    const onCheckedChange = vi.fn()
    const user = userEvent.setup()
    render(<Checkbox aria-label="Selection" onCheckedChange={onCheckedChange} />)
    const checkbox = screen.getByRole('checkbox')

    checkbox.focus()
    await user.keyboard(' ')

    expect(onCheckedChange).toHaveBeenCalledWith(true)
    expect(checkbox.querySelector('[data-state-shape="checked:check"]')).toBeInTheDocument()
    await expectNotColorOnly(checkbox, 'checked')
  })

  it('exposes indeterminate and invalid state beyond color', async () => {
    render(<Checkbox aria-label="Selection" checked="indeterminate" invalid />)
    const checkbox = screen.getByRole('checkbox')

    expect(checkbox).toHaveAttribute('aria-checked', 'mixed')
    expect(checkbox).toHaveAttribute('aria-invalid', 'true')
    expect(checkbox.querySelector('[data-state-shape="indeterminate:line"]')).toBeInTheDocument()
    expect(checkbox.querySelector('[data-state-shape="invalid:icon"]')).toBeInTheDocument()
    await expectNotColorOnly(checkbox, 'indeterminate')
    await expectNotColorOnly(checkbox, 'invalid')
  })

  it('passes an axe scan across representative states', async () => {
    const { container } = render(
      <>
        <Checkbox aria-label="Unchecked selection" />
        <Checkbox aria-label="Checked selection" checked />
        <Checkbox aria-label="Indeterminate selection" checked="indeterminate" />
        <Checkbox aria-label="Invalid selection" invalid />
        <Checkbox aria-label="Disabled selection" disabled />
        <Checkbox aria-label="Loading selection" loading />
      </>
    )

    await expectNoAxeViolations(container)
  })
})
