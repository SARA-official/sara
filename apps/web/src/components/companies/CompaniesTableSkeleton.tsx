'use client'

import { useTranslations } from 'next-intl'
import { Skeleton } from '@/design-system'
import styles from './companies-list.module.css'

/** The list while its first rows load: mark, name and one fact per row, at the height of a real row. */
export function CompaniesTableSkeleton({ label, rows = 10 }: { label?: string; rows?: number }) {
  const t = useTranslations('crm.companiesIndex')
  return (
    <div className={styles.skeletons} role="status" aria-busy="true">
      <span className="sr-only">{label ?? t('loading')}</span>
      {Array.from({ length: rows }, (_, index) => (
        <span key={index} className={styles.skeletonRow}>
          <Skeleton />
          <Skeleton size="sm" className={styles.skeletonName} />
          <Skeleton size="xs" />
        </span>
      ))}
    </div>
  )
}
