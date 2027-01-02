'use client'

import Link from 'next/link'
import { useFormatter, useTranslations } from 'next-intl'
import { SaraIcon } from '@/design-system'
import { ContactsV2HttpError } from '@/lib/api/contacts'
import {
  ContactsScopeChangedError,
  useContactsV2Communication,
  type ContactsAuthIdentity,
} from '@/lib/queries/contacts'
import { contactOverviewMessagesQuery } from '@/lib/queries/contacts/read-keys'
import { CountValue, DetailCard, LoadingRows, TextAction } from '../DetailBlocks'
import { useMailWindow } from '../../shared/MailWindow'
import styles from '../detail.module.css'
import { STAMP, formatDisplayStamp } from '@/i18n/formats'

const PREVIEW = 4

/** The newest direct messages as a labelled top-4 preview; the full list lives on Communication. */
export function ContactLastEmails({
  contactId,
  identity,
}: {
  contactId: string
  identity: ContactsAuthIdentity | null
}) {
  const t = useTranslations('crm.contactsV2')
  const to = useTranslations('crm.contactsV2.detail3.overview')
  const communication = useTranslations('crm.contactsV2.communication')
  const format = useFormatter()
  const { probe, read } = useContactsV2Communication(
    identity,
    contactId,
    contactOverviewMessagesQuery
  )
  const scopeChanged =
    probe.error instanceof ContactsScopeChangedError ||
    read.error instanceof ContactsScopeChangedError
  const forbidden =
    (probe.error instanceof ContactsV2HttpError && probe.error.status === 403) ||
    (read.error instanceof ContactsV2HttpError && read.error.status === 403)
  const response = scopeChanged || forbidden ? null : (read.data?.pages[0] ?? probe.data)
  const data = response?.data
  // The card's count is a mail number: it never stands without the period it holds for (D2).
  const mailWindow = useMailWindow(response?.coverage.mail)
  const failed = Boolean(probe.error || read.error)
  const now = new Date()
  const allTraffic = (
    <TextAction asChild>
      <Link href={`/contacts/${encodeURIComponent(contactId)}?tab=communication`}>
        {t('overview.allTraffic')}
      </Link>
    </TextAction>
  )
  const items = data?.items.slice(0, PREVIEW) ?? []
  const verifiedEmpty =
    response?.coverage.quality === 'complete' &&
    data?.count.relation === 'exact' &&
    data.count.value === 0

  return (
    <DetailCard
      title={to('lastEmailsTitle')}
      count={data ? <CountValue count={data.count} /> : null}
      meta={
        mailWindow
          ? mailWindow.claim
          : response && response.coverage.quality !== 'complete'
            ? t(`quality.${response.coverage.quality}`)
            : undefined
      }
      action={allTraffic}
    >
      {scopeChanged ? (
        <p className={styles.muted} role="alert">
          {t('scopeChanged')}
        </p>
      ) : forbidden ? (
        <p className={styles.muted}>{t('forbidden')}</p>
      ) : (
        <>
          {failed ? (
            <p className={styles.muted} role="alert">
              {response ? t('refreshError') : t('readError')}{' '}
              <TextAction
                onClick={() => {
                  void probe.refetch()
                  if (probe.data) void read.refetch()
                }}
              >
                {t('retry')}
              </TextAction>
            </p>
          ) : null}
          {!response && !failed ? <LoadingRows label={t('loading')} /> : null}
          {response && !data ? <p className={styles.muted}>{to('mailUnknown')}</p> : null}
          {verifiedEmpty ? <p className={styles.muted}>{t('overview.noEmails')}</p> : null}
          {items.length ? (
            <ol className={styles.rows}>
              {items.map((item) => {
                const inbound = item.direction === 'inbound'
                const href =
                  item.evidence_href?.startsWith('/') && !item.evidence_href.startsWith('//')
                    ? item.evidence_href
                    : null
                const when = new Date(item.occurred_at)
                return (
                  <li key={item.id} className={styles.row}>
                    <SaraIcon
                      name={inbound ? 'status.lastInbound' : 'status.lastOutbound'}
                      size="sm"
                      decorative
                    />
                    <div className={styles.rowMain}>
                      <p className={styles.rowTitle}>
                        {href ? (
                          <Link href={href}>{item.subject ?? communication('untitled')}</Link>
                        ) : (
                          (item.subject ?? communication('untitled'))
                        )}
                      </p>
                      <p className={styles.rowMeta}>
                        {communication(`direction.${item.direction}`)}
                      </p>
                    </div>
                    <time
                      className={styles.rowWhen}
                      dateTime={item.occurred_at}
                      title={formatDisplayStamp(null, when, undefined, { style: STAMP.medium, plain: true })}
                    >
                      {format.relativeTime(when, now)}
                    </time>
                  </li>
                )
              })}
            </ol>
          ) : null}
          {data && data.items.length > PREVIEW ? (
            <p className={styles.rowFoot}>
              {t('overview.shown', { count: PREVIEW })} · {allTraffic}
            </p>
          ) : null}
        </>
      )}
    </DetailCard>
  )
}
