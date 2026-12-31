import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { useState } from 'react'
import { vi } from 'vitest'

import { AlertDialog, AlertDialogContent, AlertDialogTrigger } from './AlertDialog'

describe('AlertDialog', () => {
  function renderAlert(onConfirm = vi.fn()) {
    render(
      <AlertDialog>
        <AlertDialogTrigger>Open confirmation</AlertDialogTrigger>
        <AlertDialogContent
          title="Delete record?"
          verb="Delete"
          target="Record Alpha"
          consequence="The record cannot be restored."
          cancelLabel="Keep record"
          confirmLabel="Delete record"
          onConfirm={onConfirm}
        />
      </AlertDialog>
    )
    return onConfirm
  }

  it('requires and wires verb, target, consequence, title, and actions', async () => {
    const onConfirm = renderAlert()
    fireEvent.click(screen.getByRole('button', { name: 'Open confirmation' }))

    const dialog = await screen.findByRole('alertdialog', { name: 'Delete record?' })
    expect(dialog).toHaveAccessibleDescription('Delete Record Alpha The record cannot be restored.')
    fireEvent.click(screen.getByRole('button', { name: 'Delete record' }))
    expect(onConfirm).toHaveBeenCalledOnce()
  })

  it('treats Escape and an outside click as cancel, never confirm', async () => {
    const onConfirm = renderAlert()
    const trigger = screen.getByRole('button', { name: 'Open confirmation' })
    fireEvent.click(trigger)
    expect(await screen.findByRole('alertdialog')).toBeVisible()

    fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' })
    await waitFor(() => expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument())
    expect(onConfirm).not.toHaveBeenCalled()
    await waitFor(() => expect(trigger).toHaveFocus())

    fireEvent.click(trigger)
    expect(await screen.findByRole('alertdialog')).toBeVisible()
    const overlay = document.querySelector('.sara-alert-dialog__overlay')
    expect(overlay).not.toBeNull()
    fireEvent.click(overlay as HTMLElement)

    await waitFor(() => expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument())
    expect(onConfirm).not.toHaveBeenCalled()
    await waitFor(() => expect(trigger).toHaveFocus())
  })

  it('returns focus to the opener of a dialog without its own trigger', async () => {
    function Controlled() {
      const [open, setOpen] = useState(false)
      return (
        <>
          <button type="button" onClick={() => setOpen(true)}>Delete</button>
          <AlertDialog open={open} onOpenChange={setOpen}>
            <AlertDialogContent
              title="Delete record?"
              description="The record cannot be restored."
              cancelLabel="Keep record"
              confirmLabel="Delete record"
              onConfirm={() => undefined}
            />
          </AlertDialog>
        </>
      )
    }
    render(<Controlled />)
    const opener = screen.getByRole('button', { name: 'Delete' })
    opener.focus()
    fireEvent.click(opener)
    expect(await screen.findByRole('alertdialog')).toBeVisible()
    fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' })
    await waitFor(() => expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument())
    await waitFor(() => expect(opener).toHaveFocus())
  })

  it('blocks Escape while the confirmed action runs', () => {
    const onOpenChange = vi.fn()
    const onConfirm = vi.fn()
    render(
      <AlertDialog open onOpenChange={onOpenChange}>
        <AlertDialogContent
          title="Delete record?"
          description="The record cannot be restored."
          cancelLabel="Keep record"
          confirmLabel="Delete record"
          confirmLoading
          onConfirm={onConfirm}
        />
      </AlertDialog>
    )
    fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' })
    expect(onOpenChange).not.toHaveBeenCalled()
    expect(onConfirm).not.toHaveBeenCalled()
    expect(screen.getByRole('alertdialog')).toBeVisible()
  })

  it('confirms a harmless step with one description and shows that it runs', () => {
    render(
      <AlertDialog open onOpenChange={() => undefined}>
        <AlertDialogContent
          title="Apply rules"
          description="Recent mail is rated again."
          cancelLabel="Cancel"
          confirmLabel="Apply"
          confirmTone="primary"
          confirmLoading
          onConfirm={() => undefined}
        />
      </AlertDialog>
    )
    expect(screen.getByRole('alertdialog')).toHaveAccessibleDescription('Recent mail is rated again.')
    expect(screen.getByRole('button', { name: 'Apply' })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Apply' })).toHaveAttribute('aria-busy', 'true')
  })

  it('ignores an outside click while the confirmed action runs, and only then', () => {
    const onOpenChange = vi.fn()
    const dialog = (running: boolean) => (
      <AlertDialog open onOpenChange={onOpenChange}>
        <AlertDialogContent
          title="Delete record?"
          description="The record cannot be restored."
          cancelLabel="Keep record"
          confirmLabel="Delete record"
          confirmLoading={running}
          onConfirm={() => undefined}
        />
      </AlertDialog>
    )
    const { rerender } = render(dialog(true))
    const overlay = () => document.querySelector('.sara-alert-dialog__overlay') as HTMLElement
    fireEvent.click(overlay())
    expect(onOpenChange).not.toHaveBeenCalled()
    rerender(dialog(false))
    fireEvent.click(overlay())
    expect(onOpenChange).toHaveBeenCalledWith(false)
  })
})
