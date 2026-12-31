import { fireEvent, screen, within } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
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

function props() {
  return {
    task: detailView({
      title: 'QA mobile detail',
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
    vi.fn(() => ({ matches: true, addEventListener: vi.fn(), removeEventListener: vi.fn() }))
  )
  HTMLElement.prototype.scrollIntoView = vi.fn()
  vi.stubGlobal('ResizeObserver', class {
    disconnect() {}
    observe() {}
    unobserve() {}
  })
})

describe('mobile Task detail read-first composition', () => {
  it('reads Markdown with one property list and no mobile-only property toggle', () => {
    renderWithTaskMessages(<TaskDetail {...props()} />)
    expect(screen.getByRole('heading', { name: 'Plan' })).toBeInTheDocument()
    expect(screen.queryByRole('textbox', { name: 'Edit the description' })).not.toBeInTheDocument()
    expect(screen.queryByRole('heading', { name: 'Additional Boards' })).not.toBeInTheDocument()
    expect(screen.getByTestId('task-property-list')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /more properties/ })).not.toBeInTheDocument()
    expect(screen.getByRole('heading', { name: 'Checklist' })).toBeInTheDocument()
    expect(screen.getByRole('heading', { name: 'Subtasks' })).toBeInTheDocument()
  })
  it('opens a property sheet without writing and Escape closes only that editor', () => {
    const p = props()
    renderWithTaskMessages(<TaskDetail {...p} />)
    fireEvent.click(screen.getByRole('button', { name: 'Status' }))
    const editor = screen.getByRole('dialog', { name: 'Status' })
    expect(within(editor).getByRole('searchbox', { name: 'Search Status' })).toBeInTheDocument()
    expect(within(editor).getByRole('listbox', { name: 'Status' })).toBeInTheDocument()
    expect(p.onStatusChange).not.toHaveBeenCalled()
    fireEvent.keyDown(editor, { key: 'Escape' })
    expect(p.onClose).not.toHaveBeenCalled()
    expect(screen.getByRole('dialog', { name: 'QA mobile detail' })).toBeInTheDocument()
  })
  it('description Cancel discards the draft and Save uses only the canonical callback', () => {
    const p = props()
    renderWithTaskMessages(<TaskDetail {...p} />)
    fireEvent.click(screen.getAllByRole('button', { name: 'Edit the description' })[0]!)
    fireEvent.change(screen.getByRole('textbox', { name: 'Edit the description' }), {
      target: { value: 'Changed' },
    })
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(p.onDescriptionChange).not.toHaveBeenCalled()
    fireEvent.click(screen.getAllByRole('button', { name: 'Edit the description' })[0]!)
    fireEvent.change(screen.getByRole('textbox', { name: 'Edit the description' }), {
      target: { value: 'Saved description' },
    })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    expect(p.onDescriptionChange).toHaveBeenCalledTimes(1)
    expect(p.onDescriptionChange).toHaveBeenCalledWith('Saved description')
  })
})
