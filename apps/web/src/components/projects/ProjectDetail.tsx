'use client'

import Link from 'next/link'
import { useLocale, useTranslations } from 'next-intl'

import { RecordFilesSection } from '@/components/dam/RecordFilesSection'
import { Button, PageHeader, PanelCard } from '@/design-system'
import type { UiLocale } from '@/i18n/config'
import { formatDisplayDate } from '@/i18n/formats'

import { ProjectStatusBadge } from './ProjectsTable'
import styles from './projects.module.css'

export interface ProjectDetailRecord {
  id: string
  name: string
  status: string
  description?: string | null
  start_date?: string | null
  target_end_date?: string | null
  actual_end_date?: string | null
  created_at?: string | null
  updated_at?: string | null
}

const DATES = [
  ['start_date', 'startDate'],
  ['target_end_date', 'targetEndDate'],
  ['actual_end_date', 'actualEndDate'],
] as const

export function ProjectDetail({ project }: { project: ProjectDetailRecord }) {
  const t = useTranslations('boards.projects')
  const locale = useLocale() as UiLocale
  const day = (value: string | null | undefined) =>
    value ? formatDisplayDate(locale, value, 'long') : t('notSet')
  const stamps = (
    <p className={`${styles.muted} ${styles.stamps}`}>
      <span>{t('detail.created', { date: day(project.created_at) })}</span>
      <span>{t('detail.updated', { date: day(project.updated_at) })}</span>
    </p>
  )

  return (
    <div className={styles.page}>
      <div>
        <Button asChild variant="ghost" appearance="link" flush leadingIcon="navigation.back">
          <Link href="/projects">{t('back')}</Link>
        </Button>
      </div>
      <PageHeader
        title={
          <span className={styles.titleLine}>
            {project.name}
            <ProjectStatusBadge status={project.status} />
          </span>
        }
        actions={
          <>
            <Button variant="secondary" size="sm" leadingIcon="action.edit">
              {t('detail.edit')}
            </Button>
            <Button variant="danger" size="sm" leadingIcon="action.delete">
              {t('detail.delete')}
            </Button>
          </>
        }
      />

      {project.description ? (
        <PanelCard size="lg" title={t('detail.description')}>
          <p className={styles.body}>{project.description}</p>
        </PanelCard>
      ) : null}

      <PanelCard size="lg" title={t('detail.dates')}>
        <dl className={styles.facts}>
          {DATES.map(([key, label]) => (
            <div key={key}>
              <dt>{t(`form.${label}`)}</dt>
              <dd>{day(project[key])}</dd>
            </div>
          ))}
        </dl>
        {stamps}
      </PanelCard>

      <div className={styles.linked}>
        <PanelCard size="lg" title={t('detail.contacts')}>
          <p className={styles.body}>{t('detail.noContacts')}</p>
        </PanelCard>
        <PanelCard size="lg" title={t('detail.companies')}>
          <p className={styles.body}>{t('detail.noCompanies')}</p>
        </PanelCard>
      </div>

      <RecordFilesSection entityType="initiative" alsoListTypes={['project']} entityId={project.id} />
    </div>
  )
}
