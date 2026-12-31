import { readFileSync } from 'node:fs'
import path from 'node:path'
import { render, screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'

import { Command, CommandGroup, CommandItem, CommandList } from './Command'

const css = readFileSync(
  path.resolve(process.cwd(), 'src/design-system/primitives/Command/Command.module.css'),
  'utf8'
)

function palette(density?: 'default' | 'compact') {
  render(
    <Command label="Fields" density={density} data-testid="command">
      <CommandList>
        <CommandGroup heading="Properties">
          <CommandItem value="due">Due date</CommandItem>
        </CommandGroup>
      </CommandList>
    </Command>
  )
  return screen.getByTestId('command')
}

describe('Command density="compact" (Boards v7)', () => {
  it('keeps the default rows when density is not set', () => {
    expect(palette()).not.toHaveAttribute('data-row-density')
  })

  it('marks the root compact and still renders the items', () => {
    expect(palette('compact')).toHaveAttribute('data-row-density', 'compact')
    expect(screen.getByRole('option', { name: 'Due date' })).toBeInTheDocument()
  })

  it('draws dense rows on fine pointers and 44px rows on coarse pointers', () => {
    const item = css.match(/\.root\[data-row-density='compact'\] \.item \{([^}]*)\}/)?.[1]
    expect(item).toContain('min-block-size: 0;')
    expect(item).toContain('padding: var(--sara-measure-dense-row-padding-block) var(--sara-measure-dense-row-padding-inline);')
    expect(item).toContain('font-weight: var(--sara-text-body-weight);')
    expect(css).toMatch(
      /@media \(pointer: coarse\) \{\s*\.root\[data-row-density='compact'\] \.item \{\s*min-block-size: var\(--sara-density-hit-target\);/
    )
  })
})
