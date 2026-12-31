import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { NextIntlClientProvider } from 'next-intl'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { runAxe } from '../../../test/a11y/axe'
import type { BoardQueryProjectedField, BoardQueryProjection } from '@sara/contracts'

import boardsMessages from '../../../messages/en/boards.json'
import { runBoardQuery } from '@/lib/api/board-query'
import { readBoardMembershipValues, readBoardObjectValues } from '@/lib/api/board-entity-values'
import {
  BoardCellWriteApiRequestError,
  type BoardCellWriteResult,
  writeBoardCell,
} from '@/lib/api/board-cell-write'
import {
  listBoardRecordAssets,
  listBoardRecordComments,
  readBoardRecord,
} from '@/lib/api/board-records'

import { TaskQueryTable } from '@/features/boards/TaskQueryTable'
import {
  entityField,
  entityType,
  FIXTURE_BOARD_ID,
  loadedSchema,
  NOTE_TYPE_ID,
} from './__tests__/entity-schema-fixture'
import { loadedRead } from './__tests__/kanban-fixture'
import { valuesRead } from './__tests__/record-detail-fixture'
import type { BoardQueryProjectedResult } from '@/features/boards/boardQueryProjectionAdapter'

const router = vi.hoisted(() => ({
  push: vi.fn(),
  replace: vi.fn(),
  refresh: vi.fn(),
  prefetch: vi.fn(),
}))
vi.mock('next/navigation', () => ({
  useRouter: () => router,
  useSearchParams: () => new URLSearchParams(),
  usePathname: () => '/boards',
}))

vi.mock('@/lib/api/board-query', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api/board-query')>()
  return { ...actual, runBoardQuery: vi.fn() }
})
vi.mock('@/lib/api/board-entity-values', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api/board-entity-values')>()
  return { ...actual, readBoardObjectValues: vi.fn(), readBoardMembershipValues: vi.fn() }
})
vi.mock('@/lib/api/board-cell-write', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api/board-cell-write')>()
  return { ...actual, writeBoardCell: vi.fn() }
})
vi.mock('@/lib/api/board-records', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api/board-records')>()
  return {
    ...actual,
    listBoardRecordAssets: vi.fn(),
    listBoardRecordComments: vi.fn(),
    readBoardRecord: vi.fn(),
  }
})
vi.mock('@/features/boards/useBoardPropertyVisibility', () => ({
  useBoardPropertyVisibility: () => ({
    hidden: new Set<string>(),
    ready: true,
    saving: false,
    error: false,
    setVisible: vi.fn(),
  }),
}))

const SUMMARY = '11111111-1111-4111-8111-111111111111'
const ESTIMATE = '22222222-2222-4222-8222-222222222222'
const DONE = '33333333-3333-4333-8333-333333333333'
const OBJECT_A = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const MEMBERSHIP_A = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd'
const TOKEN = { value_id: 'eeeeeeee-0000-4000-8000-000000000001', value_revision: '5' }

const FIELDS: BoardQueryProjectedField[] = [
  {
    field: { scope: 'object', field_id: SUMMARY },
    field_key: 'summary',
    field_type: 'text',
    name: 'Summary',
    writable: true,
  },
  {
    field: { scope: 'object', field_id: ESTIMATE },
    field_key: 'estimate',
    field_type: 'number',
    name: 'Estimate',
    writable: true,
  },
  {
    field: { scope: 'board_membership', field_id: DONE },
    field_key: 'done',
    field_type: 'checkbox',
    name: 'Done',
    writable: true,
  },
]

// Task rows navigate to the canonical Task detail (BRD-UX-105); the record panel and its editing
// belong to custom entity rows, so these tests open a custom-entity record.
const CUSTOM_KEY = 'opportunity'
const CUSTOM_TYPE = entityType({
  id: NOTE_TYPE_ID,
  key: CUSTOM_KEY,
  name_singular: 'Opportunity',
  name_plural: 'Opportunities',
  entity_kind: 'custom',
  backing_type: 'generic_record',
  backing_object_type: null,
  backing_table: null,
})

const SCHEMA = loadedSchema([
  {
    type: CUSTOM_TYPE,
    fields: [
      entityField(SUMMARY, 'Summary', 'text', { entity_type_id: NOTE_TYPE_ID }),
      entityField(ESTIMATE, 'Estimate', 'number', { entity_type_id: NOTE_TYPE_ID }),
      entityField(DONE, 'Done', 'checkbox', {
        scope: 'board_membership',
        entity_type_id: NOTE_TYPE_ID,
      }),
    ],
  },
])

function page(withMembership = true): BoardQueryProjectedResult {
  return {
    storage_present: true,
    mode: 'read_only',
    entity_type_key: CUSTOM_KEY,
    board_id: FIXTURE_BOARD_ID,
    has_more: false,
    next_cursor: null,
    page_size: 50,
    row_mode: 'projected',
    fields: FIELDS,
    rows: [
      {
        object_ref_id: OBJECT_A,
        record_id: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
        cells: {
          [SUMMARY]: { text: 'Ship it' },
          [ESTIMATE]: { number: 3 },
          [DONE]: { boolean: false },
        },
        ...(withMembership
          ? {
              board_membership_id: MEMBERSHIP_A,
              // Estimate is writable but carries no token: it stays read-only everywhere.
              cell_tokens: { [SUMMARY]: TOKEN, [DONE]: null },
            }
          : {}),
      },
    ],
  }
}

function written(text: string, revision: string): BoardCellWriteResult {
  return {
    board_id: FIXTURE_BOARD_ID,
    board_membership_id: MEMBERSHIP_A,
    object_ref_id: OBJECT_A,
    field: { scope: 'object', field_id: SUMMARY },
    field_key: 'summary',
    field_type: 'text',
    outcome: 'set',
    cell: {
      token: { ...TOKEN, value_revision: revision },
      value: { text },
      option_keys: [],
      updated_at: null,
    },
    token: { ...TOKEN, value_revision: revision },
  }
}

const writeMock = vi.mocked(writeBoardCell)

async function openPanel() {
  render(
    <NextIntlClientProvider locale="en" messages={{ boards: boardsMessages }} timeZone="UTC">
      <TaskQueryTable
        boardId={FIXTURE_BOARD_ID}
        entityTypeKey={CUSTOM_KEY}
        projection={
          { row_mode: 'projected', fields: FIELDS.map((f) => f.field) } as BoardQueryProjection
        }
        schema={{ status: 'read', read: SCHEMA }}
      />
    </NextIntlClientProvider>
  )
  const open = await screen.findByRole('button', { name: 'Open Ship it' })
  open.focus()
  fireEvent.click(open)
  const dialog = await screen.findByRole('dialog', { name: 'Ship it' })
  expect(router.push).not.toHaveBeenCalled()
  await waitFor(() =>
    expect(dialog.querySelector(`[data-field-id="${SUMMARY}"]`)).toHaveAttribute(
      'data-field-state',
      'loaded'
    )
  )
  return dialog
}

function panelField(dialog: HTMLElement, fieldId: string): HTMLElement {
  return dialog.querySelector(`[data-field-id="${fieldId}"]`) as HTMLElement
}

beforeEach(() => {
  vi.mocked(runBoardQuery).mockReset()
  vi.mocked(runBoardQuery).mockResolvedValue(loadedRead(page()))
  vi.mocked(readBoardObjectValues).mockReset()
  vi.mocked(readBoardObjectValues).mockResolvedValue(
    valuesRead('object', [
      { fieldId: SUMMARY, type: 'text', value: { text: 'Ship it' } },
      { fieldId: ESTIMATE, type: 'number', value: { number: 3 } },
    ])
  )
  vi.mocked(readBoardMembershipValues).mockReset()
  vi.mocked(readBoardMembershipValues).mockResolvedValue(
    valuesRead('board_membership', [{ fieldId: DONE, type: 'checkbox', value: { boolean: false } }])
  )
  writeMock.mockReset()
  router.push.mockReset()
  vi.mocked(readBoardRecord)
    .mockReset()
    .mockResolvedValue({
      relation_targets: [],
      history: { entries: [], next_cursor: null },
    } as never)
  vi.mocked(listBoardRecordComments).mockReset().mockResolvedValue([])
  vi.mocked(listBoardRecordAssets).mockReset().mockResolvedValue({ assets: [], next_cursor: null })
})

describe('RecordDetailPanel editing', { timeout: 30_000 }, () => {
  it('edits only fields the opened row marks writable with a token', async () => {
    const dialog = await openPanel()
    expect(within(dialog).getByRole('button', { name: /Edit Summary:/ })).toBeInTheDocument()
    expect(within(dialog).getByRole('button', { name: /Edit Done:/ })).toBeInTheDocument()
    expect(within(dialog).queryByRole('button', { name: /Edit Estimate:/ })).not.toBeInTheDocument()
    expect(panelField(dialog, ESTIMATE)).toHaveTextContent('3')
  })

  it('writes through the table path, then refreshes the panel and the row', async () => {
    writeMock.mockResolvedValueOnce(written('Shipped', '6'))
    const dialog = await openPanel()
    fireEvent.click(within(dialog).getByRole('button', { name: /Edit Summary:/ }))
    const input = await within(dialog).findByRole('textbox', { name: 'Summary' })
    fireEvent.change(input, { target: { value: 'Shipped' } })
    fireEvent.keyDown(input, { key: 'Enter' })

    await waitFor(() => expect(writeMock).toHaveBeenCalledTimes(1))
    expect(writeMock).toHaveBeenCalledWith(FIXTURE_BOARD_ID, MEMBERSHIP_A, {
      field: { scope: 'object', field_id: SUMMARY },
      expected: TOKEN,
      value: { text: 'Shipped' },
    })
    // The panel re-reads its values after the write settles.
    await waitFor(() => expect(readBoardObjectValues).toHaveBeenCalledTimes(2))
    expect(panelField(dialog, SUMMARY)).toHaveTextContent('Shipped')
    // The row behind the panel shows the written value too.
    const row = document.querySelector(`tr[data-object-ref-id="${OBJECT_A}"]`) as HTMLElement
    expect(row).toHaveTextContent('Shipped')
  })

  it('shows the current value and keeps the draft on a 409, as the table does', async () => {
    writeMock.mockRejectedValueOnce(
      new BoardCellWriteApiRequestError('conflict', 'conflict', 409, 'BOARD_VALUE_CONFLICT', {
        token: { ...TOKEN, value_revision: '9' },
        value: { text: 'Their title' },
        option_keys: [],
        updated_at: null,
      })
    )
    const dialog = await openPanel()
    fireEvent.click(within(dialog).getByRole('button', { name: /Edit Summary:/ }))
    const input = await within(dialog).findByRole('textbox', { name: 'Summary' })
    fireEvent.change(input, { target: { value: 'Mine' } })
    fireEvent.keyDown(input, { key: 'Enter' })
    await waitFor(() => expect(panelField(dialog, SUMMARY)).toHaveTextContent('Their title'))
    expect(panelField(dialog, SUMMARY)).toHaveTextContent('Your value: Mine')
    expect(within(dialog).getByRole('status')).toHaveTextContent(
      'Summary was changed by someone else'
    )
  })

  it('rolls back a refused write with one announcement in the panel', async () => {
    writeMock.mockRejectedValueOnce(
      new BoardCellWriteApiRequestError('no', 'forbidden', 403, 'BOARD_FIELD_NOT_WRITABLE', null)
    )
    const dialog = await openPanel()
    fireEvent.click(within(dialog).getByRole('button', { name: /Edit Summary:/ }))
    const input = await within(dialog).findByRole('textbox', { name: 'Summary' })
    fireEvent.change(input, { target: { value: 'Refused' } })
    fireEvent.keyDown(input, { key: 'Enter' })
    await waitFor(() =>
      expect(within(dialog).getByRole('status')).toHaveTextContent(
        'You cannot change Summary here. The previous value is back.'
      )
    )
    expect(panelField(dialog, SUMMARY)).toHaveTextContent('Ship it')
    expect(panelField(dialog, SUMMARY)).not.toHaveTextContent('Refused')
  })

  it('cancels an edit with Escape without closing the panel; a second Escape closes it', async () => {
    const dialog = await openPanel()
    fireEvent.click(within(dialog).getByRole('button', { name: /Edit Summary:/ }))
    const input = await within(dialog).findByRole('textbox', { name: 'Summary' })
    fireEvent.change(input, { target: { value: 'Discarded' } })
    fireEvent.keyDown(input, { key: 'Escape' })
    expect(within(dialog).queryByRole('textbox', { name: 'Summary' })).not.toBeInTheDocument()
    expect(screen.getByRole('dialog', { name: 'Ship it' })).toBeInTheDocument()
    expect(writeMock).not.toHaveBeenCalled()
    await waitFor(() =>
      expect(within(dialog).getByRole('button', { name: /Edit Summary:/ })).toHaveFocus()
    )

    fireEvent.keyDown(within(dialog).getByRole('button', { name: /Edit Summary:/ }), {
      key: 'Escape',
    })
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    await waitFor(() => expect(screen.getByRole('button', { name: 'Open Ship it' })).toHaveFocus())
  })

  it('has no detectable axe violations with a field editor open in the panel', async () => {
    const dialog = await openPanel()
    fireEvent.click(within(dialog).getByRole('button', { name: /Edit Summary:/ }))
    await within(dialog).findByRole('textbox', { name: 'Summary' })
    const results = await runAxe(dialog)
    expect(results.violations).toEqual([])
  })

  function deferred<T>() {
    let resolve!: (value: T) => void
    const promise = new Promise<T>((res) => {
      resolve = res
    })
    return { promise, resolve }
  }

  it('keeps the edited field and its focus through a slow re-read, with no loading announcement', async () => {
    writeMock.mockResolvedValueOnce(written('Shipped', '6'))
    const dialog = await openPanel()
    const reread = deferred<ReturnType<typeof valuesRead>>()
    vi.mocked(readBoardObjectValues).mockReturnValueOnce(reread.promise)
    const membershipReread = deferred<ReturnType<typeof valuesRead>>()
    vi.mocked(readBoardMembershipValues).mockReturnValueOnce(membershipReread.promise)

    fireEvent.click(within(dialog).getByRole('button', { name: /Edit Summary:/ }))
    const input = await within(dialog).findByRole('textbox', { name: 'Summary' })
    fireEvent.change(input, { target: { value: 'Shipped' } })
    fireEvent.keyDown(input, { key: 'Enter' })

    // The write settled and the re-read is in flight: nothing unmounts, focus stays on the field.
    await waitFor(() => expect(readBoardObjectValues).toHaveBeenCalledTimes(2))
    const summary = within(dialog).getByRole('button', { name: /Edit Summary:/ })
    await waitFor(() => expect(summary).toHaveFocus())
    expect(within(dialog).queryByText('Loading values…')).not.toBeInTheDocument()
    expect(panelField(dialog, SUMMARY)).toHaveAttribute('data-field-state', 'loaded')

    await act(async () => {
      reread.resolve(
        valuesRead('object', [
          { fieldId: SUMMARY, type: 'text', value: { text: 'Shipped' } },
          { fieldId: ESTIMATE, type: 'number', value: { number: 3 } },
        ])
      )
      membershipReread.resolve(
        valuesRead('board_membership', [
          { fieldId: DONE, type: 'checkbox', value: { boolean: false } },
        ])
      )
    })
    // The same element, still focused, after the new read landed.
    expect(within(dialog).getByRole('button', { name: /Edit Summary:/ })).toBe(summary)
    expect(summary).toHaveFocus()
    expect(within(dialog).queryByText('Loading values…')).not.toBeInTheDocument()
  })

  it('keeps a second open editor and its draft through the first write and its re-read', async () => {
    const write = deferred<BoardCellWriteResult>()
    writeMock.mockReturnValueOnce(write.promise)
    const dialog = await openPanel()
    const reread = deferred<ReturnType<typeof valuesRead>>()
    vi.mocked(readBoardObjectValues).mockReturnValueOnce(reread.promise)

    // Tab-like commit of Summary (leaving the field), then Done opens within the write latency.
    fireEvent.click(within(dialog).getByRole('button', { name: /Edit Summary:/ }))
    const input = await within(dialog).findByRole('textbox', { name: 'Summary' })
    fireEvent.change(input, { target: { value: 'Shipped' } })
    fireEvent.blur(input)
    fireEvent.click(within(dialog).getByRole('button', { name: /Edit Done:/ }))
    const done = await within(dialog).findByRole('checkbox', { name: 'Done' })
    fireEvent.click(done)
    expect(done).toBeChecked()

    await act(async () => write.resolve(written('Shipped', '6')))
    await waitFor(() => expect(readBoardObjectValues).toHaveBeenCalledTimes(2))
    expect(within(dialog).getByRole('checkbox', { name: 'Done' })).toBeChecked()

    await act(async () =>
      reread.resolve(
        valuesRead('object', [
          { fieldId: SUMMARY, type: 'text', value: { text: 'Shipped' } },
          { fieldId: ESTIMATE, type: 'number', value: { number: 3 } },
        ])
      )
    )
    // The uncommitted toggle survived both answers.
    expect(within(dialog).getByRole('checkbox', { name: 'Done' })).toBeChecked()
    expect(writeMock).toHaveBeenCalledTimes(1)
  })

  it('leaves Escape on the focused editor wrapper to the editor, not the panel', async () => {
    const dialog = await openPanel()
    fireEvent.click(within(dialog).getByRole('button', { name: /Edit Summary:/ }))
    const input = await within(dialog).findByRole('textbox', { name: 'Summary' })
    const wrapper = input.closest('[data-board-cell-editor]') as HTMLElement
    expect(wrapper).not.toBeNull()
    // As after a click on a non-focusable part of the editor (an option label).
    wrapper.focus()
    fireEvent.keyDown(wrapper, { key: 'Escape' })
    expect(screen.getByRole('dialog', { name: 'Ship it' })).toBeInTheDocument()
    expect(within(dialog).queryByRole('textbox', { name: 'Summary' })).not.toBeInTheDocument()
    expect(writeMock).not.toHaveBeenCalled()
  })

  it('offers no editing in the panel for a row without a Board membership', async () => {
    vi.mocked(runBoardQuery).mockResolvedValue(loadedRead(page(false)))
    render(
      <NextIntlClientProvider locale="en" messages={{ boards: boardsMessages }} timeZone="UTC">
        <TaskQueryTable
          boardId={FIXTURE_BOARD_ID}
          entityTypeKey={CUSTOM_KEY}
          projection={
            { row_mode: 'projected', fields: FIELDS.map((f) => f.field) } as BoardQueryProjection
          }
          schema={{ status: 'read', read: SCHEMA }}
        />
      </NextIntlClientProvider>
    )
    fireEvent.click(await screen.findByRole('button', { name: 'Open Ship it' }))
    const dialog = await screen.findByRole('dialog', { name: 'Ship it' })
    await act(async () => undefined)
    expect(within(dialog).queryByRole('button', { name: /Edit / })).not.toBeInTheDocument()
  })
})
