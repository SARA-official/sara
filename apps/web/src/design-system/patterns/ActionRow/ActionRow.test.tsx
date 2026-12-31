import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

import { ActionRow, ActionRowList } from './ActionRow'

describe('ActionRow', () => {
  it('runs its action and stays quiet when disabled', () => {
    const onMove = vi.fn()
    const onDelete = vi.fn()
    render(
      <ActionRowList label="File">
        <ActionRow icon="action.moveToFolder" label="Move" description="Choose a folder" onClick={onMove} />
        <ActionRow icon="action.delete" label="Delete" tone="danger" disabled onClick={onDelete} />
      </ActionRowList>
    )
    expect(screen.getByRole('group', { name: 'File' })).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: /Move/u }))
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }))
    expect(onMove).toHaveBeenCalledTimes(1)
    expect(onDelete).not.toHaveBeenCalled()
  })

  it('draws the compact row of a menu with the small icon, and no lines between such rows', () => {
    render(
      <ActionRowList label="Menu" divider="none">
        <ActionRow density="compact" icon="entity.checklist" label="Notes" trailing={0} />
      </ActionRowList>
    )
    expect(screen.getByRole('group', { name: 'Menu' })).toHaveAttribute('data-divider', 'none')
    const row = screen.getByRole('button', { name: /Notes/u })
    expect(row).toHaveAttribute('data-density', 'compact')
    // A count of nothing is a value, not a missing one.
    expect(row).toHaveTextContent('Notes0')
  })
})
