import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { describe, expect, it } from 'vitest'

import { expectNoAxeViolations } from '../../../../test/a11y/axe'
import { expectTargetSize, expectVisibleFocus } from '../../../../test/a11y/helpers'
import { Popover, PopoverContent, PopoverTrigger } from './Popover'
import styles from './Popover.a11y.module.css'

const source = 'src/design-system/primitives/Popover/Popover.a11y.module.css'

describe('Popover accessibility', () => {
  it('opens keyboard content, closes outside, and restores focus', async () => {
    render(
      <>
        <button type="button">Outside popover</button>
        <Popover>
          <PopoverTrigger>Open options</PopoverTrigger>
          <PopoverContent>
            <button type="button">Apply option</button>
          </PopoverContent>
        </Popover>
      </>
    )
    const trigger = screen.getByRole('button', { name: 'Open options' })
    expectTargetSize(trigger, {
      token: '--sara-density-hit-target',
      source: { file: source, selector: '.trigger', appliedClass: styles.trigger },
    })
    expectVisibleFocus(trigger, {
      widthToken: '--sara-border-width-focus',
      colorToken: '--sara-color-border-focus',
      source: { file: source, selector: '.trigger:focus-visible', appliedClass: styles.trigger },
    })
    const outside = screen.getByRole('button', { name: 'Outside popover' })
    fireEvent.click(trigger)
    const action = await screen.findByRole('button', { name: 'Apply option' })
    expect(action).toBeVisible()
    const popover = action.parentElement
    expect(popover).not.toBeNull()
    outside.focus()
    await waitFor(() => expect(popover).toContainElement(document.activeElement as HTMLElement))
    await expectNoAxeViolations(document.body)
    fireEvent.pointerDown(document.body, { button: 0, pointerType: 'mouse' })
    fireEvent.click(document.body)
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Apply option' })).toBeNull())
    expect(trigger).toHaveFocus()
  })
})
