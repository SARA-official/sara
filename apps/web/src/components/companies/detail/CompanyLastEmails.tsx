'use client'

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import Link from 'next/link'
import { useFormatter, useLocale } from 'next-intl'
import { Button, PanelCard, SaraIcon, Sheet, SheetContent, StateNotice } from '@/design-system'
import {
  getCompanyCommunication,
  CompanyCommunicationError,
  type CompanyCommunicationRead,
} from '@/lib/api/company-communication'
import { useMailWindow } from '@/features/contacts/shared/MailWindow'
import { PanelLoading } from './PanelParts'
import panelStyles from './detail-panels.module.css'
import styles from './company-details.module.css'
import { STAMP, formatDisplayStamp } from '@/i18n/formats'

const PREVIEW_SIZE = 3

const copy = {
  de: {
    title: 'Letzte E-Mails',
    all: 'Alle E-Mails',
    close: 'Schließen',
    loading: 'E-Mails werden geladen …',
    error: 'E-Mails konnten nicht geladen werden.',
    retry: 'Erneut versuchen',
    unknown: 'Der E-Mail-Umfang ist derzeit unbekannt.',
    partial: 'Im derzeit verfügbaren Teilzeitraum gibt es keine E-Mails.',
    empty: 'Keine Firmen-E-Mails im verfügbaren Zeitraum.',
    emptyWindow: 'Keine Firmen-E-Mails {window}.',
    untitled: 'Ohne Betreff',
    inbound: 'Eingehend',
    outbound: 'Ausgehend',
    other: 'Andere Richtung',
    directionUnknown: 'Richtung unbekannt',
    loadMore: 'Weitere laden',
    loadingMore: 'Weitere werden geladen …',
    shown: '{shown} von {total} geladen',
    shownUnknown: '{shown} geladen · Gesamtzahl unbekannt',
    lowerBound: 'mindestens {count}',
    revisionChanged: 'Die E-Mail-Liste wurde aktualisiert. Bitte neu laden.',
    open: 'E-Mail öffnen',
    preview: 'Vorschau der neuesten {count} E-Mails',
  },
  en: {
    title: 'Last emails',
    all: 'All emails',
    close: 'Close',
    loading: 'Loading emails…',
    error: 'Emails could not be loaded.',
    retry: 'Try again',
    unknown: 'The email scope is currently unknown.',
    partial: 'There are no emails in the currently available partial period.',
    empty: 'No company emails in the available period.',
    emptyWindow: 'No company emails {window}.',
    untitled: 'No subject',
    inbound: 'Inbound',
    outbound: 'Outbound',
    other: 'Other direction',
    directionUnknown: 'Direction unknown',
    loadMore: 'Load more',
    loadingMore: 'Loading more…',
    shown: '{shown} of {total} loaded',
    shownUnknown: '{shown} loaded · total unknown',
    lowerBound: 'at least {count}',
    revisionChanged: 'The email list changed. Reload it to continue.',
    open: 'Open email',
    preview: 'Preview of the newest {count} emails',
  },
} as const

type CommunicationItem = NonNullable<CompanyCommunicationRead['data']>['items'][number]

function safeEvidenceHref(href: string | null | undefined) {
  return href?.startsWith('/') && !href.startsWith('//') ? href : null
}

function MailRows({ items, nested }: { items: CommunicationItem[]; nested?: boolean }) {
  const locale = useLocale().toLowerCase().startsWith('de') ? 'de' : 'en'
  const c = copy[locale]
  const format = useFormatter()
  const now = useMemo(() => new Date(), [])

  return (
    <ol className={panelStyles.rows} data-nested={nested || undefined}>
      {items.map((item) => {
        const href = safeEvidenceHref(item.evidence_href)
        const when = new Date(item.occurred_at)
        const direction =
          item.direction === 'inbound'
            ? c.inbound
            : item.direction === 'outbound'
              ? c.outbound
              : item.direction === 'other'
                ? c.other
                : c.directionUnknown
        return (
          <li key={item.id} className={styles.mailRow}>
            <SaraIcon
              name={
                item.direction === 'inbound'
                  ? 'status.lastInbound'
                  : item.direction === 'outbound'
                    ? 'status.lastOutbound'
                    : 'entity.email'
              }
              size="sm"
              decorative
            />
            <div className={styles.mailCopy}>
              <p title={item.subject ?? c.untitled} data-whole={!href || undefined}>
                {href ? (
                  <Link
                    className={panelStyles.rowLink}
                    href={href}
                    aria-label={`${c.open}: ${item.subject ?? c.untitled}`}
                  >
                    {item.subject ?? c.untitled}
                  </Link>
                ) : (
                  (item.subject ?? c.untitled)
                )}
              </p>
              <span className={panelStyles.rowMeta}>{direction}</span>
            </div>
            <time
              className={panelStyles.rowMeta}
              dateTime={item.occurred_at}
              title={formatDisplayStamp(null, when, undefined, { style: STAMP.medium, plain: true })}
            >
              {format.relativeTime(when, now)}
            </time>
          </li>
        )
      })}
    </ol>
  )
}

export function CompanyLastEmails({
  companyId,
  open,
  onOpenChange,
}: {
  companyId: string
  open: boolean
  onOpenChange: (open: boolean) => void
}) {
  const locale = useLocale().toLowerCase().startsWith('de') ? 'de' : 'en'
  const c = copy[locale]
  const [pages, setPages] = useState<CompanyCommunicationRead[]>([])
  const [loading, setLoading] = useState(true)
  const [loadingMore, setLoadingMore] = useState(false)
  const [error, setError] = useState(false)
  const [stale, setStale] = useState(false)
  const requestSequence = useRef(0)

  const loadFirst = useCallback(
    async (signal?: AbortSignal) => {
      const request = ++requestSequence.current
      setLoading(true)
      setLoadingMore(false)
      setError(false)
      setStale(false)
      setPages([])
      try {
        const page = await getCompanyCommunication(companyId, { limit: 25 }, signal)
        if (request === requestSequence.current) setPages([page])
      } catch (cause) {
        if (cause instanceof DOMException && cause.name === 'AbortError') return
        if (request === requestSequence.current) setError(true)
      } finally {
        if (!signal?.aborted && request === requestSequence.current) setLoading(false)
      }
    },
    [companyId]
  )

  useEffect(() => {
    const controller = new AbortController()
    void loadFirst(controller.signal)
    return () => {
      controller.abort()
      requestSequence.current += 1
    }
  }, [loadFirst])

  const first = pages[0]
  const last = pages.length ? pages[pages.length - 1] : undefined
  const firstRevision = first?.data?.page_info.dataset_revision
  const revisionChanged = pages.some(
    (page) => page.data && page.data.page_info.dataset_revision !== firstRevision
  )
  const items = pages
    .filter((page) => page.data?.page_info.dataset_revision === firstRevision)
    .flatMap((page) => page.data?.items ?? [])
  const previewItems = items.slice(0, PREVIEW_SIZE)
  const count = first?.data?.count
  const mailWindow = useMailWindow(first?.coverage.mail)
  const verifiedEmpty =
    first?.coverage.quality === 'complete' && count?.relation === 'exact' && count.value === 0
  const unknown = Boolean(first && !first.data)
  const partialEmpty = Boolean(first?.data && !items.length && !verifiedEmpty)
  const hasMore = Boolean(last?.data?.page_info.has_more && last.data.page_info.next_cursor)

  const loadMore = async () => {
    const cursor = last?.data?.page_info.next_cursor
    if (!cursor || loadingMore || revisionChanged) return
    const request = ++requestSequence.current
    const requestedCompanyId = companyId
    setLoadingMore(true)
    setError(false)
    setStale(false)
    try {
      const page = await getCompanyCommunication(companyId, { limit: 25, cursor })
      if (request === requestSequence.current && requestedCompanyId === companyId) {
        setPages((current) => [...current, page])
      }
    } catch (cause) {
      if (request !== requestSequence.current || requestedCompanyId !== companyId) return
      if (
        cause instanceof CompanyCommunicationError &&
        cause.status === 409 &&
        cause.code === 'stale_cursor'
      ) {
        setStale(true)
      } else {
        setError(true)
      }
    } finally {
      if (request === requestSequence.current && requestedCompanyId === companyId) {
        setLoadingMore(false)
      }
    }
  }

  const emptyMessage = mailWindow?.known
    ? c.emptyWindow.replace('{window}', mailWindow.short)
    : c.empty
  const totalLabel =
    count?.relation === 'exact'
      ? c.shown.replace('{shown}', String(items.length)).replace('{total}', String(count.value))
      : count?.relation === 'lower_bound'
        ? c.shown
            .replace('{shown}', String(items.length))
            .replace('{total}', c.lowerBound.replace('{count}', String(count.value)))
        : c.shownUnknown.replace('{shown}', String(items.length))

  const showAll = (
    <span className={panelStyles.headAction}>
      <Button variant="ghost" size="xs" onClick={() => onOpenChange(true)}>
        {c.all}
      </Button>
    </span>
  )

  return (
    <>
      <PanelCard
        title={c.title}
        titleId="last-emails-title"
        aria-labelledby="last-emails-title"
        icon="entity.email"
        actions={showAll}
      >
        {loading ? (
          <PanelLoading label={c.loading} />
        ) : error && !first ? (
          <StateNotice
            kind="error"
            message={c.error}
            action={{ label: c.retry, onAction: () => void loadFirst() }}
          />
        ) : unknown ? (
          <StateNotice kind="partial" message={c.unknown} />
        ) : verifiedEmpty ? (
          <StateNotice kind="empty" message={emptyMessage} />
        ) : partialEmpty ? (
          <StateNotice kind="partial" message={c.partial} />
        ) : previewItems.length ? (
          <>
            <MailRows items={previewItems} />
            {mailWindow ? <p className={panelStyles.note}>{mailWindow.full}</p> : null}
          </>
        ) : (
          <StateNotice kind="partial" message={c.unknown} />
        )}
      </PanelCard>

      <Sheet open={open} onOpenChange={onOpenChange}>
        <SheetContent side="right" size="lg" title={c.all} closeLabel={c.close}>
          <div className={styles.mailSheet}>
            {mailWindow ? <p className={panelStyles.note}>{mailWindow.full}</p> : null}
            {loading ? <PanelLoading label={c.loading} rows={6} /> : null}
            {error ? (
              <StateNotice
                kind="error"
                message={c.error}
                action={{ label: c.retry, onAction: () => void loadFirst() }}
              />
            ) : null}
            {unknown ? <StateNotice kind="partial" message={c.unknown} /> : null}
            {verifiedEmpty ? <StateNotice kind="empty" message={emptyMessage} /> : null}
            {partialEmpty ? <StateNotice kind="partial" message={c.partial} /> : null}
            {items.length ? (
              <div className={styles.mailList}>
                <MailRows items={items} nested />
              </div>
            ) : null}
            {first?.data ? (
              <div className={styles.mailFooter}>
                <span className={panelStyles.note}>{totalLabel}</span>
                {revisionChanged || stale ? (
                  <StateNotice kind="error" message={c.revisionChanged} />
                ) : hasMore ? (
                  <Button
                    variant="neutral"
                    size="sm"
                    loading={loadingMore}
                    onClick={() => void loadMore()}
                  >
                    {c.loadMore}
                  </Button>
                ) : null}
              </div>
            ) : null}
          </div>
        </SheetContent>
      </Sheet>
    </>
  )
}
