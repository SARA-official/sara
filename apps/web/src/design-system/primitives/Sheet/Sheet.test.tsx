import { NextIntlClientProvider } from 'next-intl'
import { vi } from 'vitest'
import navigation from '../../../../messages/en/navigation.json'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'

import { Sheet, SheetClose, SheetContent, SheetTrigger } from './Sheet'

describe('Sheet', () => {
  it('uses one phone drawer with the existing trigger, fit and close contracts', async () => {
    vi.stubGlobal('matchMedia', (media: string) => ({
      matches: media === '(width < 768px)',
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    }))
    try {
      const changed = vi.fn()
      render(
        <NextIntlClientProvider locale="en" timeZone="Europe/Vienna" messages={{ navigation }}>
          <Sheet onOpenChange={changed}>
            <SheetTrigger>Open view</SheetTrigger>
            <SheetContent title="View" closeLabel="Close view" mobileFit="content">
              <SheetClose>Done</SheetClose>
            </SheetContent>
          </Sheet>
        </NextIntlClientProvider>
      )
      const trigger = screen.getByRole('button', { name: 'Open view' })
      fireEvent.click(trigger)
      const dialog = screen.getByRole('dialog', { name: 'View' })
      expect(dialog).toHaveAttribute('data-sara-mobile-drawer')
      expect(dialog).toHaveAttribute('data-fit', 'content')
      expect(trigger).toHaveAttribute('aria-controls', dialog.id)
      fireEvent.click(screen.getByRole('button', { name: 'Done' }))
      expect(changed).toHaveBeenLastCalledWith(false)
      await waitFor(() => expect(trigger).toHaveFocus())
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('exposes a visible title, safe-area class, side, size, and close control', async () => {
    render(
      <Sheet>
        <SheetTrigger>Open sheet</SheetTrigger>
        <SheetContent
          side="bottom"
          size="md"
          title="Mobile filters"
          description="Filter the current list"
          closeLabel="Close sheet"
        >
          <input aria-label="Filter query" />
        </SheetContent>
      </Sheet>
    )

    fireEvent.click(screen.getByRole('button', { name: 'Open sheet' }))
    const dialog = await screen.findByRole('dialog', { name: 'Mobile filters' })
    expect(dialog).toHaveAttribute('data-side', 'bottom')
    expect(dialog).toHaveAttribute('data-size', 'md')
    expect(dialog).toHaveClass('safe-area-inset-bottom')
    expect(screen.getByRole('button', { name: 'Close sheet' })).toBeVisible()
  })

  it('paints the header with the panel tone only when asked', async () => {
    render(
      <Sheet defaultOpen>
        <SheetContent title="Tone" closeLabel="Close" headerTone="panel">
          <p>Body</p>
        </SheetContent>
      </Sheet>
    )
    const header = (await screen.findByRole('dialog', { name: 'Tone' })).querySelector('header')
    expect(header).toHaveAttribute('data-tone', 'panel')
  })

  it('restores focus to its trigger when the close control is used', async () => {
    render(
      <Sheet>
        <SheetTrigger>Open panel</SheetTrigger>
        <SheetContent title="Panel" description="Panel details" closeLabel="Close panel">
          <button type="button">Panel action</button>
        </SheetContent>
      </Sheet>
    )

    const trigger = screen.getByRole('button', { name: 'Open panel' })
    fireEvent.click(trigger)
    fireEvent.click(await screen.findByRole('button', { name: 'Close panel' }))
    await waitFor(() => expect(trigger).toHaveFocus())
  })

  it('moves focus inside and closes on Escape', async () => {
    render(
      <Sheet>
        <SheetTrigger>Open keyboard panel</SheetTrigger>
        <SheetContent
          title="Keyboard panel"
          description="Keyboard behavior"
          closeLabel="Close panel"
        >
          <input aria-label="Panel input" />
        </SheetContent>
      </Sheet>
    )

    const trigger = screen.getByRole('button', { name: 'Open keyboard panel' })
    fireEvent.click(trigger)
    await waitFor(() => expect(screen.getByRole('textbox', { name: 'Panel input' })).toHaveFocus())
    fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' })
    await waitFor(() => expect(trigger).toHaveFocus())
  })

  it('focuses a prefilled first field without selecting its text', async () => {
    render(
      <Sheet defaultOpen>
        <SheetContent title="Edit" closeLabel="Close sheet">
          <input aria-label="Name" defaultValue="Alpha" />
        </SheetContent>
      </Sheet>
    )
    const field = (await screen.findByRole('textbox', { name: 'Name' })) as HTMLInputElement
    await waitFor(() => expect(field).toHaveFocus())
    expect([field.selectionStart, field.selectionEnd]).toEqual([5, 5])
  })
})
