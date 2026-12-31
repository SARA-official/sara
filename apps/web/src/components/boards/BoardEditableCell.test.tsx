import { renderBoardFormattedValue } from '@/features/boards/BoardFormattedFieldValue'
import { act, fireEvent, render, screen } from '@testing-library/react'
import { NextIntlClientProvider } from 'next-intl'
import { describe, expect, it, vi } from 'vitest'

import boardsMessages from '../../../messages/en/boards.json'

import { BoardTable, type BoardTableEditing } from '@/features/boards/BoardTable'
import type { BoardPresentationColumn, BoardPresentationRow } from '@/features/boards/boardPresentation'

const SUMMARY = '11111111-1111-4111-8111-111111111111'
const DONE = '22222222-2222-4222-8222-222222222222'
const DUE = '33333333-3333-4333-8333-333333333333'
const OBJECT = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'

const COLUMNS: BoardPresentationColumn[] = [
  {
    key: SUMMARY,
    header: 'Summary',
    field: { scope: 'object', field_id: SUMMARY },
    fieldType: 'text',
    writable: true,
  },
  {
    key: DONE,
    header: 'Done',
    field: { scope: 'object', field_id: DONE },
    fieldType: 'checkbox',
    writable: true,
  },
  {
    key: DUE,
    header: 'Due',
    field: { scope: 'object', field_id: DUE },
    fieldType: 'datetime',
    writable: true,
  },
]

function rowWith(cells: Record<string, unknown>): BoardPresentationRow {
  return {
    object_ref_id: OBJECT,
    cells,
    membershipId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
    cellTokens: { [SUMMARY]: null, [DONE]: null, [DUE]: null },
  }
}

function renderTable(row: BoardPresentationRow, timeZone?: string) {
  const onCommit = vi.fn<Parameters<BoardTableEditing['onCommit']>, void>()
  const editing: BoardTableEditing = {
    statusOf: () => null,
    conflictDraftOf: () => null,
    onCommit,
    onResolveConflict: vi.fn(),
    announcement: null,
    ...(timeZone ? { timeZone } : {}),
  }
  render(
    <NextIntlClientProvider locale="en" messages={{ boards: boardsMessages }} timeZone="UTC">
      <BoardTable
        caption="Tasks"
        columns={COLUMNS}
        rows={[row]}
        emptyState={{ title: 'Empty', description: 'Nothing here' }}
        editing={editing}
      />
    </NextIntlClientProvider>
  )
  return onCommit
}

function open(column: string): void {
  fireEvent.click(screen.getByRole('button', { name: new RegExp(`Edit ${column}:`) }))
}

describe('BoardEditableCell', { timeout: 30_000 }, () => {
  it('keeps the phone link outside the existing edit action and edits it as telephone text', () => {
    const onCommit = vi.fn()
    const column = { ...COLUMNS[0]!, fieldConfig: { format: 'phone' },
      renderCell: (value: unknown) => renderBoardFormattedValue(value, { format: 'phone' }, 'en') }
    render(<NextIntlClientProvider locale="en" messages={{ boards: boardsMessages }}>
      <BoardTable caption="TEST 10.81 Phone" columns={[column]} rows={[rowWith({ [SUMMARY]: '+43 123 456' })]}
        emptyState={{ title: 'Empty', description: 'Nothing here' }}
        editing={{ statusOf: () => null, conflictDraftOf: () => null, onCommit,
          onResolveConflict: vi.fn(), announcement: null }} />
    </NextIntlClientProvider>)
    const link = screen.getByRole('link', { name: '+43 123 456' })
    expect(link).toHaveAttribute('href', ['tel:', '+43123456'].join(''))
    expect(link.closest('button')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: new RegExp(`Edit ${column.header}`) }))
    expect(screen.getByRole('textbox')).toHaveAttribute('type', 'tel')
    expect(onCommit).not.toHaveBeenCalled()
  })

  it('refuses clearing a required text in place, without a write', async () => {
    const onCommit = vi.fn<Parameters<BoardTableEditing['onCommit']>, void>()
    render(
      <NextIntlClientProvider locale="en" messages={{ boards: boardsMessages }} timeZone="UTC">
        <BoardTable
          caption="Tasks"
          columns={[{ ...COLUMNS[0]!, required: true }]}
          rows={[rowWith({ [SUMMARY]: 'Ship it' })]}
          emptyState={{ title: 'Empty', description: 'Nothing here' }}
          editing={{
            statusOf: () => null,
            conflictDraftOf: () => null,
            onCommit,
            onResolveConflict: vi.fn(),
            announcement: null,
          }}
        />
      </NextIntlClientProvider>
    )
    open('Summary')
    const input = await screen.findByRole('textbox', { name: 'Summary' })
    fireEvent.change(input, { target: { value: '' } })
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(await screen.findByText('This field needs a value.')).toBeInTheDocument()
    expect(screen.getByRole('textbox', { name: 'Summary' })).toBe(input)
    expect(onCommit).not.toHaveBeenCalled()
  })

  describe('writes nothing when the draft is still the one it opened with', () => {
    it('a text with surrounding spaces, closed with Enter and by leaving it', async () => {
      const onCommit = renderTable(rowWith({ [SUMMARY]: '  padded  ', [DONE]: true, [DUE]: null }))
      open('Summary')
      let input = await screen.findByRole('textbox', { name: 'Summary' })
      expect(input).toHaveValue('  padded  ')
      fireEvent.keyDown(input, { key: 'Enter' })
      open('Summary')
      input = await screen.findByRole('textbox', { name: 'Summary' })
      fireEvent.blur(input)
      expect(screen.queryByRole('textbox', { name: 'Summary' })).not.toBeInTheDocument()
      expect(onCommit).not.toHaveBeenCalled()
    })

    it('an empty checkbox (null), which its editor shows unchecked', async () => {
      const onCommit = renderTable(rowWith({ [SUMMARY]: 'x', [DONE]: null, [DUE]: null }))
      open('Done')
      const checkbox = await screen.findByRole('checkbox', { name: 'Done' })
      expect(checkbox).not.toBeChecked()
      fireEvent.keyDown(checkbox, { key: 'Enter' })
      expect(screen.queryByRole('checkbox', { name: 'Done' })).not.toBeInTheDocument()
      expect(onCommit).not.toHaveBeenCalled()
    })

    it('a date-time with seconds, which its editor shows to the minute', async () => {
      const onCommit = renderTable(
        rowWith({ [SUMMARY]: 'x', [DONE]: true, [DUE]: '2026-09-25T10:30:45.000Z' }),
        'UTC'
      )
      open('Due')
      const input = await screen.findByLabelText('Due')
      expect(input).toHaveValue('2026-09-25T10:30')
      fireEvent.keyDown(input, { key: 'Enter' })
      expect(screen.queryByLabelText('Due')).not.toBeInTheDocument()
      expect(onCommit).not.toHaveBeenCalled()
    })

    it('still writes a changed draft', async () => {
      const onCommit = renderTable(rowWith({ [SUMMARY]: '  padded  ', [DONE]: null, [DUE]: null }))
      open('Done')
      const checkbox = await screen.findByRole('checkbox', { name: 'Done' })
      fireEvent.click(checkbox)
      fireEvent.keyDown(checkbox, { key: 'Enter' })
      expect(onCommit).toHaveBeenCalledTimes(1)
      expect(onCommit.mock.calls[0]![2]).toEqual({ input: { boolean: true }, display: true })
    })
  })

  it('shows and reads a date-time in the renderer’s zone, not the device’s', async () => {
    // Kiritimati is UTC+14 all year: no device running these tests shares its wall clock.
    const onCommit = renderTable(
      rowWith({ [SUMMARY]: 'x', [DONE]: true, [DUE]: '2026-09-25T10:30:00.000Z' }),
      'Pacific/Kiritimati'
    )
    open('Due')
    const input = await screen.findByLabelText('Due')
    expect(input).toHaveValue('2026-09-26T00:30')
    fireEvent.change(input, { target: { value: '2026-09-26T02:00' } })
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(onCommit).toHaveBeenCalledTimes(1)
    expect(onCommit.mock.calls[0]![2]).toEqual({
      input: { datetime: '2026-09-25T12:00:00.000Z' },
      display: '2026-09-25T12:00:00.000Z',
    })
  })

  describe('a blur fired while the editor closes commits nothing', () => {
    it('after Escape: the cancelled draft is not written', async () => {
      const onCommit = renderTable(rowWith({ [SUMMARY]: 'Ship it', [DONE]: true, [DUE]: null }))
      open('Summary')
      const input = await screen.findByRole('textbox', { name: 'Summary' })
      fireEvent.change(input, { target: { value: 'Cancelled' } })
      // Both events reach the editor before React re-renders it, as when the input's removal blurs.
      act(() => {
        fireEvent.keyDown(input, { key: 'Escape' })
        fireEvent.blur(input)
      })
      expect(screen.queryByRole('textbox', { name: 'Summary' })).not.toBeInTheDocument()
      expect(onCommit).not.toHaveBeenCalled()
    })

    it('after Enter: the draft is written once', async () => {
      const onCommit = renderTable(rowWith({ [SUMMARY]: 'Ship it', [DONE]: true, [DUE]: null }))
      open('Summary')
      const input = await screen.findByRole('textbox', { name: 'Summary' })
      fireEvent.change(input, { target: { value: 'Shipped' } })
      act(() => {
        fireEvent.keyDown(input, { key: 'Enter' })
        fireEvent.blur(input)
      })
      expect(onCommit).toHaveBeenCalledTimes(1)
    })
  })
})
