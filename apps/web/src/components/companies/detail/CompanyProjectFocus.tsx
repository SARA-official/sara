'use client'

import { useTranslations } from 'next-intl'
import { Alert, PanelCard } from '@/design-system'
import { EntityKnowledgePanel } from '@/components/knowledge/EntityKnowledgePanel'
import type { CompanyCanonicalPlan } from '@/lib/api/companies'
import type { CompanyProject } from '../CompanyProjectsList'
import { CompanyDocumentsPanel } from './CompanyDocumentsPanel'
import { CompanyCanonicalPlanView } from './CompanyCanonicalPlanView'
import { CompanyCanonicalTasks } from './CompanyCanonicalTasks'
import { CompanyNotesPanel } from './CompanyNotesPanel'
import { CompanyWorkReadState, CompanyWorkView, type CompanyWorkspaceTask } from './CompanyWorkViews'
import styles from './company-workspace.module.css'

export type ProjectView = 'plan' | 'table' | 'board' | 'timeline' | 'knowledge' | 'notes' | 'documents'

export function CompanyProjectFocus({
  project,
  companyId,
  view,
  onViewChange,
  tasks,
  taskStatus,
  retry,
  canonicalPlan,
}: {
  project: CompanyProject
  companyId: string
  view: ProjectView
  onViewChange: (view: ProjectView) => void
  tasks: CompanyWorkspaceTask[]
  taskStatus: 'loading' | 'loaded' | 'error'
  retry?: () => void
  canonicalPlan?: CompanyCanonicalPlan
}) {
  const t = useTranslations('crm.companiesWorkspace')
  const projectNames = new Map([[project.id, project.name]])
  const projectValue = (value: string, kind: 'statuses' | 'priorities') => {
    const known =
      kind === 'statuses'
        ? ['planning', 'active', 'paused', 'on_hold', 'completed', 'cancelled']
        : ['low', 'medium', 'high', 'urgent', 'critical']
    return known.includes(value)
      ? t(`projects.${kind}.${value}`)
      : value.split('_').join(' ').split('-').join(' ')
  }

  if (view === 'plan') {
    return (
      <div className={styles.detailsStack}>
        <PanelCard
          title={project.name}
          icon="entity.project"
          aside={t('projects.projectWorkspace')}
          description={project.description || undefined}
        >
          <dl className={styles.projectFactGrid}>
            <div>
              <dt>{t('work.status')}</dt>
              <dd>{projectValue(project.status, 'statuses')}</dd>
            </div>
            <div>
              <dt>{t('work.priority')}</dt>
              <dd>{projectValue(project.priority, 'priorities')}</dd>
            </div>
            <div>
              <dt>{t('projects.heading')}</dt>
              <dd>{project.goal || t('projects.noGoal')}</dd>
            </div>
          </dl>
          {!canonicalPlan ? (
            <Alert tone="amber" density="compact" description={t('projects.planUnavailable')} />
          ) : null}
        </PanelCard>
        {canonicalPlan ? <CompanyCanonicalPlanView plan={canonicalPlan} projectId={project.id} /> : null}
      </div>
    )
  }

  if (view === 'table' || view === 'board' || view === 'timeline') {
    if (view !== 'timeline') {
      return (
        <CompanyCanonicalTasks
          companyId={companyId}
          projectId={project.id}
          mode={view}
          onModeChange={onViewChange}
        />
      )
    }
    return taskStatus === 'loaded' ? (
      <CompanyWorkView
        mode={view}
        tasks={tasks}
        projectNames={projectNames}
        scopeProjectId={project.id}
        canonicalPlan={canonicalPlan}
      />
    ) : (
      <CompanyWorkReadState mode={view} status={taskStatus} retry={retry} />
    )
  }

  if (view === 'knowledge') {
    return (
      <EntityKnowledgePanel
        entityType="project"
        entityId={project.id}
        title={t('sections.knowledge')}
        description={t('knowledge.description')}
      />
    )
  }

  if (view === 'notes') {
    return (
      <CompanyNotesPanel
        entityType="project"
        entityId={project.id}
        title={t('sections.notes')}
        emptyLabel={t('projects.notesEmpty')}
        loadingLabel={t('projects.notesLoading')}
        errorLabel={t('projects.notesError')}
        retryLabel={t('actions.retry')}
      />
    )
  }

  return (
    <CompanyDocumentsPanel
      entityType="project"
      entityId={project.id}
      title={t('sections.documents')}
      emptyLabel={t('projects.documentsEmpty')}
      loadingLabel={t('projects.documentsLoading')}
      errorLabel={t('projects.documentsError')}
      retryLabel={t('actions.retry')}
    />
  )
}
