'use client'

import type { ReactNode } from 'react'
import { useTranslations } from 'next-intl'
import { ContactsV2HttpError } from '@/lib/api/contacts'
import { ContactsScopeChangedError } from '@/lib/queries/contacts'
import { LoadingRows, TextAction } from '../DetailBlocks'
import styles from '../../shared/contacts.module.css'
import linked from './linked.module.css'
import { STAMP, formatDisplayStamp } from '@/i18n/formats'

/** Card frame shared by the Core-backed linked collections on the Data and Relationships tabs. */
export function LinkedSection({
  title,
  meta,
  featureId,
  children,
}: {
  title: string
  meta?: ReactNode
  featureId: string
  children: ReactNode
}) {
  return (
    <section className={styles.slot} aria-label={title} data-feature-id={featureId}>
      <div className={styles.slotHeading}>
        <h2>{title}</h2>
        {meta ? <span className={styles.status}>{meta}</span> : null}
      </div>
      <div className={linked.text}>{children}</div>
    </section>
  )
}

interface ReadLike {
  error: unknown
  isPending: boolean
  isFetchNextPageError?: boolean
  refetch: () => unknown
  fetchNextPage?: () => unknown
}

/** Loading, forbidden, scope-change, and error states, stated the same way for every read. */
export function ReadStatus({ query, hasData }: { query: ReadLike; hasData: boolean }) {
  const t = useTranslations('crm.contactsV2.relations2')
  const base = useTranslations('crm.contactsV2')
  const { error } = query
  if (error instanceof ContactsScopeChangedError) return <p role="alert">{base('scopeChanged')}</p>
  if (error instanceof ContactsV2HttpError && (error.status === 403 || error.status === 401))
    return <p className={styles.muted}>{t('forbidden')}</p>
  if (error) {
    const retry = () => {
      if (query.isFetchNextPageError && query.fetchNextPage) void query.fetchNextPage()
      else void query.refetch()
    }
    return (
      <p role="alert">
        {hasData ? t('moreFailed') : t('loadFailed')}{' '}
        <TextAction onClick={retry}>{base('retry')}</TextAction>
      </p>
    )
  }
  if (query.isPending) return <LoadingRows label={t('loading')} />
  return null
}

export function formatDate(locale: string, value: string | null, withTime = false): string | null {
  if (!value) return null
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return value
  if (withTime) return formatDisplayStamp(locale, date, undefined, { style: STAMP.medium, plain: true })
  return new Intl.DateTimeFormat(locale, { dateStyle: 'medium' }).format(date)
}

/** Only in-app routes that exist in this Web build become links. */
export function internalHref(value: string | null | undefined): string | null {
  if (!value) return null
  return /^\/(?:contacts|companies|hats|projects|tasks)\/[0-9a-f-]{36}$/i.test(value) ||
    /^\/dam\?asset=[0-9a-f-]{36}$/i.test(value)
    ? value
    : null
}
