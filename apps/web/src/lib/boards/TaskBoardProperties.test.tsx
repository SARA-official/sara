import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { NextIntlClientProvider } from 'next-intl'
import { useState } from 'react'
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import boardsMessages from '../../../messages/en/boards.json'
import boardRelationsMessages from '../../../messages/en/board-relations.json'
import tasksMessages from '../../../messages/en/tasks.json'
import {
  entityField,
  entityType,
  loadedSchema,
  FIXTURE_BOARD_ID,
  TASK_TYPE_ID,
} from '@/components/boards/__tests__/entity-schema-fixture'
import {
  MEMBERSHIP,
  OBJECT_REF,
  TASK_ID,
  valuesRead,
} from '@/components/boards/__tests__/record-detail-fixture'
import { useBoardEntitySchema } from '@/features/boards/useBoardEntitySchema'
import { readBoardMembershipValues, readBoardObjectValues } from '@/lib/api/board-entity-values'
import { runBoardQuery } from '@/lib/api/board-query'
import { writeBoardCell } from '@/lib/api/board-cell-write'
import { archiveBoardField, createBoardField } from '@/lib/api/board-fields'
import { getTaskBoardMemberships } from '@/lib/api/task-board-memberships'
import { searchBoardRelationTargets, setBoardRelationTargets } from '@/lib/api/board-records'
import { useTaskAssigneeOptions } from '@/features/tasks/data/use-task-assignee-options'
import { loadedRead } from '@/components/boards/__tests__/kanban-fixture'
import { PropertyRow, type PropertyActionLabels } from '@/features/tasks/panes/detail/PropertyRow'

import { TaskBoardProperties, TaskPropertyList } from './TaskBoardProperties'

const visibilityPreferences = vi.hoisted(() => ({
  hiddenFieldIds: [] as string[],
  orderedFieldIds: [] as string[],
}))

vi.mock('@/features/boards/useBoardEntitySchema', () => ({ useBoardEntitySchema: vi.fn() }))
vi.mock('@/lib/api/board-entity-values', () => ({
  readBoardObjectValues: vi.fn(),
  readBoardMembershipValues: vi.fn(),
}))
vi.mock('@/lib/api/task-board-memberships', () => ({ getTaskBoardMemberships: vi.fn() }))
vi.mock('@/lib/api/board-query', () => ({ runBoardQuery: vi.fn() }))
vi.mock('@/lib/api/board-cell-write', () => ({ writeBoardCell: vi.fn() }))
vi.mock('@/features/tasks/data/use-task-assignee-options', () => ({
  useTaskAssigneeOptions: vi.fn(),
}))
vi.mock('@/lib/api/board-records', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/api/board-records')>()),
  BoardRecordApiRequestError: class extends Error {},
  searchBoardRelationTargets: vi.fn(),
  setBoardRelationTargets: vi.fn(),
}))
vi.mock('@/lib/api/board-fields', () => ({
  createBoardField: vi.fn(),
  updateBoardField: vi.fn(),
  archiveBoardField: vi.fn(),
  replaceBoardFieldOptions: vi.fn(),
  BoardFieldApiRequestError: class extends Error {},
}))
vi.mock('@/features/boards/useBoardPropertyVisibility', () => ({
  useBoardPropertyVisibility: () => {
    const [hidden, setHidden] = useState<ReadonlySet<string>>(
      new Set(visibilityPreferences.hiddenFieldIds)
    )
    const order = [...visibilityPreferences.orderedFieldIds]
    return {
      hidden,
      order,
      ready: true,
      saving: false,
      error: false,
      setVisible: async (fieldId: string, visible: boolean) =>
        setHidden((current) => {
          const next = new Set(current)
          if (visible) next.delete(fieldId)
          else next.add(fieldId)
          return next
        }),
      setOrder: (fieldIds: readonly string[]) => {
        const next = [...fieldIds]
        visibilityPreferences.orderedFieldIds = next
      },
    }
  },
}))

const FIELD_ID = '11111111-1111-4111-8111-111111111111'
const MEMBERSHIP_FIELD_ID = '22222222-2222-4222-8222-222222222222'
const SECRET_FIELD_ID = '33333333-3333-4333-8333-333333333333'
const RELATION_FIELD_ID = '44444444-4444-4444-8444-444444444444'
const USER_FIELD_ID = '55555555-5555-4555-8555-555555555555'
const FORMULA_FIELD_ID = '66666666-6666-4666-8666-666666666666'
const ROLLUP_FIELD_ID = '77777777-7777-4777-8777-777777777777'
const EMPTY_COMPUTED_FIELD_ID = '88888888-8888-4888-8888-888888888888'
const UNAVAILABLE_COMPUTED_FIELD_ID = '99999999-9999-4999-8999-999999999999'
const messages = {
  boards: boardsMessages,
  tasks: tasksMessages,
  boardRelations: boardRelationsMessages,
}
const propertyActionLabels: PropertyActionLabels = {
  rename: 'Rename',
  edit: 'Edit',
  visibility: 'Visibility',
  duplicate: 'Duplicate',
  delete: 'Delete',
  reorder: 'Reorder',
  close: 'Close',
  grabber: 'Drag to reorder',
}

beforeAll(() => {
  HTMLElement.prototype.scrollIntoView = vi.fn()
  vi.stubGlobal(
    'ResizeObserver',
    class ResizeObserverMock {
      disconnect() {}
      observe() {}
      unobserve() {}
    }
  )
})

beforeEach(() => {
  visibilityPreferences.hiddenFieldIds = []
  visibilityPreferences.orderedFieldIds = []
  vi.mocked(createBoardField).mockReset()
  vi.mocked(archiveBoardField).mockReset()
  vi.mocked(searchBoardRelationTargets).mockReset()
  vi.mocked(setBoardRelationTargets).mockReset()
  vi.mocked(useTaskAssigneeOptions).mockReturnValue({
    data: [],
    isLoading: false,
    isError: false,
  } as never)
  vi.mocked(useBoardEntitySchema).mockReturnValue({
    state: {
      status: 'read',
      read: loadedSchema([{ fields: [entityField(FIELD_ID, 'Note', 'text')] }]),
    },
    reload: vi.fn(),
  })
  vi.mocked(getTaskBoardMemberships).mockResolvedValue({
    task_id: TASK_ID,
    primary_board_id: FIXTURE_BOARD_ID,
    memberships: [
      {
        id: MEMBERSHIP,
        board_id: FIXTURE_BOARD_ID,
        object_ref_id: OBJECT_REF,
        is_active: true,
        resolved_effect: 'include',
      } as never,
    ],
  })
  vi.mocked(readBoardObjectValues).mockResolvedValue(
    valuesRead('object', [{ fieldId: FIELD_ID, type: 'text', value: { text: 'Canonical value' } }])
  )
  vi.mocked(readBoardMembershipValues).mockResolvedValue(valuesRead('board_membership', []))
})

describe('Task Board properties', () => {
  it('reorders the unified native and Board property list and restores its saved order', async () => {
    const user = userEvent.setup()
    visibilityPreferences.hiddenFieldIds = ['board:note', 'board:priority']
    const labels: PropertyActionLabels = {
      rename: 'Rename',
      edit: 'Edit',
      visibility: 'Visibility',
      duplicate: 'Duplicate',
      delete: 'Delete',
      reorder: 'Reorder',
      close: 'Close',
      grabber: 'Drag to reorder',
    }
    const renderList = () =>
      render(
        <NextIntlClientProvider locale="en" messages={messages} timeZone="UTC">
          <TaskPropertyList boardId={FIXTURE_BOARD_ID} labelActionLabels={labels}>
            <PropertyRow propertyId="native:status" label="Status">
              <span>Open</span>
            </PropertyRow>
            <PropertyRow propertyId="board:note" label="Board note">
              <span>Hidden note</span>
            </PropertyRow>
            <PropertyRow propertyId="native:due-date" label="Due date">
              <span>Tomorrow</span>
            </PropertyRow>
            <PropertyRow propertyId="board:priority" label="Board priority">
              <span>Hidden priority</span>
            </PropertyRow>
          </TaskPropertyList>
        </NextIntlClientProvider>
      )

    const view = renderList()
    expect(screen.getByText('2 more properties')).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Status' }))
    await user.click(await screen.findByRole('button', { name: 'Reorder' }))
    const dueHandle = screen.getByRole('button', { name: 'Drag to reorder Due date' })
    dueHandle.focus()
    await user.keyboard('{Alt>}{ArrowUp}{/Alt}')

    const propertyLists = () =>
      Array.from(screen.getByTestId('task-property-list').querySelectorAll('dl')).map((list) =>
        Array.from(list.querySelectorAll('[data-property-id]')).map((row) =>
          row.getAttribute('data-property-id')
        )
      )
    expect(propertyLists()).toEqual([
      ['native:due-date', 'native:status'],
      ['board:note', 'board:priority'],
    ])
    expect(visibilityPreferences.orderedFieldIds).toEqual([
      'native:due-date',
      'board:note',
      'native:status',
      'board:priority',
    ])

    view.unmount()
    renderList()
    expect(propertyLists()).toEqual([
      ['native:due-date', 'native:status'],
      ['board:note', 'board:priority'],
    ])
    await user.click(screen.getByText('2 more properties'))
    expect(screen.getByText('Hidden note')).toBeVisible()
    expect(screen.getByText('Hidden priority')).toBeVisible()
  })

  it('shows every readable field and an empty relation without a target', async () => {
    const user = userEvent.setup()
    vi.mocked(useBoardEntitySchema).mockReturnValue({
      state: {
        status: 'read',
        read: loadedSchema([
          {
            fields: [
              entityField(FIELD_ID, 'Note', 'text'),
              entityField(SECRET_FIELD_ID, 'Private note', 'text', { readable: false }),
              entityField(RELATION_FIELD_ID, 'Linked project', 'relation', { writable: true }),
              entityField(MEMBERSHIP_FIELD_ID, 'QA estimate', 'number', {
                scope: 'board_membership',
              }),
            ],
          },
        ]),
      },
      reload: vi.fn(),
    })
    const objectRead = valuesRead('object', [
      { fieldId: FIELD_ID, type: 'text', value: { text: 'Canonical value' } },
    ])
    if (objectRead.read_state !== 'loaded') throw new Error('expected a loaded fixture')
    vi.mocked(readBoardObjectValues).mockResolvedValue({
      ...objectRead,
      data: {
        ...objectRead.data,
        board_id: FIXTURE_BOARD_ID,
        board_membership_id: MEMBERSHIP,
        relation_targets: [{ field_id: RELATION_FIELD_ID, targets: [] }],
      },
    })
    vi.mocked(searchBoardRelationTargets).mockResolvedValue([
      {
        object_ref_id: '99999999-9999-4999-8999-999999999999',
        entity_type_key: 'task',
        object_type: 'task',
        object_id: '88888888-8888-4888-8888-888888888888',
        label: 'QA linked task',
      },
    ])
    vi.mocked(setBoardRelationTargets).mockResolvedValue(valuesRead('object', []) as never)
    vi.mocked(readBoardMembershipValues).mockResolvedValue(
      valuesRead('board_membership', [
        { fieldId: MEMBERSHIP_FIELD_ID, type: 'number', value: { number: 42 } },
      ])
    )
    render(
      <NextIntlClientProvider locale="en" messages={messages} timeZone="UTC">
        <TaskBoardProperties taskId={TASK_ID} boardId={FIXTURE_BOARD_ID} />
      </NextIntlClientProvider>
    )
    const label = await screen.findByText('QA estimate')
    expect(label.closest('div')).toHaveTextContent('42')
    const relationValue = screen.getByRole('button', { name: 'Search targets for Linked project' })
    expect(within(relationValue).getByText('Empty')).toHaveAttribute('data-property-empty')
    expect(readBoardObjectValues).toHaveBeenCalledWith(OBJECT_REF, {
      boardId: FIXTURE_BOARD_ID,
      signal: expect.any(AbortSignal),
    })
    expect(screen.queryByText('Private note')).not.toBeInTheDocument()
    expect(screen.getByText('Linked project').closest('[data-property-id]')).toHaveTextContent(
      'Empty'
    )
    expect(screen.queryByText('Unavailable')).not.toBeInTheDocument()

    const relationRow = screen
      .getByText('Linked project')
      .closest<HTMLElement>('[data-property-id]')!
    await user.click(
      within(relationRow).getByRole('button', { name: 'Search targets for Linked project' })
    )
    const search = screen.getByRole('textbox', {
      name: 'Search targets for Linked project',
    })
    await user.type(search, 'QA')
    await user.click(screen.getByRole('button', { name: 'Search' }))
    await user.click(await screen.findByRole('button', { name: 'QA linked task' }))
    expect(searchBoardRelationTargets).toHaveBeenCalledWith(
      FIXTURE_BOARD_ID,
      TASK_ID,
      RELATION_FIELD_ID,
      'QA',
      { sourceKind: 'task' }
    )
    expect(setBoardRelationTargets).toHaveBeenCalledWith(
      FIXTURE_BOARD_ID,
      TASK_ID,
      RELATION_FIELD_ID,
      {
        target_object_ref_ids: ['99999999-9999-4999-8999-999999999999'],
        expected_target_object_ref_ids: [],
      },
      { idempotencyKey: expect.any(String), sourceKind: 'task' }
    )
  })

  it('duplicates a supported Task property from its label action through canonical create', async () => {
    const user = userEvent.setup()
    const source = entityField(FIELD_ID, 'Note', 'text', {
      description: 'Reusable task note',
      is_required: true,
      default_value: { text: 'Template' },
      validation_json: { max_length: 120 },
      config_json: { format: 'plain' },
    })
    const reload = vi.fn()
    vi.mocked(useBoardEntitySchema).mockReturnValue({
      state: { status: 'read', read: loadedSchema([{ fields: [source] }]) },
      reload,
    })
    vi.mocked(createBoardField).mockImplementation(
      async (_boardId, input) =>
        ({
          fields: [
            entityField('66666666-6666-4666-8666-666666666666', input.name, input.field_type, {
              key: input.key,
              scope: input.scope,
              writable: true,
            }),
          ],
        }) as never
    )
    render(
      <NextIntlClientProvider locale="en" messages={messages} timeZone="UTC">
        <TaskBoardProperties
          taskId={TASK_ID}
          boardId={FIXTURE_BOARD_ID}
          labelActionLabels={propertyActionLabels}
        />
      </NextIntlClientProvider>
    )

    await user.click(await screen.findByRole('button', { name: 'Note' }))
    await user.click(await screen.findByRole('button', { name: 'Duplicate' }))
    const name = await screen.findByRole('textbox', { name: 'Property name' })
    expect(name).toHaveValue('Note copy')
    expect(name).toHaveFocus()
    expect(createBoardField).not.toHaveBeenCalled()

    await user.click(screen.getByRole('button', { name: 'Create property' }))
    await waitFor(() => expect(createBoardField).toHaveBeenCalledOnce())
    expect(createBoardField).toHaveBeenCalledWith(
      FIXTURE_BOARD_ID,
      expect.objectContaining({
        entity_type_id: TASK_TYPE_ID,
        key: expect.stringMatching(/^note_copy_[a-f0-9]{8}$/),
        name: 'Note copy',
        field_type: 'text',
        scope: 'object',
        description: 'Reusable task note',
        is_required: true,
        is_unique: false,
        default_value: { text: 'Template' },
        validation_json: { max_length: 120 },
        config_json: { format: 'plain' },
      }),
      expect.any(String)
    )
    expect(archiveBoardField).not.toHaveBeenCalled()
    expect(reload).toHaveBeenCalledOnce()
  })

  it('archives a non-chooser datetime property without offering duplicate', async () => {
    const user = userEvent.setup()
    const source = entityField(FIELD_ID, 'Due date and time', 'datetime')
    vi.mocked(useBoardEntitySchema).mockReturnValue({
      state: { status: 'read', read: loadedSchema([{ fields: [source] }]) },
      reload: vi.fn(),
    })
    vi.mocked(archiveBoardField).mockResolvedValue({ fields: [source] } as never)
    render(
      <NextIntlClientProvider locale="en" messages={messages} timeZone="UTC">
        <TaskBoardProperties
          taskId={TASK_ID}
          boardId={FIXTURE_BOARD_ID}
          labelActionLabels={propertyActionLabels}
        />
      </NextIntlClientProvider>
    )

    await user.click(await screen.findByRole('button', { name: 'Due date and time' }))
    expect(screen.queryByRole('button', { name: 'Duplicate' })).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Delete' })).toBeInTheDocument()
    await user.click(await screen.findByRole('button', { name: 'Delete' }))
    const confirmation = await screen.findByRole('alertdialog', {
      name: 'Archive this field?',
    })
    expect(within(confirmation).getByText('Field: Due date and time')).toBeInTheDocument()
    expect(archiveBoardField).not.toHaveBeenCalled()

    await user.click(within(confirmation).getByRole('button', { name: 'Archive field' }))
    await waitFor(() =>
      expect(archiveBoardField).toHaveBeenCalledWith(FIXTURE_BOARD_ID, FIELD_ID, expect.any(String))
    )
  })

  it('shows authorized relation targets with labels and a localized unnamed-contact fallback', async () => {
    const user = userEvent.setup()
    const targetTaskId = '55555555-5555-4555-8555-555555555555'
    const targetContactId = '66666666-6666-4666-8666-666666666666'
    const objectRead = valuesRead('object', [
      { fieldId: FIELD_ID, type: 'text', value: { text: 'Canonical value' } },
    ])
    if (objectRead.read_state !== 'loaded') throw new Error('expected a loaded fixture')
    vi.mocked(readBoardObjectValues).mockResolvedValue({
      ...objectRead,
      item_count: objectRead.item_count + 2,
      data: {
        ...objectRead.data,
        board_id: FIXTURE_BOARD_ID,
        board_membership_id: MEMBERSHIP,
        relation_targets: [
          {
            field_id: RELATION_FIELD_ID,
            targets: [
              {
                object_ref_id: '77777777-7777-4777-8777-777777777777',
                object_type: 'task',
                object_id: targetTaskId,
                label: 'QA linked task',
              },
              {
                object_ref_id: '88888888-8888-4888-8888-888888888888',
                object_type: 'contact',
                object_id: targetContactId,
                label: null,
              },
            ],
          },
        ],
      },
    })
    vi.mocked(useBoardEntitySchema).mockReturnValue({
      state: {
        status: 'read',
        read: loadedSchema([
          {
            fields: [
              entityField(FIELD_ID, 'Note', 'text'),
              entityField(RELATION_FIELD_ID, 'Linked project', 'relation', { writable: true }),
            ],
          },
        ]),
      },
      reload: vi.fn(),
    })
    render(
      <NextIntlClientProvider locale="en" messages={messages} timeZone="UTC">
        <TaskBoardProperties taskId={TASK_ID} boardId={FIXTURE_BOARD_ID} />
      </NextIntlClientProvider>
    )
    const relationLabel = await screen.findByText('Linked project')
    const row = relationLabel.closest('div')!
    expect(within(row).getByText('QA linked task')).toBeInTheDocument()
    expect(within(row).getByText('Contact')).toBeInTheDocument()
    expect(screen.queryByText(targetContactId)).not.toBeInTheDocument()
    expect(
      within(row).queryByRole('button', { name: /Edit Linked project/ })
    ).not.toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Search targets for Linked project' }))
    await user.click(screen.getAllByRole('button', { name: 'Unlink' })[0]!)
    expect(setBoardRelationTargets).toHaveBeenCalledWith(
      FIXTURE_BOARD_ID,
      TASK_ID,
      RELATION_FIELD_ID,
      {
        target_object_ref_ids: ['88888888-8888-4888-8888-888888888888'],
        expected_target_object_ref_ids: [
          '77777777-7777-4777-8777-777777777777',
          '88888888-8888-4888-8888-888888888888',
        ],
      },
      { idempotencyKey: expect.any(String), sourceKind: 'task' }
    )
  })

  it.each([
    { initial: 'stored', currentUserId: '77777777-7777-4777-8777-777777777777' },
    { initial: 'empty', currentUserId: null },
  ])(
    'opens the $initial User picker and writes a roster identity with the exact query token',
    async ({ currentUserId }) => {
      const user = userEvent.setup()
      const token = currentUserId
        ? { value_id: '66666666-6666-4666-8666-666666666666', value_revision: '3' }
        : null
      const selectedUserId = '88888888-8888-4888-8888-888888888888'
      vi.mocked(useTaskAssigneeOptions).mockReturnValue({
        data: [
          ...(currentUserId
            ? [{ kind: 'user', id: currentUserId, label: 'Ada Lovelace', avatarUrl: null }]
            : []),
          { kind: 'user', id: selectedUserId, label: 'Grace Hopper', avatarUrl: null },
          {
            kind: 'agent',
            id: '99999999-9999-4999-8999-999999999999',
            label: 'Support agent',
            avatarUrl: null,
          },
        ],
        isLoading: false,
        isError: false,
      } as never)
      vi.mocked(useBoardEntitySchema).mockReturnValue({
        state: {
          status: 'read',
          read: loadedSchema([
            { fields: [entityField(USER_FIELD_ID, 'Owner', 'user', { writable: true })] },
          ]),
        },
        reload: vi.fn(),
      })
      vi.mocked(readBoardObjectValues).mockResolvedValue(
        valuesRead(
          'object',
          currentUserId
            ? [{ fieldId: USER_FIELD_ID, type: 'user', value: { text: currentUserId } }]
            : []
        )
      )
      vi.mocked(runBoardQuery).mockResolvedValue(
        loadedRead({
          storage_present: true,
          mode: 'read_only',
          entity_type_key: 'task',
          board_id: FIXTURE_BOARD_ID,
          has_more: false,
          next_cursor: null,
          page_size: 1,
          row_mode: 'projected',
          fields: [
            {
              field: { scope: 'object', field_id: USER_FIELD_ID },
              field_key: 'owner',
              field_type: 'user',
              name: 'Owner',
              writable: true,
            },
          ],
          rows: [
            {
              object_ref_id: OBJECT_REF,
              record_id: TASK_ID,
              board_membership_id: MEMBERSHIP,
              cells: { [USER_FIELD_ID]: currentUserId ? { text: currentUserId } : null },
              cell_tokens: { [USER_FIELD_ID]: token },
            },
          ],
        })
      )
      vi.mocked(writeBoardCell).mockResolvedValueOnce({
        board_id: FIXTURE_BOARD_ID,
        board_membership_id: MEMBERSHIP,
        object_ref_id: OBJECT_REF,
        field: { scope: 'object', field_id: USER_FIELD_ID },
        field_key: 'owner',
        field_type: 'user',
        outcome: 'set',
        cell: {
          token: { value_id: '66666666-6666-4666-8666-666666666666', value_revision: '4' },
          value: { text: selectedUserId },
          option_keys: [],
          updated_at: null,
        },
        token: { value_id: '66666666-6666-4666-8666-666666666666', value_revision: '4' },
      })
      function TaskWithEditorOpen() {
        const [, setEditorOpen] = useState(false)
        return (
          <TaskBoardProperties
            taskId={TASK_ID}
            boardId={FIXTURE_BOARD_ID}
            onEditorOpen={setEditorOpen}
          />
        )
      }
      render(
        <NextIntlClientProvider locale="en" messages={messages} timeZone="UTC">
          <TaskWithEditorOpen />
        </NextIntlClientProvider>
      )

      expect(await screen.findByText(currentUserId ? 'Ada Lovelace' : 'Empty')).toBeInTheDocument()
      await user.click(screen.getByRole('button', { name: 'User for Owner' }))
      const picker = await screen.findByRole('combobox', { name: 'User for Owner' })
      expect(picker).toBeInTheDocument()
      await user.click(picker)
      expect(screen.queryByRole('option', { name: 'Support agent' })).not.toBeInTheDocument()
      await user.click(await screen.findByRole('option', { name: 'Grace Hopper' }))
      await waitFor(() =>
        expect(writeBoardCell).toHaveBeenCalledWith(FIXTURE_BOARD_ID, MEMBERSHIP, {
          field: { scope: 'object', field_id: USER_FIELD_ID },
          expected: token,
          value: { text: selectedUserId },
        })
      )
      expect(await screen.findByText('Grace Hopper')).toBeInTheDocument()
    }
  )

  it('clears a loaded User with the exact token and shows Empty instead of the stale read', async () => {
    const user = userEvent.setup()
    const token = { value_id: '66666666-6666-4666-8666-666666666666', value_revision: '3' }
    const currentUserId = '77777777-7777-4777-8777-777777777777'
    vi.mocked(useTaskAssigneeOptions).mockReturnValue({
      data: [{ kind: 'user', id: currentUserId, label: 'Ada Lovelace', avatarUrl: null }],
      isLoading: false,
      isError: false,
    } as never)
    vi.mocked(useBoardEntitySchema).mockReturnValue({
      state: {
        status: 'read',
        read: loadedSchema([
          { fields: [entityField(USER_FIELD_ID, 'Owner', 'user', { writable: true })] },
        ]),
      },
      reload: vi.fn(),
    })
    vi.mocked(readBoardObjectValues).mockResolvedValue(
      valuesRead('object', [
        { fieldId: USER_FIELD_ID, type: 'user', value: { text: currentUserId } },
      ])
    )
    vi.mocked(runBoardQuery).mockResolvedValue(
      loadedRead({
        storage_present: true,
        mode: 'read_only',
        entity_type_key: 'task',
        board_id: FIXTURE_BOARD_ID,
        has_more: false,
        next_cursor: null,
        page_size: 1,
        row_mode: 'projected',
        fields: [
          {
            field: { scope: 'object', field_id: USER_FIELD_ID },
            field_key: 'owner',
            field_type: 'user',
            name: 'Owner',
            writable: true,
          },
        ],
        rows: [
          {
            object_ref_id: OBJECT_REF,
            record_id: TASK_ID,
            board_membership_id: MEMBERSHIP,
            cells: { [USER_FIELD_ID]: { text: currentUserId } },
            cell_tokens: { [USER_FIELD_ID]: token },
          },
        ],
      })
    )
    vi.mocked(writeBoardCell).mockResolvedValue({
      board_id: FIXTURE_BOARD_ID,
      board_membership_id: MEMBERSHIP,
      object_ref_id: OBJECT_REF,
      field: { scope: 'object', field_id: USER_FIELD_ID },
      field_key: 'owner',
      field_type: 'user',
      outcome: 'cleared',
      cell: null,
      token: null,
    })
    render(
      <NextIntlClientProvider locale="en" messages={messages} timeZone="UTC">
        <TaskBoardProperties taskId={TASK_ID} boardId={FIXTURE_BOARD_ID} />
      </NextIntlClientProvider>
    )

    expect(await screen.findByText('Ada Lovelace')).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'User for Owner' }))
    await user.click(await screen.findByRole('button', { name: 'Clear user' }))
    await waitFor(() =>
      expect(writeBoardCell).toHaveBeenCalledWith(FIXTURE_BOARD_ID, MEMBERSHIP, {
        field: { scope: 'object', field_id: USER_FIELD_ID },
        expected: token,
        value: null,
      })
    )
    const clearedUserValue = await screen.findByRole('button', { name: 'User for Owner' })
    expect(within(clearedUserValue).getByText('Empty')).toHaveAttribute('data-property-empty')
    expect(within(clearedUserValue).queryByText('Ada Lovelace')).not.toBeInTheDocument()
    expect(within(clearedUserValue).queryByText(currentUserId)).not.toBeInTheDocument()
  })

  it('clears a populated Board membership User after the authoritative read with its exact token', async () => {
    const user = userEvent.setup()
    const currentUserId = '77777777-7777-4777-8777-777777777777'
    const token = { value_id: '66666666-6666-4666-8666-666666666666', value_revision: '3' }
    vi.mocked(useTaskAssigneeOptions).mockReturnValue({
      data: [{ kind: 'user', id: currentUserId, label: 'Ada Lovelace', avatarUrl: null }],
      isLoading: false,
      isError: false,
    } as never)
    vi.mocked(useBoardEntitySchema).mockReturnValue({
      state: {
        status: 'read',
        read: loadedSchema([
          {
            fields: [
              entityField(USER_FIELD_ID, 'User', 'user', {
                scope: 'board_membership',
                writable: true,
              }),
            ],
          },
        ]),
      },
      reload: vi.fn(),
    })
    vi.mocked(readBoardMembershipValues).mockResolvedValue(
      valuesRead('board_membership', [
        { fieldId: USER_FIELD_ID, type: 'user', value: { text: currentUserId } },
      ])
    )
    vi.mocked(runBoardQuery).mockResolvedValue(
      loadedRead({
        storage_present: true,
        mode: 'read_only',
        entity_type_key: 'task',
        board_id: FIXTURE_BOARD_ID,
        has_more: false,
        next_cursor: null,
        page_size: 1,
        row_mode: 'projected',
        fields: [
          {
            field: { scope: 'board_membership', field_id: USER_FIELD_ID },
            field_key: 'user',
            field_type: 'user',
            name: 'User',
            writable: true,
          },
        ],
        rows: [
          {
            object_ref_id: OBJECT_REF,
            record_id: TASK_ID,
            board_membership_id: MEMBERSHIP,
            cells: { [USER_FIELD_ID]: { text: currentUserId } },
            cell_tokens: { [USER_FIELD_ID]: token },
          },
        ],
      })
    )
    vi.mocked(writeBoardCell).mockResolvedValue({
      board_id: FIXTURE_BOARD_ID,
      board_membership_id: MEMBERSHIP,
      object_ref_id: OBJECT_REF,
      field: { scope: 'board_membership', field_id: USER_FIELD_ID },
      field_key: 'user',
      field_type: 'user',
      outcome: 'cleared',
      cell: null,
      token: null,
    })
    render(
      <NextIntlClientProvider locale="en" messages={messages} timeZone="UTC">
        <TaskBoardProperties taskId={TASK_ID} boardId={FIXTURE_BOARD_ID} />
      </NextIntlClientProvider>
    )

    await screen.findByText('Ada Lovelace')
    expect(runBoardQuery).toHaveBeenCalledWith(
      FIXTURE_BOARD_ID,
      expect.objectContaining({
        query: expect.objectContaining({
          projection: expect.objectContaining({
            fields: [{ scope: 'board_membership', field_id: USER_FIELD_ID }],
          }),
        }),
      })
    )
    await user.click(screen.getByRole('button', { name: 'User for User' }))
    await user.click(await screen.findByRole('button', { name: 'Clear user' }))
    await waitFor(() =>
      expect(writeBoardCell).toHaveBeenCalledWith(FIXTURE_BOARD_ID, MEMBERSHIP, {
        field: { scope: 'board_membership', field_id: USER_FIELD_ID },
        expected: token,
        value: null,
      })
    )
    const cleared = await screen.findByRole('button', { name: 'User for User' })
    expect(within(cleared).getByText('Empty')).toHaveAttribute('data-property-empty')
  })

  it('uses the German singular for one collapsed property', async () => {
    const user = userEvent.setup()
    const germanTasks = (await import('../../../messages/de/tasks.json')).default
    const germanBoards = (await import('../../../messages/de/boards.json')).default
    const labelActionLabels: PropertyActionLabels = {
      rename: 'Umbenennen',
      edit: 'Eigenschaft bearbeiten',
      visibility: 'Sichtbarkeit',
      duplicate: 'Duplizieren',
      delete: 'Löschen',
      reorder: 'Reihenfolge anpassen',
      close: 'Schließen',
      grabber: 'Zum Neuanordnen ziehen',
    }
    render(
      <NextIntlClientProvider
        locale="de"
        messages={{ boards: germanBoards, tasks: germanTasks }}
        timeZone="Europe/Vienna"
      >
        <TaskBoardProperties
          taskId={TASK_ID}
          boardId={FIXTURE_BOARD_ID}
          labelActionLabels={labelActionLabels}
        />
      </NextIntlClientProvider>
    )
    await screen.findByText('Canonical value')
    await user.click(screen.getByRole('button', { name: 'Note' }))
    await user.click(await screen.findByRole('button', { name: 'Sichtbarkeit' }))
    expect(screen.getByText('Eine weitere Eigenschaft')).toBeInTheDocument()
  })

  it('shows a concise no-value state without technical empty-read disclosure', async () => {
    vi.mocked(readBoardObjectValues).mockResolvedValue(valuesRead('object', []))
    render(
      <NextIntlClientProvider locale="en" messages={messages} timeZone="UTC">
        <TaskBoardProperties taskId={TASK_ID} boardId={FIXTURE_BOARD_ID} />
      </NextIntlClientProvider>
    )
    await screen.findByText('Empty')
    expect(screen.queryByText(/Board object field data is empty/i)).not.toBeInTheDocument()
  })

  it('does not print technical disclosure when the value subject is unavailable', async () => {
    vi.mocked(readBoardObjectValues).mockResolvedValue(
      valuesRead('object', [], { subject_present: false, unavailable_reason: 'subject_not_found' })
    )
    render(
      <NextIntlClientProvider locale="en" messages={messages} timeZone="UTC">
        <TaskBoardProperties taskId={TASK_ID} boardId={FIXTURE_BOARD_ID} />
      </NextIntlClientProvider>
    )
    await screen.findAllByText('Unavailable')
    expect(screen.queryByText(/Board object field data is empty/i)).not.toBeInTheDocument()
  })

  it('projects readable computed Task fields and renders canonical states as readonly values', async () => {
    const computedFields = [
      entityField(FORMULA_FIELD_ID, 'Formula', 'formula'),
      entityField(ROLLUP_FIELD_ID, 'Rollup', 'rollup'),
      entityField(EMPTY_COMPUTED_FIELD_ID, 'Empty computed', 'formula'),
      entityField(UNAVAILABLE_COMPUTED_FIELD_ID, 'Unavailable computed', 'rollup'),
    ]
    vi.mocked(useBoardEntitySchema).mockReturnValue({
      state: { status: 'read', read: loadedSchema([{ fields: computedFields }]) },
      reload: vi.fn(),
    })
    vi.mocked(readBoardObjectValues).mockResolvedValue(valuesRead('object', []))
    vi.mocked(runBoardQuery).mockReset()
    vi.mocked(writeBoardCell).mockReset()
    vi.mocked(runBoardQuery).mockResolvedValue(
      loadedRead({
        storage_present: true,
        mode: 'read_only',
        entity_type_key: 'task',
        board_id: FIXTURE_BOARD_ID,
        has_more: false,
        next_cursor: null,
        page_size: 1,
        row_mode: 'projected',
        fields: [
          {
            field: { scope: 'object', field_id: FORMULA_FIELD_ID },
            field_key: 'formula',
            field_type: 'formula',
            name: 'Formula',
            writable: false,
          },
          {
            field: { scope: 'object', field_id: ROLLUP_FIELD_ID },
            field_key: 'rollup',
            field_type: 'rollup',
            name: 'Rollup',
            writable: false,
          },
          {
            field: { scope: 'object', field_id: EMPTY_COMPUTED_FIELD_ID },
            field_key: 'empty_computed',
            field_type: 'formula',
            name: 'Empty computed',
            writable: false,
          },
          {
            field: { scope: 'object', field_id: UNAVAILABLE_COMPUTED_FIELD_ID },
            field_key: 'unavailable_computed',
            field_type: 'rollup',
            name: 'Unavailable computed',
            writable: false,
          },
        ],
        rows: [
          {
            object_ref_id: OBJECT_REF,
            record_id: TASK_ID,
            board_membership_id: MEMBERSHIP,
            cells: {
              [FORMULA_FIELD_ID]: {
                state: 'available',
                type: { kind: 'text' },
                value: 'Computed formula value',
              },
              [ROLLUP_FIELD_ID]: {
                state: 'available',
                type: { kind: 'scalar' },
                value: '0',
              },
              [EMPTY_COMPUTED_FIELD_ID]: {
                state: 'available',
                type: { kind: 'text' },
                value: null,
              },
              [UNAVAILABLE_COMPUTED_FIELD_ID]: {
                state: 'unavailable',
                reason: 'rollup_incomplete',
              },
            },
          },
        ],
      })
    )

    render(
      <NextIntlClientProvider locale="en" messages={messages} timeZone="UTC">
        <TaskBoardProperties taskId={TASK_ID} boardId={FIXTURE_BOARD_ID} />
      </NextIntlClientProvider>
    )

    expect(await screen.findByText('Computed formula value')).toBeInTheDocument()
    expect(screen.getByText('0', { exact: true })).toBeInTheDocument()
    expect(screen.getByText('—', { exact: true })).toBeInTheDocument()
    expect(screen.getByText('Unavailable', { exact: true })).toBeInTheDocument()
    expect(vi.mocked(runBoardQuery).mock.calls[0]?.[1].query.projection?.fields).toEqual(
      computedFields.map((field) => ({ scope: field.scope, field_id: field.id }))
    )
    for (const field of computedFields) {
      const row = document.querySelector<HTMLElement>(`[data-property-id="${field.id}"]`)
      expect(row?.querySelector('dd button, dd input, dd [role="combobox"]')).toBeNull()
    }
    expect(writeBoardCell).not.toHaveBeenCalled()
  })

  it('edits the exact Task field against the canonical query token and membership', async () => {
    const user = userEvent.setup()
    const token = { value_id: '99999999-9999-4999-8999-999999999999', value_revision: '4' }
    vi.mocked(useBoardEntitySchema).mockReturnValue({
      state: {
        status: 'read',
        read: loadedSchema([
          { fields: [entityField(FIELD_ID, 'Note', 'text', { writable: true })] },
        ]),
      },
      reload: vi.fn(),
    })
    vi.mocked(runBoardQuery).mockResolvedValue(
      loadedRead({
        storage_present: true,
        mode: 'read_only',
        entity_type_key: 'task',
        board_id: FIXTURE_BOARD_ID,
        has_more: false,
        next_cursor: null,
        page_size: 1,
        row_mode: 'projected',
        fields: [
          {
            field: { scope: 'object', field_id: FIELD_ID },
            field_key: 'note',
            field_type: 'text',
            name: 'Note',
            writable: true,
          },
        ],
        rows: [
          {
            object_ref_id: OBJECT_REF,
            record_id: TASK_ID,
            board_membership_id: MEMBERSHIP,
            cells: { [FIELD_ID]: { text: 'Snapshot value' } },
            cell_tokens: { [FIELD_ID]: token },
          },
        ],
      })
    )
    vi.mocked(writeBoardCell).mockResolvedValue({
      board_id: FIXTURE_BOARD_ID,
      board_membership_id: MEMBERSHIP,
      object_ref_id: OBJECT_REF,
      field: { scope: 'object', field_id: FIELD_ID },
      field_key: 'note',
      field_type: 'text',
      outcome: 'set',
      cell: {
        token: { ...token, value_revision: '5' },
        value: { text: 'Edited value' },
        option_keys: [],
        updated_at: null,
      },
      token: { ...token, value_revision: '5' },
    })
    render(
      <NextIntlClientProvider locale="en" messages={messages} timeZone="UTC">
        <TaskBoardProperties taskId={TASK_ID} boardId={FIXTURE_BOARD_ID} />
      </NextIntlClientProvider>
    )

    await screen.findByText('Snapshot value')
    expect(vi.mocked(runBoardQuery).mock.calls[0]?.[1].query.scope).toEqual({
      entity_type_key: 'task',
      board_id: FIXTURE_BOARD_ID,
      object_ref_id: OBJECT_REF,
    })
    await user.click(screen.getByRole('button', { name: /Edit Note/ }))
    const input = screen.getByRole('textbox', { name: 'Note' })
    await user.clear(input)
    await user.type(input, 'Edited value{Enter}')
    await waitFor(() =>
      expect(writeBoardCell).toHaveBeenCalledWith(FIXTURE_BOARD_ID, MEMBERSHIP, {
        field: { scope: 'object', field_id: FIELD_ID },
        expected: token,
        value: { text: 'Edited value' },
      })
    )
    await screen.findByText('Edited value')
  })

  it('moves a field into collapsed More and pins it back from that list', async () => {
    const user = userEvent.setup()
    const labelActionLabels: PropertyActionLabels = {
      rename: 'Rename',
      edit: 'Edit',
      visibility: 'Visibility',
      duplicate: 'Duplicate',
      delete: 'Delete',
      reorder: 'Reorder',
      close: 'Close',
      grabber: 'Drag to reorder',
    }
    render(
      <NextIntlClientProvider locale="en" messages={messages} timeZone="UTC">
        <TaskBoardProperties
          taskId={TASK_ID}
          boardId={FIXTURE_BOARD_ID}
          labelActionLabels={labelActionLabels}
        />
      </NextIntlClientProvider>
    )

    await screen.findByText('Canonical value')
    await user.click(screen.getByRole('button', { name: 'Note' }))
    await user.click(await screen.findByRole('button', { name: 'Visibility' }))

    const trigger = screen.getByText('1 more property').closest('button')!
    expect(trigger).toHaveAttribute('aria-expanded', 'false')
    const more = document.getElementById(trigger.getAttribute('aria-controls')!)
    expect(more).not.toBeNull()
    expect(within(more!).getByText('Canonical value')).toBeInTheDocument()

    await user.click(screen.getByText('1 more property'))
    await user.click(within(more!).getByRole('button', { name: 'Note' }))
    await user.click(await screen.findByRole('button', { name: 'Visibility' }))
    await waitFor(() => expect(screen.queryByText('1 more property')).not.toBeInTheDocument())
    expect(screen.getByRole('button', { name: 'Note' })).toBeInTheDocument()
  })

  it('opens the new supported property value editor after the schema and values refresh', async () => {
    const user = userEvent.setup()
    const newFieldId = '55555555-5555-4555-8555-555555555555'
    visibilityPreferences.hiddenFieldIds = [FIELD_ID]
    let newField: ReturnType<typeof entityField> | null = null
    let currentSchema = loadedSchema([{ fields: [] }])
    let view: ReturnType<typeof render> | null = null
    const renderProperties = () => (
      <NextIntlClientProvider locale="en" messages={messages} timeZone="UTC">
        <TaskBoardProperties taskId={TASK_ID} boardId={FIXTURE_BOARD_ID} />
      </NextIntlClientProvider>
    )
    const reload = vi.fn(() => {
      vi.mocked(useBoardEntitySchema).mockReturnValue({
        state: { status: 'read', read: currentSchema },
        reload,
      })
      view?.rerender(renderProperties())
    })
    vi.mocked(useBoardEntitySchema).mockReturnValue({
      state: { status: 'read', read: currentSchema },
      reload,
    })
    vi.mocked(createBoardField).mockImplementation(async (_boardId, input) => {
      newField = entityField(newFieldId, input.name, input.field_type, {
        key: input.key,
        scope: input.scope,
        writable: true,
      })
      currentSchema = loadedSchema([
        { type: entityType({ schema_version: 2 }), fields: [newField] },
      ])
      return { fields: [newField] } as never
    })
    vi.mocked(readBoardMembershipValues).mockImplementation(async () =>
      valuesRead(
        'board_membership',
        newField ? [{ fieldId: newField.id, type: 'text', value: { text: '' } }] : []
      )
    )
    vi.mocked(runBoardQuery).mockImplementation(async () => {
      if (!newField) throw new Error('A property query should follow field creation.')
      return loadedRead({
        storage_present: true,
        mode: 'read_only',
        entity_type_key: 'task',
        board_id: FIXTURE_BOARD_ID,
        has_more: false,
        next_cursor: null,
        page_size: 1,
        row_mode: 'projected',
        fields: [
          {
            field: { scope: 'board_membership', field_id: newField.id },
            field_key: newField.key,
            field_type: 'text',
            name: newField.name,
            writable: true,
          },
        ],
        rows: [
          {
            object_ref_id: OBJECT_REF,
            record_id: TASK_ID,
            board_membership_id: MEMBERSHIP,
            cells: { [newField.id]: null },
            cell_tokens: {
              [newField.id]: {
                value_id: '99999999-9999-4999-8999-999999999999',
                value_revision: '1',
              },
            },
          },
        ],
      })
    })
    view = render(renderProperties())

    await user.click(await screen.findByRole('button', { name: '+ Add property' }))
    await user.click(screen.getByRole('button', { name: 'Text' }))
    await user.type(screen.getByRole('textbox', { name: 'Property name' }), 'Estimate')
    await user.keyboard('{Enter}')

    const valueEditor = await screen.findByRole('textbox', { name: 'Estimate' })
    expect(valueEditor).toHaveFocus()
    expect(screen.getByText('Estimate').closest('[data-property-id]')).not.toHaveAttribute(
      'data-hidden'
    )
    expect(reload).toHaveBeenCalledOnce()
    expect(readBoardMembershipValues).toHaveBeenCalled()
    expect(runBoardQuery).toHaveBeenCalled()
  })
})
