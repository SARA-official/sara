import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeAll, describe, expect, it, vi } from 'vitest'

import { expectNoAxeViolations } from '../../../../test/a11y/axe'
import {
  expectAccessibleName,
  expectNotColorOnly,
  expectTargetSize,
  expectVisibleFocus,
} from '../../../../test/a11y/helpers'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from './Select'
import styles from './Select.module.css'

const source = 'src/design-system/primitives/Select/Select.module.css'

beforeAll(() => {
  Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', {
    configurable: true,
    value: vi.fn(),
  })
})

describe('Select accessibility', () => {
  it('provides a named 44px keyboard-operable trigger and options', async () => {
    const user = userEvent.setup()
    render(
      <Select defaultValue="draft">
        <SelectTrigger aria-label="Workflow status">
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          <SelectItem value="draft">Draft</SelectItem>
          <SelectItem value="review">Review</SelectItem>
        </SelectContent>
      </Select>
    )
    const trigger = screen.getByRole('combobox', { name: 'Workflow status' })
    expectAccessibleName(trigger)
    // The 44x44 floor lives on the size class, not the base: `.trigger` owns appearance and the
    // size rung owns the box (3A.1). `md` is the default rung and the one the >=44x44 rule names.
    expectTargetSize(trigger, {
      min: 44,
      token: '--sara-density-hit-target',
      source: { file: source, selector: '.sizeMd', appliedClass: styles.sizeMd },
    })
    expectVisibleFocus(trigger, {
      widthToken: '--sara-border-width-focus',
      colorToken: '--sara-color-border-focus',
      source: { file: source, selector: '.trigger:focus-visible', appliedClass: styles.trigger },
    })
    trigger.focus()
    await user.keyboard('{ArrowDown}')
    expect(await screen.findByRole('listbox')).toBeInTheDocument()
    expect(screen.getByRole('option', { name: 'Draft' })).toHaveAttribute('aria-selected', 'true')
    await expectNoAxeViolations(document.body)
  })

  it('exposes invalid and loading states through semantics and shape', async () => {
    const { rerender } = render(
      <Select invalid>
        <SelectTrigger aria-label="Workflow status" aria-describedby="status-error">
          <SelectValue placeholder="Choose status" />
        </SelectTrigger>
      </Select>
    )
    let trigger = screen.getByRole('combobox', { name: 'Workflow status' })
    expect(trigger).toHaveAttribute('aria-invalid', 'true')
    expectNotColorOnly(trigger, 'invalid')

    rerender(
      <Select loading>
        <SelectTrigger aria-label="Loading workflow status">
          <SelectValue placeholder="Choose status" />
        </SelectTrigger>
      </Select>
    )
    trigger = screen.getByRole('combobox', { name: 'Loading workflow status' })
    expect(trigger).toHaveAttribute('aria-busy', 'true')
    expect(trigger).toBeDisabled()
    expectNotColorOnly(trigger, 'loading')
    await expectNoAxeViolations(document.body)
  })
})
