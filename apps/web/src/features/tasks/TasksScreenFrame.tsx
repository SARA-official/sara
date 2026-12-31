'use client'

/** The one frame of the /tasks screen: rail, header, sticky toolbar, content, phone footer. */

import type { ReactNode } from 'react'
import { useTranslations } from 'next-intl'

import { usePhoneFooterStyle } from '@/components/layout/PhoneFooterStyleProvider'
import { WorkspaceLayout } from '@/design-system'

import { BoardToolbarSkeleton } from './panes/board/BoardLoadingSkeleton'
import styles from './TasksScreen.module.css'

export function TasksScreenFrame({ heading, toolbar, toolbarPending = false, intro, header, aside, footer, children }: {
  heading: string
  toolbar: ReactNode
  /** The route's own phone footer (`TasksPhoneFooter`); the shell draws none on /tasks and /boards/<id>. */
  footer?: ReactNode
  /** The project header (title, actions, progress, SARA summary), above the sticky toolbar. */
  header?: ReactNode
  /** The project rail: the WorkspaceLayout side pane, not shown below 768 px. */
  aside?: ReactNode
  /** The real toolbar is hidden while its layout resolves; the skeleton covers the same box. */
  toolbarPending?: boolean
  intro?: ReactNode
  children: ReactNode
}) {
  const t = useTranslations('tasks')
  const { style: footerStyle } = usePhoneFooterStyle()
  return (
    <div className={styles.frame} data-footer-floating={footer && footerStyle === 'liquid' ? '' : undefined}>
      <div className={styles.frameMain}>
        <WorkspaceLayout aside={aside} asideLabel={aside ? t('rail.label') : undefined} scrollRegionLabel={t('screen.scrollRegion')}>
          <div className={styles.screen}>
            <h1 className={styles.heading}>{heading}</h1>
            {header}
            <div className={styles.toolbar}>{toolbar}{toolbarPending ? <BoardToolbarSkeleton overlay /> : null}</div>
            {intro}
            {children}
          </div>
        </WorkspaceLayout>
      </div>
      {footer}
    </div>
  )
}
