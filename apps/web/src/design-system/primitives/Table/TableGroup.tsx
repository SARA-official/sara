'use client'

import * as React from 'react'

import { SaraIcon } from '../../icons/SaraIcon'
import { cn } from '../../utilities/cn'

import styles from './Table.module.css'

export interface TableGroupProps extends Omit<React.HTMLAttributes<HTMLTableSectionElement>, 'title'> {
  /** Group name (13.5 px / 600). */
  label: React.ReactNode
  /** Number of rows in the group, shown muted after the name. */
  count?: React.ReactNode
  /** A leading mark after the chevron: a status dot or an `Avatar size="2xs"`. */
  marker?: React.ReactNode
  /** Number of columns, so the group line spans the table. */
  columnCount: number
  open?: boolean
  defaultOpen?: boolean
  onOpenChange?: (open: boolean) => void
  /** Accessible name of the toggle when the label alone is not enough. */
  toggleLabel?: string
  children?: React.ReactNode
}

/**
 * One group of a grouped table (Boards v7 list, 2026-12-03): a group line (chevron, marker, name, count) on the
 * page background, then its rows as a separate white card. Use inside `<Table grouped>`; it is a `<tbody>`.
 */
export const TableGroup = React.forwardRef<HTMLTableSectionElement, TableGroupProps>(
  (
    { className, label, count, marker, columnCount, open, defaultOpen = true, onOpenChange, toggleLabel, children, ...props },
    ref
  ) => {
    const [innerOpen, setInnerOpen] = React.useState(defaultOpen)
    const isOpen = open ?? innerOpen
    const toggle = () => {
      if (open === undefined) setInnerOpen(!isOpen)
      onOpenChange?.(!isOpen)
    }
    return (
      <tbody {...props} ref={ref} data-state={isOpen ? 'open' : 'closed'} className={cn(styles.group, className)}>
        <tr className={styles.groupLine}>
          <th scope="rowgroup" colSpan={columnCount} className={styles.groupLineCell}>
            <button
              type="button"
              className={styles.groupToggle}
              aria-expanded={isOpen}
              aria-label={toggleLabel}
              onClick={toggle}
            >
              <span className={styles.groupChevron} data-open={isOpen || undefined}>
                <SaraIcon name="action.collapse" size="xs" decorative />
              </span>
              {marker ?? null}
              <span className={styles.groupLabel}>{label}</span>
              {count !== undefined ? <span className={styles.groupCount}>{count}</span> : null}
            </button>
          </th>
        </tr>
        {isOpen ? children : null}
      </tbody>
    )
  }
)
TableGroup.displayName = 'TableGroup'
