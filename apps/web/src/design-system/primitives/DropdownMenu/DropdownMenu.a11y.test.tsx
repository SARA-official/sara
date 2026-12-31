import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { describe, expect, it } from 'vitest'

import { expectNoAxeViolations } from '../../../../test/a11y/axe'
import {
  expectNotColorOnly,
  expectTargetSize,
  expectVisibleFocus,
} from '../../../../test/a11y/helpers'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from './DropdownMenu'
import styles from './DropdownMenu.a11y.module.css'

const source = 'src/design-system/primitives/DropdownMenu/DropdownMenu.a11y.module.css'

describe('DropdownMenu accessibility', () => {
  it('supports keyboard navigation and marks danger without colour alone', async () => {
    render(
      <DropdownMenu>
        <DropdownMenuTrigger>Open actions</DropdownMenuTrigger>
        <DropdownMenuContent>
          <DropdownMenuItem>Edit record</DropdownMenuItem>
          <DropdownMenuItem variant="danger">Delete record</DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
    )
    const trigger = screen.getByRole('button', { name: 'Open actions' })
    expectTargetSize(trigger, {
      token: '--sara-density-hit-target',
      source: { file: source, selector: '.trigger', appliedClass: styles.trigger },
    })
    expectVisibleFocus(trigger, {
      widthToken: '--sara-border-width-focus',
      colorToken: '--sara-color-border-focus',
      source: { file: source, selector: '.trigger:focus-visible', appliedClass: styles.trigger },
    })
    trigger.focus()
    fireEvent.keyDown(trigger, { key: 'ArrowDown' })
    const danger = await screen.findByRole('menuitem', { name: 'Delete record' })
    expectTargetSize(danger, {
      token: '--sara-density-hit-target',
      source: { file: source, selector: '.item', appliedClass: styles.item },
    })
    expect(() => expectNotColorOnly(danger, 'danger')).not.toThrow()
    await expectNoAxeViolations(document.body)
    fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' })
    await waitFor(() => expect(trigger).toHaveFocus())
  })
})
