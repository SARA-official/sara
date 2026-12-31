'use client'

import { useState } from 'react'
import Link from 'next/link'
import { useLocale, useTranslations } from 'next-intl'
import { SaraIcon } from '@/design-system'
import type { ContactsV2DetailRead } from '@/lib/api/contacts'
import type { ContactsEmailDocumentsPage } from '@/lib/api/contacts-activity'
import { sameRevision } from '@/lib/queries/contacts-relations'
import { useContactEmailDocuments } from '@/lib/queries/contacts-activity'
import { MailWindow } from '../../shared/MailWindow'
import { CountValue, TextAction } from '../DetailBlocks'
import { ReadStatus, formatDate } from './LinkedSection'
import { activityHref, chainCount, coverageNotes } from './activity-format'
import styles from '../detail.module.css'
import local from './data.module.css'

type Attachment = ContactsEmailDocumentsPage['items'][number]

const DAM_STATES = ['pending', 'failed', 'skipped'] as const

/** "PDF" from the file name when it has a short extension, else the recorded media type. */
function kindOf(attachment: Attachment): string | null {
  const extension = /\.([a-z0-9]{2,5})$/i.exec(attachment.filename)?.[1]
  return extension ? extension.toUpperCase() : attachment.mime
}

export function formatBytes(locale: string, bytes: number | null): string | null {
  if (bytes === null) return null
  const unit = bytes >= 1024 * 1024 ? 'megabyte' : bytes >= 1024 ? 'kilobyte' : 'byte'
  const value =
    unit === 'megabyte' ? bytes / (1024 * 1024) : unit === 'kilobyte' ? bytes / 1024 : bytes
  return new Intl.NumberFormat(locale, {
    style: 'unit',
    unit,
    unitDisplay: 'short',
    maximumFractionDigits: unit === 'byte' ? 0 : 1,
  }).format(value)
}

function AttachmentRow({ attachment }: { attachment: Attachment }) {
  const t = useTranslations('crm.contactsV2.detail3.data')
  const locale = useLocale()
  const href = activityHref(attachment.asset_href)
  const messageHref = activityHref(attachment.message.href)
  const name = attachment.filename.trim() || t('emailDocUnnamed')
  const damState = (DAM_STATES as readonly string[]).includes(attachment.dam_status)
    ? t(`emailDocDam.${attachment.dam_status}`)
    : null
  const meta = [
    kindOf(attachment),
    formatBytes(locale, attachment.size_bytes),
    damState,
    attachment.inline ? t('emailDocInline') : null,
  ]
    .filter(Boolean)
    .join(' · ')
  const subject = attachment.message.subject?.trim() || t('emailDocNoSubject')
  const direction =
    attachment.message.direction === 'inbound'
      ? t('emailDocFromThem')
      : attachment.message.direction === 'outbound'
        ? t('emailDocFromYou')
        : t('emailDocCopied')
  return (
    <li className={styles.row}>
      <SaraIcon name="entity.file" size="sm" decorative />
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
        {meta ? <p className={styles.rowMeta}>{meta}</p> : null}
        <p className={styles.rowMeta}>
          {messageHref ? (
            <Link href={messageHref} className={local.link}>
              {subject}
            </Link>
          ) : (
            subject
          )}
          {` · ${direction} · ${formatDate(locale, attachment.message.occurred_at) ?? ''}`}
        </p>
      </div>
    </li>
  )
}

/**
 * Attachments of the emails you exchanged with the contact, in the Communication tab's mailbox
 * scope. Inline images (logos, signatures) are counted apart and listed only on request.
 */
export function EmailDocuments({ read }: { read: ContactsV2DetailRead }) {
  const t = useTranslations('crm.contactsV2.detail3.data')
  const tr = useTranslations('crm.contactsV2.relations2')
  const [inline, setInline] = useState<'exclude' | 'include'>('exclude')
  const id = read.data?.id ?? ''
  const query = useContactEmailDocuments(read, id, inline, Boolean(read.data?.capability.read))
  const all = query.data?.pages ?? []
  const pages = sameRevision(all)
  const first = pages[0]
  const items = pages.flatMap((page) => page.items)
  const notes = first ? coverageNotes(first.coverage.reason_codes, 'emailDocuments') : []
  const inlineCount = first?.inline_count ?? null
  return (
    <section
      className={`${local.subsection} ${local.subAfter}`}
      aria-label={t('emailDocs')}
      data-feature-id="contacts.data.documents.email"
    >
      <h3 className={local.sub}>
        {t('emailDocs')}
        {first ? (
          <span className={local.subCount}>
            <CountValue count={chainCount(pages)} />
            {/* The count is exact only for the window Core names; both stand together, and the
                separator keeps "3" and "since 21 Apr 2024" from reading as one word. */}
            {' · '}
            <MailWindow mail={first.coverage.mail} form="short" />
          </span>
        ) : null}
      </h3>
      <ReadStatus query={query} hasData={Boolean(first)} />
      {pages.length !== all.length ? <p role="alert">{tr('changedWhileLoading')}</p> : null}
      {items.length ? (
        <ul className={styles.rows}>
          {items.map((attachment) => (
            <AttachmentRow key={attachment.id} attachment={attachment} />
          ))}
        </ul>
      ) : null}
      {first && !items.length && first.count.relation !== 'unknown' ? (
        <p className={local.status}>
          {first.count.relation === 'exact' ? t('emailDocsNone') : t('emailDocsNoneSynced')}
        </p>
      ) : null}
      {query.hasNextPage && pages.length === all.length ? (
        <TextAction
          className={local.more}
          loading={query.isFetchingNextPage}
          onClick={() => void query.fetchNextPage()}
        >
          {t('emailDocsLoadMore')}
        </TextAction>
      ) : null}
      {first ? (
        <p className={local.footer}>
          <span>{t('emailDocsScope')}</span>
          <MailWindow mail={first.coverage.mail} form="claim" />
          {notes.map((key) => (
            <span key={key}>{t(key)}</span>
          ))}
          {inlineCount ? (
            <TextAction
              aria-pressed={inline === 'include'}
              onClick={() => setInline(inline === 'include' ? 'exclude' : 'include')}
            >
              {inline === 'include'
                ? t('emailDocsHideInline', { count: inlineCount })
                : t('emailDocsShowInline', { count: inlineCount })}
            </TextAction>
          ) : null}
        </p>
      ) : null}
    </section>
  )
}
