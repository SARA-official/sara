import { render } from '@testing-library/react'
import { describe, it } from 'vitest'

import { expectNoAxeViolations } from '../../../../test/a11y/axe'
import {
  Table,
  TableBody,
  TableCaption,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from './Table'

describe('Table accessibility', () => {
  it('exposes native table relationships and a keyboard sortable control', async () => {
    const { container } = render(
      <Table>
        <TableCaption>Records</TableCaption>
        <TableHeader>
          <TableRow>
            <TableHead sortDirection="none">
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
    await expectNoAxeViolations(container)
  })
})
