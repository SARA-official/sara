import Link from 'next/link'
import { useMemo, useState } from 'react'
import { useTranslations } from 'next-intl'
import {
  Badge,
  Field,
  PanelCard,
  SaraIcon,
  SearchField,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  StateNotice,
} from '@/design-system'
import type { CompanyCanonicalPlan } from '@/lib/api/companies'
import { PanelLoading } from './PanelParts'
import panelStyles from './detail-panels.module.css'
import styles from './company-work.module.css'

export interface CompanyWorkspaceTask {
  id: string
  title: string
  status: 'backlog' | 'todo' | 'in_progress' | 'review' | 'done' | 'cancelled'
  priority: 'low' | 'medium' | 'high' | 'urgent'
  due_date: string | null
  created_at: string
  project_id: string | null
  company_id: string | null
}

interface CompanyWorkViewProps {
  tasks: CompanyWorkspaceTask[]
  projectNames: Map<string, string>
  mode: 'timeline'
  scopeProjectId?: string
  canonicalPlan?: CompanyCanonicalPlan
}

const STATUS_COLUMNS: Array<{
  key: CompanyWorkspaceTask['status']
}> = [
  { key: 'backlog' },
  { key: 'todo' },
  { key: 'in_progress' },
  { key: 'review' },
  { key: 'done' },
  { key: 'cancelled' },
]

function taskHref(id: string) {
  return `/tasks?task=${encodeURIComponent(id)}`
}

function formatDate(value: string | null) {
  return value ? new Date(value).toLocaleDateString() : '—'
}

function readableValue(value: string) {
  return value
    .split('_')
    .join(' ')
    .replace(/^./, (letter) => letter.toUpperCase())
}

function taskProject(task: CompanyWorkspaceTask, projectNames: Map<string, string>) {
  return task.project_id ? projectNames.get(task.project_id) || '—' : '—'
}

function TimelineView({
  tasks,
  projectNames,
}: Pick<CompanyWorkViewProps, 'tasks' | 'projectNames'>) {
  const t = useTranslations('crm.companiesWorkspace')
  const dated = tasks
    .filter((task) => task.due_date)
    .sort((left, right) => String(left.due_date).localeCompare(String(right.due_date)))
  const undated = tasks.filter((task) => !task.due_date)
  if (tasks.length === 0) return <StateNotice kind="empty" message={t('work.timelineEmpty')} />

  const row = (task: CompanyWorkspaceTask) => (
    <Link className={styles.timelineRow} href={taskHref(task.id)} key={task.id}>
      <SaraIcon
        name={task.status === 'done' ? 'status.success' : 'status.notStarted'}
        size="md"
        decorative
      />
      <span className={panelStyles.copy}>
        <strong className={panelStyles.rowTitle}>{task.title}</strong>
        <span className={panelStyles.rowMeta}>{taskProject(task, projectNames)}</span>
      </span>
      <time className={panelStyles.rowMeta} dateTime={task.due_date || undefined}>
        {formatDate(task.due_date)}
      </time>
    </Link>
  )

  return (
    <div className={styles.timeline}>
      {dated.length ? (
        <div className={panelStyles.rows} data-nested>{dated.map(row)}</div>
      ) : (
        <StateNotice kind="empty" message={t('work.timelineEmpty')} />
      )}
      {undated.length ? (
        <section className={styles.timelineGroup}>
          <h3>
            {t('work.undated')} <span>{undated.length}</span>
          </h3>
          <div className={panelStyles.rows} data-nested>{undated.map(row)}</div>
        </section>
      ) : null}
    </div>
  )
}

export function CompanyWorkView({
  tasks,
  projectNames,
  mode,
  scopeProjectId,
  canonicalPlan,
}: CompanyWorkViewProps) {
  const t = useTranslations('crm.companiesWorkspace')
  const tIndex = useTranslations('crm.companiesIndex')
  const [query, setQuery] = useState('')
  const [projectId, setProjectId] = useState('all')
  const [status, setStatus] = useState('all')
  const visibleTasks = useMemo(() => {
    const normalized = query.trim().toLocaleLowerCase()
    return tasks.filter((task) => {
      if (projectId === 'company' && task.project_id) return false
      if (projectId !== 'all' && projectId !== 'company' && task.project_id !== projectId)
        return false
      if (status !== 'all' && task.status !== status) return false
      return !normalized || task.title.toLocaleLowerCase().includes(normalized)
    })
  }, [projectId, query, status, tasks])
  const planInitiatives = useMemo(() => {
    if (!canonicalPlan) return []
    if (!scopeProjectId) return canonicalPlan.initiatives
    const ids = new Set(
      canonicalPlan.project_initiatives.find((entry) => entry.project_id === scopeProjectId)
        ?.initiative_ids ?? []
    )
    return canonicalPlan.initiatives.filter((initiative) => ids.has(initiative.id))
  }, [canonicalPlan, scopeProjectId])
  const planItems = planInitiatives.flatMap((initiative) => [
    ...initiative.goals.map((goal) => ({
      id: goal.id,
      kind: 'goal' as const,
      title: goal.title,
      status: goal.status,
      due: goal.end_date,
      initiative,
    })),
    ...initiative.deliverables.map((deliverable) => ({
      id: deliverable.id,
      kind: 'deliverable' as const,
      title: deliverable.title,
      status: deliverable.status,
      due: deliverable.due_date,
      initiative,
    })),
  ])
  return (
    <PanelCard
      title={t(`tabs.${mode}`)}
      icon="navigation.timeline"
      aside={t('work.showing', { shown: visibleTasks.length, total: tasks.length })}
    >
      <div className={styles.filters}>
        <Field className={styles.filterSearch} label={t('work.filter')}>
          <SearchField
            placeholder={t('work.filter')}
            clearLabel={tIndex('clearSearch')}
            value={query}
            onChange={setQuery}
          />
        </Field>
        {!scopeProjectId ? (
          <div className={styles.filterField}>
            <Select value={projectId} onValueChange={setProjectId}>
              <Field label={t('work.project')}>
                <SelectTrigger size="sm">
                  <SelectValue />
                </SelectTrigger>
              </Field>
              <SelectContent>
                <SelectItem value="all">{t('work.allProjects')}</SelectItem>
                <SelectItem value="company">{t('work.companyOnly')}</SelectItem>
                {[...projectNames.entries()].map(([id, name]) => (
                  <SelectItem value={id} key={id}>
                    {name}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
        ) : null}
        <div className={styles.filterField}>
          <Select value={status} onValueChange={setStatus}>
            <Field label={t('work.status')}>
              <SelectTrigger size="sm">
                <SelectValue />
              </SelectTrigger>
            </Field>
            <SelectContent>
              <SelectItem value="all">{t('work.allStatuses')}</SelectItem>
              {STATUS_COLUMNS.map((column) => (
                <SelectItem value={column.key} key={column.key}>
                  {t(`work.statuses.${column.key}`)}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
      </div>
      {visibleTasks.length === 0 && tasks.length > 0 ? (
        <StateNotice kind="filteredEmpty" message={t('work.noMatch')} />
      ) : null}
      {visibleTasks.length > 0 || tasks.length === 0 ? (
        <TimelineView tasks={visibleTasks} projectNames={projectNames} />
      ) : null}
      {planItems.length ? (
        <section className={styles.timelineGroup}>
          <h3>
            {t('plan.canonical')} <span>{planItems.length}</span>
          </h3>
          <div className={panelStyles.rows} data-nested>
            {planItems.map((item) => (
              <Link
                className={styles.planRow}
                href={`/hats/${encodeURIComponent(item.initiative.hat_id)}/initiatives/${encodeURIComponent(item.initiative.id)}`}
                key={`${item.kind}:${item.id}`}
              >
                <Badge size="xs" icon={false}>
                  {item.kind === 'goal' ? t('plan.goals') : t('plan.deliverables')}
                </Badge>
                <span className={panelStyles.copy}>
                  <strong className={panelStyles.rowTitle}>{item.title}</strong>
                  <span className={panelStyles.rowMeta}>{item.initiative.name}</span>
                </span>
                <span className={styles.planState}>
                  <span className={panelStyles.rowMeta}>{readableValue(item.status)}</span>
                  <time className={panelStyles.rowMeta} dateTime={item.due || undefined}>
                    {formatDate(item.due)}
                  </time>
                </span>
              </Link>
            ))}
          </div>
        </section>
      ) : null}
      <p className={panelStyles.note}>{t('work.deliveryUnavailable')}</p>
    </PanelCard>
  )
}

export function CompanyWorkReadState({
  mode,
  status,
  retry,
}: {
  mode: CompanyWorkViewProps['mode']
  status: 'loading' | 'error'
  retry?: () => void
}) {
  const t = useTranslations('crm.companiesWorkspace')
  return (
    <PanelCard title={t(`tabs.${mode}`)} icon="navigation.timeline">
      {status === 'loading' ? (
        <PanelLoading label={t('work.loading')} rows={5} />
      ) : (
        <StateNotice
          kind="error"
          message={t('work.errorUnknown')}
          action={retry ? { label: t('actions.retry'), onAction: retry } : null}
        />
      )}
    </PanelCard>
  )
}
