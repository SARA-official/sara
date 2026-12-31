'use client'

import Link from 'next/link'
import { useLocale, useTranslations } from 'next-intl'
import { SaraIcon, type IconName } from '@/design-system'
import type { ContactsV2DetailRead } from '@/lib/api/contacts'
import type { ContactsLinkedRecordsPage } from '@/lib/api/contacts-activity'
import { sameRevision } from '@/lib/queries/contacts-relations'
import { useContactLinkedRecords } from '@/lib/queries/contacts-activity'
import { CountValue, DetailCard, TextAction } from '../DetailBlocks'
import { ReadStatus, formatDate } from './LinkedSection'
import { activityHref, chainCount, coverageNotes } from './activity-format'
import styles from '../detail.module.css'
import local from './data.module.css'

type LinkedRecord = ContactsLinkedRecordsPage['items'][number]

const ICONS: Record<string, IconName> = {
  company: 'entity.company',
  contact: 'entity.contact',
  person: 'entity.contact',
  initiative: 'entity.initiative',
  task: 'entity.task',
}
const KINDS = [
  'company',
  'contact',
  'person',
  'initiative',
  'task',
  'email_message',
  'email_thread',
  'asset',
  'calendar_event',
  'note',
] as const
const METHODS = [
  'deterministic',
  'user_created',
  'system_confirmed',
  'human_reviewed',
  'promoted_candidate',
] as const
const CONFIDENCE = ['high', 'medium', 'low'] as const

function listed<T extends string>(values: readonly T[], value: string | null): value is T {
  return value !== null && (values as readonly string[]).includes(value)
}

function RecordRow({ record }: { record: LinkedRecord }) {
  const t = useTranslations('crm.contactsV2.detail3.data')
  const locale = useLocale()
  const href = activityHref(record.target.href)
  const name = record.target.name?.trim() || t('recordUnnamed')
  const from = formatDate(locale, record.valid_from)
  const to = formatDate(locale, record.valid_to)
  const meta = [
    listed(KINDS, record.target.type) ? t(`recordKind.${record.target.type}`) : record.target.type,
    record.label ?? record.relationship_type,
    listed(METHODS, record.source_method) ? t(`recordMethod.${record.source_method}`) : null,
    listed(CONFIDENCE, record.confidence) ? t(`recordConfidence.${record.confidence}`) : null,
    from && to ? t('recordValidRange', { from, to }) : from ? t('recordValidFrom', { from }) : null,
    record.evidence_count ? t('recordEvidence', { count: record.evidence_count }) : null,
  ]
    .filter(Boolean)
    .join(' · ')
  return (
    <li className={styles.row}>
      <SaraIcon name={ICONS[record.target.type] ?? 'entity.file'} size="sm" decorative />
      <div className={styles.rowMain}>
        <p className={styles.rowTitle}>
          {href ? (
            <Link href={href} className={local.link}>
              {name}
            </Link>
          ) : (
            name
          )}
        </p>
        <p className={styles.rowMeta}>{meta}</p>
      </div>
    </li>
  )
}

/**
 * Records SARA derived or someone recorded as linked to the contact (`object_relationship`), with
 * origin, confidence and validity. Kept apart from the maintained relationships.
 */
export function ContactLinkedRecords({ read }: { read: ContactsV2DetailRead }) {
  const t = useTranslations('crm.contactsV2.detail3.data')
  const tr = useTranslations('crm.contactsV2.relations2')
  const id = read.data?.id ?? ''
  const readable = Boolean(read.data?.capability.read)
  const query = useContactLinkedRecords(read, id, readable)
  if (!readable) return null
  const all = query.data?.pages ?? []
  const pages = sameRevision(all)
  const first = pages[0]
  const last = pages[pages.length - 1]
  const items = pages.flatMap((page) => page.items)
  const notes = first ? coverageNotes(first.coverage.reason_codes, 'linkedRecords') : []
  const unresolved = last?.unresolved ?? []
  return (
    <DetailCard
      title={t('records')}
      count={first ? <CountValue count={chainCount(pages)} /> : undefined}
    >
      <p className={styles.muted}>{t('recordsIntro')}</p>
      <ReadStatus query={query} hasData={Boolean(first)} />
      {pages.length !== all.length ? <p role="alert">{tr('changedWhileLoading')}</p> : null}
      {items.length ? (
        <ul className={styles.rows}>
          {items.map((record) => (
            <RecordRow key={record.id} record={record} />
          ))}
        </ul>
      ) : null}
      {first && !items.length && first.count.relation === 'exact' && !unresolved.length ? (
        <p className={local.status}>{t('recordsNone')}</p>
      ) : null}
      {unresolved.length ? (
        <p className={local.status}>
          {t('recordsUnresolved', {
            list: unresolved
              .map((entry) =>
                t('recordsUnresolvedEntry', {
                  count: entry.count,
                  kind: listed(KINDS, entry.object_type)
                    ? t(`recordKind.${entry.object_type}`)
                    : entry.object_type,
                })
              )
              .join(', '),
          })}
        </p>
      ) : null}
      {notes.map((key) => (
        <p key={key} className={local.status}>
          {t(key)}
        </p>
      ))}
      {query.hasNextPage && pages.length === all.length ? (
        <TextAction
          className={local.more}
          loading={query.isFetchingNextPage}
          onClick={() => void query.fetchNextPage()}
        >
          {t('recordsLoadMore')}
        </TextAction>
      ) : null}
    </DetailCard>
  )
}
