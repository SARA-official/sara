'use client'

import type { ChatThreadOverview, ChatThreadUsage } from '@sara/contracts'
import { useTranslations } from 'next-intl'
import { Fragment } from 'react'

import { Accordion, AccordionContent, AccordionItem, AccordionTrigger } from '@/design-system/primitives/Accordion'
import { StackedBar } from '@/design-system/patterns/StackedBar'
import { formatCompactNumber, formatDisplayDate, formatPercentage } from '@/i18n/formats'

import styles from './ChatUsage.module.css'
import { UsageTable } from './UsageTable'
import { useUsageFormat } from './usage-format'

type Props = {
  id: string
  overview: ChatThreadOverview
  usage: ChatThreadUsage
}

export function ChatUsage({ id, overview, usage }: Props) {
  const fmt = useUsageFormat()
  const { t, number, locale, zone, unknown, stamp } = fmt
  const menu = useTranslations('chat.menu')
  const { last_answer: last, total, turns, context, files, compacts, coverage, tools } = usage
  const { model_label: model, reasoning_effort: effort } = overview.latest_run ?? {}
  const recorded = (group: ChatThreadUsage['total']) => {
    if (!group.requests) return t('empty')
    const tokens = group.total_tokens === null ? unknown : t('tokens', { value: number(group.total_tokens) })
    const known = group.total_tokens !== null && group.missing.total_tokens ? t('atLeast', { value: tokens }) : tokens
    return known + ' · ' + t('requestsCount', { value: number(group.requests), count: group.requests })
  }
  const seconds = last?.duration_ms == null ? null : Math.round(last.duration_ms / 1000)
  const duration = seconds === null ? unknown : t('duration', { minutes: number(Math.floor(seconds / 60)), seconds: seconds % 60 })
  const { context_used_tokens: used, context_window_tokens: size, context_used_percent: percent,
    cached_input_tokens: cached, new_input_tokens: fresh } = context ?? {}
  const windowSize = size == null ? unknown : size % 1_000_000 === 0 ? formatCompactNumber(locale, size) : number(size)
  const recording = coverage.recording_started_at
    ? formatDisplayDate(locale, coverage.recording_started_at, locale === 'de' ? 'dense' : 'long', zone) : unknown
  const fact = (name: string, value: string) => <><dt>{name}</dt><dd>{value}</dd></>
  return (
    <section className={styles.usage} aria-label={t('scope')} data-chat-usage="">
      <div id={id} className={styles.summary}>
        <div><strong>{t('total')}</strong> · {recorded(total)}</div>
        <div><strong>{t('last')}</strong> · {last ? recorded(last) + ' · ' + duration : t('noAnswer')}</div>
        <div><strong>{t('context')}</strong> · {context ? t('window', {
          used: number(context.context_used_tokens), size: windowSize,
        }) + ' · ' + (percent == null ? unknown : formatPercentage(locale, Math.round(percent) / 100)) : t('noContext')}</div>
        <div>{t('counts', { a: number(turns.answered), answered: turns.answered, f: number(turns.failed),
          failed: turns.failed, c: number(compacts.count), compacts: compacts.count, n: number(files), files })}</div>
      </div>
      <Accordion type="single" collapsible>
        <AccordionItem value="usage">
          <AccordionTrigger>{t('breakdown')}</AccordionTrigger>
          <AccordionContent flush>
            <div className={styles.notices}>
              <div><strong>{t('scope')}</strong>{usage.copied_history === true && <> · {t('copy')}</>}</div>
              {coverage.notice && <div aria-label={t('coverage')}>{t(coverage.notice, { date: recording })}</div>}
              {total.missing_usage > 0 && <div>{t(total.missing_usage === 1 ? 'gap' : 'gaps', { n: number(total.missing_usage) })}</div>}
              {usage.breakdown.some(row => row.provider === 'anthropic' || row.protocol.toLowerCase().includes('anthropic'))
                && <div>{t('anthropic')}</div>}
            </div>
            <UsageTable usage={usage} fmt={fmt} />
            <div className={styles.facts}>
              {context && <>
                {cached != null && fresh != null && cached + fresh === used && used > 0 &&
                  <StackedBar size="sm" label={t('used')} segments={[
                    { key: 'cached', label: t('cached'), count: cached, tone: 'done' },
                    { key: 'new', label: t('new_input_tokens'), count: fresh, tone: 'progress' },
                  ]} />}
                <dl>
                  {fact(t('cached'), number(context.cached_input_tokens))}
                  {fact(t('new_input_tokens'), number(context.new_input_tokens))}
                  {percent != null && !Number.isInteger(percent) &&
                    fact(t('percent'), number(percent) + (locale === 'de' ? ' %' : '%'))}
                </dl>
              </>}
              <strong>{t('last')}</strong>
              <dl>
                {fact(menu('model'), model ?? unknown)}
                {fact(menu('thinking'), effort ? menu.has(`effort.${effort}`) ? menu(`effort.${effort}`) : effort : unknown)}
              </dl>
              <dl>
                {fact(t('turns'), number(turns.total))}
                {fact(t('answered'), number(turns.answered))}
                {fact(t('failed'), number(turns.failed))}
                {fact(t('stopped'), number(turns.stopped))}
                {fact(t('ongoing'), number(turns.ongoing))}
                {fact(t('first_start'), stamp(turns.first_start))}
                {fact(t('last_end'), stamp(turns.last_end))}
              </dl>
              <dl>
                {fact(t('calls'), number(tools.calls))}
                {fact(t('toolFailures'), number(tools.failed))}
                {fact(t('files'), number(files))}
                {fact(t('compacts'), number(compacts.count))}
                {compacts.events.map((event, index) => <Fragment key={index}>
                  {fact(t('occurred_at'), stamp(event.occurred_at))}
                  {fact(t('tokens_before'), number(event.tokens_before))}
                  {fact(t('tokens_after'), number(event.tokens_after))}
                  {fact(t('size_counting_source'), event.size_counting_source === 'estimate' ? t('estimate') : unknown)}
                </Fragment>)}
                {coverage.recording_started_at && fact(t('recording'), recording)}
              </dl>
            </div>
          </AccordionContent>
        </AccordionItem>
      </Accordion>
    </section>
  )
}
