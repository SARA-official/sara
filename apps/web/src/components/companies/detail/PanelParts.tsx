import { Skeleton } from '@/design-system'
import styles from './detail-panels.module.css'

/** Placeholder rows while a panel reads its list; the sentence is for screen readers only. */
export function PanelLoading({ label, rows = 3 }: { label: string; rows?: number }) {
  return (
    <div className={styles.loading} role="status" aria-busy="true">
      <span className="sr-only">{label}</span>
      {Array.from({ length: rows }, (_, index) => (
        <span key={index} className={styles.loadingRow}>
          <Skeleton size="sm" className={styles.loadingTitle} />
          <Skeleton size="xs" className={styles.loadingText} />
        </span>
      ))}
    </div>
  )
}

/** The named parts of a plan whose content is not connected yet. */
export function PlanSections({ label, titles }: { label: string; titles: readonly string[] }) {
  return (
    <ul className={styles.planSections} aria-label={label}>
      {titles.map((title) => (
        <li key={title}>{title}</li>
      ))}
    </ul>
  )
}

/** A card title with its count right behind it, for cards whose end of the line holds buttons. */
export function CountedTitle({ title, count }: { title: string; count: number }) {
  return (
    <>
      {title} <span className={styles.titleCount}>{count}</span>
    </>
  )
}
