'use client'

import { useMemo, useState } from 'react'
import Link from 'next/link'
import { LinkOpeningMark } from '@/lib/navigation/record-open'
import { useTranslations } from 'next-intl'
import {
  Badge,
  Field,
  ListRow,
  PanelCard,
  SearchField,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Skeleton,
  StateNotice,
} from '@/design-system'
import styles from './detail/detail-panels.module.css'

export interface CompanyProject {
  id: string
  tenant_id: string
  company_id: string | null
  name: string
  goal: string | null
  description: string | null
  status: string
  priority: string
  created_at: string
  updated_at: string
}

interface CompanyProjectsListProps {
  projects: CompanyProject[]
  onOpenProject?: (project: CompanyProject) => void
  tasks?: Array<{
    project_id: string | null
    status: string
    due_date: string | null
  }>
  tasksState?: 'loading' | 'loaded' | 'error'
}

const PROJECT_STATUSES = new Set([
  'planning',
  'active',
  'paused',
  'on_hold',
  'completed',
  'cancelled',
])
const PROJECT_PRIORITIES = new Set(['low', 'medium', 'high', 'urgent', 'critical'])

function readableValue(value: string): string {
  return value
    .split('_')
    .join(' ')
    .split('-')
    .join(' ')
    .replace(/^./, (letter) => letter.toUpperCase())
}

export function CompanyProjectsList({
  projects,
  onOpenProject,
  tasks = [],
  tasksState = 'loaded',
}: CompanyProjectsListProps) {
  const t = useTranslations('crm.companiesWorkspace')
  const tIndex = useTranslations('crm.companiesIndex')
  const [filter, setFilter] = useState('')
  const [sort, setSort] = useState<'name' | 'status' | 'priority'>('name')
  const visibleProjects = useMemo(() => {
    const query = filter.trim().toLocaleLowerCase()
    return projects
      .filter((project) =>
        query
          ? [project.name, project.description, project.goal, project.status, project.priority]
              .filter(Boolean)
              .some((value) => String(value).toLocaleLowerCase().includes(query))
          : true
      )
      .sort((left, right) => {
        const leftValue = sort === 'name' ? left.name : left[sort]
        const rightValue = sort === 'name' ? right.name : right[sort]
        return (
          String(leftValue).localeCompare(String(rightValue)) || left.name.localeCompare(right.name)
        )
      })
  }, [filter, projects, sort])
  const taskMetrics = useMemo(() => {
    const byProject = new Map<string, { total: number; done: number; nextDue: string | null }>()
    for (const task of tasks) {
      if (!task.project_id) continue
      const metric = byProject.get(task.project_id) ?? { total: 0, done: 0, nextDue: null }
      metric.total += 1
      if (task.status === 'done') metric.done += 1
      if (task.due_date && task.status !== 'done' && task.status !== 'cancelled') {
        if (!metric.nextDue || task.due_date < metric.nextDue) metric.nextDue = task.due_date
      }
      byProject.set(task.project_id, metric)
    }
    return byProject
  }, [tasks])
  return (
    <PanelCard title={t('projects.heading')} icon="entity.project" aside={String(projects.length)}>
      {projects.length ? (
        <div className={styles.projectControls}>
          <Field className={styles.projectSearch} label={t('projects.filter')}>
            <SearchField
              placeholder={t('projects.filter')}
              clearLabel={tIndex('clearSearch')}
              value={filter}
              onChange={setFilter}
            />
          </Field>
          <div className={styles.projectSort}>
            <Select value={sort} onValueChange={(value) => setSort(value as typeof sort)}>
              <Field label={t('projects.sortBy')}>
                <SelectTrigger size="sm">
                  <SelectValue />
                </SelectTrigger>
              </Field>
              <SelectContent>
                <SelectItem value="name">{t('projects.sortName')}</SelectItem>
                <SelectItem value="status">{t('projects.sortStatus')}</SelectItem>
                <SelectItem value="priority">{t('projects.sortPriority')}</SelectItem>
              </SelectContent>
            </Select>
          </div>
          <span className={styles.rowMeta}>
            {t('projects.showing', { shown: visibleProjects.length, total: projects.length })}
          </span>
        </div>
      ) : null}
      {projects.length === 0 ? (
        <StateNotice kind="empty" message={t('projects.empty')} />
      ) : (
        <>
          {visibleProjects.length ? (
            <div className={styles.rows}>
              {visibleProjects.map((project) => {
                const metric = taskMetrics.get(project.id) ?? { total: 0, done: 0, nextDue: null }
                const content = (
                  <span className={styles.projectGrid}>
                    <span className={styles.copy}>
                      <strong className={styles.rowTitle}>{project.name}</strong>
                      {project.description ? (
                        <span
                          className={`${styles.rowText} ${styles.rowPreview}`}
                          title={project.description}
                        >
                          {project.description}
                        </span>
                      ) : null}
                    </span>
                    <span className={styles.badges}>
                      <Badge size="xs" icon={false}>
                        {PROJECT_STATUSES.has(project.status)
                          ? t(`projects.statuses.${project.status}`)
                          : readableValue(project.status)}
                      </Badge>
                      <Badge size="xs" icon={false}>
                        {PROJECT_PRIORITIES.has(project.priority)
                          ? t(`projects.priorities.${project.priority}`)
                          : readableValue(project.priority)}
                      </Badge>
                    </span>
                    {tasksState === 'loaded' ? (
                      <span className={styles.projectMetrics}>
                        <span>
                          <small>{t('projects.tasks')}</small>
                          {t('projects.taskProgress', { done: metric.done, total: metric.total })}
                        </span>
                        <span>
                          <small>{t('projects.nextDue')}</small>
                          {metric.nextDue ? new Date(metric.nextDue).toLocaleDateString() : '—'}
                        </span>
                        <span>
                          <small>{t('projects.lastUpdated')}</small>
                          {new Date(project.updated_at).toLocaleDateString()}
                        </span>
                      </span>
                    ) : tasksState === 'loading' ? (
                      <span role="status" aria-busy="true">
                        <span className="sr-only">{t('work.loading')}</span>
                        <Skeleton size="sm" />
                      </span>
                    ) : (
                      <span className={styles.rowMeta}>{t('work.errorUnknown')}</span>
                    )}
                    <span className={styles.rowText}>{project.goal || t('projects.noGoal')}</span>
                  </span>
                )
                return onOpenProject ? (
                  <ListRow key={project.id} onClick={() => onOpenProject(project)}>
                    {content}
                  </ListRow>
                ) : (
                  <Link
                    className={styles.linkRow}
                    href={`/projects/${project.id}`}
                    key={project.id}
                  >
                    {content}
                    <LinkOpeningMark />
                  </Link>
                )
              })}
            </div>
          ) : (
            <StateNotice kind="filteredEmpty" message={t('projects.noMatch')} />
          )}
          <p className={styles.note}>
            {t('projects.lanesUnavailable')} {t('projects.addUnavailable')}{' '}
            {t('projects.healthUnavailable')}
          </p>
        </>
      )}
    </PanelCard>
  )
}
