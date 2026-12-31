'use client'

/**
 * The sessions that report to SARA, in the order Core gives them. Who waits for the reader and who
 * runs has a row; silent, idle and ended ones are one counted line per kind that unfolds.
 */

import { useState } from 'react'
import { useTranslations } from 'next-intl'

import { Accordion, AccordionContent, AccordionItem, AccordionTrigger, Avatar, Badge, Button, PanelCard, type PrimitiveTone } from '@/design-system'
import type { ProjectOverview, RunningItem } from '@/lib/api/work-orders'

import { RowsSkeleton } from './parts'
import { useProject, useWorkDates } from './ProjectContext'
import { ProjectLink } from './ProjectLink'
import { usePhone } from './use-phone'
import styles from './project.module.css'

const TONES = { running: 'success', waiting_for_person: 'warning', unreachable: 'danger', unknown: 'neutral', idle: 'neutral', ended: 'neutral' } as const satisfies Record<RunningItem['state'], PrimitiveTone>
const FOLDED = ['unreachable', 'unknown', 'idle', 'ended'] as const

function RunningRow({ item }: { item: RunningItem }) {
  const t = useTranslations('tasks.project')
  const { href, url } = useProject()
  const { ago, since } = useWorkDates()
  const { state } = item
  return (
    <li className={styles.runRow}>
      <Avatar name={item.employee.name} size="sm" />
      <span className={styles.needText}>
        <span className={styles.runHead}>
          <span className={styles.runName}>{item.employee.name}</span>
          <Badge icon={state === 'running' ? 'status.running' : undefined} size="xs" tone={TONES[state]}>
            {t(`running.state.${state}`)}
          </Badge>
          <span className={styles.runTime}>{state === 'unreachable' ? t('running.since', { time: since(item.observedAt) }) : ago(item.activityAt ?? item.observedAt, 'short')}</span>
        </span>
        <span className={styles.runActivity}>{item.activity ?? t('running.noActivity')}</span>
        {item.order ? (
          <ProjectLink className={styles.inlineLink} href={href({ ...url, taskId: item.order.id })}>{item.order.number} {item.order.title}</ProjectLink>
        ) : item.topic ? (
          <ProjectLink className={styles.inlineLink} href={href({ view: 'topic', topicId: item.topic.id })}>{item.topic.name}</ProjectLink>
        ) : <span className={styles.needLine}>{t('running.noOrder')}</span>}
      </span>
    </li>
  )
}

export function RunningCard({ overview }: { overview: ProjectOverview | undefined }) {
  const t = useTranslations('tasks.project')
  const { since } = useWorkDates()
  const [all, setAll] = useState(false)
  const first = usePhone() ? 3 : 5
  const items = overview?.running ?? []
  const active = items.filter((item) => item.state === 'waiting_for_person' || item.state === 'running')
  const folded = FOLDED.map((state) => ({ state, items: items.filter((item) => item.state === state) })).filter((group) => group.items.length > 0)
  const running = items.filter((item) => item.state === 'running').length
  /* Every session silent means the reports stopped, not that each session failed on its own. */
  const silent = items.length > 1 && items.every((item) => item.state === 'unreachable')
  const lastReport = items.reduce((last, item) => (item.observedAt > last ? item.observedAt : last), '')
  const rest = active.length - first
  const hidden = overview?.runningHidden ?? 0
  return (
    <PanelCard aside={running > 0 ? t('running.count', { count: running }) : undefined} title={t('running.title')}>
      {!overview ? <RowsSkeleton rows={2} /> : (
        <>
          {silent ? <p className={styles.quiet}>{t('running.allGone', { time: since(lastReport) })}</p>
            : active.length === 0 ? <p className={styles.quiet}>{t(overview.runningKnown ? 'running.empty' : 'running.unknown')}</p> : null}
          {active.length > 0 ? <ul className={styles.rows}>{(all || rest <= 1 ? active : active.slice(0, first)).map((item) => <RunningRow item={item} key={item.id} />)}</ul> : null}
          {rest > 1 ? (
            <Button aria-expanded={all} onClick={() => setAll(!all)} size="sm" variant="ghost">{all ? t('running.less') : t('running.more', { count: rest })}</Button>
          ) : null}
          {folded.length > 0 ? (
            <div className={styles.folds}>
              <Accordion type="multiple" variant="plain">
                {folded.map((group) => (
                  <AccordionItem key={group.state} value={group.state}>
                    <AccordionTrigger>{t(`running.kind.${group.state}`, { count: group.items.length })}</AccordionTrigger>
                    <AccordionContent><ul className={styles.rows}>{group.items.map((item) => <RunningRow item={item} key={item.id} />)}</ul></AccordionContent>
                  </AccordionItem>
                ))}
              </Accordion>
            </div>
          ) : null}
          {hidden > 0 ? <p className={styles.quiet}>{t('running.hidden', { count: hidden })}</p> : null}
        </>
      )}
    </PanelCard>
  )
}
