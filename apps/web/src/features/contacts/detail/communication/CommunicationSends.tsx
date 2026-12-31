'use client'

import { useId } from 'react'
import { useFormatter, useTranslations } from 'next-intl'
import { Button, Card, SaraIcon } from '@/design-system'
import { OUTBOUND_OPEN_STATES, type OutboundSendStatus } from '@/lib/api/outbound'
import { useOutboundOpenSends } from '@/lib/queries/outbound'
import { deliveryErrorKey } from '@/features/communication/compose/composer-state'
import { requestContactCompose } from '../ContactComposeEntry'
import { TextAction } from '../DetailBlocks'
import styles from '../detail.module.css'
import css from './communication.module.css'

/**
 * The contact's sends that are not finished yet — queued, being sent, failed or with an uncertain
 * delivery — with Core's exact count per state. Each opens the composer on its delivery panel,
 * where Core's commands (cancel, retry, reconcile, edit again) live. Nothing is shown while there
 * are none; a failed read says so instead of pretending there are none.
 */
export function CommunicationSends({
  contactId,
  contactName,
}: {
  contactId: string
  contactName: string
}) {
  const t = useTranslations('crm.contactsV2.detail3.communication.sends')
  const tc = useTranslations('crm.contactsV2.compose')
  const format = useFormatter()
  const headingId = useId()
  const sends = useOutboundOpenSends(contactId)
  const pages = sends.data?.pages ?? []
  const first = pages[0]
  const seen = new Set<string>()
  const rows = pages
    .flatMap((page) => page.items)
    .filter((item) => (seen.has(item.id) ? false : (seen.add(item.id), true)))
  const total = pages.at(-1)?.total ?? first?.total ?? 0

  if (sends.isError && !first) {
    return (
      <p role="alert" className={css.alert}>
        {t('failed')} <TextAction onClick={() => void sends.refetch()}>{t('retry')}</TextAction>
      </p>
    )
  }
  if (!first || total === 0) return null

  const counts = first.counts
  const summary = counts
    ? OUTBOUND_OPEN_STATES.filter((state) => counts[state] > 0)
        .map((state) => t(`count.${state}`, { count: counts[state] }))
        .join(' · ')
    : null
  const open = (send: OutboundSendStatus) => {
    if (!send.draft_id) return
    requestContactCompose({
      contactId,
      draftId: send.draft_id,
      send: { id: send.id, state: send.state },
    })
  }

  return (
    <Card role="region" className={css.sends} aria-labelledby={headingId}>
      <div className={css.trafficHead}>
        <h2 id={headingId} className={styles.cardTitle}>
          {t('title', { name: contactName })}
        </h2>
        {summary ? <p className={css.scopeLine}>{summary}</p> : null}
      </div>
      <ol className={`${styles.rows} ${css.listRows}`}>
        {rows.map((send) => (
          <li key={send.id} className={styles.row}>
            <SaraIcon
              name={
                send.state === 'failed' || send.state === 'delivery_unknown'
                  ? 'status.warning'
                  : 'action.send'
              }
              size="sm"
              decorative
            />
            <div className={styles.rowMain}>
              <p className={styles.rowTitle}>{send.subject.trim() || tc('drafts.noSubject')}</p>
              <p className={styles.rowMeta}>
                <span className={css.sendState} data-state={send.state}>
                  {tc(`delivery.${send.state}`)}
                </span>
                {send.recipients.to.length
                  ? ` · ${t('to', {
                      recipients: send.recipients.to.map((item) => item.email).join(', '),
                    })}`
                  : ''}
                {send.error ? ` · ${tc(deliveryErrorKey(send.error.code))}` : ''}
                {send.draft_id ? (
                  <>
                    {' · '}
                    <TextAction onClick={() => open(send)}>{t('open')}</TextAction>
                  </>
                ) : null}
              </p>
            </div>
            <time className={styles.rowWhen} dateTime={send.updated_at}>
              {format.dateTime(new Date(send.updated_at), { dateStyle: 'medium' })}
            </time>
          </li>
        ))}
      </ol>
      <div className={css.listFoot}>
        <span>{t('shown', { shown: rows.length, total })}</span>
        {sends.hasNextPage ? (
          <Button
            variant="neutral"
            size="sm"
            loading={sends.isFetchingNextPage}
            onClick={() => void sends.fetchNextPage()}
          >
            {t('more')}
          </Button>
        ) : null}
        {sends.isError ? <span role="alert">{t('failed')}</span> : null}
      </div>
    </Card>
  )
}
