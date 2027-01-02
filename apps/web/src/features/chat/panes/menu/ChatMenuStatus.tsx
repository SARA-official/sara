'use client'

import { useLocale, useTranslations } from 'next-intl'
import type { ReactNode } from 'react'
import type { ChatThreadOverview } from '@sara/contracts'

import { Button } from '@/design-system/primitives/Button'
import { Skeleton } from '@/design-system/primitives/Skeleton'
import { StackedBar, StackedBarSwatch, type StackedBarSegment } from '@/design-system/patterns/StackedBar'
import type { UiLocale } from '@/i18n/config'
import { formatCompactNumber, formatDisplayDate, formatDisplayTime, formatNumber, formatPercentage } from '@/i18n/formats'
import { resolveClientTimezone } from '@/lib/locale-cookie'

import styles from './ChatMenu.module.css'
import { ChatUsage } from './ChatUsage'

export interface ChatMenuStatusProps {
  id: string
  /** Undefined while it is being read or after it failed. */
  overview: ChatThreadOverview | undefined
  /** `new`: nothing is stored yet, so there is nothing to wait for either. */
  state: 'loading' | 'failed' | 'ready' | 'new'
  onRetry: () => void
  /** Nothing was said yet: the numbers come with the first answer, not with the next. */
  empty: boolean
  /** What the next message goes out with, for a chat that has no run of its own yet. */
  configured?: { model: string; thinking: string }
}

const EFFORTS = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'on'] as const
const isEffort = (value: string): value is (typeof EFFORTS)[number] => (EFFORTS as readonly string[]).includes(value)

/**
 * The chat's status as it has always stood (context, model, thinking, runs); the recorded usage is one more,
 * closed section below it and never takes its place (decided 2026-12-30).
 */
export function ChatMenuStatus(props: ChatMenuStatusProps) {
  const { overview, state } = props
  return (
    <>
      <ChatMenuFacts {...props} />
      {state !== 'failed' && overview?.usage ? <ChatUsage id={`${props.id}-usage`} overview={overview} usage={overview.usage} /> : null}
    </>
  )
}

/** What the last run stored about this chat. Unknown is said in words and never drawn as 0. */
function ChatMenuFacts({ id, overview, state, onRetry, empty, configured }: ChatMenuStatusProps) {
  const t = useTranslations('chat.menu')
  const locale = useLocale() as UiLocale
  const number = (value: number) => formatNumber(locale, value)
  const run = overview?.latest_run ?? null
  const used = run?.context_used_tokens ?? null
  const size = run?.context_window_tokens ?? null
  const cached = run?.cached_input_tokens ?? null
  const split = used !== null && cached !== null && cached <= used ? { cached, fresh: used - cached } : null

  const segments: StackedBarSegment[] = used === null || size === null ? [] : [
    ...(split
      ? [
          { key: 'cached', label: t('parts.cached'), count: split.cached, tone: 'done' as const },
          { key: 'fresh', label: t('parts.fresh'), count: split.fresh, tone: 'progress' as const },
        ]
      : [{ key: 'used', label: t('parts.used'), count: used, tone: 'done' as const }]),
    { key: 'free', label: t('parts.free'), count: Math.max(size - used, 0), tone: 'open' },
  ]
  const waiting = <span className={styles.loading}><Skeleton size="sm" /></span>
  const total = state === 'failed'
    ? t('failed')
    : used === null
      ? t('noNumbers')
      : size === null
        ? t('usedOnly', { used: number(used) })
        : t('used', { used: number(used), window: formatCompactNumber(locale, size) })
  // A chat that is read keeps the same lines before and after: a line that came or went moved the whole menu.
  const unrecorded = state === 'new' ? undefined : t('unknown')
  const model = run ? (run.model_label ?? t('unknown')) : configured?.model ?? unrecorded
  // `none` is thinking switched off. No recorded level says nothing about it.
  const effort = run?.reasoning_effort
  const thinking = run
    ? effort ? (isEffort(effort) ? t(`effort.${effort}`) : effort) : t('unknown')
    : configured?.thinking ?? unrecorded
  const fact = (name: string, value: ReactNode) => (value ? <><dt>{name}</dt><dd>{value}</dd></> : null)

  return (
    <section id={id} className={styles.status} aria-label={t('status')} aria-busy={state === 'loading' || undefined} data-chat-menu-status={state}>
      <p className={styles.top}>
        {state === 'loading' ? waiting : <span className={styles.total}>{total}</span>}
        {typeof run?.context_used_percent === 'number'
          ? <span>{formatPercentage(locale, Math.round(run.context_used_percent) / 100)}</span>
          : null}
      </p>
      <StackedBar label={t('context')} size="sm" segments={segments} />
      <p className={styles.key}>
        {state === 'loading' ? waiting
          : state === 'failed' ? <Button variant="ghost" appearance="link" tone="accent" flush onClick={onRetry}>{t('retry')}</Button>
          : split ? (
            <>
              <span><StackedBarSwatch tone="done" />{t('cached', { count: number(split.cached) })}</span>
              <span><StackedBarSwatch tone="progress" />{t('fresh', { count: number(split.fresh) })}</span>
            </>
          ) : t(used !== null ? 'splitUnknown' : empty ? 'firstAnswer' : 'nextAnswer')}
      </p>
      {state === 'failed' ? null : (
        <dl className={styles.facts}>
          {fact(t('model'), state === 'loading' ? waiting : model)}
          {fact(t('thinking'), state === 'loading' ? waiting : thinking)}
          {fact(t('runs'), state === 'loading' ? waiting : <Runs locale={locale} first={overview?.first_run_at ?? null} last={overview?.last_run_at ?? null} />)}
        </dl>
      )}
    </section>
  )
}

/** "29.12., 13:41 bis 13:52", over several days "12.12. bis 29.12.2026", a single run "29.12., 13:41". */
function Runs({ locale, first, last }: { locale: UiLocale; first: string | null; last: string | null }) {
  const t = useTranslations('chat.menu')
  if (!first || !last) return t('noRuns')
  const timeZone = resolveClientTimezone()
  const day = (value: string) => formatDisplayDate(locale, value, 'dayMonth', timeZone)
  const date = (value: string) => formatDisplayDate(locale, value, 'dense', timeZone)
  if (date(first) !== date(last)) {
    // The year stands once, unless the runs are from two years.
    const oneYear = date(first).slice(-4) === date(last).slice(-4)
    return t('runsRange', { from: oneYear ? day(first) : date(first), to: date(last) })
  }
  const start = formatDisplayTime(locale, first, timeZone)
  const end = formatDisplayTime(locale, last, timeZone)
  const time = start === end ? start : t('runsRange', { from: start, to: end })
  // Runs of today need no day; another year needs it.
  if (date(first) === date(new Date().toISOString())) return time
  const otherYear = date(first).slice(-4) !== date(new Date().toISOString()).slice(-4)
  return t('runsOnDay', { day: otherYear ? date(first) : day(first), time })
}
