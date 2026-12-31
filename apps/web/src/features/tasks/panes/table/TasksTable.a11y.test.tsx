import { screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'

import { expectNoAxeViolations } from '../../../../../test/a11y/axe'
import {
  expectAccessibleName,
  expectKeyboardOperable,
  expectTargetSize,
  expectVisibleFocus,
} from '../../../../../test/a11y/helpers'
import { mixedTaskItems, tableProps, taskPage } from './__tests__/props'
import { renderWithTaskMessages } from './__tests__/render'
import styles from './TasksTable.module.css'
import buttonStyles from '@/design-system/primitives/Button/Button.module.css'
import headStyles from '@/design-system/primitives/Table/Table.module.css'
import { TasksTable } from './TasksTable'

const TABLE_CSS = 'src/features/tasks/panes/table/TasksTable.module.css'
const BUTTON_CSS = 'src/design-system/primitives/Button/Button.module.css'
const HEAD_CSS = 'src/design-system/primitives/Table/Table.module.css'

describe('tasks table accessibility', () => {
  it('names the table, its sort actions and its selection, and shows a two-pixel focus ring', async () => {
    const { container } = renderWithTaskMessages(
      <TasksTable {...tableProps(taskPage(mixedTaskItems()))} />
    )

    /* The caption is the table's accessible name; a visually hidden one still names it. */
    await expectAccessibleName(screen.getByRole('table'))

    const sortAction = screen.getByRole('button', { name: 'Task' })
    await expectAccessibleName(sortAction)
    await expectKeyboardOperable(sortAction)
    await expectVisibleFocus(sortAction, {
      widthToken: '--sara-border-width-focus',
      colorToken: '--sara-color-border-focus',
      source: {
        file: HEAD_CSS,
        selector: '.headSort:focus-visible',
        appliedClass: headStyles.headSort,
      },
    })

    const openAction = screen.getByRole('button', { name: 'Open Draft the launch note' })
    await expectAccessibleName(openAction)
    await expectKeyboardOperable(openAction)
    await expectVisibleFocus(openAction, {
      widthToken: '--sara-border-width-focus',
      colorToken: '--sara-color-border-focus',
      source: {
        file: TABLE_CSS,
        selector: '.titleButton:focus-visible',
        appliedClass: styles.titleButton,
      },
    })

    for (const box of screen.getAllByRole('checkbox')) await expectAccessibleName(box)

    /* The scroll container is reachable by keyboard and named, so a reader who cannot use a
       pointer can still reach the columns that sit past the right edge. */
    const region = screen.getByRole('region', { name: 'Task table' })
    await expectAccessibleName(region)
    await expectVisibleFocus(region, {
      widthToken: '--sara-border-width-focus',
      colorToken: '--sara-color-border-focus',
      source: {
        file: TABLE_CSS,
        selector: '.scrollRegion:focus-visible',
        appliedClass: styles.scrollRegion,
      },
    })

    await expectNoAxeViolations(container)
  })

  it('keeps the 44px target under the 28px pager arrows', async () => {
    const { container } = renderWithTaskMessages(
      <TasksTable
        {...tableProps(
          taskPage(mixedTaskItems(), {
            page: 2,
            total: 412,
            total_pages: 9,
            has_next_page: true,
            has_previous_page: true,
          })
        )}
      />
    )

    for (const name of ['Previous page', 'Next page']) {
      const control = screen.getByRole('button', { name })
      await expectAccessibleName(control)
      await expectKeyboardOperable(control)
      expect(control).toHaveAttribute('data-hit-area', 'always')
      await expectTargetSize(control, {
        token: '--sara-density-hit-target',
        source: {
          file: BUTTON_CSS,
          selector: ".button[data-hit-area='always']::after",
          appliedClass: buttonStyles.button,
        },
      })
      await expectVisibleFocus(control, {
        widthToken: '--sara-border-width-focus',
        colorToken: '--sara-color-border-focus',
        source: {
          file: BUTTON_CSS,
          selector: '.button:focus-visible',
          appliedClass: buttonStyles.button,
        },
      })
    }

    await expectNoAxeViolations(container)
  })

  it('has no violations while empty or while refreshing', async () => {
    const empty = renderWithTaskMessages(<TasksTable {...tableProps(taskPage([]))} />)
    await expectNoAxeViolations(empty.container)
    empty.unmount()

    const stale = renderWithTaskMessages(
      <TasksTable {...tableProps(taskPage(mixedTaskItems()), { stale: true })} />
    )
    await expectNoAxeViolations(stale.container)
  })
})
