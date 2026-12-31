import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

import {
  Table,
  TableBody,
  TableCaption,
  TableCell,
  TableFooter,
  TableHead,
  TableHeader,
  TableRow,
  TableSortButton,
} from './Table'

describe('Table', () => {
  it('uses table semantics, scoped headers, a caption, and a local scroll container', () => {
    const { container } = render(
      <Table>
        <TableCaption>Records</TableCaption>
        <TableHeader>
          <TableRow>
            <TableHead sortDirection="ascending">
              <button type="button">Name</button>
            </TableHead>
          </TableRow>
        </TableHeader>
        <TableBody
          emptyColumnCount={1}
          emptyState={{ state: 'empty', title: 'No records', description: 'Create a record.' }}
        >
          <TableRow>
            <TableCell>Alpha</TableCell>
          </TableRow>
        </TableBody>
      </Table>
    )
    expect(screen.getByRole('table', { name: 'Records' })).toBeInTheDocument()
    expect(screen.getByRole('columnheader')).toHaveAttribute('scope', 'col')
    expect(screen.getByRole('columnheader')).toHaveAttribute('aria-sort', 'ascending')
    expect(container.querySelector('[data-table-scroll-container="true"]')).toBeInTheDocument()
  })

  it('renders EmptyState instead of a blank body', () => {
    render(
      <Table aria-label="Files">
        <TableBody
          emptyColumnCount={2}
          emptyState={{ state: 'empty', title: 'No files', description: 'Upload a file to begin.' }}
        />
      </Table>
    )
    expect(screen.getByRole('status')).toHaveAttribute('data-state', 'empty')
    expect(screen.getByRole('cell')).toHaveAttribute('colspan', '2')
  })

  it('sets the danger tone only on the affected row', () => {
    render(
      <Table>
        <TableBody emptyColumnCount={1} emptyState={{ state: 'empty', title: 'No jobs', description: '' }}>
          <TableRow tone="danger"><TableCell>No consumer</TableCell></TableRow>
          <TableRow><TableCell>Consumer available</TableCell></TableRow>
        </TableBody>
      </Table>
    )
    expect(screen.getByRole('row', { name: 'No consumer' })).toHaveAttribute('data-tone', 'danger')
    expect(screen.getByRole('row', { name: 'Consumer available' })).not.toHaveAttribute('data-tone')
  })

  it('renders EmptyState for the standard empty mapped-row array', () => {
    const rows: React.ReactNode[] = []
    render(
      <Table aria-label="Files">
        <TableBody
          emptyColumnCount={1}
          emptyState={{ state: 'empty', title: 'No files', description: 'Upload a file to begin.' }}
        >
          {rows}
        </TableBody>
      </Table>
    )
    expect(screen.getByRole('status')).toHaveTextContent('No files')
  })

  it('ignores empty conditional and fragment children without hiding real fragment rows', () => {
    const emptyState = {
      state: 'empty' as const,
      title: 'No records',
      description: 'Create a record to begin.',
    }
    const { rerender } = render(
      <Table aria-label="Records">
        <TableBody emptyColumnCount={1} emptyState={emptyState}>
          {false}
          {null}
          <></>
        </TableBody>
      </Table>
    )
    expect(screen.getByRole('status')).toHaveTextContent('No records')

    rerender(
      <Table aria-label="Records">
        <TableBody emptyColumnCount={1} emptyState={emptyState}>
          <>
            <TableRow>
              <TableCell>Alpha</TableCell>
            </TableRow>
          </>
        </TableBody>
      </Table>
    )
    expect(screen.queryByRole('status')).toBeNull()
    expect(screen.getByRole('cell')).toHaveTextContent('Alpha')
  })

  it('renders a footer section with total cells', () => {
    const { container } = render(
      <Table>
        <TableFooter>
          <TableRow>
            <TableCell>Total</TableCell>
          </TableRow>
        </TableFooter>
      </Table>
    )
    expect(container.querySelector('tfoot')).toHaveTextContent('Total')
  })

  it('sorts from the head and needs no empty state when the caller owns it', () => {
    const onSort = vi.fn()
    render(
      <Table>
        <TableHeader>
          <TableRow>
            <TableHead numeric sortDirection="ascending" onSort={onSort}>
              Amount
            </TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          <TableRow>
            <TableCell numeric>12</TableCell>
          </TableRow>
        </TableBody>
      </Table>
    )
    expect(screen.getByRole('columnheader', { name: 'Amount' })).toHaveAttribute('aria-sort', 'ascending')
    fireEvent.click(screen.getByRole('button', { name: 'Amount' }))
    expect(onSort).toHaveBeenCalledTimes(1)
  })

  it('makes its own scroll area reachable by keyboard only when it has a name', () => {
    const table = (label?: string) => (
      <Table scrollLabel={label}>
        <TableBody>
          <TableRow>
            <TableCell>One</TableCell>
          </TableRow>
        </TableBody>
      </Table>
    )
    const { rerender } = render(table())
    expect(screen.queryByRole('region')).not.toBeInTheDocument()
    expect(screen.getByRole('table').parentElement).not.toHaveAttribute('tabindex')
    rerender(table('Rules'))
    const area = screen.getByRole('region', { name: 'Rules' })
    expect(area).toContainElement(screen.getByRole('table'))
    expect(area).toHaveAttribute('tabindex', '0')
  })

  it('lets a compact table start its cells on one line', () => {
    render(
      <Table density="compact" rowAlign="top" aria-label="Entries">
        <TableBody>
          <TableRow>
            <TableCell>One</TableCell>
          </TableRow>
        </TableBody>
      </Table>
    )
    expect(screen.getByRole('table', { name: 'Entries' })).toHaveAttribute('data-row-align', 'top')
  })

  it('puts the sort mark before the text where a column ends, so the text stands on its values', () => {
    render(<TableSortButton align="end">Last email</TableSortButton>)
    expect(screen.getByRole('button', { name: 'Last email' })).toHaveAttribute('data-align', 'end')
    const css = readFileSync(path.resolve(process.cwd(), 'src/design-system/primitives/Table/Table.module.css'), 'utf8')
    expect(css).toMatch(/\.head\[data-numeric\] \.headSortMark,\s*\.headSort\[data-align='end'\] \.headSortMark\s*\{\s*order: -1;/)
  })

  it('shows the mark of an unsorted column only on hover and keyboard focus', () => {
    const css = readFileSync(path.resolve(process.cwd(), 'src/design-system/primitives/Table/Table.module.css'), 'utf8')
    expect(css).toMatch(/\.headSortMark\[data-direction='none'\]\s*\{[^}]*opacity: 0;/)
    expect(css).toMatch(/\.headSort:focus-visible \.headSortMark\s*\{\s*opacity: 1;/)
  })
})
