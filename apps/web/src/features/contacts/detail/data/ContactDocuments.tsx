'use client'

import { useState } from 'react'
import Link from 'next/link'
import { useLocale, useTranslations } from 'next-intl'
import { SaraIcon, SegmentedControl } from '@/design-system'
import type { ContactsV2DetailRead } from '@/lib/api/contacts'
import type { ContactDocumentScope, ContactDocumentsPage } from '@/lib/api/contacts-relations'
import { sameRevision, useContactDocuments } from '@/lib/queries/contacts-relations'
import { CountValue, DetailCard, type DetailCount, TextAction } from '../DetailBlocks'
import { EmailDocuments } from './EmailDocuments'
import { ReadStatus, formatDate, internalHref } from './LinkedSection'
import styles from '../detail.module.css'
import local from './data.module.css'

const SCOPES: readonly ContactDocumentScope[] = ['all', 'contact', 'initiative']

type Asset = ContactDocumentsPage['items'][number]

/**
 * Core counts each page against what is still beyond it, so the whole chain's count is the items
 * already consumed plus the last page's own count, with that page's relation (exact / at least).
 */
export function chainCount(pages: readonly ContactDocumentsPage[]): DetailCount | null {
  const last = pages[pages.length - 1]
  if (!last) return null
  const before = pages.slice(0, -1).reduce((sum, page) => sum + page.items.length, 0)
  return { value: before + last.count.value, relation: last.count.relation }
}

/** "PDF" from the file name when it has a short extension, else the recorded media type. */
function kindOf(asset: Asset): string {
  const extension = /\.([a-z0-9]{2,5})$/i.exec(asset.original_filename)?.[1]
  return extension ? extension.toUpperCase() : asset.mime
}

function DocumentRow({ asset }: { asset: Asset }) {
  const t = useTranslations('crm.contactsV2.relations2')
  const td = useTranslations('crm.contactsV2.detail3.data')
  const locale = useLocale()
  const href = internalHref(asset.href)
  const name = asset.title || asset.original_filename
  const onContact = asset.linked_scopes.some(
    (entry) => entry.type === 'contact' || entry.type === 'person'
  )
  const fromInitiatives = asset.linked_scopes.filter((entry) => entry.type === 'initiative').length
  const meta = [
    kindOf(asset),
    // The DAM's processing state matters only when the file is not simply available.
    asset.status && asset.status !== 'ready' ? asset.status : null,
    t('docs.version', { version: asset.current_version }),
    formatDate(locale, asset.created_at),
    onContact ? td('docsOnContact') : null,
    fromInitiatives ? t('docs.linkedInitiatives', { count: fromInitiatives }) : null,
  ]
    .filter(Boolean)
    .join(' · ')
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
        <p className={styles.rowMeta} title={`${asset.mime} · ${asset.status}`}>
          {meta}
        </p>
      </div>
    </li>
  )
}

/**
 * `GET /api/contacts/:id/documents?scope=all|contact|initiative` — assets filed against the
 * contact and against the initiatives that list it as a stakeholder. Core owns order and counts.
 */
export function ContactDocuments({ read }: { read: ContactsV2DetailRead }) {
  const t = useTranslations('crm.contactsV2.relations2')
  const td = useTranslations('crm.contactsV2.detail3.data')
  const [scope, setScope] = useState<ContactDocumentScope>('all')
  const id = read.data?.id ?? ''
  const query = useContactDocuments(read, id, scope, Boolean(read.data?.capability.read))
  const all = query.data?.pages ?? []
  const pages = sameRevision(all)
  const first = pages[0]
  const last = pages[pages.length - 1]
  const items = pages.flatMap((page) => page.items)
  const complete = Boolean(last && !last.next_cursor && last.coverage === 'complete')
  const initiatives = first
    ? new Set(
        first.sources.filter((entry) => entry.source === 'initiative').map((entry) => entry.id)
      ).size
    : 0
  const empty =
    scope === 'initiative'
      ? initiatives
        ? t('docs.none', { count: initiatives })
        : t('docs.noInitiatives')
      : scope === 'contact'
        ? td('docsNoneContact')
        : td('docsNoneAll')

  return (
    <DetailCard
      title={td('documents')}
      count={first ? <CountValue count={chainCount(pages)} /> : undefined}
    >
      <SegmentedControl
        className={local.filters}
        semantics="group"
        size="sm"
        narrow="scroll"
        label={td('docsFilter')}
        value={scope}
        onValueChange={(value) => setScope(value as ContactDocumentScope)}
        options={SCOPES.map((value) => ({ value, label: td(`docsScope.${value}`) }))}
      />
      {scope === 'initiative' ? <p className={styles.muted}>{t('docs.scope')}</p> : null}
      <ReadStatus query={query} hasData={Boolean(first)} />
      {pages.length !== all.length ? <p role="alert">{t('changedWhileLoading')}</p> : null}
      {first && complete && !items.length ? <p className={local.status}>{empty}</p> : null}
      {items.length ? (
        <ul className={styles.rows}>
          {items.map((asset) => (
            <DocumentRow key={asset.id} asset={asset} />
          ))}
        </ul>
      ) : null}
      {query.hasNextPage && pages.length === all.length ? (
        <TextAction
          className={local.more}
          loading={query.isFetchingNextPage}
          onClick={() => void query.fetchNextPage()}
        >
          {t('docs.loadMore')}
        </TextAction>
      ) : null}
      <EmailDocuments read={read} />
      <p className={local.footer}>
        <span>{td('docsAccess')}</span>
        <Link
          href={`/dam?entity_type=contact&entity_id=${encodeURIComponent(id)}`}
          className={local.link}
        >
          {td('docsManage')}
        </Link>
      </p>
    </DetailCard>
  )
}
