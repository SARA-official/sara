import { fireEvent, screen } from '@testing-library/react'
import { beforeAll, describe, expect, it, vi } from 'vitest'

import { expectNoAxeViolations } from '../../../../../test/a11y/axe'
import {
  expectAccessibleName,
  expectKeyboardOperable,
  expectTargetSize,
  expectVisibleFocus,
} from '../../../../../test/a11y/helpers'
import { lensViews, toolbarProps } from './__tests__/props'
import { renderWithTaskMessages } from './__tests__/render'
import menuStyles from './TasksMenuPanel.module.css'
import searchStyles from './TasksSearchField.module.css'
import styles from './TasksToolbar.module.css'
import { TasksToolbar } from './TasksToolbar'

const TOOLBAR_CSS = 'src/features/tasks/panes/toolbar/TasksToolbar.module.css'
const SEARCH_CSS = 'src/features/tasks/panes/toolbar/TasksSearchField.module.css'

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

describe('tasks toolbar accessibility', () => {
  it('names the toolbar icons and gives each discrete control a 44px target', async () => {
    const { container } = renderWithTaskMessages(<TasksToolbar {...toolbarProps()} />)

    const lens = screen.getByRole('button', { name: 'Everything' })
    await expectAccessibleName(lens)
    await expectKeyboardOperable(lens)
    await expectTargetSize(lens, {
      token: '--sara-density-hit-target',
      source: { file: TOOLBAR_CSS, selector: '.segment::after', appliedClass: styles.segment },
    })
    await expectVisibleFocus(lens, {
      widthToken: '--sara-border-width-focus',
      colorToken: '--sara-color-border-focus',
      source: {
        file: TOOLBAR_CSS,
        selector: '.segment:focus-visible',
        appliedClass: styles.segment,
      },
    })

    /* The views are the canonical Tabs; target size and focus are that primitive's own tests. */
    const view = screen.getByRole('tab', { name: 'List' })
    await expectAccessibleName(view)

    const search = screen.getByRole('button', { name: 'Search tasks' })
    await expectAccessibleName(search)
    await expectTargetSize(search, {
      token: '--sara-density-hit-target',
      source: {
        file: SEARCH_CSS,
        selector: '.control',
        appliedClass: searchStyles.control,
      },
    })
    expect(search.querySelector('svg')).toHaveStyle({
      width: 'var(--sara-icon-size-toolbar)',
      height: 'var(--sara-icon-size-toolbar)',
    })

    const toolbarActions = [
      { action: 'menu', name: 'Filter' },
      { action: 'menu', name: 'Sort' },
      { action: 'createTask', name: 'New task' },
    ] as const

    for (const { action, name } of toolbarActions) {
      const control = screen.getByRole('button', { name })
      await expectAccessibleName(control)
      await expectKeyboardOperable(control)
      expect(control).toHaveAttribute('title', name)
      const isCreate = action === 'createTask'
      await expectTargetSize(control, {
        token: '--sara-density-hit-target',
        source: isCreate
          ? {
              file: TOOLBAR_CSS,
              selector: '.create',
              appliedClass: styles.create,
            }
          : {
              file: 'src/features/tasks/panes/toolbar/TasksMenuPanel.module.css',
              selector: '.trigger',
              appliedClass: menuStyles.trigger,
            },
      })
      expect(control.querySelector('svg')).toHaveStyle({
        width: 'var(--sara-icon-size-toolbar)',
        height: 'var(--sara-icon-size-toolbar)',
      })
    }

    await expectNoAxeViolations(container)
  })

  it('keeps an unavailable lens focusable and gives it a reason to read', async () => {
    const { container } = renderWithTaskMessages(
      <TasksToolbar {...toolbarProps({ lenses: lensViews({ agents: { supported: false } }) })} />
    )

    const agents = screen.getByRole('button', { name: 'Agents' })
    await expectAccessibleName(agents)
    expect(agents).toHaveAttribute('aria-disabled', 'true')
    expect(agents).toHaveAccessibleDescription(
      'Agents cannot be applied: the task list can be narrowed to one named AI employee, not to all of them'
    )
    agents.focus()
    expect(agents).toHaveFocus()

    await expectNoAxeViolations(container)
  })

  it('has no violations with the search open or a menu open', async () => {
    const open = renderWithTaskMessages(
      <TasksToolbar {...toolbarProps({ searchExpanded: true })} />
    )
    await expectAccessibleName(screen.getByRole('searchbox'))
    await expectNoAxeViolations(open.container)
    open.unmount()

    const { container } = renderWithTaskMessages(<TasksToolbar {...toolbarProps()} />)
    fireEvent.click(screen.getByRole('button', { name: 'Filter' }))
    await expectAccessibleName(screen.getByRole('radiogroup', { name: 'Status' }))
    await expectNoAxeViolations(document.body)
    expect(container).toBeInTheDocument()
  })
})
