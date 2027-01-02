'use client'

import { useState } from 'react'
import Link from 'next/link'
import { useLocale, useTranslations } from 'next-intl'
import { Button, type IconName, SaraIcon } from '@/design-system'
import type { ContactsV2CommunicationSection } from '@/lib/api/contacts'
import type { CommunicationReply } from '@/lib/api/contacts-communication'
import type { ContactsAuthIdentity } from '@/lib/queries/contacts'
import { useContactCommunicationList } from '@/lib/queries/contacts-communication'
import type { CommunicationCountFilters } from '@/lib/queries/contacts-relations'
import { requestContactCompose } from '../ContactComposeEntry'
import { CountValue, LoadingRows, TextAction } from '../DetailBlocks'
import styles from '../detail.module.css'
import css from './communication.module.css'
import { STAMP, formatDisplayStamp } from '@/i18n/formats'

/** Why Core could not read the source at all; decided once by the tab from the messages count. */
export type CommunicationUnknownState = 'noMailbox' | 'noAddress' | 'unknown'

const ICONS: Record<ContactsV2CommunicationSection, IconName> = {
  messages: 'entity.email',
  threads: 'entity.thread',
  workstreams: 'entity.project',
  cohorts: 'navigation.contacts',
  connections: 'entity.contact',
}

/**
 * Answering a row: Core's reply context when it allows one, otherwise its reason in words, never
 * a dead button. `blocked` is why nothing can be written to this contact at all (from Core's
 * compose capability); it is said once above the list instead of on every row.
 */
function ReplyAction({
  reply,
  blocked,
  contactId,
  onUnavailable,
}: {
  reply: CommunicationReply | null | undefined
  blocked: boolean
  contactId: string
  onUnavailable: () => void
}) {
  const tc = useTranslations('crm.contactsV2.detail3.communication')
  if (!reply || blocked) return null
  if (!reply.available || !reply.thread_id) {
    return (
      <>
        {' · '}
        <span className={css.replyReason}>
          {tc(`reply.reason.${reply.reason_code ?? 'unknown'}`)}
        </span>
      </>
    )
  }
  const threadId = reply.thread_id
  return (
    <>
      {' · '}
      <TextAction
        aria-label={tc('reply.label', { subject: reply.subject || tc('reply.noSubject') })}
        onClick={() => {
          const opened = requestContactCompose({
            contactId,
            reply: {
              messageId: reply.message_id,
              threadId,
              subject: reply.subject,
              to: reply.to,
              accountId: reply.account_id,
            },
          })
          if (!opened) onUnavailable()
        }}
      >
        {tc('reply.action')}
      </TextAction>
    </>
  )
}

/**
 * One collection's cursor-backed list: rows, Core's count for the same filter, and "load more".
 * Mounted only while its disclosure is open, so a closed section costs no list read.
 */
export function CommunicationSectionList({
  identity,
  contactId,
  section,
  filters,
  enabled,
  unknownState,
  composeBlocked = null,
}: {
  identity: ContactsAuthIdentity | null
  contactId: string
  section: ContactsV2CommunicationSection
  filters: CommunicationCountFilters
  enabled: boolean
  unknownState: CommunicationUnknownState | null
  /** Why nothing can be written to this contact (Core's compose capability), if so. */
  composeBlocked?: string | null
}) {
  const t = useTranslations('crm.contactsV2.communication')
  const tc = useTranslations('crm.contactsV2.detail3.communication')
  const locale = useLocale()
  const [composerMissing, setComposerMissing] = useState(false)
  const { probe, read } = useContactCommunicationList(
    identity,
    contactId,
    { section, perspective: 'personal', ...filters, limit: 25 },
    enabled
  )
  const pages = enabled ? (read.data?.pages ?? []) : []
  const first = pages[0] ?? probe.data
  const last = pages[pages.length - 1]
  const revision = first?.data?.page_info.dataset_revision
  const rows = pages
    .filter((page) => page.data?.page_info.dataset_revision === revision)
    .flatMap((page) => page.data?.items ?? [])
  const hasMore = Boolean(last?.data?.page_info.has_more)
  const revisionChanged = Boolean(
    first?.data &&
    last?.data &&
    first.data.page_info.dataset_revision !== last.data.page_info.dataset_revision
  )
  const failed = probe.isError || read.isError
  const dateFormat = new Intl.DateTimeFormat(locale, {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
  })

  if (!enabled) return null
  if (failed) {
    return (
      <p role="alert" className={css.listNote}>
        {t('error')}{' '}
        <TextAction onClick={() => void (probe.isError ? probe.refetch() : read.refetch())}>
          {t('retry')}
        </TextAction>
      </p>
    )
  }
  if (!first) {
    return <LoadingRows label={t('loading')} />
  }
  if (first.data === null) {
    return (
      <p className={css.listNote}>
        {unknownState === 'noAddress'
          ? tc('list.noAddress')
          : unknownState === 'noMailbox' || first.scope.account_ids.length === 0
            ? tc('list.noMailbox')
            : tc('list.unknown')}
      </p>
    )
  }
  const count = first.data.count
  const answerable = section === 'messages' || section === 'threads'
  const untitled =
    section === 'workstreams'
      ? tc('list.untitledWorkstream')
      : section === 'cohorts'
        ? tc('list.untitledCohort')
        : t('untitled')

  return (
    <div>
      {section === 'cohorts' ? <p className={css.listNote}>{tc('list.cohortsDerived')}</p> : null}
      {section === 'workstreams' ? (
        <p className={css.listNote}>{tc('list.workstreamsDerived')}</p>
      ) : null}
      {section === 'connections' ? (
        <p className={css.listNote}>{tc('list.connectionsDerived')}</p>
      ) : null}
      {!rows.length && count.relation === 'exact' && count.value === 0 ? (
        <p className={css.listNote}>{tc(`list.empty.${section}`)}</p>
      ) : null}
      {answerable && rows.length > 0 && composeBlocked ? (
        <p className={css.listNote}>{tc('reply.blocked', { reason: composeBlocked })}</p>
      ) : null}
      {composerMissing ? (
        <p role="alert" className={css.listNote}>
          {tc('reply.composerMissing')}
        </p>
      ) : null}
      {rows.length ? (
        <ol className={`${styles.rows} ${css.listRows}`}>
          {rows.map((item) => (
            <li key={`${item.kind}:${item.id}`} className={styles.row}>
              <SaraIcon name={ICONS[section]} size="sm" decorative />
              <div className={styles.rowMain}>
                <p className={styles.rowTitle}>{item.subject ?? untitled}</p>
                <p className={styles.rowMeta}>
                  {[
                    section === 'messages' ? t(`direction.${item.direction}`) : null,
                    section !== 'messages' && item.message_count_in_scope !== undefined
                      ? t('filteredMessages', { count: item.message_count_in_scope })
                      : null,
                    item.message_count_total != null
                      ? t('lifetimeMessages', { count: item.message_count_total })
                      : null,
                  ]
                    .filter(Boolean)
                    .join(' · ')}
                  {item.evidence_href?.startsWith('/') && !item.evidence_href.startsWith('//') ? (
                    <>
                      {' · '}
                      <TextAction asChild>
                        <Link href={item.evidence_href}>
                          {item.evidence_kind === 'contact'
                            ? tc('openContact')
                            : item.evidence_kind === 'latest_message'
                              ? tc('openLatest')
                              : t('openOriginal')}
                        </Link>
                      </TextAction>
                    </>
                  ) : null}
                  {answerable ? (
                    <ReplyAction
                      reply={item.reply}
                      blocked={Boolean(composeBlocked)}
                      contactId={contactId}
                      onUnavailable={() => setComposerMissing(true)}
                    />
                  ) : null}
                </p>
              </div>
              <time
                className={styles.rowWhen}
                dateTime={item.occurred_at}
                title={formatDisplayStamp(locale, item.occurred_at, undefined, { style: STAMP.full, plain: true })}
              >
                {dateFormat.format(new Date(item.occurred_at))}
              </time>
            </li>
          ))}
        </ol>
      ) : null}
      <div className={css.listFoot}>
        <span data-testid="communication-count">
          {tc.rich('list.summary', {
            shown: rows.length,
            total: () => <CountValue count={count} />,
          })}
        </span>
        {count.relation === 'lower_bound' ? <span>{tc('list.lowerBound')}</span> : null}
        {revisionChanged ? (
          <span role="alert">{t('revisionChanged')}</span>
        ) : hasMore ? (
          <Button
            variant="neutral"
            size="sm"
            loading={read.isFetchingNextPage}
            onClick={() => void read.fetchNextPage()}
          >
            {t('loadMore')}
          </Button>
        ) : null}
      </div>
    </div>
  )
}
