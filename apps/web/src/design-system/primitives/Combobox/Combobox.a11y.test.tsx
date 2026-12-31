import { fireEvent, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeAll, describe, it, vi } from 'vitest'

import { expectNoAxeViolations } from '../../../../test/a11y/axe'
import {
  expectAccessibleName,
  expectNotColorOnly,
  expectTargetSize,
  expectVisibleFocus,
} from '../../../../test/a11y/helpers'
import { Combobox } from './Combobox'
import styles from './Combobox.module.css'

const source = 'src/design-system/primitives/Combobox/Combobox.module.css'

beforeAll(() => {
  vi.stubGlobal(
    'ResizeObserver',
    class ResizeObserverMock {
      disconnect() {}
      observe() {}
      unobserve() {}
    }
  )
  HTMLElement.prototype.scrollIntoView = vi.fn()
})

describe('Combobox accessibility', () => {
  it('wires the combobox to its listbox and exposes non-colour invalid state', async () => {
    const user = userEvent.setup()
    const { container } = render(
      <>
        <p id="company-error">Choose a valid company.</p>
        <Combobox
          emptyMessage="No companies"
          label="Company"
          placeholder="Choose a company"
          searchLabel="Search companies"
          searchPlaceholder="Search companies"
          options={[
            { value: 'alpha', label: 'Alpha GmbH' },
            { value: 'beta', label: 'Beta AG' },
          ]}
          value={null}
          onValueChange={() => undefined}
          invalid
          aria-describedby="company-error"
          aria-errormessage="company-error"
        />
      </>
    )

    const trigger = screen.getByRole('combobox', { name: 'Company' })
    expectAccessibleName(trigger)
    // The 44x44 floor lives on the size class, not the base; `md` is the default rung.
    expectTargetSize(trigger, {
      token: '--sara-density-hit-target',
      source: { file: source, selector: '.sizeMd', appliedClass: styles.sizeMd },
    })
    expectVisibleFocus(trigger, {
      widthToken: '--sara-border-width-focus',
      colorToken: '--sara-color-border-focus',
      source: {
        file: source,
        selector: '.trigger:focus-visible',
        appliedClass: styles.trigger,
      },
    })
    expectNotColorOnly(trigger, 'invalid')
    expect(trigger).toHaveAttribute('aria-describedby', 'company-error')
    expect(trigger).toHaveAttribute('aria-errormessage', 'company-error')
    fireEvent.click(trigger)
    const input = await screen.findByRole('combobox', { name: 'Search companies' })
    const listbox = screen.getByRole('listbox')
    expect(trigger).toHaveAttribute('aria-expanded', 'true')
    expect(input).toHaveAttribute('aria-controls', listbox.id)
    expect(trigger).toHaveAttribute('aria-controls', listbox.id)
    input.focus()
    await user.keyboard('{ArrowDown}')
    const activeOptionId = input.getAttribute('aria-activedescendant')
    expect(activeOptionId).toBeTruthy()
    expect(document.getElementById(activeOptionId!)).toHaveAttribute('role', 'option')
    await expectNoAxeViolations(container)
  })
})
