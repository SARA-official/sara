'use client'

import { useEffect, useMemo, useState } from 'react'
import { useFormatter, useTranslations } from 'next-intl'
import { Accordion, AccordionContent, AccordionItem, AccordionTrigger, EmptyState, Select, SelectContent, SelectItem, SelectTrigger, SelectValue, Skeleton } from '@/design-system'
import { getLeaderboard, type LeaderboardSummary, type LeaderboardRow } from './api'
import styles from './leaderboard.module.css'
import ui from './playground.module.css'
import { STAMP, formatDisplayStamp } from '@/i18n/formats'

const metrics = ['passed', 'firstPass', 'repairedPass', 'finalFail', 'infrastructureInvalid', 'medianDurationMs', 'medianTokens', 'medianCostUsd', 'db'] as const

export function Leaderboard({ locale }: { locale: string }) {
  const t = useTranslations('operations.playground.leaderboard')
  const format = useFormatter()
  const [rows, setRows] = useState<LeaderboardSummary[] | null>(null)
  const [generatedAt, setGeneratedAt] = useState<string | null>(null)
  const [error, setError] = useState(false)
  const [block, setBlock] = useState('all')
  useEffect(() => {
    let active = true
    getLeaderboard(locale).then(data => { if (active) { setRows(data.summaries); setGeneratedAt(data.generatedAt) } }).catch(() => { if (active) setError(true) })
    return () => { active = false }
  }, [locale])
  const blockName = (value: string) => t.has(`blocks.${value}`) ? t(`blocks.${value}`) : value
  const blocks = useMemo(() => [...new Set((rows ?? []).filter(row => row.block !== 'routing').map(row => row.block))].sort(), [rows])
  const displayed = useMemo(() => (rows ?? []).filter(row => row.block !== 'routing' && (block === 'all' || row.block === block)).sort((a, b) => {
    const left = a.passed == null ? -1 : a.passed / (a.classified.passed || a.runs)
    const right = b.passed == null ? -1 : b.passed / (b.classified.passed || b.runs)
    return right - left || b.date.localeCompare(a.date) || a.series.localeCompare(b.series)
  }), [rows, block])
  const number = (value: number | null) => value == null ? t('missing') : format.number(value, { maximumFractionDigits: 4 })
  const metric = (row: LeaderboardRow, name: typeof metrics[number]) => {
    if (name === 'passed') {
      const assessed = row.classified.passed || row.runs
      return row.passed == null ? t('missing') : t('compactPercentage', { passed: row.passed, runs: assessed, percent: format.number(row.passed / assessed * 100, { maximumFractionDigits: 1 }) })
    }
    if (name === 'db') {
      if (row.medianDbWire == null && row.medianDbTotal == null) return t('missing')
      return t('wireTotal', { wire: row.medianDbWire == null ? '–' : number(row.medianDbWire), total: row.medianDbTotal == null ? '–' : number(row.medianDbTotal) })
    }
    const value = number(row[name])
    const assessed = row.classified[name]
    return assessed != null && assessed > 0 && assessed < row.runs ? t('partialCount', { count: value, known: assessed, total: row.runs }) : value
  }
  const missingReason = (reason: string) => {
    const match = reason.match(/^(\d+)\/(\d+) runs (classified|measured)/)
    return match ? t(match[3] === 'classified' ? 'classifiedCoverage' : 'measuredCoverage', { known: Number(match[1]), total: Number(match[2]) }) : t('missing')
  }
  if (error) return <EmptyState state="failure" errorCode="PLAYGROUND_LEADERBOARD_LOAD" title={t('error')} description={null} />
  if (!rows) return <Skeleton />
  return <section className={ui.stack} aria-label={t('title')}>
    <p>{t('snapshot', { date: generatedAt ? formatDisplayStamp(locale, generatedAt, undefined, { style: STAMP.full, plain: true }) : t('missing') })}</p>
    {(rows ?? []).filter(row => row.block === 'routing').map((row, index) => <p key={index}>{blockName(row.block)}: {row.passed == null ? t('missing') : `${row.passed}/${row.classified.passed || row.runs}`} · {row.medianDurationMs == null ? t('missing') : `${format.number(row.medianDurationMs / 1000, { maximumFractionDigits: 1 })} s`}</p>)}
    <label>{t('block')}<Select value={block} onValueChange={setBlock}><SelectTrigger><SelectValue /></SelectTrigger><SelectContent><SelectItem value="all">{t('all')}</SelectItem>{blocks.map(value => <SelectItem key={value} value={value}>{blockName(value)}</SelectItem>)}</SelectContent></Select></label>
    <div className={`${styles.grid} ${styles.heading}`} aria-hidden="true"><span>{t('rank')}</span><span>{t('configuration')}</span><span>{t('series')}</span><span>{t('block')}</span>{metrics.map(name => <span key={name}>{t(`short.${name}`)}</span>)}</div>
    {displayed.length === 0 ? <EmptyState state="empty" title={t('empty')} description={null} /> : <Accordion type="multiple">{displayed.map((row, index) => <AccordionItem key={`${row.series}-${row.block}-${index}`} value={`${index}`}>
      <AccordionTrigger><span className={styles.grid}><span>{index + 1}</span><span className={styles.config}>{row.series === 'tournament-2026-11-24' ? ['A', 'V', 'W', 'N'].map((axis, i) => `${axis}: ${row.preset?.split(' | ')[i] ?? '–'}`).join(' · ') : [row.strategy, row.preset, row.model].filter(Boolean).join(' · ') || t('missing')}</span><span>{row.series === 'tournament-2026-11-24' ? t('tournamentSeries') : row.series}</span><span>{blockName(row.block)}</span>{metrics.map(name => <span key={name} className={styles.metric}><span className={styles.mobileLabel}>{t(name)}: </span>{metric(row, name)}</span>)}</span></AccordionTrigger>
      <AccordionContent><div className={ui.tight}><p>{t('date')}: {row.date}</p><p>{t('build')}: {row.builds.length ? row.builds.join(', ') : t('noBuild')}</p><p>{t('options')}: {row.optionValues.length ? row.optionValues.map(value => JSON.stringify(value)).join(', ') : t('noOptions')}</p><p>{t('medianCostUsd')}: {row.costBasis.map(basis => t(basis === 'actual' ? 'costBasisActual' : basis === 'estimated' ? 'costBasisEstimated' : 'costBasisUnspecified')).join(', ') || t('missing')}</p>{Object.entries(row.missing).filter(([key]) => !['model', 'options', 'build'].includes(key)).map(([key, reason]) => <p key={key}>{t.has(key) ? t(key) : key}: {missingReason(reason)}</p>)}<strong>{t('details')}</strong>{row.questions.map((question, i) => <div key={i}><strong>{question.questionType || t('missing')}</strong><p>{metrics.map(name => `${t(name)}: ${metric(question, name)}`).join(' · ')}</p></div>)}</div></AccordionContent>
    </AccordionItem>)}</Accordion>}
  </section>
}
