import { act, renderHook } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { BoardCellWriteApiRequestError, writeBoardCell } from '@/lib/api/board-cell-write'
import { readBoardRecord } from '@/lib/api/board-records'
import { toast } from '@/lib/toast'
import { ObjectApiRequestError, readObjectRecord, writeObjectRecordValue } from '@/lib/api/objects'
import type { BoardPresentationColumn, BoardPresentationRow } from '@/features/boards/boardPresentation'
import { useBoardCellEdits } from '@/features/boards/useBoardCellEdits'

vi.mock('@/lib/api/board-cell-write', async original => ({
  ...(await original<typeof import('@/lib/api/board-cell-write')>()), writeBoardCell: vi.fn(),
}))
vi.mock('@/lib/api/board-records', async original => ({
  ...(await original<typeof import('@/lib/api/board-records')>()), readBoardRecord: vi.fn(),
}))
vi.mock('@/lib/toast', () => ({ toast: vi.fn() }))
vi.mock('@/lib/api/objects', async original => ({
  ...(await original<typeof import('@/lib/api/objects')>()),
  readObjectRecord: vi.fn(), writeObjectRecordValue: vi.fn(),
}))
const token = { value_id: '99999999-9999-4999-8999-999999999999', value_revision: '1' }
const row: BoardPresentationRow = { object_ref_id: 'ref', recordId: 'record', membershipId: 'member',
  cells: { status: 'neu' }, cellTokens: { status: token } }
const column: BoardPresentationColumn = { key: 'status', header: 'Status',
  field: { scope: 'object', field_id: 'field' }, fieldType: 'select', writable: true, sortable: false }
const failure = () => new BoardCellWriteApiRequestError('Changed', 'conflict', 409, 'BOARD_VALUE_CONFLICT', {
  token, value: { option_key: 'old-error-snapshot' }, option_keys: [], updated_at: null,
})
const commit = { input: { option_key: 'verloren' }, display: 'verloren' }
beforeEach(() => vi.clearAllMocks())

describe('custom-record silent conflict refetch', () => {
  it.each([false, true])('shows a fresh authoritative value, including observed empty=%s, without another write', async empty => {
    vi.mocked(writeBoardCell).mockRejectedValueOnce(failure())
    const fresh = empty ? null : { value_id: token.value_id, value_revision: '2' }
    vi.mocked(readBoardRecord).mockResolvedValueOnce({ record: { id: row.recordId }, editable_cells: [{
      field_id: 'field', scope: 'object', field_type: 'select',
      value: empty ? null : { option_key: 'angebot' }, token: fresh,
    }] } as never)
    const { result } = renderHook(() => useBoardCellEdits({ boardId: 'board', customRecords: true,
      readKey: 'same', describeFailure: kind => kind }))
    await act(async () => result.current.commit(row, column, commit))
    expect(result.current.applyTo([row])[0]?.cells.status).toBe(empty ? null : 'angebot')
    expect(result.current.applyTo([row])[0]?.cellTokens?.status).toEqual(fresh)
    expect(result.current.statusOf('ref', 'status')).toBeNull()
    expect(result.current.conflictDraftOf('ref', 'status')).toBeNull()
    expect(writeBoardCell).toHaveBeenCalledTimes(1)
    expect(readBoardRecord).toHaveBeenCalledWith('board', 'record')
    expect(result.current.announcement).toBeNull()
    expect(toast).not.toHaveBeenCalled()
  })

  it('silently refreshes a boardless custom record through its existing object-value route', async () => {
    vi.mocked(writeObjectRecordValue).mockRejectedValueOnce(new ObjectApiRequestError('Changed', 409))
    vi.mocked(readObjectRecord).mockResolvedValueOnce({ record: { id: row.recordId }, editable_cells: [{
      field_id: 'field', scope: 'object', field_type: 'select', value: { option_key: 'angebot' },
      token: { ...token, value_revision: '2' },
    }] } as never)
    const { result } = renderHook(() => useBoardCellEdits({ objectSource: { recordId: 'record', schemaVersion: 1 },
      readKey: 'same', describeFailure: kind => kind }))
    await act(async () => result.current.commit(row, column, commit))
    expect(result.current.applyTo([row])[0]?.cells.status).toBe('angebot')
    expect(result.current.statusOf('ref', 'status')).toBeNull()
    expect(result.current.conflictDraftOf('ref', 'status')).toBeNull()
    expect(writeObjectRecordValue).toHaveBeenCalledTimes(1)
    expect(readObjectRecord).toHaveBeenCalledWith('record')
    expect(readBoardRecord).not.toHaveBeenCalled()
  })

  it('keeps an unreadable refreshed value unknown and reports only through the existing toast', async () => {
    vi.mocked(writeBoardCell).mockRejectedValueOnce(failure())
    vi.mocked(readBoardRecord).mockRejectedValueOnce(new Error('Offline'))
    const { result } = renderHook(() => useBoardCellEdits({ boardId: 'board', customRecords: true,
      readKey: 'same', describeFailure: kind => kind }))
    await act(async () => result.current.commit(row, column, commit))
    expect(result.current.applyTo([row])[0]?.cells.status).toBe('neu')
    expect(result.current.statusOf('ref', 'status')).toBeNull()
    expect(result.current.announcement).toBeNull()
    expect(toast).toHaveBeenCalledWith({ description: 'conflict_unreadable', variant: 'destructive' })
    expect(writeBoardCell).toHaveBeenCalledTimes(1)
  })

  it('preserves native Task conflict drafts even when the row carries a recordId', async () => {
    vi.mocked(writeBoardCell).mockRejectedValueOnce(failure())
    const { result } = renderHook(() => useBoardCellEdits({ boardId: 'board',
      readKey: 'same', describeFailure: kind => kind }))
    await act(async () => result.current.commit(row, column, commit))
    expect(result.current.statusOf('ref', 'status')).toBe('conflict')
    expect(result.current.conflictDraftOf('ref', 'status')).toEqual(commit)
    expect(readBoardRecord).not.toHaveBeenCalled()
  })
})
