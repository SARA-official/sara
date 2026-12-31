'use client'

import { useLocale, useTimeZone, useTranslations } from 'next-intl'
import { DEFAULT_UI_LOCALE, isUiLocale } from '@/i18n/config'
import { formatDisplayDate } from '@/i18n/formats'
import type { DeletedMailSource } from '@/lib/api/assets'
import styles from './DamDeletedMailSources.module.css'

export function DamDeletedMailSources({ sources }: { sources?: DeletedMailSource[] }) {
  const t = useTranslations('dam')
  const rawLocale = useLocale()
  const locale = isUiLocale(rawLocale) ? rawLocale : DEFAULT_UI_LOCALE
  const timeZone = useTimeZone()
  if (!sources?.length) return null
  return (
    <span className={styles.sources}>
      {sources.map((source) => {
        const deletedAt = new Date(source.deleted_at)
        const subject = source.subject || t('desktop.linkedEmail')
        return (
          <span key={source.email_message_id}>
            {Number.isNaN(deletedAt.getTime())
              ? t('deletedMailSourceDateUnknown', { subject })
              : t('deletedMailSource', {
                  subject,
                  date: formatDisplayDate(locale, deletedAt, 'long', timeZone),
                })}
          </span>
        )
      })}
    </span>
  )
}
