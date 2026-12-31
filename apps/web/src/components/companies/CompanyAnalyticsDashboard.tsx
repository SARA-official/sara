'use client'

import { useTranslations } from 'next-intl'
import { StatTile } from '@/design-system'
import styles from './detail/detail-panels.module.css'

interface CompanyAnalyticsDashboardProps {
  analytics: {
    total_people: number
    total_projects: number
  }
}

export function CompanyAnalyticsDashboard({ analytics }: CompanyAnalyticsDashboardProps) {
  const t = useTranslations('crm.companiesWorkspace')
  const stats = [
    {
      label: t('analytics.contacts'),
      value: analytics.total_people,
      description: t('analytics.associatedContacts'),
    },
    {
      label: t('analytics.projects'),
      value: analytics.total_projects,
      description: t('analytics.linkedProjects'),
    },
  ]

  return (
    <div className={styles.stats}>
      {stats.map((stat) => (
        <StatTile
          key={stat.label}
          label={stat.label}
          value={stat.value === null ? t('overview.unavailableData') : stat.value}
          hint={stat.description}
        />
      ))}
    </div>
  )
}
