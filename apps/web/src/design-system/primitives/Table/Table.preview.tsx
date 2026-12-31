import { Checkbox } from '../Checkbox'
import {
  Table,
  TableBody,
  TableCaption,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from './Table'
import styles from './Table.module.css'
import { TableGroup } from './TableGroup'

export interface TablePreviewProps {
  caption: string
  titleHeader: string
  statusHeader: string
  rowTitle: string
  rowStatus: string
  dangerStatus: string
  emptyTitle: string
  emptyDescription: string
  emptyAction: React.ReactNode
}

export function TablePreview({
  caption,
  titleHeader,
  statusHeader,
  rowTitle,
  rowStatus,
  dangerStatus,
  emptyTitle,
  emptyDescription,
  emptyAction,
}: TablePreviewProps) {
  return (
    <div>
    <Table>
      <TableCaption>{caption}</TableCaption>
      <TableHeader>
        <TableRow>
          <TableHead sortDirection="ascending">
            <button type="button" className={styles.headSort}>
              {titleHeader}
            </button>
          </TableHead>
          <TableHead>{statusHeader}</TableHead>
        </TableRow>
      </TableHeader>
      <TableBody
        emptyColumnCount={2}
        emptyState={{
          state: 'empty',
          title: emptyTitle,
          description: emptyDescription,
          action: emptyAction,
        }}
      >
        <TableRow>
          <TableCell colSpan={2} variant="groupLabel">{titleHeader}</TableCell>
        </TableRow>
        <TableRow>
          <TableCell>{rowTitle}</TableCell>
          <TableCell>{rowStatus}</TableCell>
        </TableRow>
        <TableRow tone="danger">
          <TableCell>{rowTitle}</TableCell>
          <TableCell>{dangerStatus}</TableCell>
        </TableRow>
      </TableBody>
    </Table>
    {/* Boards v7 options (2026-12-03): quiet sticky header, compact rows, grouped card sections, row states. */}
    <div data-preview="table-v7" className={styles.previewBounded}>
      <Table appearance="quiet" density="compact" stickyHeader grouped>
        <TableCaption visuallyHidden>{caption}</TableCaption>
        <TableHeader>
          <TableRow>
            <TableHead>
              <Checkbox size="sm" aria-label={titleHeader} />
            </TableHead>
            <TableHead sortDirection="ascending">{titleHeader}</TableHead>
            <TableHead>{statusHeader}</TableHead>
          </TableRow>
        </TableHeader>
        <TableGroup label={rowStatus} count={2} columnCount={3} marker={<span className={styles.previewDot} aria-hidden="true" />}>
          <TableRow interactive>
            <TableCell>
              <Checkbox size="sm" aria-label={rowTitle} />
            </TableCell>
            <TableCell>{rowTitle}</TableCell>
            <TableCell>{rowStatus}</TableCell>
          </TableRow>
          <TableRow interactive selected>
            <TableCell>
              <Checkbox size="sm" aria-label={`${rowTitle} 2`} checked />
            </TableCell>
            <TableCell>{`${rowTitle} 2`}</TableCell>
            <TableCell>{rowStatus}</TableCell>
          </TableRow>
        </TableGroup>
        <TableGroup label={statusHeader} count={1} columnCount={3}>
          <TableRow interactive>
            <TableCell>
              <Checkbox size="sm" aria-label={`${rowTitle} 3`} />
            </TableCell>
            <TableCell>{`${rowTitle} 3`}</TableCell>
            <TableCell>{rowStatus}</TableCell>
          </TableRow>
        </TableGroup>
      </Table>
    </div>
    </div>
  )
}
