'use client'

/**
 * The sections of "Everything in flight" below the task list: real projects, initiatives,
 * routines, active work and what closed recently. Each keeps its own complete paging; the layout
 * is the reference's (numbers.md, section 4).
 */

import Link from 'next/link'
import { useFormatter, useTranslations } from 'next-intl'
import { useEffect, useId, useState, type ReactNode } from 'react'
import { useQuery } from '@tanstack/react-query'
import { useNotifications } from '@/lib/hooks/useNotifications'
import { mailRoutineSettingsApi, MAIL_ROUTINE_EDITOR_LOCATION } from '@/lib/api/mail-routine'

import type { Initiative } from '@/lib/api/initiatives'
import {
  getAutomationAgents,
  createRoutine,
  disableAutomation,
  updateRoutine,
  decideRoutineDeletion,
  runAutomationNow,
  type Automation,
  type RoutineCadence as RoutineCadenceValue,
  type RoutineInput,
  type RoutinePreparation,
  type AutomationListItem,
  type AutomationRunTrigger,
} from '@/lib/api/automations'
import type { WorkProject } from '@/lib/api/work-projects'
import {
  Alert,
  Badge,
  Button,
  Checkbox,
  Field,
  Input,
  Label,
  Switch,
  useToast,
  Textarea,
  Sheet,
  SheetContent,
  Popover,
  PopoverContent,
  PopoverTrigger,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  StateNotice,
} from '@/design-system'

import { WORK_READ_PAGE_SIZE, useWorkReadScope, type useWorkSources } from './work-read-data'
import { SectionHead, Unknown } from './WorkBoxV4'
import { ListLoading, TestDataFold } from './WorkParts'
import {
  dateOnlyZone,
  FlowHead,
  FlowRow,
  GridCell,
  GridRow,
  GridTable,
  Pager,
  useShortDate,
} from './WorkTable'
import ui from './WorkUi.module.css'
import lists from './WorkLists.module.css'

type Sources = ReturnType<typeof useWorkSources>
type WorkT = ReturnType<typeof useTranslations<'work'>>

/** Select has no empty value: SARA is the holder when no agent is stored. */
const SARA_HOLDER = 'sara'

function ReadFailure({ retry, error }: { retry: () => void; error?: unknown }) {
  const t = useTranslations('work')
  if (typeof error === 'object' && error !== null && 'status' in error && error.status === 403) {
    return <StateNotice kind="forbidden" message={t('reads.forbidden')} />
  }
  return (
    <StateNotice
      kind="error"
      message={t('reads.failed')}
      action={{ label: t('tasks.retry'), onAction: retry }}
    />
  )
}

function ScopeState({ sources, t }: { sources: Sources; t: WorkT }) {
  if (sources.scopeLoading) return <Loading t={t} />
  return <StateNotice kind="partial" message={t('reads.scopeUnavailable')} />
}

function Loading({ t }: { t: WorkT }) {
  return <ListLoading label={t('reads.loading')} />
}

function StatusSub({ status, t }: { status: string; t: WorkT }) {
  return (
    <>
      {status}
      <span aria-hidden="true"> · </span>
      <Unknown reason={t('flow.stateUnavailable')} />
    </>
  )
}

/** Schedule and run history of one routine. Lives in the routine's peek. */
export function RoutineSchedule({ item, sources }: { item: AutomationListItem; sources: Sources }) {
  const t = useTranslations('work')
  const fmt = useFormatter()
  const open = sources.routineOpen[item.id] ?? false
  const query = sources.schedules[item.id]
  const runs = sources.routineRuns[item.id]
  const date = (value: string) =>
    !Number.isNaN(Date.parse(value))
      ? fmt.dateTime(new Date(value), { dateStyle: 'medium', timeStyle: 'short' })
      : t('reads.unknown')
  const trigger = (value: AutomationRunTrigger) =>
    value ? t(`reads.runTriggers.${value}`) : t('reads.triggerUnknown')
  const runPage = runs?.data
  const runPages = runPage ? Math.max(1, Math.ceil(runPage.total / runPage.limit)) : 1
  return (
    <section className={lists.history} aria-label={t('reads.scheduleHistory')}>
      <Button
        variant="ghost"
        appearance="link"
        tone="accent"
        flush
        size="3xs"
        aria-expanded={open}
        onClick={() => sources.toggleRoutine(item.id, !open)}
      >
        {t('reads.scheduleHistory')}
      </Button>
      {open ? (
        <>
          {query?.isError ? (
            <ReadFailure error={query.error} retry={() => void query.refetch()} />
          ) : !query?.data ? (
            <Loading t={t} />
          ) : (
            <RoutineDetails key={query.data.id} item={query.data} sources={sources} />
          )}
          <p className={lists.historyLine}>
            {item.consecutive_successful_scheduled_runs === null
              ? t('reads.scheduledSuccessStreakUnavailable')
              : t('reads.scheduledSuccessStreak', {
                  count: item.consecutive_successful_scheduled_runs,
                })}
          </p>
          {runs?.isError ? (
            <ReadFailure error={runs.error} retry={() => void runs.refetch()} />
          ) : !runPage ? (
            <Loading t={t} />
          ) : (
            <>
              <div
                className={lists.historyViewport}
                role="region"
                aria-label={t('reads.runHistory')}
                tabIndex={0}
              >
                {runPage.items.length ? (
                  <ul className={lists.historyList}>
                    {runPage.items.map((run) => (
                      <li key={run.id}>
                        <strong>{t(`reads.runStatuses.${run.status}`)}</strong> ·{' '}
                        {trigger(run.trigger)} ·{' '}
                        {t(run.finished_at ? 'flow.table.finished' : 'flow.table.started')}:{' '}
                        {date(run.finished_at ?? run.started_at)}
                      </li>
                    ))}
                  </ul>
                ) : (
                  <p className={lists.historyLine}>{t('reads.noRunHistory')}</p>
                )}
              </div>
              <Pager
                coverage={t('reads.runHistoryCoverage', {
                  page: Math.floor(runPage.offset / runPage.limit) + 1,
                  pages: runPages,
                  total: runPage.total,
                })}
                previous={{
                  disabled: runPage.offset <= 0 || runs.isFetching,
                  onClick: () => sources.previousRoutineRuns(item.id),
                }}
                next={{
                  disabled: !runPage.has_more || runs.isFetching,
                  onClick: () => sources.nextRoutineRuns(item.id),
                }}
              />
            </>
          )}
        </>
      ) : null}
    </section>
  )
}

export function WorkActivity({ sources }: { sources: Sources }) {
  const t = useTranslations('work')
  const fmt = useFormatter()
  const query = sources.activity
  const date = (value: string | null) =>
    value && !Number.isNaN(Date.parse(value))
      ? fmt.dateTime(new Date(value), { dateStyle: 'medium', timeStyle: 'short' })
      : null
  if (!sources.scopeReady) return <ScopeState sources={sources} t={t} />
  return (
    <section aria-labelledby="work-flow-activity">
      <SectionHead
        id="work-flow-activity"
        label={t('reads.activity')}
        count={
          query.data && !query.data.has_more && sources.activityPage === 0
            ? query.data.items.length
            : null
        }
        countReason={t(query.data ? 'reads.countPaged' : 'box.counts.loading')}
        hint={t('reads.activityScope')}
        tone="none"
        spacing="flow"
      />
      {query.isError ? (
        <ReadFailure error={query.error} retry={() => void query.refetch()} />
      ) : !query.data ? (
        <Loading t={t} />
      ) : (
        <>
          {query.data.items.length ? (
            <GridTable
              label={t('reads.activity')}
              columns="minmax(0,1fr) 150px 96px 190px"
              head={[
                { label: t('flow.table.item') },
                { label: t('flow.table.assignee') },
                { label: t('flow.table.status') },
                { label: t('flow.table.source') },
              ]}
            >
              {query.data.items.map((item) => (
                <GridRow key={item.id}>
                  <GridCell tone="title">
                    <span
                      className={lists.rowDot}
                      data-tone={item.status === 'waiting' ? 'warn' : 'on'}
                      aria-hidden="true"
                    />
                    <Link href={item.href} title={item.reason ?? item.what_label}>
                      {item.what_label}
                    </Link>
                  </GridCell>
                  <GridCell label={t('flow.table.assignee')}>{item.who_label}</GridCell>
                  <GridCell label={t('flow.table.status')}>
                    {t(`reads.activeStatuses.${item.status}`)}
                  </GridCell>
                  <GridCell label={t('flow.table.source')}>
                    {t(`reads.sources.${item.source}`)}
                    {date(item.since_at) ? ` · ${date(item.since_at)}` : ''}
                  </GridCell>
                </GridRow>
              ))}
            </GridTable>
          ) : (
            <StateNotice kind="empty" message={t('reads.noActivity')} />
          )}
          <Pager
            coverage={`${t('reads.cursorCoverage', {
              page: sources.activityPage + 1,
              count: query.data.items.length,
            })} ${t(query.data.has_more ? 'reads.moreAvailable' : 'reads.lastPage')}`}
            previous={{
              disabled: !sources.activityPage || query.isFetching,
              onClick: sources.previousActivity,
            }}
            next={{
              disabled: !query.data.has_more || query.isFetching,
              onClick: sources.nextActivity,
            }}
            trailing={
              <Button variant="ghost" appearance="link" tone="accent" flush size="3xs" asChild>
                <Link href="/operations/processes">{t('reads.openProcesses')}</Link>
              </Button>
            }
          />
        </>
      )}
    </section>
  )
}

function describeRoutineCadence(
  cadence: RoutineCadenceValue,
  t: WorkT,
  weekday: (day: number) => string
) {
  if (cadence.kind !== 'hourly' && !cadence.time) return t('routine.noCadence')
  return t(`routine.cadence.${cadence.kind}`, {
    time: cadence.time ?? '',
    day: cadence.day ?? 1,
    days: (cadence.weekdays ?? []).map(weekday).join(', '),
  })
}

/** Relative labels use the routine's own civil day, including across clock changes. */
function routineRunLabel(value: string, zone: string, now = new Date()) {
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return null
  const civil = (day: Date) =>
    new Intl.DateTimeFormat('en-CA', {
      timeZone: zone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).format(day)
  const time = new Intl.DateTimeFormat('de-AT', {
    timeZone: zone,
    hour: '2-digit',
    minute: '2-digit',
  }).format(date)
  const todayParts = new Intl.DateTimeFormat('en-CA', {
    timeZone: zone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(now)
  const part = (type: string) => Number(todayParts.find((value) => value.type === type)?.value)
  const tomorrowCivil = new Date(Date.UTC(part('year'), part('month') - 1, part('day') + 1))
    .toISOString()
    .slice(0, 10)
  const isoCivil = (day: Date) => {
    const p = new Intl.DateTimeFormat('en-CA', {
      timeZone: zone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).formatToParts(day)
    return ['year', 'month', 'day']
      .map((type) => p.find((value) => value.type === type)?.value)
      .join('-')
  }
  if (civil(date) === civil(now)) return `heute ${time}`
  if (isoCivil(date) === tomorrowCivil) return `morgen ${time}`
  const weekday = new Intl.DateTimeFormat('de-AT', { timeZone: zone, weekday: 'short' })
    .format(date)
    .replace('.', '')
  if (date.getTime() - now.getTime() < 7 * 24 * 60 * 60_000) return `${weekday} ${time}`
  const day = new Intl.DateTimeFormat('de-AT', {
    timeZone: zone,
    day: 'numeric',
    month: 'numeric',
  }).format(date)
  return `${weekday} ${day} ${time}`
}

function storedRoutinePreparation(item?: Automation): RoutinePreparation {
  if (item?.preparation) return item.preparation
  const minutes = item?.trigger?.prepare_before_minutes
  return minutes == null ? { kind: 'off' } : { kind: 'minutes', minutes }
}

export function RoutineDetails({ item, sources }: { item: Automation; sources: Sources }) {
  const t = useTranslations('work')
  const fmt = useFormatter()
  const { toast } = useToast()
  const { refreshNotifications } = useNotifications()
  const { scope } = useWorkReadScope()
  const canEdit = scope !== null && item.created_by === scope.userId
  const preparation = storedRoutinePreparation(item)
  const [editing, setEditing] = useState(false)
  const deleted = item.is_deleted ?? false
  const deletionRequest = item.routine_delete_request
  const [pending, setPending] = useState(false)
  const [error, setError] = useState(false)
  const refresh = async () => {
    await Promise.all([sources.routines.refetch(), sources.schedules[item.id]?.refetch()])
  }
  const decideDeletion = async (id: string, decision: 'accept' | 'reject') => {
    setPending(true)
    setError(false)
    try {
      await decideRoutineDeletion(item.id, id, decision)
      await Promise.all([refresh(), refreshNotifications()])
      toast({ title: t(decision === 'accept' ? 'routine.deleteRequest.accepted' : 'routine.deleteRequest.rejected'),
        variant: 'confirmation',
      })
    } catch {
      toast({ title: t('routine.deleteRequest.failed'), variant: 'destructive' })
      await refresh()
    } finally {
      setPending(false)
    }
  }
  return (
    <div className={lists.history}>
      {deletionRequest ? (
        <>
          <dl data-work-el="routine-delete-request">
            <dt>{t('routine.deleteRequest.status')}</dt>
            <dd>{deletionRequest.reason}</dd>
          </dl>
          <div className={lists.buttonRow}>
            <Button type="button" size="sm" variant="danger" disabled={pending}
              onClick={() => void decideDeletion(deletionRequest.id, 'accept')}>
              {t('routine.deleteRequest.accept')}
            </Button>
            <Button type="button" size="sm" variant="secondary" disabled={pending}
              onClick={() => void decideDeletion(deletionRequest.id, 'reject')}>
              {t('routine.deleteRequest.reject')}
            </Button>
          </div>
        </>
      ) : null}
      <dl>
        <dt>{t('routine.nextRuns')}</dt>
        <dd>
          {!deletionRequest && item.next_runs?.length
            ? item.next_runs
                .map((value) =>
                  fmt.dateTime(new Date(value), {
                    timeZone: item.trigger?.schedule_timezone ?? 'Europe/Vienna',
                    weekday: 'short',
                    day: 'numeric',
                    month: 'numeric',
                    hour: '2-digit',
                    minute: '2-digit',
                  })
                )
                .join(' · ')
            : t('routine.noNextRun')}
        </dd>
        <dt>{t('routine.holder')}</dt>
        <dd>{item.holder_name ?? 'SARA'}</dd>
        <dt>{t('routine.signoff')}</dt>
        <dd>
          {item.signoff_user_id && item.signoff_user_id === scope?.userId
            ? t('routine.youSignOff')
            : item.signoff_name ?? '–'}
        </dd>
        <dt>{t('routine.prepare')}</dt>
        <dd>
          {preparation.kind === 'off'
            ? t('routine.prepareOff')
            : preparation.kind === 'previous_evening'
              ? t('routine.preparePreviousEvening', { time: preparation.time })
              : t('routine.prepareMinutesBefore', { count: preparation.minutes })}
        </dd>
        <dt>{t('routine.overlap')}</dt>
        <dd>{t(`routine.overlaps.${item.trigger?.overlap_policy ?? 'zusammengeführt'}`)}</dd>
        <dt>{t('routine.misfire')}</dt>
        <dd>{t(`routine.misfires.${item.trigger?.misfire_policy ?? 'auto'}`)}</dd>
      </dl>
      {item.cycle_note ? <p role="status">{item.cycle_note}</p> : null}
      {item.preparation_summary && item.preparation_finished_at ? (
        <p>
          {t('routine.preparedAt', {
            date: fmt.dateTime(new Date(item.preparation_finished_at), {
              timeZone: item.trigger?.schedule_timezone ?? 'Europe/Vienna',
              dateStyle: 'medium',
              timeStyle: 'short',
            }),
            summary: item.preparation_summary,
          })}
        </p>
      ) : null}
      {item.can_disable && !canEdit && item.is_enabled && !deleted ? (
        <Button
          size="sm"
          variant="secondary"
          loading={pending}
          onClick={async () => {
            setPending(true)
            setError(false)
            try {
              await disableAutomation(item.id)
              await refresh()
            } catch {
              setError(true)
            } finally {
              setPending(false)
            }
          }}
        >
          {t('routine.disable')}
        </Button>
      ) : null}
      {item.trigger?.cadence ? (
        <>
          <label className={lists.checkRow}>
            <Checkbox
              flush
              checked={item.report_failures ?? true}
              disabled={pending || deleted || !canEdit}
              onCheckedChange={async (checked) => {
                setPending(true)
                setError(false)
                try {
                  await updateRoutine(item.id, { report_failures: checked === true })
                  await refresh()
                } catch {
                  setError(true)
                } finally {
                  setPending(false)
                }
              }}
            />
            {t('routine.reportFailures')}
          </label>
          <div className={lists.buttonRow}>
            <Button
              size="sm"
              variant="secondary"
              disabled={deleted || !canEdit}
              onClick={() => setEditing(true)}
            >
              {t('routine.edit')}
            </Button>
            <Button
              size="sm"
              variant="secondary"
              loading={pending}
              disabled={deleted || !canEdit}
              onClick={async () => {
                setPending(true)
                setError(false)
                try {
                  await runAutomationNow(item.id)
                  await refresh()
                } catch {
                  setError(true)
                } finally {
                  setPending(false)
                }
              }}
            >
              {t('routine.runNow')}
            </Button>
          </div>
          {!deletionRequest ? (
            <Button
              size="sm"
              variant="secondary"
              disabled={pending || !canEdit}
              onClick={async () => {
                setPending(true)
                setError(false)
                try {
                  await updateRoutine(item.id, { is_deleted: !deleted })
                  await refresh()
                } catch {
                  setError(true)
                } finally {
                  setPending(false)
                }
              }}
            >
              {t(deleted ? 'routine.undoDelete' : 'routine.delete')}
            </Button>
          ) : null}
          {deleted ? <p role="status">{t('routine.deleted')}</p> : null}
          {editing ? (
            <RoutineEditor item={item} onClose={() => setEditing(false)} onSaved={refresh} />
          ) : null}
        </>
      ) : null}
      {error ? (
        <Alert
          density="compact"
          tone="danger"
          icon="status.error"
          description={t('routine.saveFailed')}
        />
      ) : null}
    </div>
  )
}

function RoutineEditor({
  item,
  onClose,
  onSaved,
}: {
  item?: Automation
  onClose: () => void
  onSaved: () => Promise<unknown>
}) {
  const t = useTranslations('work')
  const fmt = useFormatter()
  const saraLockId = useId()
  const [initial] = useState(() => ({
    name: item?.name ?? '',
    text: item?.description ?? '',
    cadence: {
      ...(item?.trigger?.cadence ?? { kind: 'daily' }),
      time: item?.trigger?.cadence?.time ?? '08:00',
    },
    holder_agent_id: item?.holder_agent_id ?? null,
    preparation: storedRoutinePreparation(item),
    report_failures: item?.report_failures ?? true,
    overlap_policy: item?.trigger?.overlap_policy ?? 'zusammengeführt',
    misfire_policy: item?.trigger?.misfire_policy ?? 'auto',
    is_enabled: item?.is_enabled ?? true,
    routine_sara_locked: item?.routine_sara_locked ?? false,
  } satisfies RoutineInput))
  const [name, setName] = useState(initial.name)
  const [text, setText] = useState(initial.text)
  const [cadence, setCadence] = useState<RoutineCadenceValue>(initial.cadence)
  const [holder, setHolder] = useState(initial.holder_agent_id ?? '')
  const initialPreparation = initial.preparation
  const [prepare, setPrepare] = useState(initialPreparation.kind !== 'off')
  const [preparationMode, setPreparationMode] = useState<'previous_evening' | 'minutes'>(
    initialPreparation.kind === 'minutes' ? 'minutes' : 'previous_evening'
  )
  const [preparationTime, setPreparationTime] = useState(
    initialPreparation.kind === 'previous_evening' ? initialPreparation.time : '18:00'
  )
  const [minutes, setMinutes] = useState(
    initialPreparation.kind === 'minutes' ? initialPreparation.minutes : 5
  )
  const [report, setReport] = useState(initial.report_failures)
  const [overlap, setOverlap] = useState<NonNullable<RoutineInput['overlap_policy']>>(
    initial.overlap_policy
  )
  const [misfire, setMisfire] = useState<NonNullable<RoutineInput['misfire_policy']>>(
    initial.misfire_policy
  )
  const [enabled, setEnabled] = useState(initial.is_enabled)
  const [saraLocked, setSaraLocked] = useState(initial.routine_sara_locked)
  const [pending, setPending] = useState(false)
  const [error, setError] = useState(false)
  const { scope } = useWorkReadScope()
  const agents = useQuery({
    queryKey: ['work-routine-holders', scope?.tenantId, scope?.userId],
    queryFn: getAutomationAgents,
    enabled: scope !== null,
  })
  return (
    <Sheet open onOpenChange={(open) => !open && onClose()}>
      <SheetContent
        title={t(item ? 'routine.edit' : 'routine.add')}
        closeLabel={t('routine.cancel')}
        side="right"
        size="sm"
      >
        <form
          className={lists.form}
          onSubmit={async (event) => {
            event.preventDefault()
            setPending(true)
            setError(false)
            try {
              const input = {
                name,
                text,
                cadence,
                holder_agent_id: holder || null,
                preparation: !prepare
                  ? { kind: 'off' }
                  : preparationMode === 'previous_evening'
                    ? { kind: 'previous_evening', time: preparationTime }
                    : { kind: 'minutes', minutes },
                report_failures: report,
                overlap_policy: overlap,
                misfire_policy: misfire,
                is_enabled: enabled,
                routine_sara_locked: saraLocked,
              } satisfies RoutineInput
              if (item) {
                const changes = Object.entries(input).filter(([field, value]) =>
                  JSON.stringify(value) !== JSON.stringify(initial[field as keyof typeof initial])
                )
                if (changes.length) await updateRoutine(item.id, Object.fromEntries(changes))
              } else {
                await createRoutine(input)
              }
              await onSaved()
              onClose()
            } catch {
              setError(true)
            } finally {
              setPending(false)
            }
          }}
        >
          <Field label={t('routine.name')}>
            <Input value={name} required onChange={(event) => setName(event.target.value)} />
          </Field>
          <Field label={t('routine.text')}>
            <Textarea value={text} required onChange={(event) => setText(event.target.value)} />
          </Field>
          <div className={lists.field}>
            <span className={lists.fieldLabel} aria-hidden="true">
              {t('routine.rhythm')}
            </span>
            <Select value={cadence.kind} onValueChange={(value) => 
                setCadence({
                  ...cadence,
                  kind: value as RoutineCadenceValue['kind'],
                  time: cadence.time ?? '08:00',
                  weekdays: cadence.weekdays ?? [1],
                  day: cadence.day ?? 1,
                })
              }>
              <SelectTrigger fill aria-label={t('routine.rhythm')}>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {(
                  ['daily', 'weekly', 'monthly_day', 'monthly_first_workday', 'hourly'] as const
                ).map((kind) => (
                  <SelectItem key={kind} value={kind}>
                    {t(`routine.${kind}`)}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          {cadence.kind !== 'hourly' ? (
            <Field label={t('routine.time')}>
              <Input
                type="time"
                required
                value={cadence.time ?? '08:00'}
                onChange={(event) => setCadence({ ...cadence, time: event.target.value })}
              />
            </Field>
          ) : null}
          {cadence.kind === 'weekly' ? (
            <fieldset className={lists.weekdays}>
              <legend className={lists.fieldLabel}>{t('routine.weekdays')}</legend>
              {[1, 2, 3, 4, 5, 6, 0].map((day) => (
                <label key={day} className={lists.checkRow}>
                  <Checkbox
                    flush
                    checked={cadence.weekdays?.includes(day) ?? false}
                    onCheckedChange={(checked) =>
                      setCadence({
                        ...cadence,
                        weekdays:
                          checked === true
                            ? [...(cadence.weekdays ?? []), day]
                            : cadence.weekdays?.filter((value) => value !== day),
                      })
                    }
                  />
                  {fmt.dateTime(new Date(Date.UTC(2023, 0, 1 + day)), {
                    weekday: 'short',
                    timeZone: 'UTC',
                  })}
                </label>
              ))}
            </fieldset>
          ) : null}
          {cadence.kind === 'monthly_day' ? (
            <Field label={t('routine.day')}>
              <Input
                type="number"
                min={1}
                max={31}
                required
                value={cadence.day ?? 1}
                onChange={(event) => setCadence({ ...cadence, day: Number(event.target.value) })}
              />
            </Field>
          ) : null}
          <div className={lists.field}>
            <span className={lists.fieldLabel} aria-hidden="true">
              {t('routine.holder')}
            </span>
            <Select value={holder || SARA_HOLDER} onValueChange={(value) => setHolder(value === SARA_HOLDER ? '' : value)}>
              <SelectTrigger fill aria-label={t('routine.holder')}>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value={SARA_HOLDER}>SARA</SelectItem>
                {agents.data
                  ?.filter((agent) => agent.status === 'active')
                  .map((agent) => (
                    <SelectItem key={agent.id} value={agent.id}>
                      {agent.name}
                    </SelectItem>
                  ))}
              </SelectContent>
            </Select>
          </div>
          {agents.isError ? (
            <StateNotice
              kind="error"
              message={t('routine.agentsFailed')}
              action={{ label: t('routine.retry'), onAction: () => void agents.refetch() }}
            />
          ) : null}
          <p className={lists.fieldNote}>
            {item?.signoff_user_id && item.signoff_user_id !== scope?.userId
              ? item.signoff_name
              : t('routine.youSignOff')}
          </p>
          <label className={lists.checkRow}>
            <Checkbox
              flush
              checked={prepare}
              onCheckedChange={(checked) => setPrepare(checked === true)}
            />
            {t('routine.prepareOn')}
          </label>
          {prepare ? (
            <>
              <div className={lists.field}>
                <span className={lists.fieldLabel} aria-hidden="true">
                  {t('routine.prepareMode')}
                </span>
                <Select value={preparationMode} onValueChange={(value) => setPreparationMode(value as typeof preparationMode)}>
                  <SelectTrigger fill aria-label={t('routine.prepareMode')}>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="previous_evening">
                      {t('routine.prepareEveningMode')}
                    </SelectItem>
                    <SelectItem value="minutes">{t('routine.prepareMinutesMode')}</SelectItem>
                  </SelectContent>
                </Select>
              </div>
              {preparationMode === 'previous_evening' ? (
                <Field label={t('routine.prepareEveningTime')}>
                  <Input
                    type="time"
                    required
                    value={preparationTime}
                    onChange={(event) => setPreparationTime(event.target.value)}
                  />
                </Field>
              ) : (
                <Field label={t('routine.prepareMinutes')}>
                  <Input
                    type="number"
                    min={0}
                    required
                    value={minutes}
                    onChange={(event) => setMinutes(Number(event.target.value))}
                  />
                </Field>
              )}
            </>
          ) : null}
          <div className={lists.field}>
            <span className={lists.fieldLabel} aria-hidden="true">
              {t('routine.overlap')}
            </span>
            <Select value={overlap} onValueChange={(value) => setOverlap(value as typeof overlap)}>
              <SelectTrigger fill aria-label={t('routine.overlap')}>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {(['erlaubt', 'zusammengeführt', 'blockiert'] as const).map((value) => (
                  <SelectItem key={value} value={value}>
                    {t(`routine.overlaps.${value}`)}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          <div className={lists.field}>
            <span className={lists.fieldLabel} aria-hidden="true">
              {t('routine.misfire')}
            </span>
            <Select value={misfire} onValueChange={(value) => setMisfire(value as typeof misfire)}>
              <SelectTrigger fill aria-label={t('routine.misfire')}>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {(['auto', 'überspringen', 'nachholen', 'gebündelt'] as const).map((value) => (
                  <SelectItem key={value} value={value}>
                    {t(`routine.misfires.${value}`)}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          <label className={lists.checkRow}>
            <Checkbox
              flush
              checked={report}
              onCheckedChange={(checked) => setReport(checked === true)}
            />
            {t('routine.reportFailures')}
          </label>
          <label className={lists.checkRow}>
            <Checkbox
              flush
              checked={enabled}
              onCheckedChange={(checked) => setEnabled(checked === true)}
            />
            {t('routine.enabled')}
          </label>
          <div className={lists.checkRow}>
            <Switch flush id={saraLockId} checked={saraLocked} onCheckedChange={setSaraLocked} />
            <Label htmlFor={saraLockId}>{t('routine.saraLock')}</Label>
          </div>
          {error ? (
            <Alert
              density="compact"
              tone="danger"
              icon="status.error"
              description={t('routine.saveFailed')}
            />
          ) : null}
          <div className={lists.buttonRow}>
            <Button
              type="submit"
              size="sm"
              loading={pending}
              disabled={cadence.kind === 'weekly' && !cadence.weekdays?.length}
            >
              {t('routine.save')}
            </Button>
            <Button type="button" variant="secondary" size="sm" onClick={onClose}>
              {t('routine.cancel')}
            </Button>
          </div>
        </form>
      </SheetContent>
    </Sheet>
  )
}

export function WorkRoutines({
  sources,
  onPeek,
}: {
  sources: Sources
  onPeek?: (item: AutomationListItem, trigger: HTMLElement) => void
}) {
  const t = useTranslations('work')
  const { scope } = useWorkReadScope()
  const fmt = useFormatter()
  const mailRoutine = useQuery({
    queryKey: ['work', 'tenant', scope?.tenantId, 'user', scope?.userId, 'mail-routine'],
    queryFn: () => mailRoutineSettingsApi.get(),
    enabled: sources.scopeReady && scope !== null,
    staleTime: 0,
  })
  const query = sources.routines
  const [creating, setCreating] = useState(false)
  const [testsOpen, setTestsOpen] = useState(false)
  const [testPage, setTestPage] = useState(1)
  const storageKey = `work:routines:test-data:${scope?.tenantId}:${scope?.userId}`
  useEffect(() => {
    try {
      setTestsOpen(window.localStorage.getItem(storageKey) === 'true')
    } catch {
      setTestsOpen(false)
    }
  }, [storageKey])
  const isTest = (item: AutomationListItem) =>
    item.origin === 'acceptance' || item.origin === 'lane_test'
  const regular = sources.scheduled.filter((item) => !isTest(item))
  const tests = sources.scheduled.filter(isTest)
  const pages = Math.max(1, Math.ceil(regular.length / WORK_READ_PAGE_SIZE))
  const page = Math.min(sources.routinePage, pages)
  const items = regular.slice((page - 1) * WORK_READ_PAGE_SIZE, page * WORK_READ_PAGE_SIZE)
  const testPages = Math.max(1, Math.ceil(tests.length / WORK_READ_PAGE_SIZE))
  const currentTestPage = Math.min(testPage, testPages)
  const visibleTests = tests.slice(
    (currentTestPage - 1) * WORK_READ_PAGE_SIZE,
    currentTestPage * WORK_READ_PAGE_SIZE
  )
  const renderTable = (rows: AutomationListItem[]) => (
    <GridTable
      label={t('flow.sections.routines')}
      columns="minmax(0,1fr) 104px 128px 96px 142px"
      head={[
        { label: t('flow.routineColumns.routine') },
        { label: t('flow.routineColumns.cadence') },
        { label: t('flow.routineColumns.cycle') },
        { label: t('flow.routineColumns.nextRun') },
        { label: t('flow.routineColumns.onTime'), title: t('reads.scheduledSuccessesDescription') },
      ]}
    >
      {rows.map((item) => (
        <GridRow key={item.id}>
          <GridCell tone="title">
            <span
              className={lists.rowDot}
              data-tone={item.is_enabled ? 'on' : undefined}
              role="img"
              aria-label={t(item.is_enabled ? 'reads.enabled' : 'reads.disabled')}
            />
            {onPeek ? (
              <Button
                variant="ghost"
                appearance="title"
                data-flow-peek-trigger="true"
                title={item.description ?? item.name}
                onClick={(event) => onPeek(item, event.currentTarget)}
              >
                {item.name}
              </Button>
            ) : (
              <Link href={`/work?routine=${encodeURIComponent(item.id)}`}>{item.name}</Link>
            )}
            {item.routine_delete_request ? (
              <Badge size="xs" tone="warning" icon={false}>{t('routine.deleteRequest.marked')}</Badge>
            ) : null}
          </GridCell>
          <GridCell label={t('flow.routineColumns.cadence')}>
            <RoutineCadence item={item} sources={sources} />
          </GridCell>
          <GridCell label={t('flow.routineColumns.cycle')}>
            <span
              className={lists.cycle}
              data-cycle={item.cycle_status || undefined}
            >
              <span
                className={lists.cycleTrack}
                aria-hidden="true"
              />
              {item.cycle_status ? (
                t(`routine.cycle.${item.cycle_status}`)
              ) : (
                <Unknown reason={t('reads.nextRunUnavailable')} />
              )}
            </span>
          </GridCell>
          <GridCell label={t('flow.routineColumns.nextRun')}>
            {!item.routine_delete_request && item.trigger?.next_run_at
              ? (routineRunLabel(
                  item.trigger.next_run_at,
                  item.trigger.schedule_timezone ?? 'Europe/Vienna'
                ) ?? t('routine.noNextRun'))
              : t('routine.noNextRun')}
          </GridCell>
          <GridCell label={t('flow.routineColumns.onTime')}>
            {(item.recent_failed_cycles ?? 0) >= 2 ? (
              <span className={lists.missed}>
                {t('routine.missed', {
                  count: item.recent_failed_cycles!,
                  total: item.recent_cycle_count ?? 4,
                })}
              </span>
            ) : item.consecutive_successful_scheduled_runs == null ? (
              <Unknown reason={t('reads.scheduledSuccessStreakUnavailable')} />
            ) : (
              t('flow.streak', { count: item.consecutive_successful_scheduled_runs })
            )}
          </GridCell>
        </GridRow>
      ))}
    </GridTable>
  )
  if (!sources.scopeReady) return <ScopeState sources={sources} t={t} />
  return (
    <section aria-labelledby="work-flow-routines">
      <SectionHead
        id="work-flow-routines"
        label={t('flow.sections.routines')}
        count={query.data && mailRoutine.data ? regular.length + 1 : null}
        countReason={t('box.counts.loading')}
        hint={t('flow.hints.routines')}
        tone="none"
        spacing="flow"
        tools={
          <>
            <Button size="sm" variant="secondary" onClick={() => setCreating(true)}>
              {t('routine.add')}
            </Button>
            <Popover>
              <PopoverTrigger asChild>
                <Button
                  variant="ghost"
                  size="3xs"
                  iconOnly
                  icon="status.info"
                  aria-label={t('flow.routinesInfoTitle')}
                  title={t('flow.routinesInfoTitle')}
                />
              </PopoverTrigger>
              <PopoverContent align="end" sideOffset={6} width="2xl">
                <div className={ui.popoverBody}>
                <h3 className={ui.popoverTitle}>{t('flow.routinesInfoTitle')}</h3>
                <p className={ui.popoverText}>{t('flow.routinesInfo.cycle')}</p>
                <p className={ui.popoverText}>{t('flow.routinesInfo.streak')}</p>
                </div>
              </PopoverContent>
            </Popover>
          </>
        }
      />
      {mailRoutine.isError ? (
        <ReadFailure error={mailRoutine.error} retry={() => void mailRoutine.refetch()} />
      ) : mailRoutine.data ? (
        <GridTable
          label={t('reads.mailRoutine')}
          columns="minmax(0,1fr) 160px 200px"
          head={[
            { label: t('flow.routineColumns.routine') },
            { label: t('reads.mailRoutineTrigger') },
            { label: t('reads.mailRoutineSaved') },
          ]}
        >
          <GridRow>
            <GridCell tone="title">
              <span
                className={lists.rowDot}
                data-tone={mailRoutine.data.settings.enabled ? 'on' : undefined}
                role="img"
                aria-label={t(
                  mailRoutine.data.settings.enabled ? 'reads.enabled' : 'reads.disabled'
                )}
              />
              <Link href={MAIL_ROUTINE_EDITOR_LOCATION}>{t('reads.mailRoutine')}</Link>
            </GridCell>
            <GridCell>{t('reads.mailRoutineOnArrival')}</GridCell>
            <GridCell>
              {mailRoutine.data.settings.updated_at
                ? fmt.dateTime(new Date(mailRoutine.data.settings.updated_at), {
                    dateStyle: 'medium',
                    timeStyle: 'short',
                  })
                : t('reads.mailRoutineNotConfigured')}
            </GridCell>
          </GridRow>
        </GridTable>
      ) : (
        <Loading t={t} />
      )}
      {query.isError ? (
        <ReadFailure error={query.error} retry={() => void query.refetch()} />
      ) : !query.data ? (
        <Loading t={t} />
      ) : (
        <>
          {items.length ? (
            renderTable(items)
          ) : (
            <StateNotice kind="empty" message={t('reads.noScheduledRoutines')} />
          )}
          {tests.length ? (
            <TestDataFold
              label={t('routine.testData', { count: tests.length })}
              marker="routine-test-data"
              open={testsOpen}
              onOpenChange={(open) => {
                setTestsOpen(open)
                try {
                  window.localStorage.setItem(storageKey, String(open))
                } catch {
                  /* Keep the current state if browser storage is unavailable. */
                }
              }}
            >
              {renderTable(visibleTests)}
              <Pager
                coverage={t('reads.listCoverage', {
                  page: currentTestPage,
                  pages: testPages,
                  total: tests.length,
                })}
                previous={{
                  disabled: currentTestPage <= 1,
                  onClick: () => setTestPage(currentTestPage - 1),
                }}
                next={{
                  disabled: currentTestPage >= testPages,
                  onClick: () => setTestPage(currentTestPage + 1),
                }}
              />
            </TestDataFold>
          ) : null}
          <Pager
            coverage={t('reads.listCoverage', { page, pages, total: regular.length })}
            previous={{ disabled: page <= 1, onClick: () => sources.setRoutinePage(page - 1) }}
            next={{ disabled: page >= pages, onClick: () => sources.setRoutinePage(page + 1) }}
            trailing={
              <Button variant="ghost" appearance="link" tone="accent" flush size="3xs" asChild>
                <Link href="/automations">{t('reads.openAutomations')}</Link>
              </Button>
            }
          />
        </>
      )}
      {creating ? (
        <RoutineEditor
          onClose={() => setCreating(false)}
          onSaved={() => sources.routines.refetch()}
        />
      ) : null}
    </section>
  )
}

type CadenceT = (key: string, values?: Record<string, string | number>) => string

/**
 * A stored cron expression in plain words for the common shapes; anything else is shown as the
 * stored expression. It describes the schedule, never a predicted next run.
 */
export function describeCron(cron: string, t: CadenceT, weekday: (day: number) => string): string {
  if (cron.trim() === '@hourly') return t('routine.hourly')
  const parts = cron.trim().split(/\s+/)
  if (parts.length !== 5) return cron
  const [minute, hour, dayOfMonth, month, dayOfWeek] = parts
  const isNumber = (value: string) => /^\d+$/.test(value)
  const time =
    isNumber(minute) && isNumber(hour)
      ? `${hour.padStart(2, '0')}:${minute.padStart(2, '0')}`
      : null
  if (month !== '*') return cron
  const everyMinutes = /^\*\/(\d+)$/.exec(minute)
  if (everyMinutes && hour === '*' && dayOfMonth === '*' && dayOfWeek === '*') {
    return t('flow.cadence.everyMinutes', { count: Number(everyMinutes[1]) })
  }
  const everyHours = /^\*\/(\d+)$/.exec(hour)
  if (isNumber(minute) && everyHours && dayOfMonth === '*' && dayOfWeek === '*') {
    return t('flow.cadence.everyHours', { count: Number(everyHours[1]) })
  }
  if (isNumber(minute) && hour === '*' && dayOfMonth === '*' && dayOfWeek === '*') {
    return t('flow.cadence.hourly', { minute: minute.padStart(2, '0') })
  }
  if (!time) return cron
  if (dayOfMonth === '*' && dayOfWeek === '*') return t('flow.cadence.daily', { time })
  if (dayOfMonth === '*' && dayOfWeek === '1-5') return t('flow.cadence.weekdays', { time })
  if (dayOfMonth === '*' && /^[0-7](,[0-7])*$/.test(dayOfWeek)) {
    const days = dayOfWeek
      .split(',')
      .map((day) => weekday(Number(day) % 7))
      .join(', ')
    return t('flow.cadence.weekly', { days, time })
  }
  if (isNumber(dayOfMonth) && dayOfWeek === '*') {
    return t('flow.cadence.monthly', { day: Number(dayOfMonth), time })
  }
  return cron
}

/** The stored cadence of a routine. The list carries it; the detail read is the fallback. */
function RoutineCadence({
  item,
  sources,
  stored,
}: {
  item: AutomationListItem
  sources: Sources
  /** The stored trigger from the routine's detail read, when the list does not carry the cron. */
  stored?: {
    cadence?: RoutineCadenceValue | null
    schedule_cron?: string | null
    schedule_timezone?: string | null
  } | null
}) {
  const t = useTranslations('work')
  const fmt = useFormatter()
  const listTrigger = item.trigger as
    | {
        cadence?: RoutineCadenceValue | null
        schedule_cron?: string | null
        schedule_timezone?: string | null
      }
    | null
    | undefined
  const detail = sources.schedules[item.id]?.data?.trigger
  const cron = listTrigger?.schedule_cron ?? stored?.schedule_cron ?? detail?.schedule_cron ?? null
  const cadence = listTrigger?.cadence ?? stored?.cadence ?? detail?.cadence
  if (!cron && !cadence) return <Unknown reason={t('flow.cadenceUnavailable')} />
  // 2023-01-01 was a Sunday: day n of that week is weekday n.
  const weekday = (day: number) =>
    fmt.dateTime(new Date(Date.UTC(2023, 0, 1 + day)), { weekday: 'short', timeZone: 'UTC' })
  const words = cadence
    ? describeRoutineCadence(cadence, t, weekday)
    : describeCron(cron!, t as unknown as CadenceT, weekday)
  const readable = words === cron ? t('routine.noCadence') : words
  return (
    <span title={readable} className={lists.cadence} data-work-el="routine-cadence">
      <span className={lists.cadenceWords}>{readable}</span>
    </span>
  )
}

function FlowCard({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div role="table" aria-label={label} className={`${ui.card} ${lists.flowTable}`}>
      <FlowHead />
      {children}
    </div>
  )
}

export function WorkFlowProjects({
  sources,
  onPeek,
}: {
  sources: Sources
  onPeek: (project: Initiative, trigger: HTMLElement) => void
}) {
  const t = useTranslations('work')
  const shortDate = useShortDate()
  const query = sources.projects
  if (!sources.scopeReady) return <ScopeState sources={sources} t={t} />
  return (
    <section aria-labelledby="work-flow-initiatives">
      <SectionHead
        id="work-flow-initiatives"
        label={t('flow.sections.initiatives')}
        count={
          query.data && !query.data.has_more && sources.projectPage === 0
            ? query.data.items.length
            : null
        }
        countReason={t(query.data ? 'reads.countPaged' : 'box.counts.loading')}
        hint={t('flow.hints.initiatives')}
        tone="none"
        spacing="flow"
      />
      {query.isError ? (
        <ReadFailure error={query.error} retry={() => void query.refetch()} />
      ) : !query.data ? (
        <Loading t={t} />
      ) : (
        <>
          {query.data.items.length ? (
            <FlowCard label={t('flow.sections.initiatives')}>
              {query.data.items.map((project) => {
                const target = shortDate(
                  project.target_date,
                  dateOnlyZone(project.target_date, undefined)
                )
                return (
                  <FlowRow
                    key={project.id}
                    company={undefined}
                    title={project.name}
                    onOpen={(trigger) => onPeek(project, trigger)}
                    kind={t('flow.taskRelations.initiative')}
                    sub={
                      <StatusSub status={t(`reads.initiativeStatuses.${project.status}`)} t={t} />
                    }
                    createdAt={project.created_at}
                    person={{ kind: 'unknown', reason: t('flow.holderUnavailable') }}
                    next={<Unknown reason={t('flow.nextUnavailable')} />}
                    nextDetail={
                      target ? t('flow.targetOn', { date: target }) : t('flow.table.noDueDate')
                    }
                  />
                )
              })}
            </FlowCard>
          ) : (
            <StateNotice kind="empty" message={t('reads.noInitiatives')} />
          )}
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
        </>
      )}
    </section>
  )
}

export function WorkRealProjectsList({
  sources,
  onPeek,
  bare = false,
}: {
  sources: Sources
  onPeek: (project: WorkProject, trigger: HTMLElement) => void
  /** Without its own section header, for use inside another section. */
  bare?: boolean
}) {
  const t = useTranslations('work')
  const shortDate = useShortDate()
  const query = sources.realProjects

  if (!sources.scopeReady) return <ScopeState sources={sources} t={t} />

  return (
    <section aria-label={t('flow.sections.projects')}>
      {bare ? null : (
        <SectionHead
          id="work-flow-projects"
          label={t('flow.sections.projects')}
          count={query.data ? query.data.page_info.total : null}
          countReason={t('box.counts.loading')}
          hint={t('flow.hints.projects')}
          tone="none"
          spacing="flow"
        />
      )}
      {query.isError ? (
        <ReadFailure error={query.error} retry={() => void query.refetch()} />
      ) : !query.data ? (
        <Loading t={t} />
      ) : (
        <>
          {query.data.items.length ? (
            <FlowCard label={t('flow.sections.projects')}>
              {query.data.items.map((project) => {
                const updated = shortDate(project.updated_at, 'UTC')
                return (
                  <FlowRow
                    key={project.id}
                    company={project.company ? { label: project.company.label } : null}
                    title={project.name}
                    onOpen={(trigger) => onPeek(project, trigger)}
                    kind={t('flow.taskRelations.project')}
                    sub={
                      <StatusSub
                        status={t(`reads.persistedProjectStatuses.${project.status}`)}
                        t={t}
                      />
                    }
                    createdAt={project.created_at}
                    person={{ kind: 'unknown', reason: t('flow.holderUnavailable') }}
                    next={<Unknown reason={t('flow.nextUnavailable')} />}
                    nextDetail={
                      updated ? t('flow.updatedOn', { date: updated }) : t('flow.table.noDueDate')
                    }
                  />
                )
              })}
            </FlowCard>
          ) : (
            <StateNotice kind="empty" message={t('reads.noProjects')} />
          )}
          <Pager
            coverage={t('reads.projectListCoverage', {
              page: query.data.page_info.page,
              pages: Math.max(
                1,
                Math.ceil(query.data.page_info.total / query.data.page_info.page_size)
              ),
              total: query.data.page_info.total,
            })}
            previous={{
              disabled: query.data.page_info.page <= 1 || query.isFetching,
              onClick: sources.previousRealProjects,
            }}
            next={{
              disabled: !query.data.page_info.has_next_page || query.isFetching,
              onClick: sources.nextRealProjects,
            }}
          />
        </>
      )}
    </section>
  )
}

export function WorkClosedProjects({
  sources,
  onPeek,
}: {
  sources: Sources
  onPeek?: (project: Initiative, trigger: HTMLElement) => void
}) {
  const t = useTranslations('work')
  const shortDate = useShortDate()
  const query = sources.closedProjects
  if (!sources.scopeReady) return <ScopeState sources={sources} t={t} />
  if (query.isError) return <ReadFailure error={query.error} retry={() => void query.refetch()} />
  if (!query.data) return <Loading t={t} />
  return (
    <>
      {query.data.items.length ? (
        <GridTable
          label={t('flow.closedInitiatives')}
          columns="minmax(0,1fr) 110px 120px 84px"
          head={[
            { label: t('flow.table.item') },
            { label: t('flow.table.status') },
            { label: t('flow.table.updated') },
            { label: t('flow.table.end'), align: 'end' },
          ]}
        >
          {query.data.items.map((project) => (
            <GridRow key={project.id}>
              <GridCell tone="title">
                {onPeek ? (
                  <Button
                    variant="ghost"
                    appearance="title"
                    data-flow-peek-trigger="true"
                    title={project.name}
                    onClick={(event) => onPeek(project, event.currentTarget)}
                  >
                    {project.name}
                  </Button>
                ) : (
                  <Link
                    href={`/hats/${encodeURIComponent(project.hat_id)}/initiatives/${encodeURIComponent(project.id)}`}
                  >
                    {project.name}
                  </Link>
                )}
              </GridCell>
              <GridCell label={t('flow.table.status')}>
                {t(`reads.initiativeStatuses.${project.status}`)}
              </GridCell>
              <GridCell label={t('flow.table.updated')}>
                {shortDate(project.updated_at, 'UTC') ?? (
                  <Unknown reason={t('reads.dateUnavailable')} />
                )}
              </GridCell>
              <GridCell label={t('flow.table.end')} align="end">
                {shortDate(project.end_date, dateOnlyZone(project.end_date, undefined)) ?? (
                  <Unknown reason={t('reads.dateUnavailable')} />
                )}
              </GridCell>
            </GridRow>
          ))}
        </GridTable>
      ) : (
        <StateNotice kind="empty" message={t('reads.noInitiatives')} />
      )}
      <Pager
        coverage={`${t('reads.cursorCoverage', {
          page: sources.closedProjectPage + 1,
          count: query.data.items.length,
        })} ${t(query.data.has_more ? 'reads.moreAvailable' : 'reads.lastPage')}`}
        previous={{
          disabled: !sources.closedProjectPage || query.isFetching,
          onClick: sources.previousClosedProjects,
        }}
        next={{
          disabled: !query.data.has_more || query.isFetching,
          onClick: sources.nextClosedProjects,
        }}
      />
    </>
  )
}

export function WorkClosedAgentRuns({ sources }: { sources: Sources }) {
  const t = useTranslations('work')
  const fmt = useFormatter()
  const query = sources.closedRuns
  const date = (value: string | null) =>
    value && !Number.isNaN(Date.parse(value))
      ? fmt.dateTime(new Date(value), { dateStyle: 'medium', timeStyle: 'short' })
      : null
  if (!sources.scopeReady) return <ScopeState sources={sources} t={t} />
  if (query.isError) return <ReadFailure error={query.error} retry={() => void query.refetch()} />
  if (!query.data) return <Loading t={t} />
  return (
    <>
      {query.data.runs.length ? (
        <GridTable
          label={t('flow.closedAgentRuns')}
          columns="minmax(0,1fr) 130px 110px 150px 150px"
          head={[
            { label: t('flow.table.item') },
            { label: t('flow.table.source') },
            { label: t('flow.table.status') },
            { label: t('flow.table.started') },
            { label: t('flow.table.finished'), align: 'end' },
          ]}
        >
          {query.data.runs.map((run) => (
            <GridRow key={run.id}>
              <GridCell tone="title">
                <span
                  className={lists.rowDot}
                  data-tone={run.status === 'failed' ? 'warn' : undefined}
                  aria-hidden="true"
                />
                {run.source_href ? (
                  <Link href={run.source_href}>{run.source}</Link>
                ) : (
                  <span>{run.source}</span>
                )}
              </GridCell>
              <GridCell label={t('flow.table.source')}>{run.source_entity_type}</GridCell>
              <GridCell label={t('flow.table.status')}>
                {t(`flow.runStatuses.${run.status}`)}
              </GridCell>
              <GridCell label={t('flow.table.started')}>
                {date(run.started_at) ?? <Unknown reason={t('reads.dateUnavailable')} />}
              </GridCell>
              <GridCell label={t('flow.table.finished')} align="end">
                {date(run.finished_at) ?? <Unknown reason={t('reads.dateUnavailable')} />}
              </GridCell>
            </GridRow>
          ))}
        </GridTable>
      ) : (
        <StateNotice kind="empty" message={t('flow.noClosedAgentRuns')} />
      )}
      <Pager
        coverage={`${t('reads.cursorCoverage', {
          page: sources.closedRunPage + 1,
          count: query.data.runs.length,
        })} ${t(query.data.has_more ? 'reads.moreAvailable' : 'reads.lastPage')}`}
        previous={{
          disabled: !sources.closedRunPage || query.isFetching,
          onClick: sources.previousClosedRuns,
        }}
        next={{
          disabled: !query.data.has_more || query.isFetching,
          onClick: sources.nextClosedRuns,
        }}
      />
    </>
  )
}
