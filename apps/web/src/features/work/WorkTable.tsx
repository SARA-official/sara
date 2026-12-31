'use client'

/**
 * The table anatomy of "Everything in flight": a CSS grid with the reference's own tracks
 * (9 | 22 | 118 | 1fr | 168 | 120 | 168, gap 14). Tasks, projects and initiatives share one row
 * so their columns line up; a value the backend does not deliver is "?" in its designed slot.
 */

import type { CSSProperties, ReactNode } from 'react'
import { useFormatter, useTranslations } from 'next-intl'

import { Avatar, Button, TableSortButton } from '@/design-system'

import { Unknown } from './WorkBoxV4'
import ui from './WorkUi.module.css'
import lists from './WorkLists.module.css'

const DAY_MS = 86_400_000
/** The run column spans ten weeks: "2M" sits at 60 of 70 days, "1M" at 30. */
const RUN_SPAN_DAYS = 70

/** `unknownWait`: an open wait whose recipient is not recorded — it may concern the viewer. */
export type FlowSignal = 'onYou' | 'notMoving' | 'onSomeoneElse' | 'moving' | 'unknownWait'

/** The Flow projection of one task, read tolerantly: every field may be missing. */
export interface FlowFacts {
  movedToday: number | null
  movedMonth: number | null
  daysSinceMovement: number | null
  noMovementPastThreshold: boolean | null
  thresholdDays: number | null
  nextTodo: { title: string; dueDate: string | null } | null
  undatedOpenSubtasks: number | null
  bucket: 'on_you' | 'on_others' | 'unassigned' | 'unknown' | null
  partialHistory: boolean
}

const num = (value: unknown): number | null =>
  typeof value === 'number' && Number.isFinite(value) ? value : null

export function readFlowFacts(value: unknown): FlowFacts | null {
  if (typeof value !== 'object' || value === null) return null
  const flow = value as Record<string, unknown>
  const movement = (
    typeof flow.movement === 'object' && flow.movement !== null ? flow.movement : {}
  ) as Record<string, unknown>
  const ownership = (
    typeof flow.ownership === 'object' && flow.ownership !== null ? flow.ownership : {}
  ) as Record<string, unknown>
  const next = (
    typeof flow.next_todo === 'object' && flow.next_todo !== null ? flow.next_todo : null
  ) as Record<string, unknown> | null
  const bucket = ownership.bucket
  return {
    movedToday: num(movement.today),
    movedMonth: num(movement.one_month),
    daysSinceMovement: num(movement.recorded_days_since_last),
    noMovementPastThreshold:
      typeof movement.no_recorded_movement_for_7_days === 'boolean'
        ? movement.no_recorded_movement_for_7_days
        : null,
    thresholdDays: num(flow.inactivity_threshold_days),
    nextTodo:
      next && typeof next.title === 'string'
        ? { title: next.title, dueDate: typeof next.due_date === 'string' ? next.due_date : null }
        : null,
    undatedOpenSubtasks: num(flow.undated_open_subtask_count),
    bucket:
      bucket === 'on_you' ||
      bucket === 'on_others' ||
      bucket === 'unassigned' ||
      bucket === 'unknown'
        ? bucket
        : null,
    partialHistory: movement.history_coverage !== 'complete',
  }
}

/**
 * One signal per row, or `null` when the facts do not decide it. Order: recorded standstill past
 * the server's threshold, then whose turn it is, then recorded movement inside the threshold.
 */
export function flowSignal(facts: FlowFacts | null): FlowSignal | null {
  if (!facts) return null
  if (facts.noMovementPastThreshold === true) return 'notMoving'
  if (facts.bucket === 'on_you') return 'onYou'
  if (facts.bucket === 'unknown') return 'unknownWait'
  if (facts.bucket === 'on_others') return 'onSomeoneElse'
  if (
    (facts.movedToday ?? 0) > 0 ||
    (facts.daysSinceMovement !== null &&
      facts.thresholdDays !== null &&
      facts.daysSinceMovement < facts.thresholdDays)
  ) {
    return 'moving'
  }
  return null
}

export type FlowSortState = 'none' | 'ascending' | 'descending'

export function FlowSortButton({
  label,
  title,
  state,
  onToggle,
}: {
  label: string
  title: string
  state: FlowSortState
  onToggle?: () => void
}) {
  if (!onToggle) {
    return (
      <span role="columnheader" className={lists.headLabel}>
        {label}
      </span>
    )
  }
  return (
    <span role="columnheader" aria-sort={state} className={lists.headCell}>
      <TableSortButton sortDirection={state} title={title} onClick={onToggle}>
        {label}
      </TableSortButton>
    </span>
  )
}

export interface FlowHeadSort {
  state(key: 'company' | 'title' | 'created_at' | 'assignee' | 'due_date'): FlowSortState
  title(key: 'company' | 'title' | 'created_at' | 'assignee' | 'due_date', label: string): string
  toggle(key: 'company' | 'title' | 'created_at' | 'assignee' | 'due_date'): void
}

export function FlowHead({ sort, nextLabel }: { sort?: FlowHeadSort; nextLabel?: string }) {
  const t = useTranslations('work')
  const cell = (
    key: 'company' | 'title' | 'created_at' | 'assignee' | 'due_date',
    label: string
  ) => (
    <FlowSortButton
      label={label}
      state={sort ? sort.state(key) : 'none'}
      title={sort ? sort.title(key, label) : label}
      onToggle={sort ? () => sort.toggle(key) : undefined}
    />
  )
  return (
    <div role="row" className={lists.flowHead} data-work-el="flow-head">
      <span role="columnheader" title={t('flow.movementUnavailable')}>
        <span className={ui.srOnly}>{t('flow.movementLabel')}</span>
      </span>
      <span aria-hidden="true" />
      {cell('company', t('flow.table.company'))}
      {cell('title', t('flow.table.item'))}
      <span role="columnheader" className={lists.runHead} aria-sort={sort?.state('created_at')}>
        {sort ? (
          <TableSortButton
            sortDirection={sort.state('created_at')}
            title={sort.title('created_at', t('flow.table.age'))}
            onClick={() => sort.toggle('created_at')}
          >
            {t('flow.movementPeriods.twoMonths')}
          </TableSortButton>
        ) : (
          <span className={lists.runHeadStart}>{t('flow.movementPeriods.twoMonths')}</span>
        )}
        <span className={lists.runHeadMid}>{t('flow.movementPeriods.oneMonth')}</span>
        <span className={lists.runHeadEnd}>{t('flow.movementPeriods.today')}</span>
        <span className={lists.runTickMid} aria-hidden="true" />
        <span className={lists.runTickEnd} aria-hidden="true" />
      </span>
      {cell('assignee', t('flow.table.assignee'))}
      {cell('due_date', nextLabel ?? t('flow.nextLabel'))}
    </div>
  )
}

/** Two letters for the company chip: the initials of the first two words, or the first two letters. */
export function monogram(label: string): string {
  const words = label
    .replace(/["'„“”«»()]/g, ' ')
    .split(/\s+/)
    .filter(Boolean)
  if (words.length === 0) return ''
  const letters =
    words.length === 1 ? words[0].slice(0, 2) : `${words[0].charAt(0)}${words[1].charAt(0)}`
  return letters.toUpperCase()
}

export type FlowPerson =
  | { kind: 'person'; label: string; avatarUrl?: string | null }
  | { kind: 'nobody'; label: string }
  | { kind: 'unknown'; reason: string }

export function FlowPersonCell({ person, label }: { person: FlowPerson; label: string }) {
  return (
    <span role="cell" className={lists.person} data-label={label}>
      {person.kind === 'person' ? (
        <Avatar
          name={person.label}
          src={person.avatarUrl ?? undefined}
          size="2xs"
        />
      ) : (
        <span className={lists.faceEmpty} aria-hidden="true" />
      )}
      {person.kind === 'unknown' ? (
        <Unknown reason={person.reason} />
      ) : (
        <span className={lists.personName} data-quiet={person.kind === 'nobody' || undefined}>
          {person.label}
        </span>
      )}
    </span>
  )
}

/**
 * How long the item has been open is a stored fact (its creation date), so the bar is drawn.
 * How long it has been quiet is not stored anywhere, so that half of the line is "?".
 */
export function FlowRun({
  createdAt,
  label,
  facts,
}: {
  createdAt?: string | null
  label: string
  facts?: FlowFacts | null
}) {
  const t = useTranslations('work')
  const created = createdAt ? Date.parse(createdAt) : NaN
  const days = Number.isNaN(created)
    ? null
    : Math.max(0, Math.floor((Date.now() - created) / DAY_MS))
  const width = days === null ? 0 : Math.max(4, Math.min(100, (days / RUN_SPAN_DAYS) * 100))
  const quietDays = facts?.daysSinceMovement ?? null
  // The threshold is the server's; without it nothing is called a standstill.
  const standstill =
    facts?.noMovementPastThreshold === true ||
    (quietDays !== null &&
      facts?.thresholdDays !== null &&
      facts?.thresholdDays !== undefined &&
      quietDays >= facts.thresholdDays)
  return (
    <span role="cell" className={lists.run} data-label={label} data-work-el="flow-run">
      <span className={lists.runGuideStart} aria-hidden="true" />
      <span className={lists.runGuideMid} aria-hidden="true" />
      {days !== null ? (
        <span
          className={lists.runBar}
          style={{ width: `${width}%` }}
          title={t('flow.openSince', { days })}
        />
      ) : null}
      {days !== null && quietDays !== null ? (
        <span
          className={lists.runTail}
          data-tone={standstill ? 'change' : 'moving'}
          style={{
            width: `${Math.max(2.5, Math.min(width, (Math.min(quietDays, days) / RUN_SPAN_DAYS) * 100))}%`,
          }}
        />
      ) : null}
      <span className={lists.runText}>
        {days === null ? (
          <Unknown reason={t('flow.openUnknown')} />
        ) : days === 0 ? (
          t('flow.openToday')
        ) : (
          t('flow.openDays', { days })
        )}
        <span aria-hidden="true"> · </span>
        {quietDays === null ? (
          <>
            {t('flow.quiet')}{' '}
            <Unknown reason={facts ? t('flow.quietNotRecorded') : t('flow.quietUnavailable')} />
          </>
        ) : (
          <span
            data-tone={standstill ? 'change' : undefined}
            className={lists.runQuiet}
            title={t('flow.historyPartial')}
          >
            {quietDays === 0
              ? t('flow.movedToday')
              : standstill
                ? t('flow.noMovementDays', { days: quietDays })
                : t('flow.quietDays', { days: quietDays })}
          </span>
        )}
      </span>
    </span>
  )
}

export function FlowRow({
  company,
  title,
  onOpen,
  kind,
  sub,
  createdAt,
  person,
  next,
  nextDetail,
  nextDetailTone,
  facts,
}: {
  /** The Flow projection, when Core sent one for this row. */
  facts?: FlowFacts | null
  /** `undefined`: the record type has no company; `null`: none is linked. */
  company: { label: string } | null | undefined
  title: string
  onOpen(trigger: HTMLElement): void
  kind: string
  sub: ReactNode
  createdAt?: string | null
  person: FlowPerson
  next: ReactNode
  nextDetail: ReactNode
  nextDetailTone?: 'change'
}) {
  const t = useTranslations('work')
  const signal = flowSignal(facts ?? null)
  const signalLabel = signal
    ? `${t(`flow.signals.${signal}`)} – ${t(`flow.signalHints.${signal}`)}`
    : facts
      ? t('flow.signalUndecided')
      : t('flow.movementUnavailable')
  return (
    <div
      role="row"
      className={lists.flowRow}
      data-work-el="flow-row"
      data-signal={signal ?? undefined}
    >
      <span role="cell" className={lists.dotCell}>
        <span
          className={lists.stateDot}
          data-signal={signal ?? undefined}
          role="img"
          tabIndex={0}
          aria-label={signalLabel}
          title={signalLabel}
        />
      </span>
      <span role="cell" className={lists.chipCell}>
        {company ? (
          <span className={lists.companyChip} title={company.label} aria-hidden="true">
            {monogram(company.label)}
          </span>
        ) : (
          <span className={lists.companyChipEmpty} aria-hidden="true" />
        )}
      </span>
      <span
        role="cell"
        className={lists.company}
        data-label={t('flow.table.company')}
        data-quiet={!company || undefined}
        title={company?.label}
      >
        {company ? company.label : t('reads.noCompanyShort')}
      </span>
      <span role="cell" className={lists.rowMain}>
        <span className={lists.titleLine}>
          <Button
            variant="ghost"
            appearance="title"
            data-flow-peek-trigger="true"
            data-work-el="flow-title"
            title={title}
            onClick={(event) => onOpen(event.currentTarget)}
          >
            {title}
          </Button>
          <span className={lists.kindTag} data-work-el="flow-kind">
            {kind}
          </span>
        </span>
        <span className={lists.rowSub} data-work-el="flow-sub">
          {sub}
        </span>
      </span>
      <FlowRun createdAt={createdAt} label={t('flow.movementLabel')} facts={facts} />
      <FlowPersonCell person={person} label={t('flow.table.assignee')} />
      <span role="cell" className={lists.next} data-label={t('flow.nextLabel')}>
        <span className={lists.nextLine}>{next}</span>
        <span className={lists.nextDetail} data-tone={nextDetailTone}>
          {nextDetail}
        </span>
      </span>
    </div>
  )
}

/** A plain grid table for the sections below the main list (routines, active work, closed). */
export function GridTable({
  label,
  columns,
  head,
  children,
}: {
  label: string
  columns: string
  head: readonly { label: string; align?: 'end'; title?: string }[]
  children: ReactNode
}) {
  return (
    <div
      role="table"
      aria-label={label}
      className={`${ui.card} ${lists.grid}`}
      style={{ '--work-cols': columns } as CSSProperties}
    >
      <div role="row" className={lists.gridHead}>
        {head.map((column, index) => (
          <span
            role="columnheader"
            key={`${column.label}-${index}`}
            className={lists.headLabel}
            data-align={column.align}
            title={column.title}
          >
            {column.label}
          </span>
        ))}
      </div>
      {children}
    </div>
  )
}

export function GridRow({ children }: { children: ReactNode }) {
  return (
    <div role="row" className={lists.gridRow} data-work-el="grid-row">
      {children}
    </div>
  )
}

export function GridCell({
  children,
  label,
  align,
  tone,
}: {
  children: ReactNode
  label?: string
  align?: 'end'
  tone?: 'title' | 'quiet'
}) {
  return (
    <span
      role="cell"
      className={lists.gridCell}
      data-label={label}
      data-align={align}
      data-tone={tone}
    >
      {children}
    </span>
  )
}

/**
 * The zone a date-only field must be formatted in. Core's contract says `YYYY-MM-DD`, and that is
 * formatted as written (UTC). Some reads return the same field as a timestamp at local midnight
 * (finding F54: `2026-10-08` arrives as `2026-10-07T22:00:00.000Z`); the calendar day is then the
 * day in the reader's zone, never the first ten characters of the UTC string.
 */
export function dateOnlyZone(
  value: string | null | undefined,
  timeZone: string | null | undefined
): string | undefined {
  if (value && /^\d{4}-\d{2}-\d{2}$/.test(value)) return 'UTC'
  return timeZone ?? undefined
}

export function useShortDate() {
  const formatter = useFormatter()
  return (value: string | null | undefined, timeZone?: string): string | null => {
    if (!value) return null
    const date = new Date(value)
    if (Number.isNaN(date.getTime())) return null
    const sameYear = date.getFullYear() === new Date().getFullYear()
    return formatter.dateTime(date, {
      day: 'numeric',
      month: 'short',
      ...(sameYear ? {} : { year: 'numeric' }),
      ...(timeZone ? { timeZone } : {}),
    })
  }
}

export function Pager({
  coverage,
  previous,
  next,
  trailing,
}: {
  coverage: string
  previous: { disabled: boolean; onClick(): void }
  next: { disabled: boolean; onClick(): void }
  trailing?: ReactNode
}) {
  const t = useTranslations('work')
  // A single page needs no pager; the section header carries the count.
  if (previous.disabled && next.disabled && !trailing) return null
  return (
    <nav className={ui.pager} aria-label={t('tasks.pagination')}>
      <span>{previous.disabled && next.disabled ? '' : coverage}</span>
      <div className={ui.pagerButtons}>
        {previous.disabled && next.disabled ? null : (
          <>
            <Button
              variant="neutral"
              size="xs"
              disabled={previous.disabled}
              onClick={previous.onClick}
            >
              {t('tasks.previous')}
            </Button>
            <Button variant="neutral" size="xs" disabled={next.disabled} onClick={next.onClick}>
              {t('tasks.next')}
            </Button>
          </>
        )}
        {trailing}
      </div>
    </nav>
  )
}
