import { screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  boardEntitySchemaReadLoaded,
  boardEntityValuesReadLoaded,
  type BoardEntityField,
  type BoardFieldScope,
} from '@sara/contracts'
import { readBoardMembershipValues, readBoardObjectValues } from '@/lib/api/board-entity-values'
import {
  getTaskBoardMemberships,
  setExplicitTaskBoardMembership,
  type TaskBoardMembershipsResponse,
} from '@/lib/api/task-board-memberships'
import { getTaskBoards, type TaskBoard } from '@/lib/api/task-boards'
import { createBoardField } from '@/lib/api/board-fields'

import { TaskDetail } from '../TaskDetail'
import type { TaskDetailProps } from '../contract'
import { forbidDrawerNetwork } from './drawer-reads'
import { createTestQueryClient, detailView, renderWithTaskMessages } from './render'

vi.mock('@/lib/api/tasks', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/api/tasks')>()),
  ...(await import('./drawer-reads')).taskTransportDoubles(),
}))
vi.mock('@/lib/api/task-boards', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/api/task-boards')>()),
  ...(await import('./drawer-reads')).taskBoardsTransportDoubles(),
}))
vi.mock('@/lib/api/task-board-memberships', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/api/task-board-memberships')>()),
  ...(await import('./drawer-reads')).taskBoardMembershipTransportDoubles(),
}))
const schemaRead = vi.hoisted(() => vi.fn())
vi.mock('@/features/boards/useBoardEntitySchema', () => ({ useBoardEntitySchema: schemaRead }))
vi.mock('@/lib/api/board-entity-values', () => ({
  readBoardObjectValues: vi.fn(),
  readBoardMembershipValues: vi.fn(),
}))
vi.mock('@/lib/api/board-query', () => ({ runBoardQuery: vi.fn() }))
vi.mock('@/lib/api/board-cell-write', () => ({ writeBoardCell: vi.fn() }))
vi.mock('@/lib/api/board-fields', () => ({
  createBoardField: vi.fn(),
  updateBoardField: vi.fn(),
  archiveBoardField: vi.fn(),
  BoardFieldApiRequestError: class extends Error {},
}))

const preference = vi.hoisted(() => ({
  hidden: [] as string[],
  order: [] as string[],
  setVisible: vi.fn(),
  setOrder: vi.fn(),
}))

// The preference hook owns persistence; this double exercises the drawer's hide/show gestures.
// Real rows, menus, disclosure, memberships, schema mapping and readers remain composed together.
vi.mock('@/features/boards/useBoardPropertyVisibility', async () => {
  const { useState } = await import('react')
  return {
    useBoardPropertyVisibility: (boardId: string | null) => {
      const [hidden, setHidden] = useState<ReadonlySet<string>>(() => new Set(preference.hidden))
      return {
        hidden,
        order: preference.order,
        ready: Boolean(boardId),
        saving: false,
        error: false,
        setOrder: preference.setOrder,
        setVisible: async (fieldId: string, visible: boolean) => {
          preference.setVisible(boardId, fieldId, visible)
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

const FIXTURE_BOARD_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const OBJECT_REF = 'abababab-abab-4bab-8bab-abababababab'
const MEMBERSHIP = 'cdcdcdcd-cdcd-4dcd-8dcd-cdcdcdcdcdcd'
const TASK_ID = 'efefefef-efef-4fef-8fef-efefefefefef'
const TASK_TYPE_ID = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee'
const TEXT_FIELD = '11111111-1111-4111-8111-111111111111'
const RELATION_FIELD = '22222222-2222-4222-8222-222222222222'
const PRIVATE_FIELD = '33333333-3333-4333-8333-333333333333'
const OTHER_BOARD = '44444444-4444-4444-8444-444444444444'
const ADD_BOARD = '55555555-5555-4555-8555-555555555555'

// Contract constructors keep local fixtures inside the redesigned feature boundary.
function field(
  id: string,
  name: string,
  type: 'text' | 'relation',
  readable = true
): BoardEntityField {
  return {
    id,
    entity_type_id: TASK_TYPE_ID,
    board_id: null,
    key: name.toLowerCase().replaceAll(' ', '_'),
    name,
    description: null,
    field_type: type,
    scope: 'object',
    is_system: false,
    native_column: null,
    is_required: false,
    is_unique: false,
    default_value: null,
    validation_json: {},
    config_json: {},
    sort_order: 0,
    introduced_in_schema_version: 1,
    retired_in_schema_version: null,
    archived_at: null,
    readable,
    writable: false,
    options: [],
  }
}

function schemaFixture() {
  return boardEntitySchemaReadLoaded({
    storage_present: true,
    mode: 'read_only',
    board_id: FIXTURE_BOARD_ID,
    entity_types: [
      {
        entity_type: {
          id: TASK_TYPE_ID,
          key: 'task',
          name_singular: 'Task',
          name_plural: 'Tasks',
          description: null,
          icon: null,
          color: null,
          entity_kind: 'system',
          backing_type: 'native_table',
          backing_object_type: 'task',
          backing_table: 'tasks',
          title_field_id: null,
          schema_version: 1,
          status: 'active',
          archived_at: null,
        },
        fields: [
          field(TEXT_FIELD, 'QA Text', 'text'),
          field(RELATION_FIELD, 'QA Relation', 'relation'),
          field(PRIVATE_FIELD, 'Private note', 'text', false),
        ],
        disclosure: {
          entity_type_key: 'task',
          resolved: true,
          adapter_table_present: true,
          retired_field_keys: [],
          unavailable_reason: null,
        },
      },
    ],
  })
}

function emptyValues(scope: BoardFieldScope) {
  return boardEntityValuesReadLoaded({
    storage_present: true,
    mode: 'read_only',
    scope,
    board_id: scope === 'board_membership' ? FIXTURE_BOARD_ID : null,
    object_ref_id: OBJECT_REF,
    board_membership_id: scope === 'board_membership' ? MEMBERSHIP : null,
    values: [],
    disclosure: {
      subject_present: true,
      entity_type_key: 'task',
      field_count: scope === 'object' ? 2 : 0,
      value_count: 0,
      fields_without_value_keys: scope === 'object' ? ['qa_text', 'qa_relation'] : [],
      unavailable_reason: null,
    },
  })
}

function board(id: string, name: string): TaskBoard {
  return {
    id,
    tenant_id: 'tenant-1',
    name,
    description: null,
    owner_type: 'none',
    initiative_id: null,
    initiative_name: null,
    goal_id: null,
    goal_title: null,
    hat_id: null,
    task_count: 0,
    archived_at: null,
    created_at: '2026-08-01T09:00:00.000Z',
    updated_at: '2026-08-01T09:00:00.000Z',
  }
}

function memberships(): TaskBoardMembershipsResponse {
  return {
    task_id: TASK_ID,
    primary_board_id: FIXTURE_BOARD_ID,
    memberships: [
      [MEMBERSHIP, FIXTURE_BOARD_ID, 'Delivery', 'legacy_primary'],
      ['additional-membership', OTHER_BOARD, 'Sales', 'explicit'],
    ].map(([id, boardId, name, originKind]) => ({
      id,
      board_id: boardId,
      object_ref_id: OBJECT_REF,
      is_active: true,
      resolved_effect: 'include',
      winning_origin_kind: originKind,
      version: '1',
      board: { id: boardId, name, archived_at: null },
      origins: [],
    })) as TaskBoardMembershipsResponse['memberships'],
  }
}

function detailProps(overrides: Partial<TaskDetailProps> = {}): TaskDetailProps {
  return {
    task: detailView({
      id: TASK_ID,
      title: 'Property list task',
      board: { id: FIXTURE_BOARD_ID, label: 'Delivery' },
    }),
    position: null,
    onClose: vi.fn(),
    onNavigate: vi.fn(),
    onStatusChange: vi.fn(),
    onPriorityChange: vi.fn(),
    onAssigneeChange: vi.fn(),
    onDueDateChange: vi.fn(),
    onBoardChange: vi.fn(),
    onTitleChange: vi.fn(),
    onDescriptionChange: vi.fn(),
    onDuplicate: vi.fn(),
    onDelete: vi.fn(),
    assigneeOptions: [],
    failure: null,
    ...overrides,
  }
}

function renderDetail(props = detailProps(), locale: 'en' | 'de' = 'en') {
  return renderWithTaskMessages(<TaskDetail {...props} />, {
    locale,
    queryClient: createTestQueryClient(),
  })
}

function row(list: HTMLElement, propertyId: string): HTMLElement {
  const element = list.querySelector<HTMLElement>(`[data-property-id="${propertyId}"]`)
  expect(element, `Property ${propertyId} belongs to the single list`).not.toBeNull()
  return element!
}

function labelButton(list: HTMLElement, propertyId: string, name: string): HTMLButtonElement {
  const button = row(list, propertyId).querySelector<HTMLButtonElement>('dt button')
  expect(button).toHaveAccessibleName(name)
  return button!
}

/** The one fold of hidden properties: its content stays in the document while it is closed. */
const FOLD = '[data-keep-mounted]'

function foldTriggers(list: HTMLElement): HTMLElement[] {
  return within(list).queryAllByRole('button', { name: /more propert/ })
}

function mediaMatches(mobile = false) {
  vi.stubGlobal(
    'matchMedia',
    vi.fn((query: string) => ({
      matches: mobile && query === '(width < 768px)',
      media: query,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    }))
  )
}

beforeAll(() => {
  HTMLElement.prototype.scrollIntoView = vi.fn()
  vi.stubGlobal(
    'ResizeObserver',
    class {
      disconnect() {}
      observe() {}
      unobserve() {}
    }
  )
})

beforeEach(() => {
  vi.clearAllMocks()
  forbidDrawerNetwork()
  mediaMatches()
  preference.hidden = []
  preference.order = []
  vi.mocked(getTaskBoards).mockResolvedValue([
    board(FIXTURE_BOARD_ID, 'Delivery'),
    board(OTHER_BOARD, 'Sales'),
    board(ADD_BOARD, 'Research'),
  ])
  vi.mocked(getTaskBoardMemberships).mockResolvedValue(memberships())
  vi.mocked(setExplicitTaskBoardMembership).mockResolvedValue(undefined as never)
  vi.mocked(createBoardField).mockResolvedValue({} as never)
  schemaRead.mockReturnValue({ state: { status: 'read', read: schemaFixture() }, reload: vi.fn() })
  vi.mocked(readBoardObjectValues).mockResolvedValue(emptyValues('object'))
  vi.mocked(readBoardMembershipValues).mockResolvedValue(emptyValues('board_membership'))
})

describe('TaskDetail consolidated property list', () => {
  it('opens canonical field authoring from the inline add-property action and creates through its writer', async () => {
    const user = userEvent.setup()
    renderDetail()

    await user.click(await screen.findByRole('button', { name: '+ Add property' }))
    const dialog = await screen.findByRole('dialog', { name: 'Add a property' })
    await user.click(within(dialog).getByRole('button', { name: 'Text' }))
    await user.type(within(dialog).getByRole('textbox', { name: 'Property name' }), 'Estimate')
    expect(createBoardField).not.toHaveBeenCalled()
    await user.click(within(dialog).getByRole('button', { name: 'Create property' }))

    expect(createBoardField).toHaveBeenCalledWith(
      FIXTURE_BOARD_ID,
      expect.objectContaining({
        entity_type_id: TASK_TYPE_ID,
        name: 'Estimate',
        key: expect.stringMatching(/^estimate_[a-f0-9]{8}$/),
        field_type: 'text',
        scope: 'object',
        is_required: false,
        is_unique: false,
      }),
      expect.stringMatching(/^[a-f0-9-]{36}$/)
    )
  })

  it('places native, Board membership and readable schema rows in one list without section controls', async () => {
    renderDetail()
    const list = await screen.findByTestId('task-property-list')
    await waitFor(() => expect(row(list, RELATION_FIELD)).toHaveTextContent('QA Relation'))
    expect(screen.getAllByTestId('task-property-list')).toHaveLength(1)
    for (const id of [
      'native:status',
      'native:assignee',
      'native:due',
      'native:priority',
      'native:boards',
      TEXT_FIELD,
      RELATION_FIELD,
    ]) {
      expect(row(list, id).closest('[data-testid="task-property-list"]')).toBe(list)
    }
    expect(
      within(row(list, 'native:boards')).getByRole('link', { name: 'Delivery' })
    ).toHaveAttribute('href', `/boards/${FIXTURE_BOARD_ID}`)
    expect(within(row(list, 'native:boards')).getByRole('link', { name: 'Sales' })).toHaveAttribute(
      'href',
      `/boards/${OTHER_BOARD}`
    )
    expect(screen.queryByText('Private note')).not.toBeInTheDocument()
    expect(within(list).queryByRole('checkbox')).not.toBeInTheDocument()
    expect(foldTriggers(list)).toHaveLength(0)
    for (const label of ['Board properties', 'Object fields', 'Additional Boards']) {
      expect(screen.queryByRole('heading', { name: label })).not.toBeInTheDocument()
    }
    expect(screen.queryByRole('button', { name: 'Show properties' })).not.toBeInTheDocument()
  })

  it.each([
    ['en', 'Empty'],
    ['de', 'Leer'],
  ] as const)(
    'shows an empty text and targetless relation value in %s',
    async (locale, emptyLabel) => {
      renderDetail(detailProps(), locale)
      const list = await screen.findByTestId('task-property-list')
      await waitFor(() =>
        expect(within(row(list, TEXT_FIELD)).getByText(emptyLabel)).toBeInTheDocument()
      )
      expect(within(row(list, RELATION_FIELD)).getByText(emptyLabel)).toBeInTheDocument()
      for (const propertyId of ['native:assignee', 'native:due']) {
        const placeholder = within(row(list, propertyId)).getByText(emptyLabel)
        expect(placeholder).toHaveAttribute('data-empty', 'true')
      }
      expect(within(list).queryByText(/^(Unavailable|Nicht verfügbar)$/)).not.toBeInTheDocument()
    }
  )

  it('hides native and Board fields through their label action sheets', async () => {
    const user = userEvent.setup()
    renderDetail()
    const list = await screen.findByTestId('task-property-list')
    await waitFor(() => expect(row(list, TEXT_FIELD)).toHaveTextContent('QA Text'))
    await user.click(labelButton(list, 'native:assignee', 'Assignee'))
    await user.click(await screen.findByRole('button', { name: /visibility/i }))
    await user.click(labelButton(list, TEXT_FIELD, 'QA Text'))
    await user.click(await screen.findByRole('button', { name: /visibility/i }))
    expect(preference.setVisible).toHaveBeenCalledWith(FIXTURE_BOARD_ID, 'native:assignee', false)
    expect(preference.setVisible).toHaveBeenCalledWith(FIXTURE_BOARD_ID, TEXT_FIELD, false)
    expect(foldTriggers(list)).toHaveLength(1)
    const trigger = foldTriggers(list)[0]!
    expect(trigger).toHaveAttribute('aria-expanded', 'false')
    const fold = document.getElementById(trigger.getAttribute('aria-controls')!)!
    expect(fold).toHaveAttribute('data-state', 'closed')
    expect(row(list, 'native:assignee').closest(FOLD)).toBe(fold)
    expect(row(list, TEXT_FIELD).closest(FOLD)).toBe(fold)
    expect(trigger).toHaveTextContent('2 more properties')
  })

  it('restores native and Board fields through their label action sheets', async () => {
    const user = userEvent.setup()
    preference.hidden = ['native:assignee', TEXT_FIELD]
    renderDetail()
    const list = await screen.findByTestId('task-property-list')
    const trigger = await waitFor(() => {
      expect(foldTriggers(list)).toHaveLength(1)
      return foldTriggers(list)[0]!
    })
    expect(trigger).toHaveTextContent('2 more properties')
    expect(trigger).toHaveAttribute('aria-expanded', 'false')
    await user.click(trigger)
    expect(trigger).toHaveAttribute('aria-expanded', 'true')
    await user.click(labelButton(list, 'native:assignee', 'Assignee'))
    await user.click(await screen.findByRole('button', { name: /visibility/i }))
    expect(row(list, 'native:assignee').closest(FOLD)).toBeNull()
    expect(trigger).toHaveTextContent('1 more property')
    await user.click(labelButton(list, TEXT_FIELD, 'QA Text'))
    await user.click(await screen.findByRole('button', { name: /visibility/i }))
    expect(row(list, TEXT_FIELD).closest(FOLD)).toBeNull()
    expect(foldTriggers(list)).toHaveLength(0)
    expect(preference.setVisible).toHaveBeenCalledWith(FIXTURE_BOARD_ID, 'native:assignee', true)
    expect(preference.setVisible).toHaveBeenCalledWith(FIXTURE_BOARD_ID, TEXT_FIELD, true)
  })

  it('adds an additional Board through the canonical membership writer from the Boards row', async () => {
    const user = userEvent.setup()
    const props = detailProps({ onMembershipsChange: vi.fn() })
    renderDetail(props)
    const list = await screen.findByTestId('task-property-list')
    const add = within(row(list, 'native:boards')).getByRole('button', { name: 'Add Board' })
    await waitFor(() => expect(add).toBeEnabled())
    await user.click(add)
    await screen.findByRole('combobox', { name: 'Search Boards' })
    const choice = await screen.findByRole('option', { name: /Research/ })
    expect(screen.queryByRole('option', { name: /^Delivery/ })).not.toBeInTheDocument()
    expect(screen.queryByRole('option', { name: /^Sales/ })).not.toBeInTheDocument()
    await user.click(choice)
    await waitFor(() =>
      expect(setExplicitTaskBoardMembership).toHaveBeenCalledWith(TASK_ID, ADD_BOARD, 'include')
    )
    await waitFor(() => expect(props.onMembershipsChange).toHaveBeenCalledTimes(1))
    expect(props.onBoardChange).not.toHaveBeenCalled()
  })

  it('keeps the Boards row when unassigned and uses the primary Board callback for its first choice', async () => {
    const user = userEvent.setup()
    vi.mocked(getTaskBoardMemberships).mockResolvedValue({
      task_id: TASK_ID,
      primary_board_id: null,
      memberships: [],
    })
    const props = detailProps({
      task: detailView({ id: TASK_ID, title: 'Unassigned task', board: null }),
    })
    renderDetail(props)
    const list = await screen.findByTestId('task-property-list')
    const boards = row(list, 'native:boards')
    await waitFor(() => expect(within(boards).getByText('Empty')).toBeInTheDocument())
    const add = within(boards).getByRole('button', { name: 'Add Board' })
    await waitFor(() => expect(add).toBeEnabled())
    await user.click(add)
    await screen.findByRole('combobox', { name: 'Search Boards' })
    await user.click(await screen.findByRole('option', { name: /Research/ }))
    expect(props.onBoardChange).toHaveBeenCalledWith(ADD_BOARD)
    expect(setExplicitTaskBoardMembership).not.toHaveBeenCalled()
  })

  it('dismisses the desktop Board picker on Escape without closing the task or writing', async () => {
    const user = userEvent.setup()
    const props = detailProps()
    renderDetail(props)
    const list = await screen.findByTestId('task-property-list')
    const add = within(row(list, 'native:boards')).getByRole('button', { name: 'Add Board' })
    await waitFor(() => expect(add).toBeEnabled())
    await user.click(add)
    await screen.findByRole('combobox', { name: 'Search Boards' })
    await user.keyboard('{Escape}')
    await waitFor(() =>
      expect(screen.queryByRole('combobox', { name: 'Search Boards' })).not.toBeInTheDocument()
    )
    expect(props.onClose).not.toHaveBeenCalled()
    expect(props.onBoardChange).not.toHaveBeenCalled()
    expect(setExplicitTaskBoardMembership).not.toHaveBeenCalled()
  })

  it('opens the Boards picker in a named mobile sheet from the same row', async () => {
    mediaMatches(true)
    const user = userEvent.setup()
    renderDetail()
    const list = await screen.findByTestId('task-property-list')
    const add = within(row(list, 'native:boards')).getByRole('button', { name: 'Add Board' })
    await waitFor(() => expect(add).toBeEnabled())
    await user.click(add)
    const sheet = await screen.findByRole('dialog', { name: 'Add Board' })
    expect(within(sheet).getByRole('combobox', { name: 'Search Boards' })).toBeInTheDocument()
    expect(screen.getAllByTestId('task-property-list')).toHaveLength(1)
  })
})
