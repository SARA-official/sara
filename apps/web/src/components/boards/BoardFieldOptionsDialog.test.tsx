import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { NextIntlClientProvider } from 'next-intl'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import boardsMessages from '../../../messages/en/boards.json'
import { replaceBoardFieldOptions } from '@/lib/api/board-fields'

import { BoardFieldOptionsDialog } from './BoardFieldOptionsDialog'
import { entityField, FIXTURE_BOARD_ID } from './__tests__/entity-schema-fixture'

vi.mock('@/lib/api/board-fields', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api/board-fields')>()
  return { ...actual, replaceBoardFieldOptions: vi.fn() }
})

const replace = vi.mocked(replaceBoardFieldOptions)
const FIELD_ID = '12121212-1212-4212-8212-121212121212'

function lane(key: string, label: string, sortOrder: number, archived = false, isDefault = false) {
  return {
    id: `${key.padEnd(8, '0')}-1212-4212-8212-121212121212`,
    field_definition_id: FIELD_ID,
    key,
    label,
    color: null,
    sort_order: sortOrder,
    is_default: isDefault,
    archived_at: archived ? '2026-09-01T00:00:00.000Z' : null,
  }
}

const stageField = entityField(FIELD_ID, 'Stage', 'status', {
  scope: 'board_membership',
  writable: true,
  options: [lane('todo', 'Todo', 0), lane('doing', 'Doing', 1), lane('later', 'Later', 2, true)],
})

function renderDialog(field = stageField) {
  const onSaved = vi.fn()
  const onOpenChange = vi.fn()
  render(
    <NextIntlClientProvider locale="en" messages={{ boards: boardsMessages }}>
      <BoardFieldOptionsDialog
        boardId={FIXTURE_BOARD_ID}
        field={field}
        schemaVersion={7}
        open
        onSaved={onSaved}
        onOpenChange={onOpenChange}
      />
    </NextIntlClientProvider>
  )
  return { onSaved, onOpenChange }
}

beforeEach(() => {
  replace.mockReset()
  replace.mockResolvedValue({} as never)
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    }
  )
})

describe('BoardFieldOptionsDialog', () => {
  it('edits lane names and order, archives removals, and restores archived options after confirmation', async () => {
    const { onSaved, onOpenChange } = renderDialog()
    const dialog = screen.getByRole('dialog', { name: 'Manage lanes for Stage' })
    expect(within(dialog).getByRole('textbox', { name: 'Lane 1' })).toHaveValue('Todo')
    expect(within(dialog).getByRole('textbox', { name: 'Lane 2' })).toHaveValue('Doing')

    fireEvent.change(within(dialog).getByRole('textbox', { name: 'Lane 2' }), {
      target: { value: 'In progress' },
    })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Add lane' }))
    const newLane = within(dialog).getByRole('textbox', { name: 'Lane 3' })
    fireEvent.change(newLane, { target: { value: 'Review' } })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Move Todo down' }))
    fireEvent.click(within(dialog).getByRole('button', { name: 'Remove Todo' }))
    fireEvent.click(within(dialog).getByRole('button', { name: 'Restore Later' }))
    fireEvent.click(within(dialog).getAllByRole('checkbox')[1]!)
    fireEvent.click(within(dialog).getByRole('button', { name: 'Review changes' }))

    const confirmation = screen.getByRole('alertdialog', { name: 'Save lane changes?' })
    expect(confirmation).toHaveTextContent(
      'Removed options are archived and existing values are kept.'
    )
    expect(replace).not.toHaveBeenCalled()
    fireEvent.click(within(confirmation).getByRole('button', { name: 'Save lanes' }))
    await waitFor(() => expect(onSaved).toHaveBeenCalledOnce())

    expect(replace).toHaveBeenCalledWith(
      FIXTURE_BOARD_ID,
      FIELD_ID,
      7,
      [
        { key: 'doing', label: 'In progress', color: null, sort_order: 0, is_default: false },
        expect.objectContaining({ label: 'Review', color: null, sort_order: 1, is_default: true }),
        { key: 'later', label: 'Later', color: null, sort_order: 2, is_default: false },
      ],
      expect.stringMatching(/^[a-f0-9-]{36}$/)
    )
    expect(onOpenChange).toHaveBeenCalledWith(false)
  })

  it('keeps a status field from becoming an empty lane set', () => {
    renderDialog(
      entityField(FIELD_ID, 'Stage', 'status', {
        scope: 'board_membership',
        writable: true,
        options: [lane('todo', 'Todo', 0)],
      })
    )
    const dialog = screen.getByRole('dialog', { name: 'Manage lanes for Stage' })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Remove Todo' }))
    expect(within(dialog).getByRole('alert')).toHaveTextContent(
      'A status field needs at least one lane.'
    )
    expect(within(dialog).getByRole('button', { name: 'Review changes' })).toBeDisabled()
  })
})
