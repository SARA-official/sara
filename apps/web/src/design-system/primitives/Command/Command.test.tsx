import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import * as React from 'react'
import { createRef } from 'react'
import { beforeAll, describe, expect, it, vi } from 'vitest'

import {
  Command,
  CommandDialog,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
  CommandSeparator,
  CommandShortcut,
} from './Command'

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

describe('Command', () => {
  it('renders the coherent API, forwards refs, and merges class names last', () => {
    const ref = createRef<HTMLDivElement>()
    const { container } = render(
      <Command
        ref={ref}
        label="Search actions"
        className="consumer-command"
        keyboardHelp="Use arrows, Enter, and Escape"
        resultCount={2}
        resultCountLabel={(count) => `${count} results`}
      >
        <CommandInput aria-label="Search actions" />
        <CommandList>
          <CommandEmpty>No matches</CommandEmpty>
          <CommandGroup heading="Actions">
            <CommandItem value="create">
              Create
              <CommandShortcut>Enter</CommandShortcut>
            </CommandItem>
            <CommandSeparator />
            <CommandItem value="archive">Archive</CommandItem>
          </CommandGroup>
        </CommandList>
      </Command>
    )

    expect(ref.current).toBe(container.firstElementChild)
    expect(ref.current).toHaveClass('consumer-command')
    expect(screen.getByText('Use arrows, Enter, and Escape')).toBeVisible()
    expect(screen.getByText('2 results')).toHaveAttribute('aria-live', 'polite')
  })

  it('opens a dialog with the non-conflicting Alt+Shift+K shortcut', async () => {
    function Fixture() {
      const [open, setOpen] = React.useState(false)
      return (
        <CommandDialog
          open={open}
          onOpenChange={setOpen}
          title="Actions"
          description="Choose an action"
          closeLabel="Close actions"
          label="Search actions"
        >
          <CommandInput aria-label="Search actions" />
          <CommandList>
            <CommandItem value="create">Create</CommandItem>
          </CommandList>
        </CommandDialog>
      )
    }

    render(<Fixture />)
    fireEvent.keyDown(document, { key: 'K', code: 'KeyK', altKey: true, shiftKey: true })
    expect(await screen.findByRole('dialog')).toBeVisible()
    expect(screen.getByRole('heading', { name: 'Actions' })).toBeVisible()
  })

  it('keeps the dialog named and described when `bare` hides the header', async () => {
    function Fixture({ bare }: { bare: boolean }) {
      return (
        <CommandDialog
          bare={bare}
          open
          onOpenChange={() => {}}
          title="Actions"
          description="Choose an action"
          closeLabel="Close actions"
          label="Search actions"
        >
          <CommandInput aria-label="Search actions" />
          <CommandList>
            <CommandItem value="create">Create</CommandItem>
          </CommandList>
        </CommandDialog>
      )
    }

    // The default is unchanged: the header block draws, and nothing opts into the bare surface.
    const plain = render(<Fixture bare={false} />)
    const plainHeading = await screen.findByRole('heading', { name: 'Actions' })
    expect(plainHeading.closest('header')).not.toHaveClass('sara-dialog__header--hidden')
    plain.unmount()

    render(<Fixture bare />)

    // Still a heading and still the dialog's accessible name — hidden visually, never removed.
    const heading = await screen.findByRole('heading', { name: 'Actions' })
    expect(heading.closest('header')).toHaveClass('sara-dialog__header--hidden')
    expect(screen.getByText('Choose an action')).toBeInTheDocument()
    expect(screen.getByRole('dialog')).toHaveAccessibleName('Actions')
    expect(screen.getByRole('dialog')).toHaveAccessibleDescription('Choose an action')

    // The one door stays reachable.
    expect(screen.getByRole('button', { name: 'Close actions' })).toBeInTheDocument()
  })

  it('supports keyboard-first item selection', async () => {
    const onSelect = vi.fn()
    render(
      <Command label="Search actions">
        <CommandInput aria-label="Search actions" />
        <CommandList>
          <CommandItem value="create" onSelect={onSelect}>
            Create
          </CommandItem>
          <CommandItem value="archive" onSelect={onSelect}>
            Archive
          </CommandItem>
        </CommandList>
      </Command>
    )

    const input = screen.getByRole('combobox', { name: 'Search actions' })
    input.focus()
    fireEvent.keyDown(input, { key: 'ArrowDown' })
    fireEvent.keyDown(input, { key: 'Enter' })
    await waitFor(() => expect(onSelect).toHaveBeenCalledWith('archive'))
  })
})
