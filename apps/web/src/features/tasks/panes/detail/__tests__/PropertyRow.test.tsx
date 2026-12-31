import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { PropertyRow, type PropertyRowProps } from '../PropertyRow'

const labels = {
  rename: 'Rename',
  edit: 'Edit property',
  visibility: 'Property visibility',
  duplicate: 'Duplicate property',
  delete: 'Delete property',
  reorder: 'Adjust order',
  close: 'Close property actions',
  grabber: 'Drag to adjust sheet',
}

function renderRow(props: Partial<PropertyRowProps> = {}) {
  const onLabelAction = vi.fn()
  render(
    <dl>
      <PropertyRow
        propertyId="qa-relation"
        label="QA Relation 20261002 with a complete accessible name"
        mobile={false}
        labelActions={['rename', 'visibility', 'reorder']}
        labelActionLabels={labels}
        onLabelAction={onLabelAction}
        {...props}
      >
        <button type="button" onClick={vi.fn()}>
          Open value editor
        </button>
      </PropertyRow>
    </dl>
  )
  return onLabelAction
}

describe('Task property row label actions', () => {
  it('opens label actions from the full label and forwards the selected action', async () => {
    const onLabelAction = renderRow()
    const label = 'QA Relation 20261002 with a complete accessible name'

    expect(screen.getByText(label)).toHaveAttribute('title', label)
    fireEvent.click(screen.getByRole('button', { name: label }))
    fireEvent.click(await screen.findByRole('button', { name: 'Rename' }))

    expect(onLabelAction).toHaveBeenCalledTimes(1)
    expect(onLabelAction).toHaveBeenCalledWith('rename', 'qa-relation')
    expect(screen.queryByRole('button', { name: /Options for/u })).not.toBeInTheDocument()
  })

  it('keeps the value editor separate from the property label sheet', () => {
    renderRow()

    fireEvent.click(screen.getByRole('button', { name: 'Open value editor' }))

    expect(screen.queryByRole('heading', { name: /QA Relation/u })).not.toBeInTheDocument()
  })

  it('leaves a plain label when no label actions are available', () => {
    renderRow({ labelActions: [] })

    expect(screen.getByText('QA Relation 20261002 with a complete accessible name')).toBeVisible()
    expect(screen.queryByRole('button', { name: /QA Relation/u })).not.toBeInTheDocument()
  })
})
