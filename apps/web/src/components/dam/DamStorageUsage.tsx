'use client'

import { useFormatter, useTranslations } from 'next-intl'
import { useQuery } from '@tanstack/react-query'
import { assetsAPI } from '@/lib/api/assets'
import styles from './DamStorageUsage.module.css'

const GB = 1024 ** 3

/** "Speicher": what the workspace's files use of its storage quota. Absent while it is unknown. */
export function DamStorageUsage() {
  const t = useTranslations('dam.storage')
  const format = useFormatter()
  const usage = useQuery({
    queryKey: ['dam-storage-usage'],
    queryFn: () => assetsAPI.getStorageUsage(),
    staleTime: 60_000,
    retry: false,
  })
  const data = usage.data
  if (!data || !(data.limit_bytes > 0)) return null
  const share = Math.min(1, data.stored_bytes / data.limit_bytes)
  const amount = (bytes: number) =>
    bytes >= GB
      ? format.number(bytes / GB, { maximumFractionDigits: 1 }) + ' GB'
      : format.number(bytes / 1024 ** 2, { maximumFractionDigits: 0 }) + ' MB'
  const label = t('used', { used: amount(data.stored_bytes), limit: amount(data.limit_bytes) })
  return (
    <div className={styles.root} role="group" aria-label={t('title')}>
      <div className={styles.head}>
        <span>{t('title')}</span>
        <span>{label}</span>
      </div>
      <div
        role="meter"
        aria-label={label}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={Math.round(share * 100)}
        className={styles.track}
      >
        <div
          className={styles.fill}
          style={{ width: `${Math.max(share * 100, share > 0 ? 2 : 0)}%` }}
        />
      </div>
    </div>
  )
}
