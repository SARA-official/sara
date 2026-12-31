'use client'

import { useState } from 'react'
import Link from 'next/link'
import { useQueryClient } from '@tanstack/react-query'
import { useLocale, useTranslations } from 'next-intl'
import type { ContactsV2DetailRead } from '@/lib/api/contacts'
import { businessRelationshipLabel } from '@/lib/api/contact-business-relationship'
import {
  ContactRelationWriteError,
  undoContactEnrichment,
  type ContactHistoryItem,
} from '@/lib/api/contacts-relations'
import {
  invalidateContactEnrichment,
  sameRevision,
  useContactHistory,
} from '@/lib/queries/contacts-relations'
import { CountValue, DetailCard, TextAction } from '../DetailBlocks'
import { FactList } from './FactList'
import { ContactSourceLinkHistoryRow } from './ContactSourceLinks'
import { ReadStatus, formatDate } from './LinkedSection'
import styles from '../detail.module.css'
import local from './data.module.css'

const SOURCE_TYPES = ['manual', 'legacy_import', 'provider'] as const
const AUTHORITIES = ['unknown', 'imported', 'user_confirmed', 'unknown_provenance'] as const
const CONFIRMATIONS = ['confirmed', 'rejected'] as const

function known<T extends string>(values: readonly T[], value: string | null): value is T {
  return value !== null && (values as readonly string[]).includes(value)
}

function displayValue(value: unknown): string | null {
  if (value === null || value === undefined) return null
  if (typeof value === 'string') return value
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  const text = JSON.stringify(value)
  return text.length > 240 ? `${text.slice(0, 239)}…` : text
}

export function ContactHistoryRow(props: {
  item: ContactHistoryItem
  contactId: string
  scope?: { tenant_id: string; principal_id: string }
}) {
  return props.item.source_link ? (
    <ContactSourceLinkHistoryRow {...props} />
  ) : (
    <ContactHistoryRecordRow {...props} />
  )
}

function ContactHistoryRecordRow({
  item,
  contactId,
  scope,
}: {
  item: ContactHistoryItem
  contactId: string
  scope?: { tenant_id: string; principal_id: string }
}) {
  const t = useTranslations('crm.contactsV2.relations2')
  const locale = useLocale()
  const client = useQueryClient()
  const [pending, setPending] = useState(false)
  const [outcome, setOutcome] = useState<'undone' | 'already_undone' | null>(null)
  const [failure, setFailure] = useState<'conflict' | 'forbidden' | 'notFound' | 'failed' | null>(
    null
  )
  const enrichment = item.contact_mail_enrichment
  const businessRelationship =
    item.field_path === 'contact.business_relationship' &&
    item.value_raw &&
    typeof item.value_raw === 'object'
      ? (item.value_raw as { before?: unknown; after?: unknown })
      : null
  const fieldLabel = enrichment ? t(`history.enrichment.fields.${enrichment.field}`) : null
  const value = enrichment ? enrichment.value : displayValue(item.value_raw)
  const mailAvailable = enrichment?.source_available && Boolean(enrichment.source_mail_id)
  const mailDate =
    enrichment?.source_mail_date && Number.isFinite(Date.parse(enrichment.source_mail_date))
      ? formatDate(locale, enrichment.source_mail_date)
      : null
  const undoAvailable = Boolean(
    scope &&
    item.undo?.available &&
    !outcome &&
    failure !== 'conflict' &&
    failure !== 'forbidden' &&
    failure !== 'notFound'
  )
  const undoReason = item.undo?.reason
  const knownUndoReasons = [
    'already_undone',
    'contact_unavailable',
    'field_changed',
    'role_read_only',
    'unavailable',
  ] as const
  const reason = knownUndoReasons.find((candidate) => candidate === undoReason) ?? 'unavailable'

  const undo = async () => {
    if (pending || !undoAvailable || !scope || !item.undo) return
    setPending(true)
    setFailure(null)
    try {
      const result = await undoContactEnrichment(contactId, item.id, item.undo.href)
      setOutcome(result.status)
      await invalidateContactEnrichment(client, scope, contactId)
    } catch (error) {
      const write = error instanceof ContactRelationWriteError ? error : null
      setFailure(
        write?.code === 'enrichment_undo_conflict'
          ? 'conflict'
          : write?.status === 401 || write?.status === 403
            ? 'forbidden'
            : write?.status === 404
              ? 'notFound'
              : 'failed'
      )
      if (write?.status === 409) await invalidateContactEnrichment(client, scope, contactId)
    } finally {
      setPending(false)
    }
  }

  const companyLink = item.company_link
  const companyLinkLabel = companyLink
    ? t(
        `history.companyLink.action.${
          companyLink.action === 'primary_changed' && companyLink.is_primary === false
            ? 'primary_removed'
            : companyLink.action
        }`
      )
    : null
  const companyLinkFacts = companyLink
    ? [
        companyLink.role ? t('history.companyLink.role', { role: companyLink.role }) : null,
        companyLink.department
          ? t('history.companyLink.department', { department: companyLink.department })
          : null,
        companyLink.action === 'added' && companyLink.is_primary
          ? t('history.companyLink.primary')
          : null,
        companyLink.action === 'ended' && companyLink.ended_at
          ? t('history.companyLink.endedAt', {
              date: formatDate(locale, companyLink.ended_at) ?? companyLink.ended_at,
            })
          : null,
      ].filter(Boolean)
    : []
  const principalName = item.principal_mail_provenance?.principal_display_name?.trim()
  const auditLine = principalName
    ? t('history.principalMailNamed', { name: principalName })
    : t('history.principalMailUnnamed')
  const facts =
    item.kind === 'field_observation'
      ? [
          item.source
            ? known(SOURCE_TYPES, item.source.type)
              ? t(`history.sourceType.${item.source.type}`)
              : item.source.type
            : t('history.noSource'),
          known(AUTHORITIES, item.authority)
            ? t(`history.authority.${item.authority}`)
            : item.authority,
          known(CONFIRMATIONS, item.confirmation)
            ? t(`history.confirmation.${item.confirmation}`)
            : null,
          item.valid_at
            ? t('history.validAt', { date: formatDate(locale, item.valid_at) ?? '' })
            : null,
        ].filter(Boolean)
      : []
  return (
    <li className={styles.row}>
      <div className={styles.rowMain}>
        <p className={`${styles.rowTitle} ${enrichment ? local.pre : ''}`}>
          {businessRelationship ? (
            <>
              <strong>{locale.startsWith('de') ? 'Beziehung' : 'Relationship'}</strong>
              {`: ${businessRelationshipLabel(businessRelationship.before, locale)} → ${businessRelationshipLabel(businessRelationship.after, locale)}`}
            </>
          ) : enrichment ? (
            <>
              <strong>{fieldLabel}</strong>
              {`: ${value}`}
            </>
          ) : companyLink ? (
            <>
              <strong>{companyLinkLabel}</strong>
              {`: ${companyLink.company_name ?? t('history.companyLink.companyUnavailable')}`}
            </>
          ) : item.kind === 'audit' ? (
            auditLine
          ) : (
            <strong>{t(`history.kind.${item.kind}`)}</strong>
          )}
          {item.kind === 'field_observation' ? (
            <>
              {' · '}
              <code className={local.value}>{item.field_path ?? '—'}</code>
              {item.presence === 'value' && value ? `: ${value}` : null}
              {item.presence === 'empty' ? ` · ${t('history.presence.empty')}` : null}
              {item.presence === 'missing' ? ` · ${t('history.presence.missing')}` : null}
            </>
          ) : null}
        </p>
        {enrichment ? (
          <>
            <p className={styles.rowMeta}>
              {mailAvailable && enrichment.source_mail_id ? (
                <Link
                  href={`/emails?message=${encodeURIComponent(enrichment.source_mail_id)}`}
                  className={local.link}
                >
                  {mailDate
                    ? t('history.enrichment.fromMailDated', { date: mailDate })
                    : t('history.enrichment.fromMail')}
                </Link>
              ) : (
                t('history.enrichment.sourceUnavailable')
              )}
            </p>
            {undoAvailable ? (
              <p className={styles.rowMeta}>
                <TextAction
                  loading={pending}
                  aria-label={t('history.enrichment.undoField', { field: fieldLabel ?? '' })}
                  onClick={() => void undo()}
                >
                  {t('history.enrichment.undo')}
                </TextAction>
              </p>
            ) : !failure ? (
              <p className={styles.rowMeta} role={outcome ? 'status' : undefined}>
                {outcome
                  ? t(`history.enrichment.result.${outcome}`)
                  : !item.undo || !scope
                    ? t('history.enrichment.undoUnknown')
                    : t(`history.enrichment.reason.${reason}`)}
              </p>
            ) : null}
            {failure ? (
              <p className={styles.rowMeta} role="alert">
                {t(`history.enrichment.error.${failure}`)}
              </p>
            ) : null}
          </>
        ) : null}
        {companyLink && companyLinkFacts.length ? (
          <p className={styles.rowMeta}>{companyLinkFacts.join(' · ')}</p>
        ) : null}
        {item.kind === 'field_observation' ? (
          <>
            <p className={styles.rowMeta}>{facts.join(' · ')}</p>
            {item.source ? (
              <p
                className={styles.rowMeta}
                // The version is a content hash: shortened so the line stays readable, in full on
                // hover, because it is what identifies the exact source this value came from.
                title={t('history.sourceRefFull', {
                  ref: item.source.ref,
                  version: item.source.version,
                })}
              >
                {t('history.sourceRef', {
                  ref: item.source.ref,
                  version: shortVersion(item.source.version),
                })}
              </p>
            ) : null}
          </>
        ) : null}
        {item.kind === 'snapshot' ? (
          <>
            {item.summary ? (
              <p className={`${styles.rowMeta} ${local.pre}`}>{item.summary}</p>
            ) : null}
            {item.next_action ? (
              <p className={`${styles.rowMeta} ${local.pre}`}>
                {t('work.nextAction', { value: item.next_action })}
              </p>
            ) : null}
          </>
        ) : null}
        {item.kind === 'merge' ? <p className={styles.rowMeta}>{t('history.mergedInto')}</p> : null}
      </div>
      <time dateTime={item.occurred_at} className={styles.rowWhen}>
        {formatDate(locale, item.occurred_at, true)}
      </time>
    </li>
  )
}

type OriginEntry = NonNullable<
  NonNullable<ContactsV2DetailRead['data']>['origin']
>['entries'][number]

/** One recorded origin fact as a sentence; only the facts Core sent, nothing filled in. */
/** A content hash reads as noise in a sentence; eight characters identify it well enough. */
function shortVersion(version: string): string {
  return version.length > 12 ? `${version.slice(0, 8)}…` : version
}

function originSentence(t: ReturnType<typeof useTranslations>, entry: OriginEntry): string {
  const f = entry.facts
  const str = (key: string) => (typeof f[key] === 'string' ? (f[key] as string) : null)
  const num = (key: string) => (typeof f[key] === 'number' ? (f[key] as number) : null)
  switch (entry.code) {
    case 'research':
      return t('originEntry.research')
    case 'document':
      return t('originEntry.document')
    case 'chat_question':
      return t('originEntry.chatQuestion')
    case 'mail_candidate':
      return t('originEntry.mailCandidate')
    case 'sent_mail_candidate': {
      const address = str('address')
      const sent = num('sent')
      const received = num('received')
      const base = address
        ? t('originEntry.sentMailCandidate', { address })
        : t('originEntry.sentMailCandidatePlain')
      return sent !== null && received !== null
        ? `${base} · ${t('originEntry.candidateCounts', { sent, received })}`
        : base
    }
    case 'file_import': {
      const row = num('row')
      return row !== null ? t('originEntry.fileImportRow', { row }) : t('originEntry.fileImport')
    }
    case 'provider_import': {
      const provider = str('provider') ?? t('originEntry.unnamedProvider')
      const organisation = str('organisation')
      return organisation
        ? t('originEntry.providerImportOrg', { provider, organisation })
        : t('originEntry.providerImport', { provider })
    }
    case 'linkedin':
      return t('originEntry.linkedin')
    case 'manual':
      return t('originEntry.manual')
    case 'other':
      return t('originEntry.other', { source: str('source') ?? '?' })
    case 'merge': {
      const name = str('name')
      const address = str('address')
      return name || address
        ? t('originEntry.merge', { who: [name, address].filter(Boolean).join(' · ') })
        : t('originEntry.mergePlain')
    }
    case 'picture_mail':
      return t('originEntry.pictureMail', {
        file: str('file') ?? '?',
        date: str('mail_date') ?? '?',
      })
    case 'picture_file':
      return t('originEntry.pictureFile', { file: str('file') ?? '?' })
    case 'picture_web_search':
      return t('originEntry.pictureWebSearch', { service: str('service') ?? '?' })
    case 'picture_upload':
      return t('originEntry.pictureUpload')
    case 'provider_link': {
      const provider = str('provider') ?? t('originEntry.unnamedProvider')
      const quality = str('name_quality')
      return quality
        ? t('originEntry.providerLinkQuality', { provider, quality })
        : t('originEntry.providerLink', { provider })
    }
  }
}

/**
 * Where the record came from, from Core's recorded facts only. Nothing recorded about the
 * creation says so plainly — never a plausible sentence about signatures or imports.
 */
function Origin({ read }: { read: ContactsV2DetailRead }) {
  const t = useTranslations('crm.contactsV2.detail3.data')
  const locale = useLocale()
  const origin = read.data?.origin
  const entries = origin?.entries ?? []
  const value = entries.length ? (
    <span className={local.value}>
      {entries.map((entry, index) => (
        <span key={`${entry.code}-${index}`} className={local.line}>
          {originSentence(t, entry)}
          {entry.at ? (
            <>
              {' · '}
              <time dateTime={entry.at}>{formatDate(locale, entry.at)}</time>
            </>
          ) : null}
        </span>
      ))}
      {origin?.quality === 'unknown' ? (
        <span className={local.marker}>{t('originEntry.creationNotRecorded')}</span>
      ) : null}
    </span>
  ) : null
  return (
    <FactList
      rows={[
        {
          label: t('originLabel'),
          value,
          fallback: origin ? t('originEntry.notRecorded') : t('originNotRecorded'),
        },
      ]}
    />
  )
}

/** `GET /api/contacts/:id/history` — field observations, stored snapshots, merges, and audit provenance, newest first. */
export function ContactProvenance({ read }: { read: ContactsV2DetailRead }) {
  const t = useTranslations('crm.contactsV2.relations2')
  const td = useTranslations('crm.contactsV2.detail3.data')
  const id = read.data?.id ?? ''
  const query = useContactHistory(read, id, Boolean(read.data?.capability.read))
  const all = query.data?.pages ?? []
  const pages = sameRevision(all)
  const first = pages[0]
  const last = pages[pages.length - 1]
  const items = pages.flatMap((page) => page.items)
  const complete = Boolean(last && !last.next_cursor && last.coverage === 'complete')

  return (
    <DetailCard title={td('origin')}>
      <Origin read={read} />
      <h3 className={`${local.sub} ${local.subAfter}`}>
        {t('history.title')}
        {first ? (
          <span className={local.subCount}>
            {complete ? (
              <CountValue count={{ value: first.count, relation: 'exact' }} />
            ) : (
              t('history.summaryPartial', { shown: items.length, count: first.count })
            )}
          </span>
        ) : null}
      </h3>
      <ReadStatus query={query} hasData={Boolean(first)} />
      {pages.length !== all.length ? <p role="alert">{t('changedWhileLoading')}</p> : null}
      {first && complete && !items.length ? (
        <p className={styles.muted}>{t('history.none')}</p>
      ) : null}
      {items.length ? (
        <ol className={styles.rows}>
          {items.map((item) => (
            <ContactHistoryRow
              key={`${item.kind}-${item.id}`}
              item={item}
              contactId={id}
              scope={first?.scope}
            />
          ))}
        </ol>
      ) : null}
      {query.hasNextPage && pages.length === all.length ? (
        <TextAction
          className={local.more}
          loading={query.isFetchingNextPage}
          onClick={() => void query.fetchNextPage()}
        >
          {t('history.loadMore')}
        </TextAction>
      ) : null}
    </DetailCard>
  )
}
