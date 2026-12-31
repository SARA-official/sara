'use client'

import { useFormatter, useTranslations } from 'next-intl'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import * as React from 'react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'

import {
  Alert,
  AlertDescription,
  Badge,
  Button,
  DrawerHandle,
  PanelCard,
  SaraIcon,
  SegmentedControl,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Sheet,
  SheetContent,
  StateNotice,
  StatTile,
  cn,
  useDrawerSnap,
} from '@/design-system'
import { useNarrowViewport } from '@/design-system/utilities'
import {
  isForbidden,
  simulateInboundEmailExpert,
  type InboundEmailFactor,
  type InboundEmailSimulation,
  type InboundEmailSimulationDraftSettings,
  type InboundEmailSimulationFacts,
  type InboundEmailSimulationOutcome,
  type InboundEmailSimulationRow,
  type InboundEmailWindow,
} from '@/lib/api/settings-inbound-email'
import { getActiveWorkspaceId } from '@/lib/active-workspace'
import { getTenantId, useAuth } from '@/lib/supabase/auth-context'

import { factorLabel } from './InboundEmailMessagePanel'
import styles from './inbound-email.module.css'
import {
  formatConfidence,
  formatDateTime,
  formatScore,
  SETTINGS_INBOUND_EMAIL_NAMESPACE,
} from './messages'
import { VerdictBadge } from './VerdictBadge'

const PREVIEW_LIMIT = 10
const DRAWER_MAX_SHARE = 0.92
const DRAWER_START_SHARE = 0.72
const DRAWER_MIN_HEIGHT = 160
/** One arrow key press. The drag itself is free; these rungs only give the keyboard its steps. */
const DRAWER_KEY_STEP = 32

/** Every height the arrow keys can reach, from the smallest to the largest the window allows. */
function drawerRungs(): number[] {
  const max = Math.max(DRAWER_MIN_HEIGHT, Math.round(window.innerHeight * DRAWER_MAX_SHARE))
  const rungs: number[] = []
  for (let height = DRAWER_MIN_HEIGHT; height < max; height += DRAWER_KEY_STEP) rungs.push(height)
  return [...rungs, max]
}
const PREVIEW_CONTINUATION_GC_MS = 5 * 60 * 1000
const WINDOWS: readonly InboundEmailWindow[] = ['7d', '30d', '90d']

type PreviewStatus = 'idle' | 'loading' | 'loadingMore' | 'ready' | 'error' | 'forbidden'
type SimulationFacts = InboundEmailSimulationRow['before_facts']

const STAGE_STATUS_KEYS = {
  complete: 'complete',
  missing: 'missing',
  incomplete: 'incomplete',
  skipped: 'skipped',
  unavailable: 'unavailable',
  failed: 'failed',
} as const

const ROUTE_DECISION_KEYS: Record<string, string> = {
  priority: 'priority',
  normal: 'normal',
  hold: 'hold',
  suppress: 'suppress',
  manual_review: 'manualReview',
}

const TAKEOVER_STATUS_KEYS: Record<string, string> = {
  none: 'none',
  suggested: 'suggested',
  deferred: 'deferred',
  unavailable: 'unavailable',
}

function isAbortError(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    (error as { name?: unknown }).name === 'AbortError'
  )
}

function senderLabel(row: InboundEmailSimulationRow, fallback: string): string {
  return row.sender.name ?? row.sender.address ?? fallback
}

function subjectLabel(row: InboundEmailSimulationRow, fallback: string): string {
  return row.subject?.trim() || fallback
}

function verdictLabel(
  verdict: InboundEmailSimulationOutcome['verdict'],
  t: ReturnType<typeof useTranslations>
): string {
  const key =
    verdict === 'held_back'
      ? 'verdict.heldBack'
      : verdict === 'needs_review'
        ? 'verdict.needsReview'
        : `verdict.${verdict}`
  return t(key)
}

function mergeRows(
  current: InboundEmailSimulationRow[],
  incoming: InboundEmailSimulationRow[]
): InboundEmailSimulationRow[] {
  const rows = new Map(current.map((row) => [row.id, row]))
  for (const row of incoming) rows.set(row.id, row)
  return [...rows.values()]
}

function OutcomeSummary({ outcome }: { outcome: InboundEmailSimulationOutcome }) {
  const t = useTranslations(SETTINGS_INBOUND_EMAIL_NAMESPACE)
  return (
    <div className={styles.row}>
      <VerdictBadge verdict={outcome.verdict} confidence={outcome.confidence} />
      {outcome.importance ? (
        <Badge size="xs" icon={false}>
          {t(`rating.band.${outcome.importance}`)}
        </Badge>
      ) : null}
    </div>
  )
}

function FactorList({ factors }: { factors: InboundEmailFactor[] }) {
  const t = useTranslations(SETTINGS_INBOUND_EMAIL_NAMESPACE)
  const format = useFormatter()
  if (factors.length === 0) return null
  return (
    <ul className={cn(styles.list, styles.row)}>
      {factors.map((factor, index) => (
        <li key={`${factor.code}:${index}`}>
          <Badge size="xs" icon={false}>
            {factorLabel(factor.code, t) ?? factor.code}
            {factor.value === null ? null : ` ${formatScore(format, factor.value)}`}
          </Badge>
        </li>
      ))}
    </ul>
  )
}

function ReasonList({ reasons }: { reasons: string[] }) {
  const t = useTranslations(SETTINGS_INBOUND_EMAIL_NAMESPACE)
  if (reasons.length === 0) return null
  return (
    <ul className={cn(styles.list, styles.row)}>
      {reasons.map((reason, index) => (
        <li key={`${reason}:${index}`}>
          <Badge size="xs" icon={false}>
            {factorLabel(reason, t) ?? reason}
          </Badge>
        </li>
      ))}
    </ul>
  )
}

function StageFacts({ facts }: { facts: SimulationFacts }) {
  const t = useTranslations(SETTINGS_INBOUND_EMAIL_NAMESPACE)
  const tc = useTranslations('settings.inboundEmailExpertCanonical')
  const format = useFormatter()
  const notRecorded = t('advanced.notRecorded')
  const score = (value: number | null) => formatScore(format, value) ?? notRecorded
  const named = (value: { name: string } | null) => value?.name ?? notRecorded
  const stageStatus = (value: keyof typeof STAGE_STATUS_KEYS) =>
    tc(`preview.stageStatus.${STAGE_STATUS_KEYS[value]}`)
  const routeDecision = (value: string | null) => {
    if (!value) return notRecorded
    const key =
      ROUTE_DECISION_KEYS[
        value
          .trim()
          .toLowerCase()
          .replace(/[\s-]+/gu, '_')
      ]
    return key ? tc(`preview.routeDecision.${key}`) : notRecorded
  }
  const takeoverStatus = (value: string) => {
    const key =
      TAKEOVER_STATUS_KEYS[
        value
          .trim()
          .toLowerCase()
          .replace(/[\s-]+/gu, '_')
      ]
    return key ? tc(`preview.takeoverStatus.${key}`) : notRecorded
  }

  const stages: Array<{
    key: keyof InboundEmailSimulationFacts
    heading: string
    status: string
    metrics: Array<{ label: string; value: string }>
    factors: InboundEmailFactor[]
    reasons: string[]
  }> = [
    {
      key: 'intake',
      heading: t('expert.pipeline.intake.heading'),
      status: stageStatus(facts.intake.status),
      metrics: [
        { label: tc('preview.metric.trust'), value: score(facts.intake.trust_score) },
        { label: tc('preview.metric.relevance'), value: score(facts.intake.relevance_score) },
        { label: tc('preview.metric.verdict'), value: verdictLabel(facts.intake.verdict, t) },
        {
          label: tc('preview.metric.confidence'),
          value: facts.intake.confidence ? t(`confidence.${facts.intake.confidence}`) : notRecorded,
        },
      ],
      factors: [...facts.intake.trust_factors, ...facts.intake.relevance_factors],
      reasons: facts.intake.reasons,
    },
    {
      key: 'topic',
      heading: t('expert.pipeline.topic.heading'),
      status: stageStatus(facts.topic.status),
      metrics: [
        { label: tc('preview.metric.topicScore'), value: score(facts.topic.score) },
        { label: tc('preview.metric.handledBy'), value: named(facts.topic.best_match) },
        { label: tc('preview.metric.route'), value: routeDecision(facts.topic.route_decision) },
      ],
      factors: facts.topic.reasons,
      reasons: [],
    },
    {
      key: 'rating',
      heading: t('expert.pipeline.rating.heading'),
      status: stageStatus(facts.rating.status),
      metrics: [
        {
          label: tc('preview.metric.importance'),
          value: facts.rating.importance.band
            ? `${t(`rating.band.${facts.rating.importance.band}`)} · ${score(facts.rating.importance.score)}`
            : score(facts.rating.importance.score),
        },
        {
          label: tc('preview.metric.urgency'),
          value: facts.rating.urgency.band
            ? `${t(`rating.band.${facts.rating.urgency.band}`)} · ${score(facts.rating.urgency.score)}`
            : score(facts.rating.urgency.score),
        },
        { label: tc('preview.metric.handledBy'), value: named(facts.rating.handled_by) },
        {
          label: tc('preview.metric.takeover'),
          value: facts.rating.takeover
            ? `${takeoverStatus(facts.rating.takeover.status)} · ${formatConfidence(format, facts.rating.takeover.confidence) ?? notRecorded}`
            : notRecorded,
        },
      ],
      factors: [],
      reasons: [...facts.rating.reasons, ...(facts.rating.takeover?.reasons ?? [])],
    },
  ]

  return (
    <div className={styles.stack}>
      {stages.map((stage) => (
        <PanelCard
          key={stage.key}
          as="h4"
          tone="inset"
          title={stage.heading}
          actions={
            <Badge size="xs" icon={false}>
              {stage.status}
            </Badge>
          }
        >
          <div className={cn(styles.grid, styles.metricGrid)}>
            {stage.metrics.map((metric) => (
              <StatTile key={metric.label} size="sm" label={metric.label} value={metric.value} />
            ))}
          </div>
          <FactorList factors={stage.factors} />
          <ReasonList reasons={stage.reasons} />
        </PanelCard>
      ))}
    </div>
  )
}

function SelectedDetails({
  row,
  onClose,
}: {
  row: InboundEmailSimulationRow | null
  onClose: () => void
}) {
  const t = useTranslations(SETTINGS_INBOUND_EMAIL_NAMESPACE)
  const tc = useTranslations('settings.inboundEmailExpertCanonical')
  const [view, setView] = useState<'before' | 'after'>('after')

  useEffect(() => setView('after'), [row?.id])

  if (!row) {
    return <StateNotice kind="empty" message={tc('preview.detailsPrompt')} />
  }

  const after =
    row.availability.status === 'complete' && row.after_facts !== null ? row.after : null
  const afterAvailable = after !== null
  const facts =
    view === 'after' && afterAvailable ? (row.after_facts ?? row.before_facts) : row.before_facts

  return (
    <div className={styles.stack}>
      <div className={styles.fieldHead}>
        <div className={cn(styles.stackTight, styles.fieldText)}>
          <p className={styles.strong}>{subjectLabel(row, t('overview.noSubject'))}</p>
          <p className={styles.meta}>{senderLabel(row, t('overview.unknownSender'))}</p>
        </div>
        <Button
          iconOnly
          icon="action.close"
          variant="ghost"
          size="sm"
          aria-label={tc('preview.closeDetails')}
          onClick={onClose}
        />
      </div>

      <div className={styles.comparison}>
        <div className={styles.stackTight}>
          <p className={styles.meta}>{tc('preview.current')}</p>
          <OutcomeSummary outcome={row.before} />
        </div>
        <SaraIcon name="navigation.forward" size="md" decorative />
        <div className={styles.stackTight}>
          <p className={styles.meta}>{tc('preview.draft')}</p>
          {afterAvailable ? (
            <OutcomeSummary outcome={after} />
          ) : (
            <Badge size="xs" icon="status.info">
              {tc('preview.unavailable')}
            </Badge>
          )}
        </div>
      </div>

      {afterAvailable && after.verdict !== 'accepted' ? (
        <Alert tone="info" icon="status.info">
          <AlertDescription>{tc('preview.notAcceptedHint')}</AlertDescription>
        </Alert>
      ) : null}

      {!afterAvailable ? (
        <Alert tone="danger" icon="status.error">
          <AlertDescription>
            {tc('preview.simulationUnavailable')}
            {row.availability.reason
              ? ` ${tc(`preview.availabilityReason.${row.availability.reason}`)}`
              : ''}
          </AlertDescription>
        </Alert>
      ) : null}

      <div className={styles.row}>
        <SegmentedControl
          semantics="group"
          size="sm"
          label={tc('preview.beforeAfter')}
          value={view}
          onValueChange={(next) => setView(next as 'before' | 'after')}
          options={[
            { value: 'before', label: tc('preview.current') },
            { value: 'after', label: tc('preview.draft'), disabled: !afterAvailable },
          ]}
        />
      </div>

      <StageFacts facts={facts} />
    </div>
  )
}

export interface InboundEmailExpertPreviewDrawerProps {
  draftSettings: InboundEmailSimulationDraftSettings
  draftKey: string
  simulate?: typeof simulateInboundEmailExpert
}

export function InboundEmailExpertPreviewDrawer({
  draftSettings,
  draftKey,
  simulate = simulateInboundEmailExpert,
}: InboundEmailExpertPreviewDrawerProps) {
  const t = useTranslations(SETTINGS_INBOUND_EMAIL_NAMESPACE)
  const tc = useTranslations('settings.inboundEmailExpertCanonical')
  const format = useFormatter()
  const { user } = useAuth()
  const queryClient = useQueryClient()
  const [open, setOpen] = useState(false)
  const [windowKey, setWindowKey] = useState<InboundEmailWindow>('7d')
  const [status, setStatus] = useState<PreviewStatus>('idle')
  const [result, setResult] = useState<InboundEmailSimulation | null>(null)
  const [rows, setRows] = useState<InboundEmailSimulationRow[]>([])
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [calculatedDraftKey, setCalculatedDraftKey] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const phone = useNarrowViewport()
  const [drawerHeight, setDrawerHeight] = useState<number | null>(null)
  const detailPanel = useRef<HTMLElement>(null)
  const selectedSubject = useRef<HTMLButtonElement | null>(null)
  const trigger = useRef<HTMLButtonElement>(null)
  const request = useRef<AbortController | null>(null)
  const requestIdentity = useRef(0)

  const authorityKey = useMemo(() => {
    if (!user) return null
    return `${user.id}:${getActiveWorkspaceId(user.id) ?? getTenantId(user)}`
  }, [user])
  const firstPageQueryKey = useMemo(
    () =>
      [
        'settings',
        'inbound-email',
        'expert-preview',
        authorityKey ?? 'unavailable',
        draftKey,
        windowKey,
        PREVIEW_LIMIT,
      ] as const,
    [authorityKey, draftKey, windowKey]
  )
  const firstPageQuery = useQuery({
    queryKey: firstPageQueryKey,
    queryFn: () =>
      simulate({
        draftSettings,
        window: windowKey,
        sampleSize: PREVIEW_LIMIT,
      }),
    enabled: false,
    staleTime: Number.POSITIVE_INFINITY,
    gcTime: PREVIEW_CONTINUATION_GC_MS,
    retry: false,
  })

  const stale = calculatedDraftKey !== null && calculatedDraftKey !== draftKey
  const selected = useMemo(
    () => rows.find((row) => row.id === selectedId) ?? null,
    [rows, selectedId]
  )
  const changedCount = rows.filter((row) => row.changed).length

  useEffect(
    () => () => {
      requestIdentity.current += 1
      request.current?.abort()
    },
    []
  )

  useEffect(() => {
    if (result !== null) return
    if (firstPageQuery.data) {
      setRows(firstPageQuery.data.rows)
      setResult(firstPageQuery.data)
      setCalculatedDraftKey(draftKey)
      setSelectedId(null)
      setError(null)
      setStatus('ready')
      return
    }
    if (firstPageQuery.fetchStatus === 'fetching') {
      setError(null)
      setStatus('loading')
      return
    }
    if (!firstPageQuery.error) return
    if (isForbidden(firstPageQuery.error)) {
      setStatus('forbidden')
      return
    }
    setError(
      firstPageQuery.error instanceof Error
        ? firstPageQuery.error.message
        : tc('preview.simulationUnavailable')
    )
    setStatus('error')
  }, [draftKey, firstPageQuery.data, firstPageQuery.error, firstPageQuery.fetchStatus, result, tc])

  const calculate = useCallback(
    async (append: boolean) => {
      if (append && (!result?.next_cursor || stale)) return
      if (!authorityKey) return
      request.current?.abort()
      const controller = append ? new AbortController() : null
      const identity = requestIdentity.current + 1
      requestIdentity.current = identity
      request.current = controller
      setStatus(append ? 'loadingMore' : 'loading')
      setError(null)
      try {
        const next = append
          ? await simulate({
              draftSettings,
              window: windowKey,
              sampleSize: PREVIEW_LIMIT,
              cursor: result!.next_cursor!,
              draftFingerprint: result!.draft_fingerprint,
              signal: controller!.signal,
            })
          : await queryClient.fetchQuery({
              queryKey: firstPageQueryKey,
              queryFn: () =>
                simulate({
                  draftSettings,
                  window: windowKey,
                  sampleSize: PREVIEW_LIMIT,
                }),
              staleTime: result ? 0 : Number.POSITIVE_INFINITY,
              gcTime: PREVIEW_CONTINUATION_GC_MS,
              retry: false,
            })
        if (requestIdentity.current !== identity || controller?.signal.aborted) return
        if (append && result && next.draft_fingerprint !== result.draft_fingerprint) {
          throw new Error(tc('preview.simulationUnavailable'))
        }
        setRows((current) => (append ? mergeRows(current, next.rows) : next.rows))
        setResult(next)
        setCalculatedDraftKey(draftKey)
        if (!append) setSelectedId(null)
        setStatus('ready')
      } catch (caught) {
        if (
          requestIdentity.current !== identity ||
          controller?.signal.aborted ||
          isAbortError(caught)
        )
          return
        if (isForbidden(caught)) {
          setStatus('forbidden')
          return
        }
        setError(caught instanceof Error ? caught.message : tc('preview.simulationUnavailable'))
        setStatus('error')
      }
    },
    [
      authorityKey,
      draftKey,
      draftSettings,
      firstPageQueryKey,
      queryClient,
      result,
      simulate,
      stale,
      tc,
      windowKey,
    ]
  )

  const changeWindow = (value: string) => {
    requestIdentity.current += 1
    request.current?.abort()
    request.current = null
    setWindowKey(value as InboundEmailWindow)
    setStatus('idle')
    setResult(null)
    setRows([])
    setSelectedId(null)
    setCalculatedDraftKey(null)
    setError(null)
  }

  const changeOpen = (nextOpen: boolean) => {
    setOpen(nextOpen)
    if (!nextOpen) {
      requestIdentity.current += 1
      request.current?.abort()
      request.current = null
      if (status === 'loadingMore') setStatus(result ? 'ready' : 'idle')
    }
  }

  // On phones both panes share the drawer scroll. Bring the chosen details into view below the table.
  const showDetails = useCallback(() => {
    detailPanel.current?.focus({ preventScroll: true })
    detailPanel.current?.scrollIntoView({ block: 'start' })
  }, [])
  useEffect(() => {
    if (phone && selectedId) showDetails()
  }, [phone, selectedId, showDetails])

  // Only the desktop sheet has free dragging. On a phone the shared drawer owns all three heights.
  const currentHeight = () => drawerHeight ?? Math.round(window.innerHeight * DRAWER_START_SHARE)
  const resizeTo = (height: number) => {
    const rungs = drawerRungs()
    setDrawerHeight(
      Math.round(Math.min(rungs[rungs.length - 1]!, Math.max(DRAWER_MIN_HEIGHT, height)))
    )
  }
  const rungs = open && !phone ? drawerRungs() : []
  const nearestRung = rungs.reduce(
    (best, height, index) =>
      Math.abs(height - currentHeight()) < Math.abs(rungs[best]! - currentHeight()) ? index : best,
    0
  )
  const snap = useDrawerSnap({
    available: 0,
    stops: {
      heights: drawerRungs,
      index: nearestRung,
      currentHeight,
      onDragStart: currentHeight,
      onDragFrame: resizeTo,
      onSettle: (rung, height, source) => {
        if (source === 'drag') resizeTo(height)
        else if (source === 'key') resizeTo(drawerRungs()[rung] ?? height)
      },
    },
  })
  /* The heading is a drag area too, as large as the texts; the keyboard uses the handle. */
  const dragArea = {
    className: 'block cursor-row-resize touch-none select-none',
    onPointerDown: snap.handleProps.onPointerDown,
    onPointerMove: snap.handleProps.onPointerMove,
    onPointerUp: snap.handleProps.onPointerUp,
    onPointerCancel: snap.handleProps.onPointerCancel,
  } as React.HTMLAttributes<HTMLSpanElement>

  return (
    <Sheet open={open} onOpenChange={changeOpen}>
      <div className="fixed bottom-[calc(var(--sara-measure-mobile-tab-bar)+env(safe-area-inset-bottom,0px)+var(--sara-space-4))] right-sara-5 z-sara-sticky md:bottom-sara-4">
        <Button
          ref={trigger}
          variant="neutral"
          size="sm"
          leadingIcon="entity.email"
          aria-haspopup="dialog"
          aria-expanded={open}
          onClick={() => changeOpen(true)}
        >
          {tc('preview.open')}
        </Button>
      </div>
      <SheetContent
        side="bottom"
        flush
        title={phone ? tc('preview.heading') : <span {...dragArea}>{tc('preview.heading')}</span>}
        description={phone ? tc('preview.description') : <span {...dragArea}>{tc('preview.description')}</span>}
        closeLabel={tc('preview.close')}
        style={phone ? undefined : {
          blockSize: drawerHeight ?? `${DRAWER_START_SHARE * 100}dvh`,
          maxBlockSize: `${DRAWER_MAX_SHARE * 100}dvh`,
        }}
        onCloseAutoFocus={(event) => {
          event.preventDefault()
          trigger.current?.focus()
        }}
      >
        {phone ? null : (
          <DrawerHandle
            className={styles.drawerHandle}
            snap={snap}
            label={tc('preview.resize')}
            stopCount={rungs.length}
            valueText={open ? `${currentHeight()} px` : undefined}
          />
        )}
        <div className={styles.drawer}>
          <div className={styles.drawerBar}>
            <div className={styles.fixed}>
              <Select value={windowKey} onValueChange={changeWindow}>
                <SelectTrigger size="sm" aria-label={tc('preview.window')}>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {WINDOWS.map((option) => (
                    <SelectItem key={option} value={option}>
                      {t(`window.${option}`)}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            <Button
              size="sm"
              leadingIcon="action.refresh"
              loading={status === 'loading'}
              disabled={status === 'loadingMore'}
              onClick={() => void calculate(false)}
            >
              {result ? tc('preview.recalculate') : tc('preview.calculate')}
            </Button>
            {rows.length > 0 ? (
              <span className={styles.meta} aria-live="polite">
                {tc('preview.visibleCount', { count: rows.length })} ·{' '}
                {tc('preview.changedCount', { count: changedCount })}
              </span>
            ) : null}
          </div>

          {stale ? (
            <div className={styles.drawerNotice}>
              <Alert tone="warning" icon="status.warning" density="compact">
                <span>{tc('preview.stale')}</span>
              </Alert>
            </div>
          ) : null}

          {status === 'forbidden' ? (
            <div className={styles.drawerNotice}>
              <Alert tone="danger" icon="status.error">
                <AlertDescription>{t('state.forbiddenDescription')}</AlertDescription>
              </Alert>
            </div>
          ) : status === 'error' ? (
            <div className={styles.drawerNotice}>
              <Alert tone="danger" icon="status.error">
                <div className={styles.rowBetween}>
                  <span>{error ?? tc('preview.simulationUnavailable')}</span>
                  <Button variant="secondary" size="sm" onClick={() => void calculate(false)}>
                    {tc('preview.retry')}
                  </Button>
                </div>
              </Alert>
            </div>
          ) : result === null || rows.length === 0 ? (
            <div className={styles.drawerEmpty}>
              {status === 'loading' ? (
                <StateNotice kind="loading" message={tc('preview.calculating')} />
              ) : (
                <div role="status" aria-live="polite" className={styles.drawerHint}>
                  <SaraIcon name="entity.email" size="xl" decorative />
                  <p className={styles.secondary}>
                    {result === null ? tc('preview.notCalculated') : tc('preview.empty')}
                  </p>
                </div>
              )}
            </div>
          ) : (
            <div className={styles.drawerSplit}>
              <div className={styles.drawerList}>
                <div className={styles.previewTable}>
                  <div className={cn(styles.previewRow, styles.previewHead)}>
                    <span>{tc('preview.column.received')}</span>
                    <span>{tc('preview.column.sender')}</span>
                    <span>{tc('preview.column.subject')}</span>
                    <span className={styles.previewNumber}>{tc('preview.column.trust')}</span>
                    <span className={styles.previewNumber}>{tc('preview.column.relevance')}</span>
                    <span>{tc('preview.column.result')}</span>
                  </div>
                  <ul className={styles.previewBody}>
                    {rows.map((row) => {
                      const subject = subjectLabel(row, t('overview.noSubject'))
                      const selectedRow = selectedId === row.id
                      const after =
                        row.availability.status === 'complete' &&
                        row.after_facts !== null &&
                        row.after !== null
                          ? row.after
                          : null
                      const previewAvailable = after !== null
                      const notAccepted = after !== null && after.verdict !== 'accepted'
                      return (
                        <li
                          key={row.id}
                          className={styles.previewRow}
                          data-changed={row.changed || undefined}
                          data-muted={notAccepted || undefined}
                          data-selected={selectedRow || undefined}
                        >
                          <span className={styles.previewDate}>
                            {formatDateTime(format, row.received_at) ?? t('advanced.notRecorded')}
                          </span>
                          <span className={styles.previewCut}>
                            {senderLabel(row, t('overview.unknownSender'))}
                          </span>
                          <span className={styles.previewCut} title={subject}>
                            <Button
                              variant="ghost"
                              appearance="link"
                              flush
                              align="start"
                              aria-pressed={selectedRow}
                              aria-label={tc(selectedRow ? 'preview.selected' : 'preview.select', {
                                subject,
                              })}
                              onClick={(event) => {
                                selectedSubject.current = event.currentTarget
                                if (phone && selectedRow) showDetails()
                                setSelectedId(row.id)
                              }}
                            >
                              {subject}
                            </Button>
                          </span>
                          <span className={styles.previewNumber}>
                            {formatScore(format, row.after_facts?.intake.trust_score ?? null) ??
                              '—'}
                          </span>
                          <span className={styles.previewNumber}>
                            {formatScore(format, row.after_facts?.intake.relevance_score ?? null) ??
                              '—'}
                          </span>
                          <div className={styles.row}>
                            <VerdictBadge
                              verdict={row.before.verdict}
                              confidence={row.before.confidence}
                            />
                            <SaraIcon name="navigation.forward" size="sm" decorative />
                            {previewAvailable ? (
                              <VerdictBadge verdict={after.verdict} confidence={after.confidence} />
                            ) : (
                              <Badge size="xs" icon="status.info">
                                {tc('preview.unavailable')}
                              </Badge>
                            )}
                          </div>
                          {notAccepted ? (
                            <span className="sr-only">{tc('preview.notAccepted')}</span>
                          ) : null}
                        </li>
                      )
                    })}
                  </ul>
                </div>
                <div className={styles.drawerMore}>
                  {result.next_cursor ? (
                    <Button
                      variant="secondary"
                      size="sm"
                      loading={status === 'loadingMore'}
                      disabled={stale}
                      onClick={() => void calculate(true)}
                    >
                      {t('overview.loadMore')}
                    </Button>
                  ) : (
                    <p className={styles.meta}>{tc('preview.allLoaded')}</p>
                  )}
                </div>
              </div>
              <aside
                className={styles.drawerDetails}
                aria-label={tc('preview.details')}
                ref={detailPanel}
                tabIndex={phone ? -1 : undefined}
              >
                <SelectedDetails row={selected} onClose={() => {
                  setSelectedId(null)
                  if (phone) selectedSubject.current?.focus()
                }} />
              </aside>
            </div>
          )}
        </div>
      </SheetContent>
    </Sheet>
  )
}
