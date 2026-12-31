import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'

import { Button } from '../Button'
import buttonStyles from '../Button/Button.module.css'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from './DropdownMenu'

describe('DropdownMenu', () => {
  it('supports keyboard opening, arrow navigation, and Escape restoration', async () => {
    render(
      <DropdownMenu>
        <DropdownMenuTrigger>Open actions</DropdownMenuTrigger>
        <DropdownMenuContent>
          <DropdownMenuLabel>Actions</DropdownMenuLabel>
          <DropdownMenuItem>Edit</DropdownMenuItem>
          <DropdownMenuItem>Duplicate</DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
    )

    const trigger = screen.getByRole('button', { name: 'Open actions' })
    trigger.focus()
    fireEvent.keyDown(trigger, { key: 'ArrowDown' })
    expect(await screen.findByRole('menu')).toBeVisible()
    await waitFor(() => expect(screen.getByRole('menuitem', { name: 'Edit' })).toHaveFocus())
    fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' })
    await waitFor(() => expect(trigger).toHaveFocus())
  })

  it('keeps supplied icons leading and defaults danger items to a leading delete icon', () => {
    render(
      <DropdownMenu defaultOpen>
        <DropdownMenuTrigger>Open destructive menu</DropdownMenuTrigger>
        <DropdownMenuContent>
          <DropdownMenuItem icon="action.copy">Duplicate workspace</DropdownMenuItem>
          <DropdownMenuItem variant="danger">Delete workspace</DropdownMenuItem>
          <DropdownMenuSeparator />
        </DropdownMenuContent>
      </DropdownMenu>
    )

    const duplicate = screen.getByRole('menuitem', { name: 'Duplicate workspace' })
    const duplicateIcon = duplicate.querySelector('.sara-dropdown-menu__item-icon')
    expect(duplicate.firstElementChild).toBe(duplicateIcon)

    const deletion = screen.getByRole('menuitem', { name: 'Delete workspace' })
    const deleteIcon = deletion.querySelector('.sara-dropdown-menu__item-icon')
    expect(deletion).toHaveClass('sara-dropdown-menu__item--danger')
    expect(deletion.firstElementChild).toBe(deleteIcon)
    expect(deleteIcon).toHaveAttribute('data-state-icon', 'danger:leading-icon')
    expect(deletion.querySelector('.sara-dropdown-menu__danger-marker')).toBeNull()
  })

  it('unwinds a submenu one level at a time with Escape', async () => {
    render(
      <DropdownMenu>
        <DropdownMenuTrigger>Open nested actions</DropdownMenuTrigger>
        <DropdownMenuContent>
          <DropdownMenuSub>
            <DropdownMenuSubTrigger>More actions</DropdownMenuSubTrigger>
            <DropdownMenuSubContent>
              <DropdownMenuItem>Archive record</DropdownMenuItem>
            </DropdownMenuSubContent>
          </DropdownMenuSub>
        </DropdownMenuContent>
      </DropdownMenu>
    )

    const trigger = screen.getByRole('button', { name: 'Open nested actions' })
    trigger.focus()
    fireEvent.keyDown(trigger, { key: 'ArrowDown' })
    const subTrigger = await screen.findByRole('menuitem', { name: 'More actions' })
    await waitFor(() => expect(subTrigger).toHaveFocus())
    fireEvent.keyDown(subTrigger, { key: 'ArrowRight' })
    const subItem = await screen.findByRole('menuitem', { name: 'Archive record' })
    await waitFor(() => expect(subItem).toHaveFocus())

    fireEvent.keyDown(subItem, { key: 'Escape' })
    await waitFor(() =>
      expect(screen.queryByRole('menuitem', { name: 'Archive record' })).toBeNull()
    )
    expect(screen.getByRole('menu')).toBeVisible()
    expect(subTrigger).toHaveFocus()

    fireEvent.keyDown(subTrigger, { key: 'Escape' })
    await waitFor(() => expect(trigger).toHaveFocus())
    expect(screen.queryByRole('menu')).toBeNull()
  })

  it('exposes an optional second line as the description of the menu item', () => {
    const description = 'SARA skips this message in the thread.'
    render(
      <DropdownMenu defaultOpen>
        <DropdownMenuTrigger>Open actions</DropdownMenuTrigger>
        <DropdownMenuContent>
          <DropdownMenuItem icon="action.hideContext" description={description}>
            Hide from SARA
          </DropdownMenuItem>
          <DropdownMenuItem>Details</DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
    )

    const item = screen.getByRole('menuitem', { name: 'Hide from SARA' })
    const descriptionLine = screen.getByText(description)
    expect(item).toHaveAccessibleDescription(description)
    expect(item).toContainElement(descriptionLine)
    expect(descriptionLine).toHaveAttribute('data-menu-description')
    expect(screen.getByRole('menuitem', { name: 'Details' }).querySelector('[data-menu-description]')).toBeNull()
  })

  it('adds no hit target of its own for a bare trigger', () => {
    render(
      <DropdownMenu>
        <DropdownMenuTrigger appearance="bare">Bare trigger</DropdownMenuTrigger>
        <DropdownMenuContent>
          <DropdownMenuItem>One</DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
    )
    expect(screen.getByRole('button', { name: 'Bare trigger' })).toHaveAttribute('data-trigger-appearance', 'bare')
  })

  // Trigger ownership matrix (decided 2026-11-13). The trigger adds no frame, size or padding; each cell takes
  // border-width, min-height and padding-inline from the Button it wraps. Expected at size md:
  //   ghost     1px transparent border | min-height 44px | padding-inline 16px
  //   secondary 1px coloured border    | min-height 44px | padding-inline 16px
  //   primary   1px filled border      | min-height 44px | padding-inline 16px
  it.each(['ghost', 'secondary', 'primary'] as const)('lets a %s Button own the look of the trigger', (variant) => {
    render(
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button variant={variant}>Matrix</Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent><DropdownMenuItem>Item</DropdownMenuItem></DropdownMenuContent>
      </DropdownMenu>
    )
    const trigger = screen.getByRole('button', { name: 'Matrix' })
    const variantClass = {
      ghost: buttonStyles.variantGhost,
      secondary: buttonStyles.variantSecondary,
      primary: buttonStyles.variantPrimary,
    }[variant]
    expect(trigger).toHaveClass('sara-dropdown-menu__trigger', buttonStyles.button, variantClass, buttonStyles.sizeMd)
    expect(trigger).not.toHaveAttribute('data-trigger-appearance')
    const css = readFileSync(path.resolve(process.cwd(), 'src/design-system/primitives/DropdownMenu/DropdownMenu.css'), 'utf8')
    const ownDeclarations = [...css.matchAll(/([^{}]*__trigger[^{}]*)\{([^}]*)\}/g)].map((match) => match[2]).join('\n')
    expect(ownDeclarations).not.toMatch(/min-(block|inline)-size|padding|border-width|border:\s*var|block-size:/)
  })
})
