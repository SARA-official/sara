'use client'

import { useEffect } from 'react'
import { useQuery } from '@tanstack/react-query'
import { useLocale, useTranslations } from 'next-intl'

import { Avatar, Button } from '@/design-system'
import { DEFAULT_UI_LOCALE, isUiLocale } from '@/i18n/config'
import { formatDisplayTime } from '@/i18n/formats'
import { getAiEmployeeTaskTrace } from '@/lib/api/ai-employees'
import { resolveClientTimezone } from '@/lib/locale-cookie'
import { taskKeys } from '../../model/query-keys'
import { assigneeAvatarSrc } from '../../model/read-model'
import { useAuth } from '@/lib/supabase/auth-context'
import { useTaskExecutionControls } from '../../data/use-task-execution-controls'
import { toTaskDetailFailure } from '../../data/use-task-update'
import type { TaskDetailView } from '../../model/read-model'
import styles from './TaskExecutionControls.module.css'

export function TaskExecutionControls({ task, busy, onRunIdChange, scopeKey }: {
  task: TaskDetailView
  busy: boolean
  onRunIdChange: (runId: string | null) => void
  /** The drawer's run scope, so the trace read shares the cache entry of the run details below. */
  scopeKey: string
}) {
  const t = useTranslations('tasks.detail.execution')
  const root = useTranslations()
  const { user } = useAuth()
  const rawLocale = useLocale()
  const locale = isUiLocale(rawLocale) ? rawLocale : DEFAULT_UI_LOCALE
  const { control, run, startRun, tracking, runId, runState, runFailed, runUnconfirmed, statusUnavailable, requestUncertain, runNotAvailable } =
    useTaskExecutionControls(task.id, user?.id ?? null)
  const agentAssigned = task.assignee.present && task.assignee.kind === 'agent'
  useEffect(() => {
    onRunIdChange(agentAssigned ? runId : null)
    return () => onRunIdChange(null)
  }, [agentAssigned, onRunIdChange, runId])
  /* The newest run's start, for "Working since". The authorised trace is the only source. */
  const trace = useQuery({
    queryKey: taskKeys.runTrace(task.id, scopeKey),
    queryFn: () => getAiEmployeeTaskTrace({ taskId: task.id }),
    enabled: agentAssigned,
    gcTime: 0,
    retry: false,
  })
  if (!agentAssigned) return null
  const startedTimes = (trace.data?.runs ?? [])
    .map((run) => run.started_at)
    .flatMap((at) => (at ? [at] : []))
    .sort()
  const latestStart = startedTimes[startedTimes.length - 1] ?? null

  const active = task.controlState === 'active'
  const suspended = task.controlState === 'paused' || task.controlState === 'stopped'
  const terminal = task.status === 'done' || task.status === 'cancelled'
  const disabled = busy || !user?.id || control.isPending || terminal
  const error = control.error ?? (runNotAvailable ? null : run.error)
  const failure = error ? toTaskDetailFailure(error) : null

  const working = tracking && runState === 'active'
  const stateLabel = suspended
    ? t(task.controlState === 'paused' ? 'statePaused' : 'stateStopped')
    : working
      ? latestStart
        ? t('stateWorkingSince', { time: formatDisplayTime(locale, latestStart, resolveClientTimezone()) })
        : t('stateWorking')
      : t('stateReady')
  const pauseOrResume = () => control.mutate(active ? 'pause' : 'resume')
  const stop = () => control.mutate('stop')

  return (
    <section aria-label={t('title')} className={styles.section}>
      <div className={styles.head}>
        <Avatar
          decorative
          name={task.assignee.present ? task.assignee.label : ''}
          size="sm"
          src={task.assignee.present ? assigneeAvatarSrc(task.assignee) : undefined}
        />
        <div className={styles.headText}>
          <p className={styles.state}>{stateLabel}</p>
          <p className={styles.subtitle}>
            {task.assignee.present ? task.assignee.label : null}
            {task.assigneeRole ? ` · ${task.assigneeRole}` : null}
          </p>
        </div>
        <div className={styles.buttons}>
          <Button
            disabled={disabled || (!active && !suspended)}
            onClick={pauseOrResume}
            size="sm"
            type="button"
            variant="secondary"
          >
            {suspended ? t('resume') : t('pause')}
          </Button>
          <Button
            disabled={disabled || task.controlState === 'stopped' || (!active && !suspended)}
            onClick={stop}
            size="sm"
            type="button"
            variant="secondary"
          >
            {t('stop')}
          </Button>
          <Button
            disabled={disabled || !active || run.isPending || tracking || requestUncertain}
            onClick={startRun}
            size="sm"
            type="button"
            variant="secondary"
          >
            {t('runNow')}
          </Button>
        </div>
      </div>
      {/* NICHT VERDRAHTET: timestamped step lines ("10:02 Read the six award letters") need a
          run-step narrative from Core (one short line per step with its time). Until it exists the
          log part says so; "How it was done" below carries the run details that do exist. */}
      <p className={styles.logMissing}>{t('logMissing')}</p>
      <p className={styles.message} role="status">
        {control.isPending ? t('updating')
          : run.isPending ? t('runPending')
          : suspended ? t(task.controlState === 'paused' ? 'paused' : 'stopped')
          : tracking ? t(runState === 'active' ? 'runRunning' : 'runAccepted')
          : runState === 'completed' && !runFailed && !runUnconfirmed ? t('runFinished') : null}
      </p>
      {runNotAvailable ? <p className={styles.message} role="alert">{t('runNotAvailable')}</p> : null}
      {requestUncertain ? <p className={styles.message} role="alert">{t('runRequestUnconfirmed')}</p> : null}
      {runFailed || runUnconfirmed ? (
        <p className={styles.message} role="alert">{t(runFailed ? 'runFailed' : 'runUnconfirmed')}</p>
      ) : null}
      {statusUnavailable ? <p className={styles.message} role="alert">{t('runStatusUnavailable')}</p> : null}
      {failure ? <p className={styles.message} role="alert">{root(failure.messageKey, failure.params)}</p> : null}
    </section>
  )
}
