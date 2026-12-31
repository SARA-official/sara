'use client'

/** The way into the order projects from "Arbeit". Draws nothing where there is none. */

import Link from 'next/link'
import { useTranslations } from 'next-intl'

import { SaraIcon } from '@/design-system'

import { useOrderProjects } from '../data/use-project'
import { projectHref } from './project-url'
import styles from './project.module.css'

export function ProjectEntry() {
  const t = useTranslations('tasks.project')
  const projects = useOrderProjects().data ?? []
  if (projects.length === 0) return null
  return (
    <ul className={styles.entry}>
      {projects.map((project) => (
        <li key={project.id}>
          <Link className={styles.needRow} href={projectHref(project.boardId, { view: 'overview' })}>
            <span className={styles.entryIcon}><SaraIcon decorative name="entity.project" size="sm" /></span>
            <span className={styles.needText}>
              <span className={styles.needTitle}>{project.name}</span>
              <span className={styles.needLine}>{t('entry')}</span>
            </span>
            <SaraIcon decorative name="navigation.chevronRight" size="sm" />
          </Link>
        </li>
      ))}
    </ul>
  )
}
