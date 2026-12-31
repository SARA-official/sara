import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { NextIntlClientProvider } from 'next-intl'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import boardsMessages from '../../../messages/en/boards.json'
import { writeBoardCell } from '@/lib/api/board-cell-write'
import {
  archiveBoardRecord,
  BoardRecordApiRequestError,
  readBoardRecord,
  restoreBoardRecord,
  updateBoardRecord,
  type BoardRecordDetail,
  type BoardRecordReadFailureKind,
  type BoardRecordWriteResult,
} from '@/lib/api/board-records'

import { entityField, entityType, loadedSchema } from './__tests__/entity-schema-fixture'
import { BoardRecordDetailScreen } from './BoardRecordDetailScreen'
import type { RecordDetailEditing } from '@/features/boards/RecordDetailPanel'
import { useBoardEntitySchema } from '@/features/boards/useBoardEntitySchema'

vi.mock('@/lib/api/board-records', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/api/board-records')>()),
  readBoardRecord: vi.fn(),
  updateBoardRecord: vi.fn(),
  archiveBoardRecord: vi.fn(),
  restoreBoardRecord: vi.fn(),
}))
vi.mock('@/features/boards/useBoardEntitySchema', () => ({ useBoardEntitySchema: vi.fn() }))
vi.mock('@/lib/api/board-cell-write', async original => ({
  ...(await original<typeof import('@/lib/api/board-cell-write')>()), writeBoardCell: vi.fn(),
}))
vi.mock('@/features/boards/RecordDetailPanel', () => ({
  RecordDetailPanel: ({
    subject,
    readOnly,
    showDeepLink,
    initialMode,
    entityTypeKey,
    onClose,
    recordActions,
    editing,
  }: {
    subject: { title: string; objectRefId: string; membershipId: string; recordId: string }
    readOnly: boolean
    showDeepLink: boolean
    initialMode: string
    entityTypeKey: string
    onClose: () => void
    recordActions?: import('@/features/boards/RecordDetailPanel').RecordDetailActions
    editing?: RecordDetailEditing
  }) => (
    <div
      data-testid="detail-panel"
      data-title={subject.title}
      data-object-ref={subject.objectRefId}
      data-membership={subject.membershipId}
      data-record-id={subject.recordId}
      data-read-only={String(readOnly)}
      data-deep-link={String(showDeepLink)}
      data-mode={initialMode}
      data-type={entityTypeKey}
      data-editing={String(Boolean(editing))}
      data-first-numeric-unit={JSON.stringify(editing?.columns[0]?.numericUnit ?? null)}
    >
      <button type="button" onClick={onClose}>
        Close detail
      </button>
      {editing?.row && editing.columns[0] ? (
        <>
          <span>Cell value {String(editing.row.cells[editing.columns[0].key])}</span>
          <button
            type="button"
            onClick={() =>
              void editing.commit(editing.row!, editing.columns[0]!, {
                input: {
                  text:
                    editing.row!.cells[editing.columns[0]!.key] === 'Saved note'
                      ? 'Saved again'
                      : 'Saved note',
                },
                display:
                  editing.row!.cells[editing.columns[0]!.key] === 'Saved note'
                    ? 'Saved again'
                    : 'Saved note',
              })
            }
          >
            Save cell
          </button>
        </>
      ) : null}
      {recordActions ? (
        <>
          <span>Version {recordActions.recordVersion}</span>
          <input
            aria-label="Record title draft"
            value={recordActions.draftTitle}
            onChange={(event) => recordActions.onTitleChange(event.target.value)}
          />
          <button type="button" onClick={recordActions.onSaveTitle}>
            Save title
          </button>
          <button type="button" onClick={recordActions.onRequestArchive}>
            Archive record
          </button>
          {recordActions.confirmArchive ? (
            <button type="button" onClick={recordActions.onConfirmArchive}>
              Confirm archive
            </button>
          ) : null}
          {recordActions.conflict ? (
            <>
              <span role="alert">Conflict {recordActions.conflict.currentVersion}</span>
              <button type="button" onClick={recordActions.onRetryConflict}>
                Retry conflict
              </button>
              <button type="button" onClick={recordActions.onReload}>
                Reload conflict
              </button>
            </>
          ) : null}
          {recordActions.problem ? <span role="alert">Problem {recordActions.problem}</span> : null}
        </>
      ) : null}
    </div>
  ),
}))
const push = vi.fn()
vi.mock('next/navigation', () => ({ useRouter: () => ({ push }) }))

const BOARD = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const RECORD = '55555555-5555-4555-8555-555555555555'
const TYPE = '44444444-4444-4444-8444-444444444444'
const FIELD = '88888888-8888-4888-8888-888888888888'
const VALUE = '99999999-9999-4999-8999-999999999999'
const detail: BoardRecordDetail = {
  record: {
    id: RECORD,
    entity_type_id: TYPE,
    title: 'Invoice 1',
    canonical_key: 'invoice_1',
    created_by_type: 'user',
    created_by_id: null,
    record_version: '1',
    archived_at: null,
  },
  board_id: BOARD,
  board_membership_id: '77777777-7777-4777-8777-777777777777',
  object_ref_present: true,
  object_ref_id: '66666666-6666-4666-8666-666666666666',
  storage_present: true,
  mode: 'schema',
}
function writeResult(record: BoardRecordDetail['record']): BoardRecordWriteResult {
  return {
    record,
    object_ref_present: true,
    object_ref_id: detail.object_ref_id,
    storage_present: true,
    mode: 'schema',
  }
}

function renderScreen() {
  return render(
    <NextIntlClientProvider locale="en" messages={{ boards: boardsMessages }} timeZone="UTC">
      <BoardRecordDetailScreen boardId={BOARD} recordId={RECORD} />
    </NextIntlClientProvider>
  )
}

beforeEach(() => {
  push.mockReset()
  vi.mocked(readBoardRecord).mockReset()
  vi.mocked(readBoardRecord).mockResolvedValue(detail)
  vi.mocked(updateBoardRecord).mockReset()
  vi.mocked(archiveBoardRecord).mockReset()
  vi.mocked(restoreBoardRecord).mockReset()
  vi.mocked(writeBoardCell).mockReset()
  vi.mocked(useBoardEntitySchema).mockReturnValue({
    state: {
      status: 'read',
      read: loadedSchema([
        {
          type: entityType({
            id: TYPE,
            key: 'invoice',
            entity_kind: 'custom',
            backing_type: 'generic_record',
            backing_object_type: null,
            backing_table: null,
          }),
          fields: [],
        },
      ]),
    },
    reload: vi.fn(),
  })
})

describe('BoardRecordDetailScreen', () => {
  it('restores a direct URL as the full read-only schema panel and closes to its Board', async () => {
    renderScreen()
    expect(screen.getByRole('status')).toHaveTextContent('Loading record')
    const panel = await screen.findByTestId('detail-panel')
    expect(readBoardRecord).toHaveBeenCalledWith(BOARD, RECORD, { signal: expect.any(AbortSignal) })
    expect(panel).toHaveAttribute('data-title', 'Invoice 1')
    expect(panel).toHaveAttribute('data-object-ref', detail.object_ref_id)
    expect(panel).toHaveAttribute('data-membership', detail.board_membership_id)
    expect(panel).toHaveAttribute('data-record-id', RECORD)
    expect(panel).toHaveAttribute('data-type', 'invoice')
    expect(panel).toHaveAttribute('data-read-only', 'true')
    expect(panel).toHaveAttribute('data-deep-link', 'false')
    expect(panel).toHaveAttribute('data-mode', 'full')
    fireEvent.click(screen.getByRole('button', { name: 'Close detail' }))
    expect(push).toHaveBeenCalledWith(`/boards/${BOARD}`)
  })

  it('carries a configured minor-unit field into the shared record detail column', async () => {
    vi.mocked(useBoardEntitySchema).mockReturnValue({
      state: {
        status: 'read',
        read: loadedSchema([
          {
            type: entityType({
              id: TYPE,
              key: 'invoice',
              entity_kind: 'custom',
              backing_type: 'generic_record',
              backing_object_type: null,
              backing_table: null,
            }),
            fields: [
              entityField(FIELD, 'Amount', 'number', {
                entity_type_id: TYPE,
                writable: true,
                config_json: { numeric_unit: { kind: 'minor_units', scale: 2, currency: 'EUR' } },
              }),
            ],
          },
        ]),
      },
      reload: vi.fn(),
    })
    vi.mocked(readBoardRecord).mockResolvedValue({
      ...detail,
      editable_cells: [
        {
          field_id: FIELD,
          scope: 'object',
          field_type: 'number',
          value: { number: 123456 },
          token: { value_id: VALUE, value_revision: '2' },
        },
      ],
    })

    renderScreen()

    const panel = await screen.findByTestId('detail-panel')
    expect(JSON.parse(panel.getAttribute('data-first-numeric-unit') ?? 'null')).toEqual({
      kind: 'minor_units',
      scale: 2,
      currency: 'EUR',
    })
  })

  it('retains a saved field value and token across a title save', async () => {
    vi.mocked(useBoardEntitySchema).mockReturnValue({
      state: {
        status: 'read',
        read: loadedSchema([
          {
            type: entityType({
              id: TYPE,
              key: 'invoice',
              entity_kind: 'custom',
              backing_type: 'generic_record',
              backing_object_type: null,
              backing_table: null,
            }),
            fields: [entityField(FIELD, 'Note', 'text', { entity_type_id: TYPE, writable: true })],
          },
        ]),
      },
      reload: vi.fn(),
    })
    const token = { value_id: VALUE, value_revision: '2' }
    vi.mocked(readBoardRecord).mockResolvedValue({
      ...detail,
      editable_cells: [
        {
          field_id: FIELD,
          scope: 'object',
          field_type: 'text',
          value: { text: 'Old note' },
          token,
        },
      ],
    })
    vi.mocked(writeBoardCell)
      .mockResolvedValueOnce({
        cell: { value: { text: 'Saved note' }, token: { ...token, value_revision: '3' } },
        token: { ...token, value_revision: '3' },
      } as never)
      .mockResolvedValueOnce({
        cell: { value: { text: 'Saved again' }, token: { ...token, value_revision: '4' } },
        token: { ...token, value_revision: '4' },
      } as never)
    vi.mocked(updateBoardRecord).mockResolvedValueOnce(
      writeResult({ ...detail.record, title: 'Renamed invoice', record_version: '2' })
    )
    renderScreen()
    const panel = await screen.findByTestId('detail-panel')
    expect(panel).toHaveAttribute('data-read-only', 'false')
    expect(panel).toHaveAttribute('data-editing', 'true')
    expect(screen.getByText('Cell value Old note')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Save cell' }))
    await waitFor(() =>
      expect(writeBoardCell).toHaveBeenCalledWith(BOARD, detail.board_membership_id, {
        field: { scope: 'object', field_id: FIELD },
        expected: token,
        value: { text: 'Saved note' },
      })
    )
    await waitFor(() => expect(screen.getByText('Cell value Saved note')).toBeInTheDocument())
    fireEvent.change(screen.getByRole('textbox', { name: 'Record title draft' }), {
      target: { value: 'Renamed invoice' },
    })
    fireEvent.click(screen.getByRole('button', { name: 'Save title' }))
    await waitFor(() => expect(screen.getByText('Version 2')).toBeInTheDocument())
    expect(screen.getByText('Cell value Saved note')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Save cell' }))
    await waitFor(() => expect(writeBoardCell).toHaveBeenCalledTimes(2))
    expect(writeBoardCell).toHaveBeenLastCalledWith(BOARD, detail.board_membership_id, {
      field: { scope: 'object', field_id: FIELD },
      expected: { ...token, value_revision: '3' },
      value: { text: 'Saved again' },
    })
    await waitFor(() => expect(screen.getByText('Cell value Saved again')).toBeInTheDocument())
  })

  it.each([
    ['unavailable', 'This record is temporarily unavailable.'],
    ['contract_invalid', 'This record could not be displayed with the current Board schema.'],
    ['network', 'This record could not be loaded.'],
  ] as const)('shows a safe %s failure and supports retry', async (kind, message) => {
    vi.mocked(readBoardRecord).mockRejectedValueOnce(
      new BoardRecordApiRequestError('internal detail', kind as BoardRecordReadFailureKind, 0, null)
    )
    renderScreen()
    expect(await screen.findByRole('alert')).toHaveTextContent(message)
    expect(screen.queryByTestId('detail-panel')).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
    await waitFor(() => expect(screen.getByTestId('detail-panel')).toBeInTheDocument())
    expect(readBoardRecord).toHaveBeenCalledTimes(2)
  })

  it('retries the failed schema read as well as the record read', async () => {
    let schemaState: ReturnType<typeof useBoardEntitySchema>['state'] = {
      status: 'failed',
      kind: 'network',
    }
    const reloadSchema = vi.fn(() => {
      schemaState = {
        status: 'read',
        read: loadedSchema([
          {
            type: entityType({
              id: TYPE,
              key: 'invoice',
              entity_kind: 'custom',
              backing_type: 'generic_record',
              backing_object_type: null,
              backing_table: null,
            }),
            fields: [],
          },
        ]),
      }
    })
    vi.mocked(useBoardEntitySchema).mockImplementation(() => ({
      state: schemaState,
      reload: reloadSchema,
    }))
    renderScreen()
    expect(await screen.findByRole('alert')).toHaveTextContent('temporarily unavailable')
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
    await screen.findByTestId('detail-panel')
    expect(reloadSchema).toHaveBeenCalledOnce()
    expect(readBoardRecord).toHaveBeenCalledTimes(2)
  })

  it('hides an unauthorized or missing record after both ordinary and recovery reads', async () => {
    vi.mocked(readBoardRecord).mockRejectedValue(
      new BoardRecordApiRequestError('Missing', 'not_found', 404, 'NOT_FOUND')
    )
    renderScreen()
    expect(await screen.findByRole('alert')).toHaveTextContent('not available on this Board')
    expect(readBoardRecord).toHaveBeenCalledTimes(2)
    expect(readBoardRecord).toHaveBeenLastCalledWith(BOARD, RECORD, {
      includeArchived: true,
      signal: expect.any(AbortSignal),
    })
    expect(screen.queryByTestId('detail-panel')).not.toBeInTheDocument()
  })

  it('silently reloads the winning title after a typed record-version 409 without rewriting', async () => {
    vi.mocked(updateBoardRecord).mockRejectedValueOnce(new BoardRecordApiRequestError(
      'Changed', 'conflict', 409, 'BOARD_RECORD_VERSION_CONFLICT', '2'))
    vi.mocked(readBoardRecord).mockResolvedValueOnce(detail).mockResolvedValueOnce({
      ...detail, record: { ...detail.record, title: 'Other edit', record_version: '2' },
    })
    renderScreen()
    await screen.findByTestId('detail-panel')
    fireEvent.change(screen.getByRole('textbox', { name: 'Record title draft' }), {
      target: { value: 'My refused title' },
    })
    fireEvent.click(screen.getByRole('button', { name: 'Save title' }))
    await waitFor(() => expect(screen.getByText('Version 2')).toBeInTheDocument())
    expect(screen.getByRole('textbox', { name: 'Record title draft' })).toHaveValue('Other edit')
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Retry conflict' })).not.toBeInTheDocument()
    expect(updateBoardRecord).toHaveBeenCalledTimes(1)
    expect(readBoardRecord).toHaveBeenCalledTimes(2)
  })

  it('requires confirmation before archive and can restore the same record', async () => {
    vi.mocked(readBoardRecord)
      .mockResolvedValueOnce(detail)
      .mockResolvedValueOnce({
        ...detail,
        record: { ...detail.record, record_version: '3' },
      })
    vi.mocked(archiveBoardRecord).mockResolvedValueOnce(
      writeResult({
        ...detail.record,
        record_version: '2',
        archived_at: '2026-09-28T14:00:00.000Z',
      })
    )
    vi.mocked(restoreBoardRecord).mockResolvedValueOnce(
      writeResult({ ...detail.record, record_version: '3' })
    )
    renderScreen()
    await screen.findByTestId('detail-panel')
    fireEvent.click(screen.getByRole('button', { name: 'Archive record' }))
    expect(archiveBoardRecord).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: 'Confirm archive' }))
    await screen.findByRole('region', { name: 'Archived record recovery' })
    expect(archiveBoardRecord).toHaveBeenCalledWith(BOARD, RECORD, '1')
    expect(screen.queryByTestId('detail-panel')).not.toBeInTheDocument()
    expect(screen.getByRole('status')).toHaveTextContent('archived')
    fireEvent.click(screen.getByRole('button', { name: 'Restore record' }))
    await screen.findByTestId('detail-panel')
    expect(restoreBoardRecord).toHaveBeenCalledWith(BOARD, RECORD, '2')
    expect(screen.getByText('Version 3')).toBeInTheDocument()
  })

  it('recovers an archived record after a hard refresh through the explicit scoped GET', async () => {
    vi.mocked(useBoardEntitySchema).mockReturnValue({
      state: {
        status: 'read',
        read: loadedSchema([
          {
            type: entityType({
              id: TYPE,
              key: 'invoice',
              entity_kind: 'custom',
              backing_type: 'generic_record',
              backing_object_type: null,
              backing_table: null,
            }),
            fields: [entityField(FIELD, 'Note', 'text', { entity_type_id: TYPE, writable: true })],
          },
        ]),
      },
      reload: vi.fn(),
    })
    vi.mocked(readBoardRecord)
      .mockRejectedValueOnce(
        new BoardRecordApiRequestError('Missing', 'not_found', 404, 'NOT_FOUND')
      )
      .mockResolvedValueOnce({
        ...detail,
        record: { ...detail.record, archived_at: '2026-09-28T14:00:00.000Z', record_version: '2' },
      })
      .mockResolvedValueOnce({
        ...detail,
        record: { ...detail.record, record_version: '3' },
        editable_cells: [
          {
            field_id: FIELD,
            scope: 'object',
            field_type: 'text',
            value: { text: 'Restored note' },
            token: { value_id: VALUE, value_revision: '7' },
          },
        ],
      })
    vi.mocked(restoreBoardRecord).mockResolvedValueOnce(
      writeResult({ ...detail.record, record_version: '3' })
    )
    vi.mocked(writeBoardCell).mockResolvedValueOnce({
      cell: {
        value: { text: 'Saved note' },
        token: { value_id: VALUE, value_revision: '8' },
      },
      token: { value_id: VALUE, value_revision: '8' },
    } as never)
    renderScreen()
    expect(
      await screen.findByRole('region', { name: 'Archived record recovery' })
    ).toBeInTheDocument()
    expect(readBoardRecord).toHaveBeenLastCalledWith(BOARD, RECORD, {
      includeArchived: true,
      signal: expect.any(AbortSignal),
    })
    expect(screen.queryByTestId('detail-panel')).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Restore record' }))
    const panel = await screen.findByTestId('detail-panel')
    expect(restoreBoardRecord).toHaveBeenCalledWith(BOARD, RECORD, '2')
    expect(readBoardRecord).toHaveBeenLastCalledWith(BOARD, RECORD)
    expect(panel).toHaveAttribute('data-read-only', 'false')
    expect(panel).toHaveAttribute('data-editing', 'true')
    expect(screen.getByText('Cell value Restored note')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Save cell' }))
    await waitFor(() =>
      expect(writeBoardCell).toHaveBeenCalledWith(BOARD, detail.board_membership_id, {
        field: { scope: 'object', field_id: FIELD },
        expected: { value_id: VALUE, value_revision: '7' },
        value: { text: 'Saved note' },
      })
    )
    await waitFor(() => expect(screen.getByText('Cell value Saved note')).toBeInTheDocument())
  })

  it('silently reloads an already restored record after a stale restore without restoring twice', async () => {
    vi.mocked(readBoardRecord).mockRejectedValueOnce(new BoardRecordApiRequestError(
      'Missing', 'not_found', 404, 'NOT_FOUND'))
      .mockResolvedValueOnce({ ...detail,
        record: { ...detail.record, archived_at: '2026-09-28T14:00:00.000Z', record_version: '2' } })
      .mockResolvedValueOnce({ ...detail, record: { ...detail.record, record_version: '4' } })
    vi.mocked(restoreBoardRecord).mockRejectedValueOnce(new BoardRecordApiRequestError(
      'Changed', 'conflict', 409, 'BOARD_RECORD_VERSION_CONFLICT', '3'))
    renderScreen()
    await screen.findByRole('region', { name: 'Archived record recovery' })
    fireEvent.click(screen.getByRole('button', { name: 'Restore record' }))
    await screen.findByTestId('detail-panel')
    expect(restoreBoardRecord).toHaveBeenCalledTimes(1)
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    expect(screen.getByText('Version 4')).toBeInTheDocument()
  })

  it('fails closed when record writes return 503 and preserves the draft', async () => {
    vi.mocked(updateBoardRecord).mockRejectedValueOnce(
      new BoardRecordApiRequestError(
        'Version column absent',
        'unavailable',
        503,
        'BOARD_RECORD_VERSION_STORAGE_ABSENT'
      )
    )
    renderScreen()
    await screen.findByTestId('detail-panel')
    fireEvent.change(screen.getByRole('textbox', { name: 'Record title draft' }), {
      target: { value: 'Draft before migration' },
    })
    fireEvent.click(screen.getByRole('button', { name: 'Save title' }))
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('Problem unavailable'))
    expect(screen.getByRole('textbox', { name: 'Record title draft' })).toHaveValue(
      'Draft before migration'
    )
  })

  it('does not render a record under a schema that lacks its active custom type', async () => {
    vi.mocked(useBoardEntitySchema).mockReturnValue({
      state: { status: 'read', read: loadedSchema([]) },
      reload: vi.fn(),
    })
    renderScreen()
    expect(await screen.findByRole('alert')).toHaveTextContent('current Board schema')
    expect(screen.queryByTestId('detail-panel')).not.toBeInTheDocument()
  })
})
