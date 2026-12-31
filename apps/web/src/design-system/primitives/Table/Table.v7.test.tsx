import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

import { Table, TableCell, TableHead, TableHeader, TableRow } from './Table'
import { TableGroup } from './TableGroup'

const css = readFileSync(
  path.resolve(process.cwd(), 'src/design-system/primitives/Table/Table.module.css'),
  'utf8'
)
const measures = readFileSync(path.resolve(process.cwd(), 'src/design-system/tokens/measures.css'), 'utf8')

function grouped(onOpenChange = vi.fn()) {
  render(
    <Table appearance="quiet" density="compact" stickyHeader grouped aria-label="Tasks">
      <TableHeader>
        <TableRow>
          <TableHead>Task</TableHead>
          <TableHead>Status</TableHead>
        </TableRow>
      </TableHeader>
      <TableGroup label="Backlog" count={2} columnCount={2} onOpenChange={onOpenChange}>
        <TableRow interactive>
          <TableCell>Decide the domain</TableCell>
          <TableCell>Backlog</TableCell>
        </TableRow>
        <TableRow interactive selected>
          <TableCell>Collect old copy</TableCell>
          <TableCell>Backlog</TableCell>
        </TableRow>
      </TableGroup>
    </Table>
  )
  return screen.getByRole('table', { name: 'Tasks' })
}

describe('Table Boards v7 options', () => {
  it('keeps the spanning group label distinct from ordinary data cells', () => {
    render(
      <Table>
        <tbody>
          <TableRow><TableCell colSpan={2} variant="groupLabel">Group</TableCell></TableRow>
          <TableRow><TableCell>Item</TableCell><TableCell>State</TableCell></TableRow>
        </tbody>
      </Table>
    )
    const label = screen.getByRole('cell', { name: 'Group' })
    expect(label).toHaveAttribute('colspan', '2')
    expect(label).toHaveAttribute('data-variant', 'groupLabel')
    expect(screen.getByRole('cell', { name: 'Item' })).not.toHaveAttribute('data-variant')
  })

  it('marks the opt-in options on the table and its container', () => {
    const table = grouped()
    expect(table).toHaveAttribute('data-appearance', 'quiet')
    expect(table).toHaveAttribute('data-row-density', 'compact')
    expect(table).toHaveAttribute('data-grouped', 'true')
    expect(table.parentElement).toHaveAttribute('data-sticky-header', 'true')
  })

  it('leaves a default table without any option attribute', () => {
    render(
      <Table aria-label="Plain">
        <TableHeader>
          <TableRow>
            <TableHead>A</TableHead>
          </TableRow>
        </TableHeader>
      </Table>
    )
    const table = screen.getByRole('table', { name: 'Plain' })
    for (const name of ['data-appearance', 'data-row-density', 'data-grouped', 'data-sticky-header']) {
      expect(table).not.toHaveAttribute(name)
    }
  })

  it('renders a group as a rowgroup with an expandable group line and row states', () => {
    const onOpenChange = vi.fn()
    grouped(onOpenChange)
    const toggle = screen.getByRole('button', { name: /Backlog/ })
    expect(toggle).toHaveAttribute('aria-expanded', 'true')
    expect(toggle.closest('th')).toHaveAttribute('scope', 'rowgroup')
    expect(screen.getByText('Collect old copy').closest('tr')).toHaveAttribute('data-selected', 'true')
    expect(screen.getByText('Decide the domain').closest('tr')).toHaveAttribute('data-interactive', 'true')
    fireEvent.click(toggle)
    expect(onOpenChange).toHaveBeenCalledWith(false)
    expect(screen.queryByText('Decide the domain')).not.toBeInTheDocument()
  })

  it('takes the prototype numbers: 34 px header, 42 px rows, 12 px gap, 12 px card radius', () => {
    expect(measures).toContain('--sara-measure-table-head-compact: 34px;')
    expect(measures).toContain('--sara-measure-table-row-compact: 42px;')
    expect(measures).toContain('--sara-measure-table-column-gap: 12px;')
    expect(css).toMatch(/\[data-row-density='compact'\] \.row \{\s*block-size: var\(--sara-measure-table-row-compact\);/)
    expect(css).toMatch(/\.groupLine \+ \.row > :first-child \{\s*border-start-start-radius: var\(--sara-radius-lg\);/)
    const quiet = css.match(/\.table\[data-appearance='quiet'\] \.header \.head \{([^}]*)\}/)?.[1]
    expect(quiet).toContain('background: hsl(var(--sara-color-bg-canvas));')
    expect(quiet).toContain('font-size: var(--sara-text-body-small-size);')
    expect(quiet).toContain('color: hsl(var(--sara-color-text-muted));')
  })

  it('keeps 44 px rows on a coarse pointer', () => {
    expect(css).toMatch(/@media \(pointer: coarse\) \{[^@]*block-size: var\(--sara-density-hit-target\);/)
  })
})
