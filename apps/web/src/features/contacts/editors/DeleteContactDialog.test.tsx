import { render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import userEvent from '@testing-library/user-event'
import { DeleteContactDialog } from './DeleteContactDialog'

describe('DeleteContactDialog', () => {
  it('explains the retention and shared communication behavior', () => {
    render(
      <DeleteContactDialog
        contactName="Ada Lovelace"
        open
        onOpenChange={vi.fn()}
        onDelete={vi.fn()}
      />
    )
    expect(screen.getByText(/30 days before permanent deletion/i)).toBeInTheDocument()
    expect(
      screen.getByText(/Shared emails, tasks, and documents remain available/i)
    ).toBeInTheDocument()
  })

  it('only offers undo after confirmed delete and calls the supplied restore endpoint', async () => {
    const onDelete = vi.fn().mockResolvedValue(undefined)
    const onRestore = vi.fn().mockResolvedValue(undefined)
    const user = userEvent.setup()
    render(
      <DeleteContactDialog
        contactName="Ada Lovelace"
        open
        onOpenChange={vi.fn()}
        onDelete={onDelete}
        onRestore={onRestore}
      />
    )
    await user.click(screen.getByRole('button', { name: 'Move to Trash' }))
    await user.click(await screen.findByRole('button', { name: /Undo: Restore contact/i }))
    expect(onDelete).toHaveBeenCalledOnce()
    expect(onRestore).toHaveBeenCalledOnce()
  })
})
