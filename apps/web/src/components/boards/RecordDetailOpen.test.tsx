import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { NextIntlClientProvider } from 'next-intl'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { BoardQueryProjection } from '@sara/contracts'

import boardsMessages from '../../../messages/en/boards.json'
import { runBoardQuery } from '@/lib/api/board-query'
import { readBoardMembershipValues, readBoardObjectValues } from '@/lib/api/board-entity-values'
import {
  listBoardRecordAssets,
  listBoardRecordComments,
  readBoardRecord,
} from '@/lib/api/board-records'

import { BoardList } from '@/features/boards/BoardList'
import type { BoardPresentationRow } from '@/features/boards/boardPresentation'
import { TaskQueryTable } from '@/features/boards/TaskQueryTable'
import { CARD_A, STATUS, TITLE, kanbanResult, loadedRead } from './__tests__/kanban-fixture'
import { entityType, loadedSchema, NOTE_TYPE_ID } from './__tests__/entity-schema-fixture'
import { notLoadedValues, recordSchema } from './__tests__/record-detail-fixture'

vi.mock('@/features/boards/useBoardPropertyVisibility', () => ({
  useBoardPropertyVisibility: () => ({
    hidden: new Set<string>(),
    ready: true,
    saving: false,
    error: false,
    setVisible: vi.fn(),
  }),
}))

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

vi.mock('@/lib/api/board-records', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api/board-records')>()
  return {
    ...actual,
    listBoardRecordAssets: vi.fn(),
    listBoardRecordComments: vi.fn(),
    readBoardRecord: vi.fn(),
  }
})

const BOARD = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const MEMBERSHIP = 'a1111111-1111-4111-8111-111111111111'
const CUSTOM_KEY = 'opportunity'

/** The record schema's fields, owned by a custom entity type: its rows open the record panel. */
function customRecordSchema() {
  const read = recordSchema()
  if (!read.data) throw new Error('record schema fixture not loaded')
  const type = entityType({
    id: NOTE_TYPE_ID,
    key: CUSTOM_KEY,
    name_singular: 'Opportunity',
    name_plural: 'Opportunities',
    entity_kind: 'custom',
    backing_type: 'generic_record',
    backing_object_type: null,
    backing_table: null,
  })
  return loadedSchema([{ type, fields: [...read.data.entity_types[0]!.fields] }])
}

function withProvider(node: React.ReactNode) {
  return (
    <NextIntlClientProvider locale="en" messages={{ boards: boardsMessages }} timeZone="UTC">
      {node}
    </NextIntlClientProvider>
  )
}

beforeEach(() => {
  router.push.mockReset()
  vi.mocked(readBoardRecord)
    .mockReset()
    .mockResolvedValue({
      relation_targets: [],
      history: { entries: [], next_cursor: null },
    } as never)
  vi.mocked(listBoardRecordComments).mockReset().mockResolvedValue([])
  vi.mocked(listBoardRecordAssets).mockReset().mockResolvedValue({ assets: [], next_cursor: null })
  vi.mocked(readBoardObjectValues).mockReset()
  vi.mocked(readBoardMembershipValues).mockReset()
  vi.mocked(readBoardObjectValues).mockResolvedValue(notLoadedValues('object'))
  vi.mocked(readBoardMembershipValues).mockResolvedValue(notLoadedValues('board_membership'))
})

describe('opening a record', { timeout: 30_000 }, () => {
  it('opens the detail from a custom-entity table row with its object_ref_id and membership', async () => {
    const page = kanbanResult({
      entity_type_key: CUSTOM_KEY,
      rows: kanbanResult().rows.map((row, index) =>
        index === 0 ? { ...row, board_membership_id: MEMBERSHIP } : row
      ),
    })
    vi.mocked(runBoardQuery).mockResolvedValue(loadedRead(page))
    const projection: BoardQueryProjection = {
      row_mode: 'projected',
      fields: [TITLE.field, STATUS.field],
    }
    render(
      withProvider(
        <TaskQueryTable
          boardId={BOARD}
          entityTypeKey={CUSTOM_KEY}
          projection={projection}
          schema={{ status: 'read', read: customRecordSchema() }}
        />
      )
    )
    const open = await screen.findByRole('button', { name: 'Open Write spec' })
    fireEvent.click(open)
    const dialog = await screen.findByRole('dialog', { name: 'Write spec' })
    await waitFor(() =>
      expect(readBoardObjectValues).toHaveBeenCalledWith(CARD_A, expect.anything())
    )
    expect(readBoardMembershipValues).toHaveBeenCalledWith(BOARD, MEMBERSHIP, expect.anything())
    // A custom record has no Task detail to link to, and opening it does not navigate.
    expect(within(dialog).queryByRole('link', { name: 'Open Task' })).not.toBeInTheDocument()
    expect(router.push).not.toHaveBeenCalled()
  })

  it('navigates a Task row to its canonical Task detail instead of opening the panel', async () => {
    const page = kanbanResult()
    vi.mocked(runBoardQuery).mockResolvedValue(loadedRead(page))
    render(
      withProvider(
        <TaskQueryTable
          boardId={BOARD}
          projection={{ row_mode: 'projected', fields: [TITLE.field, STATUS.field] }}
          schema={{ status: 'read', read: recordSchema() }}
        />
      )
    )
    fireEvent.click(await screen.findByRole('button', { name: 'Open Write spec' }))
    expect(router.push).toHaveBeenCalledWith(`/tasks?task=${page.rows[0]!.record_id}`)
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    expect(readBoardObjectValues).not.toHaveBeenCalled()
  })

  it('offers no Open action where no schema read is available', async () => {
    vi.mocked(runBoardQuery).mockResolvedValue(loadedRead(kanbanResult()))
    render(
      withProvider(
        <TaskQueryTable
          boardId={BOARD}
          projection={{ row_mode: 'projected', fields: [TITLE.field, STATUS.field] }}
        />
      )
    )
    await screen.findByText('Write spec')
    expect(screen.queryByRole('button', { name: /^Open / })).not.toBeInTheDocument()
  })

  it('puts an Open action on every List item', () => {
    const onOpen = vi.fn()
    const row: BoardPresentationRow = { object_ref_id: CARD_A, cells: { title: 'Write spec' } }
    const openRecord = { text: 'Open', label: () => 'Open Write spec', onOpen }
    render(
      withProvider(
        <BoardList
          caption="Tasks"
          columns={[{ key: 'title', header: 'Title' }]}
          rows={[row]}
          emptyState={{ title: 'Empty', description: 'None' }}
          openRecord={openRecord}
        />
      )
    )
    fireEvent.click(screen.getByRole('button', { name: 'Open Write spec' }))
    expect(onOpen).toHaveBeenCalledWith(row)

  })
})
