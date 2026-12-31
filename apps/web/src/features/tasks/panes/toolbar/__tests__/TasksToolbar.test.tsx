import { fireEvent, screen, within } from '@testing-library/react'
import { beforeAll, describe, expect, it, vi } from 'vitest'

import { TasksToolbar } from '../TasksToolbar'
import { lensViews, toolbarProps } from './props'
import { renderWithTaskMessages } from './render'

beforeAll(() => {
  vi.stubGlobal(
    'ResizeObserver',
    class ResizeObserverMock {
      disconnect() {}
      observe() {}
      unobserve() {}
    }
  )
})

describe('the tasks toolbar', () => {
  it('prints no number for a lens whose real count is not published', () => {
    renderWithTaskMessages(<TasksToolbar {...toolbarProps()} />)

    const lenses = screen.getByRole('group', { name: 'Which tasks' })
    expect(within(lenses).getByRole('button', { name: 'Everything' })).toBeInTheDocument()
    expect(within(lenses).getByRole('button', { name: 'Needs me' })).toBeInTheDocument()
  })

  it('prints the number when there is a real one', () => {
    renderWithTaskMessages(
      <TasksToolbar {...toolbarProps({ lenses: lensViews({ needsMe: { count: 12 } }) })} />
    )

    expect(screen.getByRole('button', { name: 'Needs me 12' })).toBeInTheDocument()
  })

  it('treats a count of zero as a number and not as an absence', () => {
    renderWithTaskMessages(
      <TasksToolbar {...toolbarProps({ lenses: lensViews({ needsMe: { count: 0 } }) })} />
    )

    expect(screen.getByRole('button', { name: 'Needs me 0' })).toBeInTheDocument()
  })

  it('renders an unsupported lens disabled, with the reason, and refuses to apply it', () => {
    const onLensChange = vi.fn()
    renderWithTaskMessages(
      <TasksToolbar
        {...toolbarProps({
          lenses: lensViews({ agents: { supported: false } }),
          onLensChange,
        })}
      />
    )

    const agents = screen.getByRole('button', { name: 'Agents' })
    expect(agents).toHaveAttribute('aria-disabled', 'true')
    expect(agents).toHaveAccessibleDescription(
      'Agents cannot be applied: the task list can be narrowed to one named AI employee, not to all of them'
    )

    fireEvent.click(agents)
    expect(onLensChange).not.toHaveBeenCalled()

    /* Disabled, but still reachable: a reason nobody can focus is a reason nobody can read. */
    agents.focus()
    expect(agents).toHaveFocus()
  })

  it('applies a lens that is supported', () => {
    const onLensChange = vi.fn()
    renderWithTaskMessages(<TasksToolbar {...toolbarProps({ onLensChange })} />)

    fireEvent.click(screen.getByRole('button', { name: 'Needs me' }))

    expect(onLensChange).toHaveBeenCalledWith('needsMe')
  })

  it('marks the active lens and the active view as pressed', () => {
    renderWithTaskMessages(<TasksToolbar {...toolbarProps({ activeLens: 'needsMe' })} />)

    expect(screen.getByRole('button', { name: 'Needs me' })).toHaveAttribute('aria-pressed', 'true')
    expect(screen.getByRole('button', { name: 'Everything' })).toHaveAttribute(
      'aria-pressed',
      'false'
    )
    expect(screen.getByRole('tab', { name: 'Board' })).toHaveAttribute('aria-selected', 'true')
    expect(screen.getByRole('tab', { name: 'List' })).toHaveAttribute('aria-selected', 'false')
  })

  it('switches the view', () => {
    const onViewChange = vi.fn()
    renderWithTaskMessages(<TasksToolbar {...toolbarProps({ onViewChange })} />)

    fireEvent.mouseDown(screen.getByRole('tab', { name: 'List' }), { button: 0, ctrlKey: false })

    expect(onViewChange).toHaveBeenCalledWith('table')
  })

  it('keeps New task available during status changes and disables it only while creating', () => {
    const onCreateTask = vi.fn()
    const { rerender } = renderWithTaskMessages(
      <TasksToolbar {...toolbarProps({ onCreateTask })} />
    )

    fireEvent.click(screen.getByRole('button', { name: 'New task' }))
    expect(onCreateTask).toHaveBeenCalledTimes(1)

    rerender(
      <TasksToolbar {...toolbarProps({ busy: true, onCreateTask })} createDisabled={false} />
    )
    expect(screen.getByRole('button', { name: 'New task' })).toBeEnabled()
    fireEvent.click(screen.getByRole('button', { name: 'New task' }))
    expect(onCreateTask).toHaveBeenCalledTimes(2)

    rerender(
      <TasksToolbar {...toolbarProps({ busy: false, onCreateTask })} createDisabled />
    )
    expect(screen.getByRole('button', { name: 'New task' })).toBeDisabled()
    fireEvent.click(screen.getByRole('button', { name: 'New task' }))
    expect(onCreateTask).toHaveBeenCalledTimes(2)
    expect(screen.getByRole('button', { name: 'Filter' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Sort' })).toBeInTheDocument()
  })

  it('names itself and its two groups', () => {
    renderWithTaskMessages(<TasksToolbar {...toolbarProps()} />)

    expect(screen.getByRole('toolbar', { name: 'Task filters and views' })).toBeInTheDocument()
    expect(screen.getByRole('group', { name: 'Which tasks' })).toBeInTheDocument()
    expect(screen.getByRole('group', { name: 'View' })).toBeInTheDocument()
  })

  it('speaks Du in German', () => {
    renderWithTaskMessages(
      <TasksToolbar {...toolbarProps({ lenses: lensViews({ needsMe: { supported: false } }) })} />,
      { locale: 'de' }
    )

    expect(screen.getByRole('button', { name: 'Braucht dich' })).toHaveAccessibleDescription(
      '„Braucht dich“ lässt sich nicht anwenden: dieser Bildschirm weiß noch nicht, welches Profil deins ist'
    )
  })
})
