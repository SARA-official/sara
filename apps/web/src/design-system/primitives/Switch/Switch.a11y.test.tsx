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
import { Switch } from './Switch'
import styles from './Switch.module.css'

describe('Switch accessibility', () => {
  it('provides a named, focusable standalone target', async () => {
    render(<Switch aria-label="Setting" />)
    const control = screen.getByRole('switch')

    await expectAccessibleName(control)
    await expectTargetSize(control, {
      min: 44,
      token: '--sara-control-height-lg',
      source: {
        file: 'src/design-system/primitives/Switch/Switch.module.css',
        selector: '.root',
        appliedClass: styles.root,
      },
    })
    await expectVisibleFocus(control, {
      widthToken: '--sara-border-width-focus',
      colorToken: '--sara-color-border-focus',
      source: {
        file: 'src/design-system/primitives/Switch/Switch.module.css',
        selector: '.root:focus-visible',
        appliedClass: styles.root,
      },
    })
    await expectKeyboardOperable(control)
  })

  it('announces and operates state from the keyboard', async () => {
    const onCheckedChange = vi.fn()
    const user = userEvent.setup()
    render(<Switch aria-label="Setting" onCheckedChange={onCheckedChange} />)
    const control = screen.getByRole('switch')

    control.focus()
    await user.keyboard(' ')

    expect(onCheckedChange).toHaveBeenCalledWith(true)
    expect(control.querySelector('[data-state-shape="checked:check"]')).toBeInTheDocument()
    await expectNotColorOnly(control, 'checked')
  })

  it('exposes invalid and loading state beyond color', async () => {
    const { rerender } = render(<Switch aria-label="Setting" invalid />)
    const control = screen.getByRole('switch')

    expect(control).toHaveAttribute('aria-invalid', 'true')
    expect(control.querySelector('[data-state-shape="invalid:icon"]')).toBeInTheDocument()
    await expectNotColorOnly(control, 'invalid')

    rerender(<Switch aria-label="Setting" loading />)
    expect(control).toHaveAttribute('aria-busy', 'true')
    expect(control.querySelector('[data-state-shape="loading:spinner"]')).toBeInTheDocument()
    await expectNotColorOnly(control, 'loading')
  })

  it('passes an axe scan across representative states', async () => {
    const { container } = render(
      <>
        <Switch aria-label="Off setting" />
        <Switch aria-label="On setting" checked />
        <Switch aria-label="Invalid setting" invalid />
        <Switch aria-label="Disabled setting" disabled />
        <Switch aria-label="Loading setting" loading />
      </>
    )

    await expectNoAxeViolations(container)
  })
})
