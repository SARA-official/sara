'use client'

import Link from 'next/link'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useLocale, useTranslations } from 'next-intl'
import {
  Accordion,
  AccordionContent,
  AccordionItem,
  AccordionTrigger,
  Alert,
  Badge,
  Button,
  Card,
  ListRow,
  OptionSelect,
  SearchField,
  Skeleton,
  StateNotice,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
  cn,
} from '@/design-system'
import {
  getRunInventory,
  getEmailExtractionLimitations,
  type EmailExtractionLimitationsPage,
  RunInventoryError,
  type RunInventoryEntry,
  type RunInventoryKind,
  type RunInventoryMonitoring,
  type RunInventoryReason,
  type RunInventoryResponse,
  type RunInventoryJevState,
  type RunInventoryVerdict,
} from '@/lib/api/run-inventory'
import { Field } from './ProcessCard'
import styles from './processes.module.css'

/** Unknown is a bare question mark, never zero and never a dash. */
const UNKNOWN = '?'
const NOT_APPLICABLE = '–'

const KIND_ORDER: RunInventoryKind[] = [
  'agent_run',
  'tool_run',
  'automation',
  'ai_workload',
  'prepared_lane',
  'heartbeat_lane',
  'scheduled_job',
  'queue_worker',
]
const VERDICT_ORDER: RunInventoryVerdict[] = ['not_running', 'waiting', 'unknown', 'active', 'off']

type Translate = ReturnType<typeof useTranslations>

type LoadState =
  | { kind: 'loading' }
  | { kind: 'forbidden' }
  | { kind: 'error' }
  | { kind: 'ready'; inventory: RunInventoryResponse }

function pipelineState(monitoring?: RunInventoryMonitoring): 'unknown' | 'stalled' | 'ok' {
  if (!monitoring || monitoring.status === 'unknown') return 'unknown'
  if (monitoring.stalled_count > 0) return 'stalled'
  return monitoring.status === 'ok' && monitoring.measurement_complete ? 'ok' : 'unknown'
}

function nameKey(entry: RunInventoryEntry): string {
  return `names.${entry.kind}.${entry.key.replace(/[^A-Za-z0-9]/g, '_')}`
}

function entryName(t: Translate, entry: RunInventoryEntry): string {
  const key = nameKey(entry)
  if (t.has(key)) return t(key)
  // A variant of a prepared lane: the lane's name plus the variant key.
  if (entry.kind === 'prepared_lane' && entry.key.includes('#')) {
    const [lane, variant] = entry.key.split('#')
    const laneKey = `names.prepared_lane.${lane.replace(/[^A-Za-z0-9]/g, '_')}`
    return `${t.has(laneKey) ? t(laneKey) : lane} · ${variant}`
  }
  return entry.label
}

function useFormatters() {
  const locale = useLocale()
  return useMemo(() => {
    const number = new Intl.NumberFormat(locale)
    const day = new Intl.DateTimeFormat(locale, { dateStyle: 'medium' })
    const time = new Intl.DateTimeFormat(locale, { timeStyle: 'short' })
    const full = new Intl.DateTimeFormat(locale, { dateStyle: 'medium', timeStyle: 'short' })
    const money = new Intl.NumberFormat(locale, {
      style: 'currency',
      currency: 'USD',
      minimumFractionDigits: 2,
      maximumFractionDigits: 4,
    })
    const parse = (value: string | null): Date | null => {
      if (!value) return null
      const date = new Date(value)
      return Number.isNaN(date.getTime()) ? null : date
    }
    return {
      number: (value: number | null) => (value === null ? UNKNOWN : number.format(value)),
      /** Today as a time, any other day as a date: the cell answers "how long ago" at a glance. */
      when: (value: string | null): string | null => {
        const date = parse(value)
        if (!date) return null
        return Date.now() - date.getTime() < 20 * 60 * 60 * 1000 ? time.format(date) : day.format(date)
      },
      time: (value: string | null): string | null => {
        const date = parse(value)
        return date ? time.format(date) : null
      },
      full: (value: string | null): string | null => {
        const date = parse(value)
        return date ? full.format(date) : null
      },
      money: (micros: number | null) => (micros === null ? UNKNOWN : money.format(micros / 1_000_000)),
    }
  }, [locale])
}

type Formatters = ReturnType<typeof useFormatters>

/** Current shared outage state only: recovered historical errors never remain as a live alarm. */
export function jevStatusText(
  t: Translate,
  f: Pick<Formatters, 'time' | 'full' | 'number'>,
  state?: RunInventoryJevState | null
): string {
  if (!state || state.status === 'unknown') return t('jev.unknown')
  const last = f.time(state.last_success_at) ?? UNKNOWN
  const line = state.status === 'outage' && state.errors_since_count > 0
    ? t('jev.errors', { last, count: f.number(state.errors_since_count), since: f.full(state.errors_since) ?? UNKNOWN })
    : t('jev.lastSuccess', { last })
  if (!state.rejudge_paused) return line
  const pause = state.pause_reason === 'http_402' ? 'jev.paused402'
    : state.pause_reason === 'outage_over_1h' ? 'jev.pausedOutage' : 'jev.paused'
  return `${line} · ${t(pause)}`
}

function verdictText(t: Translate, f: Formatters, entry: RunInventoryEntry): string {
  const { observed } = entry
  if (entry.verdict === 'off' && entry.reasons.some((reason) => [
    'work_lane_not_selected', 'lane_gate_off', 'queue_not_rendered',
    'tenant_not_allowlisted', 'blocked_by_cutoff', 'parent_lane_off',
  ].includes(reason.code))) return t('monitoring.offEnvironment')
  const pending = observed.pending ?? 0
  const count = f.number(pending)
  if (entry.verdict === 'waiting') {
    const since = f.when(observed.oldest_pending_at)
    return since
      ? t('verdictLine.waitingSince', { count, since })
      : t('verdictLine.waiting', { count })
  }
  if (entry.verdict === 'not_running') {
    const since = f.when(observed.last_success_at)
    if (since && pending > 0) return t('verdictLine.notRunningSinceBacklog', { since, count })
    if (pending > 0) return t('verdictLine.notRunningBacklog', { count })
    if (since) return t('verdictLine.notRunningSince', { since })
    return t('verdict.not_running')
  }
  return t(`verdict.${entry.verdict}`)
}

function reasonText(t: Translate, reason: RunInventoryReason): string {
  const key = `reason.${reason.code}`
  if (!t.has(key)) return reason.detail ? `${reason.code} (${reason.detail})` : reason.code
  return t(key, { detail: reason.detail ?? UNKNOWN })
}

function costText(t: Translate, f: Formatters, entry: RunInventoryEntry, window: '24h' | '7d'): string {
  if (entry.executor.requires_ai === false) return NOT_APPLICABLE
  const amount = window === '24h' ? entry.cost.amount_micros_24h : entry.cost.amount_micros_7d
  if (entry.cost.quality === 'unknown' || amount === null) return UNKNOWN
  const text = f.money(amount)
  return entry.cost.quality === 'partial' ? t('cost.atLeast', { amount: text }) : text
}

function triState(t: Translate, value: boolean | null): string {
  if (value === null) return UNKNOWN
  return value ? t('yes') : t('no')
}

/** Decrypted source text is loaded only when the owner opens this process's existing Details. */
function EmailExtractionLimits({ entry, t, f }: { entry: RunInventoryEntry; t: Translate; f: Formatters }) {
  const locale = useLocale()
  const variant = entry.key.includes('#') ? entry.key.slice(entry.key.indexOf('#') + 1) : undefined
  const [jobs, setJobs] = useState<EmailExtractionLimitationsPage['jobs']>([])
  const [examined, setExamined] = useState(0)
  const [next, setNext] = useState<EmailExtractionLimitationsPage['next_cursor']>(null)
  const [busy, setBusy] = useState(true)
  const [failed, setFailed] = useState(false)
  const [expanded, setExpanded] = useState<Record<string, boolean>>({})
  const when = useMemo(() => new Intl.DateTimeFormat(locale, {
    dateStyle: 'medium', timeStyle: 'short', timeZone: 'Europe/Vienna',
  }), [locale])
  const load = useCallback(async (cursor?: string, signal?: AbortSignal) => {
    setBusy(true)
    setFailed(false)
    try {
      const page = await getEmailExtractionLimitations({ variant, cursor, signal })
      if (signal?.aborted) return
      setJobs(current => cursor ? [...new Map([...current, ...page.jobs].map(job => [job.id, job])).values()] : page.jobs)
      setExamined(current => cursor ? current + page.examined_count : page.examined_count)
      setNext(page.next_cursor)
    } catch (error) {
      if (!signal?.aborted) {
        setFailed(true)
        if (error instanceof RunInventoryError && error.status === 400) setNext(null)
      }
    } finally {
      if (!signal?.aborted) setBusy(false)
    }
  }, [variant])
  useEffect(() => {
    const controller = new AbortController()
    void load(undefined, controller.signal)
    try {
      const saved = JSON.parse(localStorage.getItem('sara.mailExtractionLimits.expanded') ?? '{}')
      if (saved && typeof saved === 'object' && !Array.isArray(saved)) {
        setExpanded(Object.fromEntries(Object.entries(saved).filter(([, value]) => typeof value === 'boolean')) as Record<string, boolean>)
      }
    } catch { /* Storage may be disabled. */ }
    return () => controller.abort()
  }, [load, entry.observed.last_activity_at])
  const toggle = (id: string, value: boolean) => setExpanded(current => {
    const updated = { ...current, [id]: value }
    try { localStorage.setItem('sara.mailExtractionLimits.expanded', JSON.stringify(updated)) } catch { /* Keep the visible state. */ }
    return updated
  })
  return <Field label={t('extractionLimits.heading')} value={<div className={styles.stack}>
    <p className={styles.text}>{t('extractionLimits.scope')}</p>
    {jobs.length > 0 ? (
      <Accordion
        type="multiple"
        value={jobs.filter(job => expanded[job.id]).map(job => job.id)}
        onValueChange={open => jobs.forEach(job => {
          if (open.includes(job.id) !== (expanded[job.id] ?? false)) toggle(job.id, open.includes(job.id))
        })}
      >
        {jobs.map(job => <AccordionItem key={job.id} value={job.id}>
          <AccordionTrigger description={job.status === 'available' && job.statement_count !== null
            ? t('extractionLimits.completed', { count: job.statement_count }) : t('extractionLimits.unavailable')}>
            {job.source_title || t(`extractionLimits.${job.source_type}`)} · {when.format(new Date(job.completed_at))}
          </AccordionTrigger>
          <AccordionContent>
            {job.status === 'available' ? <><p>{t('extractionLimits.sourceText')}</p>
            <ul>{job.statements.map((statement, index) => <li key={index}
              className={styles.preserved}>{statement}</li>)}</ul></>
              : <p className={styles.error} role="alert">{t('extractionLimits.unavailable')}</p>}
          </AccordionContent>
        </AccordionItem>)}
      </Accordion>
    ) : null}
    {!busy && !failed && jobs.length === 0 ? <p className={styles.text}>{t(examined === 0 ? 'extractionLimits.emptyUnreadable' : 'extractionLimits.emptyPage')}</p> : null}
    {examined > 0 ? <p className={styles.text}>{t('extractionLimits.examined', { count: f.number(examined) })}</p> : null}
    {failed ? <p className={styles.error} role="alert">{t('extractionLimits.error')}</p> : null}
    {busy && jobs.length === 0 ? (
      <div role="status" aria-busy="true" aria-label={t('extractionLimits.loading')}>
        <Skeleton />
      </div>
    ) : null}
    {failed || next ? <Button variant="neutral" size="xs" loading={busy}
      onClick={() => void load(next ?? undefined)}>{t(failed ? 'extractionLimits.retry' : 'extractionLimits.more')}</Button> : null}
  </div>} />
}

function InventoryRow({ entry, t, f }: { entry: RunInventoryEntry; t: Translate; f: Formatters }) {
  const [open, setOpen] = useState(false)
  useEffect(() => {
    try { setOpen(localStorage.getItem(`sara.runInventory.open.${entry.id}`) === 'true') } catch { /* Storage may be disabled. */ }
  }, [entry.id])
  const { observed } = entry
  const firstReason = entry.reasons[0]
  const lastSuccess = f.when(observed.last_success_at)
  const counts = observed.measured
    ? `${f.number(observed.count_24h)} / ${f.number(observed.count_7d)}`
    : UNKNOWN
  const pending =
    observed.pending === null
      ? observed.measured && observed.scope === 'worker'
        ? NOT_APPLICABLE
        : UNKNOWN
      : observed.pending === 0
        ? '0'
        : `${f.number(observed.pending)}${
            f.when(observed.oldest_pending_at)
              ? ` · ${t('since', { when: f.when(observed.oldest_pending_at) ?? '' })}`
              : ''
          }`
  const detailId = `run-inventory-${entry.id.replace(/[^A-Za-z0-9]/g, '-')}`

  return (
    <div data-run-inventory-entry={entry.id} data-verdict={entry.verdict}>
      <ListRow
        divider="none"
        density="compact"
        expanded={open}
        aria-controls={detailId}
        onClick={() => setOpen(value => {
          try { localStorage.setItem(`sara.runInventory.open.${entry.id}`, String(!value)) } catch { /* Keep the visible state. */ }
          return !value
        })}
      >
        <span className={cn(styles.columns, styles.runColumns)}>
          <span className={styles.nameBlock}>
            <span className={styles.nameLine}>
              <span className={styles.name}>{entryName(t, entry)}</span>
              {!entry.in_registry ? (
                <Badge size="xs" icon={false}>
                  {t('notInRegistry')}
                </Badge>
              ) : null}
            </span>
            <span className={styles.subline}>{entry.key}</span>
          </span>
          <span className={styles.nameBlock}>
            <span className={cn(styles.cell, styles.verdict)} data-verdict={entry.verdict}>
              {verdictText(t, f, entry)}
            </span>
            {firstReason ? <span className={styles.subline}>{reasonText(t, firstReason)}</span> : null}
          </span>
          <span className={cn(styles.cell, styles.optional)} data-empty={!lastSuccess}>
            {lastSuccess ?? (observed.measured ? t('never') : UNKNOWN)}
          </span>
          <span className={cn(styles.cell, styles.optional, styles.numeric)}>{counts}</span>
          <span className={cn(styles.cell, styles.optional)}>{pending}</span>
          <span className={cn(styles.cell, styles.optional, styles.numeric)}>
            {costText(t, f, entry, '7d')}
          </span>
        </span>
      </ListRow>
      {open ? (
        <Card size="sm" id={detailId} className={styles.detail}>
          <Field
            label={t('fields.verdict')}
            value={verdictText(t, f, entry)}
          />
          {entry.reasons.length > 0 ? (
            <Field
              label={t('fields.reasons')}
              value={
                <>
                  {entry.reasons.map((reason) => (
                    <span key={reason.code} className={styles.invLine}>
                      {reasonText(t, reason)}
                    </span>
                  ))}
                </>
              }
            />
          ) : null}
          <Field
            label={t('fields.kind')}
            value={
              <>
                {t(`kind.${entry.kind}`)} · <code>{entry.key}</code>
                {entry.parent_key ? (
                  <>
                    {' '}
                    · {t('parent')} <code>{entry.parent_key}</code>
                  </>
                ) : null}
              </>
            }
          >
            {entry.defined_in ? <code>{entry.defined_in}</code> : null}
          </Field>
          {entry.description ? <Field label={t('fields.description')} value={entry.description} /> : null}
          <Field
            label={t('fields.trigger')}
            value={
              entry.trigger.kind
                ? `${t(`trigger.${entry.trigger.kind}`)}${entry.trigger.detail ? ` · ${entry.trigger.detail}` : ''}`
                : UNKNOWN
            }
          />
          <Field
            label={t('fields.executor')}
            value={
              <>
                {entry.executor.queue ? (
                  <span className={styles.invLine}>
                    {t('queue')} <code>{entry.executor.queue}</code>
                  </span>
                ) : null}
                {entry.executor.workload ? (
                  <span className={styles.invLine}>
                    {t('workload')} <code>{entry.executor.workload}</code>
                  </span>
                ) : null}
                <span className={styles.invLine}>
                  {t('model')}{' '}
                  {entry.executor.requires_ai === false
                    ? t('noModel')
                    : entry.executor.model
                      ? `${entry.executor.provider ?? UNKNOWN} · ${entry.executor.model}`
                      : UNKNOWN}
                </span>
              </>
            }
          />
          <Field
            label={t('fields.configured')}
            value={triState(t, entry.configured.value)}
          >
            <span>
              {[entry.configured.source, entry.configured.detail].filter(Boolean).join(' · ') || UNKNOWN}
            </span>
          </Field>
          <Field
            label={t('fields.rendered')}
            value={triState(t, entry.rendered.value)}
          >
            <span>
              {[entry.rendered.source, entry.rendered.detail].filter(Boolean).join(' · ') ||
                (entry.kind === 'ai_workload' ? t('renderedNotApplicable') : UNKNOWN)}
            </span>
          </Field>
          <Field
            label={t('fields.observed')}
            value={
              observed.measured ? (
                <>
                  <span className={styles.invLine}>
                    {t('observed.lastSuccess')}: {f.full(observed.last_success_at) ?? t('never')}
                  </span>
                  <span className={styles.invLine}>
                    {t('observed.lastFailure')}: {f.full(observed.last_failure_at) ?? t('never')}
                  </span>
                  <span className={styles.invLine}>
                    {t('observed.lastActivity')}: {f.full(observed.last_activity_at) ?? t('never')}
                  </span>
                  <span className={styles.invLine}>
                    {t('observed.counts', {
                      day: f.number(observed.count_24h),
                      week: f.number(observed.count_7d),
                      failed: f.number(observed.failed_7d),
                    })}
                  </span>
                  <span className={styles.invLine}>
                    {t('observed.pending', {
                      pending: f.number(observed.pending),
                      oldest: f.full(observed.oldest_pending_at) ?? NOT_APPLICABLE,
                    })}
                  </span>
                  {observed.never_started !== null ? (
                    <span className={styles.invLine}>
                      {t('observed.neverStarted', { count: f.number(observed.never_started) })}
                    </span>
                  ) : null}
                  {observed.stale_in_progress ? (
                    <span className={styles.invLine}>
                      {t('observed.stale', { count: f.number(observed.stale_in_progress) })}
                    </span>
                  ) : null}
                </>
              ) : (
                UNKNOWN
              )
            }
          >
            <span>
              {[
                observed.source,
                observed.scope ? t(`scope.${observed.scope}`) : null,
                observed.window_days ? t('window', { days: observed.window_days }) : t('windowAll'),
              ]
                .filter(Boolean)
                .join(' · ')}
            </span>
          </Field>
          <Field
            label={t('fields.cost')}
            value={`${t('cost.day')} ${costText(t, f, entry, '24h')} · ${t('cost.week')} ${costText(t, f, entry, '7d')}`}
          >
            <span>{t(`cost.quality.${entry.executor.requires_ai === false ? 'none' : entry.cost.quality}`)}</span>
          </Field>
          <Field
            label={t('fields.output')}
            value={
              entry.output.state === 'route' && entry.output.route ? (
                <Link href={entry.output.route}>{entry.output.route}</Link>
              ) : entry.output.state === 'none' ? (
                t('output.none')
              ) : (
                UNKNOWN
              )
            }
          />
          <Field label={t('fields.control')} value={t(`control.${entry.control.scope}`)}>
            {entry.control.where ? (
              entry.control.where.startsWith('/') ? (
                <Link href={entry.control.where}>{entry.control.where}</Link>
              ) : (
                <code>{entry.control.where}</code>
              )
            ) : null}
          </Field>
          {entry.kind === 'prepared_lane' && (entry.key === 'prepared.atomic_unit' || entry.key.startsWith('prepared.atomic_unit#'))
            ? <EmailExtractionLimits entry={entry} t={t} f={f} /> : null}
          {entry.breakdown.length > 0 ? (
            <div className={styles.invBreakdown}>
              <Table appearance="quiet" density="compact" aria-label={t('fields.breakdown')}>
                <TableHeader>
                  <TableRow>
                    <TableHead>{t('breakdown.key')}</TableHead>
                    <TableHead>{t('breakdown.status')}</TableHead>
                    <TableHead numeric>{t('breakdown.count')}</TableHead>
                    <TableHead numeric>{t('breakdown.recent')}</TableHead>
                    <TableHead>{t('breakdown.last')}</TableHead>
                    <TableHead>{t('breakdown.oldest')}</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {entry.breakdown.map((row) => (
                    <TableRow key={`${row.key}:${row.status}`}>
                      <TableCell>{row.key}</TableCell>
                      <TableCell>{row.status === 'abandoned' ? t('abandonedStatus') : row.status ?? NOT_APPLICABLE}</TableCell>
                      <TableCell numeric>{f.number(row.count)}</TableCell>
                      <TableCell numeric>
                        {row.count_24h === null && row.count_7d === null
                          ? NOT_APPLICABLE
                          : `${f.number(row.count_24h)} / ${f.number(row.count_7d)}`}
                      </TableCell>
                      <TableCell><span className={styles.nowrap}>{f.full(row.last_at) ?? NOT_APPLICABLE}</span></TableCell>
                      <TableCell><span className={styles.nowrap}>{f.full(row.oldest_at) ?? NOT_APPLICABLE}</span></TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </div>
          ) : null}
        </Card>
      ) : null}
    </div>
  )
}

/**
 * "What really runs": every AI run type and background process SARA has, with what is configured,
 * what the worker bound and what finished. Read-only. Lives on the processes page, below the
 * processes that can be set; `onCount` reports the monitoring finding count, or null if unknown.
 */
export function RunInventorySection({ onCount }: { onCount?: (count: number | null) => void }) {
  const t = useTranslations('settings.runInventory')
  const locale = useLocale()
  const f = useFormatters()
  const [state, setState] = useState<LoadState>({ kind: 'loading' })
  const [refreshing, setRefreshing] = useState(false)
  const [query, setQuery] = useState('')
  const [kind, setKind] = useState<RunInventoryKind | 'all'>('all')
  const [verdict, setVerdict] = useState<RunInventoryVerdict | 'all'>('all')
  const retryTimer = useRef<ReturnType<typeof setTimeout> | null>(null)

  const load = useCallback(
    async (signal?: AbortSignal) => {
      setRefreshing(true)
      try {
        const inventory = await getRunInventory(signal)
        setState({ kind: 'ready', inventory })
        const monitoring = inventory.monitoring
        const status = pipelineState(monitoring)
        onCount?.(status === 'unknown' ? null : status === 'ok' ? 0 : monitoring?.stalled_count ?? null)
        // The slow measurement answers in the background; fetch once more when it had no result.
        if (inventory.probes.some((probe) => probe.pending)) {
          if (retryTimer.current) clearTimeout(retryTimer.current)
          retryTimer.current = setTimeout(() => void load(), 15_000)
        }
      } catch (error) {
        if (signal?.aborted) return
        onCount?.(null)
        setState({
          kind: error instanceof RunInventoryError && error.status === 403 ? 'forbidden' : 'error',
        })
      } finally {
        setRefreshing(false)
      }
    },
    [onCount]
  )

  useEffect(() => {
    const controller = new AbortController()
    void load(controller.signal)
    return () => {
      controller.abort()
      if (retryTimer.current) clearTimeout(retryTimer.current)
    }
  }, [load])

  const entries = state.kind === 'ready' ? state.inventory.entries : null
  const filtered = useMemo(() => {
    if (!entries) return []
    const needle = query.trim().toLowerCase()
    return entries.filter((entry) => {
      if (kind !== 'all' && entry.kind !== kind) return false
      if (verdict !== 'all' && entry.verdict !== verdict) return false
      if (!needle) return true
      return [
        entryName(t, entry),
        entry.key,
        entry.label,
        entry.parent_key ?? '',
        entry.executor.queue ?? '',
        entry.executor.model ?? '',
        entry.reasons.map((reason) => `${reason.code} ${reason.detail ?? ''}`).join(' '),
      ]
        .join(' ')
        .toLowerCase()
        .includes(needle)
    })
  }, [entries, kind, query, t, verdict])

  if (state.kind === 'loading') {
    return (
      <div className={styles.list} data-run-inventory="loading">
        <div role="status" aria-busy="true" aria-label={t('status.loading')}>
          {Array.from({ length: 6 }, (_, index) => (
            <div key={index} className={styles.loadingRows}>
              <Skeleton size="md" />
            </div>
          ))}
        </div>
      </div>
    )
  }

  if (state.kind !== 'ready') {
    return (
      <div className={styles.list} data-run-inventory={state.kind}>
        <StateNotice
          kind={state.kind}
          message={`${UNKNOWN} ${t(`status.${state.kind}`)}`}
          action={
            state.kind === 'error' ? { label: t('retry'), onAction: () => void load() } : null
          }
        />
      </div>
    )
  }

  const { inventory } = state
  const { worker, counts, probes, monitoring } = inventory
  const monitoringState = pipelineState(monitoring)
  const failedProbes = probes.filter((probe) => !probe.ok && !probe.pending)
  const pendingProbes = probes.filter((probe) => probe.pending)
  const kindsPresent = KIND_ORDER.filter((value) => inventory.entries.some((entry) => entry.kind === value))

  return (
    <div className={styles.list} data-run-inventory="ready">
      <div data-pipeline-monitoring={monitoringState}>
        <p className={styles.message} role="status">
          {monitoringState === 'stalled'
            ? t('monitoring.stalled', { count: f.number(monitoring?.stalled_count ?? null) })
            : t(`monitoring.${monitoringState === 'ok' ? 'allRunning' : 'unknown'}`)}
          {monitoring?.checked_at ? ` · ${t('measuredAt', { when: f.full(monitoring.checked_at) ?? UNKNOWN })}` : null}
        </p>
        <p className={styles.scope} role="status" data-jev-status={inventory.jev?.status ?? 'unknown'}>
          {jevStatusText(t, f, inventory.jev)}
        </p>
        {monitoring ? (
          <>
            <p className={styles.scope}>
              {t('monitoring.thresholds', {
                heartbeatMinutes: f.number(monitoring.thresholds.heartbeat_seconds / 60),
                cadenceMinutes: f.number(monitoring.thresholds.cadence_seconds / 60),
                initialMinutes: f.number(monitoring.thresholds.initial_delay_seconds / 60),
                coverage: f.number(monitoring.thresholds.coverage_percent),
                days: f.number(monitoring.thresholds.coverage_window_days),
                leaseSeconds: f.number(monitoring.thresholds.lease_stale_seconds),
                leaseChecks: f.number(monitoring.thresholds.consecutive_lease_checks),
                failures: f.number(monitoring.thresholds.failure_count_24h),
              })}
            </p>
            <p className={styles.scope}>
              {monitoring.owner_text.state === 'unmeasured'
                ? t('monitoring.ownerTextUnmeasured')
                : t('monitoring.ownerTextPartial', {
                    verified: f.number(monitoring.owner_text.verified_traces_24h),
                    attempts: f.number(monitoring.owner_text.attempts_24h),
                    missing: f.number(monitoring.owner_text.missing_traces_24h),
                  })}
            </p>
            {monitoring.findings.length > 0 ? (
              <ul className={styles.scope}>
                {monitoring.findings.map((finding) => (
                  <li key={finding.code}><Link href={finding.href}>{finding.title}</Link></li>
                ))}
              </ul>
            ) : null}
            {monitoring.confirmation ? (
              <>
                <p className={styles.scope}>
                  {t('monitoring.confirmationWaits', {
                    provider: f.number(monitoring.confirmation.waits_minutes.provider_outage),
                    integration: f.number(monitoring.confirmation.waits_minutes.integration_sync),
                    pipeline: f.number(monitoring.confirmation.waits_minutes.pipeline_finding),
                  })}
                </p>
                {monitoring.confirmation.pending.length > 0 ? (
                  <ul className={styles.scope} data-bell-pending={monitoring.confirmation.pending.length}>
                    {monitoring.confirmation.pending.map((item) => (
                      <li key={`${item.source}:${item.first_seen_at}:${item.title}`}>
                        <Link href={item.href}>{locale.startsWith('en') ? item.title_en ?? item.title : item.title}</Link>
                        {' · '}
                        {item.state === 'cleared'
                          ? t('monitoring.pendingCleared', { since: f.full(item.first_seen_at) ?? UNKNOWN, count: f.number(item.seen_count) })
                          : t('monitoring.pendingHeld', { since: f.full(item.first_seen_at) ?? UNKNOWN, count: f.number(item.seen_count), wait: f.number(item.wait_minutes) })}
                      </li>
                    ))}
                  </ul>
                ) : null}
              </>
            ) : null}
          </>
        ) : null}
      </div>
      <p className={styles.scope}>{t('intro')}</p>
      <p className={styles.scope} data-run-inventory-worker={worker.seen ? 'seen' : 'missing'}>
        {worker.seen
          ? t('worker.seen', {
              name: worker.process_name ?? UNKNOWN,
              seen: f.full(worker.last_seen_at) ?? UNKNOWN,
              started: f.full(worker.started_at) ?? UNKNOWN,
              build: worker.build_commit ?? UNKNOWN,
              queues: worker.queue_keys ? worker.queue_keys.length : UNKNOWN,
              lanes: worker.heartbeat_lanes ? worker.heartbeat_lanes.length : UNKNOWN,
              workLanes:
                worker.prepared_work_lanes === null
                  ? UNKNOWN
                  : worker.prepared_work_lanes.length === 0
                    ? t('worker.allWorkLanes')
                    : worker.prepared_work_lanes.join(', '),
            })
          : t('worker.missing', { seen: f.full(worker.last_seen_at) ?? t('never') })}
      </p>
      {pendingProbes.length > 0 ? (
        <Alert
          role="status"
          tone="neutral"
          density="compact"
          icon="status.info"
          className={styles.notice}
        >
          {t('status.measuring', { sources: pendingProbes.map((probe) => probe.source).join(', ') })}
        </Alert>
      ) : null}
      {failedProbes.length > 0 ? (
        <Alert
          role="status"
          tone="warning"
          density="compact"
          icon="status.warning"
          className={styles.notice}
        >
          {t('status.partial', { sources: failedProbes.map((probe) => probe.source).join(', ') })}
        </Alert>
      ) : null}

      <div className={styles.invToolbar}>
        <div className={styles.invSearch}>
          <SearchField
            value={query}
            onChange={setQuery}
            placeholder={t('filter.searchPlaceholder')}
            aria-label={t('filter.searchLabel')}
            clearLabel={t('filter.searchClear')}
          />
        </div>
        <div className={styles.invKind}>
          <OptionSelect
            size="sm"
            value={kind}
            onValueChange={(value) => setKind(value as RunInventoryKind | 'all')}
            aria-label={t('filter.kindLabel')}
            options={[
              { value: 'all', label: t('filter.allKinds', { count: counts.total }) },
              ...kindsPresent.map((value) => ({
                value,
                label: `${t(`kind.${value}`)} (${inventory.entries.filter((entry) => entry.kind === value).length})`,
              })),
            ]}
          />
        </div>
        <Button
          variant="neutral"
          size="sm"
          leadingIcon="action.refresh"
          className={styles.invRefresh}
          onClick={() => void load()}
          loading={refreshing}
          aria-label={t('refresh')}
          title={t('measuredAt', { when: f.full(inventory.generated_at) ?? UNKNOWN })}
        >
          {t('refresh')}
        </Button>
        <div className={styles.invChips} role="group" aria-label={t('filter.verdictLabel')}>
          <Button
            variant="neutral"
            size="xs"
            shape="pill"
            aria-pressed={verdict === 'all'}
            onClick={() => setVerdict('all')}
          >
            {t('filter.allVerdicts')} {f.number(counts.total)}
          </Button>
          {VERDICT_ORDER.map((value) => (
            <Button
              key={value}
              variant="neutral"
              size="xs"
              shape="pill"
              data-verdict={value}
              aria-pressed={verdict === value}
              onClick={() => setVerdict(verdict === value ? 'all' : value)}
            >
              {t(`verdict.${value}`)} {f.number(counts.by_verdict[value])}
            </Button>
          ))}
        </div>
      </div>

      <div className={cn(styles.columns, styles.runColumns, styles.head)} aria-hidden="true">
        <span>{t('columns.name')}</span>
        <span>{t('columns.verdict')}</span>
        <span className={styles.optional}>{t('columns.lastSuccess')}</span>
        <span className={cn(styles.optional, styles.numeric)}>{t('columns.counts')}</span>
        <span className={styles.optional}>{t('columns.pending')}</span>
        <span className={cn(styles.optional, styles.numeric)}>{t('columns.cost')}</span>
      </div>
      {filtered.length === 0 ? (
        <StateNotice kind="filteredEmpty" message={t('noMatches')} />
      ) : null}
      {KIND_ORDER.map((group) => {
        const groupEntries = filtered.filter((entry) => entry.kind === group)
        if (groupEntries.length === 0) return null
        return (
          <section key={group} aria-label={t(`kind.${group}`)} data-run-inventory-kind={group}>
            <h3 className={styles.section}>
              <span>{t(`kind.${group}`)}</span>
              <span className={styles.sectionCount}>{groupEntries.length}</span>
            </h3>
            {groupEntries.map((entry) => (
              <InventoryRow key={entry.id} entry={entry} t={t} f={f} />
            ))}
          </section>
        )
      })}
    </div>
  )
}
