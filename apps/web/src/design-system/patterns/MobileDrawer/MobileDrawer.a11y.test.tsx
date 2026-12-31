import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import * as React from 'react'
import { afterEach, vi } from 'vitest'

import { expectNoAxeViolations } from '../../../../test/a11y/axe'
import { MobileDrawer } from './MobileDrawer'

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe('MobileDrawer accessibility', () => {
  it('traps focus, exposes close, dismisses with Escape, and restores focus without axe violations', async () => {
    const visualViewport = new EventTarget()
    vi.stubGlobal('visualViewport', visualViewport as unknown as VisualViewport)

    function Fixture() {
      const [open, setOpen] = React.useState(false)
      return (
        <>
          <button type="button" onClick={() => setOpen(true)}>
            Open menu
          </button>
          <button type="button">Outside action</button>
          <MobileDrawer
            resizeLabel="Resize" pointLabels={{ compact: 'Small', half: 'Medium', full: 'Large' }}
            open={open}
            onOpenChange={setOpen}
            title="Mobile menu"
            closeLabel="Close mobile menu"
          >
            <input aria-label="Filter navigation" />
          </MobileDrawer>
        </>
      )
    }
    render(<Fixture />)
    const trigger = screen.getByRole('button', { name: 'Open menu' })
    trigger.focus()
    fireEvent.click(trigger)
    const dialog = await screen.findByRole('dialog', { name: 'Mobile menu' })
    expect(screen.getByRole('button', { name: 'Close mobile menu' })).toBeVisible()
    const field = screen.getByRole('textbox', { name: 'Filter navigation' })
    const scrollIntoView = vi.fn()
    Object.defineProperty(field, 'scrollIntoView', { configurable: true, value: scrollIntoView })
    field.focus()
    visualViewport.dispatchEvent(new Event('resize'))
    expect(field).toHaveFocus()
    expect(scrollIntoView).toHaveBeenCalledWith({ block: 'nearest', inline: 'nearest' })
    screen.getByText('Outside action').focus()
    await waitFor(() => expect(dialog).toContainElement(document.activeElement as HTMLElement))
    await expectNoAxeViolations(document.body)
    fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' })
    await waitFor(() => expect(trigger).toHaveFocus())
  }, 20_000)
})
