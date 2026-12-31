import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { NextIntlClientProvider } from 'next-intl'
import { useState, type ReactNode } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  boardEntitySchemaReadUnavailable,
  boardFieldStoresValueRow,
  type BoardEntitySchemaRead,
} from '@sara/contracts'

import boardsMessages from '../../../messages/en/boards.json'
import germanBoardsMessages from '../../../messages/de/boards.json'
import { assetsAPI, type AssetListItem } from '@/lib/api/assets'
import { readBoardMembershipValues, readBoardObjectValues } from '@/lib/api/board-entity-values'
import {
  createBoardRecordComment,
  listBoardRecordAssets,
  listBoardRecordComments,
  readBoardRecord,
  setBoardRecordAssetLink,
} from '@/lib/api/board-records'

import { boardFieldOptionCatalog } from '@/features/boards/boardFieldOptions'
import { isBoardCellEditable } from '@/features/boards/boardCellEditing'
import {
  RecordDetailPanel,
  nativeRelationHref,
  type RecordDetailActions,
  type RecordDetailEditing,
  type RecordDetailSubject,
} from '@/features/boards/RecordDetailPanel'
import {
  entityType,
  entityField,
  FIXTURE_BOARD_ID,
  loadedSchema,
  NOTE_TYPE_ID,
} from './__tests__/entity-schema-fixture'
import {
  BOARD_FIELD_ID,
  FIELD_CASES,
  FIELD_IDS,
  MEMBERSHIP,
  OBJECT_REF,
  SECRET_FIELD_ID,
  TASK_ID,
  allObjectValues,
  notLoadedValues,
  recordSchema,
  valuesRead,
} from './__tests__/record-detail-fixture'

vi.mock('@/features/boards/useBoardPropertyVisibility', () => ({
  useBoardPropertyVisibility: () => ({
    hidden: new Set<string>(),
    ready: false,
    saving: false,
    error: false,
    setVisible: vi.fn(),
  }),
}))
vi.mock('@/lib/api/board-entity-values', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api/board-entity-values')>()
  return {
    ...actual,
    readBoardObjectValues: vi.fn(),
    readBoardMembershipValues: vi.fn(),
  }
})
vi.mock('@/lib/api/board-records', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api/board-records')>()
  return {
    ...actual,
    readBoardRecord: vi.fn(),
    createBoardRecordComment: vi.fn(),
    listBoardRecordAssets: vi.fn(),
    listBoardRecordComments: vi.fn(),
    setBoardRecordAssetLink: vi.fn(),
  }
})
vi.mock('@/lib/api/assets', () => ({ assetsAPI: { listAssets: vi.fn() } }))
vi.mock('@/features/boards/useBoardPropertyVisibility', async () => {
  const { useState } = await import('react')
  return {
    useBoardPropertyVisibility: () => {
      const [hidden, setHidden] = useState<ReadonlySet<string>>(new Set())
      return {
        hidden,
        ready: true,
        saving: false,
        error: false,
        setVisible: async (fieldId: string, visible: boolean) => {
          setHidden((current) => {
            const next = new Set(current)
            if (visible) next.delete(fieldId)
            else next.add(fieldId)
            return next
          })
        },
      }
    },
  }
})

const SUBJECT: RecordDetailSubject = {
  objectRefId: OBJECT_REF,
  membershipId: MEMBERSHIP,
  recordId: TASK_ID,
  title: 'Ship it',
}

function Harness({
  schema,
  subject = SUBJECT,
  entityTypeKey = 'task',
  readOnly,
  editing,
  recordActions,
  relationTargets,
  boardId,
  boardInclusion,
}: {
  readonly schema: BoardEntitySchemaRead
  readonly subject?: RecordDetailSubject
  readonly entityTypeKey?: string
  readonly boardId?: string | null
  readonly boardInclusion?: ReactNode
  readonly readOnly?: boolean
  readonly editing?: RecordDetailEditing
  readonly recordActions?: RecordDetailActions
  readonly relationTargets?: import('@/lib/api/board-records').BoardRecordDetail['relation_targets']
}) {
  const [open, setOpen] = useState<RecordDetailSubject | null>(null)
  const catalog = schema.read_state === 'loaded' ? boardFieldOptionCatalog(schema.data) : undefined
  return (
    <>
      <button type="button" onClick={() => setOpen(subject)}>
        Open Ship it
      </button>
      <RecordDetailPanel
        boardId={boardId === undefined ? FIXTURE_BOARD_ID : boardId}
        subject={open}
        onClose={() => setOpen(null)}
        schema={{ status: 'read', read: schema }}
        entityTypeKey={entityTypeKey}
        readOnly={readOnly}
        editing={editing}
        recordActions={recordActions}
        boardInclusion={boardInclusion}
        relationTargets={relationTargets}
        {...(catalog ? { optionCatalog: catalog } : {})}
      />
    </>
  )
}

function renderPanel(props: Parameters<typeof Harness>[0]) {
  render(
    <NextIntlClientProvider locale="en" messages={{ boards: boardsMessages }} timeZone="UTC">
      <Harness {...props} />
    </NextIntlClientProvider>
  )
  const opener = screen.getByRole('button', { name: 'Open Ship it' })
  opener.focus()
  fireEvent.click(opener)
  return screen.findByRole('dialog', { name: 'Ship it' })
}

function fieldRow(fieldId: string): HTMLElement {
  const row = document.querySelector<HTMLElement>(`[data-field-id="${fieldId}"]`)
  if (!row) throw new Error(`field ${fieldId} not rendered`)
  return row
}

beforeEach(() => {
  vi.mocked(readBoardRecord).mockReset()
  vi.mocked(readBoardRecord).mockResolvedValue({ relation_targets: [] } as never)
  vi.mocked(listBoardRecordComments).mockReset().mockResolvedValue([])
  vi.mocked(listBoardRecordAssets).mockReset().mockResolvedValue({ assets: [], next_cursor: null })
  vi.mocked(createBoardRecordComment).mockReset()
  vi.mocked(setBoardRecordAssetLink).mockReset()
  vi.mocked(assetsAPI.listAssets).mockReset().mockResolvedValue({ items: [], next_cursor: null })
  vi.mocked(readBoardObjectValues).mockReset()
  vi.mocked(readBoardMembershipValues).mockReset()
  vi.mocked(readBoardObjectValues).mockResolvedValue(allObjectValues())
  vi.mocked(readBoardMembershipValues).mockResolvedValue(
    valuesRead('board_membership', [
      { fieldId: BOARD_FIELD_ID, type: 'text', value: { text: 'Lane only' } },
    ])
  )
})

describe('RecordDetailPanel', { timeout: 30_000 }, () => {
  it('uses the object caption only for a boardless object source', async () => {
    const schema = loadedSchema([])
    await renderPanel({ schema })
    expect(
      screen.getByText('This record’s fields, as the Board schema defines them.')
    ).toBeInTheDocument()

    cleanup()
    await renderPanel({ schema, boardId: null, boardInclusion: <span>Board inclusion</span> })
    expect(screen.getByText('This record’s fields.')).toBeInTheDocument()
  })

  it('loads custom history only after expansion, then shows safe events and retries a failure', async () => {
    const schema = loadedSchema([
      {
        type: entityType({
          id: NOTE_TYPE_ID,
          key: 'opportunity',
          entity_kind: 'custom',
          backing_type: 'generic_record',
          backing_object_type: null,
          backing_table: null,
        }),
        fields: [],
      },
    ])
    await renderPanel({ schema, entityTypeKey: 'opportunity', relationTargets: [] })
    expect(readBoardRecord).not.toHaveBeenCalled()
    vi.mocked(readBoardRecord).mockRejectedValueOnce(new Error('temporary'))
    fireEvent.click(screen.getByText('History'))
    expect(await screen.findByText('History could not be loaded.')).toBeInTheDocument()
    vi.mocked(readBoardRecord).mockResolvedValueOnce({
      history: {
        entries: [
          {
            id: '99999999-9999-4999-8999-999999999999',
            kind: 'field_set',
            actor: 'agent',
            occurred_at: '2026-09-28T18:00:00.000Z',
            field_label: 'Status',
          },
        ],
        next_cursor: null,
      },
    } as never)
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
    expect(await screen.findByText('Field updated: Status')).toBeInTheDocument()
    expect(screen.getByText(/AI employee/)).toBeInTheDocument()
    expect(screen.queryByText('temporary')).not.toBeInTheDocument()
    expect(readBoardRecord).toHaveBeenCalledWith(
      FIXTURE_BOARD_ID,
      TASK_ID,
      expect.objectContaining({ includeHistory: true })
    )
  })

  it('announces loading and an empty custom history', async () => {
    const schema = loadedSchema([
      {
        type: entityType({
          id: NOTE_TYPE_ID,
          key: 'opportunity',
          entity_kind: 'custom',
          backing_type: 'generic_record',
          backing_object_type: null,
          backing_table: null,
        }),
        fields: [],
      },
    ])
    let finish!: (value: unknown) => void
    vi.mocked(readBoardRecord).mockReturnValueOnce(
      new Promise((resolve) => {
        finish = resolve
      }) as never
    )
    await renderPanel({ schema, entityTypeKey: 'opportunity', relationTargets: [] })
    fireEvent.click(screen.getByText('History'))
    expect(await screen.findByText('Loading history…')).toBeInTheDocument()
    finish({ history: { entries: [], next_cursor: null } })
    expect(await screen.findByText('No recorded changes yet.')).toBeInTheDocument()
  })

  it('refetches custom history when the section is reopened after a record update', async () => {
    const schema = loadedSchema([
      {
        type: entityType({
          id: NOTE_TYPE_ID,
          key: 'opportunity',
          entity_kind: 'custom',
          backing_type: 'generic_record',
          backing_object_type: null,
          backing_table: null,
        }),
        fields: [],
      },
    ])
    const panel = (updated: boolean) => (
      <NextIntlClientProvider locale="en" messages={{ boards: boardsMessages }} timeZone="UTC">
        <Harness
          schema={schema}
          entityTypeKey="opportunity"
          relationTargets={[]}
          readOnly={updated}
        />
      </NextIntlClientProvider>
    )
    vi.mocked(readBoardRecord)
      .mockResolvedValueOnce({ history: { entries: [], next_cursor: null } } as never)
      .mockResolvedValueOnce({
        history: {
          entries: [
            {
              id: '99999999-9999-4999-8999-999999999999',
              kind: 'record_updated',
              actor: 'user',
              occurred_at: '2026-09-28T18:00:00.000Z',
              field_label: null,
            },
          ],
          next_cursor: null,
        },
      } as never)
    const { rerender } = render(panel(false))
    fireEvent.click(screen.getByRole('button', { name: 'Open Ship it' }))
    const summary = await screen.findByText('History')
    fireEvent.click(summary)
    expect(await screen.findByText('No recorded changes yet.')).toBeInTheDocument()
    rerender(panel(true))
    fireEvent.click(summary)
    fireEvent.click(summary)
    expect(await screen.findByText('Record updated')).toBeInTheDocument()
    expect(readBoardRecord).toHaveBeenCalledTimes(2)
    expect(vi.mocked(readBoardRecord).mock.calls.map((call) => call[2]?.historyCursor)).toEqual([
      undefined,
      undefined,
    ])
  })

  it('links a loaded custom-record relation through its canonical route and hides an unreadable field', async () => {
    const relationId = '88888888-8888-4888-8888-888888888888'
    const hiddenId = '99999999-9999-4999-8999-999999999999'
    const targetId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaab'
    const targetRefId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
    const schema = loadedSchema([
      {
        type: entityType({
          id: NOTE_TYPE_ID,
          key: 'opportunity',
          entity_kind: 'custom',
          backing_type: 'generic_record',
          backing_object_type: null,
          backing_table: null,
        }),
        fields: [
          entityField(relationId, 'Related contact', 'relation', { entity_type_id: NOTE_TYPE_ID }),
          entityField(hiddenId, 'Hidden contact', 'relation', {
            entity_type_id: NOTE_TYPE_ID,
            readable: false,
          }),
        ],
      },
    ])
    vi.mocked(readBoardObjectValues).mockResolvedValue(valuesRead('object', []))
    await renderPanel({
      schema,
      entityTypeKey: 'opportunity',
      relationTargets: [
        {
          field_id: relationId,
          targets: [
            {
              object_ref_id: targetRefId,
              object_type: 'contact',
              object_id: targetId,
              label: 'QA contact',
            },
          ],
        },
        {
          field_id: hiddenId,
          targets: [
            {
              object_ref_id: targetRefId,
              object_type: 'contact',
              object_id: targetId,
              label: 'QA contact',
            },
          ],
        },
      ],
    })
    await waitFor(() => expect(fieldRow(relationId)).toHaveAttribute('data-field-state', 'loaded'))
    expect(within(fieldRow(relationId)).getByRole('link', { name: 'Contact' })).toHaveAttribute(
      'href',
      `/contacts/${targetId}`
    )
    expect(within(fieldRow(hiddenId)).queryByRole('link')).not.toBeInTheDocument()
    expect(nativeRelationHref({ object_type: 'task', object_id: targetId })).toBe(
      `/tasks?task=${targetId}`
    )
    expect(nativeRelationHref({ object_type: 'company', object_id: targetId })).toBe(
      `/companies/${targetId}`
    )
    expect(nativeRelationHref({ object_type: 'custom_entity_record', object_id: targetId,
      entity_type_key: 'test_destination' })).toBe(`/objects/test_destination/${targetId}`)
  })

  it('moves a custom-record field into More and pins it back from the same Board preference', async () => {
    const fieldId = 'abababab-abab-4bab-8bab-abababababab'
    const schema = loadedSchema([
      {
        type: entityType({
          id: NOTE_TYPE_ID,
          key: 'opportunity',
          entity_kind: 'custom',
          backing_type: 'generic_record',
          backing_object_type: null,
          backing_table: null,
        }),
        fields: [entityField(fieldId, 'Client note', 'text', { entity_type_id: NOTE_TYPE_ID })],
      },
    ])
    vi.mocked(readBoardObjectValues).mockResolvedValue(
      valuesRead('object', [{ fieldId, type: 'text', value: { text: 'Call on Friday' } }])
    )
    await renderPanel({ schema, entityTypeKey: 'opportunity', relationTargets: [] })
    await waitFor(() => expect(fieldRow(fieldId)).toHaveTextContent('Call on Friday'))
    fireEvent.click(screen.getByRole('button', { name: 'Hide Client note' }))
    const more = await screen.findByText('1 more property')
    expect(more.closest('button')).toHaveAttribute('aria-expanded', 'false')
    fireEvent.click(more)
    fireEvent.click(screen.getByRole('button', { name: 'Show Client note' }))
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Hide Client note' })).toBeInTheDocument()
    )
    expect(screen.queryByText('1 more property')).not.toBeInTheDocument()
    expect(fieldRow(fieldId)).toHaveTextContent('Call on Friday')
  })

  it('renders value-backed Task field types with the table rules and omits unsupported types', async () => {
    const dialog = await renderPanel({ schema: recordSchema() })
    await waitFor(() =>
      expect(fieldRow(FIELD_IDS[0]!)).toHaveAttribute('data-field-state', 'loaded')
    )
    FIELD_CASES.forEach((entry, index) => {
      if (!boardFieldStoresValueRow(entry.type)) {
        expect(document.querySelector(`[data-field-id="${FIELD_IDS[index]}"]`)).toBeNull()
        return
      }
      const row = fieldRow(FIELD_IDS[index]!)
      expect(within(row).getByText(entry.name)).toBeInTheDocument()
      expect(row.textContent).toContain(entry.shown)
    })
    // Rich text is plain text, never markup.
    expect(dialog.querySelector('b')).toBeNull()
    expect(readBoardObjectValues).toHaveBeenCalledWith(OBJECT_REF, expect.anything())
    expect(readBoardMembershipValues).toHaveBeenCalledWith(
      FIXTURE_BOARD_ID,
      MEMBERSHIP,
      expect.anything()
    )
  })

  it('groups object-scope and Board-local fields apart', async () => {
    await renderPanel({ schema: recordSchema() })
    const recordGroup = await screen.findByRole('region', { name: 'Record fields' })
    const boardGroup = screen.getByRole('region', { name: 'Board fields' })
    expect(within(recordGroup).queryByText('Lane note')).not.toBeInTheDocument()
    await waitFor(() => expect(within(boardGroup).getByText('Lane only')).toBeInTheDocument())
  })

  it('omits unreadable Task fields and their content', async () => {
    await renderPanel({ schema: recordSchema() })
    await waitFor(() =>
      expect(fieldRow(FIELD_IDS[0]!)).toHaveAttribute('data-field-state', 'loaded')
    )
    expect(document.querySelector(`[data-field-id="${SECRET_FIELD_ID}"]`)).toBeNull()
    expect(screen.queryByText('99999')).not.toBeInTheDocument()
  })

  it('omits Task relation fields until a canonical Task relation read exists', async () => {
    const relationId = '44444444-4444-4444-8444-444444444444'
    await renderPanel({
      schema: loadedSchema([
        {
          fields: [
            entityField(FIELD_IDS[0]!, 'Task note', 'text'),
            entityField(relationId, 'Linked project', 'relation'),
          ],
        },
      ]),
    })
    await waitFor(() =>
      expect(fieldRow(FIELD_IDS[0]!)).toHaveAttribute('data-field-state', 'loaded')
    )
    expect(document.querySelector(`[data-field-id="${relationId}"]`)).toBeNull()
    expect(screen.queryByText('Linked project')).not.toBeInTheDocument()
    expect(screen.queryByRole('region', { name: 'Board fields' })).not.toBeInTheDocument()
  })

  it('shows the server disclosure and not-loaded fields while the reads are switched off', async () => {
    vi.mocked(readBoardObjectValues).mockResolvedValue(notLoadedValues('object'))
    vi.mocked(readBoardMembershipValues).mockResolvedValue(notLoadedValues('board_membership'))
    await renderPanel({ schema: recordSchema() })
    const disclosure = notLoadedValues('object').disclosure_lines[0]!
    expect(await screen.findByText(disclosure)).toBeInTheDocument()
    await waitFor(() =>
      expect(fieldRow(FIELD_IDS[0]!)).toHaveAttribute('data-field-state', 'not_loaded')
    )
    expect(fieldRow(FIELD_IDS[0]!)).toHaveTextContent('Not loaded')
  })

  it('marks fields unavailable when the read answered without this record, or failed', async () => {
    vi.mocked(readBoardObjectValues).mockResolvedValue(
      valuesRead('object', [], { subject_present: false, unavailable_reason: 'subject_not_found' })
    )
    vi.mocked(readBoardMembershipValues).mockRejectedValue(new Error('boom'))
    await renderPanel({ schema: recordSchema() })
    await waitFor(() =>
      expect(fieldRow(FIELD_IDS[0]!)).toHaveAttribute('data-field-state', 'unavailable')
    )
    expect(fieldRow(BOARD_FIELD_ID)).toHaveTextContent('Unavailable')
    expect(
      screen.getByText('These values could not be loaded. Close and open the record to try again.')
    ).toBeInTheDocument()
  })

  it('explains Board fields of a record without a Board membership', async () => {
    await renderPanel({ schema: recordSchema(), subject: { ...SUBJECT, membershipId: null } })
    expect(
      await screen.findByText(
        'This record has no membership on this Board, so it has no Board fields here.'
      )
    ).toBeInTheDocument()
    expect(readBoardMembershipValues).not.toHaveBeenCalled()
  })

  it('shows the schema disclosure when the schema read is not loaded', async () => {
    const schema = boardEntitySchemaReadUnavailable('legacy', {
      reason: 'rollout_mode_disabled',
      detail: 'SARA_BOARD_ENTITY_SCHEMA_MODE is legacy.',
    })
    const dialog = await renderPanel({ schema })
    expect(within(dialog).getByText(schema.disclosure_lines[0]!)).toBeInTheDocument()
    expect(dialog.querySelector('[data-field-id]')).toBeNull()
  })

  it('links a Task to the existing Task detail instead of duplicating its sections', async () => {
    const dialog = await renderPanel({ schema: recordSchema() })
    expect(within(dialog).getByRole('link', { name: 'Open Task' })).toHaveAttribute(
      'href',
      `/tasks?task=${TASK_ID}`
    )
    expect(within(dialog).queryByRole('link', { name: 'Open record page' })).not.toBeInTheDocument()
    expect(
      within(dialog).getByText(
        'Task execution, results, protocol and comments stay in the Task detail.'
      )
    ).toBeInTheDocument()
  })

  it('posts custom-record comments and links or unlinks Assets in compact and full detail', async () => {
    const schema = loadedSchema([
      {
        type: entityType({
          id: NOTE_TYPE_ID,
          key: 'opportunity',
          entity_kind: 'custom',
          backing_type: 'generic_record',
          backing_object_type: null,
          backing_table: null,
        }),
        fields: [],
      },
    ])
    const linkedAsset = {
      id: '88888888-8888-4888-8888-888888888888',
      title: 'Signed.pdf',
      original_filename: 'signed.pdf',
      mime: 'application/pdf',
      status: 'ready',
    }
    const availableAsset: AssetListItem = {
      id: '99999999-9999-4999-8999-999999999999',
      owner_id: '22222222-2222-4222-8222-222222222222',
      title: 'Draft.pdf',
      description: null,
      original_filename: 'draft.pdf',
      mime: 'application/pdf',
      size_bytes: 100,
      current_version: 1,
      status: 'ready',
      created_at: '2026-09-28T12:00:00.000Z',
      updated_at: '2026-09-28T12:00:00.000Z',
      type: 'document',
      tags: [],
      folders: [],
      entity_links: [],
      current_version_info: null,
    }
    const recordComment = {
      id: '77777777-7777-4777-8777-777777777777',
      record_id: TASK_ID,
      tenant_id: '22222222-2222-4222-8222-222222222222',
      parent_comment_id: null,
      body: 'Review @Alice',
      author_type: 'user',
      author_user_profile_id: '22222222-2222-4222-8222-222222222222',
      author_agent_id: null,
      author_label: 'Alice Example',
      author_avatar_url: null,
      author_subtitle: 'Owner',
      mentions: [],
      created_at: '2026-09-29T12:00:00.000Z',
      updated_at: '2026-09-29T12:00:00.000Z',
    }
    vi.mocked(listBoardRecordComments).mockResolvedValue([recordComment] as never)
    vi.mocked(listBoardRecordAssets).mockResolvedValue({
      assets: [linkedAsset],
      next_cursor: null,
    } as never)
    vi.mocked(assetsAPI.listAssets).mockResolvedValue({
      items: [availableAsset],
      next_cursor: null,
    })
    vi.mocked(createBoardRecordComment).mockResolvedValue({
      ...recordComment,
      id: '66666666-6666-4666-8666-666666666666',
      body: 'Please review @Alice',
    } as never)
    vi.mocked(setBoardRecordAssetLink).mockResolvedValue({
      asset_id: availableAsset.id,
      record_id: TASK_ID,
      operation: 'link',
      changed: true,
    })

    const dialog = await renderPanel({
      schema,
      entityTypeKey: 'opportunity',
      relationTargets: [],
    })
    expect(dialog).toHaveAttribute('data-record-detail-mode', 'compact')
    expect(await within(dialog).findByText('Review @Alice')).toBeInTheDocument()
    expect(within(dialog).getByText('Signed.pdf')).toBeInTheDocument()

    fireEvent.change(within(dialog).getByLabelText('Add a comment'), {
      target: { value: 'Please review @Alice' },
    })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Post comment' }))
    await waitFor(() =>
      expect(createBoardRecordComment).toHaveBeenCalledWith(FIXTURE_BOARD_ID, TASK_ID, {
        body: 'Please review @Alice',
      })
    )
    expect(await within(dialog).findByText('Please review @Alice')).toBeInTheDocument()

    fireEvent.change(within(dialog).getByLabelText('Link an existing Asset'), {
      target: { value: availableAsset.id },
    })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Link Asset' }))
    await waitFor(() =>
      expect(setBoardRecordAssetLink).toHaveBeenCalledWith(FIXTURE_BOARD_ID, TASK_ID, {
        asset_id: availableAsset.id,
        operation: 'link',
      })
    )

    fireEvent.click(within(dialog).getByRole('button', { name: 'Unlink' }))
    await waitFor(() =>
      expect(setBoardRecordAssetLink).toHaveBeenCalledWith(FIXTURE_BOARD_ID, TASK_ID, {
        asset_id: linkedAsset.id,
        operation: 'unlink',
      })
    )

    fireEvent.click(within(dialog).getByRole('button', { name: 'Full view' }))
    expect(dialog).toHaveAttribute('data-record-detail-mode', 'full')
    expect(within(dialog).getByRole('region', { name: 'Comments' })).toBeInTheDocument()
    expect(within(dialog).getByRole('region', { name: 'Assets' })).toBeInTheDocument()
    expect(within(dialog).getByText('Review @Alice')).toBeInTheDocument()
  })

  it('offers no Task link for another entity type', async () => {
    const dialog = await renderPanel({
      schema: loadedSchema([
        {
          type: entityType({
            id: NOTE_TYPE_ID,
            key: 'opportunity',
            entity_kind: 'custom',
            backing_type: 'generic_record',
            backing_object_type: null,
            backing_table: null,
          }),
          fields: [],
        },
      ]),
      entityTypeKey: 'opportunity',
    })
    expect(within(dialog).queryByRole('link', { name: 'Open Task' })).not.toBeInTheDocument()
    expect(within(dialog).getByRole('link', { name: 'Open record page' })).toHaveAttribute(
      'href',
      `/boards/${FIXTURE_BOARD_ID}/records/${TASK_ID}`
    )
  })

  it('shows record version and title actions without enabling field-cell editing', async () => {
    const save = vi.fn()
    const requestArchive = vi.fn()
    const customSchema = loadedSchema([
      {
        type: entityType({
          id: NOTE_TYPE_ID,
          key: 'opportunity',
          entity_kind: 'custom',
          backing_type: 'generic_record',
          backing_object_type: null,
          backing_table: null,
        }),
        fields: [],
      },
    ])
    const recordActions: RecordDetailActions = {
      recordVersion: '7',
      draftTitle: 'My draft',
      canSaveTitle: true,
      busy: false,
      confirmArchive: false,
      conflict: null,
      problem: null,
      onTitleChange: vi.fn(),
      onSaveTitle: save,
      onRequestArchive: requestArchive,
      onCancelArchive: vi.fn(),
      onConfirmArchive: vi.fn(),
      onReload: vi.fn(),
      onRetryConflict: vi.fn(),
    }
    const dialog = await renderPanel({
      schema: customSchema,
      entityTypeKey: 'opportunity',
      readOnly: true,
      recordActions,
    })
    expect(within(dialog).getByText('Record version 7')).toBeInTheDocument()
    expect(within(dialog).getByRole('textbox', { name: 'Record title' })).toHaveValue('My draft')
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save title' }))
    fireEvent.click(within(dialog).getByRole('button', { name: 'Archive record' }))
    expect(save).toHaveBeenCalledTimes(1)
    expect(requestArchive).toHaveBeenCalledTimes(1)
    expect(
      within(dialog).queryByRole('button', { name: 'Confirm archive' })
    ).not.toBeInTheDocument()
    expect(dialog.querySelector('[data-record-field-editable]')).toBeNull()
  })

  it('shows the explicit archive confirmation before the irreversible lifecycle action', async () => {
    const confirm = vi.fn()
    const dialog = await renderPanel({
      schema: loadedSchema([
        {
          type: entityType({
            id: NOTE_TYPE_ID,
            key: 'opportunity',
            entity_kind: 'custom',
            backing_type: 'generic_record',
            backing_object_type: null,
            backing_table: null,
          }),
          fields: [],
        },
      ]),
      entityTypeKey: 'opportunity',
      recordActions: {
        recordVersion: '7',
        draftTitle: 'My draft',
        canSaveTitle: true,
        busy: false,
        confirmArchive: true,
        conflict: null,
        problem: null,
        onTitleChange: vi.fn(),
        onSaveTitle: vi.fn(),
        onRequestArchive: vi.fn(),
        onCancelArchive: vi.fn(),
        onConfirmArchive: confirm,
        onReload: vi.fn(),
        onRetryConflict: vi.fn(),
      },
    })
    expect(within(dialog).getByText(/Archive this record/)).toBeInTheDocument()
    fireEvent.click(within(dialog).getByRole('button', { name: 'Confirm archive' }))
    expect(confirm).toHaveBeenCalledTimes(1)
  })

  it('keeps a directly opened detail read-only even if a caller supplies editable row context', async () => {
    const row = {
      object_ref_id: OBJECT_REF,
      membershipId: MEMBERSHIP,
      cells: { [FIELD_IDS[0]!]: { text: 'Ship it' } },
      cellTokens: { [FIELD_IDS[0]!]: null },
    }
    const column = {
      key: FIELD_IDS[0]!,
      header: 'Summary',
      writable: true as const,
      field: { scope: 'object' as const, field_id: FIELD_IDS[0]! },
      fieldType: 'text' as const,
    }
    expect(isBoardCellEditable(row, column)).toBe(true)
    const editing: RecordDetailEditing = {
      row,
      columns: [column],
      statusOf: () => null,
      conflictDraftOf: () => null,
      commit: vi.fn(async () => undefined),
      resolveConflict: vi.fn(async () => undefined),
      announcement: null,
    }
    const dialog = await renderPanel({ schema: recordSchema(), readOnly: true, editing })
    await waitFor(() =>
      expect(fieldRow(FIELD_IDS[0]!)).toHaveAttribute('data-field-state', 'loaded')
    )
    expect(within(dialog).queryByRole('button', { name: /Edit Summary:/ })).not.toBeInTheDocument()
    expect(fieldRow(FIELD_IDS[0]!)).not.toHaveAttribute('data-record-field-editable')
  })

  it('formats minor units in the shared detail fallback and leaves scalar numbers unchanged', async () => {
    const moneyField = '12121212-1212-4121-8121-121212121212'
    const scalarField = '34343434-3434-4434-8434-343434343434'
    const schema = loadedSchema([
      {
        type: entityType({
          id: NOTE_TYPE_ID,
          key: 'opportunity',
          entity_kind: 'custom',
          backing_type: 'generic_record',
          backing_object_type: null,
          backing_table: null,
        }),
        fields: [
          entityField(moneyField, 'Amount', 'number', {
            entity_type_id: NOTE_TYPE_ID,
            writable: true,
            config_json: { numeric_unit: { kind: 'minor_units', scale: 2, currency: 'EUR' } },
          }),
          entityField(scalarField, 'Raw total', 'number', {
            entity_type_id: NOTE_TYPE_ID,
            writable: true,
          }),
        ],
      },
    ])
    vi.mocked(readBoardObjectValues).mockResolvedValueOnce(
      valuesRead('object', [
        { fieldId: moneyField, type: 'number', value: { number: 123456 } },
        { fieldId: scalarField, type: 'number', value: { number: 123456 } },
      ])
    )
    const row = {
      object_ref_id: OBJECT_REF,
      recordId: TASK_ID,
      membershipId: MEMBERSHIP,
      cells: { [moneyField]: 123456, [scalarField]: 123456 },
      cellTokens: {
        [moneyField]: { value_id: '56565656-5656-4565-8565-565656565656', value_revision: '1' },
        [scalarField]: { value_id: '78787878-7878-4787-8787-787878787878', value_revision: '1' },
      },
    }
    const column = (
      key: string,
      header: string,
      numericUnit?: RecordDetailEditing['columns'][number]['numericUnit']
    ) => ({
      key,
      header,
      field: { scope: 'object' as const, field_id: key },
      fieldType: 'number' as const,
      writable: true as const,
      sortable: false as const,
      ...(numericUnit ? { numericUnit } : {}),
    })
    const editing: RecordDetailEditing = {
      row,
      columns: [
        column('12121212-1212-4121-8121-121212121212', 'Amount', {
          kind: 'minor_units',
          scale: 2,
          currency: 'EUR',
        }),
        column('34343434-3434-4434-8434-343434343434', 'Raw total'),
      ],
      statusOf: () => null,
      conflictDraftOf: () => null,
      commit: vi.fn(async () => undefined),
      resolveConflict: vi.fn(async () => undefined),
      announcement: null,
    }

    render(
      <NextIntlClientProvider
        locale="de"
        messages={{ boards: germanBoardsMessages }}
        timeZone="UTC"
      >
        <Harness schema={schema} entityTypeKey="opportunity" editing={editing} />
      </NextIntlClientProvider>
    )
    fireEvent.click(screen.getByRole('button', { name: 'Open Ship it' }))
    await screen.findByRole('dialog', { name: 'Ship it' })

    expect(
      within(fieldRow(moneyField)).getByRole('button', { name: /1234,56 EUR/ })
    ).toBeInTheDocument()
    expect(
      within(fieldRow(scalarField)).getByRole('button', { name: /123456/ })
    ).toBeInTheDocument()
  })

  it('switches between compact and full, and closes with Escape back to its opener', async () => {
    const dialog = await renderPanel({ schema: recordSchema() })
    expect(dialog).toHaveAttribute('data-record-detail-mode', 'compact')
    fireEvent.click(within(dialog).getByRole('button', { name: 'Full view' }))
    expect(dialog).toHaveAttribute('data-record-detail-mode', 'full')
    await waitFor(() => expect(within(dialog).getAllByText(/ help$/).length).toBeGreaterThan(0))

    fireEvent.keyDown(dialog, { key: 'Escape' })
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    await waitFor(() => expect(screen.getByRole('button', { name: 'Open Ship it' })).toHaveFocus())
  })
})
