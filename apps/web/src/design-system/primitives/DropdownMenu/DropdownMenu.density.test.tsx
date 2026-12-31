import { readFileSync } from 'node:fs'
import path from 'node:path'
import { render, screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'

import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuTrigger,
} from './DropdownMenu'

const css = readFileSync(
  path.resolve(process.cwd(), 'src/design-system/primitives/DropdownMenu/DropdownMenu.css'),
  'utf8'
)
const measures = readFileSync(path.resolve(process.cwd(), 'src/design-system/tokens/measures.css'), 'utf8')

function menu(props: React.ComponentProps<typeof DropdownMenuContent>) {
  render(
    <DropdownMenu open>
      <DropdownMenuTrigger>Views</DropdownMenuTrigger>
      <DropdownMenuContent aria-label="Views menu" {...props}>
        <DropdownMenuLabel>Saved views</DropdownMenuLabel>
        <DropdownMenuItem icon="action.edit">Rename</DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  )
  return screen.getByRole('menu')
}

describe('DropdownMenu density="compact" (Boards v7)', () => {
  it('leaves the default menu untouched', () => {
    const content = menu({})
    expect(content).not.toHaveAttribute('data-row-density')
    expect(content).not.toHaveAttribute('data-width')
  })

  it('marks the panel compact and with a named width', () => {
    const content = menu({ density: 'compact', width: 'md' })
    expect(content).toHaveAttribute('data-row-density', 'compact')
    expect(content).toHaveAttribute('data-width', 'md')
    expect(screen.getByRole('menuitem', { name: 'Rename' })).toHaveClass('sara-dropdown-menu__item')
  })

  it('draws the prototype row numbers: 7/9 padding, 9 gap, 8 radius, regular 12.5 text, 6 inset', () => {
    expect(measures).toContain('--sara-measure-dense-row-padding-block: 7px;')
    expect(measures).toContain('--sara-measure-dense-row-padding-inline: 9px;')
    expect(measures).toContain('--sara-measure-dense-row-gap: 9px;')
    const item = css.match(
      /\[data-row-density='compact'\] \.sara-dropdown-menu__item \{([^}]*)\}/
    )?.[1]
    expect(item).toContain('padding: var(--sara-measure-dense-row-padding-block) var(--sara-measure-dense-row-padding-inline);')
    expect(item).toContain('gap: var(--sara-measure-dense-row-gap);')
    expect(item).toContain('border-radius: var(--sara-radius-xs);')
    expect(item).toContain('font-size: var(--sara-text-label-size);')
    expect(item).toContain('font-weight: var(--sara-text-body-weight);')
    expect(item).toContain('min-block-size: 0;')
    expect(css).toMatch(/\[data-row-density='compact'\] \{\s*padding: var\(--sara-measure-overlay-inset-compact\);/)
  })

  it('keeps the 44px row on a coarse pointer and the focus ring for keyboard focus', () => {
    expect(css).toMatch(
      /@media \(pointer: coarse\) \{\s*\.sara-dropdown-menu__content\[data-row-density='compact'\] \.sara-dropdown-menu__item \{\s*min-block-size: var\(--sara-density-hit-target\);/
    )
    expect(css).toMatch(/\[data-row-density='compact'\] \.sara-dropdown-menu__item:focus-visible \{\s*outline:/)
  })
})
