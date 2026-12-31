import { cn } from '../../utilities/cn'
import type { BasePrimitiveProps } from '../../primitives/_contract'

import styles from './MiniBars.module.css'

export interface MiniBarsRow {
  label: string
  value: number
  /** Formatted value shown at the end of the row. */
  text?: string
}

export interface MiniBarsProps extends BasePrimitiveProps {
  rows: readonly MiniBarsRow[]
}

/** Compact horizontal bars for two to five values. Bars are scaled to the largest value. */
export function MiniBars({ rows, className, 'data-testid': testId }: MiniBarsProps) {
  const max = Math.max(...rows.map((row) => row.value), 0) || 1
  return (
    <ul data-testid={testId} className={cn(styles.root, className)}>
      {rows.map((row) => (
        <li key={row.label} className={styles.row}>
          <span className={styles.label}>{row.label}</span>
          <span className={styles.track} aria-hidden="true">
            <span
              className={styles.bar}
              style={{ inlineSize: `${Math.max((row.value / max) * 100, 2)}%` }}
            />
          </span>
          <span className={styles.value}>{row.text ?? row.value}</span>
        </li>
      ))}
    </ul>
  )
}
