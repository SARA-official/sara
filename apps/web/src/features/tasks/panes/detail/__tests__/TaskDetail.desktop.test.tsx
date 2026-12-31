import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { fireEvent, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import postcss from 'postcss'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  getTaskBoardMemberships,
  setExplicitTaskBoardMembership,
} from '@/lib/api/task-board-memberships'
import { TaskDetail } from '../TaskDetail'
import { detailView, renderWithTaskMessages } from './render'
import { forbidDrawerNetwork } from './drawer-reads'

vi.mock('@/lib/api/tasks', async (original) => ({
  ...(await original<typeof import('@/lib/api/tasks')>()),
  ...(await import('./drawer-reads')).taskTransportDoubles(),
}))
vi.mock('@/lib/api/task-boards', async (original) => ({
  ...(await original<typeof import('@/lib/api/task-boards')>()),
  ...(await import('./drawer-reads')).taskBoardsTransportDoubles(),
}))
vi.mock('@/lib/api/task-board-memberships', async (original) => ({
  ...(await original<typeof import('@/lib/api/task-board-memberships')>()),
  ...(await import('./drawer-reads')).taskBoardMembershipTransportDoubles(),
}))
vi.mock('@/features/boards/useBoardEntitySchema', () => ({
  useBoardEntitySchema: () => ({ state: { status: 'failed' } }),
}))

function props() {
  return {
    task: detailView({
      title: 'Desktop task',
      description: '## Plan\n\nA readable **description**.',
    }),
    position: { index: 1, total: 1, previousTaskId: null, nextTaskId: null },
    onClose: vi.fn(),
    onNavigate: vi.fn(),
    onStatusChange: vi.fn(),
    onPriorityChange: vi.fn(),
    onAssigneeChange: vi.fn(),
    onDueDateChange: vi.fn(),
    onTitleChange: vi.fn(),
    onDescriptionChange: vi.fn(),
    onBoardChange: vi.fn(),
    onDuplicate: vi.fn(),
    onDelete: vi.fn(),
    assigneeOptions: [],
    failure: null,
  }
}

beforeEach(() => {
  forbidDrawerNetwork()
  vi.stubGlobal(
    'matchMedia',
    vi.fn(() => ({
      matches: false,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    }))
  )
  HTMLElement.prototype.scrollIntoView = vi.fn()
  vi.stubGlobal(
    'ResizeObserver',
    class {
      disconnect() {}
      observe() {}
      unobserve() {}
    }
  )
  vi.mocked(getTaskBoardMemberships).mockResolvedValue({
    task_id: 'task-1',
    primary_board_id: null,
    memberships: [],
  })
})

describe('desktop Task detail read-first property presentation', () => {
  it('shows quiet native values and rendered description with no editors at rest', () => {
    renderWithTaskMessages(<TaskDetail {...props()} />)
    for (const label of ['Status', 'Priority', 'Assignee', 'Due']) {
      expect(screen.getByRole('button', { name: label })).toBeInTheDocument()
      expect(screen.queryByRole('combobox', { name: label })).not.toBeInTheDocument()
    }
    expect(screen.getByRole('heading', { name: 'Plan' })).toBeInTheDocument()
    expect(screen.queryByRole('textbox', { name: 'Edit the description' })).not.toBeInTheDocument()
    expect(screen.getByTestId('task-property-list').querySelector('input[type="date"]')).toBeNull()
  })

  it.each([
    { label: 'Status', option: 'In progress', callback: 'onStatusChange', value: 'in_progress' },
    { label: 'Priority', option: 'Urgent', callback: 'onPriorityChange', value: 'urgent' },
  ] as const)(
    'opens $label on click and retains the canonical writer',
    async ({ label, option, callback, value }) => {
      const user = userEvent.setup()
      const p = props()
      renderWithTaskMessages(<TaskDetail {...p} />)
      await user.click(screen.getByRole('button', { name: label }))
      const editor = screen.getByRole('dialog', { name: label })
      expect(p[callback]).not.toHaveBeenCalled()
      expect(within(editor).getByRole('searchbox', { name: `Search ${label}` })).toBeInTheDocument()
      expect(within(editor).getByRole('listbox', { name: label })).toBeInTheDocument()
      await user.click(within(editor).getByRole('option', { name: option }))
      expect(p[callback]).toHaveBeenCalledTimes(1)
      expect(p[callback]).toHaveBeenCalledWith(value)
    }
  )

  it('opens an assignee editor without writing and Escape leaves the drawer open', async () => {
    const user = userEvent.setup()
    const p = props()
    renderWithTaskMessages(<TaskDetail {...p} />)
    await user.click(screen.getByRole('button', { name: 'Assignee' }))
    const editor = screen.getByRole('dialog', { name: 'Assignee' })
    expect(within(editor).getByRole('searchbox', { name: 'Search Assignee' })).toBeInTheDocument()
    expect(within(editor).getByRole('listbox', { name: 'Assignee' })).toBeInTheDocument()
    expect(p.onAssigneeChange).not.toHaveBeenCalled()
    await user.keyboard('{Escape}')
    expect(screen.queryByRole('dialog', { name: 'Assignee' })).not.toBeInTheDocument()
    expect(screen.getByRole('dialog', { name: 'Desktop task' })).toBeInTheDocument()
    expect(p.onClose).not.toHaveBeenCalled()
  })

  it('opens the due-date calendar on click and retains the existing date writer', async () => {
    const user = userEvent.setup()
    const p = props()
    p.task = detailView({
      title: 'Desktop task',
      description: '## Plan\n\nA readable **description**.',
      due_date: '2026-08-20T00:00:00.000Z',
    })
    renderWithTaskMessages(<TaskDetail {...p} />)
    await user.click(screen.getByRole('button', { name: 'Due' }))
    const editor = screen.getByRole('dialog', { name: 'Due' })
    const calendar = within(editor).getByRole('group', { name: 'Choose a due date' })
    expect(within(editor).queryByRole('textbox')).not.toBeInTheDocument()

    await user.click(within(calendar).getByRole('button', { name: 'Tuesday, September 1, 2026' }))
    expect(p.onDueDateChange).toHaveBeenCalledTimes(1)
    expect(p.onDueDateChange).toHaveBeenLastCalledWith('2026-09-01T00:00:00.000Z')

    await user.click(within(editor).getByRole('button', { name: 'No date' }))
    expect(p.onDueDateChange).toHaveBeenCalledTimes(2)
    expect(p.onDueDateChange).toHaveBeenLastCalledWith(null)
  })

  it('reads description until pencil or text is clicked and Cancel discards the draft', async () => {
    const user = userEvent.setup()
    const p = props()
    renderWithTaskMessages(<TaskDetail {...p} />)
    await user.click(screen.getByRole('button', { name: 'Edit the description' }))
    fireEvent.change(screen.getByRole('textbox', { name: 'Edit the description' }), {
      target: { value: 'Discard this' },
    })
    await user.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(p.onDescriptionChange).not.toHaveBeenCalled()
    await user.click(screen.getByRole('heading', { name: 'Plan' }))
    fireEvent.change(screen.getByRole('textbox', { name: 'Edit the description' }), {
      target: { value: 'Saved description' },
    })
    await user.click(screen.getByRole('button', { name: 'Save' }))
    expect(p.onDescriptionChange).toHaveBeenCalledTimes(1)
    expect(p.onDescriptionChange).toHaveBeenCalledWith('Saved description')
  })

  it.each([390, 1440])(
    'separates manual Boards and scope-derived Automatic memberships at %ipx',
    async (width) => {
      vi.mocked(window.matchMedia).mockImplementation(
        () =>
          ({
            matches: width < 768,
            addEventListener: vi.fn(),
            removeEventListener: vi.fn(),
          }) as unknown as MediaQueryList
      )
      const p = props()
      const primaryBoardName = 'ASMÖ Strategie'
      const additionalBoardName = 'Board lane options acceptance 20261001T213423Z'
      p.task = detailView({
        title: 'Desktop task',
        board: { id: 'primary-board', label: primaryBoardName },
      })
      vi.mocked(getTaskBoardMemberships).mockResolvedValue({
        task_id: p.task.id,
        primary_board_id: 'primary-board',
        memberships: [
          {
            id: 'primary-membership',
            board_id: 'primary-board',
            object_ref_id: 'object-ref',
            is_active: true,
            resolved_effect: 'include',
            winning_origin_kind: 'legacy_primary',
            version: '1',
            board: { id: 'primary-board', name: primaryBoardName, archived_at: null },
            origins: [],
          },
          {
            id: 'scope-membership',
            board_id: 'scope-board',
            object_ref_id: 'object-ref',
            is_active: true,
            resolved_effect: 'include',
            winning_origin_kind: 'scope',
            version: '1',
            board: {
              id: 'scope-board',
              name: additionalBoardName,
              archived_at: null,
            },
            origins: [
              {
                id: 'scope-origin',
                origin_kind: 'scope',
                effect: 'include',
                origin_key: 'scope:board-lane',
                board_scope_id: 'scope:board-lane',
                created_by: 'user-1',
              },
            ],
          },
        ],
      })
      renderWithTaskMessages(<TaskDetail {...p} />)
      const scope = await screen.findByRole('link', { name: /Board lane/ })
      const list = screen.getByTestId('task-property-list')
      const manual = list.querySelector<HTMLElement>('[data-property-id="native:boards"]')!
      const automatic = list.querySelector<HTMLElement>(
        '[data-property-id="native:automaticBoards"]'
      )!
      expect(manual).toBeInTheDocument()
      expect(automatic).toBeInTheDocument()
      expect(manual.nextElementSibling).toBe(automatic)
      expect(automatic).toHaveAttribute('data-group-with', 'native:boards')
      for (const property of list.querySelectorAll<HTMLElement>(
        '[data-property-id]:not([data-hidden])'
      )) {
        const label = property.querySelector('dt')
        expect(
          label?.textContent?.trim(),
          `${property.dataset.propertyId} needs a label`
        ).toBeTruthy()
        expect(
          label?.querySelector('svg'),
          `${property.dataset.propertyId} needs an icon`
        ).not.toBeNull()
        expect(property.querySelector('dd')).not.toBeNull()
      }
      expect(within(manual).getByText('Boards', { exact: true })).toBeInTheDocument()
      expect(within(automatic).getByText('Automatic', { exact: true })).toBeInTheDocument()
      const primary = within(manual).getByRole('link', { name: primaryBoardName })
      const plus = within(manual).getByRole('button', { name: 'Add Board' })
      expect(within(manual).queryByRole('link', { name: /Board lane/ })).not.toBeInTheDocument()
      expect(within(automatic).queryByRole('button', { name: 'Add Board' })).not.toBeInTheDocument()
      expect(scope.closest('dd')).toBe(automatic.querySelector('dd'))
      expect(primary.closest('dd')).toBe(plus.closest('dd'))
      expect(within(primary).getByText(primaryBoardName)).toHaveAttribute('title', primaryBoardName)
      expect(within(scope).getByText(additionalBoardName)).toHaveAttribute(
        'title',
        additionalBoardName
      )
      fireEvent.contextMenu(scope)
      await userEvent.setup().click(await screen.findByRole('button', { name: 'Remove' }))
      await waitFor(() =>
        expect(setExplicitTaskBoardMembership).toHaveBeenCalledWith(
          p.task.id,
          'scope-board',
          'exclude'
        )
      )
    }
  )

  it('wraps Board chips at the value-column width, with ellipsis and no reserved add width per chip', () => {
    const rowStyles = postcss.parse(
      readFileSync(
        resolve(process.cwd(), 'src/features/tasks/panes/detail/PropertyRow.module.css'),
        'utf8'
      )
    )
    const declarationsFor = (selector: string) => {
      const declarations: Record<string, string> = {}
      rowStyles.walkRules((rule) => {
        if (rule.selector !== selector) return
        rule.walkDecls((declaration) => {
          declarations[declaration.prop] = declaration.value
        })
      })
      return declarations
    }

    expect(declarationsFor('.boards')).toMatchObject({
      display: 'flex',
      'flex-wrap': 'wrap',
      'max-inline-size': '100%',
      'min-inline-size': '0',
    })
    expect(declarationsFor('.boards .chip')['max-inline-size']).toBeUndefined()
    expect(declarationsFor('.chip')).toMatchObject({
      'max-inline-size': '100%',
      'min-inline-size': '0',
    })
    expect(declarationsFor('.chipName')).toMatchObject({
      overflow: 'hidden',
      'text-overflow': 'ellipsis',
      'white-space': 'nowrap',
    })
  })

  it('retains command Enter saving without sending the same description twice', () => {
    const p = props()
    renderWithTaskMessages(<TaskDetail {...p} />)
    fireEvent.click(screen.getByRole('button', { name: 'Edit the description' }))
    const editor = screen.getByRole('textbox', { name: 'Edit the description' })
    fireEvent.change(editor, { target: { value: 'Saved by keyboard' } })
    fireEvent.keyDown(editor, { key: 'Enter', ctrlKey: true })
    expect(p.onDescriptionChange).toHaveBeenCalledTimes(1)
    expect(p.onDescriptionChange).toHaveBeenCalledWith('Saved by keyboard')
    fireEvent.keyDown(editor, { key: 'Enter', metaKey: true })
    expect(p.onDescriptionChange).toHaveBeenCalledTimes(1)
  })
})
