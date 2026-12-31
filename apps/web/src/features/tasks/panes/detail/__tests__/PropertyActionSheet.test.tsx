import { useState } from 'react'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import {
  PropertyActionSheet,
  type PropertyActionLabels,
  type PropertyRowLabelAction,
} from '../PropertyActionSheet'

const labels: PropertyActionLabels = {
  rename: 'Rename',
  edit: 'Edit property',
  visibility: 'Property visibility',
  duplicate: 'Duplicate property',
  delete: 'Delete property',
  reorder: 'Adjust order',
  close: 'Close property actions',
  grabber: 'Drag to adjust sheet',
}

function renderSheet({
  mobile,
  actions,
  onAction = vi.fn(),
}: {
  mobile: boolean
  actions: readonly PropertyRowLabelAction[]
  onAction?: (action: PropertyRowLabelAction, propertyId: string) => void
}) {
  function Harness() {
    const [open, setOpen] = useState(false)
    return (
      <PropertyActionSheet
        mobile={mobile}
        propertyId="field-qa-text"
        label="QA Text field with the complete property name"
        actions={actions}
        labels={labels}
        open={open}
        onOpenChange={setOpen}
        onAction={onAction}
        trigger={
          <button type="button" onClick={mobile ? () => setOpen(true) : undefined}>
            Open property actions
          </button>
        }
      />
    )
  }
  render(<Harness />)
  return onAction
}

describe('PropertyActionSheet', () => {
  it('shows only the supplied native actions in the mobile sheet and forwards the selected property', async () => {
    const onAction = vi.fn()
    renderSheet({ mobile: true, actions: ['visibility', 'reorder'], onAction })

    fireEvent.click(screen.getByRole('button', { name: 'Open property actions' }))

    expect(
      await screen.findByRole('heading', {
        name: 'QA Text field with the complete property name',
      })
    ).toBeInTheDocument()
    expect(screen.getByRole('dialog')).toHaveAttribute('data-fit', 'content')
    expect(screen.queryByRole('slider')).toBeNull()
    expect(screen.getByRole('button', { name: 'Property visibility' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Adjust order' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Delete property' })).not.toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Property visibility' }))

    expect(onAction).toHaveBeenCalledWith('visibility', 'field-qa-text')
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
  })

  it('opens as a desktop popover and keeps the full label in its heading', async () => {
    const onAction = vi.fn()
    renderSheet({ mobile: false, actions: ['rename', 'delete'], onAction })

    fireEvent.click(screen.getByRole('button', { name: 'Open property actions' }))

    expect(
      await screen.findByRole('heading', {
        name: 'QA Text field with the complete property name',
      })
    ).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Delete property' }))

    expect(onAction).toHaveBeenCalledWith('delete', 'field-qa-text')
  })
})
