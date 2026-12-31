'use client'

/**
 * Timeline: the quarter, initiatives only — from the stored start to the stored target date.
 * Geometry: numbers.md, section 5 (tracks 250 | 1fr | 46 | 88, gap 14; lane 39; track 22).
 *
 * Progress and "next date" have no data source yet. Their designed slots stay: the bar is drawn
 * empty, the column shows "?", the legend names both as missing.
 */

import Link from 'next/link'
import { useState } from 'react'
import { useFormatter, useTranslations } from 'next-intl'

import { Button, StateNotice } from '@/design-system'
import type { WorkProject } from '@/lib/api/work-projects'

import type { useWorkSources } from './work-read-data'
import { Disclosure, SaraFace, Unknown } from './WorkBoxV4'
import { ListLoading } from './WorkParts'
import { WorkRealProjectsList } from './WorkReadSections'
import { dateOnlyZone, GridCell, GridRow, GridTable, Pager, useShortDate } from './WorkTable'
import lists from './WorkLists.module.css'
import styles from './WorkProjectTimeline.module.css'

type Sources = ReturnType<typeof useWorkSources>
type InitiativeProject = NonNullable<Sources['projects']['data']>['items'][number]

const DAY_MS = 86_400_000

/** Year, month and day of an instant as the calendar shows them in a zone. */
function calendarParts(instant: Date, timeZone: string | undefined) {
  const dateParts = new Intl.DateTimeFormat('en-US', {
    year: 'numeric',
    month: 'numeric',
    day: 'numeric',
    ...(timeZone ? { timeZone } : {}),
  }).formatToParts(instant)
  const value = (type: Intl.DateTimeFormatPartTypes) =>
    Number(dateParts.find((part) => part.type === type)?.value)
  return { year: value('year'), month: value('month'), day: value('day') }
}

/**
 * A date-only field as a UTC day number for the chart. A plain `YYYY-MM-DD` is taken as written;
 * a timestamp is read as the calendar day in the reader's zone (see `dateOnlyZone`, finding F54).
 */
function dateOnly(value: string | null | undefined, timeZone: string | null): number | null {
  if (!value) return null
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value)
  let year: number
  let month: number
  let day: number
  if (match) {
    year = Number(match[1])
    month = Number(match[2])
    day = Number(match[3])
  } else {
    const instant = new Date(value)
    if (Number.isNaN(instant.getTime())) return null
    ;({ year, month, day } = calendarParts(instant, timeZone ?? undefined))
  }
  const timestamp = Date.UTC(year, month - 1, day)
  const date = new Date(timestamp)
  if (
    date.getUTCFullYear() !== year ||
    date.getUTCMonth() !== month - 1 ||
    date.getUTCDate() !== day
  )
    return null
  return timestamp
}

function hasProjectRange(project: InitiativeProject, timeZone: string | null): boolean {
  const start = dateOnly(project.start_date, timeZone)
  const target = dateOnly(project.target_date, timeZone)
  return start !== null && target !== null && target >= start
}

function quarterWindow(timeZone: string) {
  const { year, month: monthNumber, day: dayNumber } = calendarParts(new Date(), timeZone)
  const quarter = Math.floor((monthNumber - 1) / 3)
  const start = Date.UTC(year, quarter * 3, 1)
  const end = Date.UTC(year, quarter * 3 + 3, 1) - DAY_MS
  const months = Array.from({ length: 3 }, (_, index) => {
    const month = quarter * 3 + index
    return {
      timestamp: Date.UTC(year, month, 1),
      days: new Date(Date.UTC(year, month + 1, 0)).getUTCDate(),
    }
  })
  return { start, end, today: Date.UTC(year, monthNumber - 1, dayNumber), months }
}

type QuarterWindow = ReturnType<typeof quarterWindow>

/** Measured goals of one initiative. Rendered in the initiative's peek. */
export function ProjectGoals({ id, sources }: { id: string; sources: Sources }) {
  const t = useTranslations('work')
  const fmt = useFormatter()
  const open = sources.goalOpen[id] ?? false
  const query = sources.goals[id]
  // When the current value was last measured; absent means no measurement was recorded.
  const goalAsOf = (goal: unknown): string | null => {
    const value = (goal as { current_updated_at?: unknown }).current_updated_at
    return typeof value === 'string' && !Number.isNaN(Date.parse(value))
      ? fmt.dateTime(new Date(value), { dateStyle: 'medium' })
      : null
  }
  return (
    <section className={lists.history} aria-label={t('reads.goalMetrics')}>
      <Button
        variant="ghost"
        appearance="link"
        tone="accent"
        flush
        size="3xs"
        aria-expanded={open}
        onClick={() => sources.toggleGoal(id, !open)}
      >
        {t('reads.goalMetrics')}
      </Button>
      {open ? (
        query?.isError ? (
          <StateNotice
            kind="error"
            message={t('reads.failed')}
            action={{ label: t('tasks.retry'), onAction: () => void query.refetch() }}
          />
        ) : !query?.data ? (
          <ListLoading label={t('reads.loading')} />
        ) : query.data.length ? (
          <ul className={lists.historyList}>
            {query.data.map((goal) => (
              <li key={goal.id}>
                <strong>{goal.title}</strong> ·{' '}
                {t('reads.goalValue', {
                  metric: goal.metric_label ?? t('reads.unknown'),
                  current: goal.current_value ?? t('reads.unknown'),
                  target: goal.target_value,
                  unit: goal.metric_unit ?? '',
                })}{' '}
                {goal.current_value !== null &&
                goal.current_value !== undefined &&
                Number(goal.target_value) > 0 &&
                typeof goal.progress_pct === 'number' &&
                Number.isFinite(goal.progress_pct)
                  ? t('reads.goalProgress', {
                      value: fmt.number(goal.progress_pct, { maximumFractionDigits: 2 }),
                    })
                  : t('reads.goalProgressUnavailable')}{' '}
                {goalAsOf(goal) ? (
                  <span data-work-el="goal-as-of">
                    {t('reads.goalAsOf', { date: goalAsOf(goal) as string })}
                  </span>
                ) : (
                  <Unknown reason={t('reads.goalAsOfUnknown')} />
                )}
              </li>
            ))}
          </ul>
        ) : (
          <p className={lists.historyLine}>{t('reads.noGoals')}</p>
        )
      ) : null}
    </section>
  )
}

function Lane({
  project,
  timezone,
  window,
  todayPosition,
  bands,
  onOpenProject,
}: {
  project: InitiativeProject
  timezone: string | null
  window: QuarterWindow
  todayPosition: number
  bands: string
  onOpenProject: (project: InitiativeProject, trigger: HTMLButtonElement) => void
}) {
  const t = useTranslations('work')
  const shortDate = useShortDate()
  const start = dateOnly(project.start_date, timezone) as number
  const target = dateOnly(project.target_date, timezone) as number
  const span = window.end - window.start + DAY_MS
  const intersects = target >= window.start && start <= window.end
  const left = intersects ? (Math.max(start, window.start) - window.start) / span : 0
  const right = intersects ? (Math.min(target, window.end) - window.start + DAY_MS) / span : 0
  const startsBefore = start < window.start
  const endsAfter = target > window.end
  const rangeState = target < window.start ? 'before' : start > window.end ? 'after' : 'inQuarter'
  const startLabel = shortDate(project.start_date, dateOnlyZone(project.start_date, timezone))
  const targetLabel = shortDate(project.target_date, dateOnlyZone(project.target_date, timezone))
  const late = target < window.today && project.status === 'active'
  return (
    <li className={styles.lane} data-work-el="timeline-lane">
      <span className={styles.laneName}>
        <span
          className={styles.dot}
          data-status={project.status}
          role="img"
          aria-label={t(`reads.initiativeStatuses.${project.status}`)}
          title={t(`reads.initiativeStatuses.${project.status}`)}
        />
        <Button
          variant="ghost"
          appearance="title"
          data-flow-peek-trigger="true"
          title={project.name}
          onClick={(event) => onOpenProject(project, event.currentTarget)}
        >
          {project.name}
        </Button>
      </span>
      <span
        className={styles.track}
        style={{ background: bands }}
        role="img"
        aria-label={`${t(`timeline.rangeStates.${rangeState}`)}. ${t('timeline.dateRange', {
          start: startLabel ?? t('reads.unknown'),
          target: targetLabel ?? t('reads.unknown'),
        })}`}
        title={t('timeline.dateRange', {
          start: startLabel ?? t('reads.unknown'),
          target: targetLabel ?? t('reads.unknown'),
        })}
      >
        {startsBefore && intersects ? <span className={styles.overflow} /> : null}
        {intersects ? (
          <>
            <span
              className={styles.bar}
              data-open-start={startsBefore || undefined}
              data-open-end={endsAfter || undefined}
              style={{ left: `${left * 100}%`, width: `${Math.max(0.7, (right - left) * 100)}%` }}
            />
            {!endsAfter ? (
              <span className={styles.plannedEnd} style={{ left: `${right * 100}%` }} />
            ) : null}
          </>
        ) : (
          <span className={styles.outside}>{t(`timeline.rangeStates.${rangeState}`)}</span>
        )}
        {todayPosition >= 0 && todayPosition <= 1 ? (
          <span className={styles.todayLine} style={{ left: `${todayPosition * 100}%` }} />
        ) : null}
      </span>
      <span className={styles.done}>
        <Unknown reason={t('timeline.progressUnavailable')} />
      </span>
      <span className={styles.nextDate} data-late={late || undefined}>
        {targetLabel ?? <Unknown reason={t('reads.dateUnavailable')} />}
      </span>
    </li>
  )
}

export function WorkProjectTimeline({
  sources,
  timezone,
  onOpenProject,
  onOpenCompanyProject,
}: {
  sources: Sources
  timezone: string | null
  onOpenProject: (project: InitiativeProject, trigger: HTMLButtonElement) => void
  onOpenCompanyProject: (project: WorkProject, trigger: HTMLElement) => void
}) {
  const t = useTranslations('work')
  const formatter = useFormatter()
  const shortDate = useShortDate()
  const [undatedOpen, setUndatedOpen] = useState(false)
  const [projectsOpen, setProjectsOpen] = useState(false)
  const query = sources.projects
  const window = quarterWindow(timezone ?? 'UTC')
  const datedProjects =
    query.data?.items.filter((project) => hasProjectRange(project, timezone)) ?? []
  const undatedProjects =
    query.data?.items.filter((project) => !hasProjectRange(project, timezone)) ?? []
  const span = window.end - window.start + DAY_MS
  const todayPosition = (window.today - window.start) / span
  const totalDays = window.months.reduce((sum, month) => sum + month.days, 0)
  let cursor = 0
  const monthBands = window.months.map((month, index) => {
    const from = (cursor / totalDays) * 100
    cursor += month.days
    const to = (cursor / totalDays) * 100
    return { from, to, centre: (from + to) / 2, timestamp: month.timestamp, alt: index % 2 === 0 }
  })
  const bands = `linear-gradient(90deg, ${monthBands
    .map(
      (band) =>
        `${band.alt ? 'var(--work-band-a)' : 'var(--work-band-b)'} ${band.from.toFixed(2)}% ${band.to.toFixed(2)}%`
    )
    .join(', ')})`
  const asOf =
    query.data && query.dataUpdatedAt > 0
      ? formatter.dateTime(new Date(query.dataUpdatedAt), {
          hour: '2-digit',
          minute: '2-digit',
          ...(timezone ? { timeZone: timezone } : {}),
        })
      : null
  const quarter = Math.floor(new Date(window.start).getUTCMonth() / 3) + 1
  const year = new Date(window.start).getUTCFullYear()

  if (!sources.scopeReady) {
    return sources.scopeLoading ? (
      <ListLoading label={t('reads.loading')} rows={3} />
    ) : (
      <StateNotice kind="partial" message={t('reads.scopeUnavailable')} />
    )
  }

  return (
    <>
      <header className={styles.intro} data-work-el="timeline-intro">
        <SaraFace size={34} />
        <div className={styles.introCopy}>
          <h1>{t('timeline.headline', { quarter, year })}</h1>
          <p>{t('timeline.subhead')}</p>
        </div>
        <span className={styles.asOf}>
          {asOf ? t('timeline.asOf', { time: asOf }) : <Unknown reason={t('box.counts.loading')} />}
        </span>
      </header>

      <section
        className={styles.chart}
        aria-label={t('timeline.initiativeChartLabel')}
        data-work-el="timeline-chart"
      >
        <div className={styles.chartHead} data-work-el="timeline-head">
          <span>{t('timeline.initiative')}</span>
          <span className={styles.monthHead}>
            {monthBands.map((band) => (
              <span key={band.timestamp} style={{ left: `${band.centre}%` }}>
                {formatter.dateTime(new Date(band.timestamp), { month: 'long', timeZone: 'UTC' })}
              </span>
            ))}
            {todayPosition >= 0 && todayPosition <= 1 ? (
              <span className={styles.todayLabel} style={{ left: `${todayPosition * 100}%` }}>
                {t('timeline.today')}
              </span>
            ) : null}
          </span>
          <span data-align="end">{t('timeline.done')}</span>
          <span data-align="end">{t('timeline.target')}</span>
        </div>

        {query.isError ? (
          <div className={styles.chartState}>
            <StateNotice
              kind="error"
              message={
                typeof query.error === 'object' &&
                query.error !== null &&
                'status' in query.error &&
                query.error.status === 403
                  ? t('reads.forbidden')
                  : t('reads.failed')
              }
              action={{ label: t('tasks.retry'), onAction: () => void query.refetch() }}
            />
          </div>
        ) : !query.data ? (
          <div className={styles.chartState}>
            <ListLoading label={t('reads.loading')} rows={3} />
          </div>
        ) : datedProjects.length ? (
          <ol className={styles.lanes}>
            {datedProjects.map((project) => (
              <Lane
                key={project.id}
                project={project}
                timezone={timezone}
                window={window}
                todayPosition={todayPosition}
                bands={bands}
                onOpenProject={onOpenProject}
              />
            ))}
          </ol>
        ) : (
          <div className={styles.emptyLane}>
            <span className={styles.emptyCopy}>
              {query.data.items.length ? t('timeline.noneDated') : t('reads.noInitiatives')}
            </span>
            <span className={styles.track} style={{ background: bands }} aria-hidden="true">
              {todayPosition >= 0 && todayPosition <= 1 ? (
                <span className={styles.todayLine} style={{ left: `${todayPosition * 100}%` }} />
              ) : null}
            </span>
            <span />
            <span />
          </div>
        )}

        <ul className={styles.legend} aria-label={t('timeline.legendLabel')}>
          <li>
            <i className={styles.dot} data-status="active" />
            {t('timeline.legend.active')}
          </li>
          <li>
            <i className={styles.dot} data-status="paused" />
            {t('timeline.legend.paused')}
          </li>
          <li className={styles.legendRule} aria-hidden="true" />
          <li data-inert="true" title={t('timeline.progressUnavailable')} tabIndex={0}>
            <i className={styles.keyDone} />
            {t('timeline.legend.done')} ?
          </li>
          <li>
            <i className={styles.keyRun} />
            {t('timeline.legend.remaining')}
          </li>
          <li data-inert="true" title={t('timeline.nextDateUnavailable')} tabIndex={0}>
            <i className={styles.keyNext} />
            {t('timeline.legend.nextDate')} ?
          </li>
          <li>
            <i className={styles.keyEnd} />
            {t('timeline.legend.plannedEnd')}
          </li>
          <li>
            <i className={styles.keyToday} />
            {t('timeline.legend.today')}
          </li>
        </ul>
      </section>

      {query.data && undatedProjects.length ? (
        <div className={styles.undatedLine} data-work-el="timeline-undated">
          <span>{t('timeline.undatedLine', { count: undatedProjects.length })}</span>
          <Button
            variant="ghost"
            appearance="link"
            tone="accent"
            flush
            size="3xs"
            aria-expanded={undatedOpen}
            onClick={() => setUndatedOpen((value) => !value)}
          >
            {t(undatedOpen ? 'actions.hide' : 'timeline.undatedShow')}
          </Button>
        </div>
      ) : null}
      {query.data && undatedOpen && undatedProjects.length ? (
        <div className={styles.undatedTable}>
          <GridTable
            label={t('timeline.undatedProjectsTitle')}
            columns="minmax(0,1fr) 110px 110px 110px"
            head={[
              { label: t('timeline.initiative') },
              { label: t('flow.table.status') },
              { label: t('timeline.startDate') },
              { label: t('timeline.target'), align: 'end' },
            ]}
          >
            {undatedProjects.map((project) => (
              <GridRow key={project.id}>
                <GridCell tone="title">
                  <span className={styles.dot} data-status={project.status} aria-hidden="true" />
                  <Button
                    variant="ghost"
                    appearance="title"
                    data-flow-peek-trigger="true"
                    title={project.name}
                    onClick={(event) => onOpenProject(project, event.currentTarget)}
                  >
                    {project.name}
                  </Button>
                </GridCell>
                <GridCell label={t('flow.table.status')}>
                  {t(`reads.initiativeStatuses.${project.status}`)}
                </GridCell>
                <GridCell label={t('timeline.startDate')}>
                  {shortDate(project.start_date, dateOnlyZone(project.start_date, timezone)) ??
                    t('timeline.noDate')}
                </GridCell>
                <GridCell label={t('timeline.target')} align="end">
                  {shortDate(project.target_date, dateOnlyZone(project.target_date, timezone)) ??
                    t('timeline.noDate')}
                </GridCell>
              </GridRow>
            ))}
          </GridTable>
        </div>
      ) : null}
      {query.data ? (
        <Pager
          coverage={`${t('reads.cursorCoverage', {
            page: sources.projectPage + 1,
            count: query.data.items.length,
          })} ${t(query.data.has_more ? 'reads.moreAvailable' : 'reads.lastPage')}`}
          previous={{
            disabled: !sources.projectPage || query.isFetching,
            onClick: sources.previousProjects,
          }}
          next={{
            disabled: !query.data.has_more || query.isFetching,
            onClick: sources.nextProjects,
          }}
          trailing={
            <Button variant="ghost" appearance="link" tone="accent" flush size="3xs" asChild>
              <Link href="/initiatives">{t('reads.openInitiatives')}</Link>
            </Button>
          }
        />
      ) : null}

      <Disclosure
        id="work-timeline-projects"
        label={t('flow.sections.projects')}
        count={sources.realProjects.data ? sources.realProjects.data.page_info.total : null}
        countReason={t('box.counts.loading')}
        hint={t('timeline.projectsHint')}
        open={projectsOpen}
        onOpenChange={setProjectsOpen}
      >
        <WorkRealProjectsList sources={sources} onPeek={onOpenCompanyProject} bare />
      </Disclosure>
    </>
  )
}
