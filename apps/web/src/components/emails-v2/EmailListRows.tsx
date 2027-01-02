'use client'

import { useLocale, useTranslations } from 'next-intl'
import { useEffect, useRef } from 'react'
import type { KeyboardEvent, ReactNode } from 'react'

import { Badge, Button, EmptyState, PreviewList, PreviewRow, PreviewRowMark, SaraIcon, Skeleton } from '@/design-system'
import type { MailLabel } from '@/lib/api/email-gate-emails'

import styles from './EmailListRows.module.css'

export interface EmailListRowViewModel {
  id: string
  senderName: string
  /** Sent mail (direction outbound): no unread dot; the first line shows the recipients when real data exists, else the sender quietly. */
  outbound?: boolean
  recipients?: string | null
  org?: string | null
  subject: string
  mailLabels?: readonly MailLabel[]
  /** Snippet; no AI line until Core supplies summaries. */
  preview: string
  /** ISO timestamp of the row's date; null when the mail has none. */
  receivedAt: string | null
  unread: boolean
  selected: boolean
  marks: { important: boolean; urgent: boolean; prepared: boolean }
  hasAttachment: boolean
}

export interface EmailListRowsProps {
  rows: readonly EmailListRowViewModel[]
  onSelect: (id: string) => void
  /** First page is loading: renders skeleton rows instead of the list. */
  loading?: boolean
  skeletonCount?: number
  /** More rows exist on the server: loads the next page when the end of the list scrolls into view. */
  hasMore?: boolean
  loadingMore?: boolean
  onLoadMore?: () => void
  /** Empty state action; shown only when a filter is active. */
  onResetFilters?: () => void
  hasActiveFilters?: boolean
  /** Number announced to screen readers when the list changes. */
  ariaLiveCount: number
  /** J/K, Enter and other keys are handled by the parent. */
  onKeyDown?: (event: KeyboardEvent<HTMLDivElement>) => void
  /** Optional per row action (the drafts folder's "..." menu), rendered after the date. */
  rowAction?: (id: string) => ReactNode
  /** Other folders reuse the rows with their own words. */
  copyOverride?: { listLabel?: string; emptyTitle?: string; emptyDescription?: string }
}

const LIST_TIME_ZONE = 'Europe/Vienna'

/**
 * Row date as "Do, 12.11.2026" (locale aware). The weekday and the date are separate parts so the
 * weekday can be dropped when the row is narrow (container query in the module CSS).
 */
export function formatRowDate(
  value: string | null,
  locale: string
): { weekday: string; date: string } | null {
  if (!value) return null
  const parsed = new Date(value)
  if (Number.isNaN(parsed.getTime())) return null
  const weekday = new Intl.DateTimeFormat(locale, { weekday: 'short', timeZone: LIST_TIME_ZONE })
    .format(parsed)
    .replace(/\.$/u, '')
  // The year is named only when it is not the current one (owner's date rule).
  const yearOf = new Intl.DateTimeFormat('en-CA', { year: 'numeric', timeZone: LIST_TIME_ZONE })
  const date = new Intl.DateTimeFormat(locale, {
    day: 'numeric',
    month: 'numeric',
    year: yearOf.format(parsed) === yearOf.format(new Date()) ? undefined : 'numeric',
    timeZone: LIST_TIME_ZONE,
  }).format(parsed)
  return { weekday, date }
}

export const emailRowDomId = (id: string) => `email-row-${id}`

/** Presentational list of mail rows: listbox semantics, selection by tint, bare 14 px marks. */
export function EmailListRows({
  rows,
  onSelect,
  loading = false,
  skeletonCount = 8,
  hasMore = false,
  loadingMore = false,
  onLoadMore,
  onResetFilters,
  hasActiveFilters = false,
  ariaLiveCount,
  onKeyDown,
  rowAction,
  copyOverride,
}: EmailListRowsProps) {
  const t = useTranslations('email.listV2.rows')
  const locale = useLocale()
  const sentinelRef = useRef<HTMLDivElement | null>(null)

  useEffect(() => {
    const node = sentinelRef.current
    if (!node || !hasMore || loadingMore || !onLoadMore) return
    if (typeof IntersectionObserver === 'undefined') return
    // Re-created after every page so a sentinel that is still visible fires again.
    const observer = new IntersectionObserver((entries) => {
      if (entries.some((entry) => entry.isIntersecting)) onLoadMore()
    })
    observer.observe(node)
    return () => observer.disconnect()
  }, [hasMore, loadingMore, onLoadMore, rows.length])

  const selectedRow = rows.find((row) => row.selected)

  if (loading) {
    return (
      <PreviewList aria-busy="true" aria-label={t('loading')}>
        {Array.from({ length: skeletonCount }, (_, index) => (
          <PreviewRow
            key={index}
            className={styles.skeletonRow}
            last={index === skeletonCount - 1}
            data-testid="email-row-skeleton"
          >
            <div className={styles.skeletonLine}>
              <span className={styles.skeletonName}>
                <Skeleton size="xs" />
              </span>
              <span className={styles.skeletonDate}>
                <Skeleton size="xs" />
              </span>
            </div>
            <div className={styles.skeletonSubject}>
              <Skeleton size="xs" />
            </div>
            <div className={styles.skeletonPreview}>
              <span className={styles.skeletonPreviewFirst}>
                <Skeleton size="xs" />
              </span>
              <span className={styles.skeletonPreviewLast}>
                <Skeleton size="xs" />
              </span>
            </div>
          </PreviewRow>
        ))}
      </PreviewList>
    )
  }

  if (rows.length === 0) {
    return (
      <div className={styles.empty}>
        <EmptyState
          state="empty"
          icon="navigation.email"
          title={copyOverride?.emptyTitle ?? t('emptyTitle')}
          description={copyOverride?.emptyDescription ?? t('emptyDescription')}
          action={
            hasActiveFilters && onResetFilters ? (
              <Button variant="secondary" size="sm" onClick={onResetFilters}>
                {t('resetFilters')}
              </Button>
            ) : undefined
          }
        />
      </div>
    )
  }

  return (
    <>
      <span className={styles.srOnly} role="status" aria-live="polite">
        {t('liveCount', { count: ariaLiveCount })}
      </span>
      <PreviewList
        role="listbox"
        aria-label={copyOverride?.listLabel ?? t('listLabel')}
        tabIndex={0}
        aria-activedescendant={selectedRow ? emailRowDomId(selectedRow.id) : undefined}
        onKeyDown={onKeyDown}
      >
        {rows.map((row, index) => {
          const date = formatRowDate(row.receivedAt, locale)
          return (
            <PreviewRow
              key={row.id}
              id={emailRowDomId(row.id)}
              role="option"
              aria-selected={row.selected}
              unread={row.unread}
              unreadLabel={t('unread')}
              selected={row.selected}
              last={index === rows.length - 1 && !hasMore}
              onClick={() => onSelect(row.id)}
              heading={row.outbound && row.recipients ? t('toPrefix', { names: row.recipients }) : row.senderName}
              headingQuiet={Boolean(row.outbound && !row.recipients)}
              org={row.org}
              meta={
                <>
                  {row.marks.important ? (
                    <PreviewRowMark tone="warning" label={t('important')}>
                      <SaraIcon name="status.importance" size="sm" decorative />
                    </PreviewRowMark>
                  ) : null}
                  {row.marks.urgent ? (
                    <PreviewRowMark tone="warning" label={t('urgent')}>
                      <SaraIcon name="status.urgency" size="sm" decorative />
                    </PreviewRowMark>
                  ) : null}
                  {row.marks.prepared ? (
                    <PreviewRowMark label={t('prepared')}>
                      <SaraIcon name="status.prepared" size="sm" decorative />
                    </PreviewRowMark>
                  ) : null}
                  {row.hasAttachment ? (
                    <PreviewRowMark label={t('attachment')}>
                      <SaraIcon name="navigation.files" size="sm" decorative />
                    </PreviewRowMark>
                  ) : null}
                </>
              }
              weekday={date?.weekday}
              date={date ? date.date : t('noDate')}
              action={
                rowAction ? (
                  <span className={styles.rowAction} onClick={(event) => event.stopPropagation()}>
                    {rowAction(row.id)}
                  </span>
                ) : null
              }
              subject={
                <>
                  <span className="min-w-0 truncate">{row.subject.trim() || t('noSubject')}</span>
                  {row.mailLabels?.map((label) => (
                    <Badge key={label} size="xs" tone={label === 'drop' ? 'neutral' : 'warning'} icon={false}>
                      {t(`mailLabels.${label}`)}
                    </Badge>
                  ))}
                </>
              }
              subjectClassName="flex items-center gap-1"
              preview={row.preview}
            />
          )
        })}
        {hasMore ? <div ref={sentinelRef} className={styles.sentinel} aria-hidden="true" /> : null}
        {loadingMore ? (
          <div className={styles.loadFade} role="status" aria-label={t('loadingMore')}>
            <span className={styles.spinner}>
              <SaraIcon name="status.running" size="md" decorative />
            </span>
          </div>
        ) : null}
      </PreviewList>
    </>
  )
}
