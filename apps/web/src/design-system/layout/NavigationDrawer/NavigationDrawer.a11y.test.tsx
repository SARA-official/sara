import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import * as React from 'react'
import { describe, expect, it } from 'vitest'

import { expectNoAxeViolations } from '../../../../test/a11y/axe'
import { NavigationDrawer } from './NavigationDrawer'

function Fixture() {
  const [open, setOpen] = React.useState(false)
  return (
    <>
      <button
        type="button"
        aria-haspopup="dialog"
        aria-expanded={open}
        onClick={() => setOpen(true)}
      >
        Open drawer
      </button>
      <button type="button">Outside action</button>
      <NavigationDrawer
        open={open}
        onOpenChange={setOpen}
        title="History"
        closeLabel="Close history"
      >
        <input aria-label="Search conversations" />
      </NavigationDrawer>
    </>
  )
}

describe('NavigationDrawer accessibility', () => {
  it('traps focus, exposes a named close control, and returns focus without axe violations', async () => {
    render(<Fixture />)
    const trigger = screen.getByRole('button', { name: 'Open drawer' })
    trigger.focus()
    fireEvent.click(trigger)

    const dialog = await screen.findByRole('dialog', { name: 'History' })
    expect(screen.getByRole('button', { name: 'Close history' })).toBeVisible()

    // The layer marks its siblings `aria-hidden`, so the outside control is reached by its text.
    screen.getByText('Outside action').focus()
    await waitFor(() => expect(dialog).toContainElement(document.activeElement as HTMLElement))

    await expectNoAxeViolations(document.body)

    fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' })
    await waitFor(() => expect(trigger).toHaveFocus())
  }, 20_000)
})
