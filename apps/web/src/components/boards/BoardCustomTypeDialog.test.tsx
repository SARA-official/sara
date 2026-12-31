import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { NextIntlClientProvider } from 'next-intl'
import { describe, expect, it, vi } from 'vitest'
import enBoardsMessages from '../../../messages/en/boards.json'
import { createBoardEntityType } from '@/lib/api/board-entity-types'
import { availableObjectTypeKey, BoardCustomTypeDialog } from '@/features/boards/BoardCustomTypeDialog'

vi.mock('@/lib/api/board-entity-types', () => ({
  BoardEntityTypeApiRequestError: class BoardEntityTypeApiRequestError extends Error {},
  createBoardEntityType: vi.fn(),
}))

describe('BoardCustomTypeDialog', () => {
  it('keeps a readable stable key and advances a known collision', () => {
    expect(availableObjectTypeKey('Deal', [])).toBe('deal')
    expect(availableObjectTypeKey('Deal', ['deal', 'deal_2'])).toBe('deal_3')
  })
  it('returns keyboard focus to Review when confirmation is canceled', async () => {
    const user = userEvent.setup()
    render(
      <NextIntlClientProvider locale="en" messages={{ boards: enBoardsMessages }}>
        <BoardCustomTypeDialog open onOpenChange={vi.fn()} onCreated={vi.fn()} />
      </NextIntlClientProvider>
    )
    await user.type(screen.getByRole('textbox', { name: 'Singular name' }), 'Invoice')
    await user.type(screen.getByRole('textbox', { name: 'Plural name' }), 'Invoices')
    const review = screen.getByRole('button', { name: 'Review creation' })
    await user.click(review)
    const cancel = screen.getByRole('button', { name: 'Cancel' })
    expect(cancel).toHaveFocus()
    await user.keyboard('{Enter}')
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Review creation' })).toHaveFocus()
    )
    expect(createBoardEntityType).not.toHaveBeenCalled()
  })

  it('requires review and explicit confirmation before creating a blank type', async () => {
    const onCreated = vi.fn()
    const onOpenChange = vi.fn()
    vi.mocked(createBoardEntityType).mockResolvedValueOnce({
      entity_type: { name_singular: 'Invoice' },
    } as never)
    const user = userEvent.setup()
    render(
      <NextIntlClientProvider locale="en" messages={{ boards: enBoardsMessages }}>
        <BoardCustomTypeDialog open onOpenChange={onOpenChange} onCreated={onCreated} />
      </NextIntlClientProvider>
    )
    await user.type(screen.getByRole('textbox', { name: 'Singular name' }), 'Invoice')
    await user.type(screen.getByRole('textbox', { name: 'Plural name' }), 'Invoices')
    expect(createBoardEntityType).not.toHaveBeenCalled()
    await user.click(screen.getByRole('button', { name: 'Review creation' }))
    expect(screen.getByRole('alertdialog')).toHaveTextContent('No Board is created yet.')
    expect(createBoardEntityType).not.toHaveBeenCalled()
    await user.click(screen.getByRole('button', { name: 'Create type' }))
    expect(createBoardEntityType).toHaveBeenCalledWith(
      expect.objectContaining({
        key: expect.stringMatching(/^invoice_[a-f0-9]{8}$/),
        name_singular: 'Invoice',
        name_plural: 'Invoices',
      }),
      expect.any(String)
    )
    expect(onCreated).toHaveBeenCalledWith('Invoice')
    expect(onOpenChange).toHaveBeenCalledWith(false)
  })
})
