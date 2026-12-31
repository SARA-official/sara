import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { NextIntlClientProvider } from 'next-intl'
import {
  BOARD_QUERY_PROJECTION_MAX_FIELDS_V1,
  boardEntitySchemaReadUnavailable,
  type BoardEntitySchemaRead,
} from '@sara/contracts'
import boardsMessages from '../../../messages/en/boards.json'
import germanBoardsMessages from '../../../messages/de/boards.json'
import {
  BoardEntitySchemaApiRequestError,
  readBoardEntitySchema,
} from '@/lib/api/board-entity-schema'
import { createBoardField } from '@/lib/api/board-fields'
import { createBoardEntityType } from '@/lib/api/board-entity-types'
import { BoardQueryFieldPicker } from '@/features/boards/BoardQueryFieldPicker'
import {
  entityField,
  entityType,
  FIXTURE_BOARD_ID,
  loadedSchema,
  NOTE_TYPE_ID,
} from './__tests__/entity-schema-fixture'
import { chooseOption } from './__tests__/choose-option'

vi.mock('@/lib/api/board-entity-schema', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api/board-entity-schema')>()
  return { ...actual, readBoardEntitySchema: vi.fn() }
})
vi.mock('@/lib/api/board-fields', () => ({
  createBoardField: vi.fn(),
  updateBoardField: vi.fn(),
  archiveBoardField: vi.fn(),
  BoardFieldApiRequestError: class extends Error {},
}))
vi.mock('@/lib/api/board-entity-types', () => ({
  createBoardEntityType: vi.fn(),
  BoardEntityTypeApiRequestError: class extends Error {},
}))

const mockedRead = vi.mocked(readBoardEntitySchema)
const mockedCreate = vi.mocked(createBoardField)
const mockedCreateType = vi.mocked(createBoardEntityType)
const messages = boardsMessages.query.fieldPicker

const TITLE = '11111111-1111-4111-8111-111111111111'
const ESTIMATE = '22222222-2222-4222-8222-222222222222'
const DONE = '33333333-3333-4333-8333-333333333333'
const STAGE = '44444444-4444-4444-8444-444444444444'
const BODY = '55555555-5555-4555-8555-555555555555'

const SCHEMA = loadedSchema([
  {
    fields: [
      entityField(TITLE, 'Title', 'text'),
      entityField(ESTIMATE, 'Estimate', 'number'),
      entityField(DONE, 'Done', 'checkbox', { scope: 'board_membership' }),
      entityField(STAGE, 'Stage', 'relation'),
    ],
  },
  {
    type: entityType({
      id: NOTE_TYPE_ID,
      key: 'note',
      name_singular: 'Note',
      name_plural: 'Notes',
      entity_kind: 'custom',
      backing_type: 'generic_record',
      backing_object_type: null,
      backing_table: null,
    }),
    fields: [entityField(BODY, 'Body', 'text', { entity_type_id: NOTE_TYPE_ID })],
  },
])

function renderPicker(
  selected: readonly string[] = [],
  onChange = vi.fn(),
  queryEntityTypeKey = 'task',
  locale: 'en' | 'de' = 'en'
) {
  const view = render(
    <NextIntlClientProvider
      locale={locale}
      messages={{ boards: locale === 'de' ? germanBoardsMessages : boardsMessages }}
    >
      <BoardQueryFieldPicker
        boardId={FIXTURE_BOARD_ID}
        queryEntityTypeKey={queryEntityTypeKey}
        selected={selected}
        onChange={onChange}
      />
    </NextIntlClientProvider>
  )
  return { ...view, onChange }
}

function resolveWith(read: BoardEntitySchemaRead) {
  mockedRead.mockResolvedValue(read)
}

beforeEach(() => {
  mockedRead.mockReset()
  mockedCreate.mockReset()
  mockedCreateType.mockReset()
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    }
  )
})

describe('BoardQueryFieldPicker', () => {
  it('opens field authoring from the footer without writing a field itself', async () => {
    const user = userEvent.setup()
    resolveWith(SCHEMA)
    renderPicker()
    await user.click(await screen.findByRole('button', { name: '+ Add property' }))
    const dialog = screen.getByRole('dialog', { name: 'Add a property' })
    expect(within(dialog).getByRole('button', { name: 'Text' })).toBeInTheDocument()
    expect(within(dialog).queryByRole('textbox', { name: 'Property name' })).not.toBeInTheDocument()
    expect(mockedCreate).not.toHaveBeenCalled()
  })

  it('keeps archived custom-type schema fields read-only', async () => {
    resolveWith(
      loadedSchema([
        {
          type: entityType({
            id: NOTE_TYPE_ID,
            key: 'note',
            name_singular: 'Note',
            name_plural: 'Notes',
            entity_kind: 'custom',
            backing_type: 'generic_record',
            backing_object_type: null,
            backing_table: null,
            status: 'archived',
            archived_at: '2026-10-01T00:00:00.000Z',
          }),
          fields: [entityField(BODY, 'Body', 'text', { entity_type_id: NOTE_TYPE_ID })],
        },
      ])
    )
    renderPicker([], vi.fn(), 'note')

    expect(
      await screen.findByText(boardsMessages.query.fieldAuthoring.errors.unavailable)
    ).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '+ Add property' })).not.toBeInTheDocument()
  })

  it('keeps custom-record fields readable and opens the canonical authoring dialog', async () => {
    const user = userEvent.setup()
    resolveWith(SCHEMA)
    renderPicker([], vi.fn(), 'note')

    expect(await screen.findByRole('checkbox', { name: 'Body' })).toBeEnabled()
    await user.click(await screen.findByRole('button', { name: '+ Add property' }))
    const dialog = screen.getByRole('dialog', { name: 'Add a property to Note' })
    await user.click(within(dialog).getByRole('button', { name: 'Text' }))
    expect(within(dialog).getByRole('textbox', { name: 'Property name' })).toHaveFocus()
  })

  it('reloads the shared schema after a confirmed create', async () => {
    const user = userEvent.setup()
    resolveWith(SCHEMA)
    mockedCreate.mockResolvedValue({} as never)
    renderPicker()
    await user.click(await screen.findByRole('button', { name: '+ Add property' }))
    const dialog = await screen.findByRole('dialog', { name: 'Add a property' })
    await user.click(within(dialog).getByRole('button', { name: 'Text' }))
    await user.type(within(dialog).getByRole('textbox', { name: 'Property name' }), 'Effort')
    chooseOption(within(dialog).getByRole('combobox', { name: 'Available in' }), 'Only this Board')
    expect(mockedCreate).not.toHaveBeenCalled()
    await user.click(within(dialog).getByRole('button', { name: 'Create property' }))
    await waitFor(() => expect(mockedCreate).toHaveBeenCalledOnce())
    expect(mockedCreate).toHaveBeenCalledWith(
      FIXTURE_BOARD_ID,
      expect.objectContaining({
        name: 'Effort',
        field_type: 'text',
        scope: 'board_membership',
        is_required: false,
        is_unique: false,
      }),
      expect.stringMatching(/^[a-f0-9-]{36}$/)
    )
    await waitFor(() => expect(mockedRead).toHaveBeenCalledTimes(2))
  })

  it('creates a custom record type from this surface through the canonical writer', async () => {
    const user = userEvent.setup()
    resolveWith(SCHEMA)
    mockedCreateType.mockResolvedValue({ entity_type: { name_singular: 'Invoice' } } as never)
    renderPicker()

    await user.click(await screen.findByRole('button', { name: 'Create custom record type' }))
    const dialog = await screen.findByRole('dialog', { name: 'Create custom record type' })
    await user.type(within(dialog).getByRole('textbox', { name: 'Singular name' }), 'Invoice')
    await user.type(within(dialog).getByRole('textbox', { name: 'Plural name' }), 'Invoices')
    await user.click(within(dialog).getByRole('button', { name: 'Review creation' }))
    expect(mockedCreateType).not.toHaveBeenCalled()
    await user.click(screen.getByRole('button', { name: 'Create type' }))

    expect(mockedCreateType).toHaveBeenCalledWith(
      expect.objectContaining({ name_singular: 'Invoice', name_plural: 'Invoices' }),
      expect.any(String)
    )
    expect(
      await screen.findByText(
        'Record type Invoice was created and is ready for field configuration.'
      )
    ).toBeInTheDocument()
  })

  it('shows a loading state, enables supported fields, and explains unavailable fields', async () => {
    let release: (read: BoardEntitySchemaRead) => void = () => {}
    mockedRead.mockReturnValue(new Promise((resolve) => (release = resolve)))
    renderPicker()

    expect(screen.getByRole('status')).toHaveTextContent(messages.loading)
    expect(mockedRead).toHaveBeenCalledWith(FIXTURE_BOARD_ID, expect.anything())
    release(SCHEMA)

    const title = await screen.findByRole('checkbox', { name: 'Title' })
    expect(title).toBeEnabled()
    expect(screen.getByRole('checkbox', { name: 'Estimate' })).toBeEnabled()
    expect(screen.getByRole('checkbox', { name: 'Done' })).toBeEnabled()

    const stage = screen.getByRole('checkbox', { name: 'Stage' })
    expect(stage).toBeDisabled()
    expect(stage).toHaveAccessibleDescription('Relation fields cannot be shown in the query yet.')
    const notes = screen.getByRole('group', { name: 'Notes' })
    expect(within(notes).getByText('Body')).toBeInTheDocument()
    expect(within(notes).queryByRole('checkbox')).not.toBeInTheDocument()
    expect(
      within(notes).getAllByText('Fields from Notes cannot be selected for this query.')
    ).toHaveLength(1)
    expect(screen.getByText('Board field · Checkbox')).toBeInTheDocument()
    expect(
      screen.getByText(`0 of ${BOARD_QUERY_PROJECTION_MAX_FIELDS_V1} selected`)
    ).toBeInTheDocument()
  })

  it('localizes only canonical native Email labels and keeps foreign controls out of the query', async () => {
    const user = userEvent.setup()
    const onChange = vi.fn()
    const EMAIL = 'aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa'
    const THREAD = 'aaaaaaaa-2222-4222-8222-aaaaaaaaaaaa'
    const native = (
      id: string,
      name: string,
      type: 'text' | 'email' | 'datetime' | 'checkbox' | 'number',
      entityTypeId: string,
      nativeColumn: string
    ) =>
      entityField(id, name, type, {
        entity_type_id: entityTypeId,
        is_system: true,
        native_column: nativeColumn,
      })
    resolveWith(
      loadedSchema([
        { fields: [entityField(TITLE, 'Title', 'text')] },
        {
          type: entityType({ id: EMAIL, key: 'email_message', name_plural: 'Emails' }),
          fields: [
            native('aaaaaaaa-1111-4111-8111-aaaaaaaaaaa1', 'Subject', 'text', EMAIL, 'subject'),
            native(
              'aaaaaaaa-1111-4111-8111-aaaaaaaaaaa2',
              'From',
              'email',
              EMAIL,
              'from_email_norm'
            ),
            native('aaaaaaaa-1111-4111-8111-aaaaaaaaaaa3', 'Sent at', 'datetime', EMAIL, 'sent_at'),
            native(
              'aaaaaaaa-1111-4111-8111-aaaaaaaaaaa4',
              'Received at',
              'datetime',
              EMAIL,
              'received_at'
            ),
            native(
              'aaaaaaaa-1111-4111-8111-aaaaaaaaaaa5',
              'Has attachments',
              'checkbox',
              EMAIL,
              'has_attachments'
            ),
            entityField('aaaaaaaa-1111-4111-8111-aaaaaaaaaaa6', 'From', 'text', {
              entity_type_id: EMAIL,
            }),
          ],
        },
        {
          type: entityType({ id: THREAD, key: 'email_thread', name_plural: 'Email threads' }),
          fields: [
            native(
              'aaaaaaaa-2222-4222-8222-aaaaaaaaaaa1',
              'Subject',
              'text',
              THREAD,
              'subject_norm'
            ),
            native(
              'aaaaaaaa-2222-4222-8222-aaaaaaaaaaa2',
              'Canonical subject',
              'text',
              THREAD,
              'subject_canonical'
            ),
            native(
              'aaaaaaaa-2222-4222-8222-aaaaaaaaaaa3',
              'Last message at',
              'datetime',
              THREAD,
              'last_message_at'
            ),
            native(
              'aaaaaaaa-2222-4222-8222-aaaaaaaaaaa4',
              'Message count',
              'number',
              THREAD,
              'message_count'
            ),
          ],
        },
      ])
    )
    renderPicker([], onChange, 'task', 'de')

    const emails = await screen.findByRole('group', { name: 'E-Mails' })
    const threads = screen.getByRole('group', { name: 'E-Mail-Unterhaltungen' })
    for (const label of ['Betreff', 'Von', 'Gesendet am', 'Empfangen am', 'Hat Anhänge', 'From']) {
      expect(within(emails).getByText(label)).toBeInTheDocument()
    }
    for (const label of [
      'Betreff',
      'Kanonischer Betreff',
      'Letzte Nachricht am',
      'Anzahl Nachrichten',
    ]) {
      expect(within(threads).getByText(label)).toBeInTheDocument()
    }
    expect(
      within(emails).getAllByText('Felder aus E-Mails sind in dieser Abfrage nicht auswählbar.')
    ).toHaveLength(1)
    expect(
      within(threads).getAllByText(
        'Felder aus E-Mail-Unterhaltungen sind in dieser Abfrage nicht auswählbar.'
      )
    ).toHaveLength(1)
    expect(within(emails).queryByRole('checkbox')).not.toBeInTheDocument()
    expect(within(threads).queryByRole('checkbox')).not.toBeInTheDocument()
    await user.click(screen.getByRole('checkbox', { name: 'Title' }))
    expect(onChange).toHaveBeenCalledWith([`object:${TITLE}`])
  })

  const nativeRegistryCases = [
    {
      key: 'task',
      columns: ['title', 'description', 'status', 'priority', 'due_date', 'completed_at'],
    },
    { key: 'note', columns: ['title', 'preview_text', 'word_count', 'pinned'] },
    { key: 'company', columns: ['name', 'industry', 'website', 'size'] },
    {
      key: 'initiative',
      columns: [
        'name',
        'definition',
        'status',
        'start_date',
        'end_date',
        'target_date',
        'priority',
      ],
    },
    {
      key: 'initiative_goal',
      columns: ['title', 'status', 'start_date', 'end_date', 'target_value', 'priority'],
    },
    {
      key: 'initiative_deliverable',
      columns: ['title', 'description', 'status', 'due_date', 'sort_order'],
    },
    {
      key: 'ai_proposal',
      columns: ['title', 'summary', 'type', 'status', 'accepted_at', 'executed_at'],
    },
    {
      key: 'calendar_event',
      columns: ['title', 'location', 'start_time', 'end_time', 'is_all_day'],
    },
    {
      key: 'email_message',
      columns: ['subject', 'from_email_norm', 'sent_at', 'received_at', 'has_attachments'],
    },
    {
      key: 'email_thread',
      columns: [
        'subject_norm',
        'subject_canonical',
        'last_message_at',
        'message_count',
        'participant_count',
      ],
    },
    { key: 'asset', columns: ['title', 'description', 'original_filename', 'mime', 'size_bytes'] },
    { key: 'contact', columns: ['title_before', 'first_name', 'last_name', 'title_after'] },
    { key: 'future_native_type', columns: ['future_column'] },
  ] as const

  it.each(nativeRegistryCases)(
    'covers registered native labels and unknown/authored fallback for $key',
    async ({ key, columns }) => {
      const id = (n: number) => `aaaaaaaa-aaaa-4aaa-8aaa-${n.toString(16).padStart(12, '0')}`
      const typeId = id(100)
      const systemFields = columns.map((column, index) =>
        entityField(id(index + 1), `Server ${column}`, 'text', {
          entity_type_id: typeId,
          is_system: true,
          native_column: column,
        })
      )
      const authored =
        key === 'contact'
          ? [
              entityField(id(50), 'First name', 'text', {
                entity_type_id: typeId,
                key: 'preferred_first_name',
              }),
            ]
          : []
      const sourceHeading = `Source ${key}`
      resolveWith(
        loadedSchema([
          {
            type: entityType({
              id: typeId,
              key,
              name_plural: sourceHeading,
              backing_object_type: key,
            }),
            fields: [...systemFields, ...authored],
          },
        ])
      )
      renderPicker([], vi.fn(), key, 'de')

      const translatedTypes = germanBoardsMessages.query.fieldPicker.nativeTypes as Record<
        string,
        string
      >
      const translatedFields = germanBoardsMessages.query.fieldPicker.nativeFields as Record<
        string,
        Record<string, string>
      >
      const expectedHeading = translatedTypes[key] ?? sourceHeading
      const group = await screen.findByRole('group', { name: expectedHeading })
      for (const column of columns) {
        const expectedLabel = translatedFields[key]?.[column] ?? `Server ${column}`
        expect(within(group).getByRole('checkbox', { name: expectedLabel })).toBeEnabled()
      }
      if (key === 'contact') {
        expect(within(group).getByRole('checkbox', { name: 'First name' })).toBeEnabled()
        expect(within(group).getByRole('checkbox', { name: 'Vorname' })).toBeEnabled()
      }
      if (key === 'future_native_type') {
        expect(expectedHeading).toBe(sourceHeading)
        expect(within(group).getByRole('checkbox', { name: 'Server future_column' })).toBeEnabled()
      }
    }
  )

  it('reports the selection in click order and removes a field in place', async () => {
    const user = userEvent.setup()
    resolveWith(SCHEMA)
    const { onChange } = renderPicker([`object:${ESTIMATE}`])

    const estimate = await screen.findByRole('checkbox', { name: 'Estimate' })
    expect(estimate).toBeChecked()

    await user.click(screen.getByRole('checkbox', { name: 'Done' }))
    expect(onChange).toHaveBeenLastCalledWith([`object:${ESTIMATE}`, `board_membership:${DONE}`])

    await user.click(estimate)
    expect(onChange).toHaveBeenLastCalledWith([])

    await user.click(screen.getByRole('button', { name: messages.clear }))
    expect(onChange).toHaveBeenLastCalledWith([])
  })

  it('keeps an already-selected unsupported field removable', async () => {
    const user = userEvent.setup()
    resolveWith(SCHEMA)
    const { onChange } = renderPicker([`object:${STAGE}`, `object:${TITLE}`])

    const stage = await screen.findByRole('checkbox', { name: 'Stage' })
    expect(stage).toBeEnabled()
    await user.click(stage)
    expect(onChange).toHaveBeenLastCalledWith([`object:${TITLE}`])
  })

  // Fifty-one rendered rows; the default 5 s is too tight on a loaded host.
  it('disables every unselected field once the contract maximum is selected', async () => {
    const ids = Array.from(
      { length: BOARD_QUERY_PROJECTION_MAX_FIELDS_V1 + 1 },
      (_, index) => `00000000-0000-4000-8000-${(index + 1).toString(16).padStart(12, '0')}`
    )
    resolveWith(
      loadedSchema([
        { fields: ids.map((id, index) => entityField(id, `Field ${index + 1}`, 'text')) },
      ])
    )
    const selected = ids.slice(0, BOARD_QUERY_PROJECTION_MAX_FIELDS_V1).map((id) => `object:${id}`)
    const { container } = renderPicker(selected)
    // Role queries over 51 checkboxes are slow in jsdom; the row carries its ref instead.
    const checkboxFor = (id: string) =>
      container.querySelector(`[data-field-param="object:${id}"] [role="checkbox"]`)

    await screen.findByText(`Field ${BOARD_QUERY_PROJECTION_MAX_FIELDS_V1 + 1}`)
    expect(checkboxFor(ids[BOARD_QUERY_PROJECTION_MAX_FIELDS_V1])).toBeDisabled()
    expect(checkboxFor(ids[0])).toBeEnabled()
    expect(checkboxFor(ids[0])).toBeChecked()
    const notice = screen.getByText(
      `You have selected the maximum of ${BOARD_QUERY_PROJECTION_MAX_FIELDS_V1} fields. Remove one to add another.`
    )
    // The field blocked only by the ceiling names the notice as its reason; a selected one does not.
    expect(notice.id).not.toBe('')
    expect(checkboxFor(ids[BOARD_QUERY_PROJECTION_MAX_FIELDS_V1])).toHaveAttribute(
      'aria-describedby',
      notice.id
    )
    expect(checkboxFor(ids[0])).not.toHaveAttribute('aria-describedby')
  }, 20_000)

  it('says how many selected refs are not in this Board schema', async () => {
    resolveWith(SCHEMA)
    renderPicker([`object:${TITLE}`, 'object:99999999-9999-4999-8999-999999999999'])

    expect(
      await screen.findByText(
        '1 selected field is not in this Board’s schema. Clear the selection to remove it.'
      )
    ).toBeInTheDocument()
  })

  it('shows the empty state for a schema without fields', async () => {
    resolveWith(loadedSchema([{ fields: [] }]))
    renderPicker()
    expect(await screen.findByText(messages.empty)).toBeInTheDocument()
    expect(screen.queryByRole('checkbox')).not.toBeInTheDocument()
  })

  it('renders the server disclosure for a not_loaded envelope instead of a field list', async () => {
    const envelope = boardEntitySchemaReadUnavailable('legacy', {
      reason: 'rollout_mode_disabled',
      detail: 'SARA_BOARD_ENTITY_SCHEMA_MODE is legacy.',
    })
    resolveWith(envelope)
    renderPicker()
    expect(await screen.findByText(envelope.disclosure_lines[0])).toBeInTheDocument()
    expect(screen.queryByRole('checkbox')).not.toBeInTheDocument()
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })

  it('renders the storage-absent disclosure for a loaded envelope without BRD3 storage', async () => {
    const envelope = loadedSchema([], false)
    resolveWith(envelope)
    renderPicker()
    expect(await screen.findByText(envelope.disclosure_lines[0])).toBeInTheDocument()
    expect(screen.queryByText(messages.empty)).not.toBeInTheDocument()
  })

  it.each([
    ['forbidden', 403, messages.forbidden],
    ['unauthorized', 401, messages.forbidden],
    ['invalid_request', 400, messages.invalidBoard],
  ] as const)('shows the %s state without a retry', async (kind, status, text) => {
    mockedRead.mockRejectedValue(
      new BoardEntitySchemaApiRequestError('refused', kind, status, null, null)
    )
    renderPicker()
    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent(text)
    expect(within(alert).queryByRole('button')).not.toBeInTheDocument()
  })

  it('shows a contract-invalid error and retries the read', async () => {
    const user = userEvent.setup()
    mockedRead
      .mockRejectedValueOnce(
        new BoardEntitySchemaApiRequestError('bad', 'contract_invalid', 200, {}, 'CONTRACT_INVALID')
      )
      .mockResolvedValueOnce(SCHEMA)
    renderPicker()

    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent(messages.contractInvalid)
    await user.click(within(alert).getByRole('button', { name: messages.retry }))

    expect(await screen.findByRole('checkbox', { name: 'Title' })).toBeInTheDocument()
    await waitFor(() => expect(mockedRead).toHaveBeenCalledTimes(2))
  })
})
