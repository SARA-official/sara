'use client'

import Link from 'next/link'
import { useFormatter, useTranslations } from 'next-intl'
import { useCallback, useEffect, useRef, useState } from 'react'

import {
  Alert,
  Button,
  Card,
  EmptyState,
  PanelCard,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Skeleton,
  StackedBar,
  StatTile,
  StateNotice,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
  cn,
  type StackedBarTone,
} from '@/design-system'
import { SettingsGroup } from '@/components/settings/shared/SettingsControls'
import {
  emailIntentPresentationLabel,
  emailIntentPresentationScopeLabel,
} from '@/lib/api/email-gate-emails'
import {
  getInboundEmailMessages,
  getInboundEmailSummary,
  isForbidden,
  type InboundEmailBand,
  type InboundEmailListItem,
  type InboundEmailSummary,
  type InboundEmailVerdict,
  type InboundEmailWindow,
} from '@/lib/api/settings-inbound-email'

import styles from './inbound-email.module.css'
import {
  formatCount,
  formatDateTime,
  SETTINGS_INBOUND_EMAIL_NAMESPACE,
  type InboundEmailTranslator,
} from './messages'
import { VerdictBadge, verdictLabel } from './VerdictBadge'

/**
 * Overview of how recent mail was rated (spec §4).
 *
 * Two blocks over one window: the distribution, whose counts are the filter controls, and the
 * list of recent mail. Both loaders are injected so the panel can be exercised with fixtures
 * instead of a stubbed `fetch`.
 */

const WINDOW_OPTIONS: readonly InboundEmailWindow[] = ['7d', '30d', '90d'] as const

const BAND_LABEL_KEY: Record<InboundEmailBand, string> = {
  high: 'rating.band.high',
  normal: 'rating.band.normal',
  low: 'rating.band.low',
}

/**
 * Distribution segments. Every segment's number is also written out next to it: the bar is never
 * the sole carrier (spec §8).
 */
const DISTRIBUTION: ReadonlyArray<{
  verdict: InboundEmailVerdict
  tone: StackedBarTone
}> = [
  { verdict: 'accepted', tone: 'done' },
  { verdict: 'held_back', tone: 'proposal' },
  { verdict: 'blocked', tone: 'danger' },
  { verdict: 'needs_review', tone: 'waiting' },
  { verdict: 'unrated', tone: 'open' },
]

function countFor(summary: InboundEmailSummary, verdict: InboundEmailVerdict): number {
  switch (verdict) {
    case 'accepted':
      return summary.counts.accepted
    case 'blocked':
      return summary.counts.blocked
    case 'held_back':
      return summary.counts.held_back
    case 'needs_review':
      return summary.counts.needs_review
    case 'unrated':
      return summary.counts.unrated
  }
}

function senderLabel(item: InboundEmailListItem, t: InboundEmailTranslator): string {
  return item.sender.name ?? item.sender.address ?? t('overview.unknownSender')
}

function subjectLabel(item: InboundEmailListItem, t: InboundEmailTranslator): string {
  const subject = item.subject?.trim()
  return subject && subject.length > 0 ? subject : t('overview.noSubject')
}

function messageHref(id: string): string {
  return `/settings/inbound-email/message?id=${encodeURIComponent(id)}`
}

function errorMessage(caught: unknown, t: InboundEmailTranslator): string {
  return caught instanceof Error && caught.message.trim().length > 0
    ? caught.message
    : t('state.error')
}

/** A cancelled request is not a failure, so it must never reach the error state. */
function isAbortError(caught: unknown): boolean {
  return (
    typeof caught === 'object' &&
    caught !== null &&
    (caught as { name?: unknown }).name === 'AbortError'
  )
}

interface CountTileProps {
  label: string
  count: number
  pressed: boolean
  onSelect: () => void
}

function CountTile({ label, count, pressed, onSelect }: CountTileProps) {
  const format = useFormatter()
  return (
    <StatTile
      size="sm"
      label={label}
      value={formatCount(format, count)}
      pressed={pressed}
      onSelect={onSelect}
    />
  )
}

export interface InboundEmailOverviewPanelProps {
  initialWindow?: InboundEmailWindow
  loadSummary?: typeof getInboundEmailSummary
  loadMessages?: typeof getInboundEmailMessages
}

export function InboundEmailOverviewPanel({
  initialWindow = '7d',
  loadSummary = getInboundEmailSummary,
  loadMessages = getInboundEmailMessages,
}: InboundEmailOverviewPanelProps) {
  const t = useTranslations(SETTINGS_INBOUND_EMAIL_NAMESPACE)
  const tSettingsNavigation = useTranslations('settings.navigation')
  const format = useFormatter()
  const [windowKey, setWindowKey] = useState<InboundEmailWindow>(initialWindow)
  const [verdictFilter, setVerdictFilter] = useState<InboundEmailVerdict | null>(null)
  const [summary, setSummary] = useState<InboundEmailSummary | null>(null)
  const [items, setItems] = useState<InboundEmailListItem[]>([])
  const [cursor, setCursor] = useState<string | null>(null)
  const [loading, setLoading] = useState(true)
  const [loadingMore, setLoadingMore] = useState(false)
  const [error, setError] = useState<unknown>(null)

  /*
   * The window and the verdict filter can both change while a request is in flight. Only the
   * newest request may write state: the obsolete one is aborted, and its controller is no longer
   * the current one, so a loader that ignores the signal still cannot overwrite a newer answer
   * with an older one — the controls and the table always describe the same selection.
   */
  const loadRequest = useRef<AbortController | null>(null)
  const olderRequest = useRef<AbortController | null>(null)

  const load = useCallback(async () => {
    loadRequest.current?.abort()
    // An older page belongs to the selection that requested it, so it is obsolete too.
    olderRequest.current?.abort()
    olderRequest.current = null
    const controller = new AbortController()
    loadRequest.current = controller
    setLoading(true)
    setError(null)
    try {
      const [loadedSummary, loadedMessages] = await Promise.all([
        loadSummary({ window: windowKey, signal: controller.signal }),
        loadMessages({
          window: windowKey,
          signal: controller.signal,
          ...(verdictFilter ? { verdict: verdictFilter } : {}),
        }),
      ])
      if (loadRequest.current !== controller) return
      setSummary(loadedSummary)
      setItems(loadedMessages.items)
      setCursor(loadedMessages.next_cursor)
    } catch (caught) {
      if (loadRequest.current !== controller || isAbortError(caught)) return
      setError(caught)
    } finally {
      if (loadRequest.current === controller) setLoading(false)
    }
  }, [loadMessages, loadSummary, verdictFilter, windowKey])

  useEffect(() => {
    void load()
    return () => {
      loadRequest.current?.abort()
      olderRequest.current?.abort()
    }
  }, [load])

  const loadOlder = useCallback(async () => {
    if (!cursor) return
    const controller = new AbortController()
    olderRequest.current = controller
    setLoadingMore(true)
    setError(null)
    try {
      const page = await loadMessages({
        window: windowKey,
        cursor,
        signal: controller.signal,
        ...(verdictFilter ? { verdict: verdictFilter } : {}),
      })
      // A newer view load has replaced the selection this page was requested for.
      if (olderRequest.current !== controller) return
      setItems((previous) => [...previous, ...page.items])
      setCursor(page.next_cursor)
    } catch (caught) {
      if (olderRequest.current !== controller || isAbortError(caught)) return
      setError(caught)
    } finally {
      // Only one older-page request can be in flight — the button is disabled while it runs.
      setLoadingMore(false)
    }
  }, [cursor, loadMessages, verdictFilter, windowKey])

  /* A forbidden state must not offer the action it forbids: no window selector, no retry. */
  if (isForbidden(error)) {
    return (
      <EmptyState
        state="forbidden"
        title={t('state.forbidden')}
        description={t('state.forbiddenDescription')}
      />
    )
  }

  if (loading && !summary) {
    return (
      <div className={styles.page} role="status" aria-label={t('state.loading')}>
        <Card className={styles.stack}>
          <Skeleton size="sm" className={styles.skeletonTitle} />
          <div className={cn(styles.grid, styles.gridTwo)}>
            {[0, 1, 2, 3].map((index) => (
              <Skeleton key={index} className={styles.skeletonBlock} />
            ))}
          </div>
        </Card>
        <Card className={styles.stack}>
          <Skeleton size="sm" className={styles.skeletonTitle} />
          <Skeleton size="lg" />
          <Skeleton size="lg" />
          <Skeleton size="lg" />
        </Card>
      </div>
    )
  }

  const partIds = [
    'security',
    'intake',
    'sender_visibility',
    'topic',
    'rating',
    'intent',
    'classification',
  ] as const
  const partsPanel = summary ? (
    <SettingsGroup
        padded
        title={t('parts.heading')}
        description={t('parts.description')}
        wrapDescription
      >
      <div className={cn(styles.grid, styles.gridTwo)}>
        {partIds.map((id) => {
          const part = summary.parts?.find((candidate) => candidate.id === id)
          return (
            <PanelCard
              key={id}
              as="h3"
              tone="inset"
              title={t(`parts.${id}.label`)}
              description={t(`parts.${id}.purpose`)}
              aside={t(`parts.state.${part?.state ?? 'unknown'}`)}
            >
              <p className={styles.meta}>{t(`parts.cost.${part?.cost_kind ?? 'unknown'}`)}</p>
              {id === 'sender_visibility' ? (
                <Link href="/settings/email-hidden" className={styles.link}>
                  {t('parts.sender_visibility.label')}
                </Link>
              ) : part?.configuration === 'available' && part.settings_href ? (
                <Link href={part.settings_href} className={styles.link}>
                  {tSettingsNavigation('title')}
                </Link>
              ) : part && part.configuration !== 'available' ? (
                <p className={styles.meta}>{t(`parts.configuration.${part.configuration}`)}</p>
              ) : null}
            </PanelCard>
          )
        })}
      </div>
    </SettingsGroup>
  ) : null

  const total = summary?.total ?? 0
  const mailboxConnected = summary?.mailbox.connected ?? false

  const errorAlert = error ? (
    <Alert tone="danger" icon="status.error">
      <div className={styles.rowBetween}>
        <span>{errorMessage(error, t)}</span>
        <Button
          variant="secondary"
          size="sm"
          leadingIcon="action.refresh"
          onClick={() => void load()}
        >
          {t('state.errorRetry')}
        </Button>
      </div>
    </Alert>
  ) : null

  if (!summary) {
    return <div className={styles.page}>{errorAlert}</div>
  }

  /* No mailbox is the empty state with a way forward, never an error (spec §8). */
  if (!mailboxConnected) {
    return (
      <div className={styles.page}>
        {errorAlert}
        {partsPanel}
        <EmptyState
          state="empty"
          icon="entity.email"
          title={t('overview.recent')}
          description={t('overview.empty.noMailbox')}
          action={
            <Button asChild variant="secondary" size="sm">
              <Link href="/settings/integrations">{t('overview.empty.connect')}</Link>
            </Button>
          }
        />
      </div>
    )
  }

  return (
    <div className={styles.page}>
      {errorAlert}
      {partsPanel}

      <div className={styles.row}>
        <Select
          value={windowKey}
          onValueChange={(value) => setWindowKey(value as InboundEmailWindow)}
        >
          <SelectTrigger size="sm" aria-label={t('window.label')}>
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {WINDOW_OPTIONS.map((option) => (
              <SelectItem key={option} value={option}>
                {t(`window.${option}`)}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>

      <SettingsGroup
        padded
        title={t('overview.distributionLabel')}
        description={t('overview.summary', {
          count: total,
          window: t(`window.inline.${windowKey}`),
        })}
        wrapDescription
      >
        <StackedBar
          label={t('overview.distributionLabel')}
          segments={DISTRIBUTION.map((segment) => ({
            key: segment.verdict,
            label: verdictLabel(segment.verdict, t),
            count: countFor(summary, segment.verdict),
            tone: segment.tone,
          }))}
        />

        <div role="group" aria-label={t('overview.distributionLabel')} className={styles.tiles}>
          <CountTile
            label={t('overview.arrived')}
            count={total}
            pressed={verdictFilter === null}
            onSelect={() => setVerdictFilter(null)}
          />
          {DISTRIBUTION.map((segment) => (
            <CountTile
              key={segment.verdict}
              label={verdictLabel(segment.verdict, t)}
              count={countFor(summary, segment.verdict)}
              pressed={verdictFilter === segment.verdict}
              onSelect={() => setVerdictFilter(segment.verdict)}
            />
          ))}
        </div>
      </SettingsGroup>

      <SettingsGroup
        padded
        title={t('overview.recent')}
        description={
          verdictFilter
            ? t('overview.filteredBy', { verdict: verdictLabel(verdictFilter, t) })
            : undefined
        }
        headerAction={
          verdictFilter ? (
            <Button variant="ghost" size="sm" onClick={() => setVerdictFilter(null)}>
              {t('overview.clearFilter')}
            </Button>
          ) : undefined
        }
        wrapDescription
      >
        {items.length === 0 ? (
          <StateNotice
            kind={verdictFilter ? 'filteredEmpty' : 'empty'}
            message={t(verdictFilter ? 'overview.empty.filtered' : 'overview.empty.rated')}
          />
        ) : (
          <>
            <Table density="compact">
              <TableHeader>
                <TableRow className={styles.headRow}>
                  <TableHead>{t('overview.column.sender')}</TableHead>
                  <TableHead>{t('overview.column.subject')}</TableHead>
                  <TableHead>{t('overview.column.verdict')}</TableHead>
                  <TableHead>{t('overview.column.importance')}</TableHead>
                  <TableHead>Absicht</TableHead>
                  <TableHead>{t('overview.column.urgency')}</TableHead>
                  <TableHead>{t('overview.column.handledBy')}</TableHead>
                  <TableHead>{t('overview.column.received')}</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {items.map((item) => {
                  const subject = subjectLabel(item, t)
                  /* rating === null means the rating stage produced nothing. Nothing from a
                     neighbouring stage is put in its place; the cells say so instead. */
                  const rating = item.rating
                  return (
                    <TableRow key={item.id}>
                      <TableCell className={styles.senderCell}>{senderLabel(item, t)}</TableCell>
                      <TableCell className={styles.subjectCell}>
                        <Link
                          href={messageHref(item.id)}
                          aria-label={t('overview.explainLink', { subject })}
                          className={styles.subjectLink}
                        >
                          {subject}
                        </Link>
                      </TableCell>
                      <TableCell>
                        <VerdictBadge verdict={item.verdict} confidence={item.confidence} />
                      </TableCell>
                      <TableCell>
                        {rating?.importance
                          ? t(BAND_LABEL_KEY[rating.importance])
                          : t('verdict.unrated')}
                      </TableCell>
                      <TableCell title={emailIntentPresentationScopeLabel(item.intent)}>
                        {emailIntentPresentationLabel(item.intent, { paymentLabel: t('verdict.paymentIntent') })}
                      </TableCell>
                      <TableCell>
                        {rating?.urgency ? t(BAND_LABEL_KEY[rating.urgency]) : t('verdict.unrated')}
                      </TableCell>
                      <TableCell>
                        {rating?.handled_by ? rating.handled_by.name : t('advanced.notRecorded')}
                      </TableCell>
                      <TableCell>
                        {formatDateTime(format, item.received_at) ?? t('advanced.notRecorded')}
                      </TableCell>
                    </TableRow>
                  )
                })}
              </TableBody>
            </Table>

            {cursor ? (
              <div className={styles.row}>
                <Button
                  variant="secondary"
                  size="sm"
                  loading={loadingMore}
                  onClick={() => void loadOlder()}
                >
                  {t('overview.loadMore')}
                </Button>
              </div>
            ) : null}
          </>
        )}
      </SettingsGroup>
    </div>
  )
}
