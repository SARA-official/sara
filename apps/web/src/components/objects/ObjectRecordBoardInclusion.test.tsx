import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { NextIntlClientProvider } from 'next-intl'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { readBoards } from '@/lib/api/boards'
import { includeObjectRecordInBoard } from '@/lib/api/objects'
import { ObjectRecordBoardInclusion } from './ObjectRecordBoardInclusion'

vi.mock('@/lib/api/boards', () => ({ readBoards: vi.fn() }))
vi.mock('@/lib/api/objects', () => ({ includeObjectRecordInBoard: vi.fn() }))

const messages = {
  objects: {
    record: {
      addToBoard: 'Add to Board',
      chooseBoard: 'Choose a matching Board',
      boardsLoading: 'Loading matching Boards…',
      noMatchingBoards: 'No matching Board is available.',
      boardAdded: 'Record added to Board.',
      boardAddFailed: 'The record could not be added.',
    },
  },
}

describe('boardless record inclusion', () => {
  beforeEach(() => {
    HTMLElement.prototype.scrollIntoView = vi.fn()
    vi.mocked(readBoards).mockReset()
    vi.mocked(includeObjectRecordInBoard).mockReset()
  })

  it('offers only a Board bound to the exact object type and uses canonical membership inclusion', async () => {
    const user = userEvent.setup()
    vi.mocked(readBoards).mockResolvedValueOnce([
      { id: 'matching', name: 'Deals', primaryEntityTypeId: 'deal-type' },
      { id: 'foreign', name: 'Contacts', primaryEntityTypeId: 'contact-type' },
      { id: 'unknown', name: 'Unknown binding' },
    ])
    vi.mocked(includeObjectRecordInBoard).mockResolvedValueOnce({ changed: true } as never)
    render(
      <NextIntlClientProvider locale="en" messages={messages}>
        <ObjectRecordBoardInclusion recordId="record-id" typeId="deal-type" />
      </NextIntlClientProvider>
    )
    const choice = await screen.findByRole('combobox', { name: 'Add to Board' })
    fireEvent.keyDown(choice, { key: 'ArrowDown' })
    expect(screen.getAllByRole('option').map((option) => option.textContent)).toEqual(['Deals'])
    fireEvent.click(screen.getByRole('option', { name: 'Deals' }))
    await user.click(screen.getByRole('button', { name: 'Add to Board' }))
    await waitFor(() =>
      expect(includeObjectRecordInBoard).toHaveBeenCalledWith('record-id', 'matching')
    )
    expect(await screen.findByRole('status')).toHaveTextContent('Record added to Board.')
  })
})
