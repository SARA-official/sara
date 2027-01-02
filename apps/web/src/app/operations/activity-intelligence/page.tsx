'use client'

import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useTranslations } from 'next-intl'
import {
  Alert,
  Badge,
  Button,
  Card,
  Input,
  PanelCard,
  StatTile,
  StateNotice,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
  cn,
  type PrimitiveTone,
} from '@/design-system'
import {
  getActivityEventsDebug,
  type ActivityEventsDebugFilters,
  type ActivityEventRow,
  type ActivityQualitySummary,
} from '@/lib/api/activity-intelligence'
import { JsonBlock, LoadingRows, MetricGrid, OperationsPage, ops } from '../_parts/OperationsParts'
import { STAMP, formatDisplayStamp } from '@/i18n/formats'

function formatDateTime(value: string): string {
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return value
  return formatDisplayStamp(null, date, undefined, { style: STAMP.full })
}

function formatDuration(value: number | null): string {
  if (value === null || value === undefined) return '-'
  if (value < 1000) return `${value}ms`
  return `${Math.round(value / 100) / 10}s`
}

/** "mail.message.received" may break after a dot, not inside a word. */
function breakAtDots(value: string) {
  return value.split('.').map((part, index) => (
    <Fragment key={index}>
      {index > 0 ? (
        <>
          .<wbr />
        </>
      ) : null}
      {part}
    </Fragment>
  ))
}

function safeMetadata(metadata: Record<string, unknown>): Record<string, unknown> {
  const blocked = new Set(['body', 'content', 'text', 'raw_text', 'message', 'email_body'])
  return Object.fromEntries(Object.entries(metadata || {}).filter(([key]) => !blocked.has(key)))
}

function ResultBadge({ result }: { result: string | null }) {
  const value = result || 'unknown'
  const tone: PrimitiveTone =
    value === 'success' || value === 'accepted'
      ? 'success'
      : value === 'failure' || value === 'rejected'
        ? 'danger'
        : 'neutral'

  return (
    <Badge size="xs" tone={tone}>
      {value}
    </Badge>
  )
}

const PAGE_SIZE = 100
const OBJECT_GROUP_PREVIEW = 8

/** `loading` and `failed` are not measurements: neither may ever render as a number. */
type LedgerState = 'loading' | 'ready' | 'failed'

/** A count is only a count when the server sent a finite number; anything else is unknown. */
function measured(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

function QualityCards({
  quality,
  state,
}: {
  quality: ActivityQualitySummary | null
  state: LedgerState
}) {
  const t = useTranslations('operations.activityLedger')

  if (state === 'loading') {
    return <LoadingRows label={t('qualityLoading')} rows={1} />
  }

  const total = state === 'ready' ? measured(quality?.total) : null
  if (total === 0) {
    return <StateNotice kind="empty" message={t('qualityNoEvents')} />
  }

  const items = [
    { key: 'total', label: t('qualityEvents'), value: total, hideZero: false },
    {
      key: 'types',
      label: t('qualityEventTypes'),
      value: state === 'ready' ? measured(quality?.event_type_count) : null,
      hideZero: false,
    },
    {
      key: 'object',
      label: t('qualityMissingObjectId'),
      value: state === 'ready' ? measured(quality?.missing_object_id) : null,
      hideZero: true,
    },
    {
      key: 'surface',
      label: t('qualityMissingSurface'),
      value: state === 'ready' ? measured(quality?.missing_surface) : null,
      hideZero: true,
    },
    // A measured zero defect count is not shown; an unknown one is shown as "?".
  ].filter((item) => !(item.hideZero && item.value === 0))

  return (
    <div className={ops.stack}>
      <MetricGrid>
        {items.map((item) => (
          <StatTile
            size="sm"
            key={item.key}
            label={item.label}
            value={item.value === null ? '?' : item.value}
            title={item.value === null ? t('unknownValue') : undefined}
          />
        ))}
      </MetricGrid>
      {items.some((item) => item.value === null) && <p className={ops.meta}>{t('unknownValue')}</p>}
    </div>
  )
}

export default function ActiveIntelligencePage() {
  const t = useTranslations('operations.activityLedger')
  const [events, setEvents] = useState<ActivityEventRow[]>([])
  const [quality, setQuality] = useState<ActivityQualitySummary | null>(null)
  const [state, setState] = useState<LedgerState>('loading')
  const [refreshing, setRefreshing] = useState(false)
  const [errorDetail, setErrorDetail] = useState<string | null>(null)
  const [nextCursor, setNextCursor] = useState<string | null>(null)
  const [loadingMore, setLoadingMore] = useState(false)
  const [moreErrorDetail, setMoreErrorDetail] = useState<string | null>(null)
  const [showAllGroups, setShowAllGroups] = useState(false)
  const [eventType, setEventType] = useState('')
  const [objectType, setObjectType] = useState('')
  const [objectId, setObjectId] = useState('')
  const [sessionId, setSessionId] = useState('')
  const [userId, setUserId] = useState('')
  const [surface, setSurface] = useState('')
  const [from, setFrom] = useState('')
  const [to, setTo] = useState('')
  /** The filters the loaded rows belong to; further pages must use exactly these. */
  const appliedFilters = useRef<ActivityEventsDebugFilters>({})
  /** Bumped by every first-page load so a slower, older answer cannot overwrite a newer one. */
  const loadGeneration = useRef(0)

  const load = useCallback(
    async (showRefresh: boolean) => {
      const generation = ++loadGeneration.current
      if (showRefresh) setRefreshing(true)
      else setState('loading')
      setErrorDetail(null)
      setMoreErrorDetail(null)
      setLoadingMore(false)

      const filters: ActivityEventsDebugFilters = {
        eventType: eventType.trim() || undefined,
        objectType: objectType.trim() || undefined,
        objectId: objectId.trim() || undefined,
        sessionId: sessionId.trim() || undefined,
        userId: userId.trim() || undefined,
        surface: surface.trim() || undefined,
        from: from.trim() || undefined,
        to: to.trim() || undefined,
      }

      try {
        const response = await getActivityEventsDebug({ ...filters, limit: PAGE_SIZE })
        if (generation !== loadGeneration.current) return
        appliedFilters.current = filters
        setEvents(Array.isArray(response.events) ? response.events : [])
        setQuality(response.quality ?? null)
        setNextCursor(response.next_cursor ?? null)
        setState('ready')
      } catch (loadError) {
        if (generation !== loadGeneration.current) return
        // A failed read leaves nothing on screen that could be mistaken for a measurement.
        setEvents([])
        setQuality(null)
        setNextCursor(null)
        setErrorDetail(loadError instanceof Error ? loadError.message : null)
        setState('failed')
      } finally {
        if (generation === loadGeneration.current) setRefreshing(false)
      }
    },
    [eventType, from, objectId, objectType, sessionId, surface, to, userId]
  )

  const loadMore = useCallback(async () => {
    if (!nextCursor) return
    const generation = loadGeneration.current
    setLoadingMore(true)
    setMoreErrorDetail(null)
    try {
      const response = await getActivityEventsDebug({
        ...appliedFilters.current,
        limit: PAGE_SIZE,
        cursor: nextCursor,
      })
      if (generation !== loadGeneration.current) return
      const page = Array.isArray(response.events) ? response.events : []
      setEvents((current) => {
        const known = new Set(current.map((event) => event.id))
        return [...current, ...page.filter((event) => !known.has(event.id))]
      })
      setNextCursor(response.next_cursor ?? null)
    } catch (loadError) {
      if (generation !== loadGeneration.current) return
      // The rows already loaded stay; the cursor stays, so the same page can be asked for again.
      setMoreErrorDetail(loadError instanceof Error ? loadError.message : '')
    } finally {
      if (generation === loadGeneration.current) setLoadingMore(false)
    }
  }, [nextCursor])

  useEffect(() => {
    void load(false)
  }, [load])

  const groupedByObject = useMemo(() => {
    const groups = new Map<string, number>()
    for (const event of events) {
      const key = event.object_type
        ? `${event.object_type}:${event.object_id || 'missing'}`
        : 'global'
      groups.set(key, (groups.get(key) || 0) + 1)
    }
    return [...groups.entries()]
  }, [events])
  const visibleGroups = showAllGroups
    ? groupedByObject
    : groupedByObject.slice(0, OBJECT_GROUP_PREVIEW)
  const total = state === 'ready' ? measured(quality?.total) : null

  const loadedCount = t('loadedCount', {
    loaded: events.length,
    total: total === null ? '?' : String(total),
  })

  return (
    <OperationsPage
      wide
      title="Active Intelligence"
      description="Transparent event ledger for meaningful work activity, object lifecycle changes, and SARA support outcomes."
      actions={
        <Button
          variant="neutral"
          size="sm"
          leadingIcon="action.refresh"
          onClick={() => load(true)}
          loading={refreshing}
        >
          {refreshing ? 'Refreshing...' : 'Refresh'}
        </Button>
      }
    >
      {state === 'failed' && (
        <Alert
          tone="danger"
          icon="status.danger"
          title={t('loadFailed')}
          description={errorDetail || undefined}
        >
          <div className={ops.row}>
            <Button variant="neutral" size="sm" onClick={() => load(false)}>
              {t('retry')}
            </Button>
          </div>
        </Alert>
      )}

      <PanelCard title="Event Quality" icon="navigation.activity">
        <QualityCards quality={quality} state={state} />
      </PanelCard>

      <PanelCard title="Filters" icon="action.search">
        <div className={ops.filterGrid}>
          <Input
            size="sm"
            value={eventType}
            onChange={(event) => setEventType(event.target.value)}
            placeholder="event_type"
            aria-label="event_type"
          />
          <Input
            size="sm"
            value={objectType}
            onChange={(event) => setObjectType(event.target.value)}
            placeholder="object_type"
            aria-label="object_type"
          />
          <Input
            size="sm"
            value={objectId}
            onChange={(event) => setObjectId(event.target.value)}
            placeholder="object_id"
            aria-label="object_id"
          />
          <Input
            size="sm"
            value={sessionId}
            onChange={(event) => setSessionId(event.target.value)}
            placeholder="session_id"
            aria-label="session_id"
          />
          <Input
            size="sm"
            value={surface}
            onChange={(event) => setSurface(event.target.value)}
            placeholder="surface"
            aria-label="surface"
          />
          <Input
            size="sm"
            value={userId}
            onChange={(event) => setUserId(event.target.value)}
            placeholder="user_id"
            aria-label="user_id"
          />
          <Input
            size="sm"
            value={from}
            onChange={(event) => setFrom(event.target.value)}
            placeholder="from ISO time"
            aria-label="from ISO time"
          />
          <Input
            size="sm"
            value={to}
            onChange={(event) => setTo(event.target.value)}
            placeholder="to ISO time"
            aria-label="to ISO time"
          />
        </div>
        <div className={ops.rowEnd}>
          <Button size="sm" onClick={() => load(true)}>
            Apply
          </Button>
        </div>
      </PanelCard>

      <PanelCard title="Object Timeline Preview" icon="navigation.timeline">
        {state === 'loading' ? (
          <LoadingRows label={t('eventsLoading')} />
        ) : state === 'failed' ? (
          <StateNotice kind="partial" message={t('groupsUnknown')} />
        ) : groupedByObject.length === 0 ? (
          <StateNotice kind="empty" message={t('groupsEmpty')} />
        ) : (
          <>
            <div className={ops.grid2}>
              {visibleGroups.map(([key, count]) => (
                <Card key={key} size="sm">
                  <p className={ops.strong}>{key}</p>
                  <p className={ops.meta}>{t('groupEventCount', { count })}</p>
                </Card>
              ))}
            </div>
            <div className={ops.row}>
              <span className={ops.meta}>
                {t('groupsScope', {
                  shown: visibleGroups.length,
                  groups: groupedByObject.length,
                  loaded: events.length,
                  total: total === null ? '?' : String(total),
                })}
              </span>
              {groupedByObject.length > OBJECT_GROUP_PREVIEW && (
                <Button
                  variant="ghost"
                  appearance="link"
                  tone="accent"
                  flush
                  size="sm"
                  onClick={() => setShowAllGroups((current) => !current)}
                >
                  {showAllGroups
                    ? t('groupsShowFewer', { count: OBJECT_GROUP_PREVIEW })
                    : t('groupsShowAll', { count: groupedByObject.length })}
                </Button>
              )}
            </div>
          </>
        )}
      </PanelCard>

      <PanelCard title="Recent Activity Events" icon="navigation.activity">
        {state === 'loading' ? (
          <LoadingRows label={t('eventsLoading')} rows={6} />
        ) : state === 'failed' ? (
          <StateNotice kind="partial" message={t('eventsUnknown')} />
        ) : events.length === 0 ? (
          <StateNotice kind="empty" message={t('eventsEmpty')} />
        ) : (
          <>
            <p className={ops.meta} aria-live="polite">
              {loadedCount}
            </p>
            <Table density="compact">
              <TableHeader>
                <TableRow>
                  <TableHead>Time</TableHead>
                  <TableHead>Event</TableHead>
                  <TableHead>Surface</TableHead>
                  <TableHead>Object</TableHead>
                  <TableHead>Result</TableHead>
                  <TableHead>Duration</TableHead>
                  <TableHead>Safe Metadata</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody
                emptyColumnCount={7}
                emptyState={{ state: 'empty', title: t('eventsEmpty'), description: null }}
              >
                {events.map((event) => (
                  <TableRow key={event.id}>
                    <TableCell className={ops.nowrap}>
                      <span className={ops.meta}>{formatDateTime(event.occurred_at)}</span>
                    </TableCell>
                    <TableCell>
                      <div className={ops.eventCell}>
                        <div className={ops.strong}>{breakAtDots(event.event_type)}</div>
                        <div className={ops.meta}>
                          {event.actor_type} · {event.client || 'unknown'}
                        </div>
                      </div>
                    </TableCell>
                    <TableCell>{event.surface || '-'}</TableCell>
                    <TableCell>
                      {event.object_type ? (
                        <div className={ops.objectCell}>
                          <div>{event.object_type}</div>
                          <div className={ops.meta}>
                            {event.object_title || event.object_id || '-'}
                          </div>
                        </div>
                      ) : (
                        '-'
                      )}
                    </TableCell>
                    <TableCell>
                      <ResultBadge result={event.result} />
                    </TableCell>
                    <TableCell className={ops.nowrap}>
                      {formatDuration(event.duration_ms)}
                    </TableCell>
                    <TableCell>
                      <div className={ops.metadataCell}>
                        <JsonBlock
                          value={safeMetadata(event.metadata)}
                          label={`Safe Metadata ${event.event_type}`}
                          maxHeight="none"
                        />
                      </div>
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
            <div className={ops.row}>
              <span className={ops.meta}>{loadedCount}</span>
              {nextCursor ? (
                <Button
                  variant="neutral"
                  size="sm"
                  onClick={() => loadMore()}
                  loading={loadingMore}
                >
                  {loadingMore
                    ? t('loadingMore')
                    : moreErrorDetail !== null
                      ? t('retry')
                      : t('loadMore', { count: PAGE_SIZE })}
                </Button>
              ) : (
                <span className={ops.meta}>{t('allLoaded')}</span>
              )}
              {moreErrorDetail !== null && (
                <span role="alert" className={cn(ops.meta, ops.danger)}>
                  {t('loadMoreFailed')}
                  {moreErrorDetail ? ` (${moreErrorDetail})` : ''}
                </span>
              )}
            </div>
          </>
        )}
      </PanelCard>
    </OperationsPage>
  )
}
