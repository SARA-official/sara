import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { describe, expect, it } from 'vitest'

import { expectNoAxeViolations } from '../../../../test/a11y/axe'
import { expectTargetSize, expectVisibleFocus } from '../../../../test/a11y/helpers'
import { Sheet, SheetContent, SheetTrigger } from './Sheet'
import styles from './Sheet.a11y.module.css'

const source = 'src/design-system/primitives/Sheet/Sheet.a11y.module.css'

describe('Sheet accessibility', () => {
  it('uses safe-area mobile geometry, focusable controls, and Escape restoration', async () => {
    render(
      <>
        <button type="button">Outside sheet</button>
        <Sheet>
          <SheetTrigger>Open filters</SheetTrigger>
          <SheetContent
            side="bottom"
            title="Filters"
            description="Filter records"
            closeLabel="Close filters"
          >
            <input aria-label="Search filters" />
          </SheetContent>
        </Sheet>
      </>
    )
    const trigger = screen.getByRole('button', { name: 'Open filters' })
    expectTargetSize(trigger, {
      token: '--sara-density-hit-target',
      source: { file: source, selector: '.trigger', appliedClass: styles.trigger },
    })
    expectVisibleFocus(trigger, {
      widthToken: '--sara-border-width-focus',
      colorToken: '--sara-color-border-focus',
      source: { file: source, selector: '.trigger:focus-visible', appliedClass: styles.trigger },
    })
    const outside = screen.getByRole('button', { name: 'Outside sheet' })
    fireEvent.click(trigger)
    const sheet = await screen.findByRole('dialog', { name: 'Filters' })
    expect(sheet).toHaveClass('safe-area-inset-bottom')
    expect(sheet).toHaveAttribute('data-side', 'bottom')
    outside.focus()
    await waitFor(() => expect(sheet).toContainElement(document.activeElement as HTMLElement))
    const close = screen.getByRole('button', { name: 'Close filters' })
    expectTargetSize(close, {
      token: '--sara-density-hit-target',
      source: { file: source, selector: '.close', appliedClass: styles.close },
    })
    await expectNoAxeViolations(document.body)
    fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' })
    await waitFor(() => expect(trigger).toHaveFocus())
  })
})
