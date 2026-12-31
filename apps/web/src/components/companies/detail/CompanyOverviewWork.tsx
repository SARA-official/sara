'use client'

import Link from 'next/link'
import { useLocale, useTranslations } from 'next-intl'
import { PanelCard, StateNotice } from '@/design-system'
import { DEFAULT_UI_LOCALE, isUiLocale } from '@/i18n/config'
import { formatDisplayDate } from '@/i18n/formats'
import type { CompanyWorkspaceTask } from './CompanyWorkViews'
import styles from './detail-panels.module.css'

function taskHref(id: string) {
  return `/tasks?task=${encodeURIComponent(id)}`
}

function TaskRows({ tasks }: { tasks: CompanyWorkspaceTask[] }) {
  const t = useTranslations('crm.companiesWorkspace')
  const rawLocale = useLocale()
  const locale = isUiLocale(rawLocale) ? rawLocale : DEFAULT_UI_LOCALE
  return (
    <div className={styles.rows}>
      {tasks.map((task) => (
        <Link href={taskHref(task.id)} key={task.id} className={styles.linkRow}>
          <span className={styles.copy}>
            <strong className={styles.rowTitle}>{task.title}</strong>
            <span className={styles.rowMeta}>
              {t(`work.statuses.${task.status}`)} · {t(`work.priorities.${task.priority}`)}
            </span>
          </span>
          <time className={styles.rowMeta} dateTime={task.due_date || undefined}>
            {task.due_date ? formatDisplayDate(locale, task.due_date) : '—'}
          </time>
        </Link>
      ))}
    </div>
  )
}

export function CompanyOverviewWork({ tasks }: { tasks: CompanyWorkspaceTask[] }) {
  const t = useTranslations('crm.companiesWorkspace')
  const now = new Date()
  const horizon = new Date(now)
  horizon.setDate(horizon.getDate() + 14)
  const upcoming = tasks
    .filter((task) => {
      if (!task.due_date || task.status === 'done' || task.status === 'cancelled') return false
      const due = new Date(task.due_date)
      return due >= now && due <= horizon
    })
    .sort((left, right) => String(left.due_date).localeCompare(String(right.due_date)))
  const otherWork = tasks.filter((task) => !task.project_id)

  return (
    <div className={styles.overviewWorkGrid}>
      <PanelCard title={t('overview.upcoming')} icon="navigation.calendar" aside={String(upcoming.length)}>
        {upcoming.length ? (
          <TaskRows tasks={upcoming} />
        ) : (
          <StateNotice kind="empty" message={t('overview.noUpcoming')} />
        )}
      </PanelCard>

      <PanelCard title={t('overview.otherWork')} icon="entity.checklist" aside={String(otherWork.length)}>
        {otherWork.length ? (
          <TaskRows tasks={otherWork} />
        ) : (
          <StateNotice kind="empty" message={t('overview.noOtherWork')} />
        )}
      </PanelCard>
    </div>
  )
}
