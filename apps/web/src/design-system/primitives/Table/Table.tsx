import * as React from 'react'

import { SaraIcon } from '../../icons/SaraIcon'
import { cn } from '../../utilities/cn'
import { EmptyState, type EmptyStateProps } from '../EmptyState'
import type { BasePrimitiveProps } from '../_contract'

import styles from './Table.module.css'

export interface TableProps
  extends BasePrimitiveProps, React.TableHTMLAttributes<HTMLTableElement> {
  containerClassName?: string
  /**
   * Boards v7 options (2026-12-03); defaults keep the existing table.
   * `appearance="quiet"`: header labels 11.5 px / 600 in the muted text colour on the page background
   * (no subtle fill), one hairline rule under the 34 px header row.
   */
  appearance?: 'default' | 'quiet'
  /**
   * `compact`: 42 px body rows, cells centred vertically, 12 px between columns. `dense`: the same with 32 px rows, for
   * number tables without a control in the row (operator pages); a row that opens something is 44 px on touch.
   */
  density?: 'default' | 'compact' | 'dense'
  /** `top`: rows of running text start on one line, with room over and under them. Default follows the density. */
  rowAlign?: 'top'
  /**
   * The header row stays at the top while the rows scroll. The table's own container then scrolls in
   * both directions, so give it a bounded height (its parent's height; the container takes 100 %).
   */
  stickyHeader?: boolean
  /**
   * Accessible name of the scroll area. Set it when the rows scroll inside the table (`stickyHeader`, a bounded height):
   * the area then takes the keyboard focus, so arrows, Page Down and End move it.
   */
  scrollLabel?: string
  /** Body sections are `TableGroup`s drawn as separate white cards (border, 12 px radius) under a group line. */
  grouped?: boolean
}

export const Table = React.forwardRef<HTMLTableElement, TableProps>(
  (
    { className, containerClassName, appearance = 'default', density = 'default', rowAlign, stickyHeader = false, scrollLabel, grouped = false, ...props },
    ref
  ) => (
    <div
      className={cn(styles.scrollContainer, containerClassName)}
      data-table-scroll-container="true"
      data-sticky-header={stickyHeader || undefined}
      {...(scrollLabel ? { role: 'region', 'aria-label': scrollLabel, tabIndex: 0 } : null)}
    >
      <table
        {...props}
        ref={ref}
        data-appearance={appearance === 'quiet' ? 'quiet' : undefined}
        data-row-density={density === 'default' ? undefined : 'compact'}
        data-row-step={density === 'dense' ? 'dense' : undefined}
        data-row-align={rowAlign}
        data-sticky-header={stickyHeader || undefined}
        data-grouped={grouped || undefined}
        className={cn(styles.table, className)}
      />
    </div>
  )
)
Table.displayName = 'Table'

export const TableHeader = React.forwardRef<
  HTMLTableSectionElement,
  React.HTMLAttributes<HTMLTableSectionElement>
>(({ className, ...props }, ref) => (
  <thead {...props} ref={ref} className={cn(styles.header, className)} />
))
TableHeader.displayName = 'TableHeader'

/**
 * `emptyState` and `emptyColumnCount` belong together: with them a body without rows draws the empty state inside the
 * table. Leave both out when the caller shows its own empty surface instead of the table.
 */
export type TableBodyProps = React.HTMLAttributes<HTMLTableSectionElement> & {
  children?: React.ReactNode
} & (
    | { emptyState: EmptyStateProps; emptyColumnCount: number }
    | { emptyState?: undefined; emptyColumnCount?: undefined }
  )

function hasRenderableRows(children: React.ReactNode): boolean {
  return React.Children.toArray(children).some((child) => {
    if (
      React.isValidElement<{ children?: React.ReactNode }>(child) &&
      child.type === React.Fragment
    ) {
      return hasRenderableRows(child.props.children)
    }
    return true
  })
}

export const TableBody = React.forwardRef<HTMLTableSectionElement, TableBodyProps>(
  ({ className, children, emptyState, emptyColumnCount, ...props }, ref) => {
    const hasRows = emptyState === undefined || hasRenderableRows(children)
    return (
      <tbody {...props} ref={ref} className={cn(styles.body, className)}>
        {hasRows ? (
          children
        ) : (
          <tr>
            <td className={styles.emptyCell} colSpan={emptyColumnCount}>
              <EmptyState {...emptyState!} />
            </td>
          </tr>
        )}
      </tbody>
    )
  }
)
TableBody.displayName = 'TableBody'

export const TableFooter = React.forwardRef<
  HTMLTableSectionElement,
  React.HTMLAttributes<HTMLTableSectionElement>
>(({ className, ...props }, ref) => (
  <tfoot {...props} ref={ref} className={cn(styles.footer, className)} />
))
TableFooter.displayName = 'TableFooter'

export interface TableRowProps extends React.HTMLAttributes<HTMLTableRowElement> {
  /** The row opens something on click: pointer cursor and the quiet hover fill (Boards v7, 2026-12-03). */
  interactive?: boolean
  /** Selected or opened row: the pale teal row fill (Boards v7). Pair it with a checked row Checkbox. */
  selected?: boolean
  /** Draws attention to a row with an operational failure. Pair with text that names the state. */
  tone?: 'default' | 'danger'
}

export const TableRow = React.forwardRef<HTMLTableRowElement, TableRowProps>(
  ({ className, interactive = false, selected = false, tone = 'default', ...props }, ref) => (
    <tr
      {...props}
      ref={ref}
      data-interactive={interactive || undefined}
      data-selected={selected || undefined}
      data-tone={tone === 'danger' ? tone : undefined}
      className={cn(styles.row, className)}
    />
  )
)
TableRow.displayName = 'TableRow'

export interface TableSortButtonProps
  extends Omit<React.ButtonHTMLAttributes<HTMLButtonElement>, 'type'> {
  /** The current order of this column; `none` or absent when another column sorts. */
  sortDirection?: 'ascending' | 'descending' | 'none'
  /** `end` for an end aligned column: the mark stands before the text, which then ends on the values. */
  align?: 'start' | 'end'
}

/**
 * The label of a sortable column. `TableHead onSort` draws it for you; use it directly only in a grid that is a table
 * by role (`role="columnheader"`), and set `aria-sort` on that cell.
 */
export const TableSortButton = React.forwardRef<HTMLButtonElement, TableSortButtonProps>(
  ({ children, className, sortDirection = 'none', align = 'start', ...props }, ref) => (
    <button
      {...props}
      ref={ref}
      type="button"
      data-align={align === 'end' ? 'end' : undefined}
      className={cn(styles.headSort, className)}
    >
      <span>{children}</span>
      <span className={styles.headSortMark} data-direction={sortDirection} aria-hidden="true">
        <SaraIcon name={sortDirection === 'none' ? 'action.sort' : 'action.expand'} size="xs" decorative />
      </span>
    </button>
  )
)
TableSortButton.displayName = 'TableSortButton'

export interface TableHeadProps extends React.ThHTMLAttributes<HTMLTableCellElement> {
  sortDirection?: 'ascending' | 'descending' | 'none'
  /** Makes the header a sort button (plain text look, direction mark). The caller owns the order. */
  onSort?: () => void
  /** Number column: end aligned. Set it on the head and on its cells. */
  numeric?: boolean
  /** The column stays while the others scroll sideways. The caller sets the offset (`left` / `right`) inline. */
  pinned?: 'start' | 'end'
}

export const TableHead = React.forwardRef<HTMLTableCellElement, TableHeadProps>(
  ({ children, className, numeric = false, onSort, pinned, sortDirection, scope = 'col', ...props }, ref) => (
    <th
      {...props}
      ref={ref}
      scope={scope}
      aria-sort={sortDirection}
      data-pinned={pinned}
      data-numeric={numeric || undefined}
      className={cn(styles.head, className)}
    >
      {onSort ? (
        <TableSortButton sortDirection={sortDirection} onClick={onSort}>
          {children}
        </TableSortButton>
      ) : (
        children
      )}
    </th>
  )
)
TableHead.displayName = 'TableHead'

export const TableCell = React.forwardRef<
  HTMLTableCellElement,
  React.TdHTMLAttributes<HTMLTableCellElement> & {
    variant?: 'default' | 'groupLabel'
    /** Number cell: end aligned, tabular figures, no wrap. */
    numeric?: boolean
    /** Same as on `TableHead`. */
    pinned?: 'start' | 'end'
  }
>(({ className, numeric = false, pinned, variant = 'default', ...props }, ref) => (
  <td
    {...props}
    ref={ref}
    data-variant={variant === 'groupLabel' ? variant : undefined}
    data-numeric={numeric || undefined}
    data-pinned={pinned}
    className={cn(styles.cell, className)}
  />
))
TableCell.displayName = 'TableCell'

export interface TableCaptionProps extends React.HTMLAttributes<HTMLTableCaptionElement> {
  visuallyHidden?: boolean
}

export const TableCaption = React.forwardRef<HTMLTableCaptionElement, TableCaptionProps>(
  ({ className, visuallyHidden = false, ...props }, ref) => (
    <caption
      {...props}
      ref={ref}
      className={cn(styles.caption, visuallyHidden && styles.visuallyHidden, className)}
    />
  )
)
TableCaption.displayName = 'TableCaption'

