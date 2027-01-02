'use client'

import { useCallback, useEffect, useRef, useState } from 'react'
import { useLocale, useTranslations } from 'next-intl'
import {
  getTodayEditorialRun,
  type TodayEditorialRunRead,
  type TodayEditorialRunView,
} from '@/lib/api/today-editorial'
import { getPendingResults, getResultDelivery, type PendingResultPage, type ResultDeliveryResponse } from '@/lib/api/process-catalog'
import { Button, Dialog, DialogContent, InfoPopover, PanelCard, Skeleton, cn } from '@/design-system'
import { toast } from '@/lib/toast'
import { useNowIso } from '@/features/start/model/use-now-iso'
import { Field } from './ProcessCard'
import { TodayEditorialSettings } from './TodayEditorialSettings'
import styles from './processes.module.css'
import { STAMP, formatDisplayStamp } from '@/i18n/formats'

/** Unknown is a bare question mark, never a sentence. A field that does not apply is a dash. */
const UNKNOWN = '?'
const NOT_APPLICABLE = '–'

type Translate = ReturnType<typeof useTranslations>

const SECTION_ORDER = ['decision', 'important', 'good_to_know', 'prepared', 'communication', 'calendar', 'tasks', 'history']

/** "Mail 41 · Termin 12": one number per key, in the order given, keys Core sends that have no text stay as sent. */
export function countsText(
  counts: Record<string, number>,
  label: (key: string) => string,
  order: string[] = []
): string {
  const keys = Object.keys(counts)
  if (keys.length === 0) return NOT_APPLICABLE
  const rank = (key: string) => {
    const index = order.indexOf(key)
    return index === -1 ? order.length : index
  }
  return [...keys]
    .sort((a, b) => rank(a) - rank(b) || a.localeCompare(b))
    .map((key) => `${label(key)} ${counts[key]}`)
    .join(' · ')
}

export function durationText(ms: number | undefined, locale: string): string {
  if (ms === undefined) return UNKNOWN
  const seconds = Math.round(ms / 1000)
  if (seconds < 60) return `${seconds} s`
  const minutes = Math.floor(seconds / 60)
  return `${new Intl.NumberFormat(locale).format(minutes)} min ${seconds % 60} s`
}

function number(value: number | null | undefined, locale: string): string {
  return value === null || value === undefined ? UNKNOWN : new Intl.NumberFormat(locale).format(value)
}

function tokensText(run: TodayEditorialRunView, locale: string): string {
  const tokens = run.tokens
  if (!tokens) return UNKNOWN
  return `${number(tokens.total, locale)} / ${number(tokens.cache, locale)} / ${number(tokens.fresh, locale)}`
}

function costText(value: number | null | undefined, locale: string): string {
  if (value === null || value === undefined) return UNKNOWN
  return `${new Intl.NumberFormat(locale, { style: 'currency', currency: 'USD', minimumFractionDigits: 2, maximumFractionDigits: 3 }).format(value)}`
}

function whenText(iso: string | null | undefined, locale: string): string {
  if (!iso) return UNKNOWN
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return UNKNOWN
  return formatDisplayStamp(locale, date, undefined, { style: STAMP.medium, plain: true })
}

function modelThinkingText(run: TodayEditorialRunView, t: Translate): string {
  if (!run.model) return UNKNOWN
  if (!run.thinking) return run.model
  const key = `today.thinking.${run.thinking}`
  return `${run.model} · ${t.has(key) ? t(key) : run.thinking}`
}

function discardedText(run: TodayEditorialRunView, t: Translate): string {
  if (run.discarded_refs === undefined || run.discarded_matters === undefined) return UNKNOWN
  const base = t('today.discarded', { refs: run.discarded_refs, matters: run.discarded_matters })
  if (run.guards.length === 0) return base
  const reasons = Array.from(new Set(run.guards.map((guard) => `${guard.gate} ${guard.reason}`)))
  return `${base} · ${reasons.join(', ')}`
}

/** The presentational body: one run (or none, or unknown) in the fields of the other process cards. */
export function TodayEditorialFacts({ read, t }: { read: TodayEditorialRunRead; t: Translate }) {
  const locale = useLocale()
  const nowIso = useNowIso()
  const meter = read.budget
  let budgetState = 'today.budgetAvailable'
  if (meter?.automatic_blocked) budgetState = 'today.budgetBlocked'
  else if (meter?.warning_reached) budgetState = meter.warning_notified ? 'today.budgetWarning' : 'today.budgetWarningPending'
  const budget = (
    <>
    <Field
      label={t('today.fields.dailyBudget')}
      value={meter
        ? `${number(meter.used_tokens, locale)} / ${number(meter.limit_tokens, locale)} · ${t(budgetState)}`
        : UNKNOWN}
    >
      {meter ? <span>{t('today.budgetHint', {
        day: meter.day,
        pending: meter.pending_attempts,
        unknown: meter.unknown_attempts,
        excluded: number(meter.excluded_test_tokens, locale),
        attempts: meter.excluded_test_attempts,
      })}</span> : null}
    </Field>
    {meter?.last_provider_attempt?.http_status === 429 ? (
      <Field
        label={t('resultDelivery.errorLabel')}
        value={<span className={styles.error} role="alert">{t('today.provider429', { when: whenText(meter.last_provider_attempt.started_at, locale) })}</span>}
      />
    ) : null}
    </>
  )
  if (read.kind === 'unknown') {
    return <>{budget}<Field label={t('fields.lastRun')} value={UNKNOWN} /></>
  }
  if (read.kind === 'none') {
    return <>{budget}<Field label={t('fields.lastRun')} value={t('lastRun.never')} /></>
  }
  const run = read.run
  const blocked = ['deferred', 'deferred_load', 'failed'].includes(run.state)
  const trigger = run.trigger && t.has(`today.trigger.${run.trigger}`) ? t(`today.trigger.${run.trigger}`) : null
  return (
    <>
      {budget}
      <Field label={t('fields.lastRun')} value={[whenText(run.started_at, locale), trigger].filter(Boolean).join(' · ')} />
      <Field label={t('today.fields.duration')} value={run.state === 'running' ? NOT_APPLICABLE : durationText(run.duration_ms, locale)} />
      <Field label={t('fields.model')} value={modelThinkingText(run, t)} />
      <Field
        label={t('today.fields.input')}
        value={countsText(run.input_counts, (key) => (t.has(`today.source.${key}`) ? t(`today.source.${key}`) : key))}
      />
      <Field
        label={t('today.fields.output')}
        value={countsText(
          run.output_counts,
          (key) => (t.has(`today.section.${key}`) ? t(`today.section.${key}`) : key),
          SECTION_ORDER
        )}
      />
      <Field label={t('today.fields.tokens')} value={tokensText(run, locale)}>
        <span>{t('today.tokensHint')}</span>
      </Field>
      <Field label={t('today.fields.cost')} value={costText(run.cost_usd, locale)} />
      <Field label={t('today.fields.discarded')} value={discardedText(run, t)} />
      {blocked || run.limitations.length > 0 ? (
        <Field
          label={blocked ? t('resultDelivery.errorLabel') : t('today.fields.limitations')}
          value={blocked ? <span className={styles.error} role="alert">{[
            run.state === 'deferred_load' ? t('today.loadDeferred') : t(`today.state.${run.state}`),
            run.limitations.length > 0 ? t('today.limitationsCount', { count: run.limitations.length }) : null,
          ].filter(Boolean).join(' · ')}</span> : t('today.limitationsCount', { count: run.limitations.length })}
        >
          {run.limitations.length > 0 ? (
            <InfoPopover label={t('today.fields.limitations')}>
              <ol>{run.limitations.map((note, index) => <li key={index}>{note}</li>)}</ol>
            </InfoPopover>
          ) : null}
        </Field>
      ) : null}
      {['deferred', 'deferred_load'].includes(run.state) ? (
        <Field
          label={t('today.fields.backoff')}
          value={run.next_due_at && Number.isFinite(Date.parse(run.next_due_at)) && nowIso
            ? Date.parse(run.next_due_at) <= Date.parse(nowIso) + 60_000
              ? t('today.dueNextCycle')
              : whenText(run.next_due_at, locale)
            : t('today.startUnknown')}
        />
      ) : null}
      {run.state === 'deferred_load' ? (
        <Field
          label={t('today.loadAtDeferral')}
          value={[
            run.load_1m === undefined
              ? UNKNOWN
              : `${new Intl.NumberFormat(locale, { maximumFractionDigits: 2 }).format(run.load_1m)} (1 min)`,
            run.load_deferred_since ? whenText(run.load_deferred_since, locale) : null,
          ].filter(Boolean).join(' · ')}
        />
      ) : null}
    </>
  )
}

const RESULT_DELIVERY_REFRESH_MS = 60_000

/** Complete owner read, within the existing result-delivery field; no model request. */
function PendingResultReader({ t }: { t: Translate }) {
  const locale = useLocale()
  const [open, setOpen] = useState(false)
  const [page, setPage] = useState<PendingResultPage | null>(null)
  const [loading, setLoading] = useState(false)
  const request = useRef<AbortController | null>(null)
  const load = useCallback(async (cursor?: string, signal?: AbortSignal) => {
    setLoading(true)
    try {
      const next = await getPendingResults(cursor, signal)
      if (signal?.aborted) return
      setPage(previous => ({ ...next, items: cursor
        ? [...new Map([...(previous?.items ?? []), ...next.items].map(item => [item.id, item])).values()]
        : next.items }))
    } catch {
      if (!signal?.aborted) toast.error({ title: t('resultDelivery.readError') })
    } finally {
      if (!signal?.aborted) setLoading(false)
    }
  }, [t])
  useEffect(() => {
    if (!open) return
    const controller = new AbortController()
    request.current = controller
    setPage(null)
    void load(undefined, controller.signal)
    return () => controller.abort()
  }, [open, load])
  return (
    <Field label={t('resultDelivery.originals')} value={
      <>
        <Button variant="neutral" size="xs" hitArea="always" onClick={() => setOpen(true)}>{t('resultDelivery.read')}</Button>
        <Dialog open={open} onOpenChange={setOpen}>
          <DialogContent title={t('resultDelivery.originals')} description={t('resultDelivery.readScope')} closeLabel={t('resultDelivery.close')}>
            {loading && !page ? <Skeleton /> : null}
            {page?.items.map(item => (
              <article key={item.id} className={styles.pendingOriginal}>
                <h3 className={styles.subheading}>{item.title}</h3>
                <p className={styles.editorNotice}>{t(`resultDelivery.producer.${item.producer_kind}`)} · {t(`resultDelivery.state.${item.state}`)} · {formatDisplayStamp(locale, item.created_at, undefined, { style: STAMP.full, plain: true })}</p>
                <div className={styles.originalText}>{item.original_sentence}</div>
              </article>
            ))}
            {page && page.items.length === 0 ? <p className={styles.text}>{t('resultDelivery.noOriginals')}</p> : null}
            {!page || page.has_more ? (
              <Button variant="secondary" size="sm" loading={loading} disabled={loading}
                onClick={() => void load(page?.next_cursor ?? undefined, request.current?.signal)}>
                {page ? t('resultDelivery.more') : t('resultDelivery.read')}
              </Button>
            ) : null}
          </DialogContent>
        </Dialog>
      </>
    } />
  )
}

/** Counters per producer plus one error line for results without a target. Rendered only while the switch is on. */
export function ResultDeliveryFields({ delivery, t }: { delivery: ResultDeliveryResponse | null; t: Translate }) {
  if (!delivery || !delivery.enabled) return null
  return (
    <>
      {delivery.producers.map((p) => (
        <Field
          key={p.producer_kind}
          label={t(`resultDelivery.producer.${p.producer_kind}`)}
          value={t('resultDelivery.counts', {
            produced: p.produced,
            placed: p.placed,
            pushed: p.pushed,
            handedOver: p.handed_over,
            retained: p.retained_no_delivery_planned,
            pending: p.pending,
          })}
        />
      ))}
      {delivery.producers
        .filter((p) => p.overdue > 0)
        .map((p) => (
          <Field
            key={`overdue-${p.producer_kind}`}
            label={t('resultDelivery.errorLabel')}
            value={
              <span className={styles.error} role="alert">
                {t('resultDelivery.overdue', {
                  producer: t(`resultDelivery.producer.${p.producer_kind}`),
                  count: p.overdue,
                })}
              </span>
            }
          />
        ))}
    </>
  )
}

/**
 * "Heute-Redaktion" under Einstellungen › Prozesse: what the last editorial run read and wrote,
 * with which model, and what it cost. Read-only facts first, the settings (S-09) below. No loading
 * or error sentences: until the read answers, and when it cannot, the values are "?".
 */
export function TodayEditorialCard({ initial }: { initial?: TodayEditorialRunRead }) {
  const t = useTranslations('settings.processesPage')
  const locale = useLocale()
  const [read, setRead] = useState<TodayEditorialRunRead>(initial ?? { kind: 'unknown' })

  useEffect(() => {
    if (initial) return
    const controller = new AbortController()
    const tick = () => void getTodayEditorialRun(controller.signal).then((next) => {
      if (!controller.signal.aborted) setRead(next)
    })
    tick()
    const timer = window.setInterval(tick, RESULT_DELIVERY_REFRESH_MS)
    return () => {
      controller.abort()
      window.clearInterval(timer)
    }
  }, [initial])

  const [delivery, setDelivery] = useState<ResultDeliveryResponse | null>(null)

  useEffect(() => {
    if (initial) return
    const controller = new AbortController()
    const tick = () =>
      void getResultDelivery(controller.signal).then((next) => {
        if (!controller.signal.aborted) setDelivery(next)
      })
    tick()
    const timer = window.setInterval(tick, RESULT_DELIVERY_REFRESH_MS)
    return () => {
      controller.abort()
      window.clearInterval(timer)
    }
  }, [initial])

  const state = read.kind === 'run' ? read.run.state : null
  const stateLabel = state === 'deferred_load'
    ? (locale.startsWith('de') ? 'wegen Systemlast zurückgestellt' : 'deferred by host load')
    : state === 'skipped_empty'
      ? (locale.startsWith('de') ? 'übersprungen: keine Quellen' : 'skipped: no sources')
      : state ? t(`today.state.${state}`) : UNKNOWN
  return (
    <PanelCard
      as="h3"
      className={styles.blockCard}
      title={t('today.name')}
      description={t('today.purpose')}
      actions={
        <span className={cn(styles.cell, styles.state)} data-state={state ?? ''} data-run-state={state ?? ''}>
          {stateLabel}
        </span>
      }
      data-process-card="today.system_c"
      aria-label={t('today.name')}
    >
      <div data-process-detail="today.system_c">
        <TodayEditorialFacts read={read} t={t} />
        <ResultDeliveryFields delivery={delivery} t={t} />
        <PendingResultReader t={t} />
        <TodayEditorialSettings />
      </div>
    </PanelCard>
  )
}
