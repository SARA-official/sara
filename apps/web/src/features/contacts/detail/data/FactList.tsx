import type { ReactNode } from 'react'
import styles from '../detail.module.css'
import local from './data.module.css'

export interface FactRow {
  /** Needed when labels repeat, e.g. two email addresses. */
  key?: string
  label: ReactNode
  /** `null` shows the fallback muted; never an invented value. */
  value: ReactNode | null
  fallback?: ReactNode
}

/**
 * The shared `.facts` grid with keys that survive repeated labels, stacking label over value
 * when the card is narrow.
 */
export function FactList({ rows }: { rows: FactRow[] }) {
  return (
    <dl className={`${styles.facts} ${local.stack}`}>
      {rows.map((row, index) => (
        <div key={row.key ?? `${index}`} style={{ display: 'contents' }}>
          <dt>{row.label}</dt>
          <dd data-empty={row.value === null || undefined}>{row.value ?? row.fallback ?? '—'}</dd>
        </div>
      ))}
    </dl>
  )
}
