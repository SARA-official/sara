import { Skeleton } from '@/design-system'
import styles from './objects.module.css'

/** Rows shaped like a list or table; the sentence stays available to assistive technology. */
export function ObjectLoading({ label, rows = 4 }: { label: string; rows?: number }) {
  return (
    <div role="status" aria-busy="true" className={styles.stack}>
      <span className="sr-only">{label}</span>
      {Array.from({ length: rows }, (_, index) => (
        <Skeleton key={index} />
      ))}
    </div>
  )
}
