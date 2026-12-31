'use client'

import Link from 'next/link'
import { useLocale, useTranslations } from 'next-intl'
import { SaraIcon } from '@/design-system'
import type { ContactsV2DetailRead } from '@/lib/api/contacts'
import type { ContactsLinkedNotesPage } from '@/lib/api/contacts-activity'
import { sameRevision } from '@/lib/queries/contacts-relations'
import { useContactLinkedNotes } from '@/lib/queries/contacts-activity'
import { CountValue, TextAction } from '../DetailBlocks'
import { ReadStatus, formatDate } from './LinkedSection'
import { activityHref, chainCount, coverageNotes } from './activity-format'
import styles from '../detail.module.css'
import local from './data.module.css'

type Note = ContactsLinkedNotesPage['items'][number]

function NoteRow({ note }: { note: Note }) {
  const t = useTranslations('crm.contactsV2.detail3.data')
  const locale = useLocale()
  const href = activityHref(note.href)
  const title = note.title.trim() || t('noteUntitled')
  const meta = [
    note.version ? t('noteVersion', { version: note.version }) : t('noteNoVersion'),
    note.owner.name ? t('noteOwner', { name: note.owner.name }) : t('noteOwnerUnknown'),
    t('noteChanged', { date: formatDate(locale, note.updated_at) ?? '' }),
    note.pinned ? t('notePinned') : null,
  ]
    .filter(Boolean)
    .join(' · ')
  return (
    <li className={styles.row}>
      <SaraIcon name="entity.note" size="sm" decorative />
      <div className={styles.rowMain}>
        <p className={styles.rowTitle}>
          {href ? (
            <Link href={href} className={local.link}>
              {title}
            </Link>
          ) : (
            title
          )}
        </p>
        <p className={styles.rowMeta}>{meta}</p>
      </div>
    </li>
  )
}

/**
 * Real notes linked to the contact (either link type), each once, newest change first, with
 * version and owner. The free-text notes field above stays its own value; nothing overwrites it.
 */
export function LinkedNotes({ read }: { read: ContactsV2DetailRead }) {
  const t = useTranslations('crm.contactsV2.detail3.data')
  const tr = useTranslations('crm.contactsV2.relations2')
  const id = read.data?.id ?? ''
  const query = useContactLinkedNotes(read, id, Boolean(read.data?.capability.read))
  const all = query.data?.pages ?? []
  const pages = sameRevision(all)
  const first = pages[0]
  const items = pages.flatMap((page) => page.items)
  const notes = first ? coverageNotes(first.coverage.reason_codes, 'linkedNotes') : []
  return (
    <section
      className={`${local.subsection} ${local.subAfter}`}
      aria-label={t('linkedNotes')}
      data-feature-id="contacts.data.notes.linked"
    >
      <h3 className={local.sub}>
        {t('linkedNotes')}
        {first ? (
          <span className={local.subCount}>
            <CountValue count={chainCount(pages)} />
          </span>
        ) : null}
      </h3>
      <ReadStatus query={query} hasData={Boolean(first)} />
      {pages.length !== all.length ? <p role="alert">{tr('changedWhileLoading')}</p> : null}
      {items.length ? (
        <ul className={styles.rows}>
          {items.map((note) => (
            <NoteRow key={note.id} note={note} />
          ))}
        </ul>
      ) : null}
      {first && !items.length && first.count.relation === 'exact' ? (
        <p className={local.status}>{t('linkedNotesNone')}</p>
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
          {t('linkedNotesLoadMore')}
        </TextAction>
      ) : null}
    </section>
  )
}
